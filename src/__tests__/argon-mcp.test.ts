import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {it,expect} from 'vitest';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {GeminiWebStore} from '../gemini-web/store.js';
import {registerArgonTools} from '../mcp/argon-tools.js';
import type {AgentRegistration} from '../types/messages.js';

it('exposes the actual MCP job schema and scopes result/audit operations to request chat metadata',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'argon-mcp-'));const path=join(dir,'jobs');
 const old=process.env.OAB_GEMINI_STATE;process.env.OAB_GEMINI_STATE=path;
 const seed=new GeminiWebStore(path);seed.bind('*','https://gemini.google.com/app/abc','test');
 seed.enqueue({messageId:'job-a',conversationId:'a',fromAgentId:'a',toAgentId:'gemini-web-argon',kind:'task_request',content:'Test',createdAt:Date.now()});
 const lease=seed.claim(900000,'job-a')!;
 seed.checkpoint('job-a',lease.token!,'submitting',lease.chatUrl,'Argon','high');
 seed.checkpoint('job-a',lease.token!,'submitted',lease.chatUrl,'Argon','high');
 seed.complete('job-a',lease.token!,'Answer to review');seed.close();
 const server=new McpServer({name:'argon-test',version:'1'});
 registerArgonTools(server,async meta=>{
   if(typeof meta?.threadId!=='string')throw Error('Exact identity missing');
   return {agentId:meta.threadId,sessionContext:{provider:'codex',sessionId:meta.threadId}} as AgentRegistration;
 },'http://127.0.0.1:1'); // A read/audit operation must not contact the registry.
 const client=new Client({name:'argon-test-client',version:'1'});
 const [a,b]=InMemoryTransport.createLinkedPair();
 try{
  await server.connect(a);await client.connect(b);
  expect((await client.listTools()).tools.map(t=>t.name).sort()).toEqual(['argon_availability','argon_change','argon_hold','argon_job','argon_jobs','argon_plan','argon_project','argon_submit']);
  const call=(args:Record<string,unknown>,owner='a')=>client.callTool({name:'argon_job',arguments:args,_meta:{threadId:owner}});
  const body=(r:any)=>JSON.parse(r.content[0].text);
  expect(body(await call({id:'job-a',action:'result',limit:6}))).toMatchObject({text:'Answer',reviewStatus:'pending',nextOffset:6,untrusted:true});
  expect((await call({id:'job-a',action:'audit',verdict:'accepted',evidence:['Inspected exact answer.']},'b')).isError).toBe(true);
  expect((await call({id:'job-a',action:'audit',verdict:'accepted'})).isError).toBe(true);
  expect(body(await call({id:'job-a',action:'audit',verdict:'accepted',evidence:['Compared exact result with task fixture.']}))).toMatchObject({reviewStatus:'accepted',needsAudit:false});
  expect((await client.callTool({name:'argon_jobs',arguments:{}})).isError).toBe(true);
 }finally{
  await client.close();await server.close();
  if(old===undefined)delete process.env.OAB_GEMINI_STATE;else process.env.OAB_GEMINI_STATE=old;
  rmSync(dir,{recursive:true,force:true});
 }
});
