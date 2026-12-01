import {existsSync, readFileSync, realpathSync, statSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, join, relative, resolve, sep} from 'node:path';

/** 'ultra' only when the policy file names it: never a default (user, 2026-10-19). */
export type CodexEffort='low'|'medium'|'high'|'xhigh'|'ultra';
export type CodexTaskKind='confirm'|'audit'|'default';
export interface CodexPolicy {
  allowProjects:string[]|null;
  trackerProject?:string|null;
  /** The tracker's Codex app thread: reports to trackerProject are delivered into it. */
  trackerThread?:string|null;
  effort:{confirm:CodexEffort;audit:CodexEffort;default:CodexEffort};
}
export type CodexPolicyLoader=()=>CodexPolicy;

export const DEFAULT_CODEX_POLICY_PATH=join(homedir(),'AgentBridge','runtime','codex-policy.json');
export const DEFAULT_EFFORT:CodexPolicy['effort']={confirm:'medium',audit:'high',default:'high'};
export const CODEX_PROJECT_RULE='Codex reserved for allowlisted projects by user rule (2026-10-19)';

const EFFORTS=new Set<CodexEffort>(['low','medium','high','xhigh','ultra']);
const pickEffort=(v:unknown,fallback:CodexEffort):CodexEffort=>
  typeof v==='string'&&EFFORTS.has(v as CodexEffort)?(v as CodexEffort):fallback;

export function normalizeEffort(v:unknown,fallback:CodexEffort='high'):CodexEffort{
  return pickEffort(v,fallback);
}

export function canonicalize(p:string):string{
  const target=resolve(p);
  let cur=target;
  while(!existsSync(cur)){
    const parent=dirname(cur);
    if(parent===cur)return target;
    cur=parent;
  }
  try{
    const base=realpathSync(cur);
    return cur===target?base:join(base,relative(cur,target));
  }catch{return target;}
}

export function parsePolicy(raw:unknown):CodexPolicy|null{
  if(!raw||typeof raw!=='object'||Array.isArray(raw))return null;
  const r=raw as {allowProjects?:unknown;trackerProject?:unknown;trackerThread?:unknown;effort?:Record<string,unknown>};
  if(r.trackerProject!==undefined&&r.trackerProject!==null&&(typeof r.trackerProject!=='string'||!r.trackerProject.trim()))return null;
  if(r.trackerThread!==undefined&&r.trackerThread!==null&&(typeof r.trackerThread!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(r.trackerThread)))return null;
  if(r.allowProjects!==null&&r.allowProjects!==undefined){
    if(!Array.isArray(r.allowProjects)||r.allowProjects.some(p=>typeof p!=='string'||!p.trim()))return null;
  }
  const allowProjects=Array.isArray(r.allowProjects)?r.allowProjects.map(p=>canonicalize(p)):null;
  const e=r.effort&&typeof r.effort==='object'&&!Array.isArray(r.effort)?r.effort:{};
  return {
    allowProjects,
    trackerProject:typeof r.trackerProject==='string'?canonicalize(r.trackerProject):null,
    trackerThread:typeof r.trackerThread==='string'?r.trackerThread.toLowerCase():null,
    effort:{
      confirm:pickEffort(e.confirm,DEFAULT_EFFORT.confirm),
      audit:pickEffort(e.audit,DEFAULT_EFFORT.audit),
      default:pickEffort(e.default,DEFAULT_EFFORT.default),
    },
  };
}

export function codexPolicyLoader(path=DEFAULT_CODEX_POLICY_PATH):CodexPolicyLoader{
  let cachedMtime=-1,cachedSize=-1,cachedRaw='',cached:CodexPolicy|undefined,loggedError=false;
  return ():CodexPolicy=>{
    if(!existsSync(path)){
      cachedMtime=-1;cachedSize=-1;cachedRaw='';loggedError=false;
      return (cached={allowProjects:null,effort:{...DEFAULT_EFFORT}});
    }
    try{
      const st=statSync(path);
      const recent=Math.abs(Date.now()-st.mtimeMs)<100;
      if(cached&&st.mtimeMs===cachedMtime&&st.size===cachedSize&&!recent)return cached;
      const text=readFileSync(path,'utf8');
      if(cached&&st.mtimeMs===cachedMtime&&st.size===cachedSize&&text===cachedRaw)return cached;
      const parsed=parsePolicy(JSON.parse(text));
      if(!parsed)throw Error('Invalid policy schema');
      cachedMtime=st.mtimeMs;cachedSize=st.size;cachedRaw=text;loggedError=false;
      return (cached=parsed);
    }catch{
      if(!loggedError){console.error(`[Codex policy] Unreadable or invalid policy file at ${path}; failing closed`);loggedError=true;}
      cachedMtime=-1;cachedSize=-1;cachedRaw='';
      return (cached={allowProjects:[],effort:{...DEFAULT_EFFORT}});
    }
  };
}

export function loadCodexPolicy(path=DEFAULT_CODEX_POLICY_PATH):CodexPolicy{
  return codexPolicyLoader(path)();
}

export function codexAllowed(policy:CodexPolicy,projectPath:string|undefined|null):boolean{
  if(policy.allowProjects===null)return true;
  if(!projectPath||!projectPath.trim())return false;
  const target=canonicalize(projectPath);
  return policy.allowProjects.some(allowed=>{
    const base=canonicalize(allowed);
    return target===base||target.startsWith(base===sep?sep:base+sep);
  });
}

export function codexEffort(policy:CodexPolicy,kind:CodexTaskKind='default'):CodexEffort{
  return policy.effort[kind]??DEFAULT_EFFORT[kind];
}
