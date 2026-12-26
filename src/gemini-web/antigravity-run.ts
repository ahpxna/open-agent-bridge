import {execFile, execFileSync, spawn} from 'node:child_process';
import {chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {delimiter, dirname, join, resolve} from 'node:path';
import {FEW_TESTS, NativeWorkflow} from './native-workflow.js';
import {jobsDir,startJob} from '../shared/job-log.js';
import {asker} from '../client/chats.js';
import {CODEX_MAX_OUTAGE_MS} from './codex-quota.js';
import {recordEdit} from './edit-ledger.js';
import {RegistryClient} from '../client/registry-client.js';
import type {AgentRegistration} from '../types/messages.js';

/** Antigravity (`agy`) shares quota per model group: Gemini models, and Claude + GPT-OSS models. */
export type AgyGroup='gemini'|'3p';
export const AGY_GROUP_TITLE:Record<AgyGroup,string>={gemini:'Gemini models','3p':'Claude and GPT models'};
export interface AgyBucket {window:'5h'|'weekly'; remaining:number; resetAt:number;}
export interface AgyUsage {at:number; groups:Array<{group:AgyGroup;name:string;buckets:AgyBucket[]}>;}
/** A run is not started below these shares left: a long task could stop halfway (Codex: 85% / 95% used). */
export const AGY_PREFLIGHT={fiveHour:0.15,weekly:0.05};
export const AGY_PREFLIGHT_EXIT=75;
export const AGY_DEFAULT_MODEL='gemini-4-hydrogen-high';
/** How long agy waits inside one question to Claude. */
export const AGY_ASK_WAIT_MS=600_000;
// Headless agy auto-denies terminal commands outside the read-only allow-rules in
// ~/.gemini/antigravity-cli/settings.json, and a denied one ends the turn with no answer.
export const AGY_NO_TERMINAL='This headless run allows only the read-only terminal commands ls, cat, head, wc and grep, with no pipes, redirects or chained commands. Any other command is blocked and ends your turn with no answer: never run one. Otherwise use your file, search and web tools.';
export const agyGroup=(model:string):AgyGroup=>/^gemini/i.test(model)?'gemini':'3p';
/** Short names for `agy models` (agy 1.5.5, where Hydrogen replaced Flash); anything else is passed to agy as is. */
export const AGY_MODEL_ALIASES:Record<string,string>={flash:AGY_DEFAULT_MODEL,'flash-high':AGY_DEFAULT_MODEL,'flash-medium':'gemini-4-hydrogen-medium','flash-low':'gemini-4-hydrogen-low',
  helium:'gemini-helium-high','helium-high':'gemini-helium-high','helium-medium':'gemini-helium-medium','helium-low':'gemini-helium-low',
  neon:'gemini-4-neon-high','neon-high':'gemini-4-neon-high','neon-xhigh':'gemini-4-neon-xhigh',
  sonnet:'claude-sonnet-4-6',opus:'claude-opus-4-6-thinking',gpt:'gpt-oss-120b-medium','gpt-oss':'gpt-oss-120b-medium'};
export const agyModel=(name:string)=>AGY_MODEL_ALIASES[name.trim().toLowerCase()]??name.trim();
/** Tools agy edits files with; the PreToolUse ledger hook snapshots their targets. */
export const AGY_EDIT_TOOLS='write_file|write_to_file|edit_file|replace_file_content|multi_replace_file_content|sed_file|notebook_edit|delete_file';
const EDIT_TOOL=new RegExp(`^(${AGY_EDIT_TOOLS})$`);

/** `agy` from OAB_AGY_BINARY, PATH, or the copies the Gemini and Antigravity apps ship. */
export function findAgyBinary(env:NodeJS.ProcessEnv=process.env,exists:(p:string)=>boolean=existsSync):string|null{
  if(env.OAB_AGY_BINARY)return env.OAB_AGY_BINARY;
  for(const dir of (env.PATH??'').split(delimiter).filter(Boolean))if(exists(join(dir,'agy')))return join(dir,'agy');
  return ['/Applications/Gemini.app/Contents/Helpers/agy','/Applications/Antigravity.app/Contents/Resources/app/bin/agy'].find(p=>exists(p))??null;
}
/** Parses `agy -p /usage --output-format json` (a local command: no model turn, no quota). */
export function parseAgyUsage(raw:string,at=Date.now()):AgyUsage|null{
  try{
    const groups=(JSON.parse(raw)?.command?.data?.groups??[]) as Array<{name?:string;buckets?:Array<{window?:string;remaining_fraction?:number;reset_time?:string}>}>;
    const out=groups.flatMap(g=>{
      const name=String(g.name??''),group:AgyGroup|null=/gemini/i.test(name)?'gemini':/claude|gpt/i.test(name)?'3p':null;if(!group)return [];
      const buckets=(g.buckets??[]).flatMap(b=>b.window==='5h'||b.window==='weekly'?[{window:b.window,remaining:Number(b.remaining_fraction??0),resetAt:Date.parse(b.reset_time??'')||0} as AgyBucket]:[]);
      return [{group,name,buckets}];
    });
    return out.length?{at,groups:out}:null;
  }catch{return null;}
}
export const agyUsagePath=(runtimeDir:string)=>join(runtimeDir,'antigravity-usage.json');
export function readAgyUsageCache(path:string):AgyUsage|null{try{const u=JSON.parse(readFileSync(path,'utf8')) as AgyUsage;return Array.isArray(u.groups)?u:null;}catch{return null;}}
export function writeAgyUsageCache(path:string,u:AgyUsage){
  mkdirSync(dirname(path),{recursive:true,mode:0o700});const tmp=`${path}.${process.pid}.tmp`;writeFileSync(tmp,`${JSON.stringify(u,null,2)}\n`,{mode:0o600});renameSync(tmp,path);
}
export type AgyExec=(binary:string,args:string[],cwd:string,timeoutMs:number)=>Promise<{code:number;stdout:string;stderr:string}>;
const execCapture:AgyExec=(binary,args,cwd,timeoutMs)=>new Promise(res=>{
  // agy -p also reads a piped stdin, so it must see end-of-file at once.
  execFile(binary,args,{cwd,timeout:timeoutMs,maxBuffer:4*1024*1024},(err,stdout,stderr)=>res({code:err?(typeof err.code==='number'?err.code:1):0,stdout:String(stdout),stderr:String(stderr)})).stdin?.end();
});
/** Reads the live quota and refreshes the shared cache (worker-status.json shows it). */
export async function fetchAgyUsage(binary:string,runtimeDir?:string,exec:AgyExec=execCapture,now=Date.now()):Promise<AgyUsage|null>{
  const r=await exec(binary,['-p','/usage','--output-format','json'],homedir(),30_000);
  const u=r.code===0?parseAgyUsage(r.stdout,now):null;
  if(u&&runtimeDir)try{writeAgyUsageCache(agyUsagePath(runtimeDir),u);}catch{/* the cache is a convenience */}
  return u;
}
/** Why a group's quota is too low to start a run, and when it comes back; null when it is fine. */
export function agyBlocked(u:AgyUsage,group:AgyGroup,now=Date.now()):{reason:string;until:number}|null{
  const g=u.groups.find(x=>x.group===group);if(!g)return null;
  const low=g.buckets.filter(b=>b.resetAt>now&&b.remaining<(b.window==='5h'?AGY_PREFLIGHT.fiveHour:AGY_PREFLIGHT.weekly));
  if(!low.length)return null;
  const until=Math.max(...low.map(b=>b.resetAt));
  return {reason:`${AGY_GROUP_TITLE[group]}: ${low.map(b=>`${Math.round(b.remaining*100)}% of the ${b.window==='5h'?'5-hour':'weekly'} window left`).join(', ')}`,until};
}
/** Low-quota groups for the status line, e.g. "Claude and GPT models low until 3:10 PM". */
export function agyQuotaNotes(u:AgyUsage|null,now=Date.now(),label:(at:number)=>string=at=>new Date(at).toISOString()):string[]{
  if(!u)return [];
  return (['gemini','3p'] as AgyGroup[]).flatMap(g=>{const b=agyBlocked(u,g,now);return b?[`${AGY_GROUP_TITLE[g]} low until ${label(b.until)}`]:[];});
}
// Only error-shaped lines: answers about code or APIs often mention quotas, limits and 429s.
const AGY_LIMIT=/\b(RESOURCE_EXHAUSTED|exhausted (your|the) (capacity|quota)|quota (exceeded|exhausted|reached)|exceeded (your|the) (current )?quota|hit (your|the) (usage|rate).?limit|(usage|rate).?limit (has been |was )?(reached|exceeded|hit)|too many requests)\b|^(error|fatal)\b.*\b(quota|(usage|rate).?limit|429)\b/i;
/** The last line of a failed run's output that says agy hit its quota, or null. The error comes
 * last. */
export const agyLimitLine=(log:string)=>log.split('\n').map(l=>l.trim())
  .filter(l=>AGY_LIMIT.test(l)&&!l.startsWith('[Agent Bridge]')).pop()?.slice(0,300)??null;

/** What a run did, read from its stream-json events. */
export interface AgyTrace {conversationId:string|null; status:string|null; response:string; files:string[]; commands:string[]; denied:string[]; lastText:string; totalTokens:number|null;}
export function parseAgyStream(text:string):AgyTrace{
  const t:AgyTrace={conversationId:null,status:null,response:'',files:[],commands:[],denied:[],lastText:'',totalTokens:null};
  const files=new Set<string>(),texts=new Map<number,string>();
  for(const line of text.split('\n')){
    let e:any;try{e=line.trim()?JSON.parse(line):null;}catch{continue;}if(!e)continue;
    if(e.event==='init')t.conversationId=e.conversation_id??t.conversationId;
    const s=e.step_update;
    if(s){
      t.conversationId??=s.conversation_id??null;
      const name=s.tool_name??s.tool_info?.name,p=s.tool_info?.parameters??{};
      if(s.step_type==='tool'&&s.state==='DONE'&&name){
        if(EDIT_TOOL.test(name)&&typeof p.Path==='string')files.add(p.Path);
        if(name==='run_command'&&typeof p.CommandLine==='string')t.commands.push(p.CommandLine.slice(0,200));
      }
      if(s.step_type==='agent_response'&&typeof s.text_delta==='string')texts.set(s.step_index,(texts.get(s.step_index)??'')+s.text_delta);
    }
    const r=e.event==='result'?e.result:e.status&&e.conversation_id!==undefined?e:null;
    if(r){t.conversationId=r.conversation_id||t.conversationId;t.status=r.status??null;t.response=String(r.response??'');t.totalTokens=r.usage?.total_tokens??null;
      for(const d of r.denied_actions??[])t.denied.push(String(d.display_name??d.action));}
  }
  t.files=[...files];t.commands=t.commands.slice(-15);
  t.lastText=[...texts.values()].map(x=>x.trim()).filter(Boolean).slice(-3).join(' | ').slice(-1500);
  return t;
}
/** The bridge state the outage records live next to (the relay's `--state`). */
export const agyStatePath=(env:NodeJS.ProcessEnv=process.env)=>env.OAB_GEMINI_STATE??join(homedir(),'AgentBridge/runtime/gemini-web.sqlite');
export const agyLedgerHome=(env:NodeJS.ProcessEnv=process.env)=>env.EDIT_LEDGER_HOME||join(homedir(),'AgentBridge/runtime/edit-history');
/** What agy's PreToolUse hook must print: the normal permission flow goes on (`{}` would deny the tool). */
export const AGY_HOOK_PROCEED={decision:'ask'} as const;
/** Snapshots the files an agy edit tool is about to change (agent "antigravity", session = its
 * conversation), so edit-ledger.py can list and roll back Antigravity's edits. Null for other tools. */
export function recordAgyEdit(raw:string,ledgerHome=agyLedgerHome()):string|null{
  let p:any;try{p=JSON.parse(raw);}catch{return null;}
  const name=String(p?.toolCall?.name??'');if(!EDIT_TOOL.test(name))return null;
  let args=p.toolCall.args??{};if(typeof args==='string')try{args=JSON.parse(args);}catch{args={};}
  const cwd=String(p.workspacePaths?.[0]??process.cwd());
  const paths=[...new Set(Object.entries(args as Record<string,unknown>).flatMap(([k,v])=>/^(path|targetfile|absolutepath|filepath|file)$/i.test(k)&&typeof v==='string'&&v.trim()
    ?[resolve(cwd,v.replace(/^file:\/\//,'').replace(/^~(?=\/)/,homedir()))]:[]))];
  if(!paths.length)return null;
  return recordEdit(ledgerHome,{agent:'antigravity',session:String(p.conversationId??'unknown'),cwd,tool:name,paths,...(p.modelName?{model:String(p.modelName)}:{})});
}
/** Ledger entries agy's edit hook wrote for one conversation (rollback with edit-ledger.py). */
export function ledgerIdsFor(ledgerHome:string,conversationId:string|null):string[]{
  if(!conversationId)return [];
  try{return readFileSync(join(ledgerHome,'ledger.jsonl'),'utf8').split('\n').flatMap(l=>{try{const e=JSON.parse(l);return e.agent==='antigravity'&&e.session===conversationId?[String(e.id)]:[];}catch{return [];}});}catch{return [];}
}
const clip=(s:string,n:number)=>{const x=s.replace(/\s+/g,' ').trim();return x.length>n?x.slice(0,n-1)+'…':x;};
export interface AgyHandoff {path:string; text:string;}
/** The takeover note for an Antigravity run that stopped before it finished. */
export function writeAgyHandoff(o:{reason:string;runtimeDir:string;cwd:string;model:string;prompt:string;trace:AgyTrace;progressFile:string;ledger:string[];gitStatus:string;now?:number}):AgyHandoff{
  const progress=existsSync(o.progressFile)?readFileSync(o.progressFile,'utf8').trim().slice(0,4000):'';
  const lines=[
    `CLAUDE TAKEOVER HANDOFF: Antigravity stopped (${clip(o.reason,300)})`,
    `agy conversation ${o.trace.conversationId??'unknown'} (model ${o.model}) in ${o.cwd}. Resume it with \`oab antigravity run --conversation ${o.trace.conversationId??'<id>'} -- <prompt>\` once its quota is back.`,
    `Objective (the prompt): ${clip(o.prompt,1500)}`,
    progress?`Antigravity's own progress notes (${o.progressFile}):\n${progress}`:'',
    `Files Antigravity edited (kept on disk, not reverted): ${o.trace.files.join(', ')||'none'}${o.ledger.length?`; ledger ${o.ledger.join(', ')} (python3 ~/AgentBridge/source/scripts/edit-ledger.py rollback <id>)`:''}`,
    o.trace.commands.length?`Commands it ran: ${o.trace.commands.map(c=>`\`${c}\``).join('; ')}`:'',
    o.trace.denied.length?`Denied in headless mode: ${o.trace.denied.join(', ')}`:'',
    o.trace.lastText?`Its last messages: ${JSON.stringify(o.trace.lastText)}`:'',
    o.gitStatus?`git status --short:\n${o.gitStatus}`:'',
    'How to continue without spending tokens twice: do not re-confirm the objective or re-read code it did not leave open. Read only what the remaining steps need (git diff -- <file> for a file it changed), continue from the first step not done, run the tests, and label the result "Antigravity stopped; Claude finished it".',
  ].filter(Boolean);
  const body=lines.join('\n'),dir=join(o.runtimeDir,'handoffs');mkdirSync(dir,{recursive:true,mode:0o700});
  const path=join(dir,`antigravity-${(o.trace.conversationId??'unknown').slice(0,8)}-${new Date(o.now??Date.now()).toISOString().replace(/[:.]/g,'-')}.md`);
  writeFileSync(path,body+'\n',{mode:0o600});chmodSync(path,0o600);
  return {path,text:body};
}

export interface AgyRunArgs {model:string; effort?:string; mode:'plan'|'accept-edits'; conversation?:string; skipPermissions:boolean; force:boolean; timeoutS?:number; prompt:string;}
/** `oab antigravity run [--model M] [--effort E] [--mode plan|accept-edits] [--conversation ID] [--skip-permissions] [--timeout S] [--oab-force] [--] <prompt…>` */
export function parseAgyRunArgs(argv:string[]):AgyRunArgs{
  const a:AgyRunArgs={model:AGY_DEFAULT_MODEL,mode:'plan',skipPermissions:false,force:false,prompt:''};const words:string[]=[];
  for(let i=0;i<argv.length;i++){
    const x=argv[i],v=()=>{const y=argv[++i];if(y===undefined)throw Error(`${x} needs a value`);return y;};
    if(x==='--'){words.push(...argv.slice(i+1));break;}
    else if(x==='--model'||x==='-m')a.model=agyModel(v());else if(x==='--effort')a.effort=v();else if(x==='--conversation')a.conversation=v();
    else if(x==='--mode'){const m=v();if(m!=='plan'&&m!=='accept-edits')throw Error('--mode is plan or accept-edits');a.mode=m;}
    else if(x==='--timeout')a.timeoutS=Number(v());else if(x==='--skip-permissions')a.skipPermissions=true;else if(x==='--oab-force')a.force=true;
    else if(x.startsWith('-'))throw Error(`Unknown option ${x}`);else words.push(x);
  }
  a.prompt=words.join(' ').trim();if(!a.prompt)throw Error('A prompt is required: oab antigravity run [options] -- <prompt>');
  return a;
}
export interface AntigravityRunOptions {
  binary?:string|null; cwd?:string; statePath?:string; identity?:string; now?:()=>number;
  /** Live quota (default: `agy -p /usage`, no model turn). */ usage?:()=>Promise<AgyUsage|null>;
  exec?:(binary:string,args:string[],cwd:string,env:Record<string,string>,onLine:(line:string)=>void)=>Promise<{code:number;stdout:string;stderr:string}>;
  claudeContact?:()=>Promise<string|null>;
  /** Who the contact is, as agy is told ("Your Claude partner"). */ contactLabel?:string;
  git?:(cwd:string)=>string;
  /** Live output and notes (default: stdout / stderr). */ out?:(s:string)=>void; err?:(s:string)=>void;
}
export interface AgyJobResult {code:number; trace:AgyTrace|null; ledger:string[]; refused?:string; reason?:string; handoff?:AgyHandoff;}
async function claudeFromSession():Promise<string|null>{
  const session=process.env.CLAUDE_CODE_SESSION_ID;if(!session)return null;
  try{
    const agents=await Promise.race([new RegistryClient(process.env.AGENT_BRIDGE_REGISTRY??'http://localhost:4999').listAgents(),new Promise<never>((_r,j)=>setTimeout(()=>j(Error('timeout')),2000))]);
    return agents.find(a=>a.sessionContext?.provider==='claude'&&a.sessionContext.sessionId===session)?.agentId??null;
  }catch{return null;}
}
const gitStatus=(cwd:string)=>{try{return execFileSync('git',['-C',cwd,'status','--short'],{encoding:'utf8',timeout:5000,stdio:['ignore','pipe','ignore']}).trim().slice(0,2000);}catch{return '';}};
/** Quota records are account-wide; the reporter only supplies the identity. */
export function agyReporter(cwd:string,identity:string,now:number):AgentRegistration{
  return {agentId:'oab-antigravity-run',name:'oab antigravity run',url:'',wsUrl:'',port:0,entryType:'client',identity,sessionContext:{provider:'claude',sessionId:'oab-antigravity-run'},
    projectPath:cwd,projectName:'antigravity-run',projectType:'cli',registeredAt:now,card:{name:'oab antigravity run',description:'',url:'',version:'1',protocolVersion:'0.3.0',
      capabilities:{streaming:false,pushNotifications:false,stateTransitionHistory:false},defaultInputModes:['text'],defaultOutputModes:['text'],skills:[]}};
}
/** "Resets in 102h15m20s" in agy's quota error → when the window resets. */
export function agyResetAt(text:string,now:number):number|undefined{
  const m=/resets in\s*(?:(\d+)\s*h)?\s*(?:(\d+)\s*m(?!s))?\s*(?:(\d+)\s*s)?/i.exec(text);
  return m&&(m[1]||m[2]||m[3])?now+((Number(m[1]??0)*60+Number(m[2]??0))*60+Number(m[3]??0))*1000:undefined;
}
/** Records an observed Antigravity quota stop account-wide (the relay tells every chat). A
 * weekly window can stay empty for days, so the stop lasts until its reset (at most 8 days). */
export function recordAgyOutage(statePath:string,reporter:AgentRegistration,group:AgyGroup,evidence:string,until:number,now:()=>number=Date.now){
  const n=new NativeWorkflow(statePath+'.native.sqlite',now);
  try{n.reportUnavailable(reporter,'antigravity','quota',`[${group}] ${evidence}`.slice(0,2000),Math.min(Math.max(until,now()+60_000),now()+CODEX_MAX_OUTAGE_MS-120_000));}finally{n.close();}
}
/** `oab antigravity run …`: one bounded headless Antigravity job (no app window needed). The
 * live quota of the model's group is checked first (free); agy is told how to reach its Claude
 * chat and keeps a progress file; its edits are ledgered by the plugin's PreToolUse hook. When
 * it stops early, a takeover note is printed, and a quota stop is recorded account-wide. */
export async function runAntigravity(argv:string[],o:AntigravityRunOptions={}):Promise<number>{
  let a:AgyRunArgs;try{a=parseAgyRunArgs(argv);}catch(e){(o.err??(s=>process.stderr.write(s)))(`oab antigravity run: ${e instanceof Error?e.message:String(e)}\n`);return 64;}
  return (await runAgyJob(a,o)).code;
}
/** One headless agy job (`oab antigravity run`, and each task the Antigravity worker takes). */
export async function runAgyJob(a:AgyRunArgs,o:AntigravityRunOptions={}):Promise<AgyJobResult>{
  const now=o.now??Date.now,cwd=resolve(o.cwd??process.cwd()),out=o.out??(s=>process.stdout.write(s)),err=o.err??(s=>process.stderr.write(s));
  const binary=o.binary===undefined?findAgyBinary():o.binary;
  if(!binary){const refused='agy not found (set OAB_AGY_BINARY, or install the Gemini or Antigravity app).';err(`oab antigravity run: ${refused}\n`);return {code:127,trace:null,ledger:[],refused};}
  const statePath=o.statePath??agyStatePath(),runtimeDir=dirname(statePath);
  const identity=o.identity??process.env.AGENT_BRIDGE_IDENTITY??'global',reporter=agyReporter(cwd,identity,now()),group=agyGroup(a.model);
  if(!a.force){
    const usage=await (o.usage??(()=>fetchAgyUsage(binary,runtimeDir)))().catch(()=>null);
    let why:string|null=null;
    if(usage){const b=agyBlocked(usage,group,now());if(b){
      const other=(['gemini','3p'] as AgyGroup[]).find(g=>g!==group&&!agyBlocked(usage,g,now()));
      why=`${b.reason} (refreshes ${new Date(b.until).toLocaleString()}; limits for starting: ${AGY_PREFLIGHT.fiveHour*100}% / ${AGY_PREFLIGHT.weekly*100}% left)${other?`. ${AGY_GROUP_TITLE[other]} still have quota: pick one of them with --model`:''}`;
    }}else{
      const n=new NativeWorkflow(statePath+'.native.sqlite',now);
      try{const u=n.unavailable(reporter,'antigravity');if(u?.reason==='quota'&&(u.evidence.includes(`[${group}]`)||!/\[(gemini|3p)\]/.test(u.evidence)))why=`Antigravity is out of quota until ${new Date(u.expiresAt).toLocaleString()} (${u.evidence.slice(0,200)})`;}catch{/* no record */}finally{n.close();}
    }
    if(why){const refused=`not started. ${why}, so the task could stop halfway. Do it with Claude or Gemini instead, or pass --oab-force to start anyway.`;err(`oab antigravity run: ${refused}\n`);return {code:AGY_PREFLIGHT_EXIT,trace:null,ledger:[],refused};}
  }
  const start=now(),progressFile=join(runtimeDir,'handoffs',`antigravity-progress-${new Date(start).toISOString().replace(/[:.]/g,'-')}-${process.pid}.md`);
  mkdirSync(dirname(progressFile),{recursive:true,mode:0o700});
  const contact=await (o.claudeContact??claudeFromSession)();
  const prompt=`[Agent Bridge] ${contact?`${o.contactLabel??'Your Claude partner'} can give you context or help: ask it with the open-agent-bridge tool message_client_session(clientId="${contact}", message, expectsResponse=true, timeoutMs=${AGY_ASK_WAIT_MS}) instead of guessing; its answer comes back in that tool result. `:''}${a.skipPermissions?'':`${AGY_NO_TERMINAL} `}${a.mode==='plan'?'This run is read-only: propose changes, do not edit files.':`After each finished step, overwrite ${progressFile} with short sections Objective / Done (files, test results) / Next. If you stop early, Claude continues from that file without redoing your work.`} ${FEW_TESTS}\n\n${a.prompt}`;
  // The progress file sits outside the project; --add-dir lets accept-edits write it.
  const args=['-p',prompt,'--model',a.model,'--output-format','stream-json','--mode',a.mode,...(a.mode==='accept-edits'?['--add-dir',dirname(progressFile)]:[]),
    ...(a.effort?['--effort',a.effort]:[]),...(a.conversation?['--conversation',a.conversation]:[]),...(a.skipPermissions?['--dangerously-skip-permissions']:[]),...(a.timeoutS?['--print-timeout',`${a.timeoutS}s`]:[])];
  const env:Record<string,string>={OAB_AGY_RUN:'1',OAB_AGY_PROGRESS:progressFile,...(contact?{OAB_CLAUDE_CONTACT:contact}:{})};
  const show=(line:string,also:(s:string)=>void)=>{
    const say=(s:string)=>{out(s);also(s);};
    let e:any;try{e=JSON.parse(line);}catch{return;}const s=e?.step_update;if(!s)return;
    if(s.step_type==='agent_response'&&typeof s.text_delta==='string')say(s.text_delta);
    else if(s.step_type==='tool'&&s.state==='ACTIVE'){const p=s.tool_info?.parameters??{};say(`\n· ${s.tool_name}${p.Path?` ${p.Path}`:p.CommandLine?` ${String(p.CommandLine).slice(0,120)}`:''}\n`);}
  };
  const log=startJob({id:`antigravity-${process.pid}-${start}`,who:'antigravity',prompt:a.prompt,model:a.model,...asker(cwd)},jobsDir(runtimeDir));
  let shown='';
  const {code,stdout,stderr}=await (o.exec??passThrough(err))(binary,args,cwd,env,line=>show(line,s=>log({answer:shown+=s})))
    .catch(e=>{log({state:'failed'});throw e;});
  const trace=parseAgyStream(stdout);
  log({state:code===0?'answered':'failed',answer:trace.response.trim()||shown,chat:trace.conversationId??undefined});
  const ledger=ledgerIdsFor(agyLedgerHome(),trace.conversationId);
  out(`\n[oab antigravity run] conversation ${trace.conversationId??'?'} · model ${a.model} · status ${trace.status??`exit ${code}`} · tokens ${trace.totalTokens??'?'}${trace.files.length?` · edited ${trace.files.join(', ')}`:''}${ledger.length?` · ledger ${ledger.join(', ')}`:''}${trace.denied.length?` · denied ${trace.denied.join(', ')}`:''}\n`);
  // agy reports SUCCESS even when a blocked tool ended the turn before any answer.
  const empty=code===0&&trace.status==='SUCCESS'&&!trace.response.trim();
  if(code===0&&trace.status==='SUCCESS'&&!empty)return {code:0,trace,ledger};
  // agy's own error output first; its answer text only when stderr names no limit.
  const limit=agyLimitLine(stderr)??agyLimitLine(trace.response),reason=limit??(empty?`agy ended its turn with no answer${trace.denied.length?` after a blocked tool (${trace.denied.join(', ')})`:''}`
    :trace.status&&trace.status!=='SUCCESS'?`status ${trace.status}`:`agy exited ${code}: ${clip(stderr,200)||'no output'}`);
  err(`oab antigravity run: failed: ${reason}\n`);
  let handoff:AgyHandoff|undefined;
  try{
    handoff=writeAgyHandoff({reason,runtimeDir,cwd,model:a.model,prompt:a.prompt,trace,progressFile,ledger,gitStatus:(o.git??gitStatus)(cwd),now:now()});
    out(`\n${handoff.text}\n(Saved as ${handoff.path})\n`);
    if(limit){
      const fresh=await (o.usage??(()=>fetchAgyUsage(binary,runtimeDir)))().catch(()=>null),b=fresh?agyBlocked(fresh,group,now()):null;
      recordAgyOutage(statePath,reporter,group,`Headless Antigravity run (${a.model}) stopped: ${limit}; takeover note ${handoff.path}`,b?.until??agyResetAt(limit,now())??now()+900_000,now);
    }
  }catch(e){err(`oab antigravity run: could not write the takeover note or outage: ${e instanceof Error?e.message:String(e)}\n`);}
  return {code:code||1,trace,ledger,reason,handoff};
}
const passThrough=(err:(s:string)=>void)=>(binary:string,args:string[],cwd:string,env:Record<string,string>,onLine:(line:string)=>void)=>new Promise<{code:number;stdout:string;stderr:string}>((res,rej)=>{
  let stdout='',stderr='',partial='';
  const child=spawn(binary,args,{cwd,env:{...process.env,...env},stdio:['ignore','pipe','pipe']});
  child.stdout.on('data',(c:Buffer)=>{const s=c.toString('utf8');stdout=(stdout+s).slice(-4*1024*1024);const lines=(partial+s).split('\n');partial=lines.pop()??'';lines.forEach(onLine);});
  child.stderr.on('data',(c:Buffer)=>{const s=c.toString('utf8');err(s);stderr=(stderr+s).slice(-32_768);});
  child.on('error',rej);child.on('close',code=>{if(partial)onLine(partial);res({code:code??1,stdout,stderr});});
});
