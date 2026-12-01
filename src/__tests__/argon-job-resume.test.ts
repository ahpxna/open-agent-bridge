import {mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, expect, it} from 'vitest';
import {ArgonJobs} from '../gemini-web/jobs.js';
import {NativeWorkflow} from '../gemini-web/native-workflow.js';
import {GeminiWebStore} from '../gemini-web/store.js';
import {WorkerTakeover} from '../gemini-web/worker-takeover.js';
import {runArgonCall} from '../mcp/argon-tools.js';
import type {AgentRegistration} from '../types/messages.js';

const clean: Array<() => void> = [];
const card = {name: 'C', description: '', url: '', version: '1', protocolVersion: '0.3.0', capabilities: {streaming: false, pushNotifications: false, stateTransitionHistory: false}, defaultInputModes: ['text'], defaultOutputModes: ['text'], skills: []};
afterEach(() => { while (clean.length) clean.pop()!(); });

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'resume-'))), statePath = join(root, 'queue'), dir = join(root, 'AppOS');
  mkdirSync(dir, {recursive: true});
  writeFileSync(join(dir, 'code.txt'), 'base\n');
  writeFileSync(join(dir, 'unchanged.txt'), 'same\n');
  // The job starts five hours ago; the tool call below runs on the real clock.
  let now = Date.now() - 5 * 3_600_000;
  const n = new NativeWorkflow(statePath + '.native.sqlite', () => now, join(root, 'codex-policy.json'), join(root, 'codex')), s = new GeminiWebStore(statePath, () => now);
  const env = {state: process.env.OAB_GEMINI_STATE, child: process.env.OAB_ARGON_CHILD};
  // The tool runs in this process against the test queue (never a rebuilt child or the real queue).
  process.env.OAB_GEMINI_STATE = statePath; process.env.OAB_ARGON_CHILD = '1';
  clean.push(() => {
    s.close(); n.close(); rmSync(root, {recursive: true, force: true});
    for (const [k, v] of [['OAB_GEMINI_STATE', env.state], ['OAB_ARGON_CHILD', env.child]] as const) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  });
  n.enable();
  const claude: AgentRegistration = {agentId: 'claude-appos', name: 'AppOS', url: '', wsUrl: '', port: 0, entryType: 'client', identity: 'global', projectPath: dir, projectName: 'AppOS', projectType: 'ts', registeredAt: now,
    clientInfo: {clientName: 'claude-code', clientVersion: '2'}, sessionContext: {provider: 'claude', sessionId: '11111111-1111-4111-8111-111111111111'}, card};
  const codex: AgentRegistration = {...claude, agentId: 'codex-appos', sessionContext: {provider: 'codex', sessionId: '22222222-2222-4222-8222-222222222222'}};
  n.bind({project: dir, folder: dir, title: 'AppOS', account: 'user', status: 'active', evidence: 'bind'});
  const plan = n.create(claude, codex.sessionContext!.sessionId, 'feat-1', {objective: 'Implement feat-1', acceptance: ['tests pass'], constraints: [], paths: ['code.txt', 'unchanged.txt']});
  n.confirm(plan.id, claude, plan.hash);
  const {id: jobId} = await new ArgonJobs(s, claude, async m => m, n).submit('feat-1', 'Work feat-1', undefined, plan.id) as {id: string};
  const lease = s.claim(900_000, jobId)!, grant = s.workerGrant(jobId, lease.token!);
  for (const st of ['submitting', 'submitted'] as const) s.checkpointNative(jobId, lease.token!, st, 'AppOS', dir, 'Task', 'Argon', 'not-exposed', 'user');
  s.workerContext(jobId, grant.capability, ['code.txt']);
  const resume = async (who: AgentRegistration, text?: string) => {
    const out = await runArgonCall(JSON.stringify({name: 'argon_job', input: {id: jobId, action: 'resume', ...(text ? {text} : {})}, agent: who, registryUrl: 'http://127.0.0.1:9'}));
    const r = JSON.parse(out.slice(out.indexOf(' ') + 1)) as {isError?: boolean; content: Array<{text: string}>};
    if (r.isError) throw Error(r.content[0].text);
    return JSON.parse(r.content[0].text);
  };
  return {dir, statePath, n, s, claude, codex, plan, jobId, grant, resume, toRealTime: () => { now = Date.now(); }};
}

