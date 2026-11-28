import {closeSync, openSync, readdirSync, readSync, statSync} from 'node:fs';
import {homedir} from 'node:os';
import {join, resolve} from 'node:path';
import {openCodexAppServer, type CodexAppServerOptions} from './codex-app-server.js';

export interface CodexLoginStamp {mtimeMs:number;size:number;ino:number;}
export interface CodexRateReading {at:number;primary:number|null;secondary:number|null;primaryResetsAt:number|null;secondaryResetsAt:number|null;reached:boolean;}
/** allowed is the backend's own ordinaryUsageAllowed; null means Codex did not say. */
export interface CodexLiveReading extends CodexRateReading {allowed:boolean|null;}
export const CODEX_MAX_OUTAGE_MS=8*86_400_000;
export const codexHome=(env:NodeJS.ProcessEnv=process.env)=>env.CODEX_HOME||join(homedir(),'.codex');
/** Codex CLI's home: the desktop's twin with its own ChatGPT login and quota (codex-twins.ts). */
export const codexCliHome=(env:NodeJS.ProcessEnv=process.env)=>env.OAB_CODEX_CLI_HOME||join(homedir(),'.codex-cli');
/** Codex desktop's home, also from inside a CLI twin run (whose CODEX_HOME is the CLI home). */
export const codexDesktopHome=(env:NodeJS.ProcessEnv=process.env)=>
  env.CODEX_HOME&&resolve(env.CODEX_HOME)!==resolve(codexCliHome(env))?env.CODEX_HOME:join(homedir(),'.codex');
export function codexLoginStamp(home:string):CodexLoginStamp|null{
  try{const s=statSync(join(home,'auth.json'));return {mtimeMs:Math.trunc(s.mtimeMs),size:s.size,ino:s.ino};}catch{return null;}
}
export function loginChanged(recorded:CodexLoginStamp|undefined,reportedAt:number,current:CodexLoginStamp|null):boolean{
  return !!current&&(recorded?recorded.mtimeMs!==current.mtimeMs||recorded.size!==current.size||recorded.ino!==current.ino:current.mtimeMs>reportedAt);
}
const readings=new Map<string,{checkedAt:number;reading:CodexRateReading|null}>();
const dirs=(path:string)=>{try{return readdirSync(path,{withFileTypes:true}).filter(d=>d.isDirectory()).map(d=>d.name);}catch{return [];}};
const number=(v:unknown):number|null=>typeof v==='number'&&Number.isFinite(v)?v:null;
export function latestCodexRateReading(since:number,home=codexHome()):CodexRateReading|null{
  const key=JSON.stringify([home,since]),now=Date.now(),cached=readings.get(key);
  if(cached&&now-cached.checkedAt<30_000)return cached.reading;
  const day=new Date(since-86_400_000).toISOString().slice(0,10).replaceAll('-',''),root=join(home,'sessions'),files:Array<{path:string;mtime:number}>=[];
  for(const y of dirs(root).filter(y=>/^\d{4}$/.test(y)&&y>=day.slice(0,4)))for(const m of dirs(join(root,y)).filter(m=>/^\d{2}$/.test(m)&&y+m>=day.slice(0,6)))for(const d of dirs(join(root,y,m)).filter(d=>/^\d{2}$/.test(d)&&y+m+d>=day)){
    try{for(const f of readdirSync(join(root,y,m,d),{withFileTypes:true}))if(f.isFile()&&f.name.endsWith('.jsonl')){
      const path=join(root,y,m,d,f.name),s=statSync(path);if(s.mtimeMs>since)files.push({path,mtime:s.mtimeMs});
    }}catch{/* a rollout may disappear during rotation */}
  }
  let latest:CodexRateReading|null=null;
  for(const f of files.sort((a,b)=>b.mtime-a.mtime).slice(0,12)){
    let fd:number|undefined;
    try{
      fd=openSync(f.path,'r');const size=statSync(f.path).size,start=Math.max(0,size-256*1024),buf=Buffer.alloc(size-start);
      const bytes=readSync(fd,buf,0,buf.length,start);let tail=buf.subarray(0,bytes).toString('utf8');
      if(start){const end=tail.indexOf('\n');tail=end<0?'':tail.slice(end+1);}
      for(const line of tail.split('\n').reverse()){
        if(!line.includes('"rate_limits"'))continue;
        try{
          const e=JSON.parse(line),r=e.payload?.rate_limits??e.payload?.info?.rate_limits;
          if(!r||(r.limit_id!=null&&r.limit_id!=='codex'))continue;
          const at=typeof e.timestamp==='string'?Date.parse(e.timestamp):NaN,primary=number(r.primary?.used_percent),secondary=number(r.secondary?.used_percent);
          if(!Number.isFinite(at)||at<=since||(primary===null&&secondary===null))continue;
          const reset=(v:unknown)=>{const n=number(v);return n===null?null:n*1000;};
          const reading:CodexRateReading={at,primary,secondary,primaryResetsAt:reset(r.primary?.resets_at),secondaryResetsAt:reset(r.secondary?.resets_at),reached:!!r.rate_limit_reached_type||(primary??0)>=100||(secondary??0)>=100};
          if(!latest||at>latest.at)latest=reading;break;
        }catch{/* skip incomplete or malformed lines */}
      }
    }catch{/* unreadable rollout */}finally{if(fd!==undefined)closeSync(fd);}
  }
  for(const [k,v] of readings)if(now-v.checkedAt>=30_000)readings.delete(k);
  readings.set(key,{checkedAt:now,reading:latest});return latest;
}
/** Reads Codex app-server's account/rateLimits/read result: only the 'codex' limit,
 * with no account or credit details. */
