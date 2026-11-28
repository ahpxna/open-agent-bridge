import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {z} from 'zod';
import {spawn} from 'node:child_process';
import {readdirSync, statSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {NativeWorkflow, type Change, type Plan} from '../gemini-web/native-workflow.js';
import {SessionRouter, localThreads, readImports, pairedClaude, sourcePath} from '../gemini-web/session-router.js';
import {ArgonJobs} from '../gemini-web/jobs.js';
import {GeminiWebStore, reviseText} from '../gemini-web/store.js';
import {resolveId, jobVisible} from '../gemini-web/short-ids.js';
import {takeOver, giveBack, listHolds} from '../gemini-web/takeover.js';
import {findWorkspaceChanges} from '../gemini-web/task-workspace.js';
import {ChannelTransport} from '../client/channel-transport.js';
import {RegistryClient} from '../client/registry-client.js';
import type {AgentRegistration} from '../types/messages.js';

const distRoot=join(dirname(fileURLToPath(import.meta.url)),'..');
/** Newest build time of the workflow code. A chat's bridge process lives as long as the chat. */
export function buildStamp(root=distRoot):number{
  let max=0;
  for(const dir of ['gemini-web','mcp'])try{for(const f of readdirSync(join(root,dir)))if(f.endsWith('.js'))max=Math.max(max,statSync(join(root,dir,f)).mtimeMs);}catch{/* not built */}
  return max;
}
const LOADED_STAMP=buildStamp();
const RESULT_MARK='OAB-ARGON-RESULT ';
/** What a change mutation (stage, audit, approve, apply) returns: the receipt, without the result
 * text and file contents the caller already has; argon_change get returns the whole candidate. */
const changeReceipt=(v:unknown)=>{
  if(!v||typeof v!=='object'||!Array.isArray((v as Change).files))return v;
  const {result,files,...c}=v as Change;return {...c,paths:files.map(f=>f.path),resultChars:result?.length??0,full:'argon_change get'};
};
/** What create, confirm and list return. The whole plan (objective, criteria and every project
 * rule file, ~25k characters) stays in the chat's context once returned; argon_plan get has it. */
const planBrief=(p:Plan)=>({id:p.id,hash:p.hash,confirmed:p.confirmed,jobId:p.jobId??null,route:p.route.title,writingChats:p.writingChats,
  objective:p.objective.length>200?p.objective.slice(0,200)+'…':p.objective,paths:p.paths.length,rules:(p.rules??[]).map(r=>r.source),
  ...(p.revisionOf?{revisionOf:p.revisionOf}:{}),...(p.codexFallback?{codexFallback:p.codexFallback.slice(0,200)}:{}),
  full:'argon_plan get'});
type ToolResult={isError?:boolean;content:Array<{type:'text';text:string}>};
/** Runs one argon call in a fresh process on the current build, so a rebuild reaches chats that
 * opened earlier (they would otherwise keep serving the rules they started with). */
function callFresh(name:string,input:unknown,agent:AgentRegistration,registryUrl:string):Promise<ToolResult>{
  return new Promise(resolve=>{
    const child=spawn(process.execPath,[join(distRoot,'cli','index.js'),'mcp','argon-call'],{env:{...process.env,OAB_ARGON_CHILD:'1'},stdio:['pipe','pipe','pipe']});
    let out='',err='';child.stdout.on('data',c=>{out+=c;});child.stderr.on('data',c=>{err=(err+c).slice(-4000);});
    const timer=setTimeout(()=>child.kill(),120_000);
    const fail=(why:string)=>resolve({isError:true,content:[{type:'text',text:`Bridge tool ${name} could not run on the updated build (${why}): ${err.trim().slice(-1500)}`}]});
    child.on('error',e=>{clearTimeout(timer);fail(String(e));});
    child.on('close',code=>{clearTimeout(timer);const at=out.lastIndexOf(RESULT_MARK);
      if(at<0)return fail(`exit ${code}`);try{resolve(JSON.parse(out.slice(at+RESULT_MARK.length)));}catch{fail('unreadable result');}});
    child.stdin.end(JSON.stringify({name,input,agent,registryUrl}));
  });
}
/** `mcp argon-call`: the child side of callFresh. It checks the arguments against the current build's schema. */
export async function runArgonCall(raw:string):Promise<string>{
  const {name,input,agent,registryUrl}=JSON.parse(raw) as {name:string;input:unknown;agent:AgentRegistration;registryUrl:string};
  const handlers=new Map<string,{shape:z.ZodRawShape;cb:(input:unknown,extra:{_meta?:Record<string,unknown>})=>Promise<ToolResult>}>();
  registerArgonTools({registerTool:(n:string,config:{inputSchema?:z.ZodRawShape|z.AnyZodObject},cb:(input:unknown,extra:{_meta?:Record<string,unknown>})=>Promise<ToolResult>)=>{
    const s=config.inputSchema??{};handlers.set(n,{shape:s instanceof z.ZodObject?s.shape:s,cb});}} as unknown as McpServer,async()=>agent,registryUrl);
  const tool=handlers.get(name),parsed=tool&&z.object(tool.shape).safeParse(input??{});
  const result:ToolResult=!tool?{isError:true,content:[{type:'text',text:`Unknown argon tool ${name} in the current build`}]}
    :!parsed!.success?{isError:true,content:[{type:'text',text:`Input validation error: Invalid arguments for tool ${name}: ${parsed!.error.issues.map(i=>`${i.path.join('.')||'input'}: ${i.message}`).join('; ')}`}]}
    :await tool.cb(parsed!.data,{});
  return RESULT_MARK+JSON.stringify(result);
}
/** A chat's long-lived bridge process lists its tools with the schema it started with, but once a newer
 * build exists it leaves argument checks to that build (runArgonCall), so new actions and fields pass. */
export function lenientInput(shape:z.ZodRawShape,stale:()=>boolean){
  const schema=z.object(shape),strict=schema.safeParseAsync.bind(schema);
  return Object.assign(schema,{safeParseAsync:async(data:unknown)=>stale()?{success:true as const,data}:strict(data)});
}

export function registerArgonTools(server:McpServer,owner:(meta:Record<string,unknown>|undefined)=>Promise<AgentRegistration>,registryUrl:string){
  const transport=new ChannelTransport({registryUrl});
  // After a rebuild, every call runs on the new code (see callFresh); the child never delegates again.
  const child=process.env.OAB_ARGON_CHILD==='1',stale=()=>buildStamp()>LOADED_STAMP;
  const reg=((name:string,config:{inputSchema?:z.ZodRawShape},cb:(input:unknown,extra:{_meta?:Record<string,unknown>})=>Promise<ToolResult>)=>
    (server.registerTool as (n:string,c:unknown,h:(input:unknown,extra:{_meta?:Record<string,unknown>})=>Promise<ToolResult>)=>unknown)(name,
      child||!config.inputSchema?config:{...config,inputSchema:lenientInput(config.inputSchema,stale)},async(input,extra)=>{
      if(child||!stale())return cb(input,extra);
      let agent:AgentRegistration;try{agent=await owner(extra._meta);}catch(error){return {isError:true,content:[{type:'text',text:String(error)}]};}
      return callFresh(name,input,agent,registryUrl);
    })) as McpServer['registerTool'];
  async function run(meta:Record<string,unknown>|undefined,fn:(jobs:ArgonJobs,native:NativeWorkflow,agent:AgentRegistration,store:GeminiWebStore)=>unknown|Promise<unknown>){
    let store:GeminiWebStore|undefined;let native:NativeWorkflow|undefined;
    try{
      const agent=await owner(meta);
      store=new GeminiWebStore(process.env.OAB_GEMINI_STATE??join(homedir(),'AgentBridge/runtime/gemini-web.sqlite'));
      native=new NativeWorkflow((process.env.OAB_GEMINI_STATE??join(homedir(),'AgentBridge/runtime/gemini-web.sqlite'))+'.native.sqlite');
      const value=await fn(new ArgonJobs(store,agent,m=>transport.postChannelMessage(m),native),native,agent,store);
      return {content:[{type:'text' as const,text:JSON.stringify(value)}]};
    }catch(error){return {isError:true,content:[{type:'text' as const,text:String(error)}]};}
    finally{native?.close();store?.close();}
  }
  reg('argon_submit',{
    description:'Delegate a substantial bounded analysis/draft to Argon High without repeating that work locally. Automatic use is user-authorized via argon-team workflow. Use only task content authorized for Gemini; the user authorizes relevant task-scoped code context, but exclude secrets and unrelated private data. Stable taskKey makes retries idempotent within THIS exact chat. Native Task is primary when enabled: requires a confirmed planId owned by Claude. Returns queued, not completed. Use the existing native chat via approved Computer Use after claiming. Explicit legacyWeb keeps the old path available.',
    inputSchema:{planId:z.string().optional().describe('Confirmed native objective plan ID; required when native Task is primary'),legacyWeb:z.boolean().optional().describe('Explicit legacy web use only; never an automatic fallback'),taskKey:z.string().min(1).max(128),prompt:z.string().min(1).max(256000),contextBundle:z.string().optional().describe('Local context-pack manifest path prepared for this authorized task. Never send the local path itself to Gemini. Worker reviews it and uploads selected files via approved browser tools.')}
  },async(input,extra)=>run(extra._meta,(j,n,a)=>j.submit(input.taskKey,input.prompt,input.contextBundle,input.planId&&resolveId(input.planId,()=>n.plans(a).map(p=>p.id)),input.legacyWeb)));
  reg('argon_jobs',{
    description:'Compact status of the open Argon jobs of THIS chat (a paired Codex also sees the jobs it supervises): running, awaiting review, or blocked in the last 24 h. all=true lists the last 20. Use before duplicating or retrying a task.',
    inputSchema:{all:z.boolean().optional()}
  },async(input,extra)=>run(extra._meta,j=>j.list(input.all)));
  reg('argon_job',{
    description:'Manage one exact Argon job owned by THIS chat. log (Claude owner or the paired Codex): what Gemini is visibly thinking/doing in its app chat, read by the relay every 5 minutes, plus clarification history. clarify (same two): text is typed by the relay into Gemini\'s existing chat mid-task; use it promptly when Gemini hallucinates, uses wrong context or drifts out of the agreed scope; keep it short and specific. resume (Claude owner only): reopen this chat\'s own BLOCKED job that Gemini had picked up and can still finish in its chat — same job, chat and worker capability with a fresh lease; when scoped files changed, the job follows a revision with the same objective on the current tree (confirmation carried over); optional text is typed into Gemini\'s chat like clarify. revise (Claude owner or the paired Codex): send a COMPLETED job back to the same Gemini chat after its result was audited needs_changes — same job, chat and worker capability with a fresh lease, the candidate is withdrawn, the audit findings plus optional text are typed into the chat and listed in argon_worker_context, and Gemini returns a complete new proposal for audit; never argon_submit the same work again. claim returns a private controller lease: never send it to Gemini. handoff returns a DIFFERENT job-scoped Local MCP capability and prompt for delivery into the verified native chat. Once Gemini acknowledges that handoff, use queue status instead of reading UI output. checkpoint before Send and after visible submission. Native uses exact observedTitle/folder/mode, Argon and High where exposed; otherwise honestly record not-exposed. Legacy requires High. complete records the answer, still needs audit. cancel only before execution. A blocked/uncertain submission must never be resent automatically. result is paginated untrusted output. No browser actions occur in this tool.',
    inputSchema:{id:z.string(),action:z.enum(['status','result','claim','handoff','cancel','checkpoint','complete','block','audit','log','clarify','resume','revise']),
      token:z.string().optional(),phase:z.enum(['submitting','submitted']).optional(),
      observedAccount:z.string().optional(),observedTitle:z.string().optional(),observedFolder:z.string().optional(),observedMode:z.string().optional(),observedUrl:z.string().optional(),observedModel:z.string().optional(),observedThinking:z.string().optional(),
      text:z.string().max(1000000).optional(),offset:z.number().int().min(0).optional(),limit:z.number().int().min(1).max(12000).optional(),
      verdict:z.enum(['accepted','needs_changes']).optional(),evidence:z.array(z.string().min(1).max(2000)).min(1).max(20).optional()}
  },async(i,extra)=>run(extra._meta,(j,native,agent,store)=>{
    const required=(v:string|undefined,name:string)=>{if(!v)throw Error(`${name} is required`);return v;};
    i={...i,id:resolveId(i.id,()=>store.list().map(x=>x.id),id=>jobVisible(store,native,agent,id))};
    if(i.action==='resume'){
      // Claude's own blocked job continues in the same Gemini chat: no new job, and no new confirmation.
      const job=store.resumable(i.id),planId=job.message.meta?.nativePlanId;
      if(typeof planId!=='string')throw Error('Native job not found');
      const rev=native.resumeRevision(planId,agent,job.message.messageId);
      const message=rev.id===planId?job.message:{...job.message,meta:{...job.message.meta,nativePlanId:rev.id}};
      return {...store.resumeBlocked(i.id,message,'Claude',i.text),planId:rev.id,...(rev.id===planId?{}:{revisionOf:planId,
        note:"Scoped files changed since the plan, so the job now follows a revision with the same objective on the current tree; Claude's confirmation carries over."})};
    }
    if(i.action==='revise'){
      // An audited result that needs changes goes back to the Gemini chat that wrote it: same job, no new submit.
      const job=store.revisable(i.id),planId=job.message.meta?.nativePlanId;
      if(typeof planId!=='string')throw Error('Native job not found');
      const note=i.text?.trim()||undefined;if(note&&note.length>2000)throw Error('text must be at most 2000 characters');
      const {plan:rev,change,findings}=native.reviseJob(planId,agent,job.message.messageId);
      const who=agent.sessionContext?.provider==='codex'?'Codex':'Claude',round=Number(job.message.meta?.reviseRound??0)+1;
      const revision={round,changeId:change.id,auditBy:change.auditBy??'audit',findings,...(note?{note}:{})};
      const message={...job.message,meta:{...job.message.meta,nativePlanId:rev.id,reviseRound:round,revision}};
      const r=store.reviseCompleted(i.id,message,who,reviseText(i.id,revision));
      try{native.notify(message,[who==='Codex'?'claude':'codex'],'revise:'+i.id+':'+round,
        `Agent Bridge: ${who} sent job ${i.id} back to its Gemini chat for revision (round ${round}, candidate ${change.id.slice(0,15)} withdrawn). Informational, no reply needed.`);}catch{/* the peer notice is best-effort */}
      return {...r,planId:rev.id,round,withdrawnChange:change.id,...(rev.id===planId?{}:{revisionOf:planId,
        note:"Scoped files changed since the plan, so the job now follows a revision with the same objective on the current tree; confirmations carry over."})};
    }
    if(i.action==='log'||i.action==='clarify'){
      // Oversight is open to the job's Claude owner and its exact paired Codex only.
      const job=store.get(i.id),planId=job?.message.meta?.nativePlanId;
      if(!job||!planId)throw Error('Native job not found');
      native.plan(String(planId),agent);
      if(i.action==='log')return store.oversight(i.id);
      const who=agent.sessionContext?.provider==='codex'?'Codex':'Claude',text=required(i.text,'text');
      const r=store.addClarification(i.id,who,text);
      // Once recorded, the text will be typed: never fail now, or a retry would send it twice.
      try{native.notify(job.message,[who==='Codex'?'claude':'codex'],'clarify:'+r.id,
        `Agent Bridge: ${who} sent Gemini a clarification for job ${i.id}; the relay types it into Gemini's chat. Text: ${text}. Informational, no reply needed.`);}catch{/* the peer notice is best-effort */}
      return {...r,note:'The relay types this into the exact Gemini chat within seconds; argon_job log shows whether it was sent.'};
    }
    switch(i.action){
      case 'status':return j.status(i.id);
      case 'result':return j.result(i.id,i.offset,i.limit);
      case 'claim':return j.claim(i.id);
      case 'handoff':j.status(i.id);return store.workerGrant(i.id,required(i.token,'token'));
      case 'cancel':return j.cancel(i.id);
      case 'checkpoint':if(!i.phase)throw Error('phase is required');if(i.observedTitle){j.status(i.id);store.checkpointNative(i.id,required(i.token,'token'),i.phase,i.observedTitle,required(i.observedFolder,'observedFolder'),required(i.observedMode,'observedMode'),required(i.observedModel,'observedModel'),required(i.observedThinking,'observedThinking'),required(i.observedAccount,'observedAccount'));return j.status(i.id);}return j.checkpoint(i.id,required(i.token,'token'),i.phase,required(i.observedUrl,'observedUrl'),required(i.observedModel,'observedModel'),required(i.observedThinking,'observedThinking'));
      case 'complete':return j.complete(i.id,required(i.token,'token'),required(i.text,'text'));
      case 'block':return j.block(i.id,required(i.token,'token'),required(i.text,'text'));
      case 'audit':if(!i.verdict||!i.evidence)throw Error('verdict and concrete evidence are required');return j.audit(i.id,i.verdict,i.evidence);
    }
  }));
  reg('argon_availability',{
    description:'Record actual Gemini/Codex/Claude/Antigravity quota or tool failure once, with evidence and a bounded cooldown. A quota report or clear is announced to every live Claude chat and the tracker, and the live status line every prompt shows. A known quota outage skips repeat calls. Gemini outage authorizes local Claude work; Codex outage authorizes explicitly labelled Claude self-review; Antigravity outage sends its work to Gemini or Claude (`oab antigravity run` records its own). codex is Codex desktop\'s account, codex-cli its twin with its own login and quota (`oab codex run` uses it and records its own). Never invent an outage or claim independent audit. Clear only after observed recovery. No provider is called here.',
    inputSchema:{action:z.enum(['status','report','clear']),provider:z.enum(['gemini','codex','codex-cli','claude','antigravity']),reason:z.enum(['quota','tools','login','permission']).optional(),
      evidence:z.string().min(1).max(2000).optional(),expiresAt:z.number().int().optional()}
  },async(i,extra)=>run(extra._meta,(_j,n,a)=>{
    if(i.action==='report'){if(!i.reason||!i.evidence)throw Error('Actual reason and evidence required');return n.reportUnavailable(a,i.provider,i.reason,i.evidence,i.expiresAt);}
    if(i.action==='clear'){if(!i.evidence)throw Error('Observed recovery evidence required');n.clearUnavailable(a,i.provider,i.evidence);return {provider:i.provider,unavailable:null,recoveryEvidence:i.evidence};}
    return {provider:i.provider,unavailable:n.unavailable(a,i.provider)};
  }));
  reg('argon_hold',{
    description:'User takeover of the pipeline. Use when the USER asks to take control back, pause the bridge, or talk to Codex/Gemini themselves ("giữ quyền", "dừng pipeline", "để t nói với codex"). hold: the bridge stops sending to this project\'s Codex and Gemini chats (scope "project" = this repository and all its worktrees, or "all"), interrupts running headless Codex runs there (partial turn saved) and queues work until release or expiry (default 120 min). release: hand control back; queued and interrupted work resumes. status: list holds. Never hold on your own initiative.',
    inputSchema:{action:z.enum(['hold','release','status']),scope:z.enum(['project','all']).optional(),minutes:z.number().int().min(1).max(1440).optional()}
  },async(i,extra)=>run(extra._meta,async(_j,_n,a)=>{
    const state=process.env.OAB_GEMINI_STATE??join(homedir(),'AgentBridge/runtime/gemini-web.sqlite');
    const path=i.scope==='all'?'all' as const:a.projectPath;
    if(i.action==='status')return listHolds(state);
    if(i.action==='release')return giveBack(state,path);
    return takeOver(state,path,i.minutes??120,`${a.sessionContext?.provider??'agent'} chat ${a.sessionContext?.sessionId?.slice(0,8)??a.agentId} (for the user)`);
  }));
  reg('argon_project',{
    description:'Inspect THIS project native Task binding and this exact chat’s imported Claude counterpart. Folder groups do not replace session identity. Never select a chat by recency or approximate title.',inputSchema:{}
  },async(_,extra)=>run(extra._meta,(_j,n,a,store)=>({primary:n.enabled()?'native':'legacy-web',project:a.projectPath,writingChats:store.writingChats(a.projectPath),
    nativeDelivery:store.nativeDriverActive()
      ?{by:'relay',note:'The bridge relay types native jobs into the exact Gemini app chat itself (Accessibility helper). This chat needs no Computer Use: argon_plan → argon_submit, then follow argon_jobs. Do not claim native jobs.'}
      :{by:'controller',note:'No relay native driver is running; a controller with an approved native Computer Use tool must claim and deliver.'},
    ...(()=>{try{const {route,source}=n.resolve(a.projectPath);return {route,worktree:source??null,routeError:null};}catch(e){return {route:null,worktree:null,routeError:String((e as Error).message)};}})(),
    availability:{codex:n.unavailable(a,'codex'),gemini:(()=>{try{n.route(a.projectPath);return n.unavailable(a,'gemini');}catch{return null;}})()},
    importedClaudeSources:a.sessionContext?.provider==='codex'?readImports().filter(r=>r.imported_thread_id===a.sessionContext!.sessionId).map(r=>({sourcePath:r.source_path,title:r.title})):[],
    codexPartner:(()=>{
      if(a.sessionContext?.provider!=='claude')return null;
      const path=sourcePath(a.sessionContext,a.projectPath),matches=readImports().filter(r=>r.source_path===path);
      const threads=[...new Set(matches.map(r=>r.imported_thread_id))];
      return threads.length===1?{threadId:threads[0],sourcePath:path}:null;
    })(),
    ...(()=>{const all=n.plans(a),open=all.filter(p=>!p.jobId||['queued','leased','submitting','submitted'].includes(store.get(p.jobId)?.state??'')).slice(-8);
      return {plans:open.map(p=>({id:p.id,hash:p.hash,confirmed:p.confirmed,jobId:p.jobId})),
        ...(all.length>open.length?{otherPlans:`${all.length-open.length} finished or older plans not listed (argon_plan list)`}:{})};})()})));
  reg('argon_plan',{
    description:'Claude creates the objective contract and confirms its hash itself before submitting to its existing Gemini Task context; Codex does not confirm plans. Where Codex is used, the paired Codex receives the plan with the job, supervises Gemini (argon_job clarify), then audits for Claude. Reuse chat history; read only changed/relevant source.',
    inputSchema:{action:z.enum(['create','get','list','confirm']),id:z.string().optional(),hash:z.string().optional(),taskKey:z.string().optional(),
      objective:z.string().max(50000).optional(),acceptance:z.array(z.string().min(1).max(4000)).min(1).max(40).optional(),
      constraints:z.array(z.string().max(4000)).max(40).optional(),paths:z.array(z.string().min(1)).min(1).max(200).optional(),
      priority:z.enum(['low','normal','high']).optional().describe('While a provider is out of quota, queued jobs run high > normal > low (default normal)'),
      full:z.boolean().optional().describe('get: include the project rule files\' text')}
  },async(i,extra)=>run(extra._meta,async(_j,n,a)=>{
    if(i.action==='list')return n.plans(a).slice(-20).map(planBrief);
    if(i.id)i={...i,id:resolveId(i.id,()=>n.plans(a).map(p=>p.id))};
    if(i.action==='get'){if(!i.id)throw Error('id required');const p=n.plan(i.id,a);
      // Rule files are the chats' own CLAUDE.md/AGENTS.md and memories: listed by hash unless full is asked.
      return i.full?p:{...p,rules:(p.rules??[]).map(({content,...r})=>({...r,chars:content.length})),rulesContent:'argon_plan get full=true'};}
    if(i.action==='confirm'){if(!i.id||!i.hash)throw Error('id/hash required');return planBrief(n.confirm(i.id,a,i.hash));}
    if(!i.taskKey||!i.objective||!i.acceptance||!i.paths)throw Error('taskKey, objective, acceptance and paths required');
    n.route(a.projectPath);
    if(a.sessionContext?.provider==='codex'){
      const u=n.unavailable(a,'claude');if(u?.reason!=='quota')throw Error('Claude owns dispatch unless an observed Claude quota outage is active');
      const agents=await new RegistryClient(registryUrl).listAgents();
      return planBrief(n.createFallback(a,pairedClaude(a,agents),i.taskKey,{objective:i.objective,acceptance:i.acceptance,constraints:i.constraints??[],paths:i.paths,priority:i.priority}));
    }
    if(a.sessionContext?.provider!=='claude')throw Error('Exact Claude or paired Codex session required');
    const router=new SessionRouter((process.env.OAB_GEMINI_STATE??join(homedir(),'AgentBridge/runtime/gemini-web.sqlite'))+'.routes.sqlite',localThreads(process.env.OAB_CODEX_BINARY??'codex'));
    try {const partner=await router.route(a,'native-objective-'+a.sessionContext.sessionId);
      return planBrief(n.create(a,partner,i.taskKey,{objective:i.objective,acceptance:i.acceptance,constraints:i.constraints??[],paths:i.paths,priority:i.priority}));
    }finally{router.close();}
  }));
  reg('argon_change',{
    description:'Durable Gemini proposal queue. The exact paired Codex audits against the objective and source/tests; a recorded Codex outage allows labelled Claude self-review. While Codex is out of quota in a Codex-allowed project, the independent Claude reviewer in the relay (when enabled) may audit a pending candidate first: auditBy claude-reviewer, never a Codex audit, and Claude still approves. Gemini outage allows stage_local with origin=claude-fallback. stage_workspace (planId): when Gemini finished its edits but did not submit them (for example its output limit), queue the changed scope files from its Task working copy (~/.gemini/tasks/c_<id>/workspace) as an untrusted Gemini proposal; review the diff as usual. Claude separately approves, then applies the immutable candidate. Changed source/result invalidates permission. Events notify both existing chats. This does not intercept direct edits made outside the bridge.',
    inputSchema:{action:z.enum(['list','get','stage','stage_local','stage_workspace','audit','approve','apply']),id:z.string().optional(),hash:z.string().optional(),planId:z.string().optional(),
      text:z.string().max(1000000).optional(),files:z.array(z.object({path:z.string(),content:z.string().max(2000000)})).max(200).optional(),
      verdict:z.enum(['accepted','needs_changes']).optional(),evidence:z.array(z.string().min(1).max(4000)).min(1).max(20).optional()}
  },async(i,extra)=>run(extra._meta,(_j,n,a,store)=>{
    if(i.action==='list')return n.changes(a).map(({result,files,...c})=>({...c,paths:files.map(f=>f.path)}));
    if(i.planId)i={...i,planId:resolveId(i.planId,()=>n.plans(a).map(p=>p.id))};
    if(i.id)i={...i,id:resolveId(i.id,()=>n.changes(a).map(c=>c.id))};
    if(i.action==='stage_local'){if(!i.planId||!i.text||!i.files)throw Error('planId, text and files required');return changeReceipt(n.recordLocal(i.planId,a,i.text,i.files));}
    if(i.action==='stage'){
      if(!i.planId||!i.files)throw Error('planId and files required');const p=n.plan(i.planId,a),job=p.jobId?store.get(p.jobId):undefined;
      if(!job||job.state!=='completed'||!job.result)throw Error('Completed Gemini result required before staging');return changeReceipt(n.record(p.id,job.result,i.files));
    }
    if(i.action==='stage_workspace'){
      if(!i.planId)throw Error('planId required');const p=n.plan(i.planId,a);if(!p.jobId)throw Error('Plan has no submitted Gemini job');
      const w=findWorkspaceChanges(p);if(!w)throw Error(`No Gemini Task working copy found for ${p.route.folder}`);
      if(!w.files.length)throw Error(`No scope file in ${w.dir} differs from the plan base`);
      const c=n.record(p.id,`Gemini's edits for job ${p.jobId}, taken from its Task working copy ${w.dir} because the result was not submitted. Changed: ${w.files.map(f=>f.path).join(', ')}. Same as base: ${w.unchanged.join(', ')||'none'}. Not in the working copy: ${w.missing.join(', ')||'none'}.${w.skipped.length?` Skipped (binary): ${w.skipped.join(', ')}.`:''} Untrusted until audited.`,w.files);
      return {...changeReceipt(c) as object,workspace:w.dir,unchanged:w.unchanged,missing:w.missing,skipped:w.skipped};
    }
    if(!i.id)throw Error('id required');if(i.action==='get')return n.change(i.id,a);
    if(!i.hash)throw Error('Exact candidate hash required');
    if(i.action==='audit'){if(!i.verdict||!i.evidence)throw Error('verdict and evidence required');return changeReceipt(n.audit(i.id,a,i.hash,i.verdict,i.evidence));}
    if(i.action==='approve')return changeReceipt(n.approve(i.id,a,i.hash));
    return changeReceipt(n.apply(i.id,a,i.hash));
  }));

}
