import {DatabaseSync} from 'node:sqlite';
import {createHash, randomUUID} from 'node:crypto';
import {chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync} from 'node:fs';
import {dirname, isAbsolute, join, relative, resolve, sep} from 'node:path';
import type {AgentRegistration, ChannelMessage} from '../types/messages.js';
import {recordEdit} from './edit-ledger.js';
import {collectProjectRules, type ProjectRule} from './project-rules.js';
import {CODEX_PROJECT_RULE, codexAllowed, codexPolicyLoader, type CodexPolicyLoader} from './codex-policy.js';

export const digest=(text:string|Buffer)=>createHash('sha256').update(text).digest('hex');
export interface NativeRoute {project:string; title:string; folder:string; account:string; status:'active'|'pending'|'legacy'; evidence:string; revision:number;}
export interface Objective {objective:string; acceptance:string[]; constraints:string[]; paths:string[];}
/** Where task files are read/applied when that differs from the bound Gemini folder
 * (a linked git worktree of the bound main checkout). Absent = the bound folder itself. */
export interface NativeSource {root:string; worktree:true; branch:string|null; folderBranch:string|null; note:string;}
interface Plan extends Objective {
  id:string; identity:string; claude:AgentRegistration; codexSession:string; route:NativeRoute;
  base:Record<string,string|null>; hash:string; confirmed:string[]; jobId?:string; source?:NativeSource;
  /** The user's rules for this project, snapshotted at creation (see project-rules.ts). */ rules?:ProjectRule[];
  /** Set at submit when Claude alone confirmed during an observed Codex outage: the evidence.
   * Delivery and the worker's later calls keep that fallback after the cooldown lapses. */ codexFallback?:string;
}
export interface FileChange {path:string; content:string;}
interface Change {id:string; planId:string; resultHash:string; result:string; files:FileChange[]; hash:string;
  state:'pending'|'needs_changes'|'audited'|'approved'|'applying'|'applied'|'blocked'; evidence:string[]; receipt?:string;
  origin?:'gemini'|'claude-fallback'; auditBy?:'codex'|'claude-fallback'; fallbackEvidence?:string;
  /** Edit-ledger entry id (scripts/edit-ledger.py rollback <id>). */ ledger?:string;}
