import {mkdtempSync,mkdirSync,writeFileSync,rmSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,expect,it} from 'vitest';
import {NativeWorkflow} from '../gemini-web/native-workflow.js';
import {GeminiWebStore} from '../gemini-web/store.js';
import {ArgonJobs} from '../gemini-web/jobs.js';
import {deliverNative,observe,type AxNode,type GeminiDriver} from '../gemini-web/native-app.js';
import type {AgentRegistration} from '../types/messages.js';

const clean:Array<()=>void>=[];afterEach(()=>{while(clean.length)clean.pop()!();});
async function fixture(answer=false){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'native-app-'))),project=join(root,'project');mkdirSync(project);writeFileSync(join(project,'code.txt'),'before');
  const path=join(root,'queue'),n=new NativeWorkflow(path+'.native.sqlite'),s=new GeminiWebStore(path);
  const claude={agentId:'claude-a',projectPath:project,identity:'global',sessionContext:{provider:'claude',sessionId:'11111111-1111-4111-8111-111111111111'}} as AgentRegistration;
  const codex={...claude,agentId:'codex-a',sessionContext:{provider:'codex',sessionId:'22222222-2222-4222-8222-222222222222'}} as AgentRegistration;
  n.bind({project,folder:project,title:'Existing project',account:'user',status:'active',evidence:'test'});n.enable();
  clean.push(()=>{s.close();n.close();rmSync(root,{recursive:true,force:true});});
  const jobs=new ArgonJobs(s,claude,async m=>m,n);
  let id:string;
  if(answer){
    id='argon-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    s.enqueue({messageId:id,conversationId:'synthetic-answer',fromAgentId:'agent-gateway',kind:'task_request',content:'Synthetic text request',createdAt:Date.now(),expiresAt:Date.now()+60000,meta:{workflow:'gateway-answer',nativeRoute:n.route(project)}});
  }else{
    const p=n.create(claude,codex.sessionContext!.sessionId,'task',{objective:'Improve code',acceptance:['x'],constraints:[],paths:['code.txt']});
    n.confirm(p.id,claude,p.hash);n.confirm(p.id,codex,p.hash);
    id=(await jobs.submit('native','Make proposal',undefined,p.id) as any).id;
  }
  return {s,n,claude,codex,jobs,project,job:s.get(id)!,target:{title:'Existing project',folder:project}};
}

/** A Gemini window shaped like the real Accessibility tree of the Mac app. */
function fakeGemini(opts:{chats?:string[];chip?:string;model?:string;draft?:string;ignoreSend?:boolean}={}){
  const chats=opts.chats??['Cloud project','Existing project, Ready'];
  const ui={selected:'New chat',composer:opts.draft??'',transcript:[] as string[],restored:undefined as string|undefined,typed:''};
  const tree=():AxNode[]=>{
    const nodes:AxNode[]=[{path:'0',role:'AXWindow',title:`Gemini — ${ui.selected}`},{path:'0/0/0/0/3/0',role:'AXOutline',desc:'Sidebar'}];
    chats.forEach((c,i)=>nodes.push({path:`0/0/0/0/3/0/${i}/0/0`,role:'AXButton',desc:c}));
    nodes.push({path:'0/0/0/2/0',role:'AXScrollArea',desc:'What’s next?'},
      {path:'0/0/0/2/0/0',role:'AXTextArea',title:'What’s next?',help:'Enter your prompt for Gemini. Type @ for connectors, skills and more.',...(ui.composer?{value:ui.composer}:{})},
      {path:'0/0/0/2/1',role:'AXButton',title:'Attach',desc:'Add files and tools (⌘U)'},
      {path:'0/0/0/2/3',role:'AXButton',title:opts.chip??'project',desc:opts.chip??'project'},
      {path:'0/0/0/2/5',role:'AXButton',title:`${opts.model??'Argon'}, Choose model`,desc:'Next model (⇧⌘])'},
      ui.composer?{path:'0/0/0/2/6',role:'AXButton',title:'Send message',desc:'Send message'}:{path:'0/0/0/2/6',role:'AXButton',id:'mic_button',title:'Use microphone (⌘D)',desc:'Use microphone (⌘D)'});
    ui.transcript.forEach((t,i)=>nodes.push({path:`0/0/0/2/7/0/${i}/0/0/0`,role:'AXHeading',title:t}));
    return nodes;
  };
  const send=()=>{if(opts.ignoreSend)return;ui.transcript.push(ui.composer);ui.composer='';};
  const driver:GeminiDriver={
    async activate(){},async tree(){return tree();},
    async press(path){
      const node=tree().find(n=>n.path===path);if(!node)throw Error('path-missing');
      if(path.startsWith('0/0/0/0/3/0/'))ui.selected=(node.desc??'').replace(/, Ready$/,'');
      else if(node.title==='Send message')send();
    },
    async type(_p,_r,text){ui.composer+=text;ui.typed=text;return ui.composer.slice(0,400);},
    async key(name){if(name==='return')send();},
    async frontApp(){return '/Applications/Google Chrome.app';},
    async restore(app){ui.restored=app;},
  };
  return {ui,driver};
}
const fast={settleMs:0,confirmMs:1100};

