import {mkdirSync,mkdtempSync,realpathSync,rmSync,symlinkSync,unlinkSync,writeFileSync} from 'node:fs';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {afterEach,it,expect} from 'vitest';
import {SessionRouter,sessionContext,sourcePath,type ThreadApi} from '../gemini-web/session-router.js';
import type {AgentRegistration} from '../types/messages.js';
const clean:Array<()=>void>=[];afterEach(()=>{for(const fn of clean.splice(0).reverse())fn();});
function setup(){
 const dir=mkdtempSync(join(tmpdir(),'oab-router-'));clean.push(()=>rmSync(dir,{recursive:true,force:true}));
 const ids=new Map<string,string>();let creates=0;const names:string[]=[];
 const api:ThreadApi={async read(id){if(!ids.has(id))throw Error('not found');return{id,cwd:ids.get(id)!};},async create(cwd){creates++;const id=randomUUID();ids.set(id,cwd);return id;},async name(id,title){names.push(title);}};
 const path=join(dir,'routes.sqlite');const imports:any[]=[];
 const open=()=>{const router=new SessionRouter(path,api,()=>imports);clean.push(()=>router.close());return router;};
 const sender=(id=randomUUID(),cwd='/project')=>({agentId:'claude-'+id,projectPath:cwd,projectName:'Same title',identity:'global',sessionContext:{provider:'claude',sessionId:id,transcriptPath:'/transcripts/'+id+'.jsonl'}} as AgentRegistration);
 return {dir,ids,api,names,imports,open,sender,creates:()=>creates};
}
it('reuses exact imported context instead of same-name or same-project chats',async()=>{
 const x=setup(),s=x.sender();const imported=randomUUID(),decoy=randomUUID();x.ids.set(imported,'/project');x.ids.set(decoy,'/project');
 x.imports.push({source_path:sourcePath(s.sessionContext!,'/project'),imported_thread_id:imported,imported_at:1,title:'Same title'}, {source_path:'/other/'+randomUUID()+'.jsonl',imported_thread_id:decoy,imported_at:2,title:'Same title'});
 const router=x.open();expect(await router.route(s,'first')).toBe(imported);expect(await router.route(s,'second')).toBe(imported);expect(x.creates()).toBe(0);
 expect(x.open().conversation('second')).toBe(imported);
});
it('creates once per source chat across repeated jobs and router restart',async()=>{
 const x=setup(),s=x.sender();const first=await x.open().route(s,'one');expect(await x.open().route(s,'two')).toBe(first);expect(x.creates()).toBe(1);expect(x.names).toHaveLength(1);
});
it('separates concurrent chats with identical project and title',async()=>{
 const x=setup(),router=x.open();const results=await Promise.all([router.route(x.sender(),'a'),router.route(x.sender(),'b')]);expect(new Set(results).size).toBe(2);expect(x.creates()).toBe(2);
});
it('never creates twice when two processes race for the same source',async()=>{
 const x=setup(),s=x.sender();const results=await Promise.allSettled([x.open().route(s,'a'),x.open().route(s,'a')]);expect(x.creates()).toBe(1);expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1);
 expect(await x.open().route(s,'b')).toBe(x.open().conversation('a'));
});
it('holds an uncertain creation after restart instead of creating another chat',async()=>{
 const x=setup(),s=x.sender();let attempts=0;x.api.create=async()=>{attempts++;throw Error('response lost');};
 await expect(x.open().route(s,'a')).rejects.toThrow('response lost');await expect(x.open().route(s,'a')).rejects.toThrow('unresolved');expect(attempts).toBe(1);
});
it('holds a broken imported target until an explicit fresh pairing repairs it in the same folder',async()=>{
 const x=setup(),s=x.sender();x.imports.push({source_path:sourcePath(s.sessionContext!,'/project'),imported_thread_id:randomUUID(),imported_at:1});
 await expect(x.open().route(s,'a')).rejects.toThrow('not found');expect(x.creates()).toBe(0);
 const old=x.imports[0].imported_thread_id,router=x.open();
 await expect(router.pair(s,{fresh:true,reason:''})).rejects.toThrow('reason');
 const paired=await router.pair(s,{fresh:true,reason:'broken context window'});
 expect(paired).toMatchObject({cwd:'/project',state:'bound',origin:'created'});expect(paired.thread_id).not.toBe(old);
 expect(router.partner(s)?.threadId).toBe(paired.thread_id);
 expect(await x.open().route(s,'repaired')).toBe(paired.thread_id);expect(x.creates()).toBe(1);
 expect(x.imports[0].imported_thread_id).toBe(old);
});
it('refuses missing source identity and a conversation collision',async()=>{
 const x=setup(),router=x.open();await expect(router.route({...x.sender(),sessionContext:undefined},'x')).rejects.toThrow('exact source');
 await router.route(x.sender(),'shared');await expect(router.route(x.sender(),'shared')).rejects.toThrow('different source');
});
it('uses a Codex sender own thread, never makes a partner for it',async()=>{
 const x=setup(),s=x.sender();s.sessionContext!.provider='codex';x.ids.set(s.sessionContext!.sessionId,'/project');expect(await x.open().route(s,'x')).toBe(s.sessionContext!.sessionId);expect(x.creates()).toBe(0);
});
it('extracts stable transcript IDs and resolves exact canonical or legacy socket identities',async()=>{
 const id=randomUUID();expect(sessionContext({CLAUDE_CODE_SESSION_LOG:'/p/'+id+'.jsonl',CLAUDE_CODE_SESSION_ID:'remote-session'})).toMatchObject({sessionId:id,provider:'claude'});
 const {dir}=setup();
 const previousHome=process.env.HOME;process.env.HOME=dir;
 clean.push(()=>{if(previousHome===undefined)delete process.env.HOME;else process.env.HOME=previousHome;});
 const socket=join(dir,'s'),alias=join(dir,'a');
 const server=createServer();
 await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(socket,resolve);});
 try{
  symlinkSync(socket,alias);
  const records=join(dir,'AgentBridge/runtime/claude-identities');mkdirSync(records,{recursive:true});
  const file=(p:string)=>join(records,createHash('sha256').update(p).digest('hex')+'.json');
  const canonical=file(realpathSync(socket)),legacy=file(alias);
  const env={CLAUDE_CODE_MESSAGING_SOCKET:alias};
  const record=JSON.stringify({provider:'claude',sessionId:id});
  expect(sessionContext(env,'claude')).toBeUndefined();
  writeFileSync(canonical,record);
  expect(sessionContext(env,'claude')).toMatchObject({provider:'claude',sessionId:id});
  writeFileSync(legacy,record);
  expect(sessionContext(env,'claude')).toMatchObject({sessionId:id});
  writeFileSync(legacy,JSON.stringify({provider:'claude',sessionId:randomUUID()}));
  expect(sessionContext(env,'claude')).toBeUndefined();
  writeFileSync(legacy,'{');
  expect(sessionContext(env,'claude')).toBeUndefined();
  writeFileSync(legacy,record);unlinkSync(canonical);
  expect(sessionContext(env,'claude')).toMatchObject({sessionId:id});
 }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));}
});

