import {mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {
  CODEX_PREFLIGHT_EXIT,
  CodexLaneStore,
  CodexResumeQueue,
  codexLaneKey,
  injectLaneResume,
  parseOabRunFlags,
  runCodex,
  type CodexRunOptions,
} from '../gemini-web/codex-run.js';
import type {CodexRateReading} from '../gemini-web/codex-quota.js';

const clean: Array<() => void> = [];
afterEach(() => {
  vi.unstubAllEnvs();
  while (clean.length) clean.pop()!();
});

const reading = (primary: number | null, secondary: number | null, extra: Partial<CodexRateReading> = {}): CodexRateReading =>
  ({at: 0, primary, secondary, primaryResetsAt: null, secondaryResetsAt: null, reached: false, ...extra});

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'codex-lane-')));
  const statePath = join(root, 'queue');
  let now = new Date('2026-11-24T13:00:00.000Z').getTime();
  const desktop = join(root, 'codex'), cli = join(root, 'codex-cli');
  mkdirSync(desktop);
  mkdirSync(cli);
  vi.stubEnv('CODEX_HOME', desktop);
  vi.stubEnv('OAB_CODEX_CLI_HOME', cli);
  vi.stubEnv('AGENT_BRIDGE_IDENTITY', 'global');
  clean.push(() => rmSync(root, {recursive: true, force: true}));
  const run = (
    execImpl: NonNullable<CodexRunOptions['exec']>,
    args: string[],
    extra: Partial<CodexRunOptions> = {},
  ) => runCodex(args, {
    cwd: root,
    statePath,
    twin: 'desktop',
    now: () => now,
    exec: execImpl,
    claudeContact: async () => null,
    progressDir: join(root, 'progress'),
    reading: () => reading(10, 10),
    ...extra,
  });
  const writeRollout = (thread: string) => {
    // findRollout scans wall-clock local calendar days, not the injected quota clock.
    const date = new Date();
    const dir = join(desktop, 'sessions', String(date.getFullYear()), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0'));
    mkdirSync(dir, {recursive: true});
    writeFileSync(join(dir, `rollout-${date.toISOString().replace(/[:.]/g, '-')}-${thread}.jsonl`),
      JSON.stringify({timestamp: date.toISOString(), type: 'session_meta', payload: {id: thread, cwd: root}}) + '\n');
  };
  return {root, statePath, now: () => now, advance: (ms: number) => { now += ms; }, run, writeRollout};
}

