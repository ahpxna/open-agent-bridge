import {mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, describe, expect, it} from 'vitest';
import {ArgonJobs} from '../gemini-web/jobs.js';
import {digest, NativeWorkflow} from '../gemini-web/native-workflow.js';
import {GeminiWebStore} from '../gemini-web/store.js';
import {isQuotaStopReason, WorkerTakeover} from '../gemini-web/worker-takeover.js';
import type {AgentRegistration} from '../types/messages.js';

const clean: Array<() => void> = [];
const card = {name: 'C', description: '', url: '', version: '1', protocolVersion: '0.3.0', capabilities: {streaming: false, pushNotifications: false, stateTransitionHistory: false}, defaultInputModes: ['text'], defaultOutputModes: ['text'], skills: []};
afterEach(() => { while (clean.length) clean.pop()!(); });

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'takeover-'))), statePath = join(root, 'queue');
  let now = new Date('2026-10-20T12:00:00.000Z').getTime();
  const appOsDir = join(root, 'AppOS'), otherDir = join(root, 'OtherRepo');
  for (const d of [appOsDir, otherDir]) mkdirSync(d, {recursive: true});
  writeFileSync(join(root, 'codex-policy.json'), JSON.stringify({allowProjects: [appOsDir], trackerProject: join(root, 'tracker')}));
  const n = new NativeWorkflow(statePath + '.native.sqlite', () => now, join(root, 'codex-policy.json'), join(root, 'codex')), s = new GeminiWebStore(statePath, () => now);
  n.enable();
  const tasksDir = join(root, 'gemini-tasks');
  const takeover = () => { const t = new WorkerTakeover(statePath, () => now, tasksDir); try { return {run: t.run(true), reports: t.reports()}; } finally { t.close(); } };
  const takeoverMessages = () => n.outbox().filter(e => e.payload.meta?.takeover === true);
  clean.push(() => { s.close(); n.close(); rmSync(root, {recursive: true, force: true}); });
  const project = (name: string, dir: string) => {
    writeFileSync(join(dir, 'code.txt'), `${name} base\n`);
    writeFileSync(join(dir, 'unchanged.txt'), 'same\n');
    const hex = Buffer.from(name).toString('hex').padEnd(12, '0').slice(0, 12);
    const claude: AgentRegistration = {agentId: `claude-${name}`, name, url: '', wsUrl: '', port: 0, entryType: 'client', identity: 'global', projectPath: dir, projectName: name, projectType: 'ts', registeredAt: now, clientInfo: {clientName: 'claude-code', clientVersion: 'test'}, sessionContext: {provider: 'claude', sessionId: `11111111-1111-4111-8111-${hex}`}, card};
    const codex: AgentRegistration = {...claude, agentId: `codex-${name}`, sessionContext: {provider: 'codex', sessionId: `22222222-2222-4222-8222-${hex}`}};
    n.bind({project: dir, folder: dir, title: name, account: 'user', status: 'active', evidence: 'bind'});
    const jobs = new ArgonJobs(s, claude, async m => m, n);
    const running = async (key: string, priority?: 'low' | 'high') => {
      const plan = n.create(claude, codex.sessionContext!.sessionId, key, {objective: `Implement ${name}:${key}`, acceptance: ['tests pass'], constraints: [], paths: ['code.txt', 'unchanged.txt'], priority});
      n.confirm(plan.id, claude, plan.hash); n.confirm(plan.id, codex, plan.hash);
      const {id} = await jobs.submit(key, `Work ${key}`, undefined, plan.id) as {id: string};
      const lease = s.claim(900_000, id)!, grant = s.workerGrant(id, lease.token!);
      for (const st of ['submitting', 'submitted'] as const) s.checkpointNative(id, lease.token!, st, name, dir, 'Task', 'Argon', 'not-exposed', 'user');
      s.workerContext(id, grant.capability, ['code.txt']);
      return {plan, jobId: id, grant};
    };
    return {dir, claude, codex, running};
  };
  return {root, statePath, tasksDir, appOsDir, otherDir, n, s, now: () => now, advance: (ms: number) => { now += ms; }, project, takeover, takeoverMessages};
}

