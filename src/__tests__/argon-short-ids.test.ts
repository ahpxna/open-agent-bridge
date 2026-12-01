import {mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, expect, it} from 'vitest';
import {ArgonJobs} from '../gemini-web/jobs.js';
import {NativeWorkflow} from '../gemini-web/native-workflow.js';
import {jobVisible, resolveId} from '../gemini-web/short-ids.js';
import {GeminiWebStore} from '../gemini-web/store.js';
import type {AgentRegistration} from '../types/messages.js';

const clean:Array<()=>void>=[];
afterEach(()=>{while(clean.length)clean.pop()!();});

it('resolves a unique 8+ hex prefix, keeps full or other ids, and refuses an ambiguous prefix',()=>{
  const ids=['plan-27315264aa','plan-27315264bb','plan-0a131c2d6c','argon-37872b409d'];
  expect(resolveId('argon-37872b40',()=>ids)).toBe('argon-37872b409d');
  expect(resolveId('plan-0A131C2D',()=>ids)).toBe('plan-0a131c2d6c');
  expect(()=>resolveId('plan-27315264',()=>ids)).toThrow('Ambiguous id prefix plan-27315264 (2 matches); use the full id');
  expect(resolveId('plan-2731526',()=>ids)).toBe('plan-2731526');          // fewer than 8 hex: untouched
  expect(resolveId('plan-ffffffff',()=>ids)).toBe('plan-ffffffff');        // no match: caller's not-found error
  const full='plan-'+'a'.repeat(64);expect(resolveId(full,()=>[full+'x'])).toBe(full);
  expect(resolveId('argon-37872b40',()=>ids,()=>false)).toBe('argon-37872b40'); // not visible to this chat
});

it('a chat resolves only its own plans and jobs, never another chat\'s',async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'oab-short-'))),project=join(root,'project');mkdirSync(project);writeFileSync(join(project,'code.txt'),'before');
  const path=join(root,'queue'),n=new NativeWorkflow(path+'.native.sqlite'),s=new GeminiWebStore(path);
  clean.push(()=>{n.close();s.close();rmSync(root,{recursive:true,force:true});});
  const claude={agentId:'claude-a',projectPath:project,identity:'global',sessionContext:{provider:'claude',sessionId:'11111111-1111-4111-8111-111111111111'}} as AgentRegistration;
  const codex={...claude,agentId:'codex-a',sessionContext:{provider:'codex',sessionId:'22222222-2222-4222-8222-222222222222'}} as AgentRegistration;
  const other={...claude,agentId:'claude-b',sessionContext:{provider:'claude',sessionId:'33333333-3333-4333-8333-333333333333'}} as AgentRegistration;
  n.bind({project,folder:project,title:'Existing project',account:'user',status:'active',evidence:'Exact title and folder observed'});n.enable();
  const p=n.create(claude,codex.sessionContext!.sessionId,'task',{objective:'Improve code',acceptance:['done'],constraints:[],paths:['code.txt']});
  n.confirm(p.id,claude,p.hash);n.confirm(p.id,codex,p.hash);
  const job=await new ArgonJobs(s,claude,async m=>m,n).submit('task','Do it',undefined,p.id) as {id:string};
  const short=(id:string)=>id.slice(0,id.indexOf('-')+9);
  const plansOf=(a:AgentRegistration)=>()=>n.plans(a).map(x=>x.id);
  expect(resolveId(short(p.id),plansOf(claude))).toBe(p.id);
  expect(resolveId(short(p.id),plansOf(codex))).toBe(p.id);                // the paired Codex sees the plan
  expect(resolveId(short(p.id),plansOf(other))).toBe(short(p.id));         // another chat does not
  const jobs=()=>s.list().map(x=>x.id);
  expect(resolveId(short(job.id),jobs,id=>jobVisible(s,n,claude,id))).toBe(job.id);
  expect(resolveId(short(job.id),jobs,id=>jobVisible(s,n,codex,id))).toBe(job.id);
  expect(resolveId(short(job.id),jobs,id=>jobVisible(s,n,other,id))).toBe(short(job.id));
});
