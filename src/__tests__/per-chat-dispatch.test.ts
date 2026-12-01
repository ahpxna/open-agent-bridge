import {createServer} from 'node:http';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';import {join} from 'node:path';import {randomUUID} from 'node:crypto';
import {it,expect} from 'vitest';
import {AstraDispatcher,DeliveryJournal} from '../gemini-web/dispatcher.js';
import {SessionRouter} from '../gemini-web/session-router.js';
import type {AgentRegistration,ChannelMessage} from '../types/messages.js';
it('dispatches two source chats independently and finds completed Gemini replies after restart',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'oab-dispatch-multi-'));const sessions=new Map<string,string>();let createCount=0;
 const api={async read(id:string){return{id,cwd:sessions.get(id)!};},async create(cwd:string){createCount++;const id=randomUUID();sessions.set(id,cwd);return id;},async name(){}};
 const router=new SessionRouter(join(dir,'routes'),api,()=>[]);let journal=new DeliveryJournal(join(dir,'dispatch'));
 const clients=['a','b'].map(agentId=>({agentId,entryType:'client',projectPath:'/project',projectName:'Same project',clientInfo:{clientName:'claude-code',clientVersion:'test'},sessionContext:{provider:'claude',sessionId:randomUUID()}} as AgentRegistration));
 const task=(from:string):ChannelMessage=>({fromAgentId:from,toAgentId:'astra-audit',conversationId:from,messageId:from,kind:'task_request',content:from+' only',createdAt:1});
 const snapshots:any[]=[{conversationId:'a',messages:[task('a')],acknowledgements:[]},{conversationId:'b',messages:[task('b')],acknowledgements:[]}];
 const server=createServer(async(req,res)=>{
  const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));res.setHeader('Content-Type','application/json');
  if(req.url==='/agents')res.end(JSON.stringify(req.method==='GET'?clients:{}));
  else if(req.url==='/channel/conversations')res.end(JSON.stringify(snapshots));
  else if(req.url?.startsWith('/channel/conversations/'))res.end(JSON.stringify(snapshots.find(x=>x.conversationId===req.url!.split('/').at(-1))));
  else if(req.url==='/channel/acks')res.end('{}');
  else{res.statusCode=404;res.end('{}');}
 });
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));const port=(server.address() as any).port;
 const deliveries:Array<{thread:string;text:string}>=[];
 const deliver=async(thread:string,prompt:string)=>{const file=JSON.parse(prompt.match(/envelope at (".*?") and/)![1]);deliveries.push({thread,text:readFileSync(file,'utf8')});};
 const options={registryUrl:`http://127.0.0.1:${port}`,codexBinary:'unused',instructionsPath:'/guide'};
 try{
  let d=new AstraDispatcher(journal,router,options,deliver);await d.tick();expect(deliveries).toHaveLength(2);expect(deliveries[0].thread).not.toBe(deliveries[1].thread);expect(createCount).toBe(2);
  const firstThread=deliveries[0].thread;
  snapshots[0].messages.push({fromAgentId:'astra-audit',toAgentId:'gemini-web-argon',messageId:'g',conversationId:'a',kind:'task_request',content:'public task'}, {fromAgentId:'gemini-web-argon',toAgentId:'astra-audit',messageId:'r',replyTo:'g',conversationId:'a',kind:'task_result',content:'answer',expectsResponse:false});
  snapshots[0].acknowledgements.push({messageId:'g',state:'answered'});
  journal.close();journal=new DeliveryJournal(join(dir,'dispatch'));d=new AstraDispatcher(journal,router,options,deliver);
  await d.tick();await d.tick();expect(deliveries).toHaveLength(3);expect(deliveries[2].thread).toBe(firstThread);expect(deliveries[2].text).toContain('Do not echo a reply to Gemini');expect(createCount).toBe(2);
 }finally{journal.close();router.close();server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));rmSync(dir,{recursive:true,force:true});}
});
