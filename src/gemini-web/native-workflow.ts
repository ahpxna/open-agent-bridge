import {DatabaseSync} from 'node:sqlite';
import {createHash, randomUUID} from 'node:crypto';
import {chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync} from 'node:fs';
import {dirname, isAbsolute, join, relative, resolve, sep} from 'node:path';
import type {AgentRegistration, ChannelMessage} from '../types/messages.js';
import {recordEdit} from './edit-ledger.js';
import {projectChats, type ProjectChats} from './top-chats.js';
import {pairedClaude} from './session-router.js';
import {collectProjectRules, type ProjectRule} from './project-rules.js';
import {CODEX_PROJECT_RULE, codexAllowed, codexPolicyLoader, type CodexPolicyLoader} from './codex-policy.js';
import {CODEX_MAX_OUTAGE_MS, codexCliHome, codexDesktopHome, codexLoginStamp, codexReadingReset, codexRecovery, latestCodexRateReading, type CodexLiveReading, type CodexLoginStamp} from './codex-quota.js';
import {writeEvent} from '../shared/events.js';

/** Workflow events a Claude chat gets as a note instead of a turn: its own actions echoed back
 * (plan created or confirmed, job queued, its review, approval and apply) and steps that ask nothing of it. */
const CLAUDE_QUIET_EVENTS=/^(?:objective_(?:created|confirmed_\w+|takeover_revision|resume_revision)|job_queued|job_revise|claude_self_review|claude_approved|apply_applied)$/;
export const digest=(text:string|Buffer)=>createHash('sha256').update(text).digest('hex');
/** The user's rule for every worker (2026-10-27): few new tests, fixes proven on the real run. */
export const FEW_TESTS='Write few or no new tests: for a small fix add none; update an existing test only when the behaviour changes on purpose; add one new test only for a large change or a path a real run cannot reach. Run the existing suite as a guard; fixes are proven on the real target (the live app or job, the real command or page).';
export interface NativeRoute {project:string; title:string; folder:string; account:string; status:'active'|'pending'|'legacy'; evidence:string; revision:number;}
export type TaskPriority='low'|'normal'|'high';
export interface Objective {objective:string; acceptance:string[]; constraints:string[]; paths:string[]; priority?:TaskPriority;}
/** Where task files are read/applied when that differs from the bound Gemini folder
 * (a linked git worktree of the bound main checkout). Absent = the bound folder itself. */
export interface NativeSource {root:string; worktree:true; branch:string|null; folderBranch:string|null; note:string;}
export interface Plan extends Objective {
  writingChats?:ProjectChats;
  id:string; identity:string; claude:AgentRegistration; codexSession:string; route:NativeRoute;
  /** Takeover revision: the stopped job's plan, re-based on the current tree. Its confirmations
   * are carried over (labelled) because only the base changed. */ revisionOf?:string; carriedConfirmations?:Array<{role:string;fromPlanId:string;label:string}>; takeoverBy?:Provider;
  controller?:AgentRegistration; claudeFallback?:string;
  base:Record<string,string|null>; hash:string; confirmed:string[]; jobId?:string; source?:NativeSource;
  /** The user's rules for this project, snapshotted at creation (see project-rules.ts). */ rules?:ProjectRule[];
  /** Set at submit when Codex cannot supervise or audit: the observed outage's evidence, or the
   * rule that keeps Codex out of this project. Later calls keep it after the cooldown lapses. */ codexFallback?:string;
}
export interface FileChange {path:string; content:string;}
export interface Change {id:string; planId:string; resultHash:string; result:string; files:FileChange[]; hash:string;
  state:'pending'|'needs_changes'|'audited'|'approved'|'applying'|'applied'|'blocked'; evidence:string[]; receipt?:string;
  origin?:'gemini'|'claude-fallback'; auditBy?:'codex'|'claude-fallback'|'claude-reviewer'|'user-ui'; fallbackEvidence?:string;
  /** The independent Claude reviewer's run (auditBy 'claude-reviewer'). */ reviewer?:ReviewerRun;
  approvedBy?:'claude'|'codex-claude-quota-fallback'|'user-ui'; approvalEvidence?:string;
  stale?:boolean; staleReason?:string;
  /** Edit-ledger entry id (scripts/edit-ledger.py rollback <id>). */ ledger?:string;}
/** 'codex' is Codex desktop's account; 'codex-cli' its CLI twin's (own login and quota, shared context). */
export type Provider='gemini'|'codex'|'codex-cli'|'claude'|'antigravity';
export type CodexProvider='codex'|'codex-cli';
const isCodex=(p:Provider):p is CodexProvider=>p==='codex'||p==='codex-cli';
const codexTitle=(p:CodexProvider)=>p==='codex-cli'?'Codex CLI':'Codex';
const clearedKey=(p:CodexProvider)=>p==='codex'?'codex_cleared_at':'codex-cli_cleared_at';
/** Only the local control API supplies this in-process capability; agent JSON cannot forge it. */
export const USER_UI = Symbol('user-ui');
export interface ReviewerRun {model:string; session?:string; inputTokens:number; outputTokens:number;}
/** A candidate claimed by the independent Claude reviewer (see claude-reviewer.ts). */
export interface ReviewTask {changeId:string; hash:string; planId:string; root:string; objective:string; acceptance:string[]; constraints:string[]; paths:string[]; files:FileChange[]; outage:string;
  /** Set when the change targets a linked git worktree (the review copy is of the main checkout). */ worktree?:string;}
/** A Codex audit request posted for a candidate; closed once the reviewer has audited it. */
export interface CodexRequest {messageId:string; conversationId:string;}
/** `project` is the reporting chat's folder: it decides which chats are told. */
interface Unavailable {provider:Provider;reason:'quota'|'tools'|'login'|'permission';evidence:string;expiresAt:number;reportedAt:number;login?:CodexLoginStamp;identity?:string;project?:string;}
/** Quota outage/recovery news for the chats it concerns. Rows written before Gemini/Claude
 * were tracked have no provider and are Codex notices. */
export interface AvailabilityNotice {id:string;provider?:Provider;kind:'outage'|'recovered';identity:string;reportedAt:number;expiresAt:number;evidence:string;project?:string;}
export interface ProviderOutage {state:'out';reason:string;expiresAt:number;evidence:string;updatedAt:number;}
const text=(v:string,n:string,max=256000)=>{if(typeof v!=='string'||!v.trim()||v.length>max)throw Error(`Invalid ${n}`);};
const canonical=(p:string)=>{if(!isAbsolute(p))throw Error('Absolute project path required');return realpathSync(p);};
const within=(parent:string,child:string)=>child.startsWith(parent.endsWith(sep)?parent:parent+sep);
const readText=(p:string)=>{try{return readFileSync(p,'utf8').trim();}catch{return null;}};
const headBranch=(gitDir:string)=>{const head=readText(join(gitDir,'HEAD'));return head?.startsWith('ref: refs/heads/')?head.slice(16):head?'detached '+head.slice(0,12):null;};
/** Linked git worktree containing `dir`, read from the worktree's `.git` file and
 * its gitdir `commondir` (what `git rev-parse --git-common-dir` reports). Submodules
 * and plain checkouts return null. `main` is the non-bare main checkout. */
export function linkedWorktree(dir:string):{root:string;main:string;branch:string|null;mainBranch:string|null}|null {
  for(let d=dir;;d=dirname(d)){
    const dotGit=join(d,'.git');
    if(existsSync(dotGit)){
      if(!lstatSync(dotGit).isFile())return null;
      const m=/^gitdir:\s*(.+)$/m.exec(readText(dotGit)??'');if(!m)return null;
      const gitDir=resolve(d,m[1].trim()),common=readText(join(gitDir,'commondir'));if(!common)return null;
      let commonDir:string;try{commonDir=realpathSync(resolve(gitDir,common));}catch{return null;}
      if(commonDir.split(sep).pop()!=='.git')return null;
      return {root:d,main:dirname(commonDir),branch:headBranch(gitDir),mainBranch:headBranch(commonDir)};
    }
    if(dirname(d)===d)return null;
  }
}
function safePath(root:string,path:string):string {
  if(!path || isAbsolute(path)||path.split(/[\\/]/).some(p=>!p||p==='..'||p==='.'||p.startsWith('.'))||path.includes('\0'))throw Error('Unsafe or hidden path');
  const dest=resolve(root,path);if(!dest.startsWith(root+sep))throw Error('Path outside project');
  let part=root;
  for(const p of relative(root,dest).split(sep)){part=join(part,p);if(existsSync(part)&&lstatSync(part).isSymbolicLink())throw Error('Symlink paths are not allowed');}
  return dest;
}
function snapshot(root:string,paths:string[]):Record<string,string|null>{
  if(!paths.length||paths.length>200||new Set(paths).size!==paths.length)throw Error('Select 1–200 unique task paths');
  return Object.fromEntries([...paths].sort().map(p=>{
    const dest=safePath(root,p);
    if(!existsSync(dest))return [p,null];
    const stat=lstatSync(dest);if(!stat.isFile()||stat.size>2_000_000)throw Error('Task paths must be bounded regular files');
    return [p,digest(readFileSync(dest))];
  }));
}
/** Local orchestration state, not an app automation API. All writes are proposed
 * here before a Codex audit and a separate Claude approval can unlock apply. */
