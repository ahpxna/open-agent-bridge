import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {it,expect} from 'vitest';
import {ArgonJobs} from '../gemini-web/jobs.js';
import {GeminiWebStore} from '../gemini-web/store.js';
import type {AgentRegistration,ChannelMessage} from '../types/messages.js';

it('keeps jobs per chat, survives restart, deduplicates retries, and never leaks another owner result',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'argon-jobs-'));const path=join(dir,'jobs');let store=new GeminiWebStore(path);
 const owner=(id:string)=>({agentId:id,sessionContext:{provider:'claude',sessionId:id},identity:'global'} as AgentRegistration);
 const posted:ChannelMessage[]=[];const post=async(m:ChannelMessage)=>{posted.push(m);return m;};
 try{
  store.bind('*','https://gemini.google.com/app/abc','test');
  let a=new ArgonJobs(store,owner('a'),post);const b=new ArgonJobs(store,owner('b'),post);
  const first=await a.submit('outline','Public outline') as any;
  expect(await a.submit('outline','Public outline')).toMatchObject({id:first.id,reused:true});
  expect(posted).toHaveLength(1);
  await expect(a.submit('outline','Different request')).rejects.toThrow('different prompt');
  const second=await b.submit('outline','Public outline') as any;
  expect(second.id).not.toBe(first.id);expect(a.list()).toHaveLength(1);expect(b.list()).toHaveLength(1);
  expect(()=>b.result(first.id)).toThrow('not found');expect(()=>b.cancel(first.id)).toThrow('not found');
  const leased=a.claim(first.id) as any;
  expect(()=>a.cancel(first.id)).toThrow('Only queued');
  expect(b.claim(second.id)).toMatchObject({idle:true});
  a.checkpoint(first.id,leased.token,'submitting','https://gemini.google.com/app/abc','Argon','high');
  a.checkpoint(first.id,leased.token,'submitted','https://gemini.google.com/app/abc','Argon','high');
  a.complete(first.id,leased.token,'1234567890');
  store.close();store=new GeminiWebStore(path);a=new ArgonJobs(store,owner('a'),post);
  expect(a.result(first.id,0,4)).toMatchObject({text:'1234',nextOffset:4,totalChars:10,needsAudit:true});
  expect(a.result(first.id,8,4)).toMatchObject({text:'90',nextOffset:null});
  expect(JSON.stringify(a.list())).not.toContain(leased.token);
  expect(await a.submit('outline','Public outline')).toMatchObject({state:'completed',reused:true});
  expect(()=>a.audit(first.id,'accepted',[])).toThrow('evidence');
  expect(()=>a.audit(first.id,'accepted',['   '])).toThrow('evidence');
  expect(a.audit(first.id,'needs_changes',['Actual result has 10 characters; required 12.'])).toMatchObject({reviewStatus:'needs_changes',needsAudit:false});
  const b2=new ArgonJobs(store,owner('b'),post);
  expect(()=>b2.audit(first.id,'accepted',['Wrong owner'])).toThrow('not found');
  expect(()=>b2.audit(second.id,'accepted',['Not completed'])).toThrow('completed');
  expect(a.audit(first.id,'accepted',['Read exact stored answer; all ten expected characters match.'])).toMatchObject({reviewStatus:'accepted',needsAudit:false});
  store.close();store=new GeminiWebStore(path);a=new ArgonJobs(store,owner('a'),post);
  expect(a.result(first.id).audit?.evidence).toEqual(['Read exact stored answer; all ten expected characters match.']);
  expect(new ArgonJobs(store,owner('b'),post).cancel(second.id)).toMatchObject({state:'cancelled'});
  expect(store.outbox().find(item=>item.payload.replyTo===second.id)?.payload.meta?.needsAudit).toBe(false);
  expect(()=>new ArgonJobs(store,{agentId:'unknown'} as AgentRegistration,post)).toThrow('identity');
 }finally{store.close();rmSync(dir,{recursive:true,force:true});}
});
