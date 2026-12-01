import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, afterEach, describe, it, expect } from 'vitest';
import { GeminiWebStore, chatUrl } from '../gemini-web/store.js';
import { GeminiWebRelay, localRegistry } from '../gemini-web/relay.js';
import type { ChannelMessage } from '../types/messages.js';
const URL = 'https://gemini.google.com/app/abcd1234';
const message = (id='one', conversationId='plan'): ChannelMessage => ({
  messageId:id,conversationId,fromAgentId:'astra-exact',toAgentId:'gemini-web-argon',identity:'personal',
  kind:'task_request',content:'Review this public arithmetic example: 2+2.',createdAt:1,
});
describe('Gemini web durable queue',()=>{
  let dir:string, db:string, store:GeminiWebStore, now:number;
  beforeEach(()=>{dir=mkdtempSync(join(tmpdir(),'oab-web-'));db=join(dir,'queue.sqlite');now=10000;store=new GeminiWebStore(db,()=>now);store.bind('plan',URL,'Personal account');});
  afterEach(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  it('rejects fresh chats, credentials, other domains and URL parameters',()=>{
    for (const u of ['https://gemini.google.com/app','http://gemini.google.com/app/abc','https://evil.test/app/abc',URL+'?token=x',URL+'#x','https://user:pass@gemini.google.com/app/abc']) expect(()=>chatUrl(u)).toThrow();
  });
  it('does not enqueue an unbound conversation or expired message',()=>{
    expect(()=>store.enqueue(message('x','unknown'))).toThrow(/bound/);
    expect(()=>store.enqueue({...message(),expiresAt:now})).toThrow(/expired/);
  });
  it('uses a global default for new chats without manual per-session binding',()=>{
    store.bind('*',URL,'Personal account');
    store.enqueue(message('new-project','new-claude-session'));
    expect(store.get('new-project')?.chatUrl).toBe(URL);
    expect(()=>store.bind('*',URL+'f','changed')).toThrow(/unfinished/);
  });
  it('persists and deduplicates requests across restart',()=>{
    expect(store.enqueue(message())).toBe(true);store.close();store=new GeminiWebStore(db,()=>now);
    expect(store.enqueue(message())).toBe(false);expect(store.list()).toHaveLength(1);
    expect(()=>store.enqueue({...message(),content:'different'})).toThrow(/collision/);
  });
  it('gives only one process a lease for the same chat',()=>{
    store.bind('other',URL,'Personal account');store.enqueue(message());store.enqueue(message('two','other'));
    const other = new GeminiWebStore(db,()=>now);
    try { expect(store.claim()?.id).toBe('one');expect(other.claim()).toBeUndefined(); }
    finally {other.close();}
  });
  it('locks the shared browser across different chat URLs and processes',()=>{
    store.bind('other','https://gemini.google.com/app/ffff','Personal account');
    store.enqueue(message());store.enqueue(message('two','other'));
    const other=new GeminiWebStore(db,()=>now);
    try{
      expect(store.ready()).toHaveLength(1);
      const job=store.claim()!;
      expect(other.claim(600000,'two')).toBeUndefined();expect(other.ready()).toEqual([]);
      store.block(job.id,job.token!,'Manual inspection required');
      expect(other.claim(600000,'two')).toBeUndefined();
      store.resolve(job.id,'Cancelled after checking browser',true);
      expect(other.claim(600000,'two')?.id).toBe('two');
    }finally{other.close();}
  });
  it('can recover an expired lease only before browser submission begins',()=>{
    store.enqueue(message());const a=store.claim(1000)!;now+=1001;
    const b=store.claim()!;expect(b.id).toBe(a.id);expect(b.token).not.toBe(a.token);
    expect(()=>store.checkpoint(a.id,a.token!,'submitting',URL,'Argon','high')).toThrow(/lease/);
  });
  it('never resends after a crash around the browser click',()=>{
    store.enqueue(message());store.enqueue(message('two'));const j=store.claim(1000)!;
    store.checkpoint(j.id,j.token!,'submitting',URL,'Argon','high');now+=1001;
    expect(store.claim()).toBeUndefined();expect(store.get(j.id)?.state).toBe('blocked');
    store.close();store=new GeminiWebStore(db,()=>now);expect(store.claim()).toBeUndefined();
    store.resolve(j.id,'Manually recovered answer from the same chat');expect(store.claim()?.id).toBe('two');
  });
  it('refuses wrong chat, wrong model, premature completion and stale capabilities',()=>{
    store.enqueue(message());const j=store.claim()!;
    expect(()=>store.checkpoint(j.id,j.token!,'submitting',URL,'Flash','high')).toThrow(/Wrong/);
    expect(()=>store.checkpoint(j.id,j.token!,'submitting',URL+'f','Argon','high')).toThrow(/Wrong/);
    expect(()=>store.complete(j.id,j.token!,'x')).toThrow(/submitted/);
    expect(()=>store.checkpoint(j.id,j.token!,'submitting',URL,'Argon','medium')).toThrow(/thinking/);
    expect(()=>store.checkpoint(j.id,'wrong','submitting',URL,'Argon','high')).toThrow(/lease/);
  });
  it('atomically persists a correlated reply and survives a failed network delivery',()=>{
    store.enqueue(message());const j=store.claim()!;
    store.checkpoint(j.id,j.token!,'submitting',URL,'Argon','high');store.checkpoint(j.id,j.token!,'submitted',URL,'Argon','high');store.complete(j.id,j.token!,'4');
    const first=store.outbox()[0];store.close();store=new GeminiWebStore(db,()=>now);
    expect(store.outbox()[0]).toEqual(first);
    expect(first.payload).toMatchObject({toAgentId:'astra-exact',fromAgentId:'gemini-web-argon',replyTo:'one',conversationId:'plan',kind:'task_result',expectsResponse:false});
    store.sent(first.id);expect(store.outbox()).toEqual([]);
  });
  it('blocks the chat on login/quota/approval errors without leaking the worker token',()=>{
    store.enqueue(message());const j=store.claim()!;store.block(j.id,j.token!,'Browser approval unavailable');
    expect(store.claim()).toBeUndefined();expect(JSON.stringify(store.list())).not.toContain(j.token!);
    store.resolve(j.id,'Cancelled by operator',true);expect(store.outbox()[0].payload.kind).toBe('error');
  });
  it('pins the binding while work is unfinished',()=>{
    store.enqueue(message());expect(()=>store.bind('plan',URL+'f','another account')).toThrow(/unfinished/);
  });
  it('filters exact recipient, identity and allowed senders before accepting a task',()=>{
    const relay=new GeminiWebRelay(store,{registryUrl:'http://localhost:4999',agentId:'gemini-web-argon',identity:'personal',allowedSenders:['astra-exact'],projectPath:'/tmp'});
    expect(relay.accepts(message())).toBe(true);
    for(const m of [{...message(),identity:'other'},{...message(),toAgentId:undefined},{...message(),fromAgentId:'evil'},{...message(),kind:'task_result' as const}]) expect(relay.accepts(m)).toBe(false);
  });
  it('does not connect the relay to a remote registry',()=>{
    expect(()=>localRegistry('https://example.com')).toThrow();
    expect(()=>localRegistry('http://user:pass@localhost:4999')).toThrow();
    expect(localRegistry('http://127.0.0.1:4999')).toBe('http://127.0.0.1:4999');
  });
});

it('a worker can claim only its own job without taking a different source task',()=>{
 const dir=mkdtempSync(join(tmpdir(),'oab-select-'));const s=new GeminiWebStore(join(dir,'db'));
 try{
  s.bind('*','https://gemini.google.com/app/abc','test');
  const msg=(id:string):ChannelMessage=>({messageId:id,conversationId:id,fromAgentId:'a',toAgentId:'gemini-web-argon',kind:'task_request',content:'test',createdAt:1});
  s.enqueue(msg('first'));s.enqueue(msg('second'));
  expect(s.claim(600000,'absent')).toBeUndefined();expect(s.claim(600000,'second')?.id).toBe('second');expect(s.claim(600000,'first')).toBeUndefined();expect(s.ready()).toHaveLength(0);
 }finally{s.close();rmSync(dir,{recursive:true,force:true});}
});