it('answer jobs use whole-text input and the same native checkpoint protocol, never keystroke typing',async()=>{
  const {s,job,target}=await fixture(true),g=fakeGemini();
  g.driver.setText=async(_p,_r,text)=>{g.ui.composer=text;return text.slice(0,400);};
  g.driver.type=async()=>{throw Error('Keystroke typing must not run');};
  expect((await deliverNative(s,job,target,g.driver,fast)).state).toBe('submitted');
  expect(g.ui.transcript).toHaveLength(1);
  expect(g.ui.transcript[0]).not.toContain('Synthetic text request');
  expect(g.ui.transcript[0]).toContain('files=[]');
  const grant=s.workerGrant(job.id,s.get(job.id)!.token!);
  expect(s.workerContext(job.id,grant.capability).request).toBe('Synthetic text request');
});
it('answer jobs block without a whole-text driver and do not send after request cancellation',async()=>{
  const first=await fixture(true),one=fakeGemini();
  expect((await deliverNative(first.s,first.job,first.target,one.driver,fast)).state).toBe('blocked');
  expect(one.ui.transcript).toHaveLength(0);
  const second=await fixture(true),two=fakeGemini();
  two.driver.setText=async(_p,_r,text)=>{two.ui.composer=text;second.s.endAnswer(second.job.id);return text.slice(0,400);};
  two.driver.clear=async()=>{two.ui.composer='';};
  expect((await deliverNative(second.s,second.job,second.target,two.driver,fast)).state).toBe('blocked');
  expect(two.ui.transcript).toHaveLength(0);expect(two.ui.composer).toBe('');
});

