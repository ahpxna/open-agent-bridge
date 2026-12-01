import {createHash} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {mkdtempSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {request} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Command} from 'commander';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {registerModelWorkerCommand} from '../cli/commands/model-worker.js';
import {MODEL_TIMEOUT_MS, ModelWorker, localModelUrl, parseModelDirectives, type ModelPeer} from '../gemini-web/model-worker.js';
import type {ChannelAck, ChannelMessage, RegistryEntry} from '../types/messages.js';

vi.mock('node:http',()=>({request:vi.fn()}));
const cleanup:Array<()=>void>=[];
afterEach(()=>{while(cleanup.length)cleanup.pop()!();vi.restoreAllMocks();});
type GatewayCall={url:string;options:any;body:{model:string;messages:Array<{role:string;content:string}>;stream:boolean}};
let calls:GatewayCall[];
let responses:Array<{status?:number;answer?:string;error?:unknown;raw?:string;networkError?:boolean;hold?:boolean}>;
let releases:Array<()=>void>;
beforeEach(()=>{
  calls=[];responses=[];releases=[];vi.mocked(request).mockReset();
  vi.mocked(request).mockImplementation(((url:string,options:unknown,callback:(res:unknown)=>void)=>{
    const req=new EventEmitter() as EventEmitter&{end:(body:string)=>void;destroy:(e:Error)=>void};
    req.destroy=e=>{req.emit('error',e);};
    req.end=body=>{
      calls.push({url,options,body:JSON.parse(body)});
      const response=responses.shift()??{};
      const deliver=()=>{
        if(response.networkError){req.emit('error',new Error('Do not log secret-token'));return;}
        const res=Object.assign(new EventEmitter(),{statusCode:response.status??200,setEncoding:()=>{}});
        callback(res);
        res.emit('data',response.raw??JSON.stringify(response.error?{error:response.error}:{choices:[{message:{content:response.answer??'A useful answer.'}}]}));
        res.emit('end');
      };
      if(response.hold)releases.push(deliver);else queueMicrotask(deliver);
    };
    return req;
  }) as typeof request);
});
function agent(id:string,clientName:string,extra:Partial<RegistryEntry>={}):RegistryEntry{
  return {agentId:id,name:id,entryType:'client',identity:'global',projectPath:'/projects/'+id,projectName:id,clientInfo:{clientName},...extra} as RegistryEntry;
}
function fixture(peers:ModelPeer[]=['chatgpt','gemini']){
  const root=mkdtempSync(join(tmpdir(),'model-worker-')),statePath=join(root,'state.json'),tokenFile=join(root,'token');
  cleanup.push(()=>rmSync(root,{recursive:true,force:true}));writeFileSync(tokenFile,'secret-token\n',{mode:0o600});
  const messages:ChannelMessage[]=[],posted:ChannelMessage[]=[],acks:ChannelAck[]=[],logs:string[]=[];
  const agents=[agent('claude-1','claude-code',{name:'Claude chat',projectPath:'/project/claude'}),agent('codex-1','codex'),
    agent('antigravity-worker','antigravity-worker'),agent('chatgpt-worker','chatgpt-worker',{name:'ChatGPT worker'}),agent('gemini-worker','gemini-worker',{name:'Gemini worker'}),
    agent('stranger','browser-ext'),agent('other-identity','codex',{identity:'private'}),agent('server','claude-code',{entryType:'agent'} as never)];
  const transport={registerClient:vi.fn(async()=>{}),
    postChannelMessage:vi.fn(async(m:Partial<ChannelMessage>)=>{
      const existing=posted.find(x=>x.messageId===m.messageId);if(existing)return existing;
      posted.push(m as ChannelMessage);return m as ChannelMessage;
    }),postChannelAck:vi.fn(async(a:Omit<ChannelAck,'timestamp'>)=>{acks.push({...a,timestamp:0});})};
  const registry={listAgents:vi.fn(async()=>agents),
    listChannelConversations:vi.fn(async()=>[...new Set(messages.map(m=>m.conversationId))].map(conversationId=>({conversationId})) as never),
    getChannelConversation:vi.fn(async(id:string)=>({conversationId:id,messages:messages.filter(m=>m.conversationId===id),acknowledgements:acks.filter(a=>a.conversationId===id)}))};
  const options={registryUrl:'http://localhost:4999',gatewayUrl:'http://127.0.0.1:4997',identity:'global',projectPath:root,peers,statePath,tokenFile,transport,registry,log:(s:string)=>logs.push(s),now:()=>1000};
  let worker=new ModelWorker(options);
  const send=(content:string,extra:Partial<ChannelMessage>={})=>{
    const m:ChannelMessage={messageId:`m${messages.length+1}`,conversationId:'claude-chatgpt',fromAgentId:'claude-1',toAgentId:'chatgpt-worker',
      kind:'chat',content,createdAt:1,expectsResponse:true,identity:'global',...extra};messages.push(m);return m;
  };
  return {root,statePath,tokenFile,options,transport,registry,agents,messages,posted,acks,logs,send,get worker(){return worker;},
    restart:()=>{worker=new ModelWorker(options);},step:async()=>{await worker.tick();await worker.idle();}};
}

