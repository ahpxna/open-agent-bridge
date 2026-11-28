import {existsSync, mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, join} from 'node:path';
import type {Provider, ProviderOutage} from './native-workflow.js';
import {AGY_GROUP_TITLE, agyQuotaNotes, agyUsagePath, readAgyUsageCache, type AgyGroup, type AgyUsage} from './antigravity-run.js';
import {latestCodexRateReading} from './codex-quota.js';
import {CodexLaneStore, CodexResumeQueue} from './codex-run.js';
import {codexCliTwinReady, twinHome, type CodexTwin} from './codex-twins.js';

export interface CodexTwinQuota {
  home:string;primaryUsedPct:number|null;secondaryUsedPct:number|null;
  primaryResetsAt:string|null;secondaryResetsAt:string|null;reached:boolean;at:string;
}
export interface WorkerLaneSummary {
  lane:string;state:string;threadId:string|null;home:string;cwd:string;
  turns:number;lastTask:string|null;running:boolean;queuedDue:string|null;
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
  /** Active persistent Codex lanes (one fixed thread ID reused across tasks and retries). */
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
      const home=twinHome(twin);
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
export function readWorkerLanes(statePath:string):WorkerLaneSummary[]{
  if(!existsSync(statePath+'.resumes.sqlite'))return [];
  const ls=new CodexLaneStore(statePath),q=new CodexResumeQueue(statePath);
  try{
    return ls.list().filter(r=>r.state!=='retired').map(r=>{
      const held=q.heldLane(r.lane_key);
      let running=held?.state==='running'||held?.state==='launching';
      if(!running&&r.active_pid){try{process.kill(r.active_pid,0);running=true;}catch{/* exited */}}
      return {
        lane:r.lane_name,state:r.state,threadId:r.thread_id,home:r.home,cwd:r.cwd,
        turns:r.turn_count,lastTask:r.last_task_id,running,
        queuedDue:held?new Date(held.due).toISOString():null,
      };
    });
  }catch{return [];}
  finally{q.close();ls.close();}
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
  const codexNotes=codexQuotaNotes(codexQuota?.codex),cliNotes=codexQuotaNotes(codexQuota?.['codex-cli']);
  const notes:Partial<Record<Provider,string[]>>={
    ...(agyUsage?{antigravity:agyQuotaNotes(agyUsage,now,at=>untilLabel(at,now))}:{}),
    ...(codexNotes.length?{codex:codexNotes}:{}),
    ...(codexCli||cliNotes.length?{'codex-cli':cliNotes}:{}),
  };
  const hasCodexQuota=!!codexQuota&&Object.keys(codexQuota).length>0;
  return {
    updatedAt:now,updatedAtIso:new Date(now).toISOString(),summaryLine:workerStatusLine(active,now,notes),providers,
    ...(agyUsage?{antigravityQuota:agyUsage}:{}),
    ...(hasCodexQuota?{codexQuota}:{}),
    ...(lanes.length?{lanes}:{}),
  };
}
export function writeWorkerStatus(statePath:string,out:Partial<Record<Provider,ProviderOutage>>,now=Date.now()){
  const path=workerStatusPath(statePath),tmp=`${path}.${process.pid}.tmp`;
  const codexQuota=readCodexQuotaSnapshot(now),lanes=readWorkerLanes(statePath);
  const status=buildWorkerStatus(out,now,readAgyUsageCache(agyUsagePath(dirname(statePath))),codexCliTwinReady(),codexQuota,lanes);
  mkdirSync(dirname(path),{recursive:true,mode:0o700});writeFileSync(tmp,`${JSON.stringify(status,null,2)}\n`,{mode:0o600});renameSync(tmp,path);return status;
}
export function readWorkerStatusLine(path=workerStatusPath()):string|null{
  try{const s=JSON.parse(readFileSync(path,'utf8')) as Partial<WorkerStatus>;return typeof s.summaryLine==='string'?s.summaryLine:null;}catch{return null;}
}
