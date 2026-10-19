import {createServer} from 'node:http';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {it,expect} from 'vitest';
import {AstraDispatcher,DeliveryJournal} from '../gemini-web/dispatcher.js';
import {SessionRouter} from '../gemini-web/session-router.js';
import {GeminiWebStore} from '../gemini-web/store.js';

it('wakes only the originating Claude chat without any Codex call, including after restart',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'oab-claude-gemini-'));
 const store=new GeminiWebStore(join(dir,'jobs'));let journal=new DeliveryJournal(join(dir,'dispatch'));
 const unavailable=async():Promise<never>=>{throw Error('Codex unavailable');};
 const router=new SessionRouter(join(dir,'routes'),{read:unavailable,create:unavailable,name:unavailable},()=>[]);
 const messages:any[]=[];let clients:any[]=[{agentId:'claude-a',entryType:'client',identity:'global',sessionContext:{provider:'claude',sessionId:'source-a'}}];
 const server=createServer(async(req,res)=>{
  const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
  res.setHeader('Content-Type','application/json');
  if(req.url==='/agents')res.end(JSON.stringify(clients));
  else if(req.url==='/channel/messages'){
   const m=JSON.parse(Buffer.concat(chunks).toString());messages.push(m);res.end(JSON.stringify(m));
  }else{res.statusCode=404;res.end('{}');}
 });
 await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
 const options={registryUrl:`http://127.0.0.1:${(server.address() as any).port}`,codexBinary:'/missing-codex',instructionsPath:'/guide'};
 try{
  store.bind('*','https://gemini.google.com/app/abcd','dedicated account');
  store.enqueue({messageId:'job-a',conversationId:'conv-a',fromAgentId:'claude-a',toAgentId:'gemini-web-argon',kind:'task_request',content:'public test',createdAt:Date.now()});
  let dispatcher=new AstraDispatcher(journal,router,options,unavailable);
  await dispatcher.wakeGemini(store.get('job-a')!);
  journal.close();journal=new DeliveryJournal(join(dir,'dispatch'));
  dispatcher=new AstraDispatcher(journal,router,options,unavailable);
  await dispatcher.wakeGemini(store.get('job-a')!);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toMatchObject({fromAgentId:'gemini-web-argon',toAgentId:'claude-a',conversationId:'conv-a',kind:'chat',expectsResponse:false});
  expect(messages[0].content).toContain('Claim ONLY job ID "job-a"');
  expect(router.list()).toHaveLength(0);
  store.enqueue({messageId:'job-b',conversationId:'conv-b',fromAgentId:'claude-b',toAgentId:'gemini-web-argon',kind:'task_request',content:'public test',createdAt:Date.now()});
  await expect(dispatcher.wakeGemini(store.get('job-b')!)).rejects.toThrow('sender unavailable');
  expect(journal.has('gemini:job-b')).toBe(false);
  clients=[{agentId:'claude-b',entryType:'client',identity:'other',sessionContext:{provider:'claude',sessionId:'source-b'}}];
  await expect(dispatcher.wakeGemini(store.get('job-b')!)).rejects.toThrow('sender unavailable');
  expect(messages).toHaveLength(1);
 }finally{
  store.close();journal.close();router.close();server.closeAllConnections();
  await new Promise<void>(r=>server.close(()=>r()));rmSync(dir,{recursive:true,force:true});
 }
});