describe('model worker',()=>{
  it('registers both peers, frames the sender, answers in-thread and does not repeat messages',async()=>{
    const f=fixture(),m=f.send('Explain the parser.');await f.step();await f.step();
    expect(f.transport.registerClient.mock.calls.map(c=>(c as unknown as [RegistryEntry])[0]?.name)).toEqual(['ChatGPT worker','Gemini worker','ChatGPT worker','Gemini worker']);
    expect(f.worker.registration('chatgpt')).toMatchObject({agentId:'chatgpt-worker',clientInfo:{clientName:'chatgpt-worker',clientVersion:'chatgpt-worker'}});
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({url:'http://127.0.0.1:4997/v1/chat/completions',options:{method:'POST',headers:{authorization:'Bearer secret-token'}},body:{model:'chatgpt',stream:false}});
    expect(calls[0].body.messages[0].content).toContain('Claude chat (claude-1), project /project/claude');
    expect(calls[0].body.messages[0].content).toContain('@send <target>: <text>');
    expect(calls[0].body.messages[1]).toEqual({role:'user',content:m.content});
    expect(f.posted).toEqual([expect.objectContaining({replyTo:m.messageId,conversationId:m.conversationId,fromAgentId:'chatgpt-worker',toAgentId:'claude-1',content:'A useful answer.',expectsResponse:false})]);
    expect(f.acks.map(a=>a.state)).toEqual(['delivered_to_bridge','answered']);
    expect(statSync(f.statePath).mode&0o777).toBe(0o600);
  });

  it('uses research aliases only for ChatGPT and gives Gemini its worker framing',async()=>{
    const f=fixture();f.send('research: yes\nFind sources.');f.send('model: chatgpt:research\nMore sources.');
    f.send('research: yes\nExplain this.',{toAgentId:'gemini-worker',kind:'task_request'});await f.step();
    expect(calls.map(c=>c.body.model)).toEqual(['chatgpt:research','chatgpt:research','gemini']);
    expect(calls[0].body.messages.at(-1)?.content).toBe('Find sources.');
    expect(calls[2].body.messages[0].content).toMatch(/^@argon-worker\n/);
    expect(f.posted[2].kind).toBe('task_result');
    expect(parseModelDirectives('model: codex\nhello','gemini')).toEqual({model:'gemini',prompt:'hello'});
    f.send('chat: driver\nresearch: yes\nFind sources.');await f.step();
    expect(calls).toHaveLength(3);
    expect(f.posted.at(-1)?.content).toContain('chatgpt_fixed_chat_unsupported');
    expect(f.acks.at(-1)?.state).toBe('failed');
    expect(parseModelDirectives('research: yes\nchat: driver\nhello','chatgpt')).toEqual({model:'chatgpt:research',chat:'driver',prompt:'hello'});
  });

  it('persists prior turns across restarts, without leaking other senders or conversations',async()=>{
    const f=fixture();f.send('First question');await f.step();const first=f.posted[0].messageId;
    f.restart();responses.push({answer:'Second answer'});f.send('Follow up',{replyTo:first});await f.step();
    expect(calls[1].body.messages.slice(1)).toEqual([{role:'user',content:'First question'},{role:'assistant',content:'A useful answer.'},{role:'user',content:'Follow up'}]);
    f.send('Unrelated');f.send('Foreign sender',{fromAgentId:'codex-1',replyTo:first});
    f.send('Foreign thread',{conversationId:'different',replyTo:first});f.send('Foreign peer',{toAgentId:'gemini-worker',replyTo:first});await f.step();
    expect(calls.slice(2).map(c=>c.body.messages.length)).toEqual([2,2,2,2]);
  });

  it.each([[429,'rate_limit'],[503,'gemini_unavailable'],[503,'chatgpt_ui_unrecognized'],[503,'chatgpt_screen_in_use']])('maps HTTP %s %s to a safe failure and failed ACK',async(status,code)=>{
    const f=fixture();responses.push({status:status as number,error:{code,message:'private screen text secret-token'}});
    f.send('Task');await f.step();await f.step();
    expect(f.posted[0]).toMatchObject({kind:'error',content:`Model worker could not complete this request (${code}). Please try again later.`});
    expect(f.acks.at(-1)?.state).toBe('failed');expect(calls).toHaveLength(1);
    expect(JSON.stringify([f.posted,f.logs,readFileSync(f.statePath,'utf8')])).not.toMatch(/secret-token|private screen/);
  });

  it('does not echo unknown error codes, transport errors, or the bearer token',async()=>{
    const f=fixture();responses.push({status:503,error:{code:'secret-token',message:'screen text'}},{networkError:true},{answer:'Do not expose secret-token\n@send antigravity-worker: secret-token'});
    f.send('One');f.send('Two');f.send('Three');await f.step();
    expect(f.posted[0].content).toContain('(gateway_unavailable)');expect(f.posted[1].content).toContain('(gateway_unavailable)');
    expect(JSON.stringify([f.posted,f.logs,readFileSync(f.statePath,'utf8')])).not.toContain('secret-token');
    expect(f.posted.at(-1)?.content).toContain('[redacted]');
  });

  it('fails safely for missing tokens and invalid or empty gateway responses',async()=>{
    const f=fixture();rmSync(f.tokenFile);f.send('No token');await f.step();
    expect(calls).toHaveLength(0);expect(f.posted[0].content).toContain('(token_unavailable)');
    writeFileSync(f.tokenFile,'secret-token');responses.push({raw:'invalid private screen'},{answer:''});f.send('Invalid');f.send('Empty');await f.step();
    expect(f.posted.slice(1).every(m=>m.kind==='error'&&m.content.includes('(invalid_response)'))).toBe(true);
  });

  it('forwards as its own agent to IDs, peer names and exact project paths, then lists the sent text',async()=>{
    const f=fixture();responses.push({answer:'Done.\n@send antigravity-worker: Inspect this\n@send Gemini worker: Summarize\n@send /project/claude: Check result'});
    f.send('Coordinate');await f.step();
    const forwards=f.posted.filter(m=>!m.replyTo),reply=f.posted.at(-1)!;
    expect(forwards.map(m=>m.toAgentId)).toEqual(['antigravity-worker','gemini-worker','claude-1']);
    expect(forwards.every(m=>m.fromAgentId==='chatgpt-worker'&&m.expectsResponse&&m.requiresAck)).toBe(true);
    expect(forwards[1].content).toBe('@argon-worker\nSummarize');
    const hex=createHash('sha1').update(['chatgpt-worker','antigravity-worker'].sort().join('\n')).digest('hex');
    expect(forwards[0].conversationId).toBe(`${hex.slice(0,8)}-${hex.slice(8,12)}-4${hex.slice(13,16)}-${hex.slice(16,20)}-${hex.slice(20,32)}`);
    expect(reply.content).not.toContain('@send');expect(reply.content).toContain('Sent to antigravity-worker: Inspect this');
    expect(reply.content).toMatch(/^Done\.\n\nBridge messages:/);
  });

  it('caps an answer at five forwards, reporting additional directives',async()=>{
    const f=fixture();responses.push({answer:Array.from({length:7},(_,i)=>`@send antigravity-worker: message ${i}`).join('\n')});
    f.send('Coordinate');await f.step();
    expect(f.posted.filter(m=>!m.replyTo)).toHaveLength(5);expect(f.posted.at(-1)?.content.match(/five-message limit/g)).toHaveLength(2);
  });
  it('passes the target\'s answer to a forward back to the sender who asked, once',async()=>{
    const f=fixture();responses.push({answer:'Asked it.\n@send antigravity-worker: Is the parser correct?'});
    f.send('Check the parser with Antigravity');await f.step();
    const forward=f.posted.find(m=>!m.replyTo)!,answer=f.posted.find(m=>m.replyTo==='m1')!;
    f.messages.push({messageId:'agy-1',conversationId:forward.conversationId,replyTo:forward.messageId,fromAgentId:'antigravity-worker',fromAgentName:'Antigravity worker',
      toAgentId:'chatgpt-worker',kind:'chat',content:'The parser is fine.',createdAt:2,expectsResponse:false,identity:'global'});
    await f.step();await f.step();
    const relayed=f.posted.filter(m=>m.meta?.relayOf==='agy-1');
    expect(relayed).toHaveLength(1);
    expect(relayed[0]).toMatchObject({toAgentId:'claude-1',conversationId:'claude-chatgpt',replyTo:answer.messageId,expectsResponse:false});
    expect(relayed[0].content).toMatch(/^Antigravity worker answered ChatGPT worker's message \("Is the parser correct\?"\):\n\nThe parser is fine\.$/);
  });
  it('counts forwarding hops so model workers cannot @send to each other forever',async()=>{
    const f=fixture();responses.push({answer:'@send antigravity-worker: next'},{answer:'@send antigravity-worker: again'});
    f.send('First',{fromAgentId:'gemini-worker',meta:{modelWorkerHops:1}});await f.step();
    expect(f.posted.find(m=>!m.replyTo)?.meta).toMatchObject({modelWorkerHops:2});
    f.send('Loop',{fromAgentId:'gemini-worker',conversationId:'loop',meta:{modelWorkerHops:3}});await f.step();
    expect(f.posted.filter(m=>!m.replyTo)).toHaveLength(1);expect(f.posted.at(-1)?.content).toContain('forwarding chain limit');
  });

  it('rejects self, unknown, cross-identity, empty and ambiguous targets without guessing',async()=>{
    const f=fixture();f.agents.push(agent('duplicate','codex',{projectPath:'/project/claude'}));
    responses.push({answer:'@send chatgpt-worker: me\n@send unknown: hi\n@send other-identity: hi\n@send antigravity-worker: \n@send /project/claude: hi'});
    f.send('Coordinate');await f.step();expect(f.posted).toHaveLength(1);
    expect(f.posted[0].content).toContain('self-target');expect(f.posted[0].content).toContain('unknown target');
    expect(f.posted[0].content).toContain('empty message');expect(f.posted[0].content).toContain('ambiguous target');
  });

  it('redirects a Codex inner target to its single bridge',async()=>{
    const f=fixture();f.agents.push(agent('codex-bridge','codex',{projectPath:'/projects/codex-1',clientInfo:{clientName:'codex',clientVersion:'app-server-bridge'}}));
    responses.push({answer:'@send codex-1: Check it'});f.send('Coordinate');await f.step();expect(f.posted[0].toAgentId).toBe('codex-bridge');
  });

  it('refuses non-local, non-client, unknown, self and foreign-identity senders, and reads FYI without replying',async()=>{
    const f=fixture();for(const fromAgentId of ['stranger','server','missing','chatgpt-worker','other-identity'])f.send('Task',{fromAgentId});
    f.send('Foreign',{identity:'private'});f.send('FYI',{expectsResponse:false});await f.step();
    expect(calls).toHaveLength(0);expect(f.posted).toHaveLength(0);expect(f.acks).toEqual([expect.objectContaining({messageId:'m7',state:'displayed_to_client'})]);
    for(const fromAgentId of ['codex-1','antigravity-worker','gemini-worker'])f.send('Task',{fromAgentId});await f.step();expect(calls).toHaveLength(3);
  });

  it('runs one task at a time across peers, while polling and heartbeats remain live',async()=>{
    const f=fixture();responses.push({hold:true},{answer:'Gemini answer'});f.send('Slow');f.send('Next',{toAgentId:'gemini-worker'});
    await f.worker.tick();expect(calls).toHaveLength(1);
    await f.worker.tick();expect(calls).toHaveLength(1);expect(f.transport.registerClient).toHaveBeenCalledTimes(4);
    releases.shift()!();await f.worker.idle();expect(calls.map(c=>c.body.model)).toEqual(['chatgpt','gemini']);
  });

  it('fails an interrupted task without rerunning generation',async()=>{
    const f=fixture();writeFileSync(f.statePath,JSON.stringify({threads:{},started:{m1:1},pending:{},done:[]}));
    f.send('Interrupted');await f.step();expect(calls).toHaveLength(0);expect(f.posted[0].content).toContain('restarted while running');expect(f.acks.at(-1)?.state).toBe('failed');
  });

  it('recovers durable delivery after ACK failure without another generation or duplicate forwards',async()=>{
    const f=fixture();responses.push({answer:'OK\n@send antigravity-worker: Inspect'});
    const ack=f.transport.postChannelAck.getMockImplementation()!;let fail=true;
    f.transport.postChannelAck.mockImplementation(async a=>{if(a.state==='answered'&&fail){fail=false;throw new Error('secret-token');}await ack(a);});
    f.send('Task');await f.step();expect(f.posted).toHaveLength(2);expect(f.logs).not.toContain('secret-token');
    f.restart();f.registry.listChannelConversations.mockResolvedValue([] as never);await f.step();
    expect(calls).toHaveLength(1);expect(f.posted).toHaveLength(2);expect(f.acks.at(-1)?.state).toBe('answered');
    expect(JSON.parse(readFileSync(f.statePath,'utf8')).pending).toEqual({});
    expect(Object.keys(JSON.parse(readFileSync(f.statePath,'utf8')).threads)).toEqual([f.posted[1].messageId]);
  });

  it('keeps corrupt state closed instead of silently rerunning tasks',async()=>{
    const f=fixture();writeFileSync(f.statePath,'broken');f.send('Task');await expect(f.step()).rejects.toThrow('state is unreadable');expect(calls).toHaveLength(0);
  });

  it('allows local endpoints only, configures an 18-minute deadline, and exposes the CLI options',async()=>{
    const timeout=vi.spyOn(AbortSignal,'timeout');const f=fixture();f.send('Task');await f.step();expect(timeout).toHaveBeenCalledWith(MODEL_TIMEOUT_MS);
    expect(MODEL_TIMEOUT_MS).toBeGreaterThan(960_000);
    for(const url of ['https://example.com','http://example.com','http://127.0.0.1.evil','http://token@localhost','http://localhost?secret-token'])expect(()=>localModelUrl(url)).toThrow('local HTTP');
    expect(localModelUrl('http://[::1]:4997/v1/')).toBe('http://[::1]:4997/v1');
    expect(()=>new ModelWorker({...f.options,peers:['invalid' as ModelPeer]})).toThrow('Peers');
    const program=new Command();registerModelWorkerCommand(program);const start=program.commands[0].commands[0];
    expect(start.name()).toBe('start');expect(start.options.map(o=>o.long)).toEqual(['--peers','--gateway-url','--token-file','--registry-url']);
  });
});
