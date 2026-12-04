import {mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename, join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {CODEX_PREFLIGHT, CODEX_PREFLIGHT_EXIT, CodexResumeQueue, codexLimitLine, codexResumeArgs, execShape, runCodex, shortCodexReset, type CodexRunOptions} from '../gemini-web/codex-run.js';
import {canonicalCodexHome} from '../gemini-web/codex-twins.js';
import type {CodexRateReading} from '../gemini-web/codex-quota.js';
import {NativeWorkflow} from '../gemini-web/native-workflow.js';

const clean: Array<() => void> = [];
afterEach(() => { vi.unstubAllEnvs(); while (clean.length) clean.pop()!(); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'codex-run-')), statePath = join(root, 'queue'), now = new Date('2026-10-20T17:00:00.000Z').getTime();
  vi.stubEnv('CODEX_HOME', join(root, 'codex'));
  vi.stubEnv('OAB_CODEX_CLI_HOME', join(root, 'other-account'));
  clean.push(() => rmSync(root, {recursive: true, force: true}));
  const status = () => { const n = new NativeWorkflow(statePath + '.native.sqlite', () => now, join(root, 'policy.json'), join(root, 'codex')); try { return {out: n.availabilityStatus(), notices: n.availabilityNotices()}; } finally { n.close(); } };
  const run = (code: number, tail: string, args = ['--json', 'fix it'], extra: Partial<CodexRunOptions> = {}) => {
    const exec = vi.fn(async (_b: string, _a: string[], _c: string, _e: Record<string, string>) => ({code, tail}));
    return {exec, done: runCodex(args, {cwd: root, statePath, twin:'desktop', now: () => now, exec, claudeContact: async () => null, progressDir: join(root, 'progress'), ...extra})};
  };
  return {root, statePath, now, status, run};
}
function writeRollout(root:string,thread:string):void{
  const home=join(root,'codex'),cwd=realpathSync(root),today=new Date();
  const dir=join(home,'sessions',String(today.getFullYear()),String(today.getMonth()+1).padStart(2,'0'),String(today.getDate()).padStart(2,'0'));
  mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,`rollout-${today.getTime()}-${thread}.jsonl`),JSON.stringify({type:'session_meta',payload:{id:thread,cwd}})+'\n');
}
const reading = (primary: number | null, secondary: number | null, extra: Partial<CodexRateReading> = {}): CodexRateReading =>
  ({at: 0, primary, secondary, primaryResetsAt: null, secondaryResetsAt: null, reached: false, ...extra});

