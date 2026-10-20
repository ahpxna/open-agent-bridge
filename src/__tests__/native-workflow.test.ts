import {mkdtempSync,readFileSync,writeFileSync,mkdirSync,rmSync,realpathSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,expect,it} from 'vitest';
import {NativeWorkflow} from '../gemini-web/native-workflow.js';
import {GeminiWebStore} from '../gemini-web/store.js';
import {ArgonJobs} from '../gemini-web/jobs.js';
import type {AgentRegistration,ChannelMessage} from '../types/messages.js';
const clean:Array<()=>void>=[];afterEach(()=>{while(clean.length)clean.pop()!();});
function fixture(){
 const root=realpathSync(mkdtempSync(join(tmpdir(),'native-oab-'))),project=join(root,'project');mkdirSync(project);writeFileSync(join(project,'code.txt'),'before');
 const path=join(root,'queue'),n=new NativeWorkflow(path+'.native.sqlite');
 const claude={agentId:'claude-a',projectPath:project,identity:'global',sessionContext:{provider:'claude',sessionId:'11111111-1111-4111-8111-111111111111'}} as AgentRegistration;
 const codex={...claude,agentId:'codex-a',sessionContext:{provider:'codex',sessionId:'22222222-2222-4222-8222-222222222222'}} as AgentRegistration;
 n.bind({project,folder:project,title:'Existing project',account:'user',status:'active',evidence:'Exact title and selected folder observed in native Task UI'});n.enable();
 clean.push(()=>{n.close();rmSync(root,{recursive:true,force:true});});
 const create=(key='task')=>n.create(claude,codex.sessionContext!.sessionId,key,{objective:'Improve code',acceptance:['Exact expected content'],constraints:['No direct writes'],paths:['code.txt']});
 const ready=()=>{const p=create();n.confirm(p.id,claude,p.hash);n.confirm(p.id,codex,p.hash);n.attachJob(p.id,claude,'job');return p;};
 return {root,project,path,n,claude,codex,create,ready};
}
it('reuses exact project context, requires both objective confirmations, and rejects other chats',()=>{
 const {n,claude,codex,create}=fixture(),p=create();
 expect(()=>n.ready(p.id,claude)).toThrow('confirm');n.confirm(p.id,claude,p.hash);
 expect(()=>n.ready(p.id,claude)).toThrow('confirm');
 expect(()=>n.confirm(p.id,{...codex,sessionContext:{provider:'codex',sessionId:'other'}},p.hash)).toThrow('paired');
 expect(()=>n.confirm(p.id,codex,'stale')).toThrow('hash');n.confirm(p.id,codex,p.hash);
 expect(n.ready(p.id,claude).confirmed).toHaveLength(2);
 expect(()=>n.ready(p.id,codex)).toThrow('Only Claude');
 expect(n.create({...claude,registeredAt:999},codex.sessionContext!.sessionId,'task',{objective:'Improve code',acceptance:['Exact expected content'],constraints:['No direct writes'],paths:['code.txt']}).id).toBe(p.id);
});
it('queues before writes, requires Codex audit then Claude approval, and persists notification/backup receipts',()=>{
 const {n,claude,codex,ready,project,root,path}=fixture(),p=ready();
 const c=n.record(p.id,'Proposed replacement',[{path:'code.txt',content:'after'}]);
 expect(readFileSync(join(project,'code.txt'),'utf8')).toBe('before');
 expect(()=>n.apply(c.id,claude,c.hash)).toThrow('Approved');expect(()=>n.approve(c.id,claude,c.hash)).toThrow('audit');
 expect(()=>n.audit(c.id,claude,c.hash,'accepted',['Good'])).toThrow('Codex');
 n.audit(c.id,codex,c.hash,'accepted',['Compared original file and replacement; acceptance check passed']);
 expect(()=>n.approve(c.id,codex,c.hash)).toThrow('Claude');n.approve(c.id,claude,c.hash);
 expect(n.apply(c.id,claude,c.hash).state).toBe('applied');expect(readFileSync(join(project,'code.txt'),'utf8')).toBe('after');
 expect(readFileSync(join(root,'change-backups',c.id,'before/code.txt'),'utf8')).toBe('before');
 expect(n.outbox().some(e=>e.payload.toAgentId==='astra-audit')).toBe(true);expect(n.outbox().some(e=>e.payload.toAgentId===claude.agentId)).toBe(true);
 const second=new NativeWorkflow(path+'.native.sqlite');try{expect(second.change(c.id,codex).receipt).toBeTruthy();expect(second.outbox().length).toBe(n.outbox().length);}finally{second.close();}
});
it('invalidates stale source, new results, unsafe files, and wrong project',()=>{
 const {n,claude,codex,ready,project}=fixture(),p=ready();const c=n.record(p.id,'first',[{path:'code.txt',content:'after'}]);
 n.audit(c.id,codex,c.hash,'accepted',['Verified']);n.approve(c.id,claude,c.hash);
 n.record(p.id,'new Gemini answer',[{path:'code.txt',content:'different'}]);expect(()=>n.apply(c.id,claude,c.hash)).toThrow('Approved');
 expect(()=>n.record(p.id,'unsafe',[{path:'../secret',content:'x'}])).toThrow('scope');
 writeFileSync(join(project,'code.txt'),'user edit');
 const c2=n.changes(claude).find(c=>c.state==='pending')!;expect(()=>n.audit(c2.id,codex,c2.hash,'accepted',['Reviewed old source'])).toThrow('Source');
 expect(()=>n.change(c2.id,{...codex,projectPath:dirnameForTest(project)})).toThrow('project');
});
const dirnameForTest=(p:string)=>join(p,'..');
it('rejects symlink source and canonical-folder mismatches',()=>{
 const {n,project,claude,codex,root}=fixture();symlinkSync(join(project,'code.txt'),join(project,'link.txt'));
 expect(()=>n.create(claude,codex.sessionContext!.sessionId,'link',{objective:'read',acceptance:['x'],constraints:[],paths:['link.txt']})).toThrow('Symlink');
 expect(()=>n.bind({project,folder:root,title:'wrong',account:'a',status:'active',evidence:'x'})).toThrow('exact');
});
it('native submission cannot use wildcard web binding or bypass contract, and completion queues an unaudited result',async()=>{
 const {n,path,claude,codex,create,project}=fixture();const s=new GeminiWebStore(path);clean.push(()=>s.close());
 s.bind('*','https://gemini.google.com/app/abc','legacy');const post=async(m:ChannelMessage)=>m,j=new ArgonJobs(s,claude,post,n);
 await expect(j.submit('raw','Task without objective')).rejects.toThrow('objective');
 const p=create();n.confirm(p.id,claude,p.hash);n.confirm(p.id,codex,p.hash);
 const job=await j.submit('native','Make proposal',undefined,p.id) as any;const lease=j.claim(job.id) as any;
 expect(lease.chatUrl.startsWith('native-task:')).toBe(true);
 expect(()=>s.checkpointNative(job.id,lease.token,'submitting','Other project',project,'task','Argon','high','user')).toThrow('Wrong');
 s.checkpointNative(job.id,lease.token,'submitting','Existing project',project,'task','Argon','not-exposed','user');
 s.checkpointNative(job.id,lease.token,'submitted','Existing project',project,'task','Argon','not-exposed','user');
 j.complete(job.id,lease.token,'Review this proposal');expect(n.changes(codex)[0].state).toBe('pending');
 expect(()=>j.audit(job.id,'accepted',['self audit'])).toThrow('paired Codex');
 const retry=await j.submit('native','Make proposal',undefined,p.id) as any;expect(retry.reused).toBe(true);
});
it('a blocked legacy browser job does not occupy the native app lease, but native chats still serialize',async()=>{
 const {n,path,claude,codex,create}=fixture();const s=new GeminiWebStore(path);clean.push(()=>s.close());
 s.bind('*','https://gemini.google.com/app/abc','legacy');
 s.enqueue({messageId:'legacy',conversationId:'legacy',fromAgentId:'old',toAgentId:'gemini-web-argon',kind:'task_request',content:'Legacy work',createdAt:Date.now(),meta:{legacyWeb:true}});
 const old=s.claim(900000,'legacy')!;s.block(old.id,old.token!,'Old browser outcome unknown');
 const j=new ArgonJobs(s,claude,async m=>m,n);
 const one=create('one');n.confirm(one.id,claude,one.hash);n.confirm(one.id,codex,one.hash);
 const two=create('two');n.confirm(two.id,claude,two.hash);n.confirm(two.id,codex,two.hash);
 const a=await j.submit('a','A',undefined,one.id) as any,b=await j.submit('b','B',undefined,two.id) as any;
 expect(s.ready().map(j=>j.id)).toEqual([a.id]);expect((j.claim(a.id) as any).state).toBe('leased');
 expect(j.claim(b.id)).toMatchObject({idle:true});expect(s.get(old.id)?.state).toBe('blocked');
});
it('Gemini quota skips dispatch and Claude can complete through the queue with honest self-review when Codex also has no quota',async()=>{
 const {n,path,claude,codex,create,project}=fixture(),p=create();
 n.confirm(p.id,claude,p.hash);
 expect(()=>n.ready(p.id,claude)).toThrow('confirm');
 n.reportUnavailable(claude,'codex','quota','Actual Codex usage limit message');
 expect(n.ready(p.id,claude).confirmed).toEqual(['claude']);
 expect(()=>n.recordLocal(p.id,claude,'Local work',[{path:'code.txt',content:'after'}])).toThrow('Gemini');
 n.reportUnavailable(claude,'gemini','quota','Gemini Task UI usage limit');
 const s=new GeminiWebStore(path);clean.push(()=>s.close());let posts=0;
 const jobs=new ArgonJobs(s,claude,async m=>{posts++;return m;},n);
 expect(await jobs.submit('task','Try Gemini',undefined,p.id)).toMatchObject({state:'unavailable',queued:false,fallback:'claude-local'});
 expect(posts).toBe(0);expect(s.list()).toHaveLength(0);
 const c=n.recordLocal(p.id,claude,'Claude implemented this',[{path:'code.txt',content:'after'}]);
 expect(c.origin).toBe('claude-fallback');
 const reviewed=n.audit(c.id,claude,c.hash,'accepted',['Compared local implementation and actual test result']);
 expect(reviewed.auditBy).toBe('claude-fallback');expect(reviewed.fallbackEvidence).toContain('Codex');
 n.approve(c.id,claude,c.hash);expect(n.apply(c.id,claude,c.hash).state).toBe('applied');
 expect(readFileSync(join(project,'code.txt'),'utf8')).toBe('after');
 expect(n.changes(codex)[0].auditBy).not.toBe('codex');
});
it('outages expire, require evidence, and isolate per-chat tool failures while sharing account quota',()=>{
 const {n,claude,codex,path}=fixture();
 expect(()=>n.reportUnavailable(claude,'gemini','quota',' ')).toThrow('evidence');
 expect(()=>n.reportUnavailable(claude,'gemini','quota','limit',Date.now()+90000000)).toThrow('24 hours');
 n.reportUnavailable(claude,'gemini','tools','Native controller absent in this chat');
 expect(n.unavailable(claude,'gemini')).toBeTruthy();expect(n.unavailable(codex,'gemini')).toBeNull();
 n.reportUnavailable(claude,'gemini','quota','Shared account reached limit');expect(n.unavailable(codex,'gemini')?.reason).toBe('quota');
 const future=new NativeWorkflow(path+'.native.sqlite',()=>Date.now()+1800000);
 try{expect(future.unavailable(claude,'gemini')).toBeNull();}finally{future.close();}
 n.clearUnavailable(claude,'gemini');expect(n.unavailable(claude,'gemini')).toBeNull();
});
it('records every applied change in the shared edit ledger with who changed it and the before-version',()=>{
 const {n,claude,codex,ready,project,root}=fixture(),p=ready();
 const c=n.record(p.id,'Proposed replacement',[{path:'code.txt',content:'after'}]);
 n.audit(c.id,codex,c.hash,'accepted',['Compared original file and replacement']);n.approve(c.id,claude,c.hash);
 const applied=n.apply(c.id,claude,c.hash);expect(applied.state).toBe('applied');expect(applied.ledger).toBeTruthy();
 const lines=readFileSync(join(root,'edit-history','ledger.jsonl'),'utf8').trim().split('\n').map(l=>JSON.parse(l));
 const e=lines.find(l=>l.id===applied.ledger)!;
 expect(e).toMatchObject({agent:'gemini',appliedBy:'claude',auditBy:'codex',change:c.id,tool:'argon_change apply'});
 expect(e.files[0].path).toBe(join(project,'code.txt'));
 expect(readFileSync(join(root,'edit-history','blobs',e.files[0].sha256.slice(0,2),e.files[0].sha256),'utf8')).toBe('before');
});
it('a running job keeps its plan after the Codex outage is cleared, even if no fallback was recorded at submit',async()=>{
 const {n,path,claude,create}=fixture(),p=create();n.confirm(p.id,claude,p.hash);
 n.reportUnavailable(claude,'codex','quota','Actual Codex usage limit message');
 const s=new GeminiWebStore(path);clean.push(()=>s.close());
 const job=await new ArgonJobs(s,claude,async m=>m,n).submit('task','Do it',undefined,p.id) as any;
 // A plan attached by an older build carries no codexFallback.
 (n as any).savePlan({...n.plan(p.id,claude),codexFallback:undefined});
 n.clearUnavailable(claude,'codex');
 expect(()=>n.ready(p.id,claude)).toThrow('confirm');          // a NEW submit still needs Codex
 expect(n.jobRoute(s.get(job.id)!.message).title).toBe('Existing project');
});
it('reusing a taskKey for a different objective names the plan and a fresh key',()=>{
 const {n,claude,codex,create}=fixture(),p=create();
 const revise=()=>n.create(claude,codex.sessionContext!.sessionId,'task',{objective:'Revised objective',acceptance:['Exact expected content'],constraints:['No direct writes'],paths:['code.txt']});
 expect(revise).toThrow(`taskKey "task" already belongs to ${p.id}`);
 expect(revise).toThrow('"task-r2"');
});
it('a Claude-only plan submitted during an observed Codex outage stays deliverable after the cooldown lapses',async()=>{
 const {n,path,claude,create}=fixture(),p=create();n.confirm(p.id,claude,p.hash);
 n.reportUnavailable(claude,'codex','quota','Actual Codex usage limit message',Date.now()+60_000);
 const s=new GeminiWebStore(path);clean.push(()=>s.close());
 const job=await new ArgonJobs(s,claude,async m=>m,n).submit('task','Do it',undefined,p.id) as any;
 const msg=s.get(job.id)!.message;expect(msg.expiresAt).toBeGreaterThan(Date.now()+5*3600_000);
 // An hour later: the outage record has lapsed, the job still waits in the queue.
 const later=new NativeWorkflow(path+'.native.sqlite',()=>Date.now()+3_600_000),s2=new GeminiWebStore(path,()=>Date.now()+3_600_000);
 clean.push(()=>{later.close();s2.close();});
 expect(later.unavailable(claude,'codex')).toBeNull();
 expect(later.jobRoute(msg).title).toBe('Existing project');
 expect(later.plan(p.id,claude).codexFallback).toContain('usage limit');
 expect(s2.claim(60_000,job.id)?.state).toBe('leased');
 // Without a submit during the outage, a Claude-only plan still needs Codex.
 const q=create('other');later.confirm(q.id,claude,q.hash);expect(()=>later.ready(q.id,claude)).toThrow('confirm');
});
it('in a project not on the allowlist, a Claude-only plan passes ready/attachJob with codexFallback naming the rule, no outage, and no astra-audit event',()=>{
 const {n,root,claude,create}=fixture();
 writeFileSync(join(root,'codex-policy.json'),JSON.stringify({allowProjects:[join(root,'job-apply-os')]}));
 const p=create('disallowed');
 n.confirm(p.id,claude,p.hash);
 expect(n.unavailable(claude,'codex')).toBeNull();
 const readyPlan=n.ready(p.id,claude);
 expect(readyPlan.codexFallback).toContain('Codex reserved for allowlisted projects by user rule (2026-10-19)');
 const attached=n.attachJob(p.id,claude,'job-disallowed');
 expect(attached.codexFallback).toContain('Codex reserved for allowlisted projects by user rule (2026-10-19)');
 expect(n.unavailable(claude,'codex')).toBeNull();
 expect(n.outbox().some(e=>e.payload.toAgentId==='astra-audit')).toBe(false);
 expect(n.outbox().some(e=>e.payload.toAgentId===claude.agentId)).toBe(true);
});
it('in a project not on the allowlist, Claude can audit with claude-fallback and no outage; in an allowlisted project the existing rule still applies',()=>{
 const {n,root,project,claude,codex,create}=fixture();
 const policyFile=join(root,'codex-policy.json');
 writeFileSync(policyFile,JSON.stringify({allowProjects:[join(root,'job-apply-os')]}));
 const p=create('self-audit');
 n.confirm(p.id,claude,p.hash);
 n.attachJob(p.id,claude,'job-self-audit');
 const c=n.record(p.id,'Proposed replacement',[{path:'code.txt',content:'after'}]);
 expect(n.unavailable(claude,'codex')).toBeNull();
 const audited=n.audit(c.id,claude,c.hash,'accepted',['Verified against source and tests']);
 expect(audited.auditBy).toBe('claude-fallback');
 expect(audited.fallbackEvidence).toContain('Codex reserved for allowlisted projects by user rule (2026-10-19)');
 expect(n.outbox().some(e=>e.payload.toAgentId==='astra-audit')).toBe(false);
 n.approve(c.id,claude,c.hash);
 expect(n.apply(c.id,claude,c.hash).state).toBe('applied');
 expect(readFileSync(join(project,'code.txt'),'utf8')).toBe('after');

 // Now allowlist this project: Codex confirmation and audit are required again unless an outage is recorded.
 writeFileSync(project+'/code.txt','before-2');
 writeFileSync(policyFile,JSON.stringify({allowProjects:[project]}));
 const pAllowed=create('allowed-project');
 n.confirm(pAllowed.id,claude,pAllowed.hash);
 expect(()=>n.ready(pAllowed.id,claude)).toThrow('confirm');
 n.confirm(pAllowed.id,codex,pAllowed.hash);
 n.attachJob(pAllowed.id,claude,'job-allowed');
 const cAllowed=n.record(pAllowed.id,'Second replacement',[{path:'code.txt',content:'after-2'}]);
 expect(()=>n.audit(cAllowed.id,claude,cAllowed.hash,'accepted',['Self review'])).toThrow('Codex');
 expect(n.audit(cAllowed.id,codex,cAllowed.hash,'accepted',['Codex audited']).auditBy).toBe('codex');
 expect(n.outbox().some(e=>e.payload.toAgentId==='astra-audit')).toBe(true);
});