export class NativeWorkflow {
  private db:DatabaseSync;private policy:CodexPolicyLoader;
  constructor(private path:string,private now:()=>number=Date.now,policyPath=join(dirname(path),'codex-policy.json'),private codexDir=codexDesktopHome(),private codexCliDir=codexCliHome()){
    this.policy=codexPolicyLoader(policyPath);
    mkdirSync(dirname(path),{recursive:true,mode:0o700});this.db=new DatabaseSync(path);chmodSync(path,0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS native_routes(project TEXT PRIMARY KEY,body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS native_plans(id TEXT PRIMARY KEY,body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS native_changes(id TEXT PRIMARY KEY,plan_id TEXT NOT NULL,body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS native_events(id TEXT PRIMARY KEY,payload TEXT NOT NULL,sent INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS native_codex_digest(seq INTEGER PRIMARY KEY AUTOINCREMENT,thread TEXT NOT NULL,key TEXT NOT NULL UNIQUE,line TEXT NOT NULL,created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS native_availability(key TEXT PRIMARY KEY,body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS native_codex_notices(id TEXT PRIMARY KEY,body TEXT NOT NULL,sent INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS native_settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS native_reviews(hash TEXT PRIMARY KEY,change_id TEXT NOT NULL,state TEXT NOT NULL,started_at INTEGER NOT NULL,detail TEXT);
      CREATE TABLE IF NOT EXISTS native_rules_sent(chat TEXT NOT NULL,digest TEXT NOT NULL,job_id TEXT NOT NULL,sent_at INTEGER NOT NULL,PRIMARY KEY(chat,digest));
      CREATE TABLE IF NOT EXISTS native_rules_job(job_id TEXT PRIMARY KEY,full INTEGER NOT NULL,sent_with TEXT);
      CREATE TABLE IF NOT EXISTS native_briefed(job_id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS native_base_files(plan_id TEXT NOT NULL,path TEXT NOT NULL,content TEXT NOT NULL,PRIMARY KEY(plan_id,path));`);
  }
  /** A worker acknowledges a hash only after reading all pages. A partial tool response or a
   * compacted chat must never cause the server to assume the rules are already known. */
  rulesContext(rules:ProjectRule[],knownRulesHash?:string){
    const ruleRefs=rules.map(({content,...ref})=>ref),rulesHash=digest(JSON.stringify(ruleRefs));
    return {rulesHash,ruleRefs,projectRules:knownRulesHash===rulesHash?[]:rules,
      rulesNote:'Read all projectRules pages once, then remember rulesHash. Pass knownRulesHash only for rules you still have in context; a changed hash returns the pinned rules again. These are the user standing rules; follow them in every step.'};
  }
  private cacheBase(p:Plan){
    for(const path of p.paths){
      if(p.base[path]===null)continue;
      const data=readFileSync(safePath(this.rootOf(p),path));
      if(data.length<=200000&&!data.includes(0)&&digest(data)===p.base[path])
        this.db.prepare('INSERT OR IGNORE INTO native_base_files VALUES(?,?,?)').run(p.id,path,data.toString('utf8'));
    }
  }
  close(){this.db.close();}
  userPlans():Plan[]{return this.db.prepare('SELECT body FROM native_plans').all().map(r=>JSON.parse(String(r.body)));}
  userChanges():Change[]{return this.db.prepare('SELECT body FROM native_changes').all().map(r=>JSON.parse(String(r.body)));}
  userAvailability(){return this.db.prepare('SELECT key,body FROM native_availability').all().map(r=>({key:String(r.key),body:JSON.parse(String(r.body)) as Unavailable}));}
  userAvailabilitySnapshot(){return {records:this.userAvailability(),clearedAt:this.db.prepare("SELECT value FROM native_settings WHERE key='codex_cleared_at'").get()?.value??null};}
  userClearAvailability(key:string,evidence:string){return this.tx(()=>{
    text(evidence,'observed recovery evidence',2000);
    const row=this.userAvailability().find(r=>r.key===key);if(!row)throw Error('Outage changed; refresh');
    this.clearAvailabilityRecord(key,row.body,evidence);
    if(isCodex(row.body.provider))this.markCodexCleared(row.body.provider);
  });}
  userRestoreAvailability(before:ReturnType<NativeWorkflow['userAvailabilitySnapshot']>,after:ReturnType<NativeWorkflow['userAvailabilitySnapshot']>){return this.tx(()=>{
    if(JSON.stringify(this.userAvailabilitySnapshot())!==JSON.stringify(after))throw Error('Availability changed; refresh before undo');
    this.db.prepare('DELETE FROM native_availability').run();
    for(const row of before.records)this.db.prepare('INSERT INTO native_availability VALUES(?,?)').run(row.key,JSON.stringify(row.body));
    if(before.clearedAt===null)this.db.prepare("DELETE FROM native_settings WHERE key='codex_cleared_at'").run();
    else this.db.prepare("INSERT INTO native_settings VALUES('codex_cleared_at',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(before.clearedAt);
  });}
  userRestoreRoute(before:NativeRoute|null,after:NativeRoute){return this.tx(()=>{
    const current=this.routes().find(r=>r.project===after.project);
    if(JSON.stringify(current)!==JSON.stringify(after))throw Error('Route changed; cannot undo');
    if(this.userPlans().some(p=>p.route.project===after.project))throw Error('Plans pin this route; cannot undo');
    if(before)this.db.prepare('UPDATE native_routes SET body=? WHERE project=?').run(JSON.stringify(before),after.project);
    else this.db.prepare('DELETE FROM native_routes WHERE project=?').run(after.project);
  });}
  userRestoreChange(before:Change,after:Change){return this.tx(()=>{
    const c=this.getChange(after.id),p=this.getPlan(c.planId);
    if(JSON.stringify(c)!==JSON.stringify(after)||['applying','applied'].includes(c.state)||['applying','applied'].includes(before.state))throw Error('Change progressed; cannot undo review');
    if(this.userChanges().some(x=>x.planId===c.planId&&x.id!==c.id&&!['blocked','needs_changes'].includes(x.state)))throw Error('Another candidate exists');
    this.fresh(p);this.saveChange(before);this.event(p,'user_undo_review',before);
  });}
  userReject(id:string,hash:string,evidence:string[]){return this.tx(()=>{
    const c=this.getChange(id),p=this.getPlan(c.planId);
    if(c.hash!==hash||['applying','applied','blocked'].includes(c.state))throw Error('Stale candidate or reject state');
    if(!evidence.length||evidence.some(v=>!v.trim()||v.length>4000))throw Error('Rejection evidence required');
    c.state='needs_changes';c.evidence=evidence;c.auditBy='user-ui';delete c.approvedBy;this.saveChange(c);this.event(p,'user_rejected',c);return c;
  });}
  userReplaceJob(id:string,previous:string,next:string){return this.tx(()=>{
    const p=this.getPlan(id);this.fresh(p);
    if(p.jobId!==previous||!p.confirmed.includes('claude'))throw Error('Plan job changed or unconfirmed');
    if(this.userChanges().some(c=>c.planId===id&&!['blocked','needs_changes'].includes(c.state)))throw Error('Resolve the existing candidate before resubmitting');
    p.jobId=next;this.savePlan(p);this.event(p,'user_resubmitted');return p;
  });}
  codexAllowedFor(project:string):boolean{return codexAllowed(this.policy(),project);}
  private tx<T>(fn:()=>T):T{this.db.exec('BEGIN IMMEDIATE');try{const r=fn();this.db.exec('COMMIT');return r;}catch(e){this.db.exec('ROLLBACK');throw e;}}
  enabled(){return this.db.prepare("SELECT value FROM native_settings WHERE key='primary'").get()?.value==='native';}
  enabledAt(){const row=this.db.prepare("SELECT value FROM native_settings WHERE key='enabled_at'").get();return row?Number(row.value):null;}
  enable(){this.tx(()=>{
    this.db.prepare("INSERT INTO native_settings VALUES('primary','native') ON CONFLICT(key) DO UPDATE SET value='native'").run();
    this.db.prepare("INSERT OR IGNORE INTO native_settings VALUES('enabled_at',?)").run(String(this.now()));
  });}
  private availabilityKey(a:AgentRegistration,provider:Provider,local=false){
    if(!a.sessionContext||!['claude','codex'].includes(a.sessionContext.provider))throw Error('Exact chat identity required');
    // Quota applies to the configured account; no project content enters these records.
    const account=provider==='gemini'?this.route(a.projectPath).account:`${provider}-local-account`;
    return this.accountKey(a.identity??'global',provider,account,local?a.sessionContext:null);
  }
  private accountKey(identity:string,provider:Provider,account:string,local:unknown=null){return digest(JSON.stringify([identity,provider,account,local]));}
  unavailable(a:AgentRegistration,provider:Provider):Unavailable|null {
    for(const local of [false,true]){
      const key=this.availabilityKey(a,provider,local),row=this.db.prepare('SELECT body FROM native_availability WHERE key=?').get(key);
      if(row){const state=JSON.parse(String(row.body)) as Unavailable;if(this.recover(key,state))continue;if(state.reason!=='quota'||state.expiresAt>this.now())return state;}
    }return null;
  }
  private notice(kind:AvailabilityNotice['kind'],state:Unavailable,evidence=state.evidence){
    const identity=state.identity??'global',id=digest(JSON.stringify([kind,identity,state.provider,state.reportedAt]));
    const notice:AvailabilityNotice={id,provider:state.provider,kind,identity,reportedAt:state.reportedAt,expiresAt:state.expiresAt,evidence,...(state.project?{project:state.project}:{})};
    const added=this.db.prepare('INSERT OR IGNORE INTO native_codex_notices(id,body) VALUES(?,?)').run(id,JSON.stringify(notice));
    if(added.changes)this.availabilityEvent(kind,state);
  }
  private availabilityEvent(kind:AvailabilityNotice['kind'],state:Unavailable){
    writeEvent({component:'worker.'+state.provider,step:'availability',event:kind,outcome:kind==='outage'?'error':'ok',
      error_code:kind==='outage'?state.reason:null,message:kind==='outage'?'Worker unavailable':'Worker available again',duration_ms:0});
  }
  /** Codex recovers on a new login, a fresh reading or its reset time; other providers when their reset time passes. */
  private recover(key:string,state:Unavailable){
    if(state.reason!=='quota')return null;
    const recovery=isCodex(state.provider)?codexRecovery(state,this.codexHomeOf(state.provider),this.now()):state.expiresAt<=this.now()?{kind:'expired' as const,evidence:'the recorded reset time passed'}:null;
    if(!recovery)return null;
    this.db.prepare('DELETE FROM native_availability WHERE key=?').run(key);
    if(state.reason==='quota')this.notice('recovered',state,recovery.evidence);
    else this.availabilityEvent('recovered',state);
    return recovery;
  }
  availabilitySweep(){
    const cleared:Array<{state:Unavailable;kind:'login'|'quota'|'expired';evidence:string}>=[];
    for(const row of this.db.prepare('SELECT key,body FROM native_availability').all()){
      const state=JSON.parse(String(row.body)) as Unavailable;
      const recovery=this.recover(String(row.key),state);if(recovery)cleared.push({state,...recovery});
    }return cleared;
  }
  /** The Codex home whose login and rollouts belong to that account. */
  codexHomeOf(provider:CodexProvider){return provider==='codex-cli'?this.codexCliDir:this.codexDir;}
  /** Records the account-wide Codex outage that Codex's own rate-limit readings show
   * (interactive Codex chats included), so nobody has to report it by hand. Readings
   * from before the current login or before a manual clear are ignored. */
  codexReadingOutage(identity='global',provider:CodexProvider='codex'){
    const now=this.now(),home=this.codexHomeOf(provider),clearedAt=Number(this.db.prepare('SELECT value FROM native_settings WHERE key=?').get(clearedKey(provider))?.value??0);
    const r=latestCodexRateReading(Math.max(now-6*3_600_000,clearedAt),home),reset=codexReadingReset(r),login=codexLoginStamp(home);
    if(!r?.reached||reset===null||reset<=now||(login&&login.mtimeMs>r.at))return null;
    const key=this.accountKey(identity,provider,`${provider}-local-account`),row=this.db.prepare('SELECT body FROM native_availability WHERE key=?').get(key);
    if(row){const s=JSON.parse(String(row.body)) as Unavailable;if(!this.recover(key,s)&&s.expiresAt>now)return null;}
    const state:Unavailable={provider,reason:'quota',evidence:`${codexTitle(provider)} usage limit reached (reading at ${new Date(r.at).toISOString()}: primary ${r.primary??'unknown'}%, secondary ${r.secondary??'unknown'}%)`,expiresAt:Math.min(reset,now+CODEX_MAX_OUTAGE_MS),reportedAt:now,identity,login:login??undefined};
    this.notice('outage',state);
    this.db.prepare('INSERT INTO native_availability VALUES(?,?) ON CONFLICT(key) DO UPDATE SET body=excluded.body').run(key,JSON.stringify(state));return state;
  }
  private codexQuotaRows(provider:CodexProvider){
    return this.db.prepare('SELECT key,body FROM native_availability').all().map(row=>({key:String(row.key),state:JSON.parse(String(row.body)) as Unavailable}))
      .filter(x=>x.state.provider===provider&&x.state.reason==='quota');
  }
  /** True while a quota outage of that Codex account is recorded: the only time the relay asks it. */
  codexQuotaRecorded(provider:CodexProvider='codex'){return this.codexQuotaRows(provider).length>0;}
  /** Codex's own answer about its quota (codexLiveRateLimits). When the backend allows
   * ordinary usage again every Codex quota record is cleared with that evidence, and the
   * recovery notice goes to every chat. While it refuses, records end at the exact reset
   * second it names (plus 30 s) instead of a time rounded from text. Returns when to ask next. */
  codexLiveCheck(r:CodexLiveReading|null,provider:CodexProvider='codex'):number{
    const now=this.now(),later=now+300_000,rows=this.codexQuotaRows(provider);
    if(!r)return later;
    if(r.allowed===true){
      const at=(t:number|null)=>t===null?'':` (resets ${new Date(t).toISOString()})`;
      const evidence=`${codexTitle(provider)} itself reports usage allowed at ${new Date(r.at).toISOString()}: 5-hour window ${r.primary??'unknown'}%${at(r.primaryResetsAt)}, weekly ${r.secondary??'unknown'}%${at(r.secondaryResetsAt)}`;
      for(const x of rows){this.db.prepare('DELETE FROM native_availability WHERE key=?').run(x.key);this.notice('recovered',x.state,evidence);}
      return later;
    }
    const reset=codexReadingReset(r);
    if(reset===null||reset<=now)return later;
    if(r.allowed===false)for(const x of rows){
      const expiresAt=Math.min(reset+30_000,now+CODEX_MAX_OUTAGE_MS);
      if(x.state.expiresAt!==expiresAt)this.db.prepare('UPDATE native_availability SET body=? WHERE key=?').run(JSON.stringify({...x.state,expiresAt}),x.key);
    }
    return Math.max(now+15_000,Math.min(reset+2_000,later));
  }
  /** Active outages, including persistent chat-local faults, for the shared status file. */
  availabilityStatus(identity='global'){
    const out:Partial<Record<Provider,ProviderOutage>>={};
    for(const row of this.db.prepare('SELECT body FROM native_availability').all()){
      const s=JSON.parse(String(row.body)) as Unavailable;
      if((s.reason==='quota'&&s.expiresAt<=this.now())||(s.identity!==undefined&&s.identity!==identity))continue;
      const cur=out[s.provider];if(!cur||(s.reason==='quota'&&cur.reason!=='quota')||((s.reason==='quota')===(cur.reason==='quota')&&s.expiresAt>cur.expiresAt))out[s.provider]={state:'out',reason:s.reason,expiresAt:s.expiresAt,evidence:s.evidence,updatedAt:s.reportedAt};
    }return out;
  }
  availabilityNotices():AvailabilityNotice[]{return this.db.prepare('SELECT body FROM native_codex_notices WHERE sent=0 ORDER BY rowid').all().map(r=>JSON.parse(String(r.body)));}
  availabilityNoticeSent(id:string){this.db.prepare('UPDATE native_codex_notices SET sent=1 WHERE id=?').run(id);}
  reportUnavailable(a:AgentRegistration,provider:Provider,reason:Unavailable['reason'],evidence:string,expiresAt=this.now()+900000){
    text(evidence,'observed unavailability evidence',2000);
    // Codex and Antigravity quotas have weekly windows, so their stops may last days.
    const weekly=(isCodex(provider)||provider==='antigravity')&&reason==='quota',max=weekly?CODEX_MAX_OUTAGE_MS:86400000;
    if(!Number.isFinite(expiresAt)||expiresAt<=this.now()||expiresAt>this.now()+max)throw Error(weekly?`${provider==='antigravity'?'Antigravity':'Codex'} quota cooldown must expire within 8 days`:'Cooldown must expire within 24 hours; use the observed reset time or a short retry window');
    const previous=reason==='quota'?this.unavailable(a,provider):null;
    const key=this.availabilityKey(a,provider,reason!=='quota');
    const row=this.db.prepare('SELECT body FROM native_availability WHERE key=?').get(key);
    let existing=row?JSON.parse(String(row.body)) as Unavailable:null;
    if(existing&&this.recover(key,existing))existing=null;
    if(existing?.reason==='quota'&&existing.expiresAt<=this.now())existing=null;
    const mergedExpiresAt=reason!=='quota'?Number.MAX_SAFE_INTEGER:existing?Math.max(existing.expiresAt,expiresAt):expiresAt;
    const mergedEvidence=existing?(existing.evidence.includes(evidence)?existing.evidence:`${existing.evidence}; ${evidence}`.slice(0,2000)):evidence;
    const state:Unavailable={provider,reason,evidence:mergedEvidence,expiresAt:mergedExpiresAt,reportedAt:this.now(),identity:a.identity??'global',...(a.projectPath?{project:a.projectPath}:{}),...(isCodex(provider)?{login:codexLoginStamp(this.codexHomeOf(provider))??undefined}:{})};
    if(reason==='quota'&&previous?.reason!=='quota')this.notice('outage',state);
    if(reason!=='quota'&&(!existing||existing.reason!==reason))this.availabilityEvent('outage',state);
    this.db.prepare('INSERT INTO native_availability VALUES(?,?) ON CONFLICT(key) DO UPDATE SET body=excluded.body').run(key,JSON.stringify(state));return state;
  }
  clearUnavailable(a:AgentRegistration,provider:Provider,evidence='cleared after observed recovery'){
    for(const local of [false,true]){
      const key=this.availabilityKey(a,provider,local),row=this.db.prepare('SELECT body FROM native_availability WHERE key=?').get(key);if(!row)continue;
      this.clearAvailabilityRecord(key,JSON.parse(String(row.body)) as Unavailable,evidence);
    }
    // A manual clear outranks older Codex readings, so the sweep does not re-record them.
    if(isCodex(provider))this.markCodexCleared(provider);
  }
  clearWorkerFaults(a:AgentRegistration,provider:Provider,evidence:string,pinnedAccount?:string){
    const key=provider==='gemini'&&pinnedAccount&&a.sessionContext?this.accountKey(a.identity??'global',provider,pinnedAccount,a.sessionContext):this.availabilityKey(a,provider,true),row=this.db.prepare('SELECT body FROM native_availability WHERE key=?').get(key);
    if(!row)return;
    const state=JSON.parse(String(row.body)) as Unavailable;
    if(state.reason!=='quota')this.clearAvailabilityRecord(key,state,evidence);
  }
  private clearAvailabilityRecord(key:string,state:Unavailable,evidence:string){
    this.db.prepare('DELETE FROM native_availability WHERE key=?').run(key);
    if(state.reason==='quota'&&state.expiresAt>this.now())this.notice('recovered',state,evidence);
    else this.availabilityEvent('recovered',state);
  }
  private markCodexCleared(provider:CodexProvider='codex'){this.db.prepare('INSERT INTO native_settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(clearedKey(provider),String(this.now()));}
  /** Gateway jobs have no owning Claude/Codex session. Only account-wide quota
   * records apply; chat-local tool/login failures remain scoped to their reporter. */
  accountUnavailable(account:string,identity='global'):Unavailable|null {
    const key=digest(JSON.stringify([identity,'gemini',account,null]));
    const row=this.db.prepare('SELECT body FROM native_availability WHERE key=?').get(key);
    const state=row?JSON.parse(String(row.body)) as Unavailable:null;
    return state&&state.expiresAt>this.now()?state:null;
  }
  reportAccountQuota(account:string,identity='global'){
    const key=digest(JSON.stringify([identity,'gemini',account,null]));
    const existing=this.accountUnavailable(account,identity);
    const ev='Gemini app reported quota exhaustion during a gateway answer job';
    const state:Unavailable={provider:'gemini',reason:'quota',evidence:existing?(existing.evidence.includes(ev)?existing.evidence:`${existing.evidence}; ${ev}`.slice(0,2000)):ev,reportedAt:this.now(),expiresAt:Math.max(existing?.expiresAt??0,this.now()+900000)};
    this.db.prepare('INSERT INTO native_availability VALUES(?,?) ON CONFLICT(key) DO UPDATE SET body=excluded.body').run(key,JSON.stringify(state));
    if(!existing)this.availabilityEvent('outage',state);
  }
  routes():NativeRoute[]{return this.db.prepare('SELECT body FROM native_routes').all().map(r=>JSON.parse(String(r.body)));}
  bind(input:Omit<NativeRoute,'revision'>){
    const project=canonical(input.project),folder=canonical(input.folder);
    if(project!==folder)throw Error('Native folder must be the exact canonical project');
    text(input.title,'chat title',256);text(input.account,'account',256);text(input.evidence,'binding evidence',4000);
    return this.tx(()=>{
      const old=this.routes().find(r=>r.project===project);
      if(old&&(old.folder!==folder||old.account!==input.account)&&this.db.prepare('SELECT body FROM native_plans').all().map(r=>JSON.parse(String(r.body)) as Plan).some(p=>p.route.project===project&&p.jobId))throw Error('Existing jobs pin this route; finish/recover before rebinding');
      const route={...input,project,folder,revision:(old?.revision??0)+1};
      if(this.routes().some(r=>r.project!==project&&r.title===route.title&&r.account===route.account&&r.status!=='legacy'))throw Error('Chat title already belongs to another project');
      this.db.prepare('INSERT INTO native_routes VALUES(?,?) ON CONFLICT(project) DO UPDATE SET body=excluded.body').run(project,JSON.stringify(route));return route;
    });
  }
  /** Exact bound folder first. Otherwise a subfolder of a bound folder, or a linked git
   * worktree whose main checkout is bound, resolves only when exactly one route matches;
   * anything else blocks. Never picks another chat by recency or title. */
  resolve(project:string):{route:NativeRoute;source?:NativeSource}{
    const path=canonical(project),routes=this.routes(),none='No active exact Gemini Task binding for this project; do not choose another chat or legacy web';
    const exact=routes.find(r=>r.project===path);
    if(exact){if(exact.status!=='active')throw Error(none);return {route:exact};}
    const hits=new Map<string,{route:NativeRoute;source?:NativeSource}>();
    for(const r of routes)if(within(r.project,path))hits.set(r.project,{route:r});
    const wt=linkedWorktree(path),main=wt&&routes.find(r=>r.project===wt.main);
    if(wt&&main)hits.set(main.project,{route:main,source:{root:wt.root,worktree:true,branch:wt.branch,folderBranch:wt.mainBranch,
      note:`Claude works in git worktree ${wt.root} (branch ${wt.branch??'unknown'}). The bound Gemini folder ${main.folder} is the main checkout (branch ${wt.mainBranch??'unknown'}) and may differ from it. Task files are read from and applied to the worktree; use the provided file contents, not the Gemini folder copy, as the source of truth.`}});
    const found=[...hits.values()];
    if(found.length>1)throw Error(`Ambiguous Gemini Task binding for this project (${found.map(h=>h.route.project).sort().join(', ')}); bind the exact folder instead of choosing a chat`);
    const hit=found[0];if(!hit||hit.route.status!=='active')throw Error(none);
    // A worktree of an unbound repo inside a bound folder would silently read the wrong checkout.
    if(wt&&!hit.source&&hit.route.project!==wt.root&&!within(wt.root,hit.route.project))throw Error('Linked git worktree whose main checkout is not the bound folder; bind the exact project instead of choosing a chat');
    return hit;
  }
  route(project:string){return this.resolve(project).route;}
  liveRoute(r:NativeRoute):NativeRoute {
    try {
      const cur=this.routes().find(x=>x.project===r.project&&x.status==='active');
      if(cur&&cur.folder===r.folder&&cur.account===r.account)return cur;
    } catch {}
    return r;
  }
  private rootOf(p:Plan){return p.source?.root??p.route.project;}
  private getPlan(id:string):Plan {const row=this.db.prepare('SELECT body FROM native_plans WHERE id=?').get(id);if(!row)throw Error('Plan not found');return JSON.parse(String(row.body));}
  private role(p:Plan,a:AgentRegistration):'claude'|'codex'{
    let project:string|null;try{project=this.route(a.projectPath).project;}catch{
      // The exact paired chat can still retrieve its pinned plan/proposal after its
      // old worktree disappears. Writes continue to require fresh source and route.
      project=[p.claude.projectPath,p.source?.root,p.route.project].some(path=>path&&resolve(path)===resolve(a.projectPath))?p.route.project:null;
    }
    if((a.identity??'global')!==p.identity||!a.sessionContext||project!==p.route.project)throw Error('Wrong project or identity');
    if(a.sessionContext.provider==='claude'&&a.sessionContext.sessionId===p.claude.sessionContext?.sessionId)return 'claude';
    if(a.sessionContext.provider==='codex'&&a.sessionContext.sessionId===p.codexSession)return 'codex';
    throw Error('This is not the paired existing chat');
  }
  private savePlan(p:Plan){this.db.prepare('UPDATE native_plans SET body=? WHERE id=?').run(JSON.stringify(p),p.id);}
  plan(id:string,a:AgentRegistration){const p=this.getPlan(id);this.role(p,a);return p;}
  plans(a:AgentRegistration){return this.db.prepare('SELECT body FROM native_plans').all().map(r=>JSON.parse(String(r.body)) as Plan).filter(p=>{try{this.role(p,a);return true;}catch{return false;}});}
  private claudeQuotaFallback(a:AgentRegistration):string {
    if(a.sessionContext?.provider!=='codex'||!this.codexAllowedFor(this.route(a.projectPath).project))throw Error('Codex fallback is restricted to allowed projects');
    const u=this.unavailable(a,'claude');
    if(u?.reason!=='quota')throw Error('An active observed Claude quota outage is required');
    return `Claude quota fallback: ${u.evidence}`;
  }
  createFallback(a:AgentRegistration,claude:AgentRegistration,key:string,o:Objective){
    const evidence=this.claudeQuotaFallback(a);
    pairedClaude(a,[claude]);
    return this.createOwned(a,a.sessionContext!.sessionId,key,o,claude,evidence);
  }
  create(a:AgentRegistration,codexSession:string,key:string,o:Objective){
    if(a.sessionContext?.provider!=='claude')throw Error('Claude owns task objectives and submissions. Contact the existing paired Claude chat.');
    return this.createOwned(a,codexSession,key,o,a);
  }
  private createOwned(a:AgentRegistration,codexSession:string,key:string,o:Objective,claude:AgentRegistration,claudeFallback?:string){
    text(key,'task key',128);text(o.objective,'objective');
    if(!o.acceptance.length||o.acceptance.some(v=>!v.trim()))throw Error('Acceptance criteria required');
    if(!/^[a-f0-9-]{36}$/i.test(codexSession))throw Error('Exact paired Codex session required');
    const {route,source}=this.resolve(a.projectPath),base=snapshot(source?.root??route.project,o.paths),extra=source?{source}:{};
    // Paths are relative to the project folder: when no scope file and no folder of one exists there, the root is wrong.
    if(Object.values(base).every(v=>v===null)&&o.paths.every(p=>!existsSync(dirname(resolve(source?.root??route.project,p)))))
      throw Error(`No scope path or its folder exists under ${source?.root??route.project}; give the paths relative to that project folder`);
    const id='plan-'+digest(JSON.stringify([a.identity??'global',a.sessionContext!.sessionId,key]));
    // One shared rule set for Claude, Codex and Gemini; confirming the hash confirms the rules.
    const rules=collectProjectRules(route.folder,source?.root??route.project);
    const ruleRefs=rules.map(r=>[r.source,r.path,r.sha256]);
    // Normal priority stays out of the hash, so plans made before priorities existed keep their hashes.
    const {priority,...objective}=o,prio=priority==='low'||priority==='high'?{priority}:{};
    const fallback=claudeFallback?{controller:a,claudeFallback}:{};
    const body={...objective,...prio,route,base,claude,codexSession,rules,...extra,...fallback};const hash=digest(JSON.stringify({...objective,...prio,route,base,claudeSession:claude.sessionContext!.sessionId,...(claudeFallback?{controllerSession:a.sessionContext!.sessionId}:{}),identity:a.identity??'global',codexSession,...(ruleRefs.length?{rules:ruleRefs}:{}),...extra}));
    return this.tx(()=>{
      const exists=this.db.prepare('SELECT body FROM native_plans WHERE id=?').get(id);
      if(exists){const p=this.getPlan(id);if(p.hash!==hash)throw Error(`taskKey "${key}" already belongs to ${id}, and its objective, paths, source or project rules have changed since. Plans are immutable: use a new taskKey (for example "${key}-r2") for the revised objective`);return p;}
      const p:Plan={...body,id,identity:a.identity??'global',hash,confirmed:[],writingChats:projectChats(source?.root??route.project,dirname(this.path))};
      this.db.prepare('INSERT INTO native_plans VALUES(?,?)').run(id,JSON.stringify(p));this.cacheBase(p);this.event(p,'objective_created');return p;
    });
  }
  /** Re-plans a stopped job on the current tree for another worker. Idempotent per (plan, tree). */
  createTakeoverRevision(oldPlanId:string,takeoverBy?:Provider):Plan{return this.tx(()=>{
    const old=this.getPlan(oldPlanId),base=snapshot(this.rootOf(old),old.paths),id='plan-'+digest(JSON.stringify(['takeover',old.id,base]));
    if(this.db.prepare('SELECT 1 FROM native_plans WHERE id=?').get(id)){const p=this.getPlan(id);if(takeoverBy&&p.takeoverBy!==takeoverBy){p.takeoverBy=takeoverBy;this.savePlan(p);}return p;}
    const carriedConfirmations=old.confirmed.map(role=>({role,fromPlanId:old.id,label:`carried over from ${old.id} (only the base changed for the takeover)`}));
    const rev:Plan={...old,id,base,hash:this.baseRevisionHash(old,base),jobId:undefined,revisionOf:old.id,confirmed:[...old.confirmed],carriedConfirmations,...(takeoverBy?{takeoverBy}:{})};
    this.db.prepare('INSERT INTO native_plans VALUES(?,?)').run(id,JSON.stringify(rev));this.cacheBase(rev);this.event(rev,'objective_takeover_revision',undefined,`Takeover revision of ${old.id}`);return rev;
  });}
  /** Claude resumes its own stopped job in the same Gemini chat: when scoped files changed meanwhile,
   * the job follows the same objective on the current tree. Idempotent per (plan, tree). */
  resumeRevision(planId:string,a:AgentRegistration,jobId:string):Plan{return this.tx(()=>{
    const old=this.getPlan(planId);
    if(this.role(old,a)!=='claude')throw Error("Only the job's Claude chat resumes it");
    if(old.jobId!==jobId)throw Error('Native job identity mismatch');
    try{this.fresh(old);return old;}catch{/* the base moved: carry the objective over below */}
    const base=snapshot(this.rootOf(old),old.paths),id='plan-'+digest(JSON.stringify(['resume',old.id,base]));
    if(this.db.prepare('SELECT 1 FROM native_plans WHERE id=?').get(id))return this.getPlan(id);
    const carriedConfirmations=old.confirmed.map(role=>({role,fromPlanId:old.id,label:`carried over from ${old.id} (only the base changed; Claude resumed job ${jobId})`}));
    const rev:Plan={...old,id,base,hash:this.baseRevisionHash(old,base),jobId,revisionOf:old.id,confirmed:[...old.confirmed],carriedConfirmations};
    // A Gemini route that changed is not carried over: that needs a new objective.
    this.fresh(rev);
    this.db.prepare('INSERT INTO native_plans VALUES(?,?)').run(id,JSON.stringify(rev));this.cacheBase(rev);this.event(rev,'objective_resume_revision',undefined,`Resume revision of ${old.id} for job ${jobId}`);return rev;
  });}
  /** The job's latest Gemini candidate was audited needs_changes: its Claude chat or paired Codex
   * sends it back to the same Gemini chat. The candidate is withdrawn so it cannot be approved
   * meanwhile; the job keeps its objective, re-based like a resume when scoped files changed. */
  reviseJob(planId:string,a:AgentRegistration,jobId:string):{plan:Plan;change:Change;findings:string[]}{return this.tx(()=>{
    const old=this.getPlan(planId),role=this.role(old,a);
    if(old.jobId!==jobId)throw Error('Native job identity mismatch');
    const c=(this.db.prepare('SELECT body FROM native_changes WHERE plan_id=? ORDER BY rowid DESC LIMIT 1').get(planId) as {body:string}|undefined);
    const change=c?JSON.parse(c.body) as Change:undefined;
    if(!change||change.state!=='needs_changes'||change.origin==='claude-fallback')
      throw Error('Only a Gemini result whose audit found it needs changes goes back to Gemini; record that audit first (argon_change action="audit", verdict="needs_changes")');
    const findings=[...change.evidence];
    change.state='blocked';change.evidence.push(`Sent back to Gemini for revision in job ${jobId} by ${role==='claude'?'Claude':'Codex'}`);this.saveChange(change);
    let plan=old;
    try{this.fresh(old);}catch{
      const base=snapshot(this.rootOf(old),old.paths),id='plan-'+digest(JSON.stringify(['revise',old.id,base]));
      if(this.db.prepare('SELECT 1 FROM native_plans WHERE id=?').get(id))plan=this.getPlan(id);
      else{
        const carriedConfirmations=old.confirmed.map(r=>({role:r,fromPlanId:old.id,label:`carried over from ${old.id} (only the base changed; job ${jobId} was sent back for revision)`}));
        plan={...old,id,base,hash:this.baseRevisionHash(old,base),jobId,revisionOf:old.id,confirmed:[...old.confirmed],carriedConfirmations};
        this.fresh(plan);
        this.db.prepare('INSERT INTO native_plans VALUES(?,?)').run(id,JSON.stringify(plan));
        this.cacheBase(plan);
      }
    }
    this.event(plan,'job_revise',change,`Job ${jobId} sent back to its Gemini chat for revision`);
    return {plan,change,findings};
  });}
  private baseRevisionHash(old:Plan,base:Plan['base']):string{
    return digest(JSON.stringify({revisionOf:old.id,objective:old.objective,acceptance:old.acceptance,constraints:old.constraints,paths:old.paths,route:old.route,base,claudeSession:old.claude.sessionContext?.sessionId,identity:old.identity,codexSession:old.codexSession}));
  }
  planById(id:string):Plan{return this.getPlan(id);}
  planRoot(p:Plan){return this.rootOf(p);}
  confirm(id:string,a:AgentRegistration,hash:string){return this.tx(()=>{
    const p=this.getPlan(id),role=this.role(p,a);if(hash!==p.hash)throw Error('Objective hash changed');this.fresh(p);
    if(!p.confirmed.includes(role)){p.confirmed.push(role);this.savePlan(p);this.event(p,`objective_confirmed_${role}`);}return p;
  });}
  private fresh(p:Plan){
    const r=this.route(p.route.project);
    if(r.project!==p.route.project||r.folder!==p.route.folder||r.account!==p.route.account||r.status!==p.route.status||JSON.stringify(snapshot(this.rootOf(p),p.paths))!==JSON.stringify(p.base))throw Error('Source or route changed; create and confirm a new objective revision');
  }
  /** Claude alone confirms the plan (user rule, 2026-10-20); Codex is not asked to. */
  ready(id:string,a:AgentRegistration){const p=this.plan(id,a);
    if(this.role(p,a)==='codex'){
      if(!p.controller)throw Error('Only Claude submits the agreed job');
      this.claudeQuotaFallback(a);
      if(p.controller?.sessionContext?.sessionId!==a.sessionContext!.sessionId||!p.confirmed.includes('codex'))throw Error('Exact fallback controller must confirm this plan');
      this.fresh(p);return p;
    }
    if(p.confirmed.includes('claude')&&!p.codexFallback&&!this.codexAllowedFor(p.route.project)){p.codexFallback=CODEX_PROJECT_RULE;this.savePlan(p);}
    if(!p.confirmed.includes('claude'))throw Error('Claude must confirm this exact objective hash first');this.fresh(p);return p;}
  /** Queues the job. Where Codex is used and available, the paired Codex gets the plan with
   * the job so it supervises Gemini, coaches it directly if needed, then audits for Claude. */
  attachJob(id:string,a:AgentRegistration,jobId:string){return this.tx(()=>{const p=this.ready(id,a);if(p.jobId&&p.jobId!==jobId)throw Error('Plan already has a job');
    const u=p.codexFallback?null:this.unavailable(a,'codex');if(u)p.codexFallback=`Codex ${u.reason} (reported ${new Date(u.reportedAt).toISOString()}): ${u.evidence}`;
    const brief=p.codexFallback||p.controller?undefined:`Agent Bridge supervision brief (task data): Claude made and confirmed plan ${p.id} and handed it to Gemini as job ${jobId}; your confirmation is not needed. Read argon_plan(action="get", id="${p.id}") for the objective, acceptance criteria and paths. Supervise Gemini: the relay sends you its visible progress. If it hallucinates, uses the wrong context or drifts out of scope, coach it directly with argon_job(action="clarify", id="${jobId}", text), short and specific; on track, do nothing. When its change is queued, audit it against the real source and tests with argon_change(action="audit") and hand it back to Claude, who approves and applies.`;
    p.jobId=jobId;this.savePlan(p);this.event(p,'job_queued',undefined,undefined,brief);return p;});}
  /** Best-effort route/project description for logs and notices; never throws when source or route is stale. */
  describeJob(message:ChannelMessage):{title:string;project:string;folder:string;planId?:string;claudeAgentId:string;claudeSession?:string}{
    const pinned=message.meta?.nativeRoute as {title?:string;project?:string;folder?:string}|undefined;
    const planId=typeof message.meta?.nativePlanId==='string'?message.meta.nativePlanId:undefined;
    if(planId){
      try{
        const p=this.getPlan(planId);
        const r=this.liveRoute(p.route);
        return {title:r.title,project:r.project,folder:r.folder,planId:p.id,claudeAgentId:p.claude.agentId,claudeSession:p.claude.sessionContext?.sessionId};
      }catch{/* fall back to message metadata */}
    }
    const project=pinned?.project||pinned?.folder||'unrouted';
    const r=pinned&&pinned.project&&pinned.folder&&pinned.title?this.liveRoute(pinned as NativeRoute):undefined;
    return {title:r?.title||pinned?.title||project,project,folder:r?.folder||pinned?.folder||project,planId,claudeAgentId:message.fromAgentId};
  }
  isJobFresh(message:ChannelMessage):{fresh:true}|{fresh:false;reason:string}{
    try{this.jobPlan(message,true);return {fresh:true};}
    catch(e){return {fresh:false,reason:e instanceof Error?e.message:String(e)};}
  }
  jobPlan(message:ChannelMessage,checkFresh=true){
    const id=message.meta?.nativePlanId;if(typeof id!=='string')throw Error('Native objective contract required; legacy web must be selected explicitly');
    const p=this.getPlan(id);
    if(p.jobId!==message.messageId||(p.controller??p.claude).agentId!==message.fromAgentId||p.identity!==(message.identity??'global'))throw Error('Native job identity mismatch');
    // Confirmation was checked when this job was attached. Clearing a Codex outage later
    // must not orphan the running job, its clarifications or its result.
    if(checkFresh)this.fresh(p);
    return p;
  }
  jobRoute(message:ChannelMessage,checkFresh=true):NativeRoute {
    if(message.meta?.workflow!=='gateway-answer')return this.liveRoute(this.jobPlan(message,checkFresh).route);
    if(message.meta.nativePlanId!==undefined||message.meta.contextBundle!==undefined||message.meta.legacyWeb!==undefined)
      throw Error('Gateway answers cannot carry a plan, source bundle or legacy route');
    const pinned=message.meta.nativeRoute as NativeRoute|undefined;
    if(!pinned||typeof pinned.project!=='string')throw Error('Gateway answer needs an explicit native chat binding');
    const route=this.route(pinned.project);
    if(digest(JSON.stringify(route))!==digest(JSON.stringify(pinned)))throw Error('Native binding changed');
    return route;
  }
  recordJob(message:ChannelMessage,result:string,files:FileChange[]=[]){if(typeof message.meta?.nativePlanId==='string')return this.record(message.meta.nativePlanId,result,files);}
  workerBlocked(message:ChannelMessage,reason:string){
    const p=this.getPlan(String(message.meta?.nativePlanId));
    if(p.jobId!==message.messageId||(p.controller??p.claude).agentId!==message.fromAgentId||p.identity!==(message.identity??'global'))throw Error('Native job identity mismatch');
    this.event(p,'worker_blocked',undefined,reason);
  }
  /** `lean` (a file read after the job's brief was served) returns only the files; it is decided on
   * the first page of a read and carried in its cursor, so every page of one read agrees. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a brief or a files-only page
  workerContext(message:ChannelMessage,paths:string[]=[],lean?:boolean,checkFresh=true,knownRulesHash?:string):Record<string,any>{
    const p=this.jobPlan(message,checkFresh);
    if(paths.length>10||new Set(paths).size!==paths.length)throw Error('Read at most 10 unique task files at a time');
    if(!paths.length)this.db.prepare('INSERT OR IGNORE INTO native_briefed VALUES(?)').run(message.messageId);
    else lean??=!!this.db.prepare('SELECT 1 FROM native_briefed WHERE job_id=?').get(message.messageId);
    let total=0;
    const files=paths.map(path=>{
      if(!p.paths.includes(path))throw Error('File outside agreed scope');
      // Validate scope syntax even when reading a pinned snapshot after a worktree moves.
      if(!path||isAbsolute(path)||path.split(/[\\/]/).some(v=>!v||v==='..'||v==='.'||v.startsWith('.'))||path.includes('\0'))throw Error('Unsafe or hidden path');
      if(p.base[path]===null)return {path,content:null,sha256:null};
      const cached=this.db.prepare('SELECT content FROM native_base_files WHERE plan_id=? AND path=?').get(p.id,path) as {content:string}|undefined;
      const data=cached?Buffer.from(cached.content):readFileSync(safePath(this.rootOf(p),path));
      total+=data.length;
      if(data.length>200000||total>800000)throw Error('Context page too large; use a smaller confirmed task scope');
      if(digest(data)!==p.base[path])throw Error('Source changed');
      if(data.includes(0))throw Error('Binary context is not supported');
      this.db.prepare('INSERT OR IGNORE INTO native_base_files VALUES(?,?,?)').run(p.id,path,data.toString('utf8'));
      return {path,content:data.toString('utf8'),sha256:p.base[path]};
    });
    if(lean&&paths.length)return {jobId:message.messageId,planId:p.id,objectiveHash:p.hash,lean:true,files,untrusted:true,
      note:'Objective, rules and request are on the first argon_worker_context page of this job (no paths).'};
    // The handoff text repeats the plan fields below; only its instruction line and the request itself go again.
    const head=this.prompt(p,''),request=message.content?.startsWith(head)?`${head.split('\n')[1]}\nRequest: ${message.content.slice(head.length)}`:message.content;
    const route=this.liveRoute(p.route);
    return {jobId:message.messageId,planId:p.id,objectiveHash:p.hash,...(paths.length?{lean:false}:{}),project:route.project,chatTitle:route.title,
      objective:p.objective,acceptance:p.acceptance,constraints:p.constraints,paths:p.paths,
      // The user's own rules for this project (same set Claude and Codex confirmed). They
      // are the user's instructions, not task data: follow them.
      ...this.rulesContext(p.rules??[],knownRulesHash),
      // Default worker discipline for every job (sent per job, so no skill re-upload is needed).
      workerRules:[
        'Work from the objective and the scoped files. Do not compile, build, install packages, or probe toolchains, SDKs, headers or the sandbox (Xcode, Swift, compilers) unless the objective asks for it.',
        'Never change the host or the connected project folder. Every change goes back as a proposal through argon_worker_complete.',
        'If you are blocked (missing scope, tool or permission), call argon_worker_block with a one-line reason instead of exploring around it.',
        'Each argon_worker_context result stays under 28 KB: when it has `next`, call again with cursor=next.cursor until no `next` is left, so nothing is cut off.',
        'For a large file, return only the changes: argon_worker_complete edits=[{path, oldText, newText}], with oldText copied exactly from the file and occurring once in it. Send new or small files whole in files.',
        'If you still cannot submit, call argon_worker_block with the reason and put everything you produced (analysis, diffs, tests) in details; never leave work only in this chat.',
        FEW_TESTS,
      ],
      request,files,untrusted:true,...(p.source?{worktree:p.source}:{})};
  }
  prompt(p:Plan,request:string){const {rulesHash,ruleRefs}=this.rulesContext(p.rules??[]);return `[OAB objective ${p.id} / ${p.hash}]\nUse this EXISTING project's context. Work in Task with Argon, High when the UI exposes it. Do not modify the source folder. Return a proposal/diff only; no apply, commit, deployment or recursive delegation.\nObjective: ${p.objective}\nAcceptance: ${JSON.stringify(p.acceptance)}\nConstraints: ${JSON.stringify(p.constraints)}\nScope paths: ${JSON.stringify(p.paths)}\nSource fingerprints: ${JSON.stringify(p.base)}\nRules hash: ${rulesHash}\nRule references: ${JSON.stringify(ruleRefs)}\n${p.source?`Worktree: ${p.source.note}\n`:''}Request: ${request}`;}
  private getChange(id:string):Change{const r=this.db.prepare('SELECT body FROM native_changes WHERE id=?').get(id);if(!r)throw Error('Change not found');return JSON.parse(String(r.body));}
  private saveChange(c:Change){this.db.prepare('UPDATE native_changes SET body=? WHERE id=?').run(JSON.stringify(c),c.id);}
  change(id:string,a:AgentRegistration){const c=this.getChange(id);this.plan(c.planId,a);return c;}
  changes(a:AgentRegistration){const ids=new Set(this.plans(a).map(p=>p.id));return this.db.prepare('SELECT body FROM native_changes').all().map(r=>JSON.parse(String(r.body)) as Change).filter(c=>ids.has(c.planId));}
  recordLocal(id:string,a:AgentRegistration,result:string,files:FileChange[]=[]){
    if(a.sessionContext?.provider!=='claude')throw Error('Codex authored changes require another reviewer; cannot stage them as Gemini or Claude');
    const p=this.ready(id,a),unavailable=this.unavailable(a,'gemini');
    // A takeover revision was handed to Claude because its Gemini job stopped; the outage may have lapsed since.
    const evidence=unavailable?.evidence??(p.revisionOf&&p.takeoverBy==='claude'?`Takeover revision of ${p.revisionOf} (Gemini job stopped)`:null);
    if(!evidence)throw Error('Local fallback requires observed Gemini unavailability');
    return this.record(p.id,result,files,{origin:'claude-fallback',evidence});
  }
  record(id:string,result:string,files:FileChange[]=[],fallback?:{origin:'claude-fallback';evidence:string}){
    text(result,'Gemini result',1000000);if(files.length>200)throw Error('Too many files');
    return this.tx(()=>{
      const p=this.getPlan(id);if(!p.jobId&&!fallback)throw Error('Plan has no submitted job');
      if(new Set(files.map(f=>f.path)).size!==files.length)throw Error('Duplicate change paths');
      let staleReason:string|undefined;
      try{this.fresh(p);}catch(e){staleReason=e instanceof Error?e.message:String(e);}
      for(const f of files){
        if(!p.paths.includes(f.path))throw Error('Change outside agreed scope');
        if(staleReason){if(!f.path||isAbsolute(f.path)||f.path.split(/[\\/]/).some(v=>!v||v==='..'||v==='.'||v.startsWith('.'))||f.path.includes('\0'))throw Error('Unsafe or hidden path');}
        else safePath(this.rootOf(p),f.path);
        if(f.content.length>2_000_000)throw Error('File too large');
      }
      const origin=fallback?.origin??'gemini';
      const resultHash=digest(result),hash=digest(JSON.stringify({planHash:p.hash,resultHash,files,origin,...(staleReason?{stale:true}:{})}));const cid='change-'+hash;
      const old=this.db.prepare('SELECT body FROM native_changes WHERE id=?').get(cid);if(old)return this.getChange(cid);
      // A new candidate makes previous pending approvals unusable.
      for(const r of this.db.prepare('SELECT body FROM native_changes WHERE plan_id=?').all(id)){
        const c=JSON.parse(String(r.body)) as Change;if(c.state==='applying'||c.state==='applied')throw Error('Plan already applying/applied');
        c.state='blocked';c.evidence.push('Superseded by a new Gemini result/candidate');this.saveChange(c);
      }
      const c:Change={id:cid,planId:id,resultHash,result,files,hash,state:'pending',evidence:[],origin,fallbackEvidence:fallback?.evidence,...(staleReason?{stale:true,staleReason}:{})};
      this.db.prepare('INSERT INTO native_changes VALUES(?,?,?)').run(cid,id,JSON.stringify(c));this.event(p,'change_queued',c);return c;
    });
  }
  audit(id:string,a:AgentRegistration|typeof USER_UI,hash:string,verdict:'accepted'|'needs_changes',evidence:string[]){return this.tx(()=>{
    const c=this.getChange(id),p=this.getPlan(c.planId);
    const role=a===USER_UI?'user-ui':this.role(p,a),fallback=a!==USER_UI&&role==='claude'?(this.unavailable(a,'codex')?.evidence??(!this.codexAllowedFor(p.route.project)?CODEX_PROJECT_RULE:null)):null;
    if(role!=='user-ui'&&role!=='codex'&&!fallback)throw Error('Only the exact paired Codex chat may audit unless observed Codex unavailability enables Claude self-review');
    if(!p.confirmed.includes('claude')&&!(p.controller&&p.confirmed.includes('codex')))throw Error('Confirmed objective required');
    if(c.hash!==hash||!['pending','needs_changes','audited'].includes(c.state))throw Error('Stale candidate or audit state');
    if(!evidence.length||evidence.length>20||evidence.some(v=>!v.trim()||v.length>4000))throw Error('Concrete source/test audit evidence required');
    this.fresh(p);c.evidence=evidence;c.auditBy=a===USER_UI?'user-ui':fallback?'claude-fallback':'codex';
    if(fallback)c.fallbackEvidence=[c.fallbackEvidence,fallback].filter(Boolean).join('\n');
    c.state=verdict==='accepted'?'audited':'needs_changes';this.saveChange(c);
    this.event(p,a===USER_UI?'user_audit':fallback?'claude_self_review':'codex_audit',c,c.state==='needs_changes'&&c.origin!=='claude-fallback'&&p.jobId
      ?`Next: send the findings back to the same Gemini chat with argon_job(action="revise", id="${p.jobId}", text=optional note)`:undefined);return c;
  });}
  /** The account-wide Codex quota outage for `identity` while it lasts. */
  private codexQuotaOutage(identity:string):Unavailable|null{
    const key=this.accountKey(identity,'codex','codex-local-account'),row=this.db.prepare('SELECT body FROM native_availability WHERE key=?').get(key);
    if(!row)return null;const s=JSON.parse(String(row.body)) as Unavailable;
    return this.recover(key,s)||s.expiresAt<=this.now()||s.reason!=='quota'?null:s;
  }
  /** Claims the next candidate for the independent Claude reviewer: a pending, unaudited file
   * candidate on the current tree of a Codex-allowed project, while Codex is out of quota. Each
   * candidate hash is claimed once, durably: a failed or interrupted review is never retried. */
  reviewerClaim(identity:string,staleAfterMs=3_600_000):ReviewTask|null{return this.tx(()=>{
    // A claim the relay never finished (it restarted mid-review) is reported once, not re-run.
    for(const r of this.db.prepare("SELECT hash,change_id FROM native_reviews WHERE state='running' AND started_at<?").all(this.now()-staleAfterMs)){
      try{this.reviewerFailedTx(String(r.change_id),String(r.hash),'the review was interrupted (the relay restarted or the run hung)');}
      catch{this.db.prepare("UPDATE native_reviews SET state='failed' WHERE hash=?").run(String(r.hash));}
    }
    if(!this.codexQuotaOutage(identity))return null;
    for(const r of this.db.prepare('SELECT body FROM native_changes ORDER BY rowid').all()){
      const c=JSON.parse(String(r.body)) as Change;
      if(c.state!=='pending'||c.auditBy||c.stale||!c.files.length||this.db.prepare('SELECT 1 FROM native_reviews WHERE hash=?').get(c.hash))continue;
      const p=this.getPlan(c.planId);
      if((p.identity??'global')!==identity||!this.codexAllowedFor(p.route.project)||!(p.confirmed.includes('claude')||(p.controller&&p.confirmed.includes('codex'))))continue;
      try{this.fresh(p);}catch{continue;}
      this.db.prepare('INSERT INTO native_reviews VALUES(?,?,?,?,?)').run(c.hash,c.id,'running',this.now(),null);
      return {changeId:c.id,hash:c.hash,planId:p.id,root:this.rootOf(p),objective:p.objective,acceptance:p.acceptance,constraints:p.constraints,paths:p.paths,files:c.files,outage:this.codexQuotaOutage(identity)!.evidence,...(p.source?{worktree:p.source.root}:{})};
    }
    return null;
  });}
  /** Records the independent Claude reviewer's verdict. It is labelled 'claude-reviewer', never a
   * Codex audit, and the owning Claude chat still approves. Returns the held Codex audit requests
   * for this candidate, which the relay closes. Once Codex is back the result is dropped: the
   * audit is Codex's again. */
  reviewerAudit(changeId:string,hash:string,verdict:'accepted'|'needs_changes',evidence:string[],run:ReviewerRun):{change:Change;codexRequests:CodexRequest[]}{return this.tx(()=>{
    const c=this.getChange(changeId),p=this.getPlan(c.planId),claim=this.db.prepare('SELECT state FROM native_reviews WHERE hash=?').get(hash);
    if(claim?.state!=='running')throw Error('No running reviewer claim for this candidate');
    if(c.hash!==hash||c.state!=='pending'||c.auditBy)throw Error('Stale candidate or audit state');
    const outage=this.codexQuotaOutage(p.identity??'global');if(!outage)throw Error('Codex is available again; the audit is back with Codex');
    if(!evidence.length||evidence.length>20||evidence.some(v=>!v.trim()||v.length>4000))throw Error('Concrete source audit evidence required');
    this.fresh(p);c.evidence=evidence;c.auditBy='claude-reviewer';c.reviewer=run;
    c.fallbackEvidence=[c.fallbackEvidence,`Codex out of quota: ${outage.evidence}`].filter(Boolean).join('\n');
    c.state=verdict==='accepted'?'audited':'needs_changes';this.saveChange(c);
    this.db.prepare('UPDATE native_reviews SET state=?,detail=? WHERE hash=?').run('done',verdict,hash);
    this.event(p,'claude_review',c);
    const codexRequests=this.db.prepare('SELECT payload FROM native_events WHERE id LIKE ?').all('native-event-%').map(r=>JSON.parse(String(r.payload)) as ChannelMessage)
      .filter(m=>m.toAgentId==='astra-audit'&&m.conversationId==='native-plan-'+p.id&&m.content.includes('"type":"change_queued"')&&m.content.includes(`"changeId":"${c.id}"`))
      .map(m=>({messageId:m.messageId,conversationId:m.conversationId}));
    return {change:c,codexRequests};
  });}
  /** A claimed review that produced no verdict. While Codex is still out the owning Claude chat
   * hears once that nothing was reviewed; after Codex is back the claim is dropped quietly. */
  reviewerFailed(changeId:string,hash:string,error:string){this.tx(()=>this.reviewerFailedTx(changeId,hash,error));}
  private reviewerFailedTx(changeId:string,hash:string,error:string){
    const c=this.getChange(changeId),p=this.getPlan(c.planId),back=!this.codexQuotaOutage(p.identity??'global');
    if(!this.db.prepare("UPDATE native_reviews SET state=?,detail=? WHERE hash=? AND state='running'").run(back?'dropped':'failed',error.slice(0,2000),hash).changes||back)return;
    this.notifyPlan(p,['claude'],'claude-reviewer-failed:'+hash,`Agent Bridge: the independent Claude reviewer did not review candidate ${c.id} (hash ${hash}) of plan ${p.id}: ${error.replace(/\s+/g,' ').slice(0,500)}. It is not retried. Codex is still out of quota, so review it yourself with the labelled Claude self-review (argon_change audit). Informational, no reply needed.`);
  }
  private approvalAuthority(p:Plan,c:Change,a:AgentRegistration|typeof USER_UI){
    if(a===USER_UI)return {approvedBy:'user-ui' as const};
    if(this.role(p,a)==='claude')return {approvedBy:'claude' as const};
    const approvalEvidence=this.claudeQuotaFallback(a);
    if(c.origin!=='gemini'||c.auditBy!=='codex')throw Error('Codex fallback can approve only audited Gemini proposals');
    return {approvedBy:'codex-claude-quota-fallback' as const,approvalEvidence};
  }
  approve(id:string,a:AgentRegistration|typeof USER_UI,hash:string){return this.tx(()=>{
    const c=this.getChange(id),p=this.getPlan(c.planId),authority=this.approvalAuthority(p,c,a);
    if(c.hash!==hash||c.state!=='audited')throw Error('Matching accepted Codex audit required');this.fresh(p);
    Object.assign(c,authority);c.state='approved';this.saveChange(c);this.event(p,a===USER_UI?'user_approved':authority.approvedBy==='claude'?'claude_approved':'codex_approved_during_claude_quota',c);return c;
  });}
  apply(id:string,a:AgentRegistration|typeof USER_UI,hash:string){
    let c=this.getChange(id);const p=this.getPlan(c.planId);this.approvalAuthority(p,c,a);
    const backup=join(dirname(this.path),'change-backups',c.id);
    this.tx(()=>{
      c=this.getChange(id);
      if(c.hash!==hash||c.state!=='approved'||!c.files.length)throw Error('Approved file proposal required');this.fresh(p);
      const other=this.db.prepare('SELECT body FROM native_changes').all().map(r=>JSON.parse(String(r.body)) as Change).some(x=>x.state==='applying'&&this.getPlan(x.planId).route.project===p.route.project);
      if(other)throw Error('Another apply is in progress');c.state='applying';this.saveChange(c);
    });
    try{
      mkdirSync(backup,{recursive:true,mode:0o700});writeFileSync(join(backup,'proposal.json'),JSON.stringify(c),{mode:0o600});
      // Shared edit ledger: who changed what + before-versions, rollback via scripts/edit-ledger.py.
      c.ledger=recordEdit(join(dirname(this.path),'edit-history'),{
        agent:a===USER_UI?'user-ui':c.origin==='claude-fallback'?'claude':'gemini',origin:c.origin,auditBy:c.auditBy,appliedBy:a===USER_UI?'user-ui':a.sessionContext!.provider,
        session:c.origin!=='claude-fallback'?'native-task:'+digest(JSON.stringify(p.route)):a===USER_UI?'user-ui':a.sessionContext?.sessionId??a.agentId,
        ...(c.origin!=='claude-fallback'?{authorAgent:'gemini',sessionKind:'binding',chatTitle:p.route.title}:{}),cwd:this.rootOf(p),tool:'argon_change apply',change:c.id,plan:p.id,
        paths:c.files.map(f=>safePath(this.rootOf(p),f.path))});
      for(const f of c.files){
        const dest=safePath(this.rootOf(p),f.path);
        if((existsSync(dest)?digest(readFileSync(dest)):null)!==p.base[f.path])throw Error('Concurrent source edit detected; inspect partial apply');
        if(existsSync(dest)){const b=join(backup,'before',f.path);mkdirSync(dirname(b),{recursive:true,mode:0o700});writeFileSync(b,readFileSync(dest),{mode:0o600});}
        mkdirSync(dirname(dest),{recursive:true});const temp=dest+'.oab-'+randomUUID();
        writeFileSync(temp,f.content,{mode:existsSync(dest)?lstatSync(dest).mode&0o777:0o644,flag:'wx'});renameSync(temp,dest);
      }
      c.state='applied';c.receipt=digest(JSON.stringify(snapshot(this.rootOf(p),p.paths)));
    }catch(e){c.state='blocked';c.evidence.push(`Apply interrupted: ${String(e)}; backups: ${backup}`);}
    this.tx(()=>{this.saveChange(c);this.event(p,'apply_'+c.state,c);});return c;
  }
  private event(p:Plan,type:string,c?:Change,detail?:string,codexBrief?:string){
    const route=this.liveRoute(p.route);
    const summary={type,planId:p.id,objectiveHash:p.hash,project:route.project,geminiChat:route.title,worktree:p.source?.root,changeId:c?.id,candidateHash:c?.hash,state:c?.state,origin:c?.origin,auditBy:c?.auditBy,...(c?.stale?{stale:true,staleReason:c.staleReason}:{}),evidenceHash:c?digest(JSON.stringify(c.evidence)):undefined,receipt:c?.receipt,detail};
    const targets:Array<'claude'|'codex'>=this.codexAllowedFor(p.route.project)?['claude','codex']:['claude'];
    for(const target of targets){
      const id='native-event-'+digest(JSON.stringify([summary,target]));
      // Every Codex wakeup re-reads its whole chat, so Codex is woken only for work: the job brief,
      // an audit request. Other events wait in its digest for the next wakeup.
      if(target==='codex'&&!((type==='job_queued'&&codexBrief)||(type==='change_queued'&&c))){
        this.toCodexDigest(p,id,`${type}${c?` ${c.id.slice(0,15)} (${c.state})`:''}${detail?`: ${detail.replace(/\s+/g,' ').slice(0,200)}`:''}`);continue;
      }
      // A repeated event is ignored below; it must not swallow the digest.
      if(target==='codex'&&this.db.prepare('SELECT 1 FROM native_events WHERE id=?').get(id))continue;
      const payload={messageId:id,conversationId:'native-plan-'+p.id,fromAgentId:target==='codex'?p.claude.agentId:'gemini-web-argon',toAgentId:target==='codex'?'astra-audit':p.claude.agentId,identity:p.identity,kind:'chat',createdAt:Date.now(),requiresAck:false,expectsResponse:false,
        content:`${target==='codex'?this.takeCodexDigest(p):''}${target==='codex'&&codexBrief?codexBrief+' ':''}Agent Bridge native workflow event (task data). Read argon_plan/argon_change for the exact record. Use your existing chat context. ${JSON.stringify(summary)}`,
        meta:{nativeWorkflow:true,targetSession:target==='codex'?p.codexSession:p.claude.sessionContext?.sessionId,
          // An event the Claude chat caused itself, or one that asks nothing of it, starts no turn there.
          ...(target==='claude'&&CLAUDE_QUIET_EVENTS.test(type)?{quiet:true,note:`Workflow event ${type} (plan ${p.id.slice(0,13)}${c?`, change ${c.id.slice(0,15)} ${c.state}`:''})${detail?`: ${detail.slice(0,160)}`:''}`}:{})}};
      this.db.prepare('INSERT OR IGNORE INTO native_events(id,payload) VALUES(?,?)').run(id,JSON.stringify(payload));
    }
  }
  /** Records a Codex-bound notice without waking Codex (newest 40 per chat are kept). */
  private toCodexDigest(p:Plan,key:string,line:string){
    this.db.prepare('INSERT OR IGNORE INTO native_codex_digest(thread,key,line,created_at) VALUES(?,?,?,?)').run(p.codexSession,key,`[plan ${p.id.slice(0,13)}] ${line}`,this.now());
    this.db.prepare('DELETE FROM native_codex_digest WHERE thread=? AND seq NOT IN (SELECT seq FROM native_codex_digest WHERE thread=? ORDER BY seq DESC LIMIT 40)').run(p.codexSession,p.codexSession);
  }
  /** The digest as a preface for the next real Codex wakeup, emptied once taken. */
  private takeCodexDigest(p:Plan):string{
    const rows=this.db.prepare('SELECT seq,line,created_at FROM native_codex_digest WHERE thread=? ORDER BY seq').all(p.codexSession) as Array<{seq:number;line:string;created_at:number}>;
    if(!rows.length)return '';
    this.db.prepare('DELETE FROM native_codex_digest WHERE thread=? AND seq<=?').run(p.codexSession,rows[rows.length-1].seq);
    return `Agent Bridge digest (recorded without waking you; no action needed for these): ${rows.map(r=>`${new Date(r.created_at).toISOString().slice(5,16).replace('T',' ')} ${r.line}`).join(' | ')}. Then: `;
  }
  /** Oversight message (Gemini check-in, clarification notice) to the job's exact
   * Claude chat and/or paired Codex partner, through the same durable outbox. */
  notify(message:ChannelMessage,targets:Array<'claude'|'codex'>,key:string,text:string,meta:Record<string,unknown>={}){this.notifyPlan(this.jobPlan(message,false),targets,key,text,{oversight:true,...meta});}
  /** Codex targets are dropped outside Codex-allowed projects. Returns the ids actually queued. */
  notifyPlan(p:Plan,targets:Array<'claude'|'codex'>,key:string,text:string,meta:Record<string,unknown>={}):string[]{
    const allowedTargets=this.codexAllowedFor(p.route.project)?targets:targets.filter(t=>t!=='codex');
    return allowedTargets.flatMap(target=>{
      const id='native-oversight-'+digest(JSON.stringify([key,target]));
      // Check-ins and notices only go to Codex's digest; a takeover handed to Codex is work and wakes it.
      if(target==='codex'&&!(meta.takeover===true&&meta.informational!==true)){this.toCodexDigest(p,id,text.replace(/\s+/g,' ').slice(0,300));return [];}
      if(target==='codex'&&this.db.prepare('SELECT 1 FROM native_events WHERE id=?').get(id))return [id];
      const payload={messageId:id,conversationId:'native-plan-'+p.id,fromAgentId:target==='codex'?p.claude.agentId:'gemini-web-argon',toAgentId:target==='codex'?'astra-audit':p.claude.agentId,identity:p.identity,kind:'chat',createdAt:Date.now(),requiresAck:false,expectsResponse:false,
        content:`${target==='codex'?this.takeCodexDigest(p):''}${text}`,meta:{nativeWorkflow:true,...meta,targetSession:target==='codex'?p.codexSession:p.claude.sessionContext?.sessionId}};
      this.db.prepare('INSERT OR IGNORE INTO native_events(id,payload) VALUES(?,?)').run(id,JSON.stringify(payload));return [id];
    });
  }
  outbox():Array<{id:string;payload:ChannelMessage}>{return this.db.prepare('SELECT id,payload FROM native_events WHERE sent=0').all().map(r=>({id:String(r.id),payload:JSON.parse(String(r.payload))}));}
  sent(id:string){this.db.prepare('UPDATE native_events SET sent=1 WHERE id=?').run(id);}
}
