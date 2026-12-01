import {createHash} from 'node:crypto';
import {mkdirSync, readFileSync, renameSync, statSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {ChannelTransport} from '../client/channel-transport.js';
import {RegistryClient} from '../client/registry-client.js';
import type {AgentRegistration, ChannelMessage} from '../types/messages.js';
import {AGY_DEFAULT_MODEL, AGY_MODEL_ALIASES, agyModel, agyStatePath, runAgyJob, type AgyJobResult, type AgyRunArgs, type AntigravityRunOptions} from './antigravity-run.js';

export const AGY_WORKER_ID='antigravity-worker';
/** clientVersion that marks the worker row (list_agents labels it "Antigravity worker"). */
export const AGY_WORKER_VERSION='antigravity-worker';
const EFFORTS=new Set(['low','medium','high','xhigh','max']);

export interface AgyDirectives {model:string; mode:'plan'|'accept-edits'; effort?:string; cwd?:string; prompt:string;}
/** Leading `model: …`, `mode: plan|accept-edits`, `effort: …` and `cwd: …` lines of a task say how it
 * runs; the rest is the prompt. Without them: Gemini Flash, read-only (plan), in the sender's folder. */
export function parseAgyDirectives(text:string):AgyDirectives{
  const d:AgyDirectives={model:AGY_DEFAULT_MODEL,mode:'plan',prompt:''},lines=text.trimStart().split('\n');let i=0;
  for(;i<lines.length;i++){
    const m=/^\s*(model|mode|effort|cwd)\s*[:=]\s*(\S.*?)\s*$/i.exec(lines[i]);if(!m)break;
    const k=m[1].toLowerCase(),v=m[2];
    if(k==='model')d.model=agyModel(v);
    else if(k==='mode'){if(v==='plan'||v==='accept-edits')d.mode=v;}
    else if(k==='effort'){if(EFFORTS.has(v.toLowerCase()))d.effort=v.toLowerCase();}
    else d.cwd=v;
  }
  d.prompt=lines.slice(i).join('\n').trim();return d;
}
interface WorkerState {/** our reply id → agy conversation, so answering a reply continues it */ threads:Record<string,string>; started:Record<string,number>; done:string[];}
interface Task {m:ChannelMessage; senderName:string; senderProject?:string;}
export interface AgyWorkerOptions {
  registryUrl:string; identity:string; projectPath:string; agentId?:string; statePath?:string; timeoutS?:number;
  transport?:Pick<ChannelTransport,'registerClient'|'postChannelMessage'|'postChannelAck'>;
  registry?:Pick<RegistryClient,'listAgents'|'listChannelConversations'|'getChannelConversation'>;
  runJob?:(a:AgyRunArgs,o:AntigravityRunOptions)=>Promise<AgyJobResult>;
  log?:(s:string)=>void; now?:()=>number;
}
const LOCAL_SENDER=/claude|codex|gemini-web|antigravity|^(?:chatgpt|gemini)-worker$/i;
/** Model workers relay web-model answers: their tasks run read-only. */
const MODEL_WORKER=/^(?:chatgpt|gemini)-worker$/;
const replyIdFor=(messageId:string)=>'antigravity-worker-'+createHash('sha256').update(messageId).digest('hex').slice(0,32);
const isDir=(p:string)=>{try{return statSync(p).isDirectory();}catch{return false;}};

/** `oab antigravity serve`: Antigravity as a peer any local agent (Claude, Codex, the Gemini relay)
 * can hand a task with message_client_session. Each task is one headless agy run, one at a time,
 * with the same quota preflight, ledger and takeover note as `oab antigravity run`; the answer
 * goes back as the reply. Answering that reply continues the same agy conversation. */
export class AntigravityWorker {
  readonly agentId:string;
  private transport; private registry; private statePath; private queue:Task[]=[]; private queued=new Set<string>(); private draining:Promise<void>|null=null;
  constructor(private o:AgyWorkerOptions){
    this.agentId=o.agentId??AGY_WORKER_ID;
    this.transport=o.transport??new ChannelTransport({registryUrl:o.registryUrl});
    this.registry=o.registry??new RegistryClient(o.registryUrl);
    this.statePath=join(dirname(o.statePath??agyStatePath()),'antigravity-worker.json');
  }
  private now(){return (this.o.now??Date.now)();}
  private log(s:string){(this.o.log??(x=>process.stderr.write(`${new Date().toISOString()} [antigravity worker] ${x}\n`)))(s);}
  registration():AgentRegistration{
    const description=`Antigravity (agy) headless worker. Send it a bounded task with message_client_session; the answer comes back as the reply, and answering that reply continues the same conversation. First lines may set model: (${Object.keys(AGY_MODEL_ALIASES).join(', ')} or a full agy model id; default ${AGY_DEFAULT_MODEL}), mode: plan (default, read-only) or accept-edits, effort: and cwd: (default: your project folder). One task at a time.`;
    return {agentId:this.agentId,name:'Antigravity worker',url:'',wsUrl:'',port:0,projectPath:this.o.projectPath,projectName:'Antigravity worker',projectType:'cli',
      registeredAt:this.now(),entryType:'client',identity:this.o.identity,clientInfo:{clientName:'antigravity-worker',clientVersion:AGY_WORKER_VERSION},
      card:{name:'Antigravity worker',description,url:'',version:'0.1.0',protocolVersion:'0.3.0',capabilities:{streaming:false,pushNotifications:false,stateTransitionHistory:false},
        defaultInputModes:['text'],defaultOutputModes:['text'],skills:[]}};
  }
  private load():WorkerState{
    try{const s=JSON.parse(readFileSync(this.statePath,'utf8')) as Partial<WorkerState>;return {threads:s.threads??{},started:s.started??{},done:s.done??[]};}catch{return {threads:{},started:{},done:[]};}
  }
  private save(s:WorkerState){
    const threads=Object.fromEntries(Object.entries(s.threads).slice(-200));
    mkdirSync(dirname(this.statePath),{recursive:true,mode:0o700});const tmp=`${this.statePath}.${process.pid}.tmp`;
    writeFileSync(tmp,`${JSON.stringify({...s,threads,done:s.done.slice(-500)},null,2)}\n`,{mode:0o600});renameSync(tmp,this.statePath);
  }
  /** Heartbeat, then queue new tasks; they run one at a time in the background (see idle()). */
  async tick():Promise<void>{
    await this.transport.registerClient(this.registration());
    const identity=this.o.identity,senders=new Map((await this.registry.listAgents()).filter(a=>a.entryType==='client'&&a.agentId!==this.agentId&&
      (a.identity??'global')===identity&&LOCAL_SENDER.test(a.clientInfo?.clientName??'')).map(a=>[a.agentId,a]));
    const st=this.load();
    for(const summary of await this.registry.listChannelConversations({pendingOnly:true})){
      const snap=await this.registry.getChannelConversation(summary.conversationId);if(!snap)continue;
      for(const m of snap.messages){
        if(m.toAgentId!==this.agentId||(m.identity??'global')!==identity||(m.kind!=='chat'&&m.kind!=='task_request'))continue;
        if(this.queued.has(m.messageId)||st.done.includes(m.messageId))continue;
        if(snap.acknowledgements.some(a=>a.messageId===m.messageId&&(a.state==='answered'||a.state==='failed')))continue;
        const sender=senders.get(m.fromAgentId);if(!sender)continue;// only live local agents; anything else stays pending
        if(m.expectsResponse===false){
          await this.transport.postChannelAck({messageId:m.messageId,conversationId:m.conversationId,state:'displayed_to_client',actorId:this.agentId,actorType:'bridge',detail:'Read by the Antigravity worker; no reply expected'});
          this.finish(m.messageId);continue;
        }
        if(st.started[m.messageId]){
          await this.reply(m,'The Antigravity worker restarted while it was running this task, so it was not run again (it may have changed files; check git status). Send it again to re-run it.',undefined,'error');continue;
        }
        this.queue.push({m,senderName:sender.name,senderProject:sender.projectPath});this.queued.add(m.messageId);
        await this.transport.postChannelAck({messageId:m.messageId,conversationId:m.conversationId,state:'delivered_to_bridge',actorId:this.agentId,actorType:'bridge',
          detail:`Queued for Antigravity${this.queue.length>1?` (${this.queue.length-1} ahead)`:''}`});
        this.log(`queued ${m.messageId} from ${sender.name}`);
      }
    }
    if(!this.draining&&this.queue.length)this.draining=this.drain().finally(()=>{this.draining=null;});
  }
  /** Resolves when the queued tasks have run. */
  async idle(){while(this.draining)await this.draining;}
  private async drain(){
    while(this.queue.length){const t=this.queue.shift()!;
      try{await this.handle(t);}catch(e){this.log(`task ${t.m.messageId} failed: ${e instanceof Error?e.message:String(e)}`);}
      finally{this.queued.delete(t.m.messageId);}}
  }
  private async handle({m,senderName,senderProject}:Task){
    const d=parseAgyDirectives(m.content);
    if(MODEL_WORKER.test(m.fromAgentId))d.mode='plan';
    if(!d.prompt){await this.reply(m,'The task was empty: put the prompt after the model:/mode:/effort:/cwd: lines.',undefined,'error');return;}
    const want=d.cwd?resolve(d.cwd.replace(/^~(?=\/|$)/,homedir())):undefined;
    const cwd=want&&isDir(want)?want:senderProject&&isDir(senderProject)?senderProject:this.o.projectPath;
    const st=this.load();st.started[m.messageId]=this.now();this.save(st);
    const a:AgyRunArgs={model:d.model,effort:d.effort,mode:d.mode,conversation:m.replyTo?st.threads[m.replyTo]:undefined,skipPermissions:false,force:false,timeoutS:this.o.timeoutS??1800,
      prompt:`Task from ${senderName} (${m.fromAgentId}) over Agent Bridge; your final answer is sent back to it as the reply.${want&&cwd!==want?` (Folder ${want} does not exist; working in ${cwd}.)`:''}\n\n${d.prompt}`};
    this.log(`running ${m.messageId}: ${a.model} ${a.mode} in ${cwd}${a.conversation?` (continues ${a.conversation})`:''}`);
    const r=await (this.o.runJob??runAgyJob)(a,{cwd,statePath:this.o.statePath,identity:this.o.identity,claudeContact:async()=>m.fromAgentId,
      contactLabel:`The agent that gave you this task (${senderName})`,out:()=>{},err:s=>{if(s.trim())this.log(`agy: ${s.trim().slice(0,500)}`);}});
    const t=r.trace;
    const footer=[`Antigravity worker · model ${a.model} · ${a.mode} · ${cwd}`,t?.conversationId&&`agy conversation ${t.conversationId}`,t?.totalTokens&&`${t.totalTokens} tokens`,
      t?.files.length&&`edited ${t.files.join(', ')}`,r.ledger.length&&`ledger ${r.ledger.join(', ')} (python3 ~/AgentBridge/source/scripts/edit-ledger.py rollback <id>)`,
      t?.denied.length&&`denied in headless mode: ${t.denied.join(', ')}`].filter(Boolean).join(' · ');
    const body=r.code===0?(t?.response.trim()||'(Antigravity gave no text answer.)')
      :r.refused?`Antigravity did not start: ${r.refused}`
      :`Antigravity stopped before finishing${r.reason?`: ${r.reason}`:''}.\n\n${r.handoff?.text??t?.response??''}`;
    await this.reply(m,`${body.slice(0,60_000)}\n\n— ${footer}`,t?.conversationId??undefined,r.code===0?(m.kind==='task_request'?'task_result':'chat'):'error');
    this.log(`answered ${m.messageId} (exit ${r.code})`);
  }
  private async reply(m:ChannelMessage,content:string,agyConversation:string|undefined,kind:ChannelMessage['kind']){
    const id=replyIdFor(m.messageId);
    await this.transport.postChannelMessage({messageId:id,conversationId:m.conversationId,replyTo:m.messageId,fromAgentId:this.agentId,fromAgentName:'Antigravity worker',
      toAgentId:m.fromAgentId,taskId:m.taskId,identity:m.identity??this.o.identity,kind,content,createdAt:this.now(),requiresAck:false,expectsResponse:false,meta:{antigravityWorker:true}});
    await this.transport.postChannelAck({messageId:m.messageId,conversationId:m.conversationId,state:'answered',actorId:this.agentId,actorType:'bridge'});
    this.finish(m.messageId,agyConversation?[id,agyConversation]:undefined);
  }
  private finish(messageId:string,thread?:[string,string]){
    const st=this.load();delete st.started[messageId];st.done=[...st.done.filter(x=>x!==messageId),messageId];if(thread)st.threads[thread[0]]=thread[1];this.save(st);
  }
}
