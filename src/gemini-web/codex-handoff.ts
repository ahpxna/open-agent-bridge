import {execFileSync} from 'node:child_process';
import {chmodSync, closeSync, existsSync, mkdirSync, openSync, opendirSync, lstatSync, readdirSync, readFileSync, readSync, statSync, writeFileSync} from 'node:fs';
import {join, relative} from 'node:path';
import {constants as zlib, zstdDecompressSync} from 'node:zlib';
import {codexHome} from './codex-quota.js';

/** What a Codex run did, read from its own rollout, so another worker continues it without redoing it. */
export interface CodexRunTrace {
  thread:string|null; cwd:string|null; objective:string|null;
  filesChanged:string[]; commands:Array<{command:string;exit:number|null}>;
  lastMessages:string[]; aborted:string|null;
}
const COMMANDS_MAX=15,MESSAGES_MAX=3;
const dayDirs=(root:string,days:number)=>{
  const out:string[]=[];
  for(let i=0;i<days;i++){const d=new Date(Date.now()-i*86_400_000);out.push(join(root,String(d.getFullYear()),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')));}
  return out;
};
// Codex compresses idle rollouts to rollout-….jsonl.zst.
const isRollout=(f:string)=>/^rollout-.*\.jsonl(\.zst)?$/.test(f);
const rolloutOf=(f:string,thread:string)=>f.endsWith(`-${thread}.jsonl`)||f.endsWith(`-${thread}.jsonl.zst`);
const rollouts=(home:string,days=14)=>dayDirs(join(home,'sessions'),days).flatMap(dir=>{
  try{return readdirSync(dir).filter(isRollout).map(f=>join(dir,f));}catch{return [];}
});
/** The first line of a file, reading only as far as its first newline (a rollout's session
 * record), instead of the whole rollout, which grows to tens of MB. */
export function firstLine(path:string,max=8<<20):string{
  const fd=openSync(path,'r');
  try{
    if(path.endsWith('.zst')){
      // A prefix of the compressed file holds the first line; read more only when it does not.
      for(let want=64<<10;;want*=4){
        const raw=Buffer.alloc(Math.min(want,max)),n=readSync(fd,raw,0,raw.length,0);
        const out=zstdDecompressSync(raw.subarray(0,n),{finishFlush:zlib.ZSTD_e_flush}),nl=out.indexOf(10);
        if(nl>=0||n<want||want>=max)return out.subarray(0,nl>=0?nl:out.length).toString('utf8');
      }
    }
    const chunks:Buffer[]=[];let size=0;
    for(;;){
      const buf=Buffer.allocUnsafe(64<<10),n=readSync(fd,buf,0,buf.length,size);
      if(n<=0)break;
      const nl=buf.subarray(0,n).indexOf(10);
      if(nl>=0){chunks.push(buf.subarray(0,nl));break;}
      chunks.push(buf.subarray(0,n));size+=n;
      if(size>=max)break;
    }
    return Buffer.concat(chunks).toString('utf8');
  }finally{closeSync(fd);}
}
/** The rollout file of an existing Codex chat (its file name ends with the thread id). */
export function findRollout(thread:string,home=codexHome()):string|null{
  const hits=rollouts(home).filter(f=>rolloutOf(f,thread));
  return hits.sort((a,b)=>statSync(b).mtimeMs-statSync(a).mtimeMs)[0]??null;
}
/** Provenance lookup, separate from the recent handoff fast path. Inspect only
 * the standard sessions/YYYY/MM/DD layout, never follow directory/file symlinks,
 * and fail closed on duplicate IDs, unreadable history or a bounded scan. */
export function findExactRollout(thread:string,home:string):string|null{
  const root=join(home,'sessions');
  try{
    const st=lstatSync(root);
    if(!st.isDirectory()||st.isSymbolicLink())throw Error('Invalid sessions directory');
  }catch(error){
    if((error as NodeJS.ErrnoException).code==='ENOENT')return null;
    throw error;
  }
  let remaining=100_000,hit:string|null=null;
  const walk=(dir:string,depth:number)=>{
    const entries=opendirSync(dir);
    try{
      for(let entry=entries.readSync();entry;entry=entries.readSync()){
        if(--remaining<0)throw Error('Exact rollout lookup exceeded entry budget');
        const path=join(dir,entry.name);
        if(depth<3){
          if(!(depth===0?/^\d{4}$/:/^\d{2}$/).test(entry.name))continue;
          if(!entry.isDirectory()||entry.isSymbolicLink())throw Error('Invalid rollout date directory');
          walk(path,depth+1);
        }else if(isRollout(entry.name)&&rolloutOf(entry.name,thread)){
          // The same rollout may exist plain and compressed while Codex converts it.
          const plain=(p:string)=>p.replace(/\.zst$/,'');
          if(!entry.isFile()||entry.isSymbolicLink()||(hit&&(hit===path||plain(hit)!==plain(path))))throw Error('Ambiguous exact rollout');
          hit=plain(path)===path?path:hit??path;
        }
      }
    }finally{entries.closeSync();}
  };
  walk(root,0);
  return hit;
}
/** The newest rollout written since `since` for a run in folder `cwd` (a fresh `codex exec` names no thread). */
export function findRolloutSince(cwd:string,since:number,home=codexHome()):string|null{
  for(const f of rollouts(home,2).filter(f=>{try{return statSync(f).mtimeMs>=since;}catch{return false;}}).sort((a,b)=>statSync(b).mtimeMs-statSync(a).mtimeMs)){
    try{const first=JSON.parse(firstLine(f));if(first?.payload?.cwd===cwd)return f;}catch{/* rotating or not a rollout */}
  }
  return null;
}
const text=(content:unknown):string=>Array.isArray(content)?content.map(c=>typeof c?.text==='string'?c.text:'').join(' '):typeof content==='string'?content:'';
const clip=(s:string,n:number)=>{const t=s.replace(/\s+/g,' ').trim();return t.length>n?t.slice(0,n-1)+'…':t;};
/** Reads the run that starts at `since` (default: the chat's last user turn) from a rollout. */
export function readRollout(path:string,since?:number):CodexRunTrace{
  const raw=readFileSync(path),records=(path.endsWith('.zst')?zstdDecompressSync(raw):raw).toString('utf8').split('\n').flatMap(l=>{try{return l?[JSON.parse(l)]:[];}catch{return [];}});
  const trace:CodexRunTrace={thread:null,cwd:null,objective:null,filesChanged:[],commands:[],lastMessages:[],aborted:null};
  const meta=records.find(r=>r.type==='session_meta')?.payload;
  trace.thread=typeof meta?.id==='string'?meta.id:null;trace.cwd=typeof meta?.cwd==='string'?meta.cwd:null;
  const at=(r:{timestamp?:string})=>Date.parse(r.timestamp??'');
  let start=0;
  if(since!==undefined)start=Math.max(0,records.findIndex(r=>at(r)>=since));
  else for(let i=records.length-1;i>=0;i--)if(records[i].payload?.type==='user_message'){start=i;break;}
  const files=new Set<string>();
  for(const r of records.slice(start)){
    const p=r.payload??{},item=p.type==='item_completed'?p.item??{}:{};
    if(p.type==='user_message'&&trace.objective===null&&typeof p.message==='string')trace.objective=clip(p.message,1500);
    else if(item.type==='FileChange'&&item.changes&&typeof item.changes==='object')
      for(const f of Object.keys(item.changes))files.add(trace.cwd&&f.startsWith(trace.cwd+'/')?relative(trace.cwd,f):f);
    else if(item.type==='CommandExecution'&&Array.isArray(item.command))
      trace.commands.push({command:clip(String(item.command.at(-1)??''),200),exit:typeof item.exit_code==='number'?item.exit_code:null});
    else if(item.type==='AgentMessage'){const t=text(item.content);if(t)trace.lastMessages.push(clip(t,600));}
    else if(p.type==='task_complete'&&typeof p.last_agent_message==='string'&&!trace.lastMessages.includes(clip(p.last_agent_message,600)))trace.lastMessages.push(clip(p.last_agent_message,600));
    else if(p.type==='turn_aborted')trace.aborted=String(p.reason??'aborted');
  }
  trace.filesChanged=[...files];trace.commands=trace.commands.slice(-COMMANDS_MAX);trace.lastMessages=trace.lastMessages.slice(-MESSAGES_MAX);
  return trace;
}
const git=(cwd:string,args:string[])=>{try{return execFileSync('git',['-C',cwd,...args],{encoding:'utf8',timeout:5000,stdio:['ignore','pipe','ignore']}).trim();}catch{return '';}};
export interface CodexHandoff {path:string; text:string; trace:CodexRunTrace|null;}
/** Writes the takeover note for a Codex run that stopped (usually on its usage limit) and returns it. */
export function writeCodexHandoff(o:{reason:string;runtimeDir:string;cwd?:string;thread?:string;rollout?:string|null;since?:number;progressFile?:string;now?:number;home?:string}):CodexHandoff{
  const rollout=o.rollout??(o.thread?findRollout(o.thread,o.home):o.cwd&&o.since!==undefined?findRolloutSince(o.cwd,o.since,o.home):null);
  let trace:CodexRunTrace|null=null;try{if(rollout)trace=readRollout(rollout,o.since);}catch{/* unreadable rollout: the note still names the stop */}
  const cwd=o.cwd??trace?.cwd??undefined,thread=o.thread??trace?.thread??'unknown';
  const progress=o.progressFile&&existsSync(o.progressFile)?readFileSync(o.progressFile,'utf8').trim().slice(0,4000):'';
  const status=cwd?git(cwd,['status','--short']).slice(0,2000):'',stat=cwd?git(cwd,['diff','--stat']).slice(0,2000):'';
  const lines=[
    `CLAUDE TAKEOVER HANDOFF: Codex stopped (${clip(o.reason,300)})`,
    `Codex chat ${thread}${cwd?` in ${cwd}`:''}${rollout?`; its rollout: ${rollout}`:''}.`,
    trace?.objective?`Objective (Codex's prompt): ${trace.objective}`:'',
    progress?`Codex's own progress notes (${o.progressFile}):\n${progress}`:'',
    trace?`Files Codex changed (kept on disk, not reverted): ${trace.filesChanged.join(', ')||'none'}`:'',
    trace?.commands.length?`Commands Codex ran (last ${trace.commands.length}, exit code): ${trace.commands.map(c=>`\`${c.command}\` → ${c.exit??'?'}`).join('; ')}`:'',
    trace?.lastMessages.length?`Codex's last messages: ${trace.lastMessages.map(m=>JSON.stringify(m)).join(' | ')}`:'',
    trace?.aborted?`Its last turn was aborted: ${trace.aborted}.`:'',
    status?`git status --short:\n${status}`:'',stat?`git diff --stat:\n${stat}`:'',
    'How to continue without spending tokens twice: the steps above are done. Do not re-confirm the objective, re-review finished steps or re-read code they did not leave open. Read only what the remaining steps need (git diff -- <file> for a file Codex changed), continue from the first step not done, run the tests, and label the result "Codex stopped on its usage limit; Claude finished it".',
  ].filter(Boolean);
  const body=lines.join('\n'),dir=join(o.runtimeDir,'handoffs');mkdirSync(dir,{recursive:true,mode:0o700});
  const path=join(dir,`codex-${thread.slice(0,8)}-${new Date(o.now??Date.now()).toISOString().replace(/[:.]/g,'-')}.md`);
  writeFileSync(path,body+'\n',{mode:0o600});chmodSync(path,0o600);
  return {path,text:body,trace};
}
