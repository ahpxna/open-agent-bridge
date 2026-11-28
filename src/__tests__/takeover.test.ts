import {mkdtempSync,mkdirSync,writeFileSync,chmodSync,rmSync,realpathSync,existsSync,readdirSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,expect,it} from 'vitest';
import {GeminiWebStore} from '../gemini-web/store.js';
import {codexExec,DeliveryJournal,interruptCodexRuns} from '../gemini-web/dispatcher.js';

const clean:Array<()=>void>=[];afterEach(()=>{while(clean.length)clean.pop()!();});
const tmp=()=>{const d=realpathSync(mkdtempSync(join(tmpdir(),'hold-')));clean.push(()=>rmSync(d,{recursive:true,force:true}));return d;};
const git=(...a:string[])=>execFileSync('git',a,{stdio:'ignore'});

it('a hold covers the repository and all its worktrees, not other projects, and expires',()=>{
  const d=tmp(),repo=join(d,'repo'),other=join(d,'other');mkdirSync(repo);mkdirSync(other);
  for(const r of [repo,other]){git('-C',r,'init','-q');git('-C',r,'-c','user.email=t@t','-c','user.name=t','commit','-q','--allow-empty','-m','i');}
  const wt=join(repo,'.claude','worktrees','a');git('-C',repo,'worktree','add','-q','-b','a',wt);
  let now=1_000_000;const s=new GeminiWebStore(join(d,'q.sqlite'),()=>now);clean.push(()=>s.close());
  s.hold(wt,30,'user');                                   // held from inside a worktree
  expect(s.heldFor(repo)).toBeTruthy();expect(s.heldFor(wt)).toBeTruthy();expect(s.heldFor(other)).toBeUndefined();
  now+=31*60_000;expect(s.heldFor(repo)).toBeUndefined(); // expired
  s.hold('all',10,'user');expect(s.heldFor(other)).toBeTruthy();
  expect(s.release('all')).toBe(true);expect(s.holds()).toHaveLength(0);
  expect(()=>s.hold(repo,0,'user')).toThrow('1–1440');
});
it('interrupts a running headless Codex run in scope, without a failure report, and re-queues its message',async()=>{
  const d=tmp(),project=join(d,'proj');mkdirSync(project);
  const bin=join(d,'codex');   // name contains "codex" like the real binary
  writeFileSync(bin,`#!/bin/sh\ncat >/dev/null\necho '{"type":"thread.started","thread_id":"11111111-1111-4111-8111-111111111111"}'\necho '{"type":"turn.started"}'\nsleep 30\n`);chmodSync(bin,0o755);
  const runs=join(d,'runs'),journalPath=join(d,'dispatch.sqlite');
  const late:string[]=[];
  const deliver=codexExec(bin,runs,()=>project,5000,(_t,e)=>late.push(e));
  const journal=new DeliveryJournal(journalPath);clean.push(()=>journal.close());
  await journal.once('astra:msg-1',async()=>{await deliver('11111111-1111-4111-8111-111111111111','wake','astra:msg-1');});
  expect(journal.has('astra:msg-1')).toBe(true);
  expect(await interruptCodexRuns(runs,journalPath,cwd=>cwd===join(d,'elsewhere'))).toEqual([]);   // out of scope: untouched
  const stopped=await interruptCodexRuns(runs,journalPath,cwd=>cwd===project);
  expect(stopped).toEqual([{thread:'11111111-1111-4111-8111-111111111111',cwd:project,journalId:'astra:msg-1'}]);
  expect(journal.has('astra:msg-1')).toBe(false);          // delivered again after the hold
  expect(readdirSync(runs).some(f=>f.endsWith('.held'))).toBe(true);
  await new Promise(r=>setTimeout(r,300));
  expect(late).toEqual([]);                                 // an intended interrupt is not a Codex failure
  expect(await interruptCodexRuns(runs,journalPath,()=>true)).toEqual([]);   // nothing left running
  expect(existsSync(runs)).toBe(true);
});
