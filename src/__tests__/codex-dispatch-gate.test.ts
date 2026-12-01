import {chmodSync,existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {execFileSync,spawn} from 'node:child_process';
import {describe,it,expect,vi} from 'vitest';
import {AstraDispatcher,CodexBusy,DeliveryJournal,TRACKER_AGENT_ID} from '../gemini-web/dispatcher.js';
import {TRACKER_BATCH_MS} from '../client/channel-client-runtime.js';
import {SessionRouter} from '../gemini-web/session-router.js';
import {NativeWorkflow} from '../gemini-web/native-workflow.js';
import {GeminiWebStore} from '../gemini-web/store.js';
import {CodexResumeQueue} from '../gemini-web/codex-run.js';
import type {AgentRegistration,ChannelMessage} from '../types/messages.js';

const liveDaemon=vi.hoisted(()=>vi.fn(async()=>false));
vi.mock('../client/codex-daemon-socket.js',()=>({deliverViaCodexDaemon:liveDaemon}));
vi.mock('node:child_process',async importOriginal=>{
  const actual=await importOriginal<typeof import('node:child_process')>();
  return {...actual,execFileSync:vi.fn(actual.execFileSync)};
});

function makeHarness(){
  const dir=mkdtempSync(join(tmpdir(),'oab-gate-'));
  vi.stubEnv('CODEX_HOME',join(dir,'codex'));
  const sessions=new Map<string,string>();
  let createCount=0;
  const api={
    async read(id:string){return {id,cwd:sessions.get(id)??'/project'};},
    async create(cwd:string){createCount++;const id=randomUUID();sessions.set(id,cwd);return id;},
    async name(){},
  };
  const router=new SessionRouter(join(dir,'routes.sqlite'),api,()=>[]);
  const journal=new DeliveryJournal(join(dir,'dispatch.sqlite'));
  const claude:AgentRegistration={
    agentId:'claude-a',name:'Claude A',url:'',wsUrl:'',port:0,
    entryType:'client',identity:'global',projectPath:'/project',projectName:'Project',projectType:'ts',registeredAt:1,
    clientInfo:{clientName:'claude-code',clientVersion:'test'},
    sessionContext:{provider:'claude',sessionId:'11111111-1111-4111-8111-111111111111'},
    card:{name:'Claude',description:'',url:'',version:'0.1.0',protocolVersion:'0.3.0',capabilities:{streaming:false,pushNotifications:false,stateTransitionHistory:false},defaultInputModes:['text'],defaultOutputModes:['text'],skills:[]},
  };
  const clients:AgentRegistration[]=[claude];
  const offline:AgentRegistration[]=[];
  const snapshots:Array<{conversationId:string;messages:ChannelMessage[];acknowledgements:any[]}>=[
    {conversationId:'conv-a',messages:[],acknowledgements:[]},
  ];
  const notices:ChannelMessage[]=[];
  const acks:any[]=[];
  const start=async()=>{
    liveDaemon.mockReset();liveDaemon.mockResolvedValue(false);
    vi.stubGlobal('fetch',vi.fn(async(input:string|URL|Request,init?:RequestInit)=>{
      const path=new URL(String(input)).pathname;let body:unknown={};
      if(path==='/agents')body=init?.method==='POST'?{}:clients;
      else if(path==='/clients/offline')body=offline;
      else if(path==='/channel/conversations')body=snapshots;
      else if(path.startsWith('/channel/conversations/'))body=snapshots.find(s=>s.conversationId===path.split('/').at(-1));
      else if(path==='/channel/acks'){
      const a=JSON.parse(String(init?.body));
      acks.push(a);
      snapshots.find(s=>s.conversationId===a.conversationId)?.acknowledgements.push(a);
      }else if(path==='/channel/messages'){
        const m=JSON.parse(String(init?.body)) as ChannelMessage;notices.push(m);body=m;
      }else return new Response('{}',{status:404});
      return new Response(JSON.stringify(body),{headers:{'Content-Type':'application/json'}});
    }));
    return 'http://127.0.0.1:1';
  };
  const close=async()=>{
    journal.close();router.close();
    rmSync(dir,{recursive:true,force:true});
    vi.unstubAllEnvs();vi.unstubAllGlobals();
  };
  return {dir,router,journal,claude,clients,offline,sessions,snapshots,notices,acks,created:()=>createCount,start,close};
}

describe('codex dispatch gate',()=>{
  it.each(['matching','other thread','other identity','unhealthy'] as const)('uses the live daemon only for a %s Codex client, never a same-folder substitute',async(match)=>{
    const h=makeHarness();
    try{
      const registryUrl=await h.start(),thread=await h.router.route(h.claude,'conv-a'),other=randomUUID();
      h.clients.push(Object.assign({...h.claude,agentId:'codex-live',clientInfo:{clientName:'codex-mcp-client',clientVersion:'0.162.1'},identity:match==='other identity'?'private':'global',
        sessionContext:{provider:'codex' as const,sessionId:match==='other thread'?other:thread}},{healthy:match!=='unhealthy'}));
      liveDaemon.mockResolvedValue(true);
      let attempts=0;const deliver=async(t:string)=>{attempts++;throw new CodexBusy(t);};
      const statePath=join(h.dir,'state'),q=new CodexResumeQueue(statePath);
      const resume={thread,cwd:'/project',home:join(h.dir,'codex'),binary:'unused',args:['exec','resume',thread,'-'],env:{OAB_CODEX_PROGRESS:'/project/progress.md'},due:Date.now()+60_000,identity:'global',reason:'quota'};
      const continuation=q.enqueue(resume),independent=q.enqueue({...resume,start:{prompt:'separately queued task'}});
      expect(q.continuations(thread)).toEqual([]);
      const scope={home:resume.home,identity:resume.identity,cwd:resume.cwd};
      expect(q.continuations(thread,scope).map(row=>row.id)).toEqual([continuation]);
      q.close();
      const options={registryUrl,codexBinary:'unused',instructionsPath:join(h.dir,'guide'),statePath,bridgeHolds:()=>false};
      h.snapshots[0].messages.push({fromAgentId:'claude-a',toAgentId:'astra-audit',conversationId:'conv-a',messageId:'live',kind:'task_request',content:'live audit',createdAt:1});
      await new AstraDispatcher(h.journal,h.router,options,deliver).tick();
      await new AstraDispatcher(h.journal,h.router,options,deliver).tick();
      if(match==='matching'){
        expect(liveDaemon).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('THIS existing chat'),expect.objectContaining({threadId:thread,cwd:'/project',rejectAmbiguous:true}));expect(attempts).toBe(1);
        expect(h.journal.state('astra:live')).toBe('accepted');expect(h.notices).toHaveLength(0);
        expect(liveDaemon).toHaveBeenCalledWith(expect.stringContaining('/project/progress.md'),expect.anything());
        expect(h.acks).toContainEqual(expect.objectContaining({messageId:'live',state:'delivered_to_bridge'}));
      }else{expect(liveDaemon).not.toHaveBeenCalled();expect(h.journal.has('astra:live')).toBe(false);expect(h.notices).toHaveLength(1);}
      const saved=new CodexResumeQueue(statePath);
      try{
        expect(saved.list().find(r=>r.id===continuation)?.state).toBe(match==='matching'?'superseded':'pending');
        expect(saved.list().find(r=>r.id===independent)?.state).toBe('pending');
      }finally{saved.close();}
      expect(h.created()).toBe(1);
    }finally{await h.close();}
  });

  it('bounds bridge holds by process liveness, process identity and run age; stale meta does not block delivery',async()=>{
    const h=makeHarness(),child=spawn(process.execPath,['-e',"process.title='codex-hold-test';console.log('ready');setInterval(()=>{},1000)"],{stdio:['ignore','pipe','ignore']});
    try{
      await new Promise<void>(r=>child.stdout!.once('data',()=>r()));
      // Process liveness is real; isolate ps, which is forbidden by some sandboxes.
      vi.mocked(execFileSync).mockImplementation(((_file:string,args:string[])=>args.at(-1)===String(child.pid)?'codex-hold-test':'vitest') as typeof execFileSync);
      const registryUrl=await h.start(),thread=await h.router.route(h.claude,'conv-a'),runs=join(h.dir,'astra-runs');mkdirSync(runs);
      let calls=0;const d=new AstraDispatcher(h.journal,h.router,{registryUrl,codexBinary:'unused',instructionsPath:join(h.dir,'guide')},async()=>{calls++;});
      const meta=join(runs,'run.meta.json');
      const check=(pid:number,startedAt?:number)=>{writeFileSync(meta,JSON.stringify({thread:thread.slice(0,8),pid,startedAt}));return (d as any).bridgeHolds(thread);};
      expect(check(child.pid!,Date.now())).toBe(true);
      expect(check(2147483647,Date.now())).toBe(false);
      expect(check(process.pid,Date.now())).toBe(false);
      expect(check(child.pid!)).toBe(false);
      expect(check(child.pid!,Date.now()+60_000)).toBe(false);
      expect(check(child.pid!,Date.now()-6*3600_000)).toBe(false);
      h.snapshots[0].messages.push({fromAgentId:'claude-a',toAgentId:'astra-audit',conversationId:'conv-a',messageId:'stale',kind:'task_request',content:'deliver past stale metadata',createdAt:1});
      await d.tick();expect(calls).toBe(1);expect(h.journal.state('astra:stale')).toBe('accepted');
    }finally{vi.mocked(execFileSync).mockRestore();child.kill();await new Promise<void>(r=>child.once('exit',()=>r()));await h.close();}
  });

  it.each(['refused','uncertain'] as const)('retains a %s live daemon delivery without acknowledging or substituting a thread',async(outcome)=>{
    const h=makeHarness();
    try{
      const registryUrl=await h.start(),thread=await h.router.route(h.claude,'conv-a');
      h.clients.push({...h.claude,agentId:'codex-live',clientInfo:{clientName:'codex-mcp-client',clientVersion:'test'},sessionContext:{provider:'codex',sessionId:thread}});
      if(outcome==='uncertain')liveDaemon.mockRejectedValue(Error('turn/start acceptance is uncertain'));
      const statePath=join(h.dir,'state'),q=new CodexResumeQueue(statePath);
      q.enqueue({thread,cwd:'/project',home:join(h.dir,'codex'),binary:'unused',args:['exec','resume',thread,'-'],env:{},due:Date.now(),identity:'global',reason:'quota'});q.close();
      let attempts=0;const d=new AstraDispatcher(h.journal,h.router,{registryUrl,codexBinary:'unused',instructionsPath:join(h.dir,'guide'),statePath,bridgeHolds:()=>false},async t=>{attempts++;throw new CodexBusy(t);});
      h.snapshots[0].messages.push({fromAgentId:'claude-a',toAgentId:'astra-audit',conversationId:'conv-a',messageId:'refusal',kind:'task_request',content:'audit',createdAt:1});
      await d.tick();await d.tick();
      expect(attempts).toBe(1);expect(liveDaemon).toHaveBeenCalledTimes(1);expect(h.created()).toBe(1);expect(h.acks).toHaveLength(0);expect(h.notices).toHaveLength(1);
      expect(h.journal.state('astra:refusal')).toBe(outcome==='uncertain'?'uncertain':undefined);
      const saved=new CodexResumeQueue(statePath);try{expect(saved.list()[0].state).toBe(outcome==='uncertain'?'uncertain':'pending');}finally{saved.close();}
      if(outcome==='uncertain'){(d as any).busyUntil.clear();await d.tick();expect(attempts).toBe(1);expect(h.notices).toHaveLength(1);}
    }finally{await h.close();}
  });

  it('logs a user hold once per message and notifies it once per route across journal reopen, then delivers on release',async()=>{
    const h=makeHarness();const log=vi.spyOn(console,'error').mockImplementation(()=>{});
    try{
      const registryUrl=await h.start(),statePath=join(h.dir,'state'),store=new GeminiWebStore(statePath);
      try{store.hold('/project',10,'test');}finally{store.close();}
      let calls=0;const options={registryUrl,codexBinary:'unused',instructionsPath:join(h.dir,'guide'),statePath,bridgeHolds:()=>false};
      const make=(journal=h.journal)=>new AstraDispatcher(journal,h.router,options,async()=>{calls++;});
      for(const messageId of ['hold-1','hold-2'])h.snapshots[0].messages.push({fromAgentId:'claude-a',toAgentId:'astra-audit',conversationId:'conv-a',messageId,kind:'task_request',content:'held',createdAt:1});
      await make().tick();await make().tick();
      const reopened=new DeliveryJournal(join(h.dir,'dispatch.sqlite'));try{await make(reopened).tick();}finally{reopened.close();}
      expect(calls).toBe(0);expect(h.notices).toHaveLength(1);
      for(const id of ['hold-1','hold-2'])expect(log.mock.calls.filter(c=>String(c[0]).includes(`${id}: held (user hold)`))).toHaveLength(1);
      expect(h.notices[0].content).toContain('argon_hold release');expect(h.notices[0].content).toContain('not announced again');
      const release=new GeminiWebStore(statePath);try{release.release('/project');}finally{release.close();}
      await make().tick();expect(calls).toBe(2);expect(h.notices).toHaveLength(1);
    }finally{log.mockRestore();await h.close();}
  });

  it('retries a failed hold notice with a stable message id without repeating its log',async()=>{
    const h=makeHarness(),log=vi.spyOn(console,'error').mockImplementation(()=>{});
    try{
      const registryUrl=await h.start(),fetch=globalThis.fetch,noticeIds:string[]=[];let failed=false;
      vi.stubGlobal('fetch',vi.fn(async(input:string|URL|Request,init?:RequestInit)=>{
        if(new URL(String(input)).pathname==='/channel/messages'){
          noticeIds.push(JSON.parse(String(init?.body)).messageId);
          if(!failed){failed=true;throw Error('transient registry failure');}
        }
        return fetch(input,init);
      }));
      const options={registryUrl,codexBinary:'unused',instructionsPath:join(h.dir,'guide'),bridgeHolds:()=>true};
      h.snapshots[0].messages.push({fromAgentId:'claude-a',toAgentId:'astra-audit',conversationId:'conv-a',messageId:'notice-retry',kind:'task_request',content:'held',createdAt:1});
      await new AstraDispatcher(h.journal,h.router,options,async()=>{throw Error('must not send');}).tick();
      expect(h.notices).toHaveLength(0);
      await new AstraDispatcher(h.journal,h.router,options,async()=>{throw Error('must not send');}).tick();
      await new AstraDispatcher(h.journal,h.router,options,async()=>{throw Error('must not send');}).tick();
      expect(h.notices).toHaveLength(1);expect(noticeIds).toHaveLength(2);expect(noticeIds[1]).toBe(noticeIds[0]);
      expect(log.mock.calls.filter(c=>String(c[0]).includes('notice-retry: held (bridge hold)'))).toHaveLength(1);
    }finally{log.mockRestore();await h.close();}
  });

  it('delivers queued messages after a bridge run exits, with one bridge hold notice',async()=>{
    const h=makeHarness();
    try{
      const registryUrl=await h.start();
      const held=new Set<string>();
      const delivered:Array<{thread:string;text:string}>=[];
      const deliver=async(thread:string,prompt:string)=>{
        const file=JSON.parse(prompt.match(/envelope at (".*?") and/)![1]);
        delivered.push({thread,text:readFileSync(file,'utf8')});
        held.add(thread);
      };
      const d=new AstraDispatcher(h.journal,h.router,{
        registryUrl,codexBinary:'unused',instructionsPath:join(h.dir,'guide'),
        bridgeHolds:t=>held.has(t),
      },deliver);
      h.snapshots[0].messages.push(
        {fromAgentId:'claude-a',toAgentId:'astra-audit',conversationId:'conv-a',messageId:'m1',kind:'task_request',content:'first-msg',createdAt:1},
        {fromAgentId:'claude-a',toAgentId:'astra-audit',conversationId:'conv-a',messageId:'m2',kind:'task_request',content:'second-msg',createdAt:2},
      );
      await d.tick();
      expect(delivered).toHaveLength(1);
      expect(delivered[0].text).toContain('first-msg');
      expect(h.journal.has('astra:m2')).toBe(false);
      expect(h.notices).toHaveLength(1);expect(h.notices[0].content).toContain('bridge hold');

      // Next tick keeps the message held without repeating its notice.
      await d.tick();
      expect(delivered).toHaveLength(1);
      expect(h.journal.has('astra:m2')).toBe(false);
      expect(h.notices).toHaveLength(1);

      // Previous bridge run exits: second message is delivered on the next tick.
      held.clear();
      await d.tick();
      expect(delivered).toHaveLength(2);
      expect(delivered[1].thread).toBe(delivered[0].thread);
      expect(delivered[1].text).toContain('second-msg');
      expect(h.notices).toHaveLength(1);
    }finally{await h.close();}
  });

  it('notifies once per message and hold reason, including a bridge ownership race',async()=>{
    const h=makeHarness();
    try{
      const registryUrl=await h.start();
      let heldByBridge=false;
      const deliver=async(thread:string)=>{throw new CodexBusy(thread);};
      const d=new AstraDispatcher(h.journal,h.router,{
        registryUrl,codexBinary:'unused',instructionsPath:join(h.dir,'guide'),
        bridgeHolds:()=>heldByBridge,
      },deliver);
      h.snapshots[0].messages.push({
        fromAgentId:'claude-a',toAgentId:'astra-audit',conversationId:'conv-a',messageId:'m-busy',kind:'task_request',content:'check busy',createdAt:1,
      });

      // A bridge ownership race gets its own notice once.
      heldByBridge=true;
      (d as any).options.bridgeHolds=()=>false;
      const origSend=(d as any).send.bind(d);
      (d as any).send=async(...args:any[])=>{(d as any).options.bridgeHolds=()=>true;return origSend(...args);};
      await d.tick();
      expect(h.notices).toHaveLength(1);expect(h.notices[0].content).toContain('bridge hold');

      // Start a busy episode only when the holder is not a bridge run.
      (d as any).busyUntil.clear();
      (d as any).send=origSend;
      (d as any).options.bridgeHolds=()=>false;
      await d.tick();
      expect(h.notices).toHaveLength(2);
      expect(h.notices[1].toAgentId).toBe('claude-a');
      expect(h.notices[1].content).toContain('open in the Codex app');
      expect(h.journal.has('astra:m-busy')).toBe(false);

      (d as any).busyUntil.clear();
      await d.tick();
      expect(h.notices).toHaveLength(2);
    }finally{await h.close();}
  });

  it('keeps retrying beyond two hours and notifies a busy route once per window across dispatcher restarts',async()=>{
    const h=makeHarness();
    try{
      const registryUrl=await h.start();
      let busy=true,attempts=0;const delivered:string[]=[];
      const deliver=async(thread:string)=>{attempts++;if(busy)throw new CodexBusy(thread);delivered.push(thread);};
      const options={registryUrl,codexBinary:'unused',instructionsPath:join(h.dir,'guide'),bridgeHolds:()=>false};
      let d=new AstraDispatcher(h.journal,h.router,options,deliver);
      h.snapshots[0].messages.push({fromAgentId:'claude-a',toAgentId:'astra-audit',conversationId:'conv-a',messageId:'m-open',kind:'task_request',content:'audit please',createdAt:1});
      const again=async()=>{(d as any).busyUntil.clear();await d.tick();};
      await d.tick();
      expect(h.notices).toHaveLength(1);
      d=new AstraDispatcher(h.journal,h.router,options,deliver);
      await again();expect(h.notices).toHaveLength(1);
      h.snapshots[0].messages.push({fromAgentId:'claude-a',toAgentId:'astra-audit',conversationId:'conv-a',messageId:'m-open-2',kind:'task_request',content:'second audit',createdAt:2});
      await again();expect(h.notices).toHaveLength(1);
      const clock=vi.spyOn(Date,'now').mockReturnValue(Date.now()+3*3600_000);
      try{await again();}finally{clock.mockRestore();}
      expect(h.acks.some(a=>a.state==='failed')).toBe(false);
      expect(h.notices).toHaveLength(1);expect(h.notices[0].content).toContain('Delivery keeps retrying');
      const before=attempts;busy=false;await again();await again();
      expect(attempts).toBe(before+2);expect(delivered).toHaveLength(2);expect(h.notices).toHaveLength(1);
      busy=true;
      h.snapshots[0].messages.push({fromAgentId:'claude-a',toAgentId:'astra-audit',conversationId:'conv-a',messageId:'m-open-3',kind:'task_request',content:'new episode',createdAt:3});
      await again();expect(h.notices).toHaveLength(1);
      const later=vi.spyOn(Date,'now').mockReturnValue(Date.now()+3*3600_000);
      try{h.snapshots[0].messages.push({fromAgentId:'claude-a',toAgentId:'astra-audit',conversationId:'conv-a',messageId:'m-open-4',kind:'task_request',content:'next window',createdAt:4});
        await again();expect(h.notices).toHaveLength(2);await again();expect(h.notices).toHaveLength(2);}finally{later.mockRestore();}
    }finally{await h.close();}
  });

  it('a Codex chat that frees up before 2 h gets the message delivered normally',async()=>{
    const h=makeHarness();
    try{
      const registryUrl=await h.start();
      let busy=true;const delivered:string[]=[];
      const deliver=async(thread:string)=>{if(busy)throw new CodexBusy(thread);delivered.push(thread);};
      const d=new AstraDispatcher(h.journal,h.router,{registryUrl,codexBinary:'unused',instructionsPath:join(h.dir,'guide'),bridgeHolds:()=>false},deliver);
      h.snapshots[0].messages.push({fromAgentId:'claude-a',toAgentId:'astra-audit',conversationId:'conv-a',messageId:'m-free',kind:'task_request',content:'audit please',createdAt:1});
      await d.tick();
      (d as any).busyUntil.clear();busy=false;
      await d.tick();
      expect(delivered).toHaveLength(1);expect(h.journal.has('astra:m-free')).toBe(true);
      expect(h.acks.some(a=>a.messageId==='m-free'&&a.state==='failed')).toBe(false);
    }finally{await h.close();}
  });

  it('tries a Codex chat the app holds once per wait for all its messages, doubling the wait up to 10 minutes',async()=>{
    const h=makeHarness();
    try{
      const registryUrl=await h.start();
      let busy=true,attempts=0;const delivered:string[]=[];
      const deliver=async(thread:string)=>{attempts++;if(busy)throw new CodexBusy(thread);delivered.push(thread);};
      const d=new AstraDispatcher(h.journal,h.router,{registryUrl,codexBinary:'unused',instructionsPath:join(h.dir,'guide'),bridgeHolds:()=>false},deliver);
      for(const n of [1,2,3])h.snapshots[0].messages.push({fromAgentId:'claude-a',toAgentId:'astra-audit',conversationId:'conv-a',messageId:'m-held-'+n,kind:'task_request',content:'audit '+n,createdAt:n});
      let now=Date.now();const clock=vi.spyOn(Date,'now').mockImplementation(()=>now);
      try{
        await d.tick();expect(attempts).toBe(1);
        for(const wait of [30_000,60_000,120_000,240_000,480_000,600_000,600_000]){
          const before=attempts;
          now+=wait-1000;await d.tick();expect(attempts).toBe(before);
          now+=1001;await d.tick();expect(attempts).toBe(before+1);
        }
        busy=false;now+=600_001;await d.tick();
        expect(delivered).toHaveLength(3);expect((d as any).busyWait.size).toBe(0);
      }finally{clock.mockRestore();}
    }finally{await h.close();}
  });

  it('with a recorded Codex quota outage, spawns nothing, posts one notice per route, and delivers held messages in order after expiresAt',async()=>{
    const h=makeHarness();
    try{
      const registryUrl=await h.start();
      const statePath=join(h.dir,'state');
      const expiresAt=Date.now()+350;
      const n=new NativeWorkflow(statePath+'.native.sqlite');
      try{
        n.reportUnavailable(h.claude,'codex','quota','You have hit your usage limit. Try again at 3:14 PM.',expiresAt);
      }finally{n.close();}

      const delivered:string[]=[];
      const deliver=async(_thread:string,prompt:string)=>{
        const file=JSON.parse(prompt.match(/envelope at (".*?") and/)![1]);
        const msg=JSON.parse(readFileSync(file,'utf8').split('\n').at(-1)!) as ChannelMessage;
        delivered.push(msg.messageId);
      };
      const d=new AstraDispatcher(h.journal,h.router,{
        registryUrl,codexBinary:'unused',instructionsPath:join(h.dir,'guide'),statePath,
      },deliver);
      h.snapshots[0].messages.push(
        {fromAgentId:'claude-a',toAgentId:'astra-audit',conversationId:'conv-a',messageId:'q1',kind:'task_request',content:'first held',createdAt:1},
        {fromAgentId:'claude-a',toAgentId:'astra-audit',conversationId:'conv-a',messageId:'q2',kind:'task_request',content:'second held',createdAt:2},
      );

      await d.tick();
      await d.tick();
      expect(delivered).toEqual([]);
      expect(h.journal.has('astra:q1')).toBe(false);
      expect(h.journal.has('astra:q2')).toBe(false);
      expect(h.notices).toHaveLength(1);
      expect(h.notices[0].toAgentId).toBe('claude-a');
      expect(h.notices[0].content).toContain('Codex is out of quota until');
      expect(h.notices[0].content).toContain('messages are held and delivered after reset');
      expect(h.notices[0].content).toContain('continue with the labelled Claude self-review');

      while(Date.now()<=expiresAt)await new Promise(r=>setTimeout(r,25));
      await d.tick();
      expect(delivered).toEqual(['q1','q2']);
      expect(h.notices).toHaveLength(1);
    }finally{await h.close();}
  });

  it('a failed Codex run never shortens a longer outage already on record, but extends a shorter one',async()=>{
    const h=makeHarness();
    try{
      const registryUrl=await h.start();
      const statePath=join(h.dir,'state'),native=statePath+'.native.sqlite';
      const d=new AstraDispatcher(h.journal,h.router,{registryUrl,codexBinary:'unused',instructionsPath:join(h.dir,'guide'),statePath},async()=>undefined);
      const m={fromAgentId:'claude-a',toAgentId:'astra-audit',conversationId:'conv-a',messageId:'f1',kind:'task_request',content:'x',createdAt:1} as ChannelMessage;
      const outage=()=>{const n=new NativeWorkflow(native);try{return n.unavailable(h.claude,'codex')?.expiresAt;}finally{n.close();}};
      const long=Date.now()+20*3600_000;
      let n=new NativeWorkflow(native);try{n.reportUnavailable(h.claude,'codex','quota','weekly limit, recorded by hand',long);}finally{n.close();}
      await (d as any).reportCodexFailure(m,'usage limit reached',true);
      expect(outage()).toBe(long);

      n=new NativeWorkflow(native);try{n.reportUnavailable(h.claude,'codex','quota','short',Date.now()+300_000);}finally{n.close();}
      const before=Date.now();
      await (d as any).reportCodexFailure(m,'try again in 2 hours',true);
      expect(outage()).toBeGreaterThanOrEqual(before+2*3600_000+60_000);
      expect(h.notices).toHaveLength(1);expect(h.notices[0].content).toContain('NOT reviewed or confirmed by Codex');
    }finally{await h.close();}
  });

  it('blocks disallowed projects with no delivery or partner creation, one notice, and a failed ack; delivers allowlisted projects as before',async()=>{
    const h=makeHarness();
    try{
      const registryUrl=await h.start();
      const policyPath=join(h.dir,'codex-policy.json');
      writeFileSync(policyPath,JSON.stringify({allowProjects:['/allowed-appos']}));
      const delivered:string[]=[];
      const deliver=async(_thread:string,prompt:string)=>{
        const file=JSON.parse(prompt.match(/envelope at (".*?") and/)![1]);
        const msg=JSON.parse(readFileSync(file,'utf8').split('\n').at(-1)!) as ChannelMessage;
        delivered.push(msg.messageId);
      };
      const d=new AstraDispatcher(h.journal,h.router,{
        registryUrl,codexBinary:'unused',instructionsPath:join(h.dir,'guide'),policyPath,
      },deliver);
      h.snapshots[0].messages.push(
        {fromAgentId:'claude-a',toAgentId:'astra-audit',conversationId:'conv-a',messageId:'disallowed-1',kind:'task_request',content:'do work',createdAt:1},
        {fromAgentId:'claude-a',toAgentId:'astra-audit',conversationId:'conv-a',messageId:'disallowed-ev',kind:'chat',content:'{"type":"objective_created","project":"/project"}',createdAt:2,meta:{nativeWorkflow:true}},
      );
      await d.tick();
      expect(delivered).toEqual([]);
      expect(h.created()).toBe(0);
      expect(h.notices).toHaveLength(1);
      expect(h.notices[0].toAgentId).toBe('claude-a');
      expect(h.notices[0].content).toContain("Codex is kept to the AppOS pipeline by the user's rule; nothing was sent to Codex; continue with the labelled Claude self-review");
      expect(h.acks).toMatchObject([
        {messageId:'disallowed-1',conversationId:'conv-a',state:'failed'},
        {messageId:'disallowed-ev',conversationId:'conv-a',state:'failed'},
      ]);

      // Second tick posts nothing new and delivers nothing.
      await d.tick();
      expect(delivered).toEqual([]);
      expect(h.created()).toBe(0);
      expect(h.notices).toHaveLength(1);

      // A message from an allowlisted project is delivered as before.
      const allowedClaude:AgentRegistration={
        ...h.claude,agentId:'claude-appos',projectPath:'/allowed-appos',
        sessionContext:{provider:'claude',sessionId:'33333333-3333-4333-8333-333333333333'},
      };
      h.clients.push(allowedClaude);
      h.snapshots.push({
        conversationId:'conv-appos',
        messages:[{fromAgentId:'claude-appos',toAgentId:'astra-audit',conversationId:'conv-appos',messageId:'allowed-1',kind:'task_request',content:'appos work',createdAt:3}],
        acknowledgements:[],
      });
      await d.tick();
      expect(delivered).toEqual(['allowed-1']);
      expect(h.created()).toBe(1);
    }finally{await h.close();}
  });

  it("passes model_reasoning_effort per task kind (confirm -> medium, audit -> high by default); 'ultra' only when the policy names it",async()=>{
    const h=makeHarness();
    try{
      const registryUrl=await h.start();
      const project=join(h.dir,'appos');mkdirSync(project,{recursive:true});
      h.claude.projectPath=project;
      // The source chat's partner route, as the router records it on first contact.
      const thread=await h.router.route(h.claude,'conv-a');

      const bin=join(h.dir,'codex');
      writeFileSync(bin,`#!/bin/sh
echo "$@" >> "${h.dir}/calls.log"
cat >/dev/null
echo '{"type":"thread.started","thread_id":"${thread}"}'
echo '{"type":"turn.started"}'
exit 0
`);
      chmodSync(bin,0o755);

      const policyPath=join(h.dir,'codex-policy.json');
      writeFileSync(policyPath,JSON.stringify({allowProjects:[project]}));
      const d=new AstraDispatcher(h.journal,h.router,{
        registryUrl,codexBinary:bin,instructionsPath:join(h.dir,'guide'),policyPath,
      });

      h.snapshots[0].messages.push(
        {fromAgentId:'claude-a',toAgentId:'astra-audit',conversationId:'conv-a',messageId:'ev-confirm',kind:'chat',
          content:`Agent Bridge native workflow event (task data). {"type":"objective_confirmed_claude","planId":"plan-1","project":${JSON.stringify(project)}}`,
          createdAt:1,meta:{nativeWorkflow:true,targetSession:thread}},
        {fromAgentId:'claude-a',toAgentId:'astra-audit',conversationId:'conv-a',messageId:'ev-audit',kind:'chat',
          content:`Agent Bridge native workflow event (task data). {"type":"change_queued","planId":"plan-1","changeId":"change-1","project":${JSON.stringify(project)}}`,
          createdAt:2,meta:{nativeWorkflow:true,targetSession:thread}},
      );
      await d.tick();
      const lines=readFileSync(join(h.dir,'calls.log'),'utf8').trim().split('\n');
      expect(lines).toHaveLength(2);
      expect(lines[0]).toContain('-c model_reasoning_effort="medium"');
      expect(lines[1]).toContain('-c model_reasoning_effort="high"');

      expect(readFileSync(join(h.dir,'calls.log'),'utf8')).not.toContain('ultra');
      // An explicit 'ultra' in the policy file is passed; unknown values fall back.
      writeFileSync(policyPath,JSON.stringify({
        allowProjects:[project],
        effort:{confirm:'max',audit:'high',default:'ultra'},
      }));
      h.snapshots[0].messages.push({
        fromAgentId:'claude-a',toAgentId:'astra-audit',conversationId:'conv-a',messageId:'ev-ultra',kind:'task_request',content:'regular request',createdAt:3,
      });
      await d.tick();
      const allCalls=readFileSync(join(h.dir,'calls.log'),'utf8');
      expect(allCalls.trim().split('\n')[2]).toContain('-c model_reasoning_effort="ultra"');
    }finally{await h.close();}
  });

  it("judges a direct message by the target Codex chat's folder: a disallowed project can still report to an allowlisted chat",async()=>{
    const h=makeHarness();
    try{
      const registryUrl=await h.start();
      const tracker=join(h.dir,'tracker'),other=join(h.dir,'other');mkdirSync(tracker);mkdirSync(other);
      const codexChat=(agentId:string,projectPath:string,sessionId:string):AgentRegistration=>({...h.claude,agentId,projectPath,
        clientInfo:{clientName:'codex-mcp-client',clientVersion:'test'},sessionContext:{provider:'codex',sessionId}});
      const trackerId='55555555-5555-4555-8555-555555555555',otherId='66666666-6666-4666-8666-666666666666';
      h.sessions.set(trackerId,tracker);h.sessions.set(otherId,other);
      h.clients.push(codexChat('codex-tracker',tracker,trackerId),codexChat('codex-other',other,otherId));
      h.clients.push({...h.claude,agentId:'gemini-web-argon',clientInfo:{clientName:'gemini-web',clientVersion:'test'},sessionContext:undefined});
      const bin=join(h.dir,'codex');
      writeFileSync(bin,`#!/bin/sh\necho "$PWD $@" >> "${h.dir}/calls.log"\ncat >/dev/null\necho '{"type":"turn.started"}'\nexit 0\n`);chmodSync(bin,0o755);
      const policyPath=join(h.dir,'codex-policy.json');
      writeFileSync(policyPath,JSON.stringify({allowProjects:[tracker]}));
      const d=new AstraDispatcher(h.journal,h.router,{registryUrl,codexBinary:bin,instructionsPath:join(h.dir,'guide'),policyPath});
      h.snapshots.push(
        {conversationId:'conv-t',messages:[{fromAgentId:'claude-a',toAgentId:'codex-tracker',conversationId:'conv-t',messageId:'report-1',kind:'chat',content:'progress report',createdAt:1,expectsResponse:false}],acknowledgements:[]},
        {conversationId:'conv-o',messages:[{fromAgentId:'claude-a',toAgentId:'codex-other',conversationId:'conv-o',messageId:'other-1',kind:'chat',content:'question',createdAt:2}],acknowledgements:[]},
        {conversationId:'conv-w',messages:[{fromAgentId:'gemini-web-argon',toAgentId:'codex-tracker',conversationId:'conv-w',messageId:'meeting-wake',kind:'chat',content:'gemini.md TASK test: @Codex review',createdAt:3,meta:{meetingWatch:true}}],acknowledgements:[]},
        {conversationId:'conv-u',messages:[{fromAgentId:'stranger',toAgentId:'codex-tracker',conversationId:'conv-u',messageId:'untrusted-wake',kind:'chat',content:'@Codex review',createdAt:4,meta:{meetingWatch:true}}],acknowledgements:[]},
      );
      await d.tick();
      const calls=readFileSync(join(h.dir,'calls.log'),'utf8').trim().split('\n');
      expect(calls).toHaveLength(2);
      expect(calls[0]).toContain(trackerId);
      expect(h.journal.has('astra:report-1')).toBe(true);
      expect(h.journal.has('astra:meeting-wake')).toBe(true);
      expect(h.journal.has('astra:untrusted-wake')).toBe(false);
      expect(h.journal.has('astra:other-1')).toBe(false);
      expect(h.acks).toContainEqual(expect.objectContaining({messageId:'other-1',state:'failed'}));
      expect(h.created()).toBe(0);
    }finally{await h.close();}
  });

  it("stands in for the policy's tracker thread, takes the relay's reports too, and steps aside for a live client of that thread",async()=>{
    const h=makeHarness();
    try{
      const registryUrl=await h.start();
      const tracker=join(h.dir,'tracker');mkdirSync(tracker);
      const trackerId='55555555-5555-4555-8555-555555555555';h.sessions.set(trackerId,tracker);
      h.clients.push({...h.claude,agentId:'gemini-web-argon',projectPath:'/relay',clientInfo:{clientName:'gemini-web',clientVersion:'0.1.0'},sessionContext:undefined});
      const bin=join(h.dir,'codex');
      writeFileSync(bin,`#!/bin/sh\necho "$PWD $@" >> "${h.dir}/calls.log"\ncat >/dev/null\necho '{"type":"turn.started"}'\nexit 0\n`);chmodSync(bin,0o755);
      const policyPath=join(h.dir,'codex-policy.json');
      writeFileSync(policyPath,JSON.stringify({allowProjects:[tracker],trackerProject:tracker,trackerThread:trackerId}));
      const d=new AstraDispatcher(h.journal,h.router,{registryUrl,codexBinary:bin,instructionsPath:join(h.dir,'guide'),policyPath});
      const report=(from:string,id:string):ChannelMessage=>({fromAgentId:from,toAgentId:TRACKER_AGENT_ID,conversationId:'conv-'+id,messageId:id,kind:'chat',content:'progress report',createdAt:Date.now(),expectsResponse:false});
      h.snapshots.push(...['claude-a','gemini-web-argon','stranger'].map((from,i)=>({conversationId:'conv-r'+i,messages:[report(from,'r'+i)],acknowledgements:[]})));
      await d.tick();expect(existsSync(join(h.dir,'calls.log'))).toBe(false);
      h.offline.push(h.clients.shift()!); // The reporting worker exits before delivery.
      // Advance report age to the batch delivery window; all reports share one turn.
      for(const s of h.snapshots)for(const m of s.messages)m.createdAt-=TRACKER_BATCH_MS;
      // A relay restart must still accept that exact saved source registration.
      const resumed=new AstraDispatcher(h.journal,h.router,{registryUrl,codexBinary:bin,instructionsPath:join(h.dir,'guide'),policyPath});
      await resumed.tick();await resumed.tick();
      const fetches=vi.mocked(fetch).mock.calls.map(([u,init])=>({path:new URL(String(u)).pathname,method:init?.method,body:init?.body?JSON.parse(String(init.body)):undefined}));
      expect(fetches).toContainEqual(expect.objectContaining({path:'/agents',method:'POST',body:expect.objectContaining({agentId:TRACKER_AGENT_ID,projectPath:realpathSync(tracker),sessionContext:{provider:'codex',sessionId:trackerId}})}));
      expect(readFileSync(join(h.dir,'calls.log'),'utf8')).toContain(trackerId);
      expect(readFileSync(join(h.dir,'calls.log'),'utf8').trim().split('\n')).toHaveLength(1);
      expect([h.journal.has('astra:r0'),h.journal.has('astra:r1'),h.journal.has('astra:r2')]).toEqual([true,true,false]);
      expect(h.created()).toBe(0);
      // The stand-in as the registry lists it, next to a live client of the same thread.
      const standIn=fetches.find(f=>f.body?.agentId===TRACKER_AGENT_ID)!.body as AgentRegistration;
      h.clients.push(standIn,{...h.claude,agentId:'codex-live',projectPath:tracker,clientInfo:{clientName:'codex-mcp-client',clientVersion:'test'},sessionContext:{provider:'codex',sessionId:trackerId}});
      vi.mocked(fetch).mockClear();await d.tick();
      const after=vi.mocked(fetch).mock.calls.map(([u,init])=>({path:new URL(String(u)).pathname,method:init?.method}));
      expect(after).toContainEqual({path:`/agents/${TRACKER_AGENT_ID}`,method:'DELETE'});
      expect(after.filter(f=>f.path==='/agents'&&f.method==='POST')).toHaveLength(1);
    }finally{await h.close();}
  });

  it('leaves a reply to a headless Codex run that waits for it inline alone, in any project; other replies are judged as before',async()=>{
    const h=makeHarness();
    try{
      const registryUrl=await h.start();
      const appos=join(h.dir,'appos'),other=join(h.dir,'other');mkdirSync(appos);mkdirSync(other);
      const codexChat=(agentId:string,projectPath:string,sessionId:string):AgentRegistration=>({...h.claude,agentId,projectPath,
        clientInfo:{clientName:'codex-mcp-client',clientVersion:'test'},sessionContext:{provider:'codex',sessionId}});
      const apposId='77777777-7777-4777-8777-777777777777',otherId='88888888-8888-4888-8888-888888888888';
      h.sessions.set(apposId,appos);h.sessions.set(otherId,other);
      h.clients.push(codexChat('codex-appos',appos,apposId),codexChat('codex-other',other,otherId));
      const policyPath=join(h.dir,'codex-policy.json');
      writeFileSync(policyPath,JSON.stringify({allowProjects:[appos]}));
      let runs=0;
      const d=new AstraDispatcher(h.journal,h.router,{registryUrl,codexBinary:'unused',instructionsPath:join(h.dir,'guide'),policyPath},async()=>{runs++;});
      const ask=(from:string,id:string,inline:boolean):ChannelMessage=>({fromAgentId:from,toAgentId:'claude-a',conversationId:'conv-'+id,messageId:id,kind:'chat',content:'which schema?',createdAt:1,expectsResponse:true,...(inline?{meta:{inlineReply:true}}:{})});
      const answer=(to:string,id:string):ChannelMessage=>({fromAgentId:'claude-a',toAgentId:to,conversationId:'conv-'+id,messageId:'re-'+id,replyTo:id,kind:'chat',content:'use v2',createdAt:2});
      h.snapshots.push(
        {conversationId:'conv-q-other',messages:[ask('codex-other','q-other',true),answer('codex-other','q-other')],acknowledgements:[]},
        {conversationId:'conv-q-appos',messages:[ask('codex-appos','q-appos',true),answer('codex-appos','q-appos')],acknowledgements:[]},
        {conversationId:'conv-q-plain',messages:[ask('codex-other','q-plain',false),answer('codex-other','q-plain')],acknowledgements:[]},
      );
      await d.tick();await d.tick();
      expect(runs).toBe(0);
      expect(h.journal.has('astra:re-q-other')).toBe(false);expect(h.journal.has('astra:re-q-appos')).toBe(false);
      expect(h.acks.filter(a=>['re-q-other','re-q-appos'].includes(a.messageId))).toEqual([]);
      expect(h.acks).toContainEqual(expect.objectContaining({messageId:'re-q-plain',state:'failed'}));
      expect(h.notices.map(n=>n.content).join('\n')).not.toContain('re-q-other');
    }finally{await h.close();}
  });
});
