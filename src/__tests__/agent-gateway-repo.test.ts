import {mkdtempSync,mkdirSync,writeFileSync,chmodSync,rmSync,readFileSync,existsSync,realpathSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {AddressInfo} from 'node:net';
import {afterEach,expect,it} from 'vitest';
import {claudeRepoRunner,createGateway,pickAgent,type AgentRunner} from '../agent-gateway/gateway.js';
import {RepoSessions,ReviewSessions,contextTokens} from '../agent-gateway/repo-sessions.js';

const clean:Array<()=>void|Promise<void>>=[];afterEach(async()=>{while(clean.length)await clean.pop()!();});
const git=(...a:string[])=>execFileSync('git',a,{stdio:'ignore'});
function world(){
  const d=realpathSync(mkdtempSync(join(tmpdir(),'repo-gw-')));clean.push(()=>rmSync(d,{recursive:true,force:true}));
  const home=join(d,'home'),repo=join(d,'myrepo'),wt=join(repo,'.claude','worktrees','w');mkdirSync(repo,{recursive:true});
  git('-C',repo,'init','-q');git('-C',repo,'remote','add','origin','git@github.com:me/myrepo.git');
  git('-C',repo,'-c','user.email=t@t','-c','user.name=t','commit','-q','--allow-empty','-m','i');git('-C',repo,'worktree','add','-q','-b','w',wt);
  writeFileSync(join(repo,'README.md'),'keep me');
  // Fake claude: records its arguments/folder and writes a small transcript like the real CLI.
  const bin=join(d,'claude');
  writeFileSync(bin,`#!/bin/sh
echo "$@" >> "${d}/args"
pwd > "${d}/cwd"
cat > "${d}/in"
id=""; prev=""; for a in "$@"; do if [ "$prev" = "--session-id" ] || [ "$prev" = "--resume" ]; then id="$a"; fi; prev="$a"; done
dir="${home}/.claude/projects/$(pwd | sed 's/[^a-zA-Z0-9]/-/g')"; mkdir -p "$dir"
echo '{"type":"assistant","message":{"usage":{"input_tokens":10,"cache_read_input_tokens":2000,"output_tokens":5}}}' >> "$dir/$id.jsonl"
echo '{"is_error":false,"result":"REVIEW","usage":{"input_tokens":4,"output_tokens":3},"modelUsage":{"claude-opus-5-5":{}}}'
`);chmodSync(bin,0o755);
  return {d,home,repo,wt,bin,reviews:new ReviewSessions(home,join(d,'reviews.json'))};
}
it('asks directly: first review starts a fresh read-only session in the repo, later reviews resume it (from any worktree)',async()=>{
  const w=world();const runner=claudeRepoRunner(w.bin,w.reviews);
  const first=await runner({prompt:'Review the auth module',timeoutMs:5000,folder:w.wt});
  const args1=readFileSync(join(w.d,'args'),'utf8').trim().split('\n');
  expect(args1[0]).toContain(`-p --session-id ${first.session} --name AppOS repo review --setting-sources project --tools Read,Grep,Glob --allowedTools Read Grep Glob --strict-mcp-config`);
  expect(args1[0]).not.toMatch(/--fork-session|Bash|Edit|Write/);
  expect(realpathSync(readFileSync(join(w.d,'cwd'),'utf8').trim())).toBe(w.repo);      // runs in the repository root
  expect(readFileSync(join(w.d,'in'),'utf8')).toBe('Review the auth module');
  const second=await runner({prompt:'Now the db layer',timeoutMs:5000,folder:w.repo});
  expect(second.session).toBe(first.session);
  expect(readFileSync(join(w.d,'args'),'utf8').trim().split('\n')[1]).toContain(`-p --resume ${first.session} --setting-sources project`);
  expect(readFileSync(join(w.repo,'README.md'),'utf8')).toBe('keep me');               // nothing in the repo is touched
});
it('starts a new review session when the old one grew past the context limit',async()=>{
  const w=world();const runner=claudeRepoRunner(w.bin,w.reviews,1000);                  // 2010 tokens after one call > 1000
  const a=await runner({prompt:'x',timeoutMs:5000,folder:w.repo});
  expect(contextTokens(w.reviews.transcript(w.repo,a.session!))).toBe(2010);
  const b=await runner({prompt:'y',timeoutMs:5000,folder:w.repo});
  expect(b.session).not.toBe(a.session);
});
it('returns 400 without a target and 404 for a missing folder',async()=>{
  const w=world();const runner=claudeRepoRunner(w.bin,w.reviews);
  await expect(runner({prompt:'x',timeoutMs:5000})).rejects.toMatchObject({status:400,code:'target_required'});
  await expect(runner({prompt:'x',timeoutMs:5000,folder:join(w.d,'nope')})).rejects.toMatchObject({status:404,code:'folder_not_found'});
  expect(existsSync(join(w.d,'args'))).toBe(false);
});
it('gateway: claude:repo takes target.folder and returns the review session; /v1/repos lists repos; gemini only when enabled',async()=>{
  expect(pickAgent('claude:repo')).toEqual({agent:'repo',model:undefined});expect(pickAgent('gemini')).toEqual({agent:'gemini'});
  for(const m of ['gemini:gemini-2.5-pro','gemini-flash'])expect(()=>pickAgent(m)).toThrow('use plain "gemini"');
  const w=world();
  // a user chat in the repo makes it show up in /v1/repos (listing only; never forked)
  const chats=join(w.home,'.claude','projects',w.repo.replace(/[^a-zA-Z0-9]/g,'-'));mkdirSync(chats,{recursive:true});
  writeFileSync(join(chats,'44444444-4444-4444-8444-444444444444.jsonl'),JSON.stringify({type:'user',cwd:w.repo})+'\n');
  let seenFolder:string|undefined;
  const repo:AgentRunner=async a=>{seenFolder=a.folder;return {text:'ok',model:'m',inputTokens:1,outputTokens:1,session:'rev-1'};};
  const echo:AgentRunner=async()=>({text:'e',model:'m',inputTokens:1,outputTokens:1});
  const s=createGateway({runners:{claude:echo,codex:echo,repo},repos:new RepoSessions(w.home,join(w.d,'pins.json')),log:()=>{}});
  await new Promise<void>(r=>s.listen(0,'127.0.0.1',()=>r()));clean.push(()=>new Promise<void>(r=>s.close(()=>r())));
  const url=`http://127.0.0.1:${(s.address() as AddressInfo).port}/v1`;
  const j=await (await fetch(url+'/chat/completions',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({model:'claude:repo',target:{folder:w.repo},messages:[{role:'user',content:'review'}]})})).json() as any;
  expect(j.model).toBe('claude:repo');expect(j.agent_session).toBe('rev-1');expect(seenFolder).toBe(w.repo);
  const repos=await (await fetch(url+'/repos')).json() as any;expect(repos.data[0].remotes).toEqual(['git@github.com:me/myrepo.git']);
  const g=await fetch(url+'/chat/completions',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({model:'gemini',messages:[{role:'user',content:'x'}]})});
  expect(g.status).toBe(503);
});
