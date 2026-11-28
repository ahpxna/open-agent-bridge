import {mkdtempSync,readFileSync,writeFileSync,mkdirSync,rmSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,expect,it} from 'vitest';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {NativeWorkflow} from '../gemini-web/native-workflow.js';
import {GeminiWebStore} from '../gemini-web/store.js';
import {ArgonJobs} from '../gemini-web/jobs.js';
import {createGeminiWorkerServer} from '../mcp/gemini-worker.js';
import type {AgentRegistration} from '../types/messages.js';

const clean:Array<()=>void|Promise<void>>=[];
afterEach(async()=>{while(clean.length)await clean.pop()!();});
function fixture(){
 const root=realpathSync(mkdtempSync(join(tmpdir(),'gemini-worker-'))),path=join(root,'queue');let now=Date.now();
 const n=new NativeWorkflow(path+'.native.sqlite',()=>now),s=new GeminiWebStore(path,()=>now);
 clean.push(()=>{s.close();n.close();rmSync(root,{recursive:true,force:true});});n.enable();
 const project=(label:string)=>{
  const dir=join(root,label);mkdirSync(dir);writeFileSync(join(dir,'code.txt'),label+' before');writeFileSync(join(dir,'private.txt'),'not in task scope');
  const claude={agentId:'claude-'+label,projectPath:dir,identity:'global',sessionContext:{provider:'claude',sessionId:label+'-source'}} as AgentRegistration;
  const codex={...claude,agentId:'codex-'+label,sessionContext:{provider:'codex',sessionId:'22222222-2222-4222-8222-222222222222'}} as AgentRegistration;
  n.bind({project:dir,folder:dir,title:label,account:'test',status:'active',evidence:'Fixture existing chat'});
  const j=new ArgonJobs(s,claude,async m=>m,n);
  const queue=async(key=label)=>{const p=n.create(claude,codex.sessionContext!.sessionId,key,{objective:'Change '+label,acceptance:['Expected text'],constraints:['Propose only'],paths:['code.txt']});n.confirm(p.id,claude,p.hash);n.confirm(p.id,codex,p.hash);const job=await j.submit(key,'Use existing context',undefined,p.id) as any;return {p,id:job.id};};
  const deliver=(id:string)=>{const lease=s.claim(900000,id)!;const grant=s.workerGrant(id,lease.token!);for(const state of ['submitting','submitted'] as const)s.checkpointNative(id,lease.token!,state,label,dir,'Task','Argon','not-exposed','test');return {lease,grant};};
  return {dir,claude,codex,j,queue,deliver};
 };
 return {root,path,n,s,project,advance:(ms:number)=>{now+=ms;}};
}
it('a worker receives only its scoped task and exact bytes; result is queued, audited and separately applied',async()=>{
 const {n,s,project}=fixture(),a=project('A'),{id,p}=await a.queue();
 const lease=s.claim(900000,id)!,grant=s.workerGrant(id,lease.token!);
 expect(grant.capability).not.toBe(lease.token);expect(grant.prompt).not.toContain(lease.token!);
 expect(()=>s.workerContext(id,grant.capability)).toThrow('not confirmed');
 for(const phase of ['submitting','submitted'] as const)s.checkpointNative(id,lease.token!,phase,'A',a.dir,'Task','Argon','not-exposed','test');
 expect(()=>s.workerContext(id,lease.token!)).toThrow('capability');
 expect(()=>s.workerContext(id,grant.capability,['private.txt'])).toThrow('scope');
 expect(()=>s.workerContext(id,grant.capability,['../private.txt'])).toThrow('scope');
 const ctx=s.workerContext(id,grant.capability,['code.txt']);
 expect(ctx.files[0].content).toBe('A before');expect(ctx).not.toHaveProperty('claude');
 const files=[{path:'code.txt',content:'A after'}],evidence=['Worker reports a fixture check; reviewer must verify'];
 const receipt=s.workerComplete(id,grant.capability,'Proposed A change',files,evidence);
 expect(receipt).toMatchObject({queuedForReview:true,applied:false});expect(readFileSync(join(a.dir,'code.txt'),'utf8')).toBe('A before');
 const change=n.changes(a.codex)[0];expect(change.files).toEqual(files);expect(change.state).toBe('pending');expect(change.evidence).toEqual([]);
 expect(()=>n.approve(change.id,a.claude,change.hash)).toThrow('audit');
 n.audit(change.id,a.codex,change.hash,'accepted',['Checked expected text against source']);n.approve(change.id,a.claude,change.hash);n.apply(change.id,a.claude,change.hash);
 expect(readFileSync(join(a.dir,'code.txt'),'utf8')).toBe('A after');
 // Lost MCP responses can be retried even after the reviewer applied the candidate.
 expect(s.workerComplete(id,grant.capability,'Proposed A change',files,evidence)).toEqual(receipt);
 expect(()=>s.workerComplete(id,grant.capability,'Different result',files,evidence)).toThrow('differs');
 expect(n.changes(a.codex)).toHaveLength(1);expect(s.outbox()).toHaveLength(1);
 expect(n.outbox().filter(e=>e.payload.content.includes('change_queued'))).toHaveLength(2);
 expect(p.id).toBe(change.planId);
});
it('MCP acceptance frees UI for another project but never allows two jobs in the same native chat',async()=>{
 const {s,project}=fixture(),a=project('A'),b=project('B'),one=await a.queue('one'),two=await a.queue('two'),other=await b.queue();
 const {grant}=a.deliver(one.id);
 expect(s.claim(900000,other.id)).toBeUndefined();
 s.workerContext(one.id,grant.capability);
 expect(s.claim(900000,two.id)).toBeUndefined();
 expect(s.ready().map(j=>j.id)).toEqual([other.id]);
 const bGrant=b.deliver(other.id).grant;
 expect(()=>s.workerContext(other.id,grant.capability)).toThrow('capability');
 expect(s.workerContext(other.id,bGrant.capability,['code.txt']).files[0].content).toBe('B before');
 expect(s.workerContext(one.id,grant.capability,['code.txt']).files[0].content).toBe('A before');
});
it('stale work is retained as a proposal; out-of-scope output and expired grants fail without writes',async()=>{
 const {n,s,project,advance}=fixture(),a=project('A'),{id}=await a.queue(),{grant}=a.deliver(id);
 expect(()=>s.workerComplete(id,grant.capability,'bad',[{path:'private.txt',content:'overwrite'}],[])).toThrow('scope');
 expect(n.changes(a.codex)).toHaveLength(0);
 writeFileSync(join(a.dir,'code.txt'),'user changed');
 expect(()=>s.workerContext(id,grant.capability,['code.txt'])).toThrow('Source');
 expect(s.workerComplete(id,grant.capability,'old',[{path:'code.txt',content:'proposal on old base'}],[])).toMatchObject({state:'completed',stale:true});
 expect(n.changes(a.codex)[0]).toMatchObject({stale:true,files:[{path:'code.txt',content:'proposal on old base'}]});
 expect(readFileSync(join(a.dir,'code.txt'),'utf8')).toBe('user changed');
 const b=project('B'),other=await b.queue(),expired=b.deliver(other.id).grant;advance(900001);
 expect(()=>s.workerHeartbeat(other.id,expired.capability)).toThrow('expired');
 expect(()=>s.workerComplete(other.id,expired.capability,'late',[],[])).toThrow('expired');
 expect(s.ready()).toEqual([]);expect(s.get(other.id)?.state).toBe('blocked');
 expect(readFileSync(join(a.dir,'private.txt'),'utf8')).toBe('not in task scope');
});
it('long work can renew a lease but has a finite four-hour cap, and blocking informs both exact partners (Codex through its digest)',async()=>{
 const {s,n,project,advance}=fixture(),a=project('A'),{id}=await a.queue(),{grant}=a.deliver(id);
 s.workerContext(id,grant.capability);
 for(let i=0;i<47;i++){advance(300000);s.workerHeartbeat(id,grant.capability);}
 advance(240000);s.workerHeartbeat(id,grant.capability);
 s.workerBlock(id,grant.capability,'Tool unavailable in this Task');
 const blocked=n.outbox().filter(e=>e.payload.content.includes('worker_blocked'));
 expect(blocked).toHaveLength(1);expect(blocked[0].payload.toAgentId).not.toBe('astra-audit');
 const digest=(n as unknown as {db:{prepare:(q:string)=>{all:()=>Array<{line:string}>}}}).db.prepare('SELECT line FROM native_codex_digest').all();
 expect(digest.some(r=>r.line.includes('worker_blocked'))).toBe(true);
 expect(()=>s.workerComplete(id,grant.capability,'done',[],[])).toThrow('no longer active');
 const fresh=fixture(),b=fresh.project('B'),other=await b.queue(),bGrant=b.deliver(other.id).grant;
 for(let i=0;i<47;i++){fresh.advance(300000);fresh.s.workerHeartbeat(other.id,bGrant.capability);}
 fresh.advance(300001);expect(()=>fresh.s.workerHeartbeat(other.id,bGrant.capability)).toThrow('expired');
});
it('an accepted job keeps its lease without heartbeats until the four-hour cap, so a silent long run can still submit',async()=>{
 const {s,project,advance}=fixture(),a=project('A'),{id}=await a.queue(),{grant}=a.deliver(id);
 s.workerContext(id,grant.capability);
 advance(3*3600_000);s.ready();
 expect(s.get(id)?.state).toBe('submitted');
 expect(s.workerHeartbeat(id,grant.capability).leaseUntil).toBe(s.get(id)!.leaseUntil);  // never shortened
 expect(s.workerComplete(id,grant.capability,'done after three silent hours',[],[])).toMatchObject({state:'completed'});
 const b=project('B'),other=await b.queue(),bGrant=b.deliver(other.id).grant;
 s.workerContext(other.id,bGrant.capability);advance(4*3600_000+1);s.ready();
 expect(s.get(other.id)?.state).toBe('blocked');
});
it('MCP exposes worker tools plus read-only help, never coordinator, arbitrary read, audit or apply access',async()=>{
 const {path,project,s}=fixture(),a=project('A'),{id}=await a.queue(),{grant}=a.deliver(id);
 const server=createGeminiWorkerServer(path),client=new Client({name:'Gemini-fixture',version:'1'}),[x,y]=InMemoryTransport.createLinkedPair();
 await server.connect(x);await client.connect(y);clean.push(async()=>{await client.close();await server.close();});
 expect((await client.listTools()).tools.map(t=>t.name).sort()).toEqual(['argon_worker_append_log','argon_worker_ask_chatgpt','argon_worker_block','argon_worker_chatgpt_result','argon_worker_check_meeting','argon_worker_complete','argon_worker_context','argon_worker_guide','argon_worker_heartbeat','argon_worker_message','argon_worker_next','argon_worker_ping','argon_worker_read_task','argon_worker_wait_meeting']);
 const body=(r:any)=>JSON.parse(r.content[0].text);
 expect(body(await client.callTool({name:'argon_worker_guide',arguments:{tool:'argon_worker_context'}}))).toMatchObject({tool:'argon_worker_context',description:expect.stringContaining('No folder scanning or arbitrary paths')});
 expect(body(await client.callTool({name:'argon_worker_ping',arguments:{}}))).toMatchObject({ok:true,automaticWakeup:false,chatIdentityAttested:false});
 expect((await client.callTool({name:'argon_worker_context',arguments:{jobId:id,capability:'wrong'}})).isError).toBe(true);
 expect(body(await client.callTool({name:'argon_worker_context',arguments:{jobId:id,capability:grant.capability,paths:['code.txt']}})).files[0].content).toBe('A before');
 expect(body(await client.callTool({name:'argon_worker_complete',arguments:{jobId:id,capability:grant.capability,summary:'Analysis only'}}))).toMatchObject({queuedForReview:true,applied:false});
 expect(s.get(id)?.state).toBe('completed');
 // argon_worker_append_log: wake=true or done/blocked appends " @chair"; progress lines do not.
 const meetingFile=join(a.dir,'gemini.md');
 writeFileSync(meetingFile,'## TASK t1 · status: open\n### Log\n');
 await client.callTool({name:'argon_worker_append_log',arguments:{file:meetingFile,id:'t1',text:'tiến độ 1'}});
 await client.callTool({name:'argon_worker_append_log',arguments:{file:meetingFile,id:'t1',text:'cần duyệt',wake:true}});
 await client.callTool({name:'argon_worker_append_log',arguments:{file:meetingFile,id:'t1',text:'xong việc',status:'done'}});
 const logText=readFileSync(meetingFile,'utf8');
 expect(logText).toMatch(/Gemini: tiến độ 1\n/);
 expect(logText).toMatch(/Gemini: cần duyệt @chair\n/);
 expect(logText).toMatch(/Gemini: xong việc @chair/);
});
it('a chat that finished a job pulls the next one for itself while the relay waits out the pull window',async()=>{
 const {s,project,advance}=fixture(),a=project('A'),b=project('B'),one=await a.queue('one'),two=await a.queue('two'),other=await b.queue();
 const {grant}=a.deliver(one.id);
 expect(()=>s.workerNext(one.id,grant.capability)).toThrow('never started');
 s.workerContext(one.id,grant.capability);
 expect(()=>s.workerNext(one.id,grant.capability)).toThrow('Finish this job first');
 s.workerComplete(one.id,grant.capability,'Proposed one',[{path:'code.txt',content:'A one'}],[]);
 expect(()=>s.workerNext(one.id,'wrong')).toThrow('capability');
 // The relay leaves A's chat to Gemini for the window; other chats still get theirs.
 expect(s.ready().map(j=>j.id)).toEqual([other.id]);
 const next=s.workerNext(one.id,grant.capability);
 if(next.idle)throw Error('expected the next job, got idle: '+next.reason);
 expect(next.jobId).toBe(two.id);expect(next.prompt).toContain('argon_worker_next');
 expect(s.workerContext(two.id,next.capability,['code.txt']).files[0].content).toBe('A before');
 expect(s.get(two.id)?.state).toBe('submitted');
 s.workerBlock(two.id,next.capability,'Cannot finish this one');
 expect(s.workerNext(two.id,next.capability)).toMatchObject({idle:true});
 const three=await a.queue('three');
 expect(s.ready().map(j=>j.id)).toEqual([other.id]);
 advance(90_001);
 expect(s.ready().map(j=>j.id).sort()).toEqual([other.id,three.id].sort());
});