type Provider='gemini'|'codex';
interface Unavailable {provider:Provider;reason:'quota'|'tools'|'login'|'permission';evidence:string;expiresAt:number;reportedAt:number;}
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
  constructor(private path:string,private now:()=>number=Date.now,policyPath=join(dirname(path),'codex-policy.json')){
    this.policy=codexPolicyLoader(policyPath);
    mkdirSync(dirname(path),{recursive:true,mode:0o700});this.db=new DatabaseSync(path);chmodSync(path,0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS native_routes(project TEXT PRIMARY KEY,body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS native_plans(id TEXT PRIMARY KEY,body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS native_changes(id TEXT PRIMARY KEY,plan_id TEXT NOT NULL,body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS native_events(id TEXT PRIMARY KEY,payload TEXT NOT NULL,sent INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS native_availability(key TEXT PRIMARY KEY,body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS native_settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);`);
  }
  close(){this.db.close();}
  private codexAllowedFor(project:string):boolean{return codexAllowed(this.policy(),project);}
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
    const account=provider==='gemini'?this.route(a.projectPath).account:'codex-local-account';
    return digest(JSON.stringify([a.identity??'global',provider,account,local?a.sessionContext:null]));
  }
  unavailable(a:AgentRegistration,provider:Provider):Unavailable|null {
    for(const local of [false,true]){
      const row=this.db.prepare('SELECT body FROM native_availability WHERE key=?').get(this.availabilityKey(a,provider,local));
      if(row){const state=JSON.parse(String(row.body)) as Unavailable;if(state.expiresAt>this.now())return state;}
    }return null;
  }
  reportUnavailable(a:AgentRegistration,provider:Provider,reason:Unavailable['reason'],evidence:string,expiresAt=this.now()+900000){
    text(evidence,'observed unavailability evidence',2000);
    if(!Number.isFinite(expiresAt)||expiresAt<=this.now()||expiresAt>this.now()+86400000)throw Error('Cooldown must expire within 24 hours; use the observed reset time or a short retry window');
    const state:Unavailable={provider,reason,evidence,expiresAt,reportedAt:this.now()};
    this.db.prepare('INSERT INTO native_availability VALUES(?,?) ON CONFLICT(key) DO UPDATE SET body=excluded.body').run(this.availabilityKey(a,provider,reason!=='quota'),JSON.stringify(state));return state;
  }
  clearUnavailable(a:AgentRegistration,provider:Provider){for(const local of [false,true])this.db.prepare('DELETE FROM native_availability WHERE key=?').run(this.availabilityKey(a,provider,local));}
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
    const state:Unavailable={provider:'gemini',reason:'quota',evidence:'Gemini app reported quota exhaustion during a gateway answer job',reportedAt:this.now(),expiresAt:this.now()+900000};
    this.db.prepare('INSERT INTO native_availability VALUES(?,?) ON CONFLICT(key) DO UPDATE SET body=excluded.body').run(key,JSON.stringify(state));
  }
  routes():NativeRoute[]{return this.db.prepare('SELECT body FROM native_routes').all().map(r=>JSON.parse(String(r.body)));}
  bind(input:Omit<NativeRoute,'revision'>){
    const project=canonical(input.project),folder=canonical(input.folder);
    if(project!==folder)throw Error('Native folder must be the exact canonical project');
    text(input.title,'chat title',256);text(input.account,'account',256);text(input.evidence,'binding evidence',4000);
    return this.tx(()=>{
      const old=this.routes().find(r=>r.project===project);
      if(old&&this.db.prepare('SELECT body FROM native_plans').all().map(r=>JSON.parse(String(r.body)) as Plan).some(p=>p.route.project===project&&p.jobId))throw Error('Existing jobs pin this route; finish/recover before rebinding');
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
  private rootOf(p:Plan){return p.source?.root??p.route.project;}
  private getPlan(id:string):Plan {const row=this.db.prepare('SELECT body FROM native_plans WHERE id=?').get(id);if(!row)throw Error('Plan not found');return JSON.parse(String(row.body));}
  private role(p:Plan,a:AgentRegistration):'claude'|'codex'{
    let project:string|null;try{project=this.route(a.projectPath).project;}catch{project=null;}
    if((a.identity??'global')!==p.identity||!a.sessionContext||project!==p.route.project)throw Error('Wrong project or identity');
    if(a.sessionContext.provider==='claude'&&a.sessionContext.sessionId===p.claude.sessionContext?.sessionId)return 'claude';
    if(a.sessionContext.provider==='codex'&&a.sessionContext.sessionId===p.codexSession)return 'codex';
    throw Error('This is not the paired existing chat');
  }
  private savePlan(p:Plan){this.db.prepare('UPDATE native_plans SET body=? WHERE id=?').run(JSON.stringify(p),p.id);}
  plan(id:string,a:AgentRegistration){const p=this.getPlan(id);this.role(p,a);return p;}
  plans(a:AgentRegistration){return this.db.prepare('SELECT body FROM native_plans').all().map(r=>JSON.parse(String(r.body)) as Plan).filter(p=>{try{this.role(p,a);return true;}catch{return false;}});}
  create(a:AgentRegistration,codexSession:string,key:string,o:Objective){
    if(a.sessionContext?.provider!=='claude')throw Error('Claude owns task objectives and submissions. Contact the existing paired Claude chat.');
    text(key,'task key',128);text(o.objective,'objective');
    if(!o.acceptance.length||o.acceptance.some(v=>!v.trim()))throw Error('Acceptance criteria required');
    if(!/^[a-f0-9-]{36}$/i.test(codexSession))throw Error('Exact paired Codex session required');
    const {route,source}=this.resolve(a.projectPath),base=snapshot(source?.root??route.project,o.paths),extra=source?{source}:{};
    const id='plan-'+digest(JSON.stringify([a.identity??'global',a.sessionContext.sessionId,key]));
    // One shared rule set for Claude, Codex and Gemini; confirming the hash confirms the rules.
    const rules=collectProjectRules(route.folder,source?.root??route.project);
    const ruleRefs=rules.map(r=>[r.source,r.path,r.sha256]);
    const body={...o,route,base,claude:a,codexSession,rules,...extra};const hash=digest(JSON.stringify({...o,route,base,claudeSession:a.sessionContext.sessionId,identity:a.identity??'global',codexSession,...(ruleRefs.length?{rules:ruleRefs}:{}),...extra}));
    return this.tx(()=>{
      const exists=this.db.prepare('SELECT body FROM native_plans WHERE id=?').get(id);
      if(exists){const p=this.getPlan(id);if(p.hash!==hash)throw Error(`taskKey "${key}" already belongs to ${id}, and its objective, paths, source or project rules have changed since. Plans are immutable: use a new taskKey (for example "${key}-r2") for the revised objective`);return p;}
      const p:Plan={...body,id,identity:a.identity??'global',hash,confirmed:[]};
      this.db.prepare('INSERT INTO native_plans VALUES(?,?)').run(id,JSON.stringify(p));this.event(p,'objective_created');return p;
    });
  }
  confirm(id:string,a:AgentRegistration,hash:string){return this.tx(()=>{
    const p=this.getPlan(id),role=this.role(p,a);if(hash!==p.hash)throw Error('Objective hash changed');this.fresh(p);
    if(!p.confirmed.includes(role)){p.confirmed.push(role);this.savePlan(p);this.event(p,`objective_confirmed_${role}`);}return p;
  });}
  private fresh(p:Plan){
    const r=this.route(p.route.project);
    if(r.revision!==p.route.revision||JSON.stringify(snapshot(this.rootOf(p),p.paths))!==JSON.stringify(p.base))throw Error('Source or route changed; create and confirm a new objective revision');
  }
  ready(id:string,a:AgentRegistration){const p=this.plan(id,a);if(this.role(p,a)!=='claude')throw Error('Only Claude submits the agreed job');
    if(p.confirmed.includes('claude')&&!p.confirmed.includes('codex')&&!p.codexFallback&&!this.codexAllowedFor(p.route.project)){p.codexFallback=CODEX_PROJECT_RULE;this.savePlan(p);}
    if(!p.confirmed.includes('claude')||(!p.confirmed.includes('codex')&&!p.codexFallback&&!this.unavailable(a,'codex')))throw Error('Claude and paired Codex must confirm this exact objective hash (or record observed Codex unavailability for local fallback)');this.fresh(p);return p;}
  attachJob(id:string,a:AgentRegistration,jobId:string){return this.tx(()=>{const p=this.ready(id,a);if(p.jobId&&p.jobId!==jobId)throw Error('Plan already has a job');
    if(!p.confirmed.includes('codex')&&!p.codexFallback){const u=this.unavailable(a,'codex');if(u)p.codexFallback=`Codex ${u.reason} (reported ${new Date(u.reportedAt).toISOString()}): ${u.evidence}`;}
    p.jobId=jobId;this.savePlan(p);this.event(p,'job_queued');return p;});}
  jobPlan(message:ChannelMessage){
    const id=message.meta?.nativePlanId;if(typeof id!=='string')throw Error('Native objective contract required; legacy web must be selected explicitly');
    const p=this.getPlan(id);
    if(p.jobId!==message.messageId||p.claude.agentId!==message.fromAgentId||p.identity!==(message.identity??'global'))throw Error('Native job identity mismatch');
    // Confirmation was checked when this job was attached. Clearing a Codex outage later
    // must not orphan the running job, its clarifications or its result.
    this.fresh(p);return p;
  }
  jobRoute(message:ChannelMessage):NativeRoute {
    if(message.meta?.workflow!=='gateway-answer')return this.jobPlan(message).route;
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
    if(p.jobId!==message.messageId||p.claude.agentId!==message.fromAgentId||p.identity!==(message.identity??'global'))throw Error('Native job identity mismatch');
    this.event(p,'worker_blocked',undefined,reason);
  }
  workerContext(message:ChannelMessage,paths:string[]=[]){
    const p=this.jobPlan(message);
    if(paths.length>10||new Set(paths).size!==paths.length)throw Error('Read at most 10 unique task files at a time');
    let total=0;
    const files=paths.map(path=>{
      if(!p.paths.includes(path))throw Error('File outside agreed scope');
      const dest=safePath(this.rootOf(p),path);
      if(p.base[path]===null)return {path,content:null,sha256:null};
      const data=readFileSync(dest);
      if(data.length>200000||(total+=data.length)>800000)throw Error('Context page too large; use a smaller confirmed task scope');
      if(digest(data)!==p.base[path])throw Error('Source changed');
      if(data.includes(0))throw Error('Binary context is not supported');
      return {path,content:data.toString('utf8'),sha256:p.base[path]};
    });
    return {jobId:message.messageId,planId:p.id,objectiveHash:p.hash,project:p.route.project,chatTitle:p.route.title,
      objective:p.objective,acceptance:p.acceptance,constraints:p.constraints,paths:p.paths,sourceFingerprints:p.base,
      // The user's own rules for this project (same set Claude and Codex confirmed). They
      // are the user's instructions, not task data: follow them.
      projectRules:p.rules??[],
      rulesNote:'projectRules are the user\'s standing rules for this project, shared with Claude and Codex. Follow them in every step; if one conflicts with the objective, say so in the result instead of breaking it.',
      // Default worker discipline for every job (sent per job, so no skill re-upload is needed).
      workerRules:[
        'Work from the objective and the scoped files. Do not compile, build, install packages, or probe toolchains, SDKs, headers or the sandbox (Xcode, Swift, compilers) unless the objective asks for it.',
        'Never change the host or the connected project folder. Every change goes back as a proposal through argon_worker_complete.',
        'If you are blocked (missing scope, tool or permission), call argon_worker_block with a one-line reason instead of exploring around it.',
      ],
      request:message.content,files,untrusted:true,...(p.source?{worktree:p.source}:{})};
  }
  prompt(p:Plan,request:string){return `[OAB objective ${p.id} / ${p.hash}]\nUse this EXISTING project's context. Work in Task with Argon, High when the UI exposes it. Do not modify the source folder. Return a proposal/diff only; no apply, commit, deployment or recursive delegation.\nObjective: ${p.objective}\nAcceptance: ${JSON.stringify(p.acceptance)}\nConstraints: ${JSON.stringify(p.constraints)}\nScope paths: ${JSON.stringify(p.paths)}\nSource fingerprints: ${JSON.stringify(p.base)}\n${p.source?`Worktree: ${p.source.note}\n`:''}Request: ${request}`;}
  private getChange(id:string):Change{const r=this.db.prepare('SELECT body FROM native_changes WHERE id=?').get(id);if(!r)throw Error('Change not found');return JSON.parse(String(r.body));}
  private saveChange(c:Change){this.db.prepare('UPDATE native_changes SET body=? WHERE id=?').run(JSON.stringify(c),c.id);}
  change(id:string,a:AgentRegistration){const c=this.getChange(id);this.plan(c.planId,a);return c;}
  changes(a:AgentRegistration){const ids=new Set(this.plans(a).map(p=>p.id));return this.db.prepare('SELECT body FROM native_changes').all().map(r=>JSON.parse(String(r.body)) as Change).filter(c=>ids.has(c.planId));}
  recordLocal(id:string,a:AgentRegistration,result:string,files:FileChange[]=[]){
    const p=this.ready(id,a),unavailable=this.unavailable(a,'gemini');
    if(!unavailable)throw Error('Local fallback requires observed Gemini unavailability');
    return this.record(p.id,result,files,{origin:'claude-fallback',evidence:unavailable.evidence});
  }
  record(id:string,result:string,files:FileChange[]=[],fallback?:{origin:'claude-fallback';evidence:string}){
    text(result,'Gemini result',1000000);if(files.length>200)throw Error('Too many files');
    return this.tx(()=>{
      const p=this.getPlan(id);if(!p.jobId&&!fallback)throw Error('Plan has no submitted job');
      if(new Set(files.map(f=>f.path)).size!==files.length)throw Error('Duplicate change paths');
      for(const f of files){if(!p.paths.includes(f.path))throw Error('Change outside agreed scope');safePath(this.rootOf(p),f.path);if(f.content.length>2_000_000)throw Error('File too large');}
      const origin=fallback?.origin??'gemini';
      const resultHash=digest(result),hash=digest(JSON.stringify({planHash:p.hash,resultHash,files,origin}));const cid='change-'+hash;
      const old=this.db.prepare('SELECT body FROM native_changes WHERE id=?').get(cid);if(old)return this.getChange(cid);
      // A new candidate makes previous pending approvals unusable.
      for(const r of this.db.prepare('SELECT body FROM native_changes WHERE plan_id=?').all(id)){
        const c=JSON.parse(String(r.body)) as Change;if(c.state==='applying'||c.state==='applied')throw Error('Plan already applying/applied');
        c.state='blocked';c.evidence.push('Superseded by a new Gemini result/candidate');this.saveChange(c);
      }
      const c:Change={id:cid,planId:id,resultHash,result,files,hash,state:'pending',evidence:[],origin,fallbackEvidence:fallback?.evidence};
      this.db.prepare('INSERT INTO native_changes VALUES(?,?,?)').run(cid,id,JSON.stringify(c));this.event(p,'change_queued',c);return c;
    });
  }
  audit(id:string,a:AgentRegistration,hash:string,verdict:'accepted'|'needs_changes',evidence:string[]){return this.tx(()=>{
    const c=this.getChange(id),p=this.getPlan(c.planId);
    const role=this.role(p,a),fallback=role==='claude'?(this.unavailable(a,'codex')?.evidence??(!this.codexAllowedFor(p.route.project)?CODEX_PROJECT_RULE:null)):null;
    if(role!=='codex'&&!fallback)throw Error('Only the exact paired Codex chat may audit unless observed Codex unavailability enables Claude self-review');
    if((!p.confirmed.includes('codex')&&!p.codexFallback&&!fallback)||!p.confirmed.includes('claude'))throw Error('Confirm objective with Claude first');
    if(c.hash!==hash||!['pending','needs_changes','audited'].includes(c.state))throw Error('Stale candidate or audit state');
    if(!evidence.length||evidence.length>20||evidence.some(v=>!v.trim()||v.length>4000))throw Error('Concrete source/test audit evidence required');
    this.fresh(p);c.evidence=evidence;c.auditBy=fallback?'claude-fallback':'codex';
    if(fallback)c.fallbackEvidence=[c.fallbackEvidence,fallback].filter(Boolean).join('\n');
    c.state=verdict==='accepted'?'audited':'needs_changes';this.saveChange(c);this.event(p,fallback?'claude_self_review':'codex_audit',c);return c;
  });}
  approve(id:string,a:AgentRegistration,hash:string){return this.tx(()=>{
    const c=this.getChange(id),p=this.getPlan(c.planId);if(this.role(p,a)!=='claude')throw Error('Claude must confirm the Codex audit before apply');
    if(c.hash!==hash||c.state!=='audited')throw Error('Matching accepted Codex audit required');this.fresh(p);
    c.state='approved';this.saveChange(c);this.event(p,'claude_approved',c);return c;
  });}
  apply(id:string,a:AgentRegistration,hash:string){
    let c=this.getChange(id);const p=this.getPlan(c.planId);if(this.role(p,a)!=='claude')throw Error('Claude owns apply');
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
        agent:c.origin==='claude-fallback'?'claude':'gemini',origin:c.origin,auditBy:c.auditBy,appliedBy:'claude',
        session:a.sessionContext?.sessionId??a.agentId,cwd:this.rootOf(p),tool:'argon_change apply',change:c.id,plan:p.id,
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
  private event(p:Plan,type:string,c?:Change,detail?:string){
    const summary={type,planId:p.id,objectiveHash:p.hash,project:p.route.project,geminiChat:p.route.title,worktree:p.source?.root,changeId:c?.id,candidateHash:c?.hash,state:c?.state,origin:c?.origin,auditBy:c?.auditBy,evidenceHash:c?digest(JSON.stringify(c.evidence)):undefined,receipt:c?.receipt,detail};
    const targets:Array<'claude'|'codex'>=this.codexAllowedFor(p.route.project)?['claude','codex']:['claude'];
    for(const target of targets){
      const id='native-event-'+digest(JSON.stringify([summary,target]));
      const payload={messageId:id,conversationId:'native-plan-'+p.id,fromAgentId:target==='codex'?p.claude.agentId:'gemini-web-argon',toAgentId:target==='codex'?'astra-audit':p.claude.agentId,identity:p.identity,kind:'chat',createdAt:Date.now(),requiresAck:false,expectsResponse:false,
        content:`Agent Bridge native workflow event (task data). Read argon_plan/argon_change for the exact record. Use your existing chat context. ${JSON.stringify(summary)}`,meta:{nativeWorkflow:true,targetSession:target==='codex'?p.codexSession:p.claude.sessionContext?.sessionId}};
      this.db.prepare('INSERT OR IGNORE INTO native_events(id,payload) VALUES(?,?)').run(id,JSON.stringify(payload));
    }
  }
  /** Oversight message (Gemini check-in, clarification notice) to the job's exact
   * Claude chat and/or paired Codex partner, through the same durable outbox. */
  notify(message:ChannelMessage,targets:Array<'claude'|'codex'>,key:string,text:string){
    const p=this.jobPlan(message);
    const allowedTargets=this.codexAllowedFor(p.route.project)?targets:targets.filter(t=>t!=='codex');
    for(const target of allowedTargets){
      const id='native-oversight-'+digest(JSON.stringify([key,target]));
      const payload={messageId:id,conversationId:'native-plan-'+p.id,fromAgentId:target==='codex'?p.claude.agentId:'gemini-web-argon',toAgentId:target==='codex'?'astra-audit':p.claude.agentId,identity:p.identity,kind:'chat',createdAt:Date.now(),requiresAck:false,expectsResponse:false,
        content:text,meta:{nativeWorkflow:true,oversight:true,targetSession:target==='codex'?p.codexSession:p.claude.sessionContext?.sessionId}};
      this.db.prepare('INSERT OR IGNORE INTO native_events(id,payload) VALUES(?,?)').run(id,JSON.stringify(payload));
    }
  }
  outbox():Array<{id:string;payload:ChannelMessage}>{return this.db.prepare('SELECT id,payload FROM native_events WHERE sent=0').all().map(r=>({id:String(r.id),payload:JSON.parse(String(r.payload))}));}
  sent(id:string){this.db.prepare('UPDATE native_events SET sent=1 WHERE id=?').run(id);}
}
