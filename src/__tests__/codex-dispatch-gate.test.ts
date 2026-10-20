import {createServer} from 'node:http';
import {chmodSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {describe,it,expect} from 'vitest';
import {AstraDispatcher,CodexBusy,DeliveryJournal} from '../gemini-web/dispatcher.js';
import {SessionRouter} from '../gemini-web/session-router.js';
import {NativeWorkflow} from '../gemini-web/native-workflow.js';
import type {AgentRegistration,ChannelMessage} from '../types/messages.js';

function makeHarness(){
  const dir=mkdtempSync(join(tmpdir(),'oab-gate-'));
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
  const snapshots:Array<{conversationId:string;messages:ChannelMessage[];acknowledgements:any[]}>=[
    {conversationId:'conv-a',messages:[],acknowledgements:[]},
  ];
  const notices:ChannelMessage[]=[];
  const acks:any[]=[];
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
    res.setHeader('Content-Type','application/json');
    if(req.url==='/agents')res.end(JSON.stringify(req.method==='GET'?clients:{}));
    else if(req.url==='/channel/conversations')res.end(JSON.stringify(snapshots));
    else if(req.url?.startsWith('/channel/conversations/'))res.end(JSON.stringify(snapshots.find(s=>s.conversationId===req.url!.split('/').at(-1))));
    else if(req.url==='/channel/acks'){
      const a=JSON.parse(Buffer.concat(chunks).toString());
      acks.push(a);
      snapshots.find(s=>s.conversationId===a.conversationId)?.acknowledgements.push(a);
      res.end('{}');
    }
    else if(req.url==='/channel/messages'){
      const m=JSON.parse(Buffer.concat(chunks).toString()) as ChannelMessage;
      notices.push(m);res.end(JSON.stringify(m));
    }else{res.statusCode=404;res.end('{}');}
  });
  const start=async()=>{
    await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
    return `http://127.0.0.1:${(server.address() as any).port}`;
  };
  const close=async()=>{
    journal.close();router.close();server.closeAllConnections();
    await new Promise<void>(r=>server.close(()=>r()));
    rmSync(dir,{recursive:true,force:true});
  };
  return {dir,router,journal,claude,clients,sessions,snapshots,notices,acks,created:()=>createCount,start,close};
}