export function parseCodexRateLimits(result:unknown,at:number):CodexLiveReading|null{
  const o=result as {ordinaryUsageAllowed?:unknown;rateLimits?:any;rateLimitsByLimitId?:Record<string,any>}|null;
  const r=o?.rateLimitsByLimitId?.codex??o?.rateLimits;
  if(!r||(r.limitId!=null&&r.limitId!=='codex'))return null;
  const primary=number(r.primary?.usedPercent),secondary=number(r.secondary?.usedPercent),reset=(v:unknown)=>{const n=number(v);return n===null?null:n*1000;};
  return {at,primary,secondary,primaryResetsAt:reset(r.primary?.resetsAt),secondaryResetsAt:reset(r.secondary?.resetsAt),
    reached:!!r.rateLimitReachedType||(primary??0)>=100||(secondary??0)>=100,allowed:typeof o?.ordinaryUsageAllowed==='boolean'?o.ordinaryUsageAllowed:null};
}
/** Asks the local Codex app-server for the account's rate limits. No model turn runs,
 * so asking costs no quota; null when Codex cannot be asked. */
export async function codexLiveRateLimits(binary='codex',timeoutMs=20_000,o:CodexAppServerOptions={}):Promise<CodexLiveReading|null>{
  const s=await openCodexAppServer(binary,{...o,timeoutMs});if(!s)return null;
  try{return parseCodexRateLimits(await s.call('account/rateLimits/read',null),Date.now());}catch{return null;}finally{await s.close();}
}
export function codexReadingReset(reading:CodexRateReading|null):number|null{
  if(!reading)return null;
  const resets=[(reading.primary??0)>=100?reading.primaryResetsAt:null,(reading.secondary??0)>=100?reading.secondaryResetsAt:null].filter((v):v is number=>v!==null);
  return resets.length?Math.max(...resets):null;
}
export function codexRecovery(state:{reason:string;reportedAt:number;expiresAt:number;login?:CodexLoginStamp},home=codexHome(),now=Date.now()):{kind:'login'|'quota'|'expired';evidence:string}|null{
  if(state.reason!=='quota'&&state.reason!=='login')return null;
  const stamp=codexLoginStamp(home);
  if(stamp&&loginChanged(state.login,state.reportedAt,stamp))return {kind:'login',evidence:`Codex login changed at ${new Date(stamp.mtimeMs).toISOString()} (auth.json saved after the outage was recorded)`};
  if(state.reason==='quota'){
    const r=latestCodexRateReading(state.reportedAt,home);
    if(r&&!r.reached)return {kind:'quota',evidence:`Codex quota reading at ${new Date(r.at).toISOString()}: primary ${r.primary??'unknown'}%, secondary ${r.secondary??'unknown'}%`};
    // While Codex is held no newer reading arrives; the last reading's own reset time still says when the window reopened.
    const last=r??latestCodexRateReading(state.reportedAt-86_400_000,home),reset=codexReadingReset(last);
    if(last?.reached&&reset!==null&&reset<=now)return {kind:'quota',evidence:`Codex usage window reset at ${new Date(reset).toISOString()} (reading at ${new Date(last.at).toISOString()})`};
    if(state.expiresAt<=now)return {kind:'expired',evidence:'the recorded reset time passed'};
  }
  return null;
}
