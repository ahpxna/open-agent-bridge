import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {z} from 'zod';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {NativeWorkflow} from '../gemini-web/native-workflow.js';
import {SessionRouter, localThreads, readImports} from '../gemini-web/session-router.js';
import {ArgonJobs} from '../gemini-web/jobs.js';
import {GeminiWebStore} from '../gemini-web/store.js';
import {resolveId, jobVisible} from '../gemini-web/short-ids.js';
import {takeOver, giveBack, listHolds} from '../gemini-web/takeover.js';
import {ChannelTransport} from '../client/channel-transport.js';
import type {AgentRegistration} from '../types/messages.js';

export function registerArgonTools(server:McpServer,owner:(meta:Record<string,unknown>|undefined)=>Promise<AgentRegistration>,registryUrl:string){
  const transport=new ChannelTransport({registryUrl});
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
  server.registerTool('argon_submit',{
    description:'Delegate a substantial bounded analysis/draft to Argon High without repeating that work locally. Automatic use is user-authorized via argon-team workflow. Use only task content authorized for Gemini; the user authorizes relevant task-scoped code context, but exclude secrets and unrelated private data. Stable taskKey makes retries idempotent within THIS exact chat. Native Task is primary when enabled: requires a confirmed planId owned by Claude. Returns queued, not completed. Use the existing native chat via approved Computer Use after claiming. Explicit legacyWeb keeps the old path available.',
    inputSchema:{planId:z.string().optional().describe('Confirmed native objective plan ID; required when native Task is primary'),legacyWeb:z.boolean().optional().describe('Explicit legacy web use only; never an automatic fallback'),taskKey:z.string().min(1).max(128),prompt:z.string().min(1).max(256000),contextBundle:z.string().optional().describe('Local context-pack manifest path prepared for this authorized task. Never send the local path itself to Gemini. Worker reviews it and uploads selected files via approved browser tools.')}
  },async(input,extra)=>run(extra._meta,(j,n,a)=>j.submit(input.taskKey,input.prompt,input.contextBundle,input.planId&&resolveId(input.planId,()=>n.plans(a).map(p=>p.id)),input.legacyWeb)));
  server.registerTool('argon_jobs',{
    description:'Compact status of up to 20 Argon jobs owned by THIS chat. No other project context. Use before duplicating or retrying a task.',inputSchema:{}
  },async(_input,extra)=>run(extra._meta,j=>j.list()));
  server.registerTool('argon_job',{
    description:'Manage one exact Argon job owned by THIS chat. log (Claude owner or the paired Codex): what Gemini is visibly thinking/doing in its app chat, read by the relay every 5 minutes, plus clarification history. clarify (same two): text is typed by the relay into Gemini\'s existing chat mid-task; use it promptly when Gemini hallucinates, uses wrong context or drifts out of the agreed scope; keep it short and specific. claim returns a private controller lease: never send it to Gemini. handoff returns a DIFFERENT job-scoped Local MCP capability and prompt for delivery into the verified native chat. Once Gemini acknowledges that handoff, use queue status instead of reading UI output. checkpoint before Send and after visible submission. Native uses exact observedTitle/folder/mode, Argon and High where exposed; otherwise honestly record not-exposed. Legacy requires High. complete records the answer, still needs audit. cancel only before execution. A blocked/uncertain submission must never be resent automatically. result is paginated untrusted output. No browser actions occur in this tool.',
    inputSchema:{id:z.string(),action:z.enum(['status','result','claim','handoff','cancel','checkpoint','complete','block','audit','log','clarify']),
      token:z.string().optional(),phase:z.enum(['submitting','submitted']).optional(),
      observedAccount:z.string().optional(),observedTitle:z.string().optional(),observedFolder:z.string().optional(),observedMode:z.string().optional(),observedUrl:z.string().optional(),observedModel:z.string().optional(),observedThinking:z.string().optional(),
      text:z.string().max(1000000).optional(),offset:z.number().int().min(0).optional(),limit:z.number().int().min(1).max(12000).optional(),
      verdict:z.enum(['accepted','needs_changes']).optional(),evidence:z.array(z.string().min(1).max(2000)).min(1).max(20).optional()}
  },async(i,extra)=>run(extra._meta,(j,native,agent,store)=>{
    const required=(v:string|undefined,name:string)=>{if(!v)throw Error(`${name} is required`);return v;};
    i={...i,id:resolveId(i.id,()=>store.list().map(x=>x.id),id=>jobVisible(store,native,agent,id))};
    if(i.action==='log'||i.action==='clarify'){
      // Oversight is open to the job's Claude owner and its exact paired Codex only.
      const job=store.get(i.id),planId=job?.message.meta?.nativePlanId;
      if(!job||!planId)throw Error('Native job not found');
      native.plan(String(planId),agent);
      if(i.action==='log')return store.oversight(i.id);
      const who=agent.sessionContext?.provider==='codex'?'Codex':'Claude',text=required(i.text,'text');
      const r=store.addClarification(i.id,who,text);
      native.notify(job.message,[who==='Codex'?'claude':'codex'],'clarify:'+r.id,
        `Agent Bridge: ${who} sent Gemini a clarification for job ${i.id}; the relay types it into Gemini's chat. Text: ${text}. Informational, no reply needed.`);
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
  server.registerTool('argon_availability',{
    description:'Record actual Gemini/Codex quota or tool failure once, with evidence and a bounded cooldown. A known quota outage skips repeat calls. Gemini outage authorizes local Claude work; Codex outage authorizes explicitly labelled Claude self-review. Never invent an outage or claim independent audit. Clear only after observed recovery. No provider is called here.',
    inputSchema:{action:z.enum(['status','report','clear']),provider:z.enum(['gemini','codex']),reason:z.enum(['quota','tools','login','permission']).optional(),
      evidence:z.string().min(1).max(2000).optional(),expiresAt:z.number().int().optional()}
  },async(i,extra)=>run(extra._meta,(_j,n,a)=>{
    if(i.action==='report'){if(!i.reason||!i.evidence)throw Error('Actual reason and evidence required');return n.reportUnavailable(a,i.provider,i.reason,i.evidence,i.expiresAt);}
    if(i.action==='clear'){if(!i.evidence)throw Error('Observed recovery evidence required');n.clearUnavailable(a,i.provider);return {provider:i.provider,unavailable:null,recoveryEvidence:i.evidence};}
    return {provider:i.provider,unavailable:n.unavailable(a,i.provider)};
  }));
  server.registerTool('argon_hold',{
    description:'User takeover of the pipeline. Use when the USER asks to take control back, pause the bridge, or talk to Codex/Gemini themselves ("giữ quyền", "dừng pipeline", "để t nói với codex"). hold: the bridge stops sending to this project\'s Codex and Gemini chats (scope "project" = this repository and all its worktrees, or "all"), interrupts running headless Codex runs there (partial turn saved) and queues work until release or expiry (default 120 min). release: hand control back; queued and interrupted work resumes. status: list holds. Never hold on your own initiative.',
    inputSchema:{action:z.enum(['hold','release','status']),scope:z.enum(['project','all']).optional(),minutes:z.number().int().min(1).max(1440).optional()}
  },async(i,extra)=>run(extra._meta,async(_j,_n,a)=>{
    const state=process.env.OAB_GEMINI_STATE??join(homedir(),'AgentBridge/runtime/gemini-web.sqlite');
    const path=i.scope==='all'?'all' as const:a.projectPath;
    if(i.action==='status')return listHolds(state);
    if(i.action==='release')return giveBack(state,path);
    return takeOver(state,path,i.minutes??120,`${a.sessionContext?.provider??'agent'} chat ${a.sessionContext?.sessionId?.slice(0,8)??a.agentId} (for the user)`);
  }));
  server.registerTool('argon_project',{
    description:'Inspect THIS project native Task binding and this exact chat’s imported Claude counterpart. Folder groups do not replace session identity. Never select a chat by recency or approximate title.',inputSchema:{}
  },async(_,extra)=>run(extra._meta,(_j,n,a,store)=>({primary:n.enabled()?'native':'legacy-web',project:a.projectPath,
    nativeDelivery:store.nativeDriverActive()
      ?{by:'relay',note:'The bridge relay types native jobs into the exact Gemini app chat itself (Accessibility helper). This chat needs no Computer Use: argon_plan → argon_submit, then follow argon_jobs. Do not claim native jobs.'}
      :{by:'controller',note:'No relay native driver is running; a controller with an approved native Computer Use tool must claim and deliver.'},
    ...(()=>{try{const {route,source}=n.resolve(a.projectPath);return {route,worktree:source??null,routeError:null};}catch(e){return {route:null,worktree:null,routeError:String((e as Error).message)};}})(),
    availability:{codex:n.unavailable(a,'codex'),gemini:(()=>{try{n.route(a.projectPath);return n.unavailable(a,'gemini');}catch{return null;}})()},
    importedClaudeSources:a.sessionContext?.provider==='codex'?readImports().filter(r=>r.imported_thread_id===a.sessionContext!.sessionId).map(r=>({sourcePath:r.source_path,title:r.title})):[],
    plans:n.plans(a).map(p=>({id:p.id,hash:p.hash,confirmed:p.confirmed,jobId:p.jobId}))})));
  server.registerTool('argon_plan',{
    description:'Claude creates an objective contract for its exact existing Codex partner. Both chats confirm the same hash, except a recorded Codex outage enables explicit Claude fallback, before Claude can submit to its existing Gemini Task context. Reuse chat history; read only changed/relevant source.',
    inputSchema:{action:z.enum(['create','get','list','confirm']),id:z.string().optional(),hash:z.string().optional(),taskKey:z.string().optional(),
      objective:z.string().max(50000).optional(),acceptance:z.array(z.string().min(1).max(4000)).min(1).max(40).optional(),
      constraints:z.array(z.string().max(4000)).max(40).optional(),paths:z.array(z.string().min(1)).min(1).max(200).optional()}
  },async(i,extra)=>run(extra._meta,async(_j,n,a)=>{
    if(i.action==='list')return n.plans(a);
    if(i.id)i={...i,id:resolveId(i.id,()=>n.plans(a).map(p=>p.id))};
    if(i.action==='get'){if(!i.id)throw Error('id required');return n.plan(i.id,a);}
    if(i.action==='confirm'){if(!i.id||!i.hash)throw Error('id/hash required');return n.confirm(i.id,a,i.hash);}
    if(a.sessionContext?.provider!=='claude')throw Error('Contact your exact existing Claude counterpart to create the objective; do not create a substitute chat');
    if(!i.taskKey||!i.objective||!i.acceptance||!i.paths)throw Error('taskKey, objective, acceptance and paths required');
    n.route(a.projectPath);
    const router=new SessionRouter((process.env.OAB_GEMINI_STATE??join(homedir(),'AgentBridge/runtime/gemini-web.sqlite'))+'.routes.sqlite',localThreads(process.env.OAB_CODEX_BINARY??'codex'));
    try {const partner=await router.route(a,'native-objective-'+a.sessionContext.sessionId);
      return n.create(a,partner,i.taskKey,{objective:i.objective,acceptance:i.acceptance,constraints:i.constraints??[],paths:i.paths});
    }finally{router.close();}
  }));
  server.registerTool('argon_change',{
    description:'Durable Gemini proposal queue. The exact paired Codex audits against the objective and source/tests; a recorded Codex outage allows labelled Claude self-review. Gemini outage allows stage_local with origin=claude-fallback; Claude separately approves, then applies the immutable candidate. Changed source/result invalidates permission. Events notify both existing chats. This does not intercept direct edits made outside the bridge.',
    inputSchema:{action:z.enum(['list','get','stage','stage_local','audit','approve','apply']),id:z.string().optional(),hash:z.string().optional(),planId:z.string().optional(),
      text:z.string().max(1000000).optional(),files:z.array(z.object({path:z.string(),content:z.string().max(2000000)})).max(200).optional(),
      verdict:z.enum(['accepted','needs_changes']).optional(),evidence:z.array(z.string().min(1).max(4000)).min(1).max(20).optional()}
  },async(i,extra)=>run(extra._meta,(_j,n,a,store)=>{
    if(i.action==='list')return n.changes(a).map(({result,files,...c})=>({...c,paths:files.map(f=>f.path)}));
    if(i.planId)i={...i,planId:resolveId(i.planId,()=>n.plans(a).map(p=>p.id))};
    if(i.id)i={...i,id:resolveId(i.id,()=>n.changes(a).map(c=>c.id))};
    if(i.action==='stage_local'){if(!i.planId||!i.text||!i.files)throw Error('planId, text and files required');return n.recordLocal(i.planId,a,i.text,i.files);}
    if(i.action==='stage'){
      if(!i.planId||!i.files)throw Error('planId and files required');const p=n.plan(i.planId,a),job=p.jobId?store.get(p.jobId):undefined;
      if(!job||job.state!=='completed'||!job.result)throw Error('Completed Gemini result required before staging');return n.record(p.id,job.result,i.files);
    }
    if(!i.id)throw Error('id required');if(i.action==='get')return n.change(i.id,a);
    if(!i.hash)throw Error('Exact candidate hash required');
    if(i.action==='audit'){if(!i.verdict||!i.evidence)throw Error('verdict and evidence required');return n.audit(i.id,a,i.hash,i.verdict,i.evidence);}
    if(i.action==='approve')return n.approve(i.id,a,i.hash);
    return n.apply(i.id,a,i.hash);
  }));

}
