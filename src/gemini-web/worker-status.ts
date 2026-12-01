import {existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync} from 'node:fs';
import {homedir, uptime} from 'node:os';
import {dirname, isAbsolute, join, resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import type {Provider, ProviderOutage} from './native-workflow.js';
import {AGY_GROUP_TITLE, agyQuotaNotes, agyUsagePath, readAgyUsageCache, type AgyGroup, type AgyUsage} from './antigravity-run.js';
import {latestCodexRateReading} from './codex-quota.js';
import type {CodexLane, CodexResume} from './codex-run.js';
import {canonicalCodexHome, codexCliTwinReady, codexTwinForHome, configuredCodexHomes, twinProvider, type CodexTwin} from './codex-twins.js';

export interface CodexTwinQuota {
  home:string;primaryUsedPct:number|null;secondaryUsedPct:number|null;
  primaryResetsAt:string|null;secondaryResetsAt:string|null;reached:boolean;at:string;
}
export interface WorkerLaneSummary {
  lane:string;state:string;threadId:string|null;home:string;cwd:string;
  turns:number;lastTask:string|null;running:boolean;queuedDue:string|null;
  /** Lane persistence is not proof of an online chat. Unknown means insufficient live evidence. */
  activity?:'busy'|'queued'|'idle'|'unknown';
  codexTwin?:CodexTwin|'unknown';bossRole?:'codex'|'codex-cli'|'unknown';codexHome?:string;
  identity?:string;projectPath?:string;updatedAt?:number;
}
/** Live provider status shared with every chat. The relay rewrites it whenever an
 * outage starts or ends; the argon-team prompt hook adds its summary line to each
 * Claude prompt, so no agent has to ask whether a provider is out. */
export interface WorkerStatus {
  updatedAt:number;updatedAtIso:string;summaryLine:string;
  providers:Record<Provider,{state:'ok'}|(ProviderOutage&{untilIso:string;untilLabel:string})>;
  /** Per model group shares left, from the last `agy -p /usage` reading. */ antigravityQuota?:AgyUsage;
  /** Latest 5-hour and weekly Codex usage readings for desktop (~/.codex) and CLI (~/.codex-cli). */
  codexQuota?:Partial<Record<'codex'|'codex-cli',CodexTwinQuota>>;
  /** Persistent Codex lanes, including idle or unverified lanes. Not a live-client roster. */
  lanes?:WorkerLaneSummary[];
}
const ORDER:Provider[]=['gemini','codex','codex-cli','claude','antigravity'];
export const GEMINI_OK='Gemini OK: tasks only via gemini.md in your project folder (never commit it).';
const TITLE:Record<Provider,string>={gemini:'Gemini',codex:'Codex','codex-cli':'Codex CLI',claude:'Claude',antigravity:'Antigravity'};
/** Listed only once the bridge has seen them (a note or an outage): Antigravity, and Codex CLI (desktop's twin). */
const OPTIONAL=new Set<Provider>(['codex-cli','antigravity']);
export const sanitizeEvidence=(raw:string,max=240)=>raw
  .replace(/\bBearer\s+\S+/gi,'Bearer [redacted]').replace(/\b(?:sk-[\w-]{10,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)/g,'[redacted]')
  .replace(/\b(capability|token|password|secret|api[_-]?key)\s*[:=]\s*["']?[\w-]{8,}["']?/gi,'$1=[redacted]').replace(/\s+/g,' ').trim().slice(0,max);
export function untilLabel(at:number,now=Date.now()){
  const d=new Date(at),time=d.toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit'}).replace(/\s/g,' ');
  return d.toDateString()===new Date(now).toDateString()?time:`${d.toLocaleDateString('en-US',{month:'short',day:'numeric'})} ${time}`;
}
/** Only quota outages end at a known time; tools/login/permission faults last until a successful call clears them. */
const outageUntil=(o:{reason:string;expiresAt:number},now:number)=>o.reason==='quota'?untilLabel(o.expiresAt,now):'recovery is verified';
/** An Antigravity outage tagged with one model group ("[gemini] …") leaves the other group usable. */
const title=(p:Provider,evidence='')=>{
  const groups=p==='antigravity'?[...new Set([...evidence.matchAll(/\[(gemini|3p)\]/g)].map(m=>m[1] as AgyGroup))]:[];
  return groups.length===1?`${TITLE[p]} ${AGY_GROUP_TITLE[groups[0]]}`:TITLE[p];
};
function codexQuotaNotes(q:CodexTwinQuota|undefined):string[]{
  if(!q)return [];
  const parts:string[]=[];
  if(q.primaryUsedPct!==null)parts.push(`5h ${Math.round(q.primaryUsedPct)}%`);
  if(q.secondaryUsedPct!==null)parts.push(`wk ${Math.round(q.secondaryUsedPct)}%`);
  return parts.length?[parts.join(', ')]:[];
}
export function readCodexQuotaSnapshot(now=Date.now()):Partial<Record<'codex'|'codex-cli',CodexTwinQuota>>{
  const out:Partial<Record<'codex'|'codex-cli',CodexTwinQuota>>={};
  const twins:Array<{key:'codex'|'codex-cli';twin:CodexTwin}>=[{key:'codex',twin:'desktop'},...(codexCliTwinReady()?[{key:'codex-cli' as const,twin:'cli' as const}]:[])];
  for(const {key,twin} of twins){
    try{
      const home=configuredCodexHomes()[twin];
      const r=latestCodexRateReading(now-6*3_600_000,home);
      if(!r)continue;
      const used=(v:number|null,resetAt:number|null)=>resetAt!==null&&resetAt<=now?0:v;
      const primaryUsedPct=used(r.primary,r.primaryResetsAt),secondaryUsedPct=used(r.secondary,r.secondaryResetsAt);
      const reached=r.reached&&((r.primaryResetsAt??0)>now||(r.secondaryResetsAt??0)>now);
      out[key]={
        home,primaryUsedPct,secondaryUsedPct,
        primaryResetsAt:r.primaryResetsAt?new Date(r.primaryResetsAt).toISOString():null,
        secondaryResetsAt:r.secondaryResetsAt?new Date(r.secondaryResetsAt).toISOString():null,
        reached,at:new Date(r.at).toISOString(),
      };
    }catch{/* unreadable home in restricted sandbox */}
  }
  return out;
}
/** A lane has no heartbeat contract. A live PID plus recent lifecycle/progress
 * evidence is sufficient for a bounded busy indication, not proof of an online app.
 * Silence, PID reuse across boots, or incomplete receipts must degrade to unknown. */
const LANE_FRESH_MS=5*60_000;
const fresh=(at:number,now:number)=>Number.isFinite(at)&&at<=now&&now-at<=LANE_FRESH_MS;
const mtime=(path:string|null)=>{try{return path?statSync(path).mtimeMs:0;}catch{return 0;}};
const pidAlive=(pid:unknown):boolean=>{
  if(typeof pid!=='number'||!Number.isSafeInteger(pid)||pid<=0)return false;
  try{process.kill(pid,0);return true;}catch{return false;}
};
function laneTwin(home:string):CodexTwin|undefined{
  if(!home||!isAbsolute(home))return undefined;
  try{return codexTwinForHome(home);}catch{return undefined;}
}
type LaneResumeRow={home:string;thread:string;body:string;state:string;pid:number|null;log:string|null;due:number;lane_key:string};
function matchingResume(row:LaneResumeRow,lane:CodexLane):boolean{
  try{
    const r=JSON.parse(row.body) as CodexResume;
    return !!laneTwin(lane.home)&&laneTwin(row.home)===laneTwin(lane.home)
      &&laneTwin(r.home)===laneTwin(lane.home)&&r.laneKey===lane.lane_key
      &&r.identity===lane.identity&&resolve(r.cwd)===resolve(lane.cwd)
      &&r.thread===row.thread&&(!lane.thread_id||row.thread===lane.thread_id);
  }catch{return false;}
}
function resumeBusy(row:LaneResumeRow,now:number,boot:number):boolean{
  if(!row.log||existsSync(row.log+'.exit')||row.due<boot||row.due>now)return false;
  try{
    const receipt=JSON.parse(readFileSync(row.log+'.pid','utf8')) as {pid?:number;childPid?:number;boot?:number|null};
    return typeof receipt.boot==='number'&&Math.abs(receipt.boot-boot)<5000
      &&mtime(row.log+'.pid')>=row.due
      &&(fresh(row.due,now)||fresh(mtime(row.log),now))
      &&(pidAlive(receipt.pid)||pidAlive(receipt.childPid));
  }catch{return false;}
}
function normalizeLane(lane:WorkerLaneSummary,now:number):WorkerLaneSummary{
  const twin=laneTwin(lane.home);
  const scoped=!!twin&&!!lane.identity&&!!lane.projectPath&&isAbsolute(lane.projectPath);
  const consistent=scoped&&(lane.codexTwin===undefined||lane.codexTwin===twin)
    &&(lane.bossRole===undefined||lane.bossRole===twinProvider(twin!))
    &&(lane.codexHome===undefined||laneTwin(lane.codexHome)===twin);
  const activity=consistent&&typeof lane.updatedAt==='number'&&lane.updatedAt<=now?lane.activity??'unknown':'unknown';
  return {...lane,codexTwin:consistent?twin!:'unknown',bossRole:consistent?twinProvider(twin!):'unknown',
    codexHome:consistent?canonicalCodexHome(lane.home):undefined,
    activity,running:activity==='busy'};
}
export function readWorkerLanes(statePath:string,now=Date.now()):WorkerLaneSummary[]{
  const path=statePath+'.resumes.sqlite';
  if(!existsSync(path))return [];
  // The normal stores migrate/chmod the database in their constructors. Status must not.
  let db:DatabaseSync|undefined;
  try{
    db=new DatabaseSync(path,{readOnly:true});
    db.exec("BEGIN");
    const lanes=db.prepare("SELECT * FROM codex_lanes WHERE state!='retired' ORDER BY updated_at DESC, created_at DESC").all() as unknown as CodexLane[];
    const resumes=db.prepare("SELECT home,thread,body,state,pid,log,due,lane_key FROM codex_resumes WHERE lane_key IS NOT NULL AND state IN ('pending','launching','running') ORDER BY created,rowid").all() as unknown as LaneResumeRow[];
    const boot=Date.now()-uptime()*1000;
    return lanes.map(r=>{
      const held=resumes.filter(row=>row.lane_key===r.lane_key);
      const matched=held.filter(row=>matchingResume(row,r));
      const directBusy=r.updated_at>=boot&&r.updated_at<=now&&pidAlive(r.active_pid)
        &&(fresh(r.updated_at,now)||(mtime(r.progress_file)>=r.updated_at&&fresh(mtime(r.progress_file),now)));
      const validState=r.state==='bound'||r.state==='creating';
      let activity:NonNullable<WorkerLaneSummary['activity']>='unknown';
      if(validState&&held.length===matched.length){
        if(directBusy||matched.some(row=>row.state!=='pending'&&resumeBusy(row,now,boot)))activity='busy';
        else if(!r.active_pid&&matched.length&&matched.every(row=>row.state==='pending'))activity='queued';
        else if(!r.active_pid&&!held.length&&r.state==='bound')activity='idle';
      }
      const due=matched[0]?.due;
      return normalizeLane({
        lane:r.lane_name,state:r.state,threadId:r.thread_id,home:r.home,cwd:r.cwd,
        turns:r.turn_count,lastTask:r.last_task_id,running:false,
        queuedDue:typeof due==='number'&&Number.isFinite(due)&&Math.abs(due)<=8.64e15?new Date(due).toISOString():null,
        activity,identity:r.identity,projectPath:r.repo_root,updatedAt:r.updated_at,
      },now);
    });
  }catch{return [];}
  finally{db?.close();}
}
/** Antigravity is a helper: it is listed once the bridge has seen it (`notes.antigravity` or an
 * outage), and its work falls back to Gemini/Claude, never to Codex. Codex CLI is listed when its
 * login exists (`notes['codex-cli']`): Codex desktop's work can go to it, and the other way round. */
export function workerStatusLine(out:Partial<Record<Provider,{reason:string;expiresAt:number;evidence?:string}>>,now=Date.now(),notes:Partial<Record<Provider,string[]>>={}){
  // Gemini takes its work from gemini.md files the user's Gemini schedule reads, not through bridge tools:
  // only a quota outage stops it.
  if(out.gemini&&out.gemini.reason!=='quota'){out={...out};delete out.gemini;}
  const main=ORDER.filter(p=>p!=='antigravity'&&!out[p]&&(p!=='codex-cli'||notes['codex-cli']));
  const down=ORDER.flatMap(p=>{const o=out[p],t=o?title(p,o.evidence):'',use=(p==='antigravity'?main.filter(x=>x!=='codex'&&x!=='codex-cli'):main).map(x=>TITLE[x]);
    return o?[`${t} OUT (${o.reason}) until ${outageUntil(o,now)}: do not give ${t} work; use ${use.join('/')||'no other provider'}.`]:[];});
  const ok=ORDER.filter(p=>!out[p]&&(!OPTIONAL.has(p)||notes[p]));
  return `Live worker status: ${[...down,...ok.map(p=>p==='gemini'?GEMINI_OK:`${TITLE[p]} OK${notes[p]?.length?` (${notes[p]!.join('; ')})`:''}.`)].join(' ')}`;
}
export const workerStatusPath=(statePath?:string)=>statePath?join(dirname(statePath),'worker-status.json'):process.env.OAB_WORKER_STATUS||join(homedir(),'AgentBridge/runtime/worker-status.json');
/** `agyUsage` is the last Antigravity quota reading (`oab antigravity run`/`usage` refresh it). */
export function buildWorkerStatus(
  out:Partial<Record<Provider,ProviderOutage>>,now=Date.now(),agyUsage:AgyUsage|null=null,codexCli=codexCliTwinReady(),
  codexQuota:Partial<Record<'codex'|'codex-cli',CodexTwinQuota>>|null=null,lanes:WorkerLaneSummary[]=[],
):WorkerStatus{
  const active=Object.fromEntries(ORDER.flatMap(p=>{const o=out[p];return o&&o.expiresAt>now?[[p,o]]:[];})) as Partial<Record<Provider,ProviderOutage>>;
  const providers=Object.fromEntries(ORDER.map(p=>{const o=active[p];return [p,o?{...o,evidence:sanitizeEvidence(o.evidence),untilIso:o.reason==='quota'?new Date(o.expiresAt).toISOString():'',untilLabel:outageUntil(o,now)}:{state:'ok'}];})) as WorkerStatus['providers'];
  // A reading must belong to the named home; missing or conflicting provenance
  // cannot be silently assigned to the relay's default account.
  const verifiedQuota:NonNullable<WorkerStatus['codexQuota']>={};
  for(const key of ['codex','codex-cli'] as const){
    const reading=codexQuota?.[key];
    if(reading&&laneTwin(reading.home)===(key==='codex'?'desktop':'cli'))verifiedQuota[key]=reading;
  }
  const codexNotes=codexQuotaNotes(verifiedQuota.codex),cliNotes=codexQuotaNotes(verifiedQuota['codex-cli']);
  const notes:Partial<Record<Provider,string[]>>={
    ...(agyUsage?{antigravity:agyQuotaNotes(agyUsage,now,at=>untilLabel(at,now))}:{}),
    ...(codexNotes.length?{codex:codexNotes}:{}),
    ...(codexCli||cliNotes.length?{'codex-cli':cliNotes}:{}),
  };
  const hasCodexQuota=Object.keys(verifiedQuota).length>0;
  return {
    updatedAt:now,updatedAtIso:new Date(now).toISOString(),summaryLine:workerStatusLine(active,now,notes),providers,
    ...(agyUsage?{antigravityQuota:agyUsage}:{}),
    ...(hasCodexQuota?{codexQuota:verifiedQuota}:{}),
    ...(lanes.length?{lanes:lanes.map(lane=>normalizeLane(lane,now))}:{}),
  };
}
export function writeWorkerStatus(statePath:string,out:Partial<Record<Provider,ProviderOutage>>,now=Date.now()){
  const path=workerStatusPath(statePath),tmp=`${path}.${process.pid}.tmp`;
  const codexQuota=readCodexQuotaSnapshot(now),lanes=readWorkerLanes(statePath,now);
  const status=buildWorkerStatus(out,now,readAgyUsageCache(agyUsagePath(dirname(statePath))),codexCliTwinReady(),codexQuota,lanes);
  mkdirSync(dirname(path),{recursive:true,mode:0o700});writeFileSync(tmp,`${JSON.stringify(status,null,2)}\n`,{mode:0o600});renameSync(tmp,path);return status;
}
export function readWorkerStatusLine(path=workerStatusPath()):string|null{
  try{const s=JSON.parse(readFileSync(path,'utf8')) as Partial<WorkerStatus>;return typeof s.summaryLine==='string'?s.summaryLine:null;}catch{return null;}
}
