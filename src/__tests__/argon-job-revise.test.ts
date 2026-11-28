import {mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, expect, it} from 'vitest';
import {ArgonJobs} from '../gemini-web/jobs.js';
import {NativeWorkflow} from '../gemini-web/native-workflow.js';
import {GeminiWebStore, reviseText} from '../gemini-web/store.js';
import {runArgonCall} from '../mcp/argon-tools.js';
import type {AgentRegistration} from '../types/messages.js';

const clean: Array<() => void> = [];
const card = {name: 'C', description: '', url: '', version: '1', protocolVersion: '0.3.0', capabilities: {streaming: false, pushNotifications: false, stateTransitionHistory: false}, defaultInputModes: ['text'], defaultOutputModes: ['text'], skills: []};
afterEach(() => { while (clean.length) clean.pop()!(); });

/** A Gemini job that finished with a partial proposal (one of the two files it needs). */
async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'revise-'))), statePath = join(root, 'queue'), dir = join(root, 'AppOS');
  mkdirSync(dir, {recursive: true});
  writeFileSync(join(dir, 'a.txt'), 'a\n');
  writeFileSync(join(dir, 'b.txt'), 'b\n');
  writeFileSync(join(root, 'codex-policy.json'), JSON.stringify({allowProjects: [dir]}));
  const n = new NativeWorkflow(statePath + '.native.sqlite', Date.now, join(root, 'codex-policy.json'), join(root, 'codex')), s = new GeminiWebStore(statePath);
  const env = {state: process.env.OAB_GEMINI_STATE, child: process.env.OAB_ARGON_CHILD};
  // The tool runs in this process against the test queue (never a rebuilt child or the real queue).
  process.env.OAB_GEMINI_STATE = statePath; process.env.OAB_ARGON_CHILD = '1';
  clean.push(() => {
    s.close(); n.close(); rmSync(root, {recursive: true, force: true});
    for (const [k, v] of [['OAB_GEMINI_STATE', env.state], ['OAB_ARGON_CHILD', env.child]] as const) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  });
  n.enable();
  const claude: AgentRegistration = {agentId: 'claude-appos', name: 'AppOS', url: '', wsUrl: '', port: 0, entryType: 'client', identity: 'global', projectPath: dir, projectName: 'AppOS', projectType: 'ts', registeredAt: Date.now(),
    clientInfo: {clientName: 'claude-code', clientVersion: '2'}, sessionContext: {provider: 'claude', sessionId: '11111111-1111-4111-8111-111111111111'}, card};
  const codex: AgentRegistration = {...claude, agentId: 'codex-appos', sessionContext: {provider: 'codex', sessionId: '22222222-2222-4222-8222-222222222222'}};
  n.bind({project: dir, folder: dir, title: 'AppOS', account: 'user', status: 'active', evidence: 'bind'});
  const plan = n.create(claude, codex.sessionContext!.sessionId, 'feat-1', {objective: 'Implement feat-1 in a and b', acceptance: ['tests pass'], constraints: [], paths: ['a.txt', 'b.txt']});
  n.confirm(plan.id, claude, plan.hash);
  const {id: jobId} = await new ArgonJobs(s, claude, async m => m, n).submit('feat-1', 'Work feat-1', undefined, plan.id) as {id: string};
  const lease = s.claim(900_000, jobId)!, grant = s.workerGrant(jobId, lease.token!);
  for (const st of ['submitting', 'submitted'] as const) s.checkpointNative(jobId, lease.token!, st, 'AppOS', dir, 'Task', 'Argon', 'not-exposed', 'user');
  s.workerContext(jobId, grant.capability, ['a.txt']);
  s.workerComplete(jobId, grant.capability, 'Only a', [{path: 'a.txt', content: 'a\nfeat-1\n'}], ['looked fine']);
  const call = async (who: AgentRegistration, action: string, text?: string) => {
    const out = await runArgonCall(JSON.stringify({name: 'argon_job', input: {id: jobId, action, ...(text ? {text} : {})}, agent: who, registryUrl: 'http://127.0.0.1:9'}));
    const r = JSON.parse(out.slice(out.indexOf(' ') + 1)) as {isError?: boolean; content: Array<{text: string}>};
    if (r.isError) throw Error(r.content[0].text);
    return JSON.parse(r.content[0].text);
  };
  const latest = () => n.changes(claude).at(-1)!;
  const needsChanges = (...findings: string[]) => n.audit(latest().id, codex, latest().hash, 'needs_changes', findings);
  return {dir, n, s, claude, codex, plan, jobId, grant, call, latest, needsChanges};
}

