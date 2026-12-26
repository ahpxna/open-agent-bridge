import {spawn} from 'node:child_process';
import {mkdirSync, chmodSync, existsSync, readFileSync, realpathSync, writeFileSync, openSync, closeSync, fstatSync, readSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {createHash, randomUUID} from 'node:crypto';
import {homedir, tmpdir, uptime} from 'node:os';
import {basename, dirname, join, resolve} from 'node:path';
import {CODEX_MAX_OUTAGE_MS, codexLiveRateLimits, codexLoginStamp, codexReadingReset, latestCodexRateReading, type CodexRateReading} from './codex-quota.js';
import {canonicalCodexHome, configuredCodexHomes, defaultCodexTwin, linkCodexTwin, twinProvider, twinTitle, validateCodexTwinHome, type CodexTwin} from './codex-twins.js';
import {codexResetAt} from './dispatcher.js';
import {findExactRollout, findRollout, firstLine, writeCodexHandoff} from './codex-handoff.js';
import {FEW_TESTS, NativeWorkflow} from './native-workflow.js';
import {repositoryRoot} from './session-router.js';
import {RegistryClient} from '../client/registry-client.js';
import {MCP_SERVER_NAME} from '../cli/lib/mcp-config.js';
import type {AgentRegistration} from '../types/messages.js';

// Only error-shaped lines: Codex's own prose and our echoed prompt name the usage limit too.
const CODEX_LIMIT=/\b(hit (your|the) (usage|rate) limit|(usage|rate) limit (has been |was )?(reached|exceeded|hit)|insufficient credits|quota (exceeded|exhausted|reached)|too many requests)\b|^(error|fatal)\b.*\b((usage|rate) limit|quota|credits)\b/i;
/** The last line of a failed run's output that says Codex hit its usage limit, or null. Codex's
 * error comes last. */
export const codexLimitLine=(log:string)=>log.split('\n').map(l=>{
  l=l.trim();
  try{const e=JSON.parse(l);return e.type==='error'||e.type==='turn.failed'?String(e.error?.message??e.message??l):'';}catch{/* text stderr */}
  return l;
})
  .filter(l=>CODEX_LIMIT.test(l)&&!l.startsWith('[Agent Bridge]')).pop()?.slice(0,300)??null;
/** A run is not started above these window uses: a hard task could stop halfway. */
export const CODEX_PREFLIGHT={primary:85,secondary:95};
/** Exit code of a run refused before it started (EX_TEMPFAIL). */
export const CODEX_PREFLIGHT_EXIT=75;
/** How long Codex waits inside one question to Claude, and the MCP tool timeout that allows it. */
export const CODEX_ASK_WAIT_MS=600_000,CODEX_ASK_TIMEOUT_S=900;
export interface CodexRunOptions {
  binary?:string; cwd?:string; statePath?:string; identity?:string; now?:()=>number;
  exec?:(binary:string,args:string[],cwd:string,env:Record<string,string>)=>Promise<{code:number;tail:string;thread?:string|null}>;
  /** Current Codex rate reading (default: the newest rollout reading of the last 6 hours). */
  reading?:()=>CodexRateReading|null;
  /** Codex's own reading for the active login (default: asks its app-server; no model turn). */
  liveReading?:()=>Promise<CodexRateReading|null>;
  /** Folder for Codex's progress file (default: oab-codex-runs in the per-user temp folder). */
  progressDir?:string;
  /** The calling Claude chat's agent id, for Codex's questions (default: looked up from CLAUDE_CODE_SESSION_ID). */
  claudeContact?:()=>Promise<string|null>;
  /** Which Codex account runs it (default: `--oab-desktop`/`--oab-cli`, else the CLI twin when it has a login). */
  twin?:CodexTwin;
  /** Persistent lane name: reuses one fixed Codex thread ID across sequential tasks and retries. */
  lane?:string;
  /** Optional task ID (e.g. A04) used for queue deduplication and status logs inside a lane. */
  taskId?:string;
  /** Optional explicit progress file path. */
  progressFile?:string;
}
const VALUE_FLAGS=new Set(['-m','--model','-c','--config','-C','--cd','-s','--sandbox','-p','--profile','-o','--output-last-message','-i','--image','--color','--output-schema','--add-dir','--enable','--disable','-a','--ask-for-approval','--local-provider']);
/** Where the prompt, the resumed thread and the working folder sit in `codex exec` arguments. */
export function execShape(args:string[]):{prompt:number|null;thread:string|null;cd:string|null}{
  const pos:number[]=[];let cd:string|null=null;
  for(let i=1;i<args.length;i++){
    const a=args[i];
    if(a==='--'){for(let j=i+1;j<args.length;j++)pos.push(j);break;}
    if(a.startsWith('-')){if(VALUE_FLAGS.has(a)){if(a==='-C'||a==='--cd')cd=args[i+1]??null;i++;}else if(a.startsWith('--cd='))cd=a.slice(5);continue;}
    pos.push(i);
  }
  const resume=pos.length>0&&args[pos[0]]==='resume',rest=resume?pos.slice(1):pos;
  const thread=resume&&!args.includes('--last')?args[rest[0]]??null:null,promptAt=resume&&!args.includes('--last')?rest[1]:rest[0];
  return {prompt:promptAt!==undefined&&args[promptAt]!=='-'?promptAt:null,thread,cd};
}
async function claudeFromSession():Promise<string|null>{
  const session=process.env.CLAUDE_CODE_SESSION_ID;if(!session)return null;
  try{
    const agents=await Promise.race([new RegistryClient(process.env.AGENT_BRIDGE_REGISTRY??'http://localhost:4999').listAgents(),new Promise<never>((_r,j)=>setTimeout(()=>j(Error('timeout')),2000))]);
    return agents.find(a=>a.sessionContext?.provider==='claude'&&a.sessionContext.sessionId===session)?.agentId??null;
  }catch{return null;}
}
const pct=(v:number|null)=>v===null?'?':`${Math.round(v)}%`;
export interface CodexResume {
  thread:string; cwd:string; home:string; codexTwin?:CodexTwin; binary:string; args:string[]; env:Record<string,string>;
  due:number; identity:string; reason:string;
  /** Persistent lane metadata for single-thread continuity and retry deduplication. */
  laneKey?:string; taskId?:string;
  /** A refused new task has no Codex session until its first launch. */
  start?:{prompt:string};
}
/** Only a known short-window reset qualifies. Unknown resets and weekly limits retain the
 * takeover path. codexResetAt already adds the one-minute reset grace. */
export function shortCodexReset(limit:string,now=Date.now(),home?:string):number|null{
  if(/weekly|7.day/i.test(limit))return null;
  const reading=latestCodexRateReading(now-3_600_000,home);
  if(reading&&(reading.secondary??0)>=100&&(reading.secondaryResetsAt??0)>now)return null;
  const explicit=/try again (at|in) /i.test(limit);
  const due=explicit?codexResetAt(limit,now,Number.NaN):reading&&(reading.primary??0)>=100&&reading.primaryResetsAt?reading.primaryResetsAt+60_000:null;
  return due!==null&&due>now&&due<=now+6*3_600_000+60_000?due:null;
}
/** Rebuild exec resume while retaining model, effort, sandbox and config arguments. */
export function codexResumeArgs(args:string[],thread:string):string[]{
  const shape=execShape(args),out:string[]=[];
  for(let i=1;i<args.length;i++){
    // The queue launches in the resolved task cwd. Retaining a relative -C would
    // apply it twice and continue in a different folder.
    if(args[i]==='-C'||args[i]==='--cd'){i++;continue;}
    if(args[i].startsWith('--cd='))continue;
    if(i===shape.prompt||args[i]==='resume'||args[i]==='--last'||args[i]===shape.thread||args[i]==='-'||args[i]==='--')continue;
    out.push(args[i]);
    if(VALUE_FLAGS.has(args[i])&&i+1<args.length)out.push(args[++i]);
  }
  // Exec-only flags such as --sandbox must precede the resume subcommand.
  return ['exec',...out,...(out.includes('--json')?[]:['--json']),'resume',thread,'-'];
}
type ResumeRow={id:string;thread:string;home:string;body:string;state:string;pid:number|null;log:string|null;due:number;created:number;lane_key?:string|null};
const activeQueueStates="('pending','launching','running')";
const bootTime=()=>{try{return Date.now()-uptime()*1000;}catch{return null;}};
const alive=(pid:number|undefined|null)=>{try{if(pid){process.kill(pid,0);return true;}}catch(e){return (e as NodeJS.ErrnoException).code==='EPERM';}return false;};
type HomeLease={token:string;home:string;thread:string|null;pid:number;child_pid:number|null};
export interface CodexResumeScope {home:string;identity:string;cwd:string;}
function queueScopeMatches(row:ResumeRow,scope:CodexResumeScope):boolean{
  try{
    const r=JSON.parse(row.body) as CodexResume;
    return canonicalCodexHome(row.home)===canonicalCodexHome(scope.home)&&canonicalCodexHome(r.home)===canonicalCodexHome(scope.home)
      &&r.thread===row.thread&&r.identity===scope.identity&&canonicalCodexHome(r.cwd)===canonicalCodexHome(scope.cwd);
  }catch{return false;}
}
function checkedResume(r:CodexResume):CodexResume{
  const binding=validateCodexTwinHome(r.codexTwin,r.home);
  if(!binding.ok||!binding.home||!binding.twin)throw Error(binding.ok?'Unresolved Codex resume home':binding.detail);
  if(!r.identity?.trim()||!r.cwd?.trim())throw Error('Unresolved Codex resume identity or project');
  const cwd=canonicalCodexHome(r.cwd),shape=execShape(r.args);
  if(r.args.includes('--last')||(UUID_RE.test(r.thread)?shape.thread!==r.thread:!r.start||!r.thread.startsWith('queued:')||!!shape.thread))
    throw Error('Unresolved or mismatched Codex resume thread');
  return {...r,home:binding.home,codexTwin:binding.twin,cwd,env:{...r.env,CODEX_HOME:binding.home,AGENT_BRIDGE_IDENTITY:r.identity,AGENT_BRIDGE_PROJECT:cwd}};
}
function verifiedRollout(thread:string,cwd:string,home:string):boolean{
  try{
    const rollout=UUID_RE.test(thread)?findRollout(thread,home)??findExactRollout(thread,home):null;
    const meta=rollout?JSON.parse(firstLine(rollout))?.payload:null;
    return meta?.id===thread&&typeof meta.cwd==='string'&&canonicalCodexHome(meta.cwd)===cwd;
  }catch{return false;}
}
/** Live foreground runs on one home; leases of dead processes are dropped. */
function liveHomeRuns(db:DatabaseSync,home:string):HomeLease[]{
  const leases=db.prepare('SELECT * FROM codex_run_slots WHERE home=?').all(home) as unknown as HomeLease[];
  return leases.filter(lease=>{
    if(alive(lease.pid)||alive(lease.child_pid))return true;
    db.prepare('DELETE FROM codex_run_slots WHERE token=?').run(lease.token);
    return false;
  });
}
function activeHomeLease(db:DatabaseSync,home:string):boolean{return liveHomeRuns(db,home).length>0;}
function activeQueueRuns(db:DatabaseSync,home:string):{thread:string}[]{
  const rows=db.prepare("SELECT home,thread FROM codex_resumes WHERE state IN ('launching','running')").all() as {home:string;thread:string}[];
  return rows.filter(row=>canonicalCodexHome(row.home)===home);
}
function activeHomeQueue(db:DatabaseSync,home:string):boolean{return activeQueueRuns(db,home).length>0;}
/** Parallel fresh runs per Codex home; only the same thread is exclusive. */
export function codexMaxParallel(env:NodeJS.ProcessEnv=process.env):number{
  const n=Number.parseInt(env.OAB_CODEX_MAX_PARALLEL??'',10);
  return Number.isInteger(n)&&n>0?n:3;
}
function queueLog(path:string|null):string{
  if(!path)return '';
  try{const fd=openSync(path,'r');try{
    const size=fstatSync(fd).size,head=Buffer.alloc(Math.min(size,32_768));readSync(fd,head,0,head.length,0);
    if(size<=head.length)return head.toString('utf8');
    const tail=Buffer.alloc(Math.min(size-head.length,65_536));readSync(fd,tail,0,tail.length,size-tail.length);
    return head.toString('utf8')+'\n'+tail.toString('utf8');
  }finally{closeSync(fd);}}catch{return '';}
}
// This detached supervisor writes receipts independently of the relay. A relay restart can
// discover an already launched child; after a reboot an incomplete turn is resumed in place.
const QUEUE_RUNNER=`
import {spawn} from 'node:child_process';
import {writeFileSync} from 'node:fs';
import {uptime} from 'node:os';
let boot=null;try{boot=Date.now()-uptime()*1000;}catch{}
const r=JSON.parse(process.argv[1]),receipt={pid:process.pid,boot};
const save=()=>writeFileSync(r.log+'.pid',JSON.stringify(receipt),{mode:0o600});save();
const child=spawn(r.binary,r.args,{cwd:r.cwd,env:process.env,stdio:'inherit'});
child.on('spawn',()=>{receipt.childPid=child.pid;save();});
child.on('error',e=>{console.error(String(e));writeFileSync(r.log+'.exit','127',{mode:0o600});});
child.on('close',(code,signal)=>{writeFileSync(r.log+'.exit',JSON.stringify({code,signal}),{mode:0o600});});
`;
const UUID_RE=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LANE_MISSING_ROLLOUT=/\b(thread not found|no rollout|session not found|could not find session|failed to load rollout)\b/i;
export type LaneState='creating'|'bound'|'broken'|'retired';
export interface CodexLane {
  lane_key:string; lane_name:string; identity:string; repo_root:string; cwd:string; home:string;
  thread_id:string|null; state:LaneState; active_pid:number|null; last_task_id:string|null;
  turn_count:number; reason:string|null; progress_file:string|null; created_at:number; updated_at:number;
}
function canonicalCwd(cwd:string):string {
  const r=resolve(cwd);
  const root=repositoryRoot(r);
  if(root)return root;
  try{return existsSync(r)?realpathSync(r):r;}catch{return r;}
}
export function codexLaneKey(identity:string,cwd:string,home:string,laneName:string):string {
  return createHash('sha256').update(JSON.stringify([identity,canonicalCwd(cwd),canonicalCodexHome(home),laneName.trim()])).digest('hex');
}
export function parseOabRunFlags(argv:string[]){
  let force=false,twin:CodexTwin|undefined,lane:string|undefined,taskId:string|undefined,progressFile:string|undefined;
  const args:string[]=[];
  for(let i=0;i<argv.length;i++){
    const a=argv[i];
    if(a==='--'){args.push(...argv.slice(i));break;}
    if(a==='--oab-force'){force=true;continue;}
    if(a==='--oab-desktop'||a==='--oab-cli'){
      const selected=a==='--oab-desktop'?'desktop':'cli';
      if(twin&&twin!==selected)throw Error('Conflicting Codex twin flags');
      twin=selected;continue;
    }
    if(a==='--oab-lane'){lane=argv[++i];continue;}
    if(a.startsWith('--oab-lane=')){lane=a.slice(11);continue;}
    if(a==='--oab-task'){taskId=argv[++i];continue;}
    if(a.startsWith('--oab-task=')){taskId=a.slice(11);continue;}
    if(a==='--oab-progress'){progressFile=argv[++i];continue;}
    if(a.startsWith('--oab-progress=')){progressFile=a.slice(15);continue;}
    args.push(a);
  }
  return {force,twin,lane:lane?.trim()||undefined,taskId:taskId?.trim()||undefined,progressFile:progressFile?.trim()||undefined,args};
}
export function injectLaneResume(execArgs:string[],threadId:string):string[]{
  const shape=execShape(execArgs);
  if(shape.thread){
    if(shape.thread!==threadId)throw Error(`Lane thread mismatch: lane is bound to ${threadId}, cannot resume ${shape.thread}`);
    return [...execArgs];
  }
  if(execArgs.includes('resume'))return [...execArgs];
  const out=[...execArgs];
  const idx=shape.prompt!==null?shape.prompt:out.lastIndexOf('-')>0?out.lastIndexOf('-'):out.length;
  out.splice(idx,0,'resume',threadId);
  return out;
}
function openResumeDb(statePath:string):DatabaseSync {
  const path=statePath+'.resumes.sqlite';mkdirSync(dirname(path),{recursive:true,mode:0o700});
  const db=new DatabaseSync(path);chmodSync(path,0o600);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS codex_resumes(id TEXT PRIMARY KEY,thread TEXT NOT NULL,home TEXT NOT NULL,due INTEGER NOT NULL,body TEXT NOT NULL,state TEXT NOT NULL,pid INTEGER,log TEXT,lane_key TEXT);
    CREATE TABLE IF NOT EXISTS codex_run_slots(token TEXT PRIMARY KEY,home TEXT NOT NULL,thread TEXT,pid INTEGER NOT NULL,child_pid INTEGER);
    CREATE TABLE IF NOT EXISTS codex_lanes(lane_key TEXT PRIMARY KEY,lane_name TEXT NOT NULL,identity TEXT NOT NULL,repo_root TEXT NOT NULL,cwd TEXT NOT NULL,home TEXT NOT NULL,thread_id TEXT,state TEXT NOT NULL,active_pid INTEGER,last_task_id TEXT,turn_count INTEGER NOT NULL DEFAULT 0,reason TEXT,progress_file TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);`);
  db.exec('BEGIN IMMEDIATE');
  try{
    const cols=db.prepare('PRAGMA table_info(codex_resumes)').all() as {name:string}[];
    if(!cols.some(c=>c.name==='created')){db.exec('ALTER TABLE codex_resumes ADD COLUMN created INTEGER NOT NULL DEFAULT 0');db.exec('UPDATE codex_resumes SET created=rowid');}
    if(!cols.some(c=>c.name==='lane_key')){db.exec('ALTER TABLE codex_resumes ADD COLUMN lane_key TEXT');}
    db.exec('COMMIT');
  }catch(e){db.exec('ROLLBACK');throw e;}
  return db;
}
export class CodexLaneStore {
  private db:DatabaseSync;
  constructor(statePath:string){this.db=openResumeDb(statePath);}
  close(){this.db.close();}
  list():CodexLane[]{return this.db.prepare('SELECT * FROM codex_lanes ORDER BY updated_at DESC, created_at DESC').all() as unknown as CodexLane[];}
  get(laneName:string,cwd:string,home:string,identity='global'):CodexLane|null{
    const key=codexLaneKey(identity,cwd,home,laneName);
    return (this.db.prepare('SELECT * FROM codex_lanes WHERE lane_key=?').get(key) as CodexLane|undefined)??null;
  }
  findActive(laneName:string,cwd:string,identity='global'):CodexLane|null{
    const repo=canonicalCwd(cwd);
    return (this.db.prepare("SELECT * FROM codex_lanes WHERE identity=? AND repo_root=? AND lane_name=? AND state!='retired' ORDER BY updated_at DESC LIMIT 1").get(identity,repo,laneName.trim()) as CodexLane|undefined)??null;
  }
  inspect(laneName:string,cwd:string,home:string,identity='global'):CodexLane|null{
    const repo=canonicalCwd(cwd),resolvedHome=canonicalCodexHome(home);
    const other=this.db.prepare("SELECT * FROM codex_lanes WHERE identity=? AND repo_root=? AND lane_name=? AND home!=? AND state!='retired' LIMIT 1").get(identity,repo,laneName.trim(),resolvedHome) as CodexLane|undefined;
    if(other)throw Error(`Lane "${laneName}" belongs to CODEX_HOME=${other.home} (thread ${other.thread_id??'pending'}); keep the same account or use oab codex switch`);
    const row=this.get(laneName,cwd,resolvedHome,identity);
    if(!row||row.state==='retired')return null;
    if(row.state==='broken')throw Error(`Lane "${laneName}" (${row.thread_id??'unassigned'}) is marked broken: ${row.reason??'rollout unavailable'}. Run \`oab codex lane reset ${laneName} --reason "..."\` or \`oab codex lane bind\`.`);
    return row;
  }
  acquire(opts:{laneName:string;cwd:string;home:string;identity?:string;pid:number;taskId?:string;progressFile:string;now?:number}):{status:'acquired';lane:CodexLane}|{status:'busy';pid:number;lane:CodexLane}{
    const identity=opts.identity??'global',repo=canonicalCwd(opts.cwd),resolvedHome=canonicalCodexHome(opts.home),key=codexLaneKey(identity,opts.cwd,resolvedHome,opts.laneName),t=opts.now??Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try{
      const row=this.db.prepare('SELECT * FROM codex_lanes WHERE lane_key=?').get(key) as CodexLane|undefined;
      if(row&&row.state==='broken')throw Error(`Lane "${opts.laneName}" (${row.thread_id??'unassigned'}) is broken: ${row.reason??'rollout unavailable'}`);
      if(row&&row.state!=='retired'&&row.active_pid&&row.active_pid!==opts.pid&&alive(row.active_pid)){
        this.db.exec('COMMIT');return {status:'busy',pid:row.active_pid,lane:row};
      }
      const nextState:LaneState=row&&row.state!=='retired'&&row.thread_id?'bound':'creating';
      const nextThread=row&&row.state!=='retired'?row.thread_id:null;
      this.db.prepare(`INSERT INTO codex_lanes(lane_key,lane_name,identity,repo_root,cwd,home,thread_id,state,active_pid,last_task_id,turn_count,reason,progress_file,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,0,NULL,?,?,?)
        ON CONFLICT(lane_key) DO UPDATE SET cwd=excluded.cwd,state=CASE WHEN codex_lanes.state='retired' THEN 'creating' ELSE ? END,
        thread_id=CASE WHEN codex_lanes.state='retired' THEN NULL ELSE codex_lanes.thread_id END,
        active_pid=excluded.active_pid,last_task_id=COALESCE(excluded.last_task_id,codex_lanes.last_task_id),
        turn_count=CASE WHEN codex_lanes.state='retired' THEN 0 ELSE codex_lanes.turn_count END,
        reason=CASE WHEN codex_lanes.state='retired' THEN NULL ELSE codex_lanes.reason END,
        progress_file=excluded.progress_file,updated_at=excluded.updated_at`)
        .run(key,opts.laneName.trim(),identity,repo,resolve(opts.cwd),resolvedHome,nextThread,nextState,opts.pid,opts.taskId??null,opts.progressFile,t,t,nextState);
      const updated=this.db.prepare('SELECT * FROM codex_lanes WHERE lane_key=?').get(key) as unknown as CodexLane;
      this.db.exec('COMMIT');return {status:'acquired',lane:updated};
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  bindThread(laneKey:string,threadId:string,now=Date.now()):void{
    if(!UUID_RE.test(threadId))throw Error('Invalid Codex thread ID: '+threadId);
    this.db.prepare("UPDATE codex_lanes SET thread_id=?,state='bound',updated_at=? WHERE lane_key=? AND state!='retired'").run(threadId,now,laneKey);
  }
  release(laneKey:string,opts:{threadId?:string|null;brokenReason?:string;incrementTurn?:boolean;now?:number}={}):void{
    const t=opts.now??Date.now();
    if(opts.brokenReason){
      this.db.prepare("UPDATE codex_lanes SET state='broken',reason=?,active_pid=NULL,updated_at=? WHERE lane_key=?").run(opts.brokenReason.slice(0,500),t,laneKey);
      return;
    }
    if(opts.threadId&&UUID_RE.test(opts.threadId)){
      this.db.prepare("UPDATE codex_lanes SET thread_id=COALESCE(thread_id,?),state='bound',active_pid=NULL,turn_count=turn_count+?,updated_at=? WHERE lane_key=?").run(opts.threadId,opts.incrementTurn?1:0,t,laneKey);
      return;
    }
    this.db.prepare('UPDATE codex_lanes SET active_pid=NULL,turn_count=turn_count+?,updated_at=? WHERE lane_key=?').run(opts.incrementTurn?1:0,t,laneKey);
  }
  bindExplicit(opts:{laneName:string;cwd:string;home:string;identity?:string;threadId:string;reason?:string;now?:number}):CodexLane{
    if(!UUID_RE.test(opts.threadId))throw Error('Invalid Codex thread ID: '+opts.threadId);
    const identity=opts.identity??'global',repo=canonicalCwd(opts.cwd),resolvedHome=canonicalCodexHome(opts.home),key=codexLaneKey(identity,opts.cwd,resolvedHome,opts.laneName),t=opts.now??Date.now();
    const other=this.db.prepare("SELECT * FROM codex_lanes WHERE identity=? AND repo_root=? AND lane_name=? AND home!=? AND state!='retired' LIMIT 1").get(identity,repo,opts.laneName.trim(),resolvedHome) as CodexLane|undefined;
    if(other)throw Error(`Lane "${opts.laneName}" already exists under CODEX_HOME=${other.home}; reset it first`);
    this.db.prepare(`INSERT INTO codex_lanes(lane_key,lane_name,identity,repo_root,cwd,home,thread_id,state,active_pid,last_task_id,turn_count,reason,progress_file,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,'bound',NULL,NULL,0,?,NULL,?,?)
      ON CONFLICT(lane_key) DO UPDATE SET cwd=excluded.cwd,thread_id=excluded.thread_id,state='bound',active_pid=NULL,reason=excluded.reason,updated_at=excluded.updated_at`)
      .run(key,opts.laneName.trim(),identity,repo,resolve(opts.cwd),resolvedHome,opts.threadId,opts.reason??'explicit bind',t,t);
    return this.db.prepare('SELECT * FROM codex_lanes WHERE lane_key=?').get(key) as unknown as CodexLane;
  }
  reset(opts:{laneName:string;cwd:string;home?:string;identity?:string;reason?:string;now?:number}):boolean{
    const identity=opts.identity??'global',repo=canonicalCwd(opts.cwd),t=opts.now??Date.now(),why=opts.reason?.trim()||'manual lane reset';
    const changes=opts.home
      ?this.db.prepare("UPDATE codex_lanes SET state='retired',active_pid=NULL,reason=?,updated_at=? WHERE lane_key=? AND state!='retired'").run(why,t,codexLaneKey(identity,opts.cwd,opts.home,opts.laneName)).changes
      :this.db.prepare("UPDATE codex_lanes SET state='retired',active_pid=NULL,reason=?,updated_at=? WHERE identity=? AND repo_root=? AND lane_name=? AND state!='retired'").run(why,t,identity,repo,opts.laneName.trim()).changes;
    return changes>0;
  }
}
/** Durable FIFO per account, driven by the launchd relay. */
export class CodexResumeQueue {
  private db:DatabaseSync;
  constructor(private statePath:string){this.db=openResumeDb(statePath);}
  close(){this.db.close();}
  /** Reserve a foreground run slot atomically. Up to `max` runs share one home; a thread
   * already resumed by a live run or queue launch stays exclusive. Pending recovery never blocks. */
  acquireHomeRun(home:string,thread:string|null=null,max=codexMaxParallel()):{token:string}|{refused:'thread'|'full';active:number}{
    home=canonicalCodexHome(home);
    this.db.exec('BEGIN IMMEDIATE');
    try{
      const runs=liveHomeRuns(this.db,home),queued=activeQueueRuns(this.db,home),active=runs.length+queued.length;
      const refused=thread&&(runs.some(r=>r.thread===thread)||queued.some(r=>r.thread===thread))?'thread':active>=max?'full':null;
      if(refused){this.db.exec('COMMIT');return {refused,active};}
      const token=randomUUID();
      this.db.prepare('INSERT INTO codex_run_slots(token,home,thread,pid,child_pid) VALUES(?,?,?,?,NULL)').run(token,home,thread,process.pid);
      this.db.exec('COMMIT');return {token};
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  setHomeRunChild(token:string,pid:number):void{
    this.db.prepare('UPDATE codex_run_slots SET child_pid=? WHERE token=?').run(pid,token);
  }
  releaseHomeRun(token:string):void{
    this.db.prepare('DELETE FROM codex_run_slots WHERE token=?').run(token);
  }
  list():ResumeRow[]{return this.db.prepare('SELECT * FROM codex_resumes ORDER BY created,rowid').all() as unknown as ResumeRow[];}
  cancel(id:string):boolean{
    const row=this.db.prepare('SELECT state FROM codex_resumes WHERE id=?').get(id) as {state:string}|undefined;
    if(!row)throw Error('Queue entry not found: '+id);
    if(row.state==='running'||row.state==='launching')throw Error('Entry is already running; cancel stops pending work only');
    return !!this.db.prepare("UPDATE codex_resumes SET state='cancelled' WHERE id=? AND state='pending'").run(id).changes;
  }
  /** The same request (chat, account, due time and task) queued twice stays one entry; a different
   * prompt for that chat is an entry of its own. Queuing again what was cancelled, failed or
   * stopped makes it pending again at the back of its account's queue. */
  enqueue(r:CodexResume):string{
    r=checkedResume(r);
    let id=r.laneKey
      ?createHash('sha256').update(JSON.stringify(['lane',r.laneKey,r.taskId??null,r.thread.startsWith('queued:')?'init':r.thread,r.home])).digest('hex')
      :createHash('sha256').update(JSON.stringify([r.identity,r.cwd,r.thread,r.home,r.due,r.args,r.start?.prompt??null])).digest('hex');
    // Adopt an old deduplication key only after verifying its exact scope. Do not
    // duplicate pending recovery created before identity/project joined the key.
    if(!r.laneKey){
      const candidates=this.db.prepare('SELECT * FROM codex_resumes WHERE thread=? AND due=? AND lane_key IS NULL').all(r.thread,r.due) as unknown as ResumeRow[];
      const previous=candidates.find(row=>{
        if(!queueScopeMatches(row,r))return false;
        const saved=JSON.parse(row.body) as CodexResume;
        return JSON.stringify(saved.args)===JSON.stringify(r.args)&&(saved.start?.prompt??null)===(r.start?.prompt??null);
      });
      if(previous)id=previous.id;
    }
    this.db.prepare("INSERT INTO codex_resumes(id,thread,home,due,body,state,pid,log,created,lane_key) VALUES(?,?,?,?,?,'pending',NULL,NULL,?,?) ON CONFLICT(id) DO UPDATE SET thread=excluded.thread,due=excluded.due,body=excluded.body,state='pending',pid=NULL,log=NULL,created=excluded.created,lane_key=excluded.lane_key WHERE codex_resumes.state IN ('cancelled','failed','stopped')").run(id,r.thread,r.home,r.due,JSON.stringify(r),Date.now(),r.laneKey??null);return id;
  }
  /** Keeps a long outage's continuation without scheduling it: Claude may take the work over, and
   * only naming this chat (continueNow) starts it again. */
  park(r:CodexResume):void{
    const id=this.enqueue(r);
    this.db.prepare("UPDATE codex_resumes SET state='stopped' WHERE id=? AND state='pending'").run(id);
  }
  /** After an account switch: this home's waiting chats run at the relay's next pass. A named chat
   * runs alone, also when a long outage had stopped it (its newest entry). */
  continueNow(home:string,thread?:string,now=Date.now()):{thread:string;cwd:string}[]{
    const rows=this.list().filter(row=>canonicalCodexHome(row.home)===canonicalCodexHome(home)&&(!thread||row.thread===thread));
    const waiting=rows.filter(row=>row.state==='pending'),stopped=rows.filter(row=>row.state==='stopped').at(-1);
    const picked=waiting.length?waiting:thread&&stopped&&!rows.some(row=>row.state==='launching'||row.state==='running')?[stopped]:[];
    return picked.flatMap(row=>{
      const r={...JSON.parse(row.body) as CodexResume,due:now};
      const changed=this.db.prepare("UPDATE codex_resumes SET state='pending',due=?,body=?,pid=NULL WHERE id=? AND state=?").run(now,JSON.stringify(r),row.id,row.state).changes;
      return changed?[{thread:row.thread,cwd:r.cwd}]:[];
    });
  }
  /** Pending quota recovery owns no writer. It must not prevent a wake into the live app. */
  held(thread:string,scope?:CodexResumeScope):boolean{
    const rows=this.db.prepare("SELECT * FROM codex_resumes WHERE thread=? AND state IN ('launching','running')").all(thread) as unknown as ResumeRow[];
    // Legacy callers can conservatively hold an active writer; never hold pending recovery.
    return scope?rows.some(row=>queueScopeMatches(row,scope)):rows.length>0;
  }
  continuations(thread:string,scope?:CodexResumeScope):ResumeRow[]{
    // An unscoped wake cannot prove which account/project/identity accepted the thread.
    if(!scope)return [];
    return (this.db.prepare("SELECT * FROM codex_resumes WHERE thread=? AND state='pending' ORDER BY created,rowid").all(thread) as unknown as ResumeRow[])
      .filter(row=>queueScopeMatches(row,scope)&&!(JSON.parse(row.body) as CodexResume).start);
  }
  /** Retire a continuation only after its replacement wake is accepted; quarantine an
   * ambiguous wake instead of replaying it. Never cancel a launch that won the race. */
  settleContinuations(rows:ResumeRow[],state:'superseded'|'uncertain'):void{
    const update=this.db.prepare("UPDATE codex_resumes SET state=? WHERE id=? AND thread=? AND home=? AND body=? AND state='pending'");
    for(const row of rows)update.run(state,row.id,row.thread,row.home,row.body);
  }
  heldLane(laneKey:string):{id:string;thread:string;state:string;due:number}|undefined{
    return this.db.prepare(`SELECT id,thread,state,due FROM codex_resumes WHERE lane_key=? AND state IN ${activeQueueStates} ORDER BY created,rowid LIMIT 1`).get(laneKey) as any;
  }
  async tick(now=Date.now(),held:(cwd:string,scope?:CodexResumeScope)=>boolean=()=>false):Promise<void>{
    for(const row of this.list()){
      let r:CodexResume;
      try{
        r=checkedResume(JSON.parse(row.body) as CodexResume);
        if(canonicalCodexHome(row.home)!==r.home||row.thread!==r.thread)throw Error('Queue home/thread mismatch');
      }catch(e){
        // Do not relaunch or release an unresolved active writer.
        if(row.state==='pending')this.db.prepare("UPDATE codex_resumes SET state='uncertain' WHERE id=? AND state='pending'").run(row.id);
        continue;
      }
      if(row.state==='running'||row.state==='launching'){
        const log=queueLog(row.log);
        const thread=/"type"\s*:\s*"thread.started"[^\n]*?"thread_id"\s*:\s*"([0-9a-f-]{36})"/.exec(log)?.[1];
        const threadMismatch=!!thread&&!r.thread.startsWith('queued:')&&thread!==r.thread;
        if(thread&&!threadMismatch&&r.start){r.thread=thread;r.args=codexResumeArgs(r.args,thread);delete r.start;this.db.prepare('UPDATE codex_resumes SET thread=?,body=? WHERE id=?').run(thread,JSON.stringify(r),row.id);}
        if(thread&&!threadMismatch&&r.laneKey){const ls=new CodexLaneStore(this.statePath);try{ls.bindThread(r.laneKey,thread,now);}catch{/* lane retired */}finally{ls.close();}}
        let receipt:{pid?:number;childPid?:number;boot?:number|null}|null=null,finished=false;
        try{receipt=JSON.parse(readFileSync(row.log+'.pid','utf8'));}catch{/* legacy launch or interrupted before receipt */}
        try{const exit=JSON.parse(readFileSync(row.log+'.exit','utf8'));finished=!exit?.signal;}catch{/* in progress */}
        const sameBoot=receipt&&(receipt.boot===null||Math.abs((receipt.boot??0)-(bootTime()??Number.POSITIVE_INFINITY))<5000);
        if(!finished&&(sameBoot&&(alive(receipt?.pid)||alive(receipt?.childPid))||!receipt&&alive(row.pid??undefined)))continue;
        if(row.state==='launching'&&!receipt&&Date.now()-row.due<60_000)continue;
        if(threadMismatch){
          this.db.prepare("UPDATE codex_resumes SET state='uncertain',pid=NULL WHERE id=? AND state IN ('launching','running')").run(row.id);
          continue;
        }
        if(/already has an active writer/i.test(log)){
          this.db.prepare("UPDATE codex_resumes SET state='pending',due=?,pid=NULL WHERE id=?").run(now+60_000,row.id);
          continue;
        }
        const limit=codexLimitLine(log),due=limit?shortCodexReset(limit,now,r.home):null;
        if(limit&&due){
          r.due=due;r.reason=limit;
          this.db.prepare("UPDATE codex_resumes SET state='pending',due=?,body=?,pid=NULL WHERE id=?").run(due,JSON.stringify(r),row.id);
        }
        else if(limit){writeCodexHandoff({reason:limit,runtimeDir:dirname(this.statePath),cwd:r.cwd,thread:r.thread,home:r.home,progressFile:r.env.OAB_CODEX_PROGRESS,now});}
        if(!limit||!due){
          const completed=/"type"\s*:\s*"turn.completed"/.test(log);
          // A reboot or killed supervisor has no exit receipt. Replay only the same
          // session when one was created, and retain this entry's FIFO position.
          const state=limit?'stopped':completed?'completed':!finished?'pending':'failed';
          this.db.prepare('UPDATE codex_resumes SET state=?,pid=NULL WHERE id=?').run(state,row.id);
          if(r.laneKey&&completed){const ls=new CodexLaneStore(this.statePath);try{ls.release(r.laneKey,{threadId:UUID_RE.test(r.thread)?r.thread:null,incrementTurn:true,now});}finally{ls.close();}}
        }
        if(limit)recordCodexStop(this.statePath,codexRunReporter(r.cwd,r.identity,now),r.codexTwin!,limit,due?`resumes automatically at ${new Date(due).toISOString()}`:limit,()=>now);
        continue;
      }
      if(row.state!=='pending'||row.due>now||held(r.cwd,{home:r.home,identity:r.identity,cwd:r.cwd}))continue;
      if(UUID_RE.test(r.thread)&&!verifiedRollout(r.thread,r.cwd,r.home)){
        this.db.prepare("UPDATE codex_resumes SET state='uncertain' WHERE id=? AND state='pending'").run(row.id);
        continue;
      }
      // Reserve only the head of this account, even when a later entry is due sooner.
      const dir=join(dirname(this.statePath),'codex-resumes');mkdirSync(dir,{recursive:true,mode:0o700});
      const base=join(dir,row.id),logPath=base+'.'+randomUUID()+'.jsonl';
      this.db.exec('BEGIN IMMEDIATE');
      try{
        const rows=this.db.prepare(`SELECT id,home FROM codex_resumes WHERE state IN ${activeQueueStates} ORDER BY created,rowid`).all() as {id:string;home:string}[];
        const head=rows.find(candidate=>canonicalCodexHome(candidate.home)===r.home);
        if(head?.id!==row.id||activeHomeLease(this.db,r.home)||activeHomeQueue(this.db,r.home)){this.db.exec('COMMIT');continue;}
        const reserved=this.db.prepare("UPDATE codex_resumes SET state='launching',log=?,due=? WHERE id=? AND state='pending'").run(logPath,now,row.id).changes;
        this.db.exec('COMMIT');
        if(!reserved)continue;
      }catch(e){this.db.exec('ROLLBACK');throw e;}
      const prompt=r.start?.prompt??`Continue the same task from your progress file ${r.env.OAB_CODEX_PROGRESS||'(use the saved rollout and last task envelope)'}; if that file is absent, use the saved rollout and last task envelope. Preserve completed work and validation. Read channel_inbox(pendingOnly=true) for held messages, preserving each reply route. ${FEW_TESTS}`;
      writeFileSync(base+'.prompt',prompt,{mode:0o600});
      // Keep each attempt's evidence, but classify only its own output. Appending an
      // earlier active-writer refusal would otherwise make a later success retry forever.
      const input=openSync(base+'.prompt','r'),output=openSync(logPath,'wx',0o600);
      try{
        const child=spawn(process.execPath,['--input-type=module','-e',QUEUE_RUNNER,JSON.stringify({binary:r.binary,args:r.args,cwd:r.cwd,log:logPath})],{cwd:r.cwd,env:{...process.env,...r.env,CODEX_HOME:r.home},detached:true,stdio:[input,output,output]});
        await new Promise<void>((resolve,reject)=>{child.once('spawn',resolve);child.once('error',reject);});
        this.db.prepare("UPDATE codex_resumes SET state='running',pid=?,log=? WHERE id=?").run(child.pid!,logPath,row.id);child.unref();
      }catch(e){this.db.prepare("UPDATE codex_resumes SET state='failed' WHERE id=?").run(row.id);console.error(`[Codex resume] ${r.thread}: ${String(e)}`);}
      finally{closeSync(input);closeSync(output);}
    }
  }
}
/** `oab codex run …`: headless `codex exec` (no Codex app needed). Before it starts, a run that
 * the quota left could stop halfway is refused. Codex is told how to reach its Claude chat and
 * keeps a progress file. When the usage limit stops it, the outage is recorded account-wide and
 * the same session resumes after a known short reset. Weekly/long/unknown resets print a
 * takeover note (prompt, changed files, commands, progress, git state) for Claude.
 * It runs on the Codex CLI twin (its own login and quota, the desktop's shared context), so it
 * never spends the desktop account's quota; `--oab-desktop` runs it on the desktop account.
 * Output and exit code pass through unchanged; `--oab-force` skips the quota check. */
export async function runCodex(argv:string[],o:CodexRunOptions={}):Promise<number>{
  const binary=o.binary??process.env.OAB_CODEX_BINARY??'codex',cwd=o.cwd??process.cwd(),now=o.now??Date.now;
  let parsed:ReturnType<typeof parseOabRunFlags>;
  try{parsed=parseOabRunFlags(argv);}catch(e){process.stderr.write(`oab codex run: ${String(e)}\n`);return CODEX_PREFLIGHT_EXIT;}
  const {force,args}=parsed;
  const laneName=o.lane??parsed.lane,taskId=o.taskId??parsed.taskId;
  if(o.twin&&parsed.twin&&o.twin!==parsed.twin){process.stderr.write('oab codex run: conflicting Codex twin selection\n');return CODEX_PREFLIGHT_EXIT;}
  const twin=o.twin??parsed.twin??defaultCodexTwin();
  let homes:ReturnType<typeof configuredCodexHomes>;
  try{homes=configuredCodexHomes();}catch(e){process.stderr.write(`oab codex run: ${String(e)}\n`);return CODEX_PREFLIGHT_EXIT;}
  const home=homes[twin],provider=twinProvider(twin),who=twinTitle(twin),other=twin==='cli'?'--oab-desktop':'--oab-cli';
  if(!home){process.stderr.write('oab codex run: unresolved Codex twin\n');return CODEX_PREFLIGHT_EXIT;}
  const statePath=o.statePath??process.env.OAB_GEMINI_STATE??join(homedir(),'AgentBridge/runtime/gemini-web.sqlite');
  const runLock=new CodexResumeQueue(statePath);
  const lockArgs=args[0]==='--'?args.slice(1):args,lockThread=execShape(lockArgs[0]==='exec'?lockArgs:['exec',...lockArgs]).thread;
  let slot:ReturnType<CodexResumeQueue['acquireHomeRun']>;
  try{slot=runLock.acquireHomeRun(home,lockThread);}catch(e){runLock.close();throw e;}
  if(!('token' in slot)){
    runLock.close();
    process.stderr.write(slot.refused==='thread'
      ?`oab codex run: ${who} thread ${lockThread} already has an active writer\n`
      :`oab codex run: ${who} already has ${slot.active} active writers (max ${codexMaxParallel()}; set OAB_CODEX_MAX_PARALLEL)\n`);
    return CODEX_PREFLIGHT_EXIT;
  }
  const token=slot.token;
  try{
    if(twin==='cli'){
      // Codex's atomic writes can replace a shared file with a copy of its own: link it back.
      try{for(const e of linkCodexTwin(homes))if(e.note)process.stderr.write(`oab codex run: ${e.name}: ${e.note}\n`);}
      catch(e){process.stderr.write(`oab codex run: could not link the CLI twin's shared context: ${e instanceof Error?e.message:String(e)}\n`);}
    }
    // `oab codex run --oab-force -- exec …` keeps commander's `--` in front of the exec arguments.
    if(args[0]==='--')args.shift();
    const runtimeDir=dirname(statePath),identity=o.identity??process.env.AGENT_BRIDGE_IDENTITY??'global';
    if(!identity.trim()){process.stderr.write('oab codex run: unresolved identity\n');return CODEX_PREFLIGHT_EXIT;}
    let execArgs=args[0]==='exec'?[...args]:['exec',...args];
    if(!execArgs.some(a=>a.includes(`${MCP_SERVER_NAME}.tool_timeout_sec`)))execArgs.splice(1,0,'-c',`mcp_servers.${MCP_SERVER_NAME}.tool_timeout_sec=${CODEX_ASK_TIMEOUT_S}.0`);
    let shape=execShape(execArgs),runCwd=canonicalCodexHome(shape.cd?resolve(cwd,shape.cd):cwd);
    const reporter=codexRunReporter(runCwd,identity,now());
    if(execArgs.includes('--last')||(execArgs.includes('resume')&&!shape.thread)){process.stderr.write('oab codex run: resume --last is ambiguous; specify an exact thread ID\n');return CODEX_PREFLIGHT_EXIT;}
    const laneKey=laneName?codexLaneKey(identity,runCwd,home,laneName):undefined;
    let existingLane:CodexLane|null=null;
    if(laneName&&laneKey){
      const ls=new CodexLaneStore(statePath);
      try{existingLane=ls.inspect(laneName,runCwd,home,identity);}
      catch(e){process.stderr.write(`oab codex run: ${e instanceof Error?e.message:String(e)}\n`);return CODEX_PREFLIGHT_EXIT;}
      finally{ls.close();}
      if(existingLane?.active_pid&&existingLane.active_pid!==process.pid&&alive(existingLane.active_pid)){
        process.stderr.write(`oab codex run: lane "${laneName}" is already running (pid ${existingLane.active_pid}); skipping to avoid concurrent writes to ${existingLane.thread_id??'the lane chat'}.\n`);
        return CODEX_PREFLIGHT_EXIT;
      }
      const q=new CodexResumeQueue(statePath);
      try{
        const held=q.heldLane(laneKey);
        if(held){
          process.stderr.write(`oab codex run: lane "${laneName}" already has ${held.state} work (${held.thread}) due at ${new Date(held.due).toISOString()}; skipping without creating a new chat.\n`);
          return CODEX_PREFLIGHT_EXIT;
        }
      }finally{q.close();}
      if(existingLane?.thread_id){
        try{execArgs=injectLaneResume(execArgs,existingLane.thread_id);shape=execShape(execArgs);}
        catch(e){process.stderr.write(`oab codex run: ${e instanceof Error?e.message:String(e)}\n`);return CODEX_PREFLIGHT_EXIT;}
      }
    }
    if(shape.thread&&!verifiedRollout(shape.thread,runCwd,home)){
      process.stderr.write(`oab codex run: thread ${shape.thread} has no verified rollout in ${home} for ${runCwd}\n`);return CODEX_PREFLIGHT_EXIT;
    }
    const start=now(),progressDir=o.progressDir??join(tmpdir(),'oab-codex-runs');
    const progressFile=o.progressFile??parsed.progressFile??existingLane?.progress_file??(laneKey
      ?join(progressDir,`lane-${laneKey.slice(0,16)}.md`)
      :join(progressDir,`progress-${new Date(start).toISOString().replace(/[:.]/g,'-')}-${process.pid}-${randomUUID()}.md`));
    mkdirSync(dirname(progressFile),{recursive:true,mode:0o700});
    const contact=await (o.claudeContact??claudeFromSession)();
    const envelope=`[Agent Bridge] ${contact?`Your Claude partner can give you context or help: ask it with open-agent-bridge message_client_session(clientId="${contact}", message, expectsResponse=true, timeoutMs=${CODEX_ASK_WAIT_MS}) instead of guessing. Its answer comes back in that tool result (Claude may need a few minutes); if the call returns without one, continue with work that does not need it and call channel_inbox(pendingOnly=true) before you rely on the answer. `:''}After each finished step, overwrite ${progressFile} with short sections Objective / Done (files, test results) / Next. A short usage-limit stop resumes this same session and account automatically after reset; a weekly or long outage goes to Claude with this progress file and rollout. ${FEW_TESTS}`;
    if(shape.prompt!==null){
      const task=execArgs[shape.prompt];
      const firstLine=task.trim().split('\n')[0].replace(/\s+/g,' ').trim().slice(0,60);
      const title=`${basename(runCwd)}: ${firstLine}`;
      execArgs[shape.prompt]=`${title}\n\n${task}\n\n${envelope}`;
    }
    const env:Record<string,string>={CODEX_HOME:home,OAB_CODEX_PROGRESS:progressFile,AGENT_BRIDGE_IDENTITY:identity,AGENT_BRIDGE_PROJECT:runCwd,...(laneName?{OAB_CODEX_LANE:laneName}:{}),...(taskId?{OAB_CODEX_TASK:taskId}:{}),...(process.env.AGENT_BRIDGE_REGISTRY?{AGENT_BRIDGE_REGISTRY:process.env.AGENT_BRIDGE_REGISTRY}:{}),...(process.env.PATH?{PATH:process.env.PATH}:{}),...(contact?{OAB_CLAUDE_CONTACT:contact}:{})};
    if(!force){
      let reading=(o.reading??(()=>latestCodexRateReading(now()-6*3_600_000,home)))();
      // A reading taken before the current login was saved may belong to another account: ask Codex itself.
      const login=codexLoginStamp(home);
      if(reading&&login&&reading.at<login.mtimeMs)reading=await (o.liveReading??(()=>codexLiveRateLimits(binary,20_000,{home})))();
      let outage:{expiresAt:number;evidence:string}|null=null;
      const n=new NativeWorkflow(statePath+'.native.sqlite',now);
      try{const u=n.unavailable(reporter,provider);if(u?.reason==='quota')outage=u;}catch{/* no record */}finally{n.close();}
      // A window that has reset since the reading counts as empty.
      const used=(v:number|null,resetAt:number|null)=>resetAt!==null&&resetAt<=now()?0:v;
      const primary=reading?used(reading.primary,reading.primaryResetsAt):null,secondary=reading?used(reading.secondary,reading.secondaryResetsAt):null;
      const full=!!reading&&((reading.reached&&(codexReadingReset(reading)??Number.POSITIVE_INFINITY)>now())||(primary??0)>=CODEX_PREFLIGHT.primary||(secondary??0)>=CODEX_PREFLIGHT.secondary);
      if(outage||full){
        const why=outage?`${who} is out of quota until ${new Date(outage.expiresAt).toLocaleString()} (${outage.evidence.slice(0,200)})`
          :`${who} has used ${pct(primary)} of its 5-hour window and ${pct(secondary)} of its weekly window (limits for starting: ${CODEX_PREFLIGHT.primary}% / ${CODEX_PREFLIGHT.secondary}%)`;
        const reset=Math.max(outage?.expiresAt??0,reading?Math.max((secondary??0)>=CODEX_PREFLIGHT.secondary?reading.secondaryResetsAt??0:0,(primary??0)>=CODEX_PREFLIGHT.primary?reading.primaryResetsAt??0:0,reading.reached?codexReadingReset(reading)??0:0):0);
        let queued='';
        if(Number.isFinite(reset)&&reset>now()&&reset<=now()+CODEX_MAX_OUTAGE_MS){
          const prompt=shape.prompt!==null?execArgs[shape.prompt]:!process.stdin.isTTY?envelope+readFileSync(0,'utf8'):null;
          if(prompt){
            const thread=shape.thread??existingLane?.thread_id??'queued:'+randomUUID(),due=reset+60_000;
            // Resolve -C once, then use stdin so shell text never becomes executable code.
            const queueArgs=shape.thread||existingLane?.thread_id||args.includes('--last')?codexResumeArgs(execArgs,shape.thread??existingLane?.thread_id??'--last'):codexResumeArgs(execArgs,thread).slice(0,-3).concat('-');
            const q=new CodexResumeQueue(statePath);
            try{const id=q.enqueue({thread,cwd:runCwd,home,codexTwin:twin,binary,args:queueArgs,env,due,identity,reason:why,laneKey,taskId,start:{prompt}});queued=` Queued ${id}; ${shape.thread||existingLane?.thread_id?'resumes':'starts'} automatically at ${new Date(due).toISOString()} on the same account (FIFO).`;}finally{q.close();}
          }
        }
        process.stderr.write(`oab codex run: not started. ${why}.${queued||` No known reset/task input to queue; use Claude/Gemini, ${other}, or --oab-force.`}\n`);
        return CODEX_PREFLIGHT_EXIT;
      }
    }
    if(laneName&&laneKey){
      const ls=new CodexLaneStore(statePath);
      try{
        const acq=ls.acquire({laneName,cwd:runCwd,home,identity,pid:process.pid,taskId,progressFile,now:start});
        if(acq.status==='busy'){process.stderr.write(`oab codex run: lane "${laneName}" is already running (pid ${acq.pid}).\n`);return CODEX_PREFLIGHT_EXIT;}
      }finally{ls.close();}
    }
    let result:{code:number;tail:string;thread?:string|null};
    try{result=await (o.exec??((b,a,c,e)=>passThrough(b,a,c,e,pid=>runLock.setHomeRunChild(token,pid))))(binary,execArgs,cwd,env);}
    catch(e){
      if(laneKey){const ls=new CodexLaneStore(statePath);try{ls.release(laneKey);}finally{ls.close();}}
      throw e;
    }
    const {code,tail}=result;
    const thread=shape.thread??existingLane?.thread_id??result.thread??threadFromOutput(tail);
    const limit=code!==0?codexLimitLine(tail):null;
    if(laneKey){
      const ls=new CodexLaneStore(statePath);
      try{
        if(code!==0&&!limit&&existingLane?.thread_id&&LANE_MISSING_ROLLOUT.test(tail)){
          ls.release(laneKey,{brokenReason:tail.trim().slice(-300),now:now()});
        }else{
          ls.release(laneKey,{threadId:thread,incrementTurn:code===0,now:now()});
        }
      }finally{ls.close();}
    }
    if(!limit)return code;
    const due=shortCodexReset(limit,now(),home);
    if(due&&thread&&/^[0-9a-f-]{36}$/i.test(thread)){
      const q=new CodexResumeQueue(statePath);
      try{q.enqueue({thread,cwd:runCwd,home,codexTwin:twin,binary,args:codexResumeArgs(execArgs,thread),env,due,identity,reason:limit,laneKey,taskId});}finally{q.close();}
      const notice=`${who} chat ${thread} resumes automatically at ${new Date(due).toISOString()} on the same account; progress file ${progressFile}; sooner on another account: oab codex switch --continue ${thread}`;
      process.stdout.write(`\nAgent Bridge: ${notice}.\n`);
      recordCodexStop(statePath,reporter,twin,limit,notice,now);return code;
    }
    let handoffPath='';
    if(thread&&UUID_RE.test(thread)){
      const q=new CodexResumeQueue(statePath);
      try{q.park({thread,cwd:runCwd,home,codexTwin:twin,binary,args:codexResumeArgs(execArgs,thread),env,due:now()+CODEX_MAX_OUTAGE_MS,identity,reason:limit,laneKey,taskId});}
      catch(e){process.stderr.write(`oab codex run: could not keep the chat for a later account switch: ${e instanceof Error?e.message:String(e)}\n`);}
      finally{q.close();}
      process.stdout.write(`\nAgent Bridge: to continue this same chat on another account: oab codex switch --continue ${thread}\n`);
    }
    try{
      const h=writeCodexHandoff({reason:`${who}: ${limit}`,runtimeDir,cwd:runCwd,thread:thread??undefined,since:thread?start:undefined,progressFile,now:now(),home});
      handoffPath=h.path;process.stdout.write(`\n${h.text}\n(Saved as ${h.path})\n`);
    }catch(e){process.stderr.write(`oab codex run: could not write the takeover note: ${e instanceof Error?e.message:String(e)}\n`);}
    try{recordCodexStop(statePath,reporter,twin,limit,`Headless ${who} run failed: ${limit}${handoffPath?`; takeover note ${handoffPath}`:''}`,now);}
    catch(e){process.stderr.write(`oab codex run: could not record the Codex outage: ${e instanceof Error?e.message:String(e)}\n`);}
    return code;
  }finally{try{runLock.releaseHomeRun(token);}finally{runLock.close();}}
}
/** Quota records are per account (twin), so the reporter of a headless Codex run only supplies the identity. */
export function codexRunReporter(cwd:string,identity:string,now:number,name='oab codex run'):AgentRegistration{
  return {agentId:'oab-codex-run',name,url:'',wsUrl:'',port:0,entryType:'client',identity,sessionContext:{provider:'codex',sessionId:'oab-codex-run'},
    projectPath:cwd,projectName:'codex-run',projectType:'cli',registeredAt:now,card:{name,description:'',url:'',version:'1',protocolVersion:'0.3.0',
      capabilities:{streaming:false,pushNotifications:false,stateTransitionHistory:false},defaultInputModes:['text'],defaultOutputModes:['text'],skills:[]}};
}
/** Records a usage-limit stop for one Codex account (twin) until its reset: the time in the
 * error, or that account's latest rate reading. */
export function recordCodexStop(statePath:string,reporter:AgentRegistration,twin:CodexTwin,limit:string,evidence:string,now:()=>number=Date.now){
  const n=new NativeWorkflow(statePath+'.native.sqlite',now);
  try{
    const t=now(),reading=latestCodexRateReading(t-3_600_000,configuredCodexHomes()[twin]),until=Math.min(Math.max(codexResetAt(limit,t),reading?.reached?codexReadingReset(reading)??0:0),t+CODEX_MAX_OUTAGE_MS-120_000);
    n.reportUnavailable(reporter,twinProvider(twin),'quota',evidence,until);
  }finally{n.close();}
}
function threadFromOutput(log:string):string|null{
  const thread=/^session id:\s*([0-9a-f-]{36})\s*$/im.exec(log)?.[1]??/^\s*\{"type"\s*:\s*"thread.started"[^\n]*?"thread_id"\s*:\s*"([0-9a-f-]{36})"/m.exec(log)?.[1];
  return thread&&UUID_RE.test(thread)?thread:null;
}
function passThrough(binary:string,args:string[],cwd:string,env:Record<string,string>,onSpawn:(pid:number)=>void){return new Promise<{code:number;tail:string;thread:string|null}>((resolve,reject)=>{
  let tail='',head='',thread:string|null=null;
  const keep=(c:Buffer)=>{const chunk=c.toString('utf8');tail=(tail+chunk).slice(-32_768);if(!thread){head=(head+chunk).slice(0,32_768);thread=threadFromOutput(head)||threadFromOutput(tail);}};
  const child=spawn(binary,args,{cwd,env:{...process.env,...env},stdio:['inherit','pipe','pipe']});
  child.stdout.on('data',(c:Buffer)=>{process.stdout.write(c);keep(c);});
  child.stderr.on('data',(c:Buffer)=>{process.stderr.write(c);keep(c);});
  let leaseError:unknown;
  try{if(child.pid)onSpawn(child.pid);}catch(e){leaseError=e;child.kill();}
  child.on('error',reject);child.on('close',code=>leaseError?reject(leaseError):resolve({code:code??1,tail,thread}));
});}