describe('oab codex run', () => {
  it('passes the exit code through and records a usage limit account-wide with one outage notice', async () => {
    const f = fixture(), {exec, done} = f.run(1, 'working...\nERROR: You\'ve hit your usage limit. Upgrade to Pro or try again at 2:14 PM.\n');
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    let printed = '';
    try { expect(await done).toBe(1); printed = write.mock.calls.map(c => String(c[0])).join(''); } finally { write.mockRestore(); }
    expect(exec).toHaveBeenCalledWith('codex', ['exec', '-c', 'mcp_servers.open-agent-bridge.tool_timeout_sec=900.0', '--json', expect.stringMatching(new RegExp(`^${basename(f.root)}: fix it\\n\\nfix it\\n\\n\\[Agent Bridge\\] After each finished step, overwrite .*progress-.*\\.md .*`, 's'))], expect.any(String), expect.objectContaining({OAB_CODEX_PROGRESS: expect.stringContaining(join(f.root, 'progress', 'progress-'))}));
    expect(printed).toContain('CLAUDE TAKEOVER HANDOFF: Codex stopped');
    const {out, notices} = f.status();
    expect(out.codex).toMatchObject({reason: 'quota', evidence: expect.stringContaining('hit your usage limit')});
    expect(out.codex!.evidence).toContain('takeover note');
    expect(out.codex!.expiresAt).toBeGreaterThan(f.now);
    expect(notices).toEqual([expect.objectContaining({provider: 'codex', kind: 'outage', identity: 'global'})]);
  });

  it('records nothing for a success or an ordinary failure', async () => {
    const f = fixture();
    expect(await f.run(0, 'done; quota exceeded was discussed in the diff').done).toBe(0);
    expect(await f.run(2, 'error: unknown flag --foo', ['exec', '--foo']).done).toBe(2);
    expect(await f.run(1,JSON.stringify({type:'item.completed',item:{text:'usage limit reached was discussed in the diff'}})).done).toBe(1);
    expect(f.status()).toEqual({out: {}, notices: []});
  });

  it('persists a short-limit continuation and launches it after reset on the saved account, without a takeover', async () => {
    const f=fixture(),thread='01a15bb4-3b98-70f3-87f2-90680fd71911';
    const write=vi.spyOn(process.stdout,'write').mockImplementation(()=>true);
    try {
      expect(await f.run(1,`{"type":"thread.started","thread_id":"${thread}"}\nERROR: You've hit your usage limit. Try again in 2 hours.`,['-C',f.root,'--json','fix it'],{twin:'desktop',reading:()=>null}).done).toBe(1);
      const printed=write.mock.calls.map(c=>String(c[0])).join('');
      expect(printed).toContain('resumes automatically at');expect(printed).not.toContain('CLAUDE TAKEOVER HANDOFF');
      let q=new CodexResumeQueue(f.statePath);
      const first=q.list()[0],saved=JSON.parse(first.body);
      expect(saved).toMatchObject({thread,home:join(f.root,'codex'),cwd:realpathSync(f.root),due:f.now+121*60_000});
      expect(saved.args).toEqual(expect.arrayContaining(['exec','--json','resume',thread,'-']));expect(saved.args).not.toContain('-C');
      expect(codexResumeArgs(['exec','-C','subfolder','--sandbox','workspace-write','fix'],thread)).toEqual(['exec','--sandbox','workspace-write','--json','resume',thread,'-']);
      expect(codexResumeArgs(['exec','resume','--last','-m','gpt-6-astra','continue'],thread)).toEqual(['exec','-m','gpt-6-astra','--json','resume',thread,'-']);
      expect(shortCodexReset('weekly usage limit reached; try again in 2 hours',f.now,saved.home)).toBeNull();
      expect(shortCodexReset('usage limit reached; try again in 7 hours',f.now,saved.home)).toBeNull();
      expect(shortCodexReset('usage limit reached',f.now,saved.home)).toBeNull();
      expect(shortCodexReset('usage limit reached; try again at an unknown time',f.now,saved.home)).toBeNull();
      expect(shortCodexReset('usage limit reached; try again at 25:99',f.now,saved.home)).toBeNull();
      q.close();q=new CodexResumeQueue(f.statePath);
      try {
        await q.tick(saved.due-1);expect(q.list()[0].state).toBe('pending');
        // A real detached fixture process proves persisted launch/stdin/account behavior without a model call.
        const otherHome=join(f.root,'other-account'),firstThread='queued:02a15bb4-3b98-70f3-87f2-90680fd71911',secondThread='queued:03a15bb4-3b98-70f3-87f2-90680fd71911';
        const fixtureId=q.enqueue({...saved,home:otherHome,codexTwin:'cli',thread:firstThread,due:f.now,binary:process.execPath,args:['-e',`const fs=require('node:fs');let s='';process.stdin.on('data',b=>s+=b);process.stdin.on('end',()=>{if(!fs.existsSync(process.argv[1])){fs.writeFileSync(process.argv[1],'attempted');console.log('ERROR: thread already has an active writer');return;}console.log(JSON.stringify({type:'turn.completed',home:process.env.CODEX_HOME,prompt:s,text:'usage limit reached was discussed'}));});`,join(f.root,'attempt')],start:{prompt:'first queued task'}});
        const secondId=q.enqueue({...saved,home:otherHome,codexTwin:'cli',thread:secondThread,due:f.now-1,binary:process.execPath,args:['-e',`console.log('{"type":"turn.completed"}')`],start:{prompt:'second queued task'}});
        const attempt=()=>q.list().find(r=>r.id===fixtureId)!;
        await q.tick(f.now);
        expect(q.held(firstThread)).toBe(true);
        await vi.waitFor(async()=>{await q.tick(f.now);expect(attempt().state).toBe('pending');},{timeout:5000});
        expect(q.list().find(r=>r.id===secondId)!.state).toBe('pending'); // FIFO retains retry position.
        expect(q.list()[0].state).toBe('pending'); // The other account's future reset does not block this account.
        const refusedLog=attempt().log;
        await q.tick(f.now+60_000);
        await vi.waitFor(async()=>{await q.tick(f.now+60_000);expect(attempt().state).toBe('completed');expect(q.list().find(r=>r.id===secondId)!.state).toBe('completed');},{timeout:5000});
        const row=attempt(),output=JSON.parse(readFileSync(row.log!,'utf8').trim());
        expect(row.log).not.toBe(refusedLog);expect(readFileSync(refusedLog!,'utf8')).toContain('active writer');
        expect(output.home).toBe(canonicalCodexHome(otherHome));expect(output.prompt).toBe('first queued task');
        expect(q.held(thread)).toBe(false);expect(q.cancel(first.id)).toBe(true);expect(q.held(thread)).toBe(false);
        // Reopen a persisted interrupted launch with a reused PID from a different boot.
        const recovered='04a15bb4-3b98-70f3-87f2-90680fd71911',log=join(f.root,'reboot.jsonl');
        const rebootId=q.enqueue({...saved,thread:'queued:reboot',due:f.now,args:['exec','--json','-'],start:{prompt:'original task'}});
        q.close();
        writeFileSync(log,JSON.stringify({type:'thread.started',thread_id:recovered}));writeFileSync(log+'.pid',JSON.stringify({pid:process.pid,boot:0}));
        const db=new DatabaseSync(f.statePath+'.resumes.sqlite');
        try{db.prepare("UPDATE codex_resumes SET state='running',pid=?,log=? WHERE id=?").run(process.pid,log,rebootId);}finally{db.close();}
        q=new CodexResumeQueue(f.statePath);await q.tick(f.now);
        const recoveredRow=q.list().find(r=>r.id===rebootId)!;
        expect(recoveredRow.state).toBe('pending');expect(JSON.parse(recoveredRow.body)).toMatchObject({thread:recovered,args:['exec','--json','resume',recovered,'-']});
        expect(q.held(recovered)).toBe(false);expect(q.cancel(rebootId)).toBe(true);
      } finally {q.close();}
    } finally {write.mockRestore();}
  });

  it('refuses to start when the quota left could stop the task halfway, unless forced', async () => {
    const f = fixture(), err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const nearly = f.run(0, 'done', ['--json', 'fix it'], {reading: () => reading(CODEX_PREFLIGHT.primary + 1, 20)});
      expect(await nearly.done).toBe(CODEX_PREFLIGHT_EXIT);expect(nearly.exec).not.toHaveBeenCalled();
      expect(err.mock.calls.map(c => String(c[0])).join('')).toContain('not started');
      const weekly = f.run(0, 'done', ['--json', 'fix it'], {reading: () => reading(10, CODEX_PREFLIGHT.secondary)});
      expect(await weekly.done).toBe(CODEX_PREFLIGHT_EXIT);
      const reset = f.run(0, 'done', ['--json', 'fix it'], {reading: () => reading(100, 20, {reached: true, primaryResetsAt: f.now - 1000})});
      expect(await reset.done).toBe(0);expect(reset.exec).toHaveBeenCalledTimes(1);
      const forced = f.run(0, 'done', ['--oab-force', '--json', 'fix it'], {reading: () => reading(99, 99)});
      expect(await forced.done).toBe(0);expect(forced.exec.mock.calls[0][1]).not.toContain('--oab-force');
      const n = new NativeWorkflow(f.statePath + '.native.sqlite', () => f.now);
      try { n.reportUnavailable({agentId: 'x', identity: 'global', sessionContext: {provider: 'claude', sessionId: 's'}} as never, 'codex', 'quota', 'usage limit seen', f.now + 3_600_000); } finally { n.close(); }
      const recorded = f.run(0, 'done', ['--json', 'fix it'], {reading: () => null});
      expect(await recorded.done).toBe(CODEX_PREFLIGHT_EXIT);expect(recorded.exec).not.toHaveBeenCalled();
      let q=new CodexResumeQueue(f.statePath);
      try{const saved=JSON.parse(q.list()[0].body);expect(saved).toMatchObject({cwd:realpathSync(f.root),home:canonicalCodexHome(join(f.root,'codex')),due:f.now+61*60_000,start:{prompt:expect.stringContaining('fix it')}});expect(saved.args.at(-1)).toBe('-');expect(saved.args).not.toContain('resume');}finally{q.close();}
      // Ambiguous `resume --last` is rejected fail-closed without queueing; explicit verified thread UUID is queued.
      expect(await f.run(0,'done',['exec','resume','--last','continue'],{reading:()=>null}).done).toBe(CODEX_PREFLIGHT_EXIT);
      const resumeThread='05a15bb4-3b98-70f3-87f2-90680fd71915';
      writeRollout(f.root,resumeThread);
      expect(await f.run(0,'done',['exec','resume',resumeThread,'continue'],{reading:()=>null}).done).toBe(CODEX_PREFLIGHT_EXIT);
      q=new CodexResumeQueue(f.statePath);try{expect(q.list()).toHaveLength(2);const saved=JSON.parse(q.list()[1].body);expect(saved.args.slice(-3)).toEqual(['resume',resumeThread,'-']);expect(saved.start.prompt).toContain('continue');}finally{q.close();}
      // A known weekly reset is queued too when a new task was refused before launch.
      const weeklyRoot=join(f.root,'weekly');mkdirSync(weeklyRoot);
      const weeklyQueued=f.run(0,'done',['--json','weekly task'],{statePath:join(weeklyRoot,'queue'),reading:()=>reading(10,100,{secondaryResetsAt:f.now+24*3_600_000})});
      expect(await weeklyQueued.done).toBe(CODEX_PREFLIGHT_EXIT);expect(weeklyQueued.exec).not.toHaveBeenCalled();
      q=new CodexResumeQueue(join(weeklyRoot,'queue'));try{expect(JSON.parse(q.list()[0].body).due).toBe(f.now+24*3_600_000+60_000);}finally{q.close();}
    } finally { err.mockRestore(); }
  });

  it('does not enqueue quota continuations for a one-shot resume', async () => {
    const f=fixture(),err=vi.spyOn(process.stderr,'write').mockImplementation(()=>true);
    try {
      const preflight=f.run(0,'done',['--json','fix it'],{
        reading:()=>reading(100,20,{reached:true,primaryResetsAt:f.now+60_000}),autoResume:false,
      });
      expect(await preflight.done).toBe(CODEX_PREFLIGHT_EXIT);
      expect(preflight.exec).not.toHaveBeenCalled();
      let q=new CodexResumeQueue(f.statePath);
      try {expect(q.list()).toHaveLength(0);} finally {q.close();}

      const thread='06a15bb4-3b98-70f3-87f2-90680fd71919';
      const tail=`{"type":"thread.started","thread_id":"${thread}"}\nERROR: You've hit your usage limit. Try again in 2 hours.`;
      const postrun=f.run(1,tail,['--json','fix it'],{reading:()=>reading(0,0),autoResume:false});
      expect(await postrun.done).toBe(1);
      expect(postrun.exec).toHaveBeenCalledTimes(1);
      q=new CodexResumeQueue(f.statePath);
      try {expect(q.list()).toHaveLength(0);} finally {q.close();}
    } finally {err.mockRestore();}
  });

  it('asks Codex itself when the newest reading predates the current login (another account)', async () => {
    const f = fixture(), err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      mkdirSync(join(f.root, 'codex'));writeFileSync(join(f.root, 'codex', 'auth.json'), '{}');
      const login = (f.now - 60_000) / 1000;utimesSync(join(f.root, 'codex', 'auth.json'), login, login);
      const live = vi.fn(async () => reading(0, 56));
      const fresh = f.run(0, 'done', ['--json', 'fix it'], {reading: () => reading(100, 47, {at: f.now - 120_000, reached: true}), liveReading: live});
      expect(await fresh.done).toBe(0);expect(live).toHaveBeenCalledTimes(1);expect(fresh.exec).toHaveBeenCalledTimes(1);
      const full = f.run(0, 'done', ['--json', 'fix it'], {reading: () => reading(10, 20, {at: f.now - 120_000}), liveReading: async () => reading(100, 20, {reached: true})});
      expect(await full.done).toBe(CODEX_PREFLIGHT_EXIT);expect(full.exec).not.toHaveBeenCalled();
      const after = vi.fn(async () => reading(0, 0));
      const same = f.run(0, 'done', ['--json', 'fix it'], {reading: () => reading(CODEX_PREFLIGHT.primary + 1, 20, {at: f.now - 30_000}), liveReading: after});
      expect(await same.done).toBe(CODEX_PREFLIGHT_EXIT);expect(after).not.toHaveBeenCalled();
    } finally { err.mockRestore(); }
  });

  it('drops the `--` commander keeps when --oab-force comes before it', async () => {
    const f = fixture(), thread='01a15bb4-3b98-70f3-87f2-90680fd71912';
    writeRollout(f.root,thread);
    const {exec, done} = f.run(0, 'done', ['--oab-force', '--', 'exec', 'resume', thread, 'go']);
    expect(await done).toBe(0);
    const args = exec.mock.calls[0][1];
    expect(args[0]).toBe('exec');expect(args).not.toContain('--');expect(args).not.toContain('--oab-force');
    expect(args.slice(-3, -1)).toEqual(['resume', thread]);expect(args.at(-1)).toMatch(/\bgo\b.*\[Agent Bridge\]/s);
  });

  it('gives Codex its Claude contact and a progress file, and hands its notes to Claude when the limit stops it', async () => {
    const f = fixture(), write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const thread='01a15bb4-3b98-70f3-87f2-90680fd71911';
      writeRollout(f.root,thread);
      const {exec, done} = f.run(1, 'ERROR: usage limit reached', ['resume', thread, '-m', 'gpt-6-astra', 'finish the parser'], {claudeContact: async () => 'claude-agent-1'});
      exec.mockImplementation(async (_b, args, _c, env) => { writeFileSync(env.OAB_CODEX_PROGRESS, 'Objective: parser\nDone: tokenizer (npm test passed)\nNext: error recovery'); return {code: 1, tail: 'ERROR: usage limit reached'}; });
      expect(await done).toBe(1);
      const args = exec.mock.calls[0][1];
      expect(args.slice(0, 7)).toEqual(['exec', '-c', 'mcp_servers.open-agent-bridge.tool_timeout_sec=900.0', 'resume', thread, '-m', 'gpt-6-astra']);
      expect(args[7]).toContain('message_client_session(clientId="claude-agent-1", message, expectsResponse=true, timeoutMs=600000)');
      expect(args[7]).toContain('channel_inbox(pendingOnly=true)');
      expect(args[7]).toMatch(/finish the parser\b.*\[Agent Bridge\]/s);
      expect(exec.mock.calls[0][3]).toMatchObject({OAB_CLAUDE_CONTACT: 'claude-agent-1'});
      const printed = write.mock.calls.map(c => String(c[0])).join('');
      expect(printed).toContain('Codex chat 01a15bb4-3b98-70f3-87f2-90680fd71911');
      expect(printed).toContain('Done: tokenizer (npm test passed)');
      expect(printed).toContain('Do not re-confirm the objective');
      const saved = /\(Saved as (.*\.md)\)/.exec(printed)![1];
      expect(readFileSync(saved, 'utf8')).toContain('Next: error recovery');
    } finally { write.mockRestore(); }
  });

  it('keeps a tool timeout the caller set and adds one otherwise', async () => {
    const f = fixture(), own = f.run(0, '', ['-c', 'mcp_servers.open-agent-bridge.tool_timeout_sec=30', 'go'], {reading: () => null});
    expect(await own.done).toBe(0);
    expect(own.exec.mock.calls[0][1]).toEqual(['exec', '-c', 'mcp_servers.open-agent-bridge.tool_timeout_sec=30', expect.stringMatching(/\bgo\b.*\[Agent Bridge\]/s)]);
    const added = f.run(0, '', ['exec', 'go'], {reading: () => null});
    expect(await added.done).toBe(0);
    expect(added.exec.mock.calls[0][1].slice(0, 3)).toEqual(['exec', '-c', 'mcp_servers.open-agent-bridge.tool_timeout_sec=900.0']);
  });

  it('locates the prompt, resumed thread and folder in codex exec arguments', () => {
    expect(execShape(['exec', '--json', '-m', 'x', 'do it'])).toEqual({prompt: 4, thread: null, cd: null});
    expect(execShape(['exec', '-C', '/p', 'resume', '--json', 'abc', '-'])).toEqual({prompt: null, thread: 'abc', cd: '/p'});
    expect(execShape(['exec', 'resume', '--last', 'go on'])).toEqual({prompt: 3, thread: null, cd: null});
    expect(execShape(['exec', '--json'])).toEqual({prompt: null, thread: null, cd: null});
  });

  it('finds only real limit lines', () => {
    expect(codexLimitLine('a\nRate limit reached for requests\nb')).toBe('Rate limit reached for requests');
    expect(codexLimitLine('edited src/quota.ts')).toBeNull();
    expect(codexLimitLine('stream error: exceeded retry limit, last status: 429 Too Many Requests')).toBe('stream error: exceeded retry limit, last status: 429 Too Many Requests');
    expect(codexLimitLine('ERROR: insufficient credits for this request')).toBe('ERROR: insufficient credits for this request');
    // Codex's own prose about limits is not an error, and the last real error wins.
    for (const prose of ['API answers 304, which costs no rate limit, and the cycle ends.', 'The API has a rate limit of 60 requests a minute.',
      'I checked the usage limit handling in codex-run.ts.', 'Backs off when the quota is low.'])
      expect(codexLimitLine(prose)).toBeNull();
    expect(codexLimitLine('Rate limit reached for requests\nretrying\nERROR: You\'ve hit your usage limit. Try again at 5:44 PM.')).toBe('ERROR: You\'ve hit your usage limit. Try again at 5:44 PM.');
  });
});