describe('oab codex persistent lane', () => {
  it('parses --oab-lane, --oab-task, --oab-progress and injects resume cleanly', () => {
    const parsed = parseOabRunFlags(['--oab-lane', 'A', '--oab-task=A04', '--oab-force', '--', '-C', '/repo', '-m', 'gpt-6-astra', 'do A04']);
    expect(parsed).toEqual({
      force: true,
      twin: undefined,
      lane: 'A',
      taskId: 'A04',
      progressFile: undefined,
      args: ['--', '-C', '/repo', '-m', 'gpt-6-astra', 'do A04'],
    });
    const thread = '01a1da9d-8c79-7fb3-9491-4baffc9492b9';
    expect(injectLaneResume(['exec', '-C', '/repo', '-m', 'gpt-6-astra', 'do A02'], thread)).toEqual([
      'exec', '-C', '/repo', '-m', 'gpt-6-astra', 'resume', thread, 'do A02',
    ]);
    expect(injectLaneResume(['exec', 'resume', thread, 'do A02'], thread)).toEqual([
      'exec', 'resume', thread, 'do A02',
    ]);
    expect(() => injectLaneResume(['exec', 'resume', '99999999-9999-4999-8999-999999999999', 'do A02'], thread)).toThrow(/Lane thread mismatch/);
  });

  it('creates one fixed thread on task A01 and automatically resumes that same thread on A02 and A03', async () => {
    const f = fixture();
    const fixedThread = '01a1da9d-8c79-7fb3-9491-4baffc9492b9';
    const seenArgs: string[][] = [];
    const seenProgress: string[] = [];

    const exec = vi.fn(async (_b: string, args: string[], _c: string, env: Record<string, string>) => {
      seenArgs.push(args);
      seenProgress.push(env.OAB_CODEX_PROGRESS);
      if (seenArgs.length === 1) {
        f.writeRollout(fixedThread);
        return {code: 0, tail: `{"type":"thread.started","thread_id":"${fixedThread}"}\n{"type":"turn.completed"}`};
      }
      return {code: 0, tail: '{"type":"turn.completed"}'};
    });

    expect(await f.run(exec, ['--oab-lane', 'A', '--oab-task', 'A01', '--', '-C', f.root, '-m', 'gpt-6-astra', 'Do A01'])).toBe(0);
    expect(await f.run(exec, ['--oab-lane', 'A', '--oab-task', 'A02', '--', '-C', f.root, '-m', 'gpt-6-astra', 'Do A02'])).toBe(0);
    expect(await f.run(exec, ['--oab-lane', 'A', '--oab-task', 'A03', '--', '-C', f.root, '-m', 'gpt-6-astra', 'Do A03'])).toBe(0);

    expect(seenArgs[0]).not.toContain('resume');
    expect(seenArgs[1]).toEqual(expect.arrayContaining(['-m', 'gpt-6-astra', 'resume', fixedThread]));
    expect(seenArgs[2]).toEqual(expect.arrayContaining(['-m', 'gpt-6-astra', 'resume', fixedThread]));
    expect(new Set(seenProgress).size).toBe(1);
    expect(seenProgress[0]).toContain('lane-');

    const ls = new CodexLaneStore(f.statePath);
    try {
      const lane = ls.get('A', f.root, join(f.root, 'codex'));
      expect(lane).toMatchObject({lane_name: 'A', thread_id: fixedThread, state: 'bound', turn_count: 3, last_task_id: 'A03', active_pid: null});
    } finally {
      ls.close();
    }
  });

  it('prevents empty chat creation and duplicate queue entries when retrying during quota outage', async () => {
    const f = fixture();
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      // 1. Lane chưa từng chạy mà quota đã chạm trần -> từ chối trước khi spawn, không tạo lane thread
      const execNever = vi.fn(async () => ({code: 0, tail: ''}));
      const pre = await f.run(execNever, ['--oab-lane', 'A', '--oab-task', 'A04', '--', 'Do A04'], {
        reading: () => reading(95, 20, {primaryResetsAt: f.now() + 3_600_000}),
      });
      expect(pre).toBe(CODEX_PREFLIGHT_EXIT);
      expect(execNever).not.toHaveBeenCalled();

      // 2. Retry nhiều lần khi đang có 1 resume pending trên cùng lane -> không enqueue thêm
      const preRetry = await f.run(execNever, ['--oab-lane', 'A', '--oab-task', 'A04', '--', 'Do A04'], {
        reading: () => reading(95, 20, {primaryResetsAt: f.now() + 3_600_000}),
      });
      expect(preRetry).toBe(CODEX_PREFLIGHT_EXIT);
      const q = new CodexResumeQueue(f.statePath);
      try {
        expect(q.list()).toHaveLength(1);
        q.cancel(q.list()[0].id);
      } finally {
        q.close();
      }

      // 3. Chạy thật A04 bị usage limit giữa chừng -> lưu đúng 1 resume entry; retry lặp lại đều bị chặn sạch
      const fixedThread = '02a1da9d-8c79-7fb3-9491-4baffc9492b9';
      const execLimit = vi.fn(async () => ({
        code: 1,
        tail: `{"type":"thread.started","thread_id":"${fixedThread}"}\nERROR: You've hit your usage limit. Try again in 2 hours.`,
      }));
      expect(await f.run(execLimit, ['--oab-lane', 'A', '--oab-task', 'A04', '--', 'Do A04'])).toBe(1);
      expect(execLimit).toHaveBeenCalledTimes(1);

      // Các vòng sleep 1800 gọi lại với --oab-force hay không đều thấy lane đang chờ reset -> exit 75
      expect(await f.run(execLimit, ['--oab-lane', 'A', '--oab-task', 'A04', '--oab-force', '--', 'Do A04'])).toBe(CODEX_PREFLIGHT_EXIT);
      expect(await f.run(execLimit, ['--oab-lane', 'A', '--oab-task', 'A04', '--', 'Do A04'])).toBe(CODEX_PREFLIGHT_EXIT);
      expect(execLimit).toHaveBeenCalledTimes(1);

      const q2 = new CodexResumeQueue(f.statePath);
      try {
        const pending = q2.list().filter(r => r.state === 'pending');
        expect(pending).toHaveLength(1);
        expect(pending[0].thread).toBe(fixedThread);
        expect(pending[0].lane_key).toBe(codexLaneKey('global', f.root, join(f.root, 'codex'), 'A'));
      } finally {
        q2.close();
      }
    } finally {
      err.mockRestore();
      out.mockRestore();
    }
  });

  it('refuses switching CODEX_HOME on an active lane and marks lane broken instead of creating a replacement on missing rollout', async () => {
    const f = fixture();
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const fixedThread = '03a1da9d-8c79-7fb3-9491-4baffc9492b9';
      const ls = new CodexLaneStore(f.statePath);
      try {
        ls.bindExplicit({laneName: 'A', cwd: f.root, home: join(f.root, 'codex'), threadId: fixedThread, reason: 'explicit'});
      } finally {
        ls.close();
      }

      // Đổi sang CLI twin khác CODEX_HOME phải bị từ chối
      const execOther = vi.fn(async () => ({code: 0, tail: ''}));
      expect(await f.run(execOther, ['--oab-lane', 'A', '--', 'Continue'], {twin: 'cli'})).toBe(CODEX_PREFLIGHT_EXIT);
      expect(execOther).not.toHaveBeenCalled();

      // Missing local provenance must fail before execution; a verified thread
      // that Codex subsequently cannot load must mark the lane broken.
      const execMissing = vi.fn(async () => ({code: 1, tail: 'Error: thread not found'}));
      expect(await f.run(execMissing, ['--oab-lane', 'A', '--', 'Continue'])).toBe(CODEX_PREFLIGHT_EXIT);
      expect(execMissing).not.toHaveBeenCalled();
      expect(err.mock.calls.map(c => String(c[0])).join('')).toContain('has no verified rollout');
      f.writeRollout(fixedThread);
      expect(await f.run(execMissing, ['--oab-lane', 'A', '--', 'Continue'])).toBe(1);
      expect(await f.run(execMissing, ['--oab-lane', 'A', '--', 'Continue'])).toBe(CODEX_PREFLIGHT_EXIT);
      expect(execMissing).toHaveBeenCalledTimes(1);

      const ls2 = new CodexLaneStore(f.statePath);
      try {
        expect(ls2.get('A', f.root, join(f.root, 'codex'))?.state).toBe('broken');
        expect(ls2.reset({laneName: 'A', cwd: f.root, reason: 'start phase 2'})).toBe(true);
        expect(ls2.inspect('A', f.root, join(f.root, 'codex'))).toBeNull();
      } finally {
        ls2.close();
      }
    } finally {
      err.mockRestore();
    }
  });

  it('publishes codexQuota and active lanes into worker-status.json in one read', async () => {
    const f = fixture();
    const {buildWorkerStatus, readWorkerLanes} = await import('../gemini-web/worker-status.js');
    const fixedThread = '04a1da9d-8c79-7fb3-9491-4baffc9492b9';
    const ls = new CodexLaneStore(f.statePath);
    try {
      ls.bindExplicit({laneName: 'A', cwd: f.root, home: join(f.root, 'codex'), threadId: fixedThread, reason: 'active'});
    } finally {
      ls.close();
    }
    const lanes = readWorkerLanes(f.statePath);
    expect(lanes).toEqual([expect.objectContaining({lane: 'A', state: 'bound', threadId: fixedThread})]);
    const status = buildWorkerStatus({}, f.now(), null, true, {
      codex: {home: join(f.root, 'codex'), primaryUsedPct: 12, secondaryUsedPct: 34, primaryResetsAt: null, secondaryResetsAt: null, reached: false, at: new Date(f.now()).toISOString()},
      'codex-cli': {home: join(f.root, 'codex-cli'), primaryUsedPct: 0, secondaryUsedPct: 48, primaryResetsAt: null, secondaryResetsAt: null, reached: false, at: new Date(f.now()).toISOString()},
    }, lanes);
    expect(status.summaryLine).toContain('Codex OK (5h 12%, wk 34%).');
    expect(status.summaryLine).toContain('Codex CLI OK (5h 0%, wk 48%).');
    expect(status.codexQuota?.codex?.primaryUsedPct).toBe(12);
    expect(status.codexQuota?.['codex-cli']).toMatchObject({home: join(f.root, 'codex-cli'), primaryUsedPct: 0, secondaryUsedPct: 48});
    expect(status.lanes?.[0]).toMatchObject({lane: 'A', threadId: fixedThread});
  });
});