it('types the job-scoped handoff into the exact chat, sends it once and confirms it',async()=>{
  const {s,job,target}=await fixture(),{ui,driver}=fakeGemini();
  const r=await deliverNative(s,job,target,driver,fast);
  expect(r.state).toBe('submitted');expect(s.get(job.id)!.state).toBe('submitted');
  expect(ui.selected).toBe('Existing project');expect(ui.transcript).toHaveLength(1);
  expect(ui.transcript[0].startsWith(`@argon-worker [OAB job ${job.id}]`)).toBe(true);expect(ui.transcript[0]).toContain('argon_worker_context');
  expect(ui.typed).not.toContain(s.get(job.id)!.token);  // controller lease never reaches Gemini
  expect(ui.restored).toBe('/Applications/Google Chrome.app');
});
it('accepts Argon with its thinking level shown ("Argon High")',async()=>{
  const {s,job,target}=await fixture(),g=fakeGemini({model:'Argon High'});
  expect((await deliverNative(s,job,target,g.driver,fast)).state).toBe('submitted');
});
it('blocks without sending when the chat folder or model differs',async()=>{
  for(const ui of [{chip:'other-project'},{model:'Flash'},{model:'Argonaut'}]){
    const {s,job,target}=await fixture(),g=fakeGemini(ui);
    const r=await deliverNative(s,job,target,g.driver,fast);
    expect(r.state).toBe('blocked');expect(s.get(job.id)!.state).toBe('blocked');expect(g.ui.transcript).toHaveLength(0);
  }
});
it('blocks on a missing or ambiguous chat title instead of picking another chat',async()=>{
  for(const chats of [['Cloud project'],['Existing project','Existing project, Ready']]){
    const {s,job,target}=await fixture(),g=fakeGemini({chats});
    const r=await deliverNative(s,job,target,g.driver,fast);
    expect(r.state).toBe('blocked');expect(r.detail).toMatch(/not found|ambiguous/);expect(g.ui.transcript).toHaveLength(0);
  }
});
it('never overwrites an unsent draft: retries later and leaves the job queued',async()=>{
  const {s,job,target}=await fixture(),g=fakeGemini({draft:'my own half-written prompt'});
  const r=await deliverNative(s,job,target,g.driver,fast);
  expect(r.state).toBe('busy');expect(s.get(job.id)!.state).toBe('queued');expect(g.ui.composer).toBe('my own half-written prompt');
});
it('after Send, an unconfirmed submission is blocked as uncertain and never resent',async()=>{
  const {s,job,target}=await fixture(),g=fakeGemini({ignoreSend:true});
  const r=await deliverNative(s,job,target,g.driver,fast);
  expect(r.state).toBe('blocked');expect(s.get(job.id)!.detail).toMatch(/uncertain/);
  expect((await deliverNative(s,job,target,g.driver,fast)).state).not.toBe('submitted');
});
it('chats do not claim a native job while a relay with the native driver is running',async()=>{
  const {s,jobs,job}=await fixture();
  s.markNativeDriver('/Applications/ArgonGeminiDriver.app');
  expect(jobs.claim(job.id)).toMatchObject({relayDelivers:true,state:'queued'});
  s.markNativeDriver(null);
  expect((jobs.claim(job.id) as any).token).toBeTruthy();
});
it('reads the real Gemini composer layout',()=>{
  const o=observe([{path:'0',role:'AXWindow',title:'Gemini — HackathonRU'},{path:'0/0/0/2/0/0',role:'AXTextArea',title:'What’s next?',help:'Enter your prompt for Gemini. Type @ for connectors, skills and more.'},
    {path:'0/0/0/2/2',role:'AXButton',title:'Remove',desc:'Remove this selection'},{path:'0/0/0/2/3',role:'AXButton',title:'HackathonRU',desc:'HackathonRU'},
    {path:'0/0/0/2/4',role:'AXButton',title:'Share screen',desc:'Select screen context options.'},{path:'0/0/0/2/5',role:'AXButton',title:'Argon, Choose model',desc:'Next model (⇧⌘])'},
    {path:'0/0/0/2/6',role:'AXButton',id:'mic_button',title:'Use microphone (⌘D)',desc:'Use microphone (⌘D)'}]);
  expect(o).toMatchObject({windowTitle:'Gemini — HackathonRU',folderChip:'HackathonRU',model:'Argon'});expect(o.send).toBeUndefined();
});
it('reads the folder chip as the real app exposes it (description + help, no title)',()=>{
  const o=observe([{path:'0',role:'AXWindow',title:'Gemini — HackathonRU'},{path:'0/0/0/2/0/0',role:'AXTextArea',desc:'What’s next?',help:'Enter your prompt for Gemini. Type @ for connectors, skills and more.'},
    {path:'0/0/0/2/1',role:'AXButton',desc:'Attach',help:'Add files and tools (⌘U)'},{path:'0/0/0/2/2',role:'AXButton',desc:'Remove',help:'Remove this selection'},
    {path:'0/0/0/2/3',role:'AXButton',desc:'HackathonRU',help:'HackathonRU'},{path:'0/0/0/2/4',role:'AXButton',desc:'Share screen',help:'Select screen context options.'},
    {path:'0/0/0/2/5',role:'AXButton',desc:'Argon, Choose model',help:'Next model (⇧⌘])'},{path:'0/0/0/2/6',role:'AXButton',desc:'Use microphone (⌘D)',id:'mic_button',help:'Use microphone (⌘D)'}]);
  expect(o).toMatchObject({folderChip:'HackathonRU',model:'Argon'});expect(o.composer?.value).toBeUndefined();
});
it('a native job blocked before any handoff does not hold the Gemini app for other jobs',async()=>{
  const {s,n,claude,codex,jobs,job}=await fixture();
  const lease=s.claim(900_000,job.id)!;s.block(job.id,lease.token!,'Blocked before sending: no tool');
  const p=n.create(claude,codex.sessionContext!.sessionId,'second',{objective:'Second task',acceptance:['y'],constraints:[],paths:['code.txt']});
  n.confirm(p.id,claude,p.hash);n.confirm(p.id,codex,p.hash);
  const next=await jobs.submit('second','Second proposal',undefined,p.id) as any;
  expect(s.ready().map(j=>j.id)).toContain(next.id);
});
import {jobLog,sendClarification} from '../gemini-web/native-app.js';
const thinkingNodes=(id:string,running:boolean):AxNode[]=>[
  {path:'0',role:'AXWindow',title:'Gemini — Existing project'},
  {path:'0/0/0/2/7/0/1/0/0/0',role:'AXHeading',id:'userMessage.expandButton',title:`[OAB job ${id}] Use the connected Argon Worker local MCP.`},
  {path:'0/0/0/2/7/0/2/0/0/0',role:'AXButton',title:'Thinking it through',desc:'Collapsed'},
  {path:'0/0/0/2/7/0/2/0/0/1/0',role:'AXStaticText',value:'I\'ve clarified the script\'s ability to locate its dependencies.'},
  {path:'0/0/0/2/7/0/2/0/0/2/0',role:'AXStaticText',value:'Viewing file'},
  {path:'0/0/0/2/7/0/3/0/0/0',role:'AXStaticText',value:'info'},
  {path:'0/0/0/2/7/0/3/0/0/1',role:'AXTextArea',value:'View backups of your connected folders for this task. Backups are deleted when you follow up on a task, or after 24 hours.'},
  ...(running?[{path:'0/0/0/2/6',role:'AXButton',desc:'Stop response'} as AxNode]:[])];