it('keeps eleven projects independent over repeated calls and a restart',async()=>{
 const x=setup();const senders=Array.from({length:11},(_,i)=>x.sender(randomUUID(),'/project-'+i));
 const router=x.open();const first=await Promise.all(senders.map((s,i)=>router.route(s,'project-'+i)));
 expect(new Set(first).size).toBe(11);
 const restarted=x.open();expect(await Promise.all(senders.map((s,i)=>restarted.route(s,'repeat-'+i)))).toEqual(first);expect(x.creates()).toBe(11);
});
it('a Claude client does not inherit an outer Codex chat identity',()=>{
 const claude=randomUUID(),codex=randomUUID();expect(sessionContext({CODEX_THREAD_ID:codex,CLAUDE_CODE_SESSION_ID:claude},'claude')).toMatchObject({provider:'claude',sessionId:claude});
});
it('delivers even when naming a not-yet-persisted created chat fails, and names it later',async()=>{
 const x=setup(),s=x.sender();let fail=true;x.api.name=async(_id,title)=>{if(fail)throw Error('thread not loaded');x.names.push(title);};
 const first=await x.open().route(s,'one');expect(first).toBeTruthy();expect(x.names).toHaveLength(0);
 fail=false;expect(await x.open().route(s,'two')).toBe(first);expect(x.names).toHaveLength(1);expect(x.creates()).toBe(1);
});
it('routes to a created partner Codex has not persisted yet, but never to an unreadable imported one',async()=>{
 const x=setup(),s=x.sender();const first=await x.open().route(s,'one');
 const read=x.api.read;x.api.read=async()=>{throw Error('{"code":-32600,"message":"thread not loaded: x"}');};
 expect(await x.open().route(s,'two')).toBe(first);expect(x.creates()).toBe(1);
 const t=x.sender();x.imports.push({source_path:sourcePath(t.sessionContext!,'/project'),imported_thread_id:randomUUID(),imported_at:1});
 await expect(x.open().route(t,'three')).rejects.toThrow('not loaded');x.api.read=read;
});
it('keeps the same Codex partner when the Claude chat moves to another worktree of the same repo, but not to another repo',async()=>{
 const {execFileSync}=await import('node:child_process');const {mkdirSync,realpathSync}=await import('node:fs');
 const x=setup(),root=realpathSync(x.dir),repo=join(root,'repo'),other=join(root,'other');mkdirSync(repo);mkdirSync(other);
 const git=(...a:string[])=>execFileSync('git',a,{stdio:'ignore'});
 for(const r of [repo,other]){git('-C',r,'init','-q');git('-C',r,'-c','user.email=t@t','-c','user.name=t','commit','-q','--allow-empty','-m','init');}
 const wtA=join(repo,'.claude','worktrees','a'),wtB=join(repo,'.claude','worktrees','b');
 git('-C',repo,'worktree','add','-q','-b','a',wtA);git('-C',repo,'worktree','add','-q','-b','b',wtB);
 const id=randomUUID(),s=x.sender(id,wtA);const imported=randomUUID();x.ids.set(imported,wtA);
 x.imports.push({source_path:sourcePath(s.sessionContext!,wtA),imported_thread_id:imported,imported_at:1});
 expect(await x.open().route(s,'one')).toBe(imported);
 const moved={...s,projectPath:wtB,sessionContext:{...s.sessionContext!}} as AgentRegistration;
 const router=x.open();expect(await router.route(moved,'two')).toBe(imported);expect(router.cwdOf(imported)).toBe(wtB);expect(x.creates()).toBe(0);
 const elsewhere={...s,projectPath:other,sessionContext:{...s.sessionContext!}} as AgentRegistration;
 await expect(x.open().route(elsewhere,'three')).rejects.toThrow('different project');
});
