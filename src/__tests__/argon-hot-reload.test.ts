import {mkdirSync,mkdtempSync,rmSync,utimesSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {it,expect} from 'vitest';
import {buildStamp,runArgonCall} from '../mcp/argon-tools.js';
import type {AgentRegistration} from '../types/messages.js';

it('stamps the newest workflow build file, so a chat bridge started earlier notices a rebuild',()=>{
 const root=mkdtempSync(join(tmpdir(),'argon-stamp-'));
 try{
  expect(buildStamp(root)).toBe(0);
  for(const dir of ['gemini-web','mcp'])mkdirSync(join(root,dir));
  writeFileSync(join(root,'gemini-web','a.js'),'');writeFileSync(join(root,'mcp','b.js'),'');writeFileSync(join(root,'mcp','notes.txt'),'');
  utimesSync(join(root,'gemini-web','a.js'),1000,1000);utimesSync(join(root,'mcp','b.js'),2000,2000);utimesSync(join(root,'mcp','notes.txt'),9000,9000);
  expect(buildStamp(root)).toBe(2000_000);
  utimesSync(join(root,'gemini-web','a.js'),3000,3000);
  expect(buildStamp(root)).toBe(3000_000);
 }finally{rmSync(root,{recursive:true,force:true});}
});

it('runs one argon tool call for the given chat on the current build and returns its marked result',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'argon-call-'));const old=process.env.OAB_GEMINI_STATE;process.env.OAB_GEMINI_STATE=join(dir,'jobs');
 try{
  const agent={agentId:'claude-a',projectPath:dir,identity:'global',sessionContext:{provider:'claude',sessionId:'11111111-1111-4111-8111-111111111111'}} as AgentRegistration;
  const call=async(name:string,input:unknown)=>{
   const out=await runArgonCall(JSON.stringify({name,input,agent,registryUrl:'http://127.0.0.1:9'}));
   expect(out.startsWith('OAB-ARGON-RESULT ')).toBe(true);
   return JSON.parse(out.slice('OAB-ARGON-RESULT '.length)) as {isError?:boolean;content:Array<{text:string}>};
  };
  // The real handler ran for this chat: an unbound test project gets the handler's own refusal.
  const status=await call('argon_availability',{action:'status',provider:'gemini'});
  expect(status.content[0].text).toContain('No active exact Gemini Task binding for this project');
  const missing=await call('argon_nonexistent',{});
  expect(missing.isError).toBe(true);expect(missing.content[0].text).toContain('Unknown argon tool argon_nonexistent');
 }finally{if(old===undefined)delete process.env.OAB_GEMINI_STATE;else process.env.OAB_GEMINI_STATE=old;rmSync(dir,{recursive:true,force:true});}
});
