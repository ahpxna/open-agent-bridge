import {chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {zstdCompressSync} from 'node:zlib';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {CONTINUE_PROMPT, switchAndContinue, type CodexContinueUi} from '../gemini-web/codex-continue.js';
import {CodexResumeQueue, codexResumeArgs} from '../gemini-web/codex-run.js';

const FAKE=`#!${process.execPath}
const fs=require('fs'),path=require('path');
const a=JSON.parse(fs.readFileSync(path.join(process.env.CODEX_HOME,'auth.json'),'utf8'));
require('readline').createInterface({input:process.stdin}).on('line',l=>{
  const m=JSON.parse(l);if(m.id===undefined)return;
  const lim={limitId:'codex',primary:{usedPercent:a.used,resetsAt:1900000000},secondary:{usedPercent:1,resetsAt:1900500000},rateLimitReachedType:null};
  const result=m.method==='account/read'?{account:{type:'chatgpt',email:a.id+'@example.com',planType:'plus'},workspaceRouting:{chatgptAccountId:a.id}}
    :m.method==='account/rateLimits/read'?{ordinaryUsageAllowed:a.used<100,rateLimits:lim,rateLimitsByLimitId:{codex:lim}}:{};
  process.stdout.write(JSON.stringify({id:m.id,result})+'\\n');
});
`;
const JOB='11111111-1111-4111-8111-111111111111',APP='22222222-2222-4222-8222-222222222222',TERM='33333333-3333-4333-8333-333333333333';
let root:string,cwd:string,bin:string,statePath:string,homes:{desktop:string;cli:string};
const account=(home:string,id:string,used:number)=>{
  const dir=join(home,'oab-accounts');mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,id+'.auth.json'),JSON.stringify({id,used}));
  writeFileSync(join(dir,id+'.json'),JSON.stringify({id,email:id+'@example.com',plan:'plus',savedAt:1}));
};
const active=(home:string)=>JSON.parse(readFileSync(join(home,'auth.json'),'utf8')).id;
const chat=(home:string,thread:string,source:string,zst=false)=>{
  const dir=join(home,'sessions/2026/01/02');mkdirSync(dir,{recursive:true});
  const line=Buffer.from(JSON.stringify({type:'session_meta',payload:{id:thread,cwd,source}})+'\n'+'{}\n'.repeat(500));
  writeFileSync(join(dir,`rollout-2026-01-02T00-00-00-${thread}.jsonl${zst?'.zst':''}`),zst?zstdCompressSync(line):line);
};
const job=(state:'pending'|'stopped')=>{
  const q=new CodexResumeQueue(statePath);
  const r={thread:JOB,cwd,home:homes.cli,codexTwin:'cli' as const,binary:bin,args:codexResumeArgs(['exec','-s','workspace-write','task'],JOB),env:{},due:Date.now()+3_600_000,identity:'global',reason:'usage limit'};
  try{state==='pending'?q.enqueue(r):q.park(r);}finally{q.close();}
};
const rows=()=>{const q=new CodexResumeQueue(statePath);try{return q.list();}finally{q.close();}};
const ui=()=>({openApp:vi.fn(async()=>{}),openTerminal:vi.fn(async()=>0)}) satisfies CodexContinueUi;
const go=(o:object,u=ui())=>switchAndContinue({binary:bin,statePath,terminal:false,...o},u);

beforeEach(()=>{
  root=realpathSync(mkdtempSync(join(tmpdir(),'codex-continue-')));homes={desktop:join(root,'desktop'),cli:join(root,'cli')};
  cwd=join(root,'work');bin=join(root,'codex');statePath=join(root,'state.sqlite');mkdirSync(cwd);writeFileSync(bin,FAKE);chmodSync(bin,0o755);
  for(const home of Object.values(homes)){mkdirSync(home);writeFileSync(join(home,'auth.json'),JSON.stringify({id:'first',used:100}));account(home,'second',5);}
  vi.stubEnv('CODEX_HOME',homes.desktop);vi.stubEnv('OAB_CODEX_CLI_HOME',homes.cli);
});
afterEach(()=>{vi.unstubAllEnvs();rmSync(root,{recursive:true,force:true});});

it('switches only the login of the waiting job and makes the same chat due now',async()=>{
  chat(homes.cli,JOB,'exec');job('pending');
  expect(await go({})).toMatchObject({twin:'cli',account:{switched:true},background:[{thread:JOB,cwd}]});
  expect([active(homes.cli),active(homes.desktop)]).toEqual(['second','first']);
  expect(rows()).toMatchObject([{thread:JOB,state:'pending'}]);expect(rows()[0].due).toBeLessThanOrEqual(Date.now());
  expect(JSON.parse(rows()[0].body).args).toEqual(['exec','-s','workspace-write','--json','resume',JOB,'-']);
});
it('restarts a job stopped by a long outage only when its chat is named',async()=>{
  chat(homes.cli,JOB,'exec');job('stopped');
  await expect(go({})).rejects.toThrow('No Codex job is waiting');expect(active(homes.cli)).toBe('first');
  expect((await go({chat:JOB})).background).toEqual([{thread:JOB,cwd}]);expect(rows()[0].state).toBe('pending');
});
it('continues an app chat stored compressed, and a terminal chat, under the same id',async()=>{
  chat(homes.desktop,APP,'vscode',true);chat(homes.desktop,TERM,'cli');
  const u=ui();
  expect(await go({chat:APP},u)).toMatchObject({twin:'desktop',opened:'app'});expect(u.openApp).toHaveBeenCalledWith(APP,CONTINUE_PROMPT);
  writeFileSync(join(homes.desktop,'auth.json'),JSON.stringify({id:'first',used:100}));
  expect(await go({chat:TERM,terminal:true},u)).toMatchObject({opened:'terminal'});
  expect(u.openTerminal).toHaveBeenCalledWith(bin,TERM,CONTINUE_PROMPT,cwd,homes.desktop);
});
it('leaves the job waiting when no login has quota, and continues when the current one recovered',async()=>{
  chat(homes.cli,JOB,'exec');job('pending');account(homes.cli,'second',100);
  expect(await go({})).toMatchObject({code:1,account:{switched:false},background:[]});expect(rows()[0].due).toBeGreaterThan(Date.now());
  writeFileSync(join(homes.cli,'auth.json'),JSON.stringify({id:'first',used:3}));
  expect((await go({})).background).toHaveLength(1);expect(active(homes.cli)).toBe('first');
});
