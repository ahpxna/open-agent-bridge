import {NativeWorkflow} from './native-workflow.js';
import {createHash} from 'node:crypto';
import {GeminiWebStore, type WebJob} from './store.js';
import type {AgentRegistration,ChannelMessage} from '../types/messages.js';

const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
/** Native jobs wait in one queue across the Gemini app (dev jobs take 15–20 min each, and a
 * busy chat is waited for up to 3 h), so they get a longer delivery window than web jobs. */
export const NATIVE_DELIVERY_MS=6*3600_000, WEB_DELIVERY_MS=1_800_000;
export class ArgonJobs {
  constructor(private store:GeminiWebStore,private owner:AgentRegistration,
    private post:(message:ChannelMessage)=>Promise<ChannelMessage>, private native?:NativeWorkflow){
    if(!owner.sessionContext?.sessionId || !['claude','codex'].includes(owner.sessionContext.provider))
      throw Error('Exact owning chat identity is required; reconnect MCP. No latest-chat fallback.');
  }
  private own(id:string):WebJob {
    const job=this.store.get(id);
    if(!job || job.message.fromAgentId!==this.owner.agentId ||
       (job.message.identity??'global')!==(this.owner.identity??'global'))throw Error('Job not found in this chat');
    return job;
  }
  /** Read-only access (status, result) for the job's owner and its exact paired Codex, which
   * supervises the Gemini job and audits it; everything else stays owner-only. */
  private visible(id:string):WebJob {
    const job=this.store.get(id),planId=job?.message.meta?.nativePlanId;
    if(job&&this.native&&typeof planId==='string'&&job.message.fromAgentId!==this.owner.agentId){
      try{this.native.plan(planId,this.owner);return job;}catch{/* not the paired chat: owner check below */}
    }
    return this.own(id);
  }
  async submit(key:string,prompt:string,contextBundle?:string,planId?:string,legacyWeb=false):Promise<unknown>{
    if(!key.trim()||key.length>128||!prompt.trim()||prompt.length>256000)throw Error('Invalid task key or prompt');
    const plan=planId?this.native?.plan(planId,this.owner):undefined;
    if(planId&&!plan)throw Error('Native workflow unavailable');
    if(this.native?.enabled()&&!plan&&!legacyWeb)throw Error('Create/confirm an objective with the existing Claude–Codex pair first (argon_plan); no fallback chat');
    const content=plan?this.native!.prompt(plan,prompt):prompt;
    const id='argon-'+hash(JSON.stringify([this.owner.identity??'global',this.owner.agentId,key]));
    const existing=this.store.get(id);
    if(existing){
      const job=this.own(id);
      if(job.message.content!==content||job.message.meta?.contextBundle!==contextBundle||job.message.meta?.nativePlanId!==planId)throw Error('Task key already exists with a different prompt/context; use a new key for a new task');
      // Retries must not disclose the active capability or create another generation.
      return {...this.status(id),reused:true};
    }
    if(plan){const unavailable=this.native!.unavailable(this.owner,'gemini');if(unavailable)return {state:'unavailable',provider:'gemini',fallback:'claude-local',detail:unavailable,queued:false};this.native!.attachJob(plan.id,this.owner,id);}
    const project=plan?.source?.root??plan?.route.project??this.owner.projectPath;
    const writingChats=project?this.store.writingChats(project):undefined;
    const message=await this.post({messageId:id,
      conversationId:'argon-chat-'+hash(JSON.stringify([this.owner.identity??'global',this.owner.agentId])),
      fromAgentId:this.owner.agentId,toAgentId:'gemini-web-argon',identity:this.owner.identity??'global',
      kind:'task_request',content,createdAt:Date.now(),expiresAt:Date.now()+(plan?NATIVE_DELIVERY_MS:WEB_DELIVERY_MS),
      expectsResponse:true,requiresAck:true,meta:{workflow:'argon-team',auditStatus:'pending',writingChats,...(plan?{nativePlanId:plan.id,nativeRoute:plan.route}:{}),...(legacyWeb?{legacyWeb:true}:{}),...(contextBundle?{contextBundle}:{} )}});
    this.store.enqueue(message);
    return this.status(id);
  }
  status(id:string){
    const job=this.visible(id);
    const audit=this.store.auditStatus(id);
    const nativeChanges=this.native&&job.message.meta?.nativePlanId?this.native.changes(this.owner).filter(c=>c.planId===job.message.meta!.nativePlanId):[];
    const candidate=nativeChanges.find(c=>c.state!=='blocked')??nativeChanges.at(-1);
    return {id:job.id,state:job.state,detail:job.detail,createdAt:job.createdAt,writingChats:job.message.meta?.writingChats,
      conversationId:job.message.conversationId,nativeChange:candidate?{id:candidate.id,hash:candidate.hash,state:candidate.state}:undefined,needsAudit:job.state==='completed'&&(candidate?['pending','needs_changes','blocked'].includes(candidate.state):!audit),
      reviewStatus:audit?.verdict??'pending',audit,
      ...(job.chatUrl.startsWith('native-task:')&&['queued','leased','submitting','submitted'].includes(job.state)&&this.store.nativeDriverActive()
        ?{delivery:'relay',next:'The bridge relay delivers this into the exact Gemini app chat; Gemini then works through its Argon Worker MCP. Do not claim or drive the UI. Check argon_jobs again later; if it ends blocked, use the labelled Claude fallback.'}:{})};
  }
  /** This chat's jobs (for a paired Codex, also the jobs it supervises). By default only the open
   * ones: running, awaiting review, or blocked in the last day. `all` lists the last 20. */
  list(all=false){
    const supervised=new Set(this.native&&this.owner.sessionContext?.provider==='codex'?this.native.plans(this.owner).map(p=>p.jobId):[]);
    const rows=this.store.list().filter(job=>{
      const full=this.store.get(job.id)!;
      return supervised.has(job.id)||full.message.fromAgentId===this.owner.agentId &&
        (full.message.identity??'global')===(this.owner.identity??'global');
    }).map(job=>this.status(job.id));
    const dayAgo=Date.now()-86_400_000;
    return (all?rows.slice(-20):rows.filter(r=>['queued','leased','submitting','submitted'].includes(r.state)||r.needsAudit||r.state==='blocked'&&r.createdAt>dayAgo).slice(-10))
      .map(({next:_next,conversationId:_c,...r})=>({...r,detail:r.detail?.slice(0,300)??null}));
  }
  result(id:string,offset=0,limit=6000){
    const job=this.visible(id);
    if(!Number.isInteger(offset)||offset<0||!Number.isInteger(limit)||limit<1||limit>12000)throw Error('Invalid result page');
    const result=job.result??'';
    return {...this.status(id),text:result.slice(offset,offset+limit),totalChars:result.length,
      nextOffset:offset+limit<result.length?offset+limit:null,untrusted:true};
  }
  claim(id:string){
    const job=this.own(id);
    if(job.chatUrl.startsWith('native-task:')&&this.store.nativeDriverActive())
      return {...this.status(id),relayDelivers:true,detail:'The bridge relay types this job into the exact existing Gemini app chat itself. Do not claim it or drive the UI; follow argon_jobs / argon_job status. If it ends blocked, use the labelled Claude fallback.'};
    return this.store.claim(900000,id)??{idle:true,...this.status(id)};
  }
  cancel(id:string){this.own(id);this.store.cancelQueued(id);return this.status(id);}
  checkpoint(id:string,token:string,phase:'submitting'|'submitted',url:string,model:string,thinking:string){
    this.own(id);this.store.checkpoint(id,token,phase,url,model,thinking);return this.status(id);
  }
  complete(id:string,token:string,result:string){this.own(id);this.store.complete(id,token,result);return this.status(id);}
  block(id:string,token:string,reason:string){this.own(id);this.store.block(id,token,reason);return this.status(id);}
  audit(id:string,verdict:'accepted'|'needs_changes',evidence:string[]){this.own(id);this.store.audit(id,verdict,evidence);return this.status(id);}
}
