import {mkdtempSync,mkdirSync,writeFileSync,rmSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,expect,it} from 'vitest';
import {collectProjectRules} from '../gemini-web/project-rules.js';
import {NativeWorkflow} from '../gemini-web/native-workflow.js';
import type {AgentRegistration} from '../types/messages.js';

const clean:Array<()=>void>=[];afterEach(()=>{while(clean.length)clean.pop()!();delete process.env.OAB_RULES_HOME;});
function world(){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'rules-'))),home=join(root,'home'),project=join(root,'proj'),worktree=join(project,'.claude','worktrees','wt');
  mkdirSync(worktree,{recursive:true});clean.push(()=>rmSync(root,{recursive:true,force:true}));
  const esc=(p:string)=>p.replace(/[^a-zA-Z0-9]/g,'-');
  const memory=(dir:string,name:string,type:string,body:string)=>{const d=join(home,'.claude','projects',esc(dir),'memory');mkdirSync(d,{recursive:true});
    writeFileSync(join(d,name),`---\nname: ${name}\ndescription: x\nmetadata:\n  type: ${type}\n---\n\n${body}\n`);writeFileSync(join(d,'MEMORY.md'),'- index');};
  return {root,home,project,worktree,memory};
}
it('gathers this project\'s instruction files, Claude-saved feedback rules (incl. worktrees) and account rules, once each',()=>{
  const w=world();
  writeFileSync(join(w.project,'AGENTS.md'),'Use pnpm, never npm.');
  writeFileSync(join(w.worktree,'CLAUDE.md'),'Run the pipeline entrypoints; never hand-drive the browser.');
  w.memory(w.project,'pipeline.md','feedback','Claude may only change code; the pipeline does every step.');
  w.memory(w.worktree,'pipeline-copy.md','feedback','Claude may only change code; the pipeline does every step.');   // same text in a worktree
  w.memory(w.project,'facts.md','project','Deadline is Friday.');                                                      // not a rule
  w.memory(join(w.root,'other'),'other.md','feedback','OTHER PROJECT RULE');                                           // another project
  mkdirSync(join(w.home,'.claude'),{recursive:true});mkdirSync(join(w.home,'.codex'),{recursive:true});
  writeFileSync(join(w.home,'.claude','CLAUDE.md'),'# Mine\nReply in Vietnamese.\n<!-- argon-team:managed:start -->\nBRIDGE MECHANICS\n<!-- argon-team:managed:end -->\n');
  writeFileSync(join(w.home,'.codex','AGENTS.md'),'Keep diffs small.');
  const rules=collectProjectRules(w.project,w.worktree,w.home);
  const text=rules.map(r=>r.content).join('\n');
  expect(text).toContain('Use pnpm, never npm.');
  expect(text).toContain('never hand-drive the browser');
  expect(text.match(/the pipeline does every step/g)).toHaveLength(1);
  expect(text).toContain('Reply in Vietnamese.');expect(text).toContain('Keep diffs small.');
  expect(text).not.toContain('Deadline is Friday');expect(text).not.toContain('OTHER PROJECT RULE');expect(text).not.toContain('BRIDGE MECHANICS');
  expect(rules.every(r=>/^[0-9a-f]{64}$/.test(r.sha256))).toBe(true);
});
it('plans carry the shared rules into their hash and Gemini\'s worker context',()=>{
  const w=world();process.env.OAB_RULES_HOME=w.home;
  w.memory(w.project,'rule.md','feedback','Only post commands that run as written.');
  writeFileSync(join(w.project,'code.txt'),'before');
  const n=new NativeWorkflow(join(w.root,'queue.native.sqlite'));clean.push(()=>n.close());
  n.bind({project:w.project,folder:w.project,title:'Proj',account:'user',status:'active',evidence:'test'});n.enable();
  const claude={agentId:'claude-a',projectPath:w.project,identity:'global',sessionContext:{provider:'claude',sessionId:'11111111-1111-4111-8111-111111111111'}} as AgentRegistration;
  const codex={...claude,agentId:'codex-a',sessionContext:{provider:'codex',sessionId:'22222222-2222-4222-8222-222222222222'}} as AgentRegistration;
  const p=n.create(claude,codex.sessionContext!.sessionId,'task',{objective:'Improve',acceptance:['x'],constraints:[],paths:['code.txt']});
  expect(p.rules?.map(r=>r.content).join()).toContain('Only post commands that run as written.');
  // Changing a rule changes the hash: a stale confirmation cannot cover new rules.
  w.memory(w.project,'rule.md','feedback','Only post commands that run as written. And never use placeholders.');
  expect(()=>n.create(claude,codex.sessionContext!.sessionId,'task',{objective:'Improve',acceptance:['x'],constraints:[],paths:['code.txt']})).toThrow('changed');
  n.confirm(p.id,claude,p.hash);n.confirm(p.id,codex,p.hash);n.attachJob(p.id,claude,'job');
  const ctx=n.workerContext({messageId:'job',conversationId:'c',fromAgentId:'claude-a',toAgentId:'gemini-web-argon',kind:'task_request',content:'x',meta:{nativePlanId:p.id,nativeRoute:p.route}} as any);
  expect(ctx.projectRules.map((r:any)=>r.content).join()).toContain('Only post commands that run as written.');
  expect(ctx.rulesNote).toMatch(/standing rules/);
});