it('reads Gemini\'s visible thinking for one job, its running state and direct folder writes',()=>{
  const log=jobLog(thinkingNodes('job-1',true),'[OAB job job-1]')!;
  expect(log.lines).toEqual(['I\'ve clarified the script\'s ability to locate its dependencies.','Viewing file']);
  expect(log).toMatchObject({running:true,writesFolder:true});
  expect(jobLog(thinkingNodes('job-1',false),'[OAB job job-1]')!.running).toBe(false);
  expect(jobLog(thinkingNodes('job-1',true),'[OAB job other]')).toBeUndefined();
});
it('check-ins: only accepted running jobs are due; new lines are reported once; idle is tracked; stopped never becomes done',async()=>{
  const {s,job,target}=await fixture(),{driver}=fakeGemini();
  expect((await deliverNative(s,job,target,driver,fast)).state).toBe('submitted');
  expect(s.oversightDue(300_000)).toHaveLength(0);               // Gemini has not accepted the handoff yet
  (s as any).db.prepare('UPDATE native_worker_access SET accepted=1 WHERE job_id=?').run(job.id);
  expect(s.oversightDue(300_000).map(j=>j.id)).toEqual([job.id]);
  expect(s.recordOversight(job.id,{lines:['a','b'],running:true,writesFolder:false})).toEqual(['a','b']);
  expect(s.recordOversight(job.id,{lines:['a','b','c'],running:true,writesFolder:false})).toEqual(['c']);
  expect(s.oversightDue(300_000)).toHaveLength(0);               // read just now
  expect(s.idleSince(job.id)).toBeNull();
  s.recordOversight(job.id,{lines:['a','b','c'],running:false,writesFolder:false});
  const idle=s.idleSince(job.id);expect(idle).not.toBeNull();
  s.recordOversight(job.id,{lines:['a','b','c'],running:false,writesFolder:false});expect(s.idleSince(job.id)).toBe(idle);
  s.blockStopped(job.id,'Gemini stopped without submitting a result');
  expect(s.get(job.id)!.state).toBe('blocked');
  const notice=s.outbox().find(o=>o.payload.meta?.blocked);
  expect(notice?.payload).toMatchObject({kind:'error',toAgentId:'claude-a'});expect(notice?.payload.content).toMatch(/BLOCKED, not done/);
});
it('clarifications: only for a running native job; typed into the exact chat with the author',async()=>{
  const {s,job,target}=await fixture(),g=fakeGemini();
  expect(()=>s.addClarification(job.id,'Codex','Use the worktree file')).toThrow('working on');
  await deliverNative(s,job,target,g.driver,fast);
  const c=s.addClarification(job.id,'Codex','Do not edit files directly; only read scripts/build_release.py');
  expect(s.pendingClarifications().map(x=>x.id)).toEqual([c.id]);
  const r=await sendClarification(g.driver,target,job.id,'Codex','Do not edit files directly; only read scripts/build_release.py',fast);
  expect(r.state).toBe('sent');
  expect(g.ui.transcript.at(-1)).toBe(`@argon-worker [OAB job ${job.id} · clarification from Codex] Do not edit files directly; only read scripts/build_release.py`);
  s.markClarification(c.id,'sent');expect(s.pendingClarifications()).toHaveLength(0);
  expect(s.oversight(job.id).clarifications).toHaveLength(1);
});
it('clarifications wait while Gemini generates, replace only the bridge\'s own unsent text, and never a user draft',async()=>{
  const {s,job,target}=await fixture(),g=fakeGemini();
  await deliverNative(s,job,target,g.driver,fast);
  const tree=g.driver.tree;let busy=true;
  g.driver.tree=async()=>[...await tree(),...(busy?[{path:'0/0/0/2/9',role:'AXButton',desc:'Stop response'} as AxNode]:[])];
  const before=g.ui.transcript.length;
  expect(await sendClarification(g.driver,target,job.id,'Claude','Only touch code.txt',fast)).toMatchObject({state:'waiting'});
  expect(g.ui.transcript).toHaveLength(before);expect(g.ui.composer).toBe('');
  busy=false;g.driver.clear=async()=>{g.ui.composer='';};
  // Left over from an earlier attempt for this same job: cleared and replaced.
  g.ui.composer=`@argon-worker [OAB job ${job.id} · clarification from Claude] older text`;
  expect((await sendClarification(g.driver,target,job.id,'Claude','Only touch code.txt',{...fast,jobOver:()=>false})).state).toBe('sent');
  expect(g.ui.transcript.at(-1)).toBe(`@argon-worker [OAB job ${job.id} · clarification from Claude] Only touch code.txt`);
  // A finished job's leftover is ours too; the user's own text never is.
  g.ui.composer='@argon-worker [OAB job argon-0123456789abcdef0123] stale';
  expect((await sendClarification(g.driver,target,job.id,'Codex','Second note',{...fast,jobOver:id=>id==='argon-0123456789abcdef0123'})).state).toBe('sent');
  g.ui.composer='my own half-written question';
  expect(await sendClarification(g.driver,target,job.id,'Codex','Third note',{...fast,jobOver:()=>true})).toMatchObject({state:'retry',detail:expect.stringContaining('unsent draft')});
  expect(g.ui.composer).toBe('my own half-written question');
});
it('a lease that expires after submission blocks the job and tells the Claude chat it is not done',async()=>{
  const {s,job,target}=await fixture(),{driver}=fakeGemini();
  await deliverNative(s,job,target,driver,fast);
  (s as any).db.prepare('UPDATE web_jobs SET lease_until=1 WHERE id=?').run(job.id);
  s.ready();
  expect(s.get(job.id)!.state).toBe('blocked');
  expect(s.outbox().some(o=>o.payload.meta?.blocked&&/not done/.test(o.payload.content))).toBe(true);
});
it('a hidden sidebar: presses only its own toggle and delivers; without a toggle the job waits (busy), never a counted failure',async()=>{
  const hide=(g:ReturnType<typeof fakeGemini>,toggle?:string)=>{
    let shown=false;const pressed:string[]=[];const tree=g.driver.tree,press=g.driver.press;
    g.driver.tree=async()=>shown?tree():[...(await tree()).filter(n=>!n.path.startsWith('0/0/0/0/3/0')),
      ...(toggle?[{path:'0/0/0/0/1',role:'AXButton',desc:toggle} as AxNode]:[]),{path:'0/0/0/0/2',role:'AXButton',desc:'New chat'} as AxNode];
    g.driver.press=async(path,role,name)=>{pressed.push(path);if(path==='0/0/0/0/1'){shown=true;return;}return press(path,role,name);};
    return pressed;
  };
  {const {s,job,target}=await fixture(),g=fakeGemini(),pressed=hide(g,'Show sidebar');
    expect((await deliverNative(s,job,target,g.driver,fast)).state).toBe('submitted');
    expect(pressed[0]).toBe('0/0/0/0/1');expect(pressed.filter(p=>p==='0/0/0/0/1')).toHaveLength(1);}
  {const {s,job,target}=await fixture(),g=fakeGemini(),pressed=hide(g);
    const r=await deliverNative(s,job,target,g.driver,fast);
    expect(r.state).toBe('busy');expect(r.detail).toContain('widen the Gemini window');
    expect(s.get(job.id)!.state).toBe('queued');expect(pressed).toEqual([]);
    expect(await sendClarification(g.driver,target,job.id,'Claude','note',fast)).toMatchObject({state:'waiting'});}
});
it('waits instead of typing over a chat where Gemini is still generating',async()=>{
  const {s,job,target}=await fixture(),g=fakeGemini();
  const tree=g.driver.tree;g.driver.tree=async()=>[...await tree(),{path:'0/0/0/2/9',role:'AXButton',desc:'Stop response'}];
  const r=await deliverNative(s,job,target,g.driver,fast);
  expect(r.state).toBe('busy');expect(s.get(job.id)!.state).toBe('queued');expect(g.ui.transcript).toHaveLength(0);
});
it('a blocked job that Gemini had accepted no longer holds its chat for the next job',async()=>{
  const {s,n,claude,codex,jobs,job,target}=await fixture(),{driver}=fakeGemini();
  await deliverNative(s,job,target,driver,fast);
  (s as any).db.prepare('UPDATE native_worker_access SET accepted=1 WHERE job_id=?').run(job.id);
  s.blockStopped(job.id,'Stopped by the user');
  const p=n.create(claude,codex.sessionContext!.sessionId,'again',{objective:'Again',acceptance:['z'],constraints:[],paths:['code.txt']});
  n.confirm(p.id,claude,p.hash);n.confirm(p.id,codex,p.hash);
  const next=await jobs.submit('again','Retry',undefined,p.id) as any;
  expect(s.ready().map(j=>j.id)).toContain(next.id);
});
it('after a user Stop: clears only its own stale handoff draft, ignores the Expand/Submit buttons, then delivers',async()=>{
  const {s,n,claude,codex,jobs,job,target}=await fixture(),g=fakeGemini();
  await deliverNative(s,job,target,g.driver,fast);s.blockStopped(job.id,'Stopped by the user');
  const p=n.create(claude,codex.sessionContext!.sessionId,'again',{objective:'Again',acceptance:['z'],constraints:[],paths:['code.txt']});
  n.confirm(p.id,claude,p.hash);n.confirm(p.id,codex,p.hash);
  const next=s.get((await jobs.submit('again','Retry',undefined,p.id) as any).id)!;
  g.ui.composer=`@argon-worker [OAB job ${job.id}] Use the connected Argon Worker local MCP.`;     // Gemini restored the old prompt
  const tree=g.driver.tree;g.driver.tree=async()=>{const t=await tree();return g.ui.composer?[...t,
    {path:'0/0/0/2/7',role:'AXButton',desc:'Expand text',id:'expand_button'},{path:'0/0/0/2/8',role:'AXButton',desc:'Submit',id:'send_button'}]:t;};
  g.driver.clear=async()=>{g.ui.composer='';};
  const r=await deliverNative(s,next,target,g.driver,fast);
  expect(r.state).toBe('submitted');expect(g.ui.transcript.at(-1)).toContain(`[OAB job ${next.id}]`);
});
it('never clears a draft the user wrote',async()=>{
  const {s,job,target}=await fixture(),g=fakeGemini({draft:'my own notes'});let cleared=false;g.driver.clear=async()=>{cleared=true;};
  expect((await deliverNative(s,job,target,g.driver,fast)).state).toBe('busy');expect(cleared).toBe(false);
});
import {IdleGate} from '../gemini-web/native-app.js';
it('waits for the user to be idle before bringing Gemini forward, but never forever',async()=>{
  let idle=2,now=0;const gate=new IdleGate(async()=>idle,()=>now);
  expect(await gate.ready('deliver:x',15,180_000)).toBe(false);   // user is typing
  now=60_000;expect(await gate.ready('deliver:x',15,180_000)).toBe(false);
  idle=20;expect(await gate.ready('deliver:x',15,180_000)).toBe(true); // idle now
  idle=1;now=100_000;expect(await gate.ready('deliver:y',15,180_000)).toBe(false);
  now=100_000+180_000;expect(await gate.ready('deliver:y',15,180_000)).toBe(true); // waited long enough
});
import {userAway,readJobLog,ScreenInUse} from '../gemini-web/native-app.js';
it('the user is away only after the idle threshold and while nothing keeps the display awake',async()=>{
  const none='Assertion status system-wide:\n   PreventUserIdleDisplaySleep    0\n   PreventSystemSleep             0\n';
  const video='Assertion status system-wide:\n   PreventUserIdleDisplaySleep    1\nListed by owning process:\n   pid 1(Google Chrome): PreventUserIdleDisplaySleep named: "Video Wake Lock"\n';
  expect(await userAway(180,async()=>30,async()=>none)).toBe(false);     // typing/clicking
  expect(await userAway(180,async()=>200,async()=>none)).toBe(true);
  expect(await userAway(180,async()=>200,async()=>video)).toBe(false);   // watching a video
  expect(await userAway(180,async()=>200,async()=>{throw Error('pmset');})).toBe(true);
});
it('while the user is at the computer, no operation brings Gemini forward: delivery and clarification wait, nothing is claimed or typed',async()=>{
  const {s,job,target}=await fixture(),g=fakeGemini();
  const pressed:string[]=[];
  const guarded:GeminiDriver={...g.driver,
    async activate(){throw new ScreenInUse('user is at the computer');},
    async tree(){pressed.push('tree');return g.driver.tree();},
  };
  expect(await deliverNative(s,job,target,guarded,fast)).toMatchObject({state:'waiting'});
  expect(s.get(job.id)!.state).toBe('queued');expect(s.get(job.id)!.token).toBeFalsy();
  expect(pressed).toEqual([]);expect(g.ui.transcript).toHaveLength(0);
  expect(g.ui.restored).toBe('/Applications/Google Chrome.app');
  // Once the user steps away it delivers normally.
  await deliverNative(s,job,target,g.driver,fast);
  expect((await sendClarification(guarded,target,job.id,'Claude','Only touch code.txt',fast)).state).toBe('waiting');
  expect(g.ui.transcript).toHaveLength(1);
  await expect(readJobLog(guarded,target,job.id,0)).rejects.toBeInstanceOf(ScreenInUse);
  expect(pressed).toEqual([]);
});
