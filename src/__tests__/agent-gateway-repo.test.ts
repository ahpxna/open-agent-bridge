import {mkdtempSync,mkdirSync,writeFileSync,chmodSync,rmSync,readFileSync,existsSync,realpathSync,symlinkSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {AddressInfo} from 'node:net';
import {afterEach,expect,it} from 'vitest';
import {claudeRepoRunner,createGateway,pickAgent,type AgentRunner} from '../agent-gateway/gateway.js';
import {RepoSessions,ReviewSessions,contextTokens} from '../agent-gateway/repo-sessions.js';
import {guardDecision,isSecretPath,mirrorPath} from '../agent-gateway/review-guard.js';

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
  const guard={mirrors:join(d,'mirrors'),hook:join(d,'guard-hook.js')};writeFileSync(guard.hook,'');
  return {d,home,repo,wt,bin,guard,reviews:new ReviewSessions(home,join(d,'reviews.json'))};
}
it('asks directly: first review starts a fresh read-only session in the repo, later reviews resume it (from any worktree)',async()=>{
  const w=world();const runner=claudeRepoRunner(w.bin,w.reviews,150_000,w.guard);
  const first=await runner({prompt:'Review the auth module',timeoutMs:5000,folder:w.wt});
  const args1=readFileSync(join(w.d,'args'),'utf8').trim().split('\n');
  expect(args1[0]).toContain(`-p --session-id ${first.session} --name AppOS repo review --setting-sources project --tools Read,Grep,Glob --allowedTools Read Grep Glob --strict-mcp-config`);
  expect(args1[0]).not.toMatch(/--fork-session|Bash|Edit|Write/);
  expect(realpathSync(readFileSync(join(w.d,'cwd'),'utf8').trim())).toBe(mirrorPath(w.repo,w.guard.mirrors)); // the repository root's filtered copy
  expect(readFileSync(join(w.d,'in'),'utf8')).toBe('Review the auth module');
  const second=await runner({prompt:'Now the db layer',timeoutMs:5000,folder:w.repo});
  expect(second.session).toBe(first.session);
  expect(readFileSync(join(w.d,'args'),'utf8').trim().split('\n')[1]).toContain(`-p --resume ${first.session} --setting-sources project`);
  expect(readFileSync(join(w.repo,'README.md'),'utf8')).toBe('keep me');               // nothing in the repo is touched
});
it('starts a new review session when the old one grew past the context limit',async()=>{
  const w=world();const runner=claudeRepoRunner(w.bin,w.reviews,1000,w.guard);           // 2010 tokens after one call > 1000
  const a=await runner({prompt:'x',timeoutMs:5000,folder:w.repo});
  expect(contextTokens(w.reviews.transcript(mirrorPath(w.repo,w.guard.mirrors),a.session!))).toBe(2010);
  const b=await runner({prompt:'y',timeoutMs:5000,folder:w.repo});
  expect(b.session).not.toBe(a.session);
});
it('returns 400 without a target and 404 for a missing folder',async()=>{
  const w=world();const runner=claudeRepoRunner(w.bin,w.reviews,150_000,w.guard);
  await expect(runner({prompt:'x',timeoutMs:5000})).rejects.toMatchObject({status:400,code:'target_required'});
  await expect(runner({prompt:'x',timeoutMs:5000,folder:join(w.d,'nope')})).rejects.toMatchObject({status:404,code:'folder_not_found'});
  expect(existsSync(join(w.d,'args'))).toBe(false);
});
it('reviews run in a filtered copy without secret files, with the read guard hook installed',async()=>{
  const w=world();
  writeFileSync(join(w.repo,'.env'),'KEY=fake');mkdirSync(join(w.repo,'data','secrets'),{recursive:true});writeFileSync(join(w.repo,'data','secrets','k.txt'),'fake');
  mkdirSync(join(w.repo,'src'));writeFileSync(join(w.repo,'src','app.ts'),'code');writeFileSync(join(w.repo,'server.pem'),'fake');
  writeFileSync(join(w.repo,'.gitignore'),'node_modules/\n');mkdirSync(join(w.repo,'node_modules','x'),{recursive:true});writeFileSync(join(w.repo,'node_modules','x','i.js'),'dep');
  writeFileSync(join(w.d,'outside.txt'),'fake');symlinkSync(join(w.d,'outside.txt'),join(w.repo,'link.txt'));
  git('-C',w.repo,'add','.env','src/app.ts');                                          // a tracked .env, like AppOS
  const runner=claudeRepoRunner(w.bin,w.reviews,150_000,w.guard);
  await runner({prompt:'x',timeoutMs:5000,folder:w.repo});
  const m=mirrorPath(w.repo,w.guard.mirrors);
  expect(realpathSync(readFileSync(join(w.d,'cwd'),'utf8').trim())).toBe(m);
  expect(readFileSync(join(m,'src','app.ts'),'utf8')).toBe('code');
  for(const f of ['.env','data/secrets/k.txt','server.pem','link.txt','node_modules/x/i.js'])expect(existsSync(join(m,f))).toBe(false);
  const args=readFileSync(join(w.d,'args'),'utf8');
  expect(args).toContain('--settings');expect(args).toContain('PreToolUse');expect(args).toContain(w.guard.hook);
  rmSync(join(w.repo,'src','app.ts'));writeFileSync(join(w.repo,'README.md'),'changed since the last review');
  await runner({prompt:'y',timeoutMs:5000,folder:w.repo});                               // the copy follows the repo
  expect(existsSync(join(m,'src','app.ts'))).toBe(false);expect(readFileSync(join(m,'README.md'),'utf8')).toBe('changed since the last review');
  expect(readFileSync(join(w.repo,'.env'),'utf8')).toBe('KEY=fake');                     // the repo itself is untouched
});
it('refuses repo reviews when the read guard hook is missing',async()=>{
  const w=world();const runner=claudeRepoRunner(w.bin,w.reviews,150_000,{mirrors:w.guard.mirrors,hook:join(w.d,'nope.js')});
  await expect(runner({prompt:'x',timeoutMs:5000,folder:w.repo})).rejects.toMatchObject({status:503,code:'guard_missing'});
  expect(existsSync(join(w.d,'args'))).toBe(false);
});
it('read guard denies paths outside the review folder and secret files',()=>{
  const d=realpathSync(mkdtempSync(join(tmpdir(),'guard-')));clean.push(()=>rmSync(d,{recursive:true,force:true}));
  const root=join(d,'copy');mkdirSync(join(root,'src'),{recursive:true});writeFileSync(join(root,'src','a.ts'),'');
  writeFileSync(join(d,'secret.txt'),'');symlinkSync(join(d,'secret.txt'),join(root,'esc.txt'));
  const denied=(tool_name:string,tool_input:any)=>guardDecision({tool_name,tool_input,cwd:root},root,'/repo').deny;
  expect(denied('Read',{file_path:join(root,'src','a.ts')})).toBe(false);
  expect(denied('Grep',{pattern:'/etc/passwd|KEY',path:'src'})).toBe(false);            // Grep's pattern is a regex, not a path
  expect(denied('Glob',{pattern:'**/*.ts'})).toBe(false);
  expect(denied('Read',{file_path:join(d,'secret.txt')})).toBe(true);
  expect(denied('Read',{file_path:'~/.ssh/id_rsa'})).toBe(true);
  expect(denied('Read',{file_path:'../secret.txt'})).toBe(true);
  expect(denied('Read',{file_path:join(root,'esc.txt')})).toBe(true);                   // symlink out of the copy
  expect(denied('Grep',{pattern:'x',path:'/'})).toBe(true);
  expect(denied('Glob',{pattern:'/Users/**/.env'})).toBe(true);
  expect(denied('Grep',{pattern:'x',glob:'../**'})).toBe(true);
  expect(denied('Read',{file_path:join(root,'.env.local')})).toBe(true);                // secret names are denied even inside
  for(const p of ['.env','data/secrets/x.json','certs/a.pem','storage_state.json','cookies.txt'])expect(isSecretPath(p)).toBe(true);
  for(const p of ['src/token-count.ts','src/app.ts','.envoy/config.ts','README.md'])expect(isSecretPath(p)).toBe(false);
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