describe('worker takeover', () => {
  it('recognises quota stops but not ordinary blocks', () => {
    expect(isQuotaStopReason("You've hit your usage limit. Try again at 2:14 PM.")).toBe(true);
    expect(isQuotaStopReason('Lease expired after submission began without a result (Gemini stopped, ran out of quota, or is still busy)')).toBe(true);
    expect(isQuotaStopReason('Native Gemini delivery: Chat "job-apply-os" not found')).toBe(false);
    expect(isQuotaStopReason('Cannot find quota.ts in the scope')).toBe(false);
  });

  it('checkpoints a Gemini quota stop, hands a revision to Claude once, and keeps the partial edits', async () => {
    const f = fixture(), p = f.project('OtherRepo', f.otherDir), {plan, jobId, grant} = await p.running('feat-1');
    f.s.workerHeartbeat(jobId, grant.capability, 'Halfway through code.txt; vitest 3 passed');
    f.s.recordOversight(jobId, {lines: ['Drafting helper'], running: true, writesFolder: false});
    writeFileSync(join(p.dir, 'code.txt'), 'OtherRepo partial edit\n');
    // Gemini's own working copy holds its unsubmitted edits.
    const ws = join(f.tasksDir, 'c_abc', 'workspace', 'repo');
    mkdirSync(join(f.tasksDir, 'c_abc', 'backup', p.dir), {recursive: true}); mkdirSync(ws, {recursive: true});
    writeFileSync(join(ws, 'unchanged.txt'), 'Gemini edit\n');
    f.s.workerBlock(jobId, grant.capability, 'Gemini hit its usage limit; try again later');
    // Gemini's own report is an observed outage that every chat hears about.
    expect(f.n.unavailable(p.claude, 'gemini')).toMatchObject({reason: 'quota'});
    const [cp] = f.takeover().run;
    expect(cp).toMatchObject({jobId, assignedWorker: 'claude', state: 'dispatched', stoppedWorker: 'gemini'});
    expect(cp.partialDiff).toEqual([expect.objectContaining({path: 'code.txt', currentContent: 'OtherRepo partial edit\n'})]);
    expect(cp.workspace).toEqual({dir: ws, changed: ['unchanged.txt']});
    expect(cp.progressLines).toEqual(['Halfway through code.txt; vitest 3 passed', 'Drafting helper']);
    expect(cp.reportedTests).toEqual(['Halfway through code.txt; vitest 3 passed']);
    expect(readFileSync(join(p.dir, 'code.txt'), 'utf8')).toBe('OtherRepo partial edit\n');
    const rev = f.n.planById(cp.revisionPlanId!);
    expect(rev).toMatchObject({revisionOf: plan.id, takeoverBy: 'claude', objective: plan.objective, confirmed: ['claude', 'codex']});
    expect(rev.base['code.txt']).toBe(digest(readFileSync(join(p.dir, 'code.txt'))));
    expect(rev.carriedConfirmations?.every(c => c.label.includes(`carried over from ${plan.id}`))).toBe(true);
    const msgs = f.takeoverMessages();
    expect(msgs).toHaveLength(1);
    expect(msgs[0].payload).toMatchObject({toAgentId: p.claude.agentId});
    expect(msgs[0].payload.content).toContain(`argon_change(action="stage_local", planId="${rev.id}"`);
    expect(msgs[0].payload.content).toContain(`argon_change(action="stage_workspace", planId="${plan.id}")`);
    // Run again (as every relay tick does): nothing new is sent.
    const again = f.takeover();
    expect(again.run).toEqual([]);
    expect(f.takeoverMessages()).toHaveLength(1);
    expect(again.reports).toHaveLength(1);
    expect(again.reports[0].content).toContain(`handed to Claude (claude-fallback) as revision plan ${rev.id}`);
    // Claude can stage the revision locally even after the Gemini outage is cleared.
    f.n.clearUnavailable(p.claude, 'gemini');
    expect(f.n.recordLocal(rev.id, p.claude, 'Finished by Claude', [{path: 'code.txt', content: 'done\n'}])).toMatchObject({origin: 'claude-fallback', planId: rev.id});
  });

  it('goes to Codex only in Codex-allowed projects, waits when nobody is free, and retries on recovery', async () => {
    const f = fixture(), app = f.project('AppOS', f.appOsDir), other = f.project('OtherRepo', f.otherDir);
    const jApp = await app.running('appos-job'), jOther = await other.running('other-job');
    f.n.reportUnavailable(app.claude, 'claude', 'quota', 'Claude out', f.now() + 3_600_000);
    f.s.blockStopped(jApp.jobId, 'Gemini quota limit reached');
    f.s.blockStopped(jOther.jobId, 'Gemini quota limit reached');
    f.takeover();
    expect(f.s.takeover(jApp.jobId)).toMatchObject({assignedWorker: 'codex', state: 'dispatched'});
    const toCodex = f.takeoverMessages().filter(e => e.payload.toAgentId === 'astra-audit');
    expect(toCodex).toHaveLength(1);
    expect(toCodex[0].payload.content).toContain(jApp.jobId);
    expect(toCodex[0].payload.meta?.targetSession).toBe(app.codex.sessionContext!.sessionId);
    expect(f.s.takeover(jOther.jobId)).toMatchObject({assignedWorker: null, state: 'waiting-for-worker', revisionPlanId: null});
    expect(f.takeoverMessages().some(e => e.payload.content.includes(jOther.jobId) && e.payload.toAgentId === 'astra-audit')).toBe(false);
    f.n.clearUnavailable(other.claude, 'claude');
    expect(f.takeover().run.map(c => [c.jobId, c.assignedWorker])).toEqual([[jOther.jobId, 'claude']]);
  });

  it('leaves ordinary blocks alone and drops a takeover that waited a day', async () => {
    const f = fixture(), p = f.project('OtherRepo', f.otherDir);
    const plain = await p.running('plain');
    f.s.blockStopped(plain.jobId, 'Native Gemini delivery: Chat "OtherRepo" not found');
    expect(f.takeover().run).toEqual([]);
    expect(f.s.takeover(plain.jobId)).toBeNull();
    const quota = await p.running('quota');
    f.n.reportUnavailable(p.claude, 'claude', 'quota', 'Claude out', f.now() + 3_600_000);
    f.s.blockStopped(quota.jobId, 'Gemini usage limit');
    f.takeover();
    expect(f.s.takeover(quota.jobId)).toMatchObject({state: 'waiting-for-worker'});
    f.advance(24 * 3_600_000);
    f.n.clearUnavailable(p.claude, 'claude');
    expect(f.takeover().run).toEqual([expect.objectContaining({state: 'dropped'})]);
    f.takeover();
    expect(f.s.takeover(quota.jobId)).toMatchObject({state: 'dropped'});
    expect(f.takeoverMessages()).toHaveLength(0);
  });

  it('runs higher-priority plans first only while a provider is out of quota', async () => {
    const f = fixture(), p = f.project('OtherRepo', f.otherDir);
    const plans = (['low', undefined, 'high'] as const).map((priority, i) => {
      const plan = f.n.create(p.claude, p.codex.sessionContext!.sessionId, `prio-${i}`, {objective: `Prio ${i}`, acceptance: ['ok'], constraints: [], paths: ['code.txt'], priority});
      f.n.confirm(plan.id, p.claude, plan.hash); f.n.confirm(plan.id, p.codex, plan.hash);
      return plan;
    });
    expect(plans[1].hash).toBe(f.n.create(p.claude, p.codex.sessionContext!.sessionId, 'prio-1', {objective: 'Prio 1', acceptance: ['ok'], constraints: [], paths: ['code.txt'], priority: 'normal'}).hash);
    const jobs = new ArgonJobs(f.s, p.claude, async m => m, f.n);
    const ids: string[] = [];
    for (const [i, plan] of plans.entries()) { ids.push((await jobs.submit(`prio-${i}`, `Work ${i}`, undefined, plan.id) as {id: string}).id); f.advance(5); }
    expect(f.s.ready().map(j => j.id)).toEqual([ids[0]]);
    f.n.reportUnavailable(p.claude, 'codex', 'quota', 'Codex out', f.now() + 3_600_000);
    expect(f.s.ready().map(j => j.id)).toEqual([ids[2]]);
  });
});
