import {appendFileSync,mkdtempSync,readFileSync,writeFileSync,mkdirSync,rmSync,realpathSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,expect,it,vi} from 'vitest';
import {NativeWorkflow} from '../gemini-web/native-workflow.js';
import {GeminiWebStore} from '../gemini-web/store.js';
import {ArgonJobs} from '../gemini-web/jobs.js';
import {TopChats,writingChatTitle} from '../gemini-web/top-chats.js';
import {sourcePath} from '../gemini-web/session-router.js';
import type {AgentRegistration,ChannelMessage} from '../types/messages.js';
const clean:Array<()=>void>=[];afterEach(()=>{while(clean.length)clean.pop()!();});
it('indexes only new complete ledger rows, scopes rankings, and resumes after reopening',()=>{
 expect(writingChatTitle('[Agent Bridge] Your Claude partner can give you context.\n\nFix ChatGPT routing.')).toBe('Fix ChatGPT routing.');
 expect(writingChatTitle('[Agent Bridge] Your Claude partner can give you context.\n\nClaude (controller) to Codex, at the user\'s direct request. Top priority: fix routing.')).toBe('Top priority: fix routing.');
 expect(writingChatTitle('You are Codex working for Claude (controller).\n\nFix routing.')).toBe('Fix routing.');
 expect(writingChatTitle('[Agent Bridge] Your Claude partner can give you context…')).toBeUndefined();
 expect(writingChatTitle('# AGENTS.md instructions\n<INSTRUCTIONS>')).toBeUndefined();
 expect(writingChatTitle('A useful thread name '.repeat(5))).toHaveLength(60);
 const root=realpathSync(mkdtempSync(join(tmpdir(),'top-chats-'))),project=join(root,'project'),ledger=join(root,'ledger.jsonl');
 mkdirSync(project);clean.push(()=>rmSync(root,{recursive:true,force:true}));
 const row=(session:string,file='src/code.ts')=>JSON.stringify({agent:'claude',session,cwd:project,time:'2026-11-14T06:00:00Z',files:[{path:join(project,file)}]});
 writeFileSync(ledger,[row('first'),row('first'),row('second'),row('third'),row('fourth','docs/readme.md'),row('ignored','dist/app.js'),
   JSON.stringify({agent:'claude',session:'other-project',files:[{path:project+'-other/code.ts'}]}),''].join('\n')+row('second').slice(0,-1));
 let index=new TopChats(root,ledger);
 try{
   expect(index.lookup(project).topChats.map(c=>[c.sessionId,c.edits])).toEqual([['first',2],['fourth',1],['second',1]]);
   expect(index.lookup(project,'src').topChats.map(c=>c.sessionId)).toEqual(['first','second','third']);
   expect(()=>index.lookup(project,'../')).toThrow('inside');
 }finally{index.close();}
 appendFileSync(ledger,'}\n'+row('second')+'\n');index=new TopChats(root,ledger);
 try{
   const top=index.lookup(project).topChats;
   expect(top.map(c=>[c.sessionId,c.edits])).toEqual([['second',3],['first',2],['fourth',1]]);
   expect(index.lookup(project).topChats).toEqual(top);
   writeFileSync(ledger,row('replacement')+'\n');
   expect(index.lookup(project).topChats.map(c=>[c.sessionId,c.edits])).toEqual([['replacement',1]]);
 }finally{index.close();}
});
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
it('reuses exact project context, requires Claude\'s objective confirmation, and rejects other chats',()=>{
 const {n,claude,codex,create}=fixture(),p=create();
 expect(p.writingChats).toEqual({projectFolder:claude.projectPath,metric:'recorded-file-edits',topChats:[]});
 expect(()=>n.ready(p.id,claude)).toThrow('confirm');n.confirm(p.id,claude,p.hash);
 // Claude alone confirms (user rule, 2026-10-20); a Codex confirmation is still accepted but not needed.
 expect(n.ready(p.id,claude).confirmed).toEqual(['claude']);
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
it('only quota outages expire; persistent per-chat tool failures require observed recovery',()=>{
 const {n,claude,codex,path}=fixture();
 expect(()=>n.reportUnavailable(claude,'gemini','quota',' ')).toThrow('evidence');
 expect(()=>n.reportUnavailable(claude,'gemini','quota','limit',Date.now()+90000000)).toThrow('24 hours');
 n.reportUnavailable(claude,'gemini','tools','Native controller absent in this chat');
 expect(n.unavailable(claude,'gemini')).toBeTruthy();expect(n.unavailable(codex,'gemini')).toBeNull();
 n.reportUnavailable(claude,'gemini','quota','Shared account reached limit');expect(n.unavailable(codex,'gemini')?.reason).toBe('quota');
 const future=new NativeWorkflow(path+'.native.sqlite',()=>Date.now()+1800000);
 try{
   expect(future.unavailable(claude,'gemini')?.reason).toBe('tools');
   expect(future.unavailable(codex,'gemini')).toBeNull();
   future.availabilitySweep();expect(future.availabilityStatus().gemini?.reason).toBe('tools');
   future.clearWorkerFaults(claude,'gemini','Observed successful context call');
   expect(future.unavailable(claude,'gemini')).toBeNull();
 }finally{future.close();}
 n.clearUnavailable(claude,'gemini');expect(n.unavailable(claude,'gemini')).toBeNull();
});
it('records every applied change in the shared edit ledger with who changed it and the before-version',()=>{
 const {n,claude,codex,ready,project,root}=fixture(),p=ready();
 const c=n.record(p.id,'Proposed replacement',[{path:'code.txt',content:'after'}]);
 n.audit(c.id,codex,c.hash,'accepted',['Compared original file and replacement']);n.approve(c.id,claude,c.hash);
 const applied=n.apply(c.id,claude,c.hash);expect(applied.state).toBe('applied');expect(applied.ledger).toBeTruthy();
 const lines=readFileSync(join(root,'edit-history','ledger.jsonl'),'utf8').trim().split('\n').map(l=>JSON.parse(l));
 const e=lines.find(l=>l.id===applied.ledger)!;
 expect(e).toMatchObject({agent:'gemini',sessionKind:'binding',chatTitle:'Existing project',appliedBy:'claude',auditBy:'codex',change:c.id,tool:'argon_change apply'});
 expect(e.session).toMatch(/^native-task:[a-f0-9]{64}$/);
 expect(e.files[0].path).toBe(join(project,'code.txt'));
 expect(readFileSync(join(root,'edit-history','blobs',e.files[0].sha256.slice(0,2),e.files[0].sha256),'utf8')).toBe('before');
});
it('a running job keeps its plan after the Codex outage is cleared, even if no fallback was recorded at submit',async()=>{
 const {n,path,claude,create}=fixture(),p=create();n.confirm(p.id,claude,p.hash);
 n.reportUnavailable(claude,'codex','quota','Actual Codex usage limit message');
 const s=new GeminiWebStore(path);clean.push(()=>s.close());
 const job=await new ArgonJobs(s,claude,async m=>m,n).submit('task','Do it',undefined,p.id) as any;
 expect(job.writingChats).toEqual(p.writingChats);
 // A plan attached by an older build carries no codexFallback.
 (n as any).savePlan({...n.plan(p.id,claude),codexFallback:undefined});
 n.clearUnavailable(claude,'codex');
 expect(n.ready(p.id,claude).confirmed).toEqual(['claude']);    // Claude alone confirms (2026-10-20)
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
 // Without a submit during the outage, a Claude-only plan is ready too (Codex no longer confirms).
 const q=create('other');later.confirm(q.id,claude,q.hash);expect(later.ready(q.id,claude).codexFallback).toBeUndefined();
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

 // Now allowlist this project: Claude alone confirms, Codex gets the plan to supervise Gemini, and Codex audits.
 writeFileSync(project+'/code.txt','before-2');
 writeFileSync(policyFile,JSON.stringify({allowProjects:[project]}));
 const pAllowed=create('allowed-project');
 n.confirm(pAllowed.id,claude,pAllowed.hash);
 n.attachJob(pAllowed.id,claude,'job-allowed');
 expect(n.plan(pAllowed.id,claude).codexFallback).toBeUndefined();
 const brief=n.outbox().filter(e=>e.payload.toAgentId==='astra-audit'&&e.payload.content.includes('supervision brief'));
 expect(brief).toHaveLength(1);
 expect(brief[0].payload.content).toContain(`argon_job(action="clarify", id="job-allowed"`);
 expect(brief[0].payload.meta?.targetSession).toBe(codex.sessionContext!.sessionId);
 const cAllowed=n.record(pAllowed.id,'Second replacement',[{path:'code.txt',content:'after-2'}]);
 expect(()=>n.audit(cAllowed.id,claude,cAllowed.hash,'accepted',['Self review'])).toThrow('Codex');
 expect(n.audit(cAllowed.id,codex,cAllowed.hash,'accepted',['Codex audited']).auditBy).toBe('codex');
 expect(n.outbox().some(e=>e.payload.toAgentId==='astra-audit')).toBe(true);
});
it('wakes Codex only for its job brief and audit requests; other events wait in a digest that prefixes the next wakeup',()=>{
 const {n,root,project,claude,codex,create}=fixture();
 writeFileSync(join(root,'codex-policy.json'),JSON.stringify({allowProjects:[project]}));
 const codexRows=()=>n.outbox().filter(e=>e.payload.toAgentId==='astra-audit');
 const p=create('digest');
 n.confirm(p.id,claude,p.hash);
 expect(codexRows()).toHaveLength(0);
 n.notifyPlan(n.plan(p.id,claude),['claude','codex'],'check-in-1','Gemini check-in: reading code.txt',{oversight:true});
 expect(codexRows()).toHaveLength(0);
 expect(n.outbox().some(e=>e.payload.toAgentId===claude.agentId&&e.payload.content.includes('reading code.txt'))).toBe(true);
 n.attachJob(p.id,claude,'job-digest');
 const brief=codexRows();
 expect(brief).toHaveLength(1);
 expect(brief[0].payload.content).toMatch(/^Agent Bridge digest \(recorded without waking you; no action needed for these\): .*objective_created.*Gemini check-in: reading code\.txt.*Then: /);
 expect(brief[0].payload.content).toContain('supervision brief');
 const c=n.record(p.id,'Proposed replacement',[{path:'code.txt',content:'after'}]);
 const audit=codexRows().filter(e=>e.payload.content.includes(c.id));
 expect(audit).toHaveLength(1);
 expect(audit[0].payload.content).not.toContain('objective_created');
 n.audit(c.id,codex,c.hash,'accepted',['Codex audited']);
 n.approve(c.id,claude,c.hash);n.apply(c.id,claude,c.hash);
 expect(codexRows()).toHaveLength(2);
 const next=create('digest-2');n.confirm(next.id,claude,next.hash);n.attachJob(next.id,claude,'job-digest-2');
 const wake=codexRows().at(-1)!.payload.content;
 expect(wake).toContain('claude_approved');expect(wake).toContain('supervision brief');
});
it('lets the paired Codex run a Gemini plan only during an observed Claude quota outage, and never stage or approve work it wrote',()=>{
 const {n,root,project,claude,codex}=fixture(),home=join(root,'codex-home');mkdirSync(home);
 writeFileSync(join(home,'external_agent_session_imports.json'),JSON.stringify({records:[{source_path:sourcePath(claude.sessionContext!,claude.projectPath),imported_thread_id:codex.sessionContext!.sessionId,imported_at:1}]}));
 vi.stubEnv('CODEX_HOME',home);clean.push(()=>vi.unstubAllEnvs());
 const objective={objective:'Improve code',acceptance:['Exact expected content'],constraints:['No direct writes'],paths:['code.txt']};
 expect(()=>n.createFallback(codex,claude,'fallback',objective)).toThrow('active observed Claude quota outage');
 n.reportUnavailable(codex,'claude','quota','User reported Claude out of quota');
 expect(()=>n.createFallback(codex,{...claude,sessionContext:{provider:'claude',sessionId:'33333333-3333-4333-8333-333333333333'}} as AgentRegistration,'fallback',objective)).toThrow('Exact imported Claude registration');
 const p=n.createFallback(codex,claude,'fallback',objective);
 expect(p).toMatchObject({controller:{agentId:'codex-a'},claude:{agentId:'claude-a'},codexSession:codex.sessionContext!.sessionId});expect(p.claudeFallback).toContain('User reported Claude out of quota');
 expect(()=>n.ready(p.id,codex)).toThrow('Exact fallback controller must confirm');
 n.confirm(p.id,codex,p.hash);n.attachJob(p.id,codex,'job-fallback');
 expect(n.outbox().some(e=>String(e.payload.content).includes('supervision brief'))).toBe(false);
 const job={messageId:'job-fallback',fromAgentId:'codex-a',identity:'global',meta:{nativePlanId:p.id}} as unknown as ChannelMessage;
 expect(n.jobPlan(job).id).toBe(p.id);expect(()=>n.jobPlan({...job,fromAgentId:'claude-a'})).toThrow('identity mismatch');
 expect(()=>n.recordLocal(p.id,codex,'Codex wrote this',[{path:'code.txt',content:'mine'}])).toThrow('Codex authored');
 const c=n.record(p.id,'Gemini proposal',[{path:'code.txt',content:'after'}]);
 n.audit(c.id,codex,c.hash,'accepted',['Compared the original file and the replacement; acceptance check passed']);
 expect(n.approve(c.id,codex,c.hash)).toMatchObject({approvedBy:'codex-claude-quota-fallback',approvalEvidence:expect.stringContaining('Claude quota fallback')});
 expect(n.apply(c.id,codex,c.hash).state).toBe('applied');expect(readFileSync(join(project,'code.txt'),'utf8')).toBe('after');
 // Once the outage is cleared, Codex no longer approves; Claude takes the queue back.
 const q=n.createFallback(codex,claude,'fallback-2',{...objective,paths:['code.txt']});n.confirm(q.id,codex,q.hash);n.attachJob(q.id,codex,'job-fallback-2');
 const d=n.record(q.id,'Gemini proposal 2',[{path:'code.txt',content:'again'}]);n.audit(d.id,codex,d.hash,'accepted',['Compared and tested']);
 n.clearUnavailable(codex,'claude');
 expect(()=>n.approve(d.id,codex,d.hash)).toThrow('active observed Claude quota outage');
 expect(n.approve(d.id,claude,d.hash).approvedBy).toBe('claude');
});
it('keeps Codex out of fallback dispatch outside Codex-allowed projects',()=>{
 const {n,root,claude,codex}=fixture();
 writeFileSync(join(root,'codex-policy.json'),JSON.stringify({allowProjects:[join(root,'job-apply-os')]}));
 n.reportUnavailable(codex,'claude','quota','User reported Claude out of quota');
 expect(()=>n.createFallback(codex,claude,'fallback',{objective:'Improve code',acceptance:['Exact'],constraints:[],paths:['code.txt']})).toThrow('restricted to allowed projects');
});
it('rejects a plan whose scope paths do not exist under the project folder, but allows a new file in an existing folder',()=>{
 const {n,claude,codex,project}=fixture(),plan=(paths:string[])=>n.create(claude,codex.sessionContext!.sessionId,'scope',{objective:'Improve code',acceptance:['Exact'],constraints:[],paths});
 expect(()=>plan(['source/src/missing.ts'])).toThrow(`No scope path or its folder exists under ${project}`);
 expect(plan(['new.txt']).base).toEqual({'new.txt':null});
});
it('a title-only rebind succeeds while a plan with a jobId pins the old title, and jobRoute() then returns the new title; a folder change still throws',()=>{
 const {n,claude,ready,project,root}=fixture(),p=ready();
 const jobMessage={messageId:'job',fromAgentId:claude.agentId,identity:'global',meta:{nativePlanId:p.id}} as unknown as ChannelMessage;
 expect(n.jobRoute(jobMessage).title).toBe('Existing project');
 const rebound=n.bind({project,folder:project,title:'Existing project 2',account:'user',status:'active',evidence:'Moved to new chat title'});
 expect(rebound.title).toBe('Existing project 2');
 expect(n.jobRoute(jobMessage).title).toBe('Existing project 2');
 const otherFolder=join(root,'other');mkdirSync(otherFolder);
 expect(()=>n.bind({project,folder:otherFolder,title:'Existing project 2',account:'user',status:'active',evidence:'Folder change'})).toThrow();
 expect(()=>n.bind({project,folder:project,title:'Existing project 2',account:'other-account',status:'active',evidence:'Account change'})).toThrow('Existing jobs pin this route; finish/recover before rebinding');
});