it('sends an audited partial result back to the same Gemini chat, which returns a complete proposal in the same job', async () => {
  const f = await fixture();
  const partial = f.latest();
  await expect(f.call(f.codex, 'revise')).rejects.toThrow('Only a Gemini result whose audit found it needs changes');
  await expect(f.call(f.codex, 'clarify', 'b.txt is missing')).rejects.toThrow('argon_job(action="revise"');
  f.needsChanges('b.txt is missing: the objective needs feat-1 in both files');
  expect(f.s.get(f.jobId)?.state).toBe('completed');

  // The paired Codex sends it back; the withdrawn candidate can no longer be approved.
  const r = await f.call(f.codex, 'revise', 'Keep a.txt as it is.');
  expect(r).toMatchObject({jobId: f.jobId, state: 'submitted', planId: f.plan.id, round: 1, withdrawnChange: partial.id, clarification: {state: 'pending'}});
  expect(f.n.changes(f.claude).find(c => c.id === partial.id)?.state).toBe('blocked');
  const typed = f.s.pendingClarifications();
  expect(typed).toEqual([expect.objectContaining({jobId: f.jobId, author: 'Codex'})]);
  expect(typed[0].text).toContain('(1) b.txt is missing');
  expect(typed[0].text).toContain('Note: Keep a.txt as it is.');
  expect(typed[0].text).toContain('COMPLETE proposal');
  await expect(f.call(f.claude, 'revise')).rejects.toThrow('Gemini is still working on it');

  // Gemini's existing capability works again; its context lists the findings.
  const ctx = f.s.workerContext(f.jobId, f.grant.capability, ['b.txt']) as {revision?: {round: number; findings: string[]; note?: string}};
  expect(ctx.revision).toMatchObject({round: 1, findings: ['b.txt is missing: the objective needs feat-1 in both files'], note: 'Keep a.txt as it is.'});
  const files = [{path: 'a.txt', content: 'a\nfeat-1\n'}, {path: 'b.txt', content: 'b\nfeat-1\n'}];
  expect(f.s.workerComplete(f.jobId, f.grant.capability, 'Both files', files, ['vitest passed'])).toMatchObject({state: 'completed', queuedForReview: true});
  expect(f.latest()).toMatchObject({state: 'pending', files, planId: f.plan.id});
  // Each round reaches the Claude chat as its own result.
  expect(f.s.outbox().filter(o => o.payload.kind === 'task_result').map(o => o.payload.content)).toHaveLength(2);

  // A second round works the same way.
  f.needsChanges('b.txt needs a trailing comment');
  const again = await f.call(f.claude, 'revise');
  expect(again).toMatchObject({state: 'submitted', round: 2});
  f.s.workerComplete(f.jobId, f.grant.capability, 'Round 2', [...files.slice(0, 1), {path: 'b.txt', content: 'b\nfeat-1\n# done\n'}], ['ok']);
  expect(f.s.outbox().filter(o => o.payload.kind === 'task_result')).toHaveLength(3);
});

it('re-bases the job like a resume when scoped files moved since the result', async () => {
  const f = await fixture();
  f.needsChanges('b.txt is missing');
  writeFileSync(join(f.dir, 'b.txt'), 'b changed meanwhile\n');
  const r = await f.call(f.claude, 'revise');
  expect(r).toMatchObject({state: 'submitted', revisionOf: f.plan.id});
  const job = f.s.get(f.jobId)!;
  expect(job.message.meta?.nativePlanId).toBe(r.planId);
  expect(f.n.isJobFresh(job.message)).toEqual({fresh: true});
  expect(f.s.workerContext(f.jobId, f.grant.capability, ['b.txt']).files[0].content).toBe('b changed meanwhile\n');
});

it('refuses a result that passed its audit or that Claude wrote itself', async () => {
  const f = await fixture();
  f.n.audit(f.latest().id, f.codex, f.latest().hash, 'accepted', ['all good']);
  await expect(f.call(f.claude, 'revise')).rejects.toThrow('Only a Gemini result whose audit found it needs changes');
  expect(f.s.get(f.jobId)?.state).toBe('completed');
});

it('keeps the typed text within what the relay types, with every finding still in the context', () => {
  const findings = Array.from({length: 20}, (_, i) => `finding ${i} ` + 'x'.repeat(900));
  const text = reviseText('argon-1', {round: 1, auditBy: 'codex', findings, note: 'n'.repeat(2000)});
  expect(text.length).toBeLessThanOrEqual(4000);
  expect(text).toContain('full list in argon_worker_context');
  expect(text).toContain('COMPLETE proposal');
});