it('resumes a blocked job in the same Gemini chat on the moved base, after its four-hour window, with no takeover and no stale flag', async () => {
  const f = await fixture();
  // The scoped file moved under Gemini, the relay saw the stale plan, and Gemini blocked itself.
  writeFileSync(join(f.dir, 'code.txt'), 'changed in the worktree\n');
  f.s.markOversightStale(f.jobId);
  f.s.workerBlock(f.jobId, f.grant.capability, 'Source or route changed; new objective revision required');
  f.toRealTime();
  expect(() => f.s.workerHeartbeat(f.jobId, f.grant.capability)).toThrow();
  await expect(f.resume(f.codex, 'Continue')).rejects.toThrow("Only the job's Claude chat resumes it");
  expect(f.s.get(f.jobId)?.state).toBe('blocked');

  const r = await f.resume(f.claude, 'Continue without the backup and submit your proposal.');
  expect(r).toMatchObject({jobId: f.jobId, state: 'submitted', revisionOf: f.plan.id, clarification: {state: 'pending'}});
  const job = f.s.get(f.jobId)!;
  expect(job.message.meta?.nativePlanId).toBe(r.planId);
  expect(f.n.isJobFresh(job.message)).toEqual({fresh: true});
  expect(f.n.planById(r.planId)).toMatchObject({objective: f.plan.objective, confirmed: ['claude'], jobId: f.jobId, revisionOf: f.plan.id});
  expect(f.s.pendingClarifications()).toEqual([expect.objectContaining({jobId: f.jobId, author: 'Claude', text: 'Continue without the backup and submit your proposal.'})]);
  // No other worker takes it over, and the idle clock starts again.
  const t = new WorkerTakeover(f.statePath, Date.now, join(f.dir, 'tasks'));
  try { expect(t.run(true)).toEqual([]); } finally { t.close(); }
  expect(f.s.idleSince(f.jobId)).toBeNull();

  // Gemini's existing capability works again: it reads the current file and submits a fresh proposal.
  expect(f.s.workerContext(f.jobId, f.grant.capability, ['code.txt']).files[0].content).toBe('changed in the worktree\n');
  const receipt = f.s.workerComplete(f.jobId, f.grant.capability, 'Done', [{path: 'code.txt', content: 'changed in the worktree\nplus feat-1\n'}], ['vitest passed']);
  expect(receipt).toMatchObject({state: 'completed', queuedForReview: true});
  expect(receipt).not.toHaveProperty('stale');
  expect(f.n.changes(f.claude).filter(c => c.planId === r.planId)).toEqual([expect.objectContaining({files: [{path: 'code.txt', content: 'changed in the worktree\nplus feat-1\n'}]})]);
  await expect(f.resume(f.claude)).rejects.toThrow('Only a blocked native job can be resumed');
});

it('keeps the same plan when nothing in scope changed', async () => {
  const f = await fixture();
  f.toRealTime();
  f.s.blockStopped(f.jobId, 'Gemini stopped without submitting a result');
  const r = await f.resume(f.claude);
  expect(r).toMatchObject({jobId: f.jobId, state: 'submitted', planId: f.plan.id});
  expect(r).not.toHaveProperty('revisionOf');
  expect(f.s.pendingClarifications()).toEqual([]);
});

it('re-delivers a job blocked before anything was sent, and refuses when something was actually sent', async () => {
  const f = await fixture();
  f.toRealTime();
  (f.s as any).db.prepare('UPDATE native_worker_access SET accepted=0 WHERE job_id=?').run(f.jobId);
  (f.s as any).db.prepare("UPDATE web_jobs SET state='blocked',token=NULL,lease_until=NULL,detail='Native Gemini delivery: Model is \"Flash\", not Argon' WHERE id=?").run(f.jobId);
  const r = await f.resume(f.claude);
  expect(r).toMatchObject({jobId: f.jobId, state: 'queued', planId: f.plan.id});
  expect(f.s.get(f.jobId)?.state).toBe('queued');

  // When something was actually sent (uncertain post-send), refuse
  (f.s as any).db.prepare("UPDATE web_jobs SET state='blocked',token=NULL,lease_until=NULL,detail='Native Gemini delivery: Send pressed (uncertain: inspect the chat before resolving)' WHERE id=?").run(f.jobId);
  await expect(f.resume(f.claude)).rejects.toThrow('Gemini never picked this job up; submit it again instead');
});
