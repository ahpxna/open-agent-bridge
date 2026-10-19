import {mkdtempSync,mkdirSync,writeFileSync,chmodSync,rmSync,readFileSync,existsSync,realpathSync,utimesSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {AddressInfo} from 'node:net';
import {afterEach,expect,it} from 'vitest';
import {claudeRepoRunner,createGateway,pickAgent,type AgentRunner} from '../agent-gateway/gateway.js';
import {RepoSessions} from '../agent-gateway/repo-sessions.js';

const clean:Array<()=>void|Promise<void>>=[];afterEach(async()=>{while(clean.length)await clean.pop()!();});
const git=(...a:string[])=>execFileSync('git',a,{stdio:'ignore'});
function world(){
  const d=realpathSync(mkdtempSync(join(tmpdir(),'repo-gw-')));clean.push(()=>rmSync(d,{recursive:true,force:true}));
  const home=join(d,'home'),repo=join(d,'myrepo'),wt=join(repo,'.claude','worktrees','w');mkdirSync(repo,{recursive:true});
  git('-C',repo,'init','-q');git('-C',repo,'remote','add','origin','git@github.com:me/myrepo.git');
  git('-C',repo,'-c','user.email=t@t','-c','user.name=t','commit','-q','--allow-empty','-m','i');git('-C',repo,'worktree','add','-q','-b','w',wt);
  writeFileSync(join(repo,'README.md'),'keep me');
  const session=(cwd:string,id:string,age:number)=>{const dir=join(home,'.claude','projects',cwd.replace(/[^a-zA-Z0-9]/g,'-'));mkdirSync(dir,{recursive:true});
    const f=join(dir,id+'.jsonl');writeFileSync(f,JSON.stringify({type:'summary'})+'\n'+JSON.stringify({type:'user',cwd,sessionId:id})+'\n');const t=Date.now()/1000-age;utimesSync(f,t,t);};
  const bin=join(d,'claude');
  writeFileSync(bin,`#!/bin/sh\necho "$@" > "${d}/args"\npwd > "${d}/cwd"\ncat > "${d}/in"\necho '{"is_error":false,"result":"REVIEW","usage":{"input_tokens":4,"output_tokens":3},"modelUsage":{"claude-opus-5-5":{}}}'\n`);chmodSync(bin,0o755);
  return {d,home,repo,wt,session,bin,pins:join(d,'pins.json')};
}
it('picks the repo chat by repository (any worktree), pins it, and runs a read-only fork in its folder without deleting anything',async()=>{
  const w=world();
  w.session(w.repo,'11111111-1111-4111-8111-111111111111',3600);       // older chat in the main checkout
  w.session(w.wt,'22222222-2222-4222-8222-222222222222',60);            // newer chat in a worktree
  const sessions=new RepoSessions(w.home,w.pins);
  const r=await claudeRepoRunner(w.bin,sessions)({prompt:'Review the auth module',timeoutMs:5000,folder:w.repo});
  expect(r).toMatchObject({text:'REVIEW',session:'22222222-2222-4222-8222-222222222222'});
  const args=readFileSync(join(w.d,'args'),'utf8');
  expect(args).toContain('-p --resume 22222222-2222-4222-8222-222222222222 --fork-session --no-session-persistence --setting-sources project --tools Read,Grep,Glob --allowedTools Read Grep Glob --strict-mcp-config');
  expect(args).not.toMatch(/Bash|Edit|Write/);
  expect(realpathSync(readFileSync(join(w.d,'cwd'),'utf8').trim())).toBe(w.wt);
  expect(readFileSync(join(w.d,'in'),'utf8')).toBe('Review the auth module');
  expect(existsSync(w.wt)&&readFileSync(join(w.repo,'README.md'),'utf8')).toBe('keep me');   // the repo folder survives the call
  // Pinned: a newer chat later does not silently change the session.
  w.session(w.repo,'33333333-3333-4333-8333-333333333333',1);
  expect(sessions.resolve(w.wt).sessionId).toBe('22222222-2222-4222-8222-222222222222');
  const listed=sessions.list().find(x=>x.folder===w.repo)!;
  expect(listed).toMatchObject({remotes:['git@github.com:me/myrepo.git'],sessions:3,pinnedSession:'22222222-2222-4222-8222-222222222222'});
});
it('returns 400 without a target, 404 for a missing folder or a repo without chats',async()=>{
  const w=world();const runner=claudeRepoRunner(w.bin,new RepoSessions(w.home,w.pins));
  await expect(runner({prompt:'x',timeoutMs:5000})).rejects.toMatchObject({status:400,code:'target_required'});
  await expect(runner({prompt:'x',timeoutMs:5000,folder:join(w.d,'nope')})).rejects.toMatchObject({status:404,code:'folder_not_found'});
  await expect(runner({prompt:'x',timeoutMs:5000,folder:w.repo})).rejects.toMatchObject({status:404,code:'no_session'});
});
it('gateway: claude:repo takes target.folder, returns the session, lists repos; gemini only when enabled',async()=>{
  expect(pickAgent('claude:repo')).toEqual({agent:'repo',model:undefined});expect(pickAgent('gemini')).toEqual({agent:'gemini'});
  const w=world();w.session(w.repo,'44444444-4444-4444-8444-444444444444',10);
  let seenFolder:string|undefined;
  const repo:AgentRunner=async a=>{seenFolder=a.folder;return {text:'ok',model:'m',inputTokens:1,outputTokens:1,session:'44444444-4444-4444-8444-444444444444'};};
  const echo:AgentRunner=async()=>({text:'e',model:'m',inputTokens:1,outputTokens:1});
  const s=createGateway({runners:{claude:echo,codex:echo,repo},repos:new RepoSessions(w.home,w.pins),log:()=>{}});
  await new Promise<void>(r=>s.listen(0,'127.0.0.1',()=>r()));clean.push(()=>new Promise<void>(r=>s.close(()=>r())));
  const url=`http://127.0.0.1:${(s.address() as AddressInfo).port}/v1`;
  const j=await (await fetch(url+'/chat/completions',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({model:'claude:repo',target:{folder:w.repo},messages:[{role:'user',content:'review'}]})})).json() as any;
  expect(j.model).toBe('claude:repo');expect(j.agent_session).toBe('44444444-4444-4444-8444-444444444444');expect(seenFolder).toBe(w.repo);
  const repos=await (await fetch(url+'/repos')).json() as any;expect(repos.data[0].remotes).toEqual(['git@github.com:me/myrepo.git']);
  const models=await (await fetch(url+'/models')).json() as any;expect(models.data.map((m:any)=>m.id)).toEqual(['claude','claude:research','claude:repo','codex']);
  const g=await fetch(url+'/chat/completions',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({model:'gemini',messages:[{role:'user',content:'x'}]})});
  expect(g.status).toBe(404);
});
it('refuses to fork a long chat (cost guard) with 413 and never runs the CLI',async()=>{
  const {contextTokens}=await import('../agent-gateway/repo-sessions.js');
  const w=world();w.session(w.repo,'55555555-5555-4555-8555-555555555555',5);
  const dir=join(w.home,'.claude','projects',w.repo.replace(/[^a-zA-Z0-9]/g,'-'));
  writeFileSync(join(dir,'55555555-5555-4555-8555-555555555555.jsonl'),JSON.stringify({type:'user',cwd:w.repo})+'\n'+JSON.stringify({type:'assistant',message:{usage:{input_tokens:12,cache_read_input_tokens:900000,cache_creation_input_tokens:3000,output_tokens:40}}})+'\n');
  expect(contextTokens(join(dir,'55555555-5555-4555-8555-555555555555.jsonl'))).toBe(903012);
  await expect(claudeRepoRunner(w.bin,new RepoSessions(w.home,w.pins))({prompt:'x',timeoutMs:5000,folder:w.repo})).rejects.toMatchObject({status:413,code:'context_too_large'});
  expect(existsSync(join(w.d,'args'))).toBe(false);   // the CLI was never started
});
