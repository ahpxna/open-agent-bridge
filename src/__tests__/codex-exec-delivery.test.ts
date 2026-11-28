import {describe,it,expect} from 'vitest';
import {mkdtempSync,writeFileSync,chmodSync,readFileSync,rmSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {codexExec} from '../gemini-web/dispatcher.js';
import {SessionRouter} from '../gemini-web/session-router.js';

const known='11111111-1111-4111-8111-111111111111';
const phantom='22222222-2222-4222-8222-222222222222';
const fresh='33333333-3333-4333-8333-333333333333';

/** Fake `codex`: resume works only for the persisted chat; exec starts a new one. */
function fakeCodex(dir:string):string{
  const bin=join(dir,'codex');
  writeFileSync(bin,`#!/bin/sh
echo "$@" >> "${dir}/calls.log"
cat > "${dir}/stdin-$$.txt"
if [ "$4" = "resume" ]; then
  for a in "$@"; do last2="$last1"; last1="$a"; done
  if [ "$last2" = "${known}" ]; then echo '{"type":"thread.started","thread_id":"${known}"}'; echo '{"type":"turn.started"}'; exit 0; fi
  echo "Error: thread/resume: thread/resume failed: no rollout found for thread id $last2 (code -32600)"; exit 1
fi
echo '{"type":"thread.started","thread_id":"${fresh}"}'; echo '{"type":"turn.started"}'; exit 0
`);
  chmodSync(bin,0o755);return bin;
}

describe('codex exec delivery',()=>{
  it('resumes the exact persisted chat in its recorded folder',async()=>{
    const dir=mkdtempSync(join(tmpdir(),'oab-exec-'));
    try{
      const project=join(dir,'proj');mkdirSync(project);
      const deliver=codexExec(fakeCodex(dir),join(dir,'runs'),t=>t===known?project:undefined,5000);
      expect(await deliver(known,'wake text')).toBe(known);
      const calls=readFileSync(join(dir,'calls.log'),'utf8');
      expect(calls).toContain(`exec -C ${project} resume --json --skip-git-repo-check -m gpt-6-astra -c sandbox_mode="workspace-write" ${known} -`);
      expect(calls).not.toContain('queue');
    }finally{rmSync(dir,{recursive:true,force:true});}
  });
  it('refuses unknown folders and non-UUID targets',async()=>{
    const dir=mkdtempSync(join(tmpdir(),'oab-exec-'));
    try{
      const deliver=codexExec(fakeCodex(dir),join(dir,'runs'),()=>undefined,5000);
      await expect(deliver(known,'x')).rejects.toThrow('No recorded project folder');
      await expect(deliver('latest','x')).rejects.toThrow('exact existing Codex thread UUID');
    }finally{rmSync(dir,{recursive:true,force:true});}
  });
  it('starts an unpersisted created partner once and rebinds only that route',async()=>{
    const dir=mkdtempSync(join(tmpdir(),'oab-exec-'));
    const router=new SessionRouter(join(dir,'routes.sqlite'),{read:async()=>({id:'',cwd:''}),create:async()=>phantom,name:async()=>{}},()=>[]);
    try{
      const project=join(dir,'proj');mkdirSync(project);
      const db=(router as any).db;
      db.prepare("INSERT INTO session_routes(source_key,source_id,cwd,thread_id,state,origin,title,detail) VALUES('k','s',?,?,'bound','created-named','t',NULL)").run(project,phantom);
      db.prepare("INSERT INTO session_routes(source_key,source_id,cwd,thread_id,state,origin,title,detail) VALUES('k2','s2',?,?,'bound','imported','u',NULL)").run(project,known);
      db.prepare("INSERT INTO conversation_routes VALUES('c','global','k',?)").run(phantom);
      const deliver=codexExec(fakeCodex(dir),join(dir,'runs'),t=>router.cwdOf(t),5000);
      const used=await deliver(phantom,'wake');
      expect(used).toBe(fresh);
      router.rebind(phantom,used);
      expect(router.conversation('c')).toBe(fresh);
      expect(router.cwdOf(fresh)).toBe(project);
      expect(()=>router.rebind(known,fresh)).toThrow('Rebind refused');
      expect(readFileSync(join(dir,'calls.log'),'utf8')).toContain(`-C ${project} -`);
    }finally{router.close();rmSync(dir,{recursive:true,force:true});}
  });
});
describe('busy Codex chat',()=>{
  it('reports an open chat as a clean, retryable refusal and the journal releases it',async()=>{
    const {DeliveryJournal,CodexBusy}=await import('../gemini-web/dispatcher.js');
    const dir=mkdtempSync(join(tmpdir(),'oab-busy-'));
    try{
      const bin=join(dir,'codex');
      writeFileSync(bin,`#!/bin/sh\ncat >/dev/null\necho "Error: thread/resume: thread/resume failed: thread ${known} already has an active writer (code -32600)"\nexit 1\n`);chmodSync(bin,0o755);
      const project=join(dir,'proj');mkdirSync(project);
      const deliver=codexExec(bin,join(dir,'runs'),()=>project,5000);
      await expect(deliver(known,'wake')).rejects.toBeInstanceOf(CodexBusy);
      const journal=new DeliveryJournal(join(dir,'dispatch.sqlite'));
      try{
        await expect(journal.once('m1',async()=>{await deliver(known,'wake');})).rejects.toBeInstanceOf(CodexBusy);
        expect(journal.has('m1')).toBe(false);                    // released: will be retried
        await expect(journal.once('m2',async()=>{throw Error('lost response');})).rejects.toThrow('lost response');
        expect(journal.has('m2')).toBe(true);                     // ambiguous: held, never replayed
      }finally{journal.close();}
    }finally{rmSync(dir,{recursive:true,force:true});}
  });
});
describe('Codex out of quota',()=>{
  it('is reported as a quota refusal, not as a delivered or audited message',async()=>{
    const {CodexQuota}=await import('../gemini-web/dispatcher.js');
    const dir=mkdtempSync(join(tmpdir(),'oab-quota-'));
    try{
      const bin=join(dir,'codex');
      writeFileSync(bin,`#!/bin/sh\ncat >/dev/null\necho "ERROR: You've hit your usage limit. Try again at 6:55 PM."\nexit 1\n`);chmodSync(bin,0o755);
      const project=join(dir,'proj');mkdirSync(project);
      await expect(codexExec(bin,join(dir,'runs'),()=>project,5000)(known,'wake')).rejects.toBeInstanceOf(CodexQuota);
    }finally{rmSync(dir,{recursive:true,force:true});}
  });
});
describe('Codex fails after the turn started',()=>{
  it('reports a usage-limit failure that happens mid-turn instead of counting the message as handled',async()=>{
    const dir=mkdtempSync(join(tmpdir(),'oab-late-'));
    try{
      const bin=join(dir,'codex');
      writeFileSync(bin,`#!/bin/sh\ncat >/dev/null\necho '{"type":"thread.started","thread_id":"${known}"}'\necho '{"type":"turn.started"}'\nsleep 1\necho '{"type":"turn.failed","error":{"message":"You have hit your usage limit. Try again at 6:55 PM."}}'\nexit 1\n`);chmodSync(bin,0o755);
      const project=join(dir,'proj');mkdirSync(project);
      const late:Array<[string,boolean]>=[];
      const deliver=codexExec(bin,join(dir,'runs'),()=>project,5000,(_t,evidence,quota)=>late.push([evidence,quota]));
      expect(await deliver(known,'wake')).toBe(known);              // accepted at turn start
      for(let i=0;i<40&&!late.length;i++)await new Promise(r=>setTimeout(r,100));
      expect(late).toEqual([['You have hit your usage limit. Try again at 6:55 PM.',true]]);
    }finally{rmSync(dir,{recursive:true,force:true});}
  });
});