describe('codex dispatch gate',()=>{
  it('delivers two messages to the same thread in consecutive ticks one after another while a bridge run holds it, with no open-in-app notice',async()=>{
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
      expect(h.notices).toHaveLength(0);

      // Next tick while the first bridge run still holds the thread: skipped silently.
      await d.tick();
      expect(delivered).toHaveLength(1);
      expect(h.journal.has('astra:m2')).toBe(false);
      expect(h.notices).toHaveLength(0);

      // Previous bridge run exits: second message is delivered on the next tick.
      held.clear();
      await d.tick();
      expect(delivered).toHaveLength(2);
      expect(delivered[1].thread).toBe(delivered[0].thread);
      expect(delivered[1].text).toContain('second-msg');
      expect(h.notices).toHaveLength(0);
    }finally{await h.close();}
  });

  it("posts the one-time 'open in the ChatGPT/Codex app' notice when 'active writer' comes from a holder that is not a bridge run",async()=>{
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

      // When a bridge run holds the thread even on a race, no notice is posted.
      heldByBridge=true;
      (d as any).options.bridgeHolds=()=>false;
      const origSend=(d as any).send.bind(d);
      (d as any).send=async(...args:any[])=>{(d as any).options.bridgeHolds=()=>true;return origSend(...args);};
      await d.tick();
      expect(h.notices).toHaveLength(0);

      // When the active writer is NOT a bridge run, the one-time notice is posted once.
      (d as any).busyUntil.clear();
      (d as any).send=origSend;
      (d as any).options.bridgeHolds=()=>false;
      await d.tick();
      expect(h.notices).toHaveLength(1);
      expect(h.notices[0].toAgentId).toBe('claude-a');
      expect(h.notices[0].content).toContain('open in the ChatGPT/Codex app');
      expect(h.journal.has('astra:m-busy')).toBe(false);

      (d as any).busyUntil.clear();
      await d.tick();
      expect(h.notices).toHaveLength(1);
    }finally{await h.close();}
  });

  it('a Codex chat that stays open: first notice, one 30-minute reminder, then a failed ack and final notice at 2 h with no more attempts',async()=>{
    const h=makeHarness();
    try{
      const registryUrl=await h.start();
      let busy=true,attempts=0;const delivered:string[]=[];
      const deliver=async(thread:string)=>{attempts++;if(busy)throw new CodexBusy(thread);delivered.push(thread);};
      const d=new AstraDispatcher(h.journal,h.router,{registryUrl,codexBinary:'unused',instructionsPath:join(h.dir,'guide'),bridgeHolds:()=>false},deliver);
      h.snapshots[0].messages.push({fromAgentId:'claude-a',toAgentId:'astra-audit',conversationId:'conv-a',messageId:'m-open',kind:'task_request',content:'audit please',createdAt:1});
      const again=async(ago?:number)=>{(d as any).busyUntil.clear();if(ago!==undefined)(d as any).busySince.set('m-open',Date.now()-ago);await d.tick();};
      await d.tick();
      expect(h.notices.map(n=>n.content)).toEqual([expect.stringContaining('open in the ChatGPT/Codex app')]);
      await again(10*60_000);expect(h.notices).toHaveLength(1);
      await again(31*60_000);
      expect(h.notices).toHaveLength(2);expect(h.notices[1].content).toContain('still waiting');expect(h.notices[1].content).toContain('31 minutes');
      await again(40*60_000);expect(h.notices).toHaveLength(2);
      await again(2*3600_000+1);
      expect(h.acks).toContainEqual(expect.objectContaining({messageId:'m-open',state:'failed',detail:expect.stringContaining('stayed open in the Codex app for 2 h')}));
      expect(h.notices).toHaveLength(3);expect(h.notices[2].content).toContain('not delivered');
      const before=attempts;busy=false;await again();await again();
      expect(attempts).toBe(before);expect(delivered).toEqual([]);expect(h.notices).toHaveLength(3);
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
      (d as any).busySince.set('m-free',Date.now()-90*60_000);(d as any).busyUntil.clear();busy=false;
      await d.tick();
      expect(delivered).toHaveLength(1);expect(h.journal.has('astra:m-free')).toBe(true);
      expect(h.acks.some(a=>a.messageId==='m-free'&&a.state==='failed')).toBe(false);
    }finally{await h.close();}
  });

  it('with a recorded Codex quota outage, spawns nothing, posts exactly one notice per outage, and delivers held messages in order after expiresAt',async()=>{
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
      const bin=join(h.dir,'codex');
      writeFileSync(bin,`#!/bin/sh\necho "$PWD $@" >> "${h.dir}/calls.log"\ncat >/dev/null\necho '{"type":"turn.started"}'\nexit 0\n`);chmodSync(bin,0o755);
      const policyPath=join(h.dir,'codex-policy.json');
      writeFileSync(policyPath,JSON.stringify({allowProjects:[tracker]}));
      const d=new AstraDispatcher(h.journal,h.router,{registryUrl,codexBinary:bin,instructionsPath:join(h.dir,'guide'),policyPath});
      h.snapshots.push(
        {conversationId:'conv-t',messages:[{fromAgentId:'claude-a',toAgentId:'codex-tracker',conversationId:'conv-t',messageId:'report-1',kind:'chat',content:'progress report',createdAt:1,expectsResponse:false}],acknowledgements:[]},
        {conversationId:'conv-o',messages:[{fromAgentId:'claude-a',toAgentId:'codex-other',conversationId:'conv-o',messageId:'other-1',kind:'chat',content:'question',createdAt:2}],acknowledgements:[]},
      );
      await d.tick();
      const calls=readFileSync(join(h.dir,'calls.log'),'utf8').trim().split('\n');
      expect(calls).toHaveLength(1);
      expect(calls[0]).toContain(trackerId);
      expect(h.journal.has('astra:report-1')).toBe(true);
      expect(h.journal.has('astra:other-1')).toBe(false);
      expect(h.acks).toContainEqual(expect.objectContaining({messageId:'other-1',state:'failed'}));
      expect(h.created()).toBe(0);
    }finally{await h.close();}
  });
});
