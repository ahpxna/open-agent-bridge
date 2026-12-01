import {createServer} from 'node:http';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {it,expect} from 'vitest';
import {GeminiWebStore} from '../gemini-web/store.js';
import {GeminiWebRelay} from '../gemini-web/relay.js';
import type {ChannelMessage} from '../types/messages.js';

it('reconciles an offline task and retries an unacknowledged result without duplicating it',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'oab-relay-'));
 const path=join(dir,'web.sqlite');
 let store=new GeminiWebStore(path);
 const request:ChannelMessage={messageId:'request',conversationId:'plan',fromAgentId:'astra',toAgentId:'gemini-web-argon',kind:'task_request',content:'Public test only',createdAt:1};
 const results=new Map<string,unknown>();let registrations=0;let failAck=true;
 const server=createServer(async(req,res)=>{
  const chunks:Buffer[]=[];for await(const part of req) chunks.push(Buffer.from(part));
  const body=chunks.length?JSON.parse(Buffer.concat(chunks).toString()):undefined;
  res.setHeader('Content-Type','application/json');
  if(req.url==='/agents'){registrations++;res.end('{}');}
  else if(req.url==='/channel/conversations?pending=true')res.end(JSON.stringify([{conversationId:'plan'}]));
  else if(req.url==='/channel/conversations/plan')res.end(JSON.stringify({conversationId:'plan',messages:[request],acknowledgements:[]}));
  else if(req.url==='/channel/messages'){results.set(body.messageId,body);res.end(JSON.stringify(body));}
  else if(req.url==='/channel/acks'){
   if(body.state==='answered'&&failAck){failAck=false;res.statusCode=503;}
   res.end('{}');
  }else{res.statusCode=404;res.end('{}');}
 });
 await new Promise<void>((r,j)=>{server.once('error',j);server.listen(0,'127.0.0.1',r);});
 const address=server.address() as {port:number};
 const options={registryUrl:`http://127.0.0.1:${address.port}`,agentId:'gemini-web-argon',identity:'global',allowedSenders:['astra'],projectPath:'/tmp'};
 try{
  store.bind('plan','https://gemini.google.com/app/abc','test-account');
  let relay=new GeminiWebRelay(store,options);await relay.tick();
  const job=store.claim()!;expect(job.message.messageId).toBe('request');
  store.checkpoint(job.id,job.token!,'submitting',job.chatUrl,'Argon','high');
  store.checkpoint(job.id,job.token!,'submitted',job.chatUrl,'Argon','high');
  store.complete(job.id,job.token!,'Result from a simulated approved worker');
  await expect(relay.tick()).rejects.toThrow(/503/);expect(store.outbox()).toHaveLength(1);
  store.close();store=new GeminiWebStore(path);relay=new GeminiWebRelay(store,options);
  await relay.tick();expect(results.size).toBe(1);expect(store.outbox()).toHaveLength(0);expect(registrations).toBe(3);
 }finally{
  store.close();server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));rmSync(dir,{recursive:true,force:true});
 }
});
