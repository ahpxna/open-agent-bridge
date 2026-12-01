import express from 'express';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {mkdtempSync, realpathSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Socket} from 'node:net';
import {IncomingMessage, ServerResponse} from 'node:http';
import {mountControlApi} from '../registry/control-api.js';
import {RegistryServer} from '../registry/server.js';
import {NativeWorkflow} from '../gemini-web/native-workflow.js';
import {GeminiWebStore} from '../gemini-web/store.js';
import {SessionRouter, sourcePath} from '../gemini-web/session-router.js';
import {configuredCodexHomes} from '../gemini-web/codex-twins.js';
import {ArgonJobs} from '../gemini-web/jobs.js';
import {CONTROL_HEADER, publicValue} from '../registry/control-security.js';
import {SERVICE_NAMES} from '../registry/control-services.js';
import type {AgentRegistration, ChannelMessage} from '../types/messages.js';

const clean: Array<() => void | Promise<void>> = [];
afterEach(async () => { while (clean.length) await clean.pop()!(); });
async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'control-api-'))), runtime = join(root, 'runtime'), project = join(root, 'project');
  mkdirSync(runtime); mkdirSync(project); mkdirSync(join(root, 'Library/LaunchAgents'), {recursive: true});
  writeFileSync(join(project, 'code.txt'), 'before'); writeFileSync(join(runtime, 'WORKFLOW.md'), 'Original instructions');
  const statePath = join(runtime, 'gemini-web.sqlite');
  const native = new NativeWorkflow(statePath + '.native.sqlite', Date.now, join(runtime, 'codex-policy.json'), join(root, '.codex'));
  const jobs = new GeminiWebStore(statePath);
  const claude = {agentId: 'claude-test', name: 'Claude', identity: 'global', projectPath: project,
    sessionContext: {provider: 'claude', sessionId: '11111111-1111-4111-8111-111111111111'}} as AgentRegistration;
  const codex = {...claude, agentId: 'codex-test', name: 'Codex', offline: true,
    sessionContext: {provider: 'codex', sessionId: '22222222-2222-4222-8222-222222222222'}} as AgentRegistration;
  const threadRead = vi.fn(async (id: string) => ({id, cwd: project}));
  const router = new SessionRouter(statePath + '.routes.sqlite', {
    read: threadRead, create: async () => { throw Error('Must reuse chats'); }, name: async () => undefined,
  }, () => [{source_path: sourcePath(claude.sessionContext!, project), imported_thread_id: codex.sessionContext!.sessionId, imported_at: Date.now()}]);
  native.bind({project, folder: project, title: 'Existing Gemini chat', account: 'Personal account', status: 'active', evidence: 'Observed exact folder'}); native.enable();
  for (const name of SERVICE_NAMES) writeFileSync(join(root, 'Library/LaunchAgents', `io.ahpxna.agent-bridge.${name}.plist`), JSON.stringify({
    Label: `io.ahpxna.agent-bridge.${name}`, ProgramArguments: ['/usr/local/bin/node', '/app/cli.js', name],
    EnvironmentVariables: {API_TOKEN: 'environment-private-value'},
  }));
  const exec = vi.fn(async (binary: string, args: string[]) => {
    if (binary === '/bin/launchctl') return 'state = running\npid = 123\nenvironment = { secret = private-launchctl-value }';
    if (args[1] === 'json') return readFileSync(args.at(-1)!, 'utf8');
    return '';
  });
  const schedule = vi.fn(), post = vi.fn(async (_message: ChannelMessage) => ({accepted: true}));
  const app = express();
  const registrations: AgentRegistration[] = [claude, codex];
  const control = mountControlApi(app, {home: root, runtime, source: project, statePath, native, jobs, router, exec, schedule,
    clients: async () => registrations, post, quota: async () => ({codex: {primary: 20}, token: 'quota-private-value'}),
    gatewayModels: async () => ({models: ['argon', 'chatgpt'], api_key: 'model-private-value'}),
  });
  clean.push(() => { control.close(); router.close(); jobs.close(); native.close(); rmSync(root, {recursive: true, force: true}); });
  const base = 'http://127.0.0.1:4999';
  let token = '';
  async function request(path: string, body?: unknown, headers: Record<string, string> = {}, rawBody?: string) {
    const socket = new Socket();
    Object.defineProperties(socket, {localPort: {value: 4999}, remoteAddress: {value: '127.0.0.1'}});
    const req = new IncomingMessage(socket), raw = rawBody ?? (body === undefined ? undefined : JSON.stringify(body));
    req.url = '/api/control' + path; req.method = body === undefined ? 'GET' : 'POST';
    req.headers = {host: '127.0.0.1:4999', 'sec-fetch-site': 'same-origin', origin: base,
      ...(raw === undefined ? {} : {'content-type': 'application/json', 'content-length': String(Buffer.byteLength(raw)), [CONTROL_HEADER]: token}), ...headers};
    const res = new ServerResponse(req);
    const result = new Promise<{status: number; body: any}>((resolve, reject) => {
      res.end = ((chunk: any) => { try { resolve({status: res.statusCode, body: JSON.parse(String(chunk))}); } catch (e) { reject(e); } return res; }) as typeof res.end;
      app(req, res);
    });
    if (raw !== undefined) req.push(raw);
    req.push(null);
    return result;
  }
  token = (await request('/session')).body.token;
  async function undo(id: string) {
    const preview = await request(`/history/${id}/preview`, {});
    expect(preview.status).toBe(200);
    return request(`/history/${id}/undo`, {confirm: true, previewHash: preview.body.previewHash});
  }
  let sequence = 0;
  function plan() {
    const p = native.create(claude, codex.sessionContext!.sessionId, 'test-' + sequence++, {objective: 'Improve file', acceptance: ['File contains after'], paths: ['code.txt'], constraints: ['Stay in scope']});
    native.confirm(p.id, claude, p.hash); return p;
  }
  async function job() { const p = plan(); const j = await new ArgonJobs(jobs, claude, async m => m, native).submit('job-' + sequence, 'Make proposal', undefined, p.id) as any; return {p, j}; }
  return {root, runtime, project, statePath, native, jobs, router, claude, codex, registrations, control, request, undo, plan, job, post, exec, schedule, base, threadRead};
}

describe('local control boundary', () => {
  it('requires same-origin page to fetch token; rejects cross-origin reads and writes and DNS rebinding', async () => {
    const f = await fixture();
    for (const headers of [{'sec-fetch-site': 'cross-site'}, {'sec-fetch-site': ''}, {origin: 'http://evil.example'}] as Record<string, string>[]) {
      expect((await f.request('/session', undefined, headers)).status).toBe(403);
    }
    expect((await f.request('/workers', undefined, {origin: 'http://evil.example'})).status).toBe(403);
    expect((await f.request('/workers', undefined, {host: 'evil.example'})).status).toBe(403);
    const paths = ['/workers/availability', '/workers/hold', '/workers/quota', '/workers/outages/key/clear', '/jobs/id/cancel', '/jobs/id/resubmit', '/jobs/id/clarify',
      '/changes/id/audit', '/changes/id/approve', '/changes/id/apply', '/changes/id/reject', '/chats/message', '/chats/route', '/chats/pair', '/files/workflow',
      '/ledger/preview', '/ledger/rollback', '/services/registry/restart', '/services/registry/arguments', '/history/id/preview', '/history/id/undo'];
    for (const path of paths) {
      expect((await f.request(path, {}, {[CONTROL_HEADER]: ''})).status, path).toBe(403);
      expect((await f.request(path, {}, {origin: 'http://evil.example'})).status, path).toBe(403);
      expect((await f.request(path, {}, {origin: ''})).status, path).toBe(403);
    }
    expect(f.control.journal.entries()).toEqual([]);
    expect(f.schedule).not.toHaveBeenCalled();
  });
  it('does not echo malformed JSON bodies or credential flag values', async () => {
    const f = await fixture();
    const invalid = await f.request('/workers/hold', {}, {}, '{"private":"unstructured-secret-value",bad}');
    expect(invalid.status).toBe(400); expect(invalid.body).toEqual({error: 'JSON không hợp lệ'});
    const path = join(f.root, 'Library/LaunchAgents/io.ahpxna.agent-bridge.gateway.plist');
    writeFileSync(path, JSON.stringify({ProgramArguments: ['/node', '--authorization', 'secret-argument-value']}));
    expect(JSON.stringify((await f.request('/services')).body)).not.toContain('secret-argument-value');
    const registry = (await f.request('/services')).body.find((s: any) => s.name === 'registry');
    expect((await f.request('/services/registry/arguments', {confirm: true, hash: registry.hash, arguments: [...registry.arguments, '--auth', 'secret-argument-value']})).status).toBe(400);
    expect(f.schedule).not.toHaveBeenCalled();
  });
  it('enforces exact file/service allowlists, symlink rejection, and never exposes secrets', async () => {
    const f = await fixture();
    writeFileSync(join(f.runtime, 'WORKER.md'), 'API_TOKEN="a-private-value"\nAuthorization: Bearer bearer-private-value\nCookie: session=private-cookie\nnormal instructions');
    writeFileSync(join(f.runtime, 'agent-gateway.token'), 'never-return-this');
    const read = await f.request('/files/worker');
    expect(read.status).toBe(200); expect(read.body.redacted).toBe(true);
    expect(JSON.stringify(read.body)).not.toMatch(/a-private-value|bearer-private-value|private-cookie/);
    expect(read.body.content).toContain('normal instructions');
    expect((await f.request('/files/worker', {content: 'replace', hash: read.body.hash, confirm: true})).status).toBe(400);
    for (const path of ['/files/auth.json', '/files/agent-gateway.token', '/files/%2e%2e%2fWORKER.md', '/ledger?path=' + encodeURIComponent(join(f.runtime, 'agent-gateway.token')), '/services/unknown/logs']) {
      expect((await f.request(path)).status, path).toBe(400);
    }
    expect((await f.request('/files/auth.json', {content: '{}', hash: null, confirm: true})).status).toBe(400);
    expect((await f.request('/services/registry%3Btouch%20bad/restart', {confirm: true})).status).toBe(400);
    symlinkSync(join(f.runtime, 'WORKFLOW.md'), join(f.runtime, 'codex-policy.json'));
    expect((await f.request('/files/codex-policy')).status).toBe(400);
    const services = await f.request('/services');
    expect(JSON.stringify(services)).not.toMatch(/environment-private-value|private-launchctl-value/);
    expect(JSON.stringify((await f.request('/models')).body)).not.toContain('model-private-value');
    expect(JSON.stringify((await f.request('/workers/quota', {})).body)).not.toContain('quota-private-value');
    expect(publicValue({nested: {refresh_token: 'secret', token: 'secret'}, text: 'password=hello; sk-privatevalue'})).toEqual({nested: {refresh_token: '[đã ẩn]', token: '[đã ẩn]'}, text: 'password=[đã ẩn]; [đã ẩn khóa]'});
  });
});

describe('files, journal and rollback', () => {
  it('validates all policy types without writing; records before copies and allows preview-bound undo', async () => {
    const f = await fixture();
    for (const [id, content] of [['codex-policy', '{"effort":{"audit":"invalid"}}'], ['upload-policy', '{"status":"anything"}'], ['wake-policy', '{"enabled":"yes"}'], ['wake-policy', '{"unknownKey":true}'], ['chatgpt-profile', '{"send":"["}'], ['workflow', 'token=private-value']]) {
      const result = await f.request(`/files/${id}`, {confirm: true, hash: null, content});
      expect(result.status, id).toBe(400);
    }
    expect(f.control.journal.entries()).toEqual([]);
    expect(existsSync(join(f.runtime, 'edit-history/ledger.jsonl'))).toBe(false);
    const old = (await f.request('/files/workflow')).body;
    expect((await f.request('/files/workflow', {hash: old.hash, content: 'Changed'})).status).toBe(400);
    const saved = await f.request('/files/workflow', {confirm: true, hash: old.hash, content: 'Changed'});
    expect(saved.status).toBe(200);
    expect(readFileSync(join(f.runtime, 'WORKFLOW.md'), 'utf8')).toBe('Changed');
    const entries = (await f.request('/ledger')).body;
    expect(entries[0].agent).toBe('user-ui');
    const history = f.control.journal.get(saved.body.entryId);
    expect(history).toMatchObject({actor: 'user-ui', before: {content: 'Original instructions'}, after: {content: 'Changed'}, status: 'done'});
    expect((await f.request(`/history/${history.id}/undo`, {confirm: true, previewHash: 'wrong'})).status).toBe(400);
    expect((await f.undo(history.id)).status).toBe(200);
    expect(readFileSync(join(f.runtime, 'WORKFLOW.md'), 'utf8')).toBe('Original instructions');
    expect(f.control.journal.get(history.id).status).toBe('undone');
    expect((await f.request('/ledger')).body.length).toBe(2);
  });
  it('requires dry run and refuses stale rollback, stale save and stale undo', async () => {
    const f = await fixture(), path = join(f.runtime, 'WORKFLOW.md');
    const before = (await f.request('/files/workflow')).body;
    const saved = await f.request('/files/workflow', {confirm: true, hash: before.hash, content: 'Changed'});
    const entry = (await f.request('/ledger')).body[0];
    expect((await f.request('/ledger/rollback', {confirm: true, id: entry.id, path, previewHash: 'wrong'})).status).toBe(400);
    const preview = (await f.request('/ledger/preview', {id: entry.id, path})).body;
    expect(preview.before).toBe('Original instructions'); expect(preview.current.content).toBe('Changed');
    writeFileSync(path, 'External edit');
    expect((await f.request('/ledger/rollback', {confirm: true, id: entry.id, path, previewHash: preview.previewHash})).status).toBe(400);
    expect((await f.request('/files/workflow', {confirm: true, hash: before.hash, content: 'Lost update'})).status).toBe(400);
    expect((await f.undo(saved.body.entryId)).status).toBe(400);
    expect(readFileSync(path, 'utf8')).toBe('External edit');
    const fresh = (await f.request('/ledger/preview', {id: entry.id, path})).body;
    expect((await f.request('/ledger/rollback', {confirm: true, id: entry.id, path, previewHash: fresh.previewHash})).status).toBe(200);
    expect(readFileSync(path, 'utf8')).toBe('Original instructions');
  });
  it('accepts validated codex/upload/runner policies and supports undo of newly created files', async () => {
    const f = await fixture();
    for (const [id, value] of [
      ['codex-policy', {allowProjects: [f.project], effort: {audit: 'high'}}],
      ['upload-policy', {status: 'approved', destination: join(f.root, 'exports'), scope: 'Task code', browserUnrestrictedFileAccess: false, authorization: 'Approved by user'}],
      ['wake-policy', {enabled: true, maxTranscriptBytes: 2_000_000, cooldownMs: 600_000, dailyCap: 20, timeoutMs: 900_000}],
      ['chatgpt-profile', {send: '^Send$', input: 'type'}],
    ] as const) {
      const result = await f.request(`/files/${id}`, {confirm: true, hash: null, content: JSON.stringify(value)});
      expect(result.status, `${id}: ${JSON.stringify(result.body)}`).toBe(200);
      expect((await f.undo(result.body.entryId)).status).toBe(200);
      expect((await f.request(`/files/${id}`)).body.exists).toBe(false);
    }
  });
});

describe('native workflow and real stores', () => {
  it('audits as user, binds approval to exact hash, applies through workflow and records user ledger', async () => {
    const f = await fixture(), p = f.plan(); f.native.attachJob(p.id, f.claude, 'job');
    const change = f.native.record(p.id, 'Proposed replacement', [{path: 'code.txt', content: 'after'}]);
    const call = (action: string, extra = {}) => f.request(`/changes/${change.id}/${action}`, {confirm: true, hash: change.hash, evidence: ['Verified exact expected content'], ...extra});
    expect((await f.request(`/changes/${change.id}`)).body.files[0]).toMatchObject({before: 'before', after: 'after'});
    expect((await call('apply')).status).toBe(400);
    expect((await call('approve')).status).toBe(400);
    expect((await call('audit', {hash: 'stale'})).status).toBe(400);
    expect((await f.request(`/changes/${change.id}/audit`, {confirm: true, hash: change.hash})).status).toBe(400);
    const audit = await call('audit'); expect(audit.status).toBe(200); expect(audit.body.result.auditBy).toBe('user-ui');
    expect((await f.undo(audit.body.entryId)).status).toBe(200);
    expect(f.native.userChanges()[0].state).toBe('pending');
    expect((await call('audit')).status).toBe(200); expect((await call('approve')).status).toBe(200);
    expect((await call('apply')).body.result.state).toBe('applied');
    expect(readFileSync(join(f.project, 'code.txt'), 'utf8')).toBe('after');
    const ledger = (await f.request('/ledger')).body;
    expect(ledger[0].agent).toBe('user-ui');
    expect(f.native.outbox().some(e => JSON.stringify(e.payload).includes('user-ui'))).toBe(true);
    expect((await call('reject')).status).toBe(400);
  });
  it('rejects changed source and preserves normal agent reviewer restrictions', async () => {
    const f = await fixture(), p = f.plan(); f.native.attachJob(p.id, f.claude, 'job');
    const c = f.native.record(p.id, 'proposal', [{path: 'code.txt', content: 'after'}]);
    expect(() => f.native.audit(c.id, f.claude, c.hash, 'accepted', ['self audit'])).toThrow('Codex');
    writeFileSync(join(f.project, 'code.txt'), 'External edit');
    expect((await f.request(`/changes/${c.id}/audit`, {confirm: true, hash: c.hash, evidence: ['reviewed']})).status).toBe(400);
    expect(readFileSync(join(f.project, 'code.txt'), 'utf8')).toBe('External edit');
  });
  it('reports and clears existing account/chat outages with reversible state and holds pipeline', async () => {
    const f = await fixture();
    f.native.reportUnavailable(f.claude, 'gemini', 'tools', 'Missing Task UI');
    const key = f.native.userAvailability()[0].key;
    const cleared = await f.request(`/workers/outages/${key}/clear`, {evidence: 'Tool restored'});
    expect(cleared.status).toBe(200); expect(f.native.unavailable(f.claude, 'gemini')).toBeNull();
    expect((await f.undo(cleared.body.entryId)).status).toBe(200); expect(f.native.unavailable(f.claude, 'gemini')?.reason).toBe('tools');
    const reported = await f.request('/workers/availability', {project: f.project, provider: 'codex', action: 'report', reason: 'quota', evidence: 'Observed usage limit'});
    expect(reported.status).toBe(200); expect(f.native.unavailable(f.claude, 'codex')?.reason).toBe('quota');
    expect((await f.undo(reported.body.entryId)).status).toBe(200);
    expect(f.native.unavailable(f.claude, 'codex')).toBeNull();
    const held = await f.request('/workers/hold', {scope: f.project, action: 'hold', minutes: 10});
    expect(held.status).toBe(200); expect(f.jobs.holds()[0].by).toBe('user-ui');
    expect((await f.undo(held.body.entryId)).status).toBe(200); expect(f.jobs.holds()).toEqual([]);
    expect((await f.request('/workers/hold', {scope: 'all', action: 'hold', minutes: 10})).status).toBe(200);
    expect((await f.request('/workers/hold', {scope: 'all', action: 'release'})).status).toBe(200);
  });
  it('cancels queued jobs reversibly, resubmits same plan, and never reveals job lease token', async () => {
    const f = await fixture(), {p, j} = await f.job();
    const cancelled = await f.request(`/jobs/${j.id}/cancel`, {confirm: true});
    expect(cancelled.status).toBe(200); expect(f.jobs.get(j.id)?.state).toBe('cancelled');
    expect((await f.undo(cancelled.body.entryId)).status).toBe(200); expect(f.jobs.get(j.id)?.state).toBe('queued');
    await f.request(`/jobs/${j.id}/cancel`, {confirm: true});
    const again = await f.request(`/jobs/${j.id}/resubmit`, {confirm: true, text: 'Use same acceptance criteria'});
    expect(again.status).toBe(200); expect(again.body.result.planId).toBe(p.id); expect(f.native.planById(p.id).jobId).toBe(again.body.result.id);
    expect((await f.undo(again.body.entryId)).status).toBe(200); expect(f.native.planById(p.id).jobId).toBe(j.id);
    const next = await f.request(`/jobs/${j.id}/resubmit`, {confirm: true, text: 'Try once more'});
    const leased = f.jobs.claim(60_000, next.body.result.id)!;
    const output = await f.request('/jobs'); expect(output.status).toBe(200); expect(JSON.stringify(output.body)).not.toContain(leased.token);
    expect((await f.request(`/jobs/${leased.id}/cancel`, {confirm: true})).status).toBe(400);
    f.jobs.checkpointNative(leased.id, leased.token!, 'submitting', 'Existing Gemini chat', f.project, 'task', 'Argon', 'not-exposed', 'Personal account');
    const clarify = await f.request(`/jobs/${leased.id}/clarify`, {text: 'Keep original acceptance'});
    expect(clarify.status).toBe(200); expect(JSON.stringify(f.jobs.oversight(leased.id))).toContain('@argon-worker Keep original acceptance');
    expect((await f.undo(clarify.body.entryId)).status).toBe(200);
  });
  it('uses known registry chats and existing messaging, edits route with revision check', async () => {
    const f = await fixture();
    const chats = await f.request('/chats'); expect(chats.body.clients).toHaveLength(2); expect(chats.body.clients[1].offline).toBe(true);
    expect((await f.request('/chats/message', {agentId: 'unknown', text: 'Hello'})).status).toBe(400);
    const sent = await f.request('/chats/message', {agentId: f.codex.agentId, text: 'Hello'});
    expect(sent.status).toBe(200); expect(f.post.mock.calls[0][0]).toMatchObject({toAgentId: f.codex.agentId, fromAgentId: 'user-ui', content: 'Hello'});
    expect(f.control.journal.get(sent.body.entryId).undoable).toBe(false);
    const route = f.native.routes()[0];
    expect((await f.request('/chats/route', {...route, title: 'Changed', revision: 'wrong', confirm: true})).status).toBe(400);
    const changed = await f.request('/chats/route', {...route, title: 'Changed', confirm: true});
    expect(changed.status).toBe(200); expect(f.native.routes()[0].title).toBe('Changed');
    expect((await f.undo(changed.body.entryId)).status).toBe(200); expect(f.native.routes()[0].title).toBe(route.title);
    await f.job();
    expect((await f.request('/chats/route', {...f.native.routes()[0], account: 'other@example.com', confirm: true})).status).toBe(400);
    expect((await f.request('/chats/route', {...f.native.routes()[0], title: 'Fresh chat', confirm: true})).status).toBe(200);
  });
  it('escalates only to the exact online project, namespace, session and twin before logging', async () => {
    const f = await fixture(), homes = configuredCodexHomes();
    const sessionId = f.codex.sessionContext!.sessionId;
    Object.assign(f.codex, {offline: false, identity: 'team-a',
      sessionContext: {provider: 'codex', sessionId, codexTwin: 'desktop', codexHome: homes.desktop}});
    f.registrations.push({...f.codex, agentId: 'cli-test', identity: 'team-b',
      sessionContext: {provider: 'codex', sessionId, codexTwin: 'cli', codexHome: homes.cli}});
    const input = {from: 'gemini', to: 'codex', project: f.project, task: 'Exact request',
      agentId: f.codex.agentId, sessionId, identity: 'team-a', codexTwin: 'desktop', codexHome: homes.desktop};
    const log = join(f.runtime, 'logs', 'company-router.jsonl');
    for (const invalid of [{agentId: undefined}, {sessionId: undefined}, {identity: undefined},
      {agentId: 'cli-test'}, {identity: 'team-b'}, {sessionId: 'wrong'}, {project: f.runtime},
      {codexTwin: 'cli'}, {codexHome: homes.cli}, {codexHome: undefined}]) {
      const result = await f.request('/company/escalate', {...input, ...invalid});
      expect(result.status === 400 || result.body.ok === false).toBe(true);
    }
    Object.assign(f.codex, {offline: true});
    expect((await f.request('/company/escalate', input)).body.ok).toBe(false);
    expect(f.post).not.toHaveBeenCalled();
    expect(existsSync(log)).toBe(false);
    Object.assign(f.codex, {offline: false});
    expect((await f.request('/company/escalate', input)).body.ok).toBe(true);
    expect(f.post.mock.calls[0][0]).toMatchObject({toAgentId: f.codex.agentId, identity: 'team-a',
      meta: {targetProject: f.project, targetSessionId: sessionId, codexTwin: 'desktop', codexHome: homes.desktop}});
    expect((await f.request('/company/escalate', {...input, to: 'codex-cli', agentId: 'cli-test',
      identity: 'team-b', codexTwin: 'cli', codexHome: homes.cli})).body.ok).toBe(true);
    expect(f.post.mock.calls[1][0]).toMatchObject({toAgentId: 'cli-test', identity: 'team-b', meta: {codexTwin: 'cli'}});
    expect(f.post.mock.calls[1][0].conversationId).not.toBe(f.post.mock.calls[0][0].conversationId);
    expect((await f.request('/company/escalate', {...input, to: 'claude', agentId: f.claude.agentId,
      sessionId: f.claude.sessionContext!.sessionId, identity: 'global', codexTwin: undefined, codexHome: undefined})).body.ok).toBe(true);
    expect(f.post).toHaveBeenCalledTimes(3);
  });
  it('rejects Gemini direct messages before role fallback without writing or waking', async () => {
    const f = await fixture(), selected = 'c_0123456789abcdef';
    const meeting = join(f.project, 'gemini.md'), before = '## TASK company-desk · status: open\n### Log\n';
    writeFileSync(meeting, before);
    const input = {provider: 'gemini', bossRole: 'gemini', sessionId: selected, identity: 'global', projectPath: f.project, prompt: 'Private @Codex prompt'};
    const unavailable = {ok: false, error: 'Gemini direct send unavailable: use a regular TASK with the exact Gemini chat.'};
    for (const target of [input, {provider: 'gemini', prompt: input.prompt},
      {...input, bossRole: 'claude', agentId: f.claude.agentId, sessionId: f.claude.sessionContext!.sessionId}]) {
      expect((await f.request('/company/chat-agent', target)).body).toEqual(unavailable);
    }
    expect(readFileSync(meeting, 'utf8')).toBe(before);
    expect(existsSync(join(f.runtime, 'gemini-wake-requests.jsonl'))).toBe(false);
    expect(existsSync(join(f.runtime, 'gemini-web-wake.json'))).toBe(false);
    expect(f.post).not.toHaveBeenCalled();
  });
  it('pairs an existing thread only in the exact folder, restores conversations, and refuses undo once a job pins the pair', async () => {
    const f = await fixture(), threadId = '33333333-3333-4333-8333-333333333333';
    await f.router.route(f.claude, 'pair-conversation');
    const before = f.router.list()[0], input = {key: before.source_key, threadId, expectedThread: before.thread_id, confirm: true};
    f.threadRead.mockResolvedValueOnce({id: threadId, cwd: f.runtime});
    expect((await f.request('/chats/pair', input)).status).toBe(400);
    expect(f.router.list()[0]).toEqual(before);
    const changed = await f.request('/chats/pair', input);
    expect(changed.status).toBe(200); expect(f.router.conversation('pair-conversation')).toBe(threadId);
    expect((await f.request('/chats/pair', input)).status).toBe(400);
    expect((await f.undo(changed.body.entryId)).status).toBe(200);
    expect(f.router.list()[0]).toEqual(before); expect(f.router.conversation('pair-conversation')).toBe(before.thread_id);
    const again = await f.request('/chats/pair', input);
    await f.job();
    expect((await f.undo(again.body.entryId)).status).toBe(400);
    expect(f.router.conversation('pair-conversation')).toBe(threadId);
  });
});

describe('launchd adapter with fixture-only commands', () => {
  it('confirms restart, backs up and lints args before applying, and exposes a reconnect receipt', async () => {
    const f = await fixture();
    expect((await f.request('/services/registry/restart', {})).status).toBe(400);
    const restart = await f.request('/services/registry/restart', {confirm: true});
    expect(restart.body.result).toMatchObject({state: 'scheduled', reconnect: true}); expect(f.schedule).toHaveBeenCalledOnce();
    expect((await f.request('/services/registry/restart', {confirm: true})).status).toBe(400);
    expect(f.schedule).toHaveBeenCalledOnce();
    const old = (await f.request('/services')).body.find((s: any) => s.name === 'gateway');
    const path = join(f.root, 'Library/LaunchAgents/io.ahpxna.agent-bridge.gateway.plist'), original = readFileSync(path, 'utf8');
    const changed = await f.request('/services/gateway/arguments', {confirm: true, hash: old.hash, arguments: [...old.arguments, 'literal; $(touch /tmp/not-executed)']});
    expect(changed.status).toBe(200); expect(f.exec.mock.calls.some(([b, a]) => b === '/usr/bin/plutil' && a[0] === '-lint')).toBe(true);
    const op = f.schedule.mock.calls.at(-1)![0]; expect(readFileSync(op.backup, 'utf8')).toBe(original);
    expect(JSON.parse(readFileSync(path, 'utf8')).ProgramArguments.at(-1)).toBe('literal; $(touch /tmp/not-executed)');
    expect((await f.undo(changed.body.entryId)).status).toBe(400);
    writeFileSync(op.receipt, JSON.stringify({state: 'done', at: Date.now()}));
    expect((await f.undo(changed.body.entryId)).status).toBe(200);
    expect(JSON.parse(readFileSync(path, 'utf8')).ProgramArguments).toEqual(old.arguments);
  });
  it('returns lint failures without changing plist, refuses secret args and redacts log tails', async () => {
    const f = await fixture(), path = join(f.root, 'Library/LaunchAgents/io.ahpxna.agent-bridge.gateway.plist');
    const original = readFileSync(path, 'utf8'), old = (await f.request('/services')).body.find((s: any) => s.name === 'gateway');
    const normal = f.exec.getMockImplementation()!;
    f.exec.mockImplementation(async (b, a) => { if (a[0] === '-lint') throw Error('Invalid plist'); return normal(b, a); });
    expect((await f.request('/services/gateway/arguments', {confirm: true, hash: old.hash, arguments: [...old.arguments, '--test']})).status).toBe(400);
    expect(readFileSync(path, 'utf8')).toBe(original); expect(f.schedule).not.toHaveBeenCalled();
    expect(existsSync(join(f.runtime, 'edit-history/ledger.jsonl'))).toBe(false);
    expect((await f.request('/services/gateway/arguments', {confirm: true, hash: old.hash, arguments: [...old.arguments, '--api-key=secret-value']})).status).toBe(400);
    writeFileSync(join(f.runtime, 'io.ahpxna.agent-bridge.gateway.err.log'), 'Authorization: Bearer log-private-value\napi_key=another-private-value\nservice ready');
    const logs = (await f.request('/services/gateway/logs')).body;
    expect(JSON.stringify(logs)).not.toMatch(/log-private-value|another-private-value/); expect(JSON.stringify(logs)).toContain('service ready');
    writeFileSync(join(f.runtime, 'io.ahpxna.agent-bridge.gateway.err.log'), 'api_key=' + 'x'.repeat(40_000) + '\nservice ready');
    expect(JSON.stringify((await f.request('/services/gateway/logs')).body)).not.toContain('xxxxxxxx');
  });
});

describe('registry server control mount', () => {
  async function session(server: RegistryServer) {
    const socket = new Socket();
    Object.defineProperties(socket, {localPort: {value: 4999}, remoteAddress: {value: '127.0.0.1'}});
    const req = new IncomingMessage(socket), res = new ServerResponse(req);
    req.url = '/api/control/session'; req.method = 'GET';
    req.headers = {host: '127.0.0.1:4999', 'sec-fetch-site': 'same-origin', origin: 'http://127.0.0.1:4999'};
    const result = new Promise<{status: number; body: string}>(resolve => {
      res.end = ((chunk: any) => { resolve({status: res.statusCode, body: String(chunk ?? '')}); return res; }) as typeof res.end;
      ((server as any).app as (req: IncomingMessage, res: ServerResponse) => void)(req, res);
    });
    req.push(null);
    return result;
  }

  it('serves the control API only when the registry is started with it', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'control-mount-'))), runtime = join(root, 'runtime');
    mkdirSync(runtime);
    const plain = new RegistryServer(0, {dbPath: join(root, 'plain.sqlite')});
    const panel = new RegistryServer(0, {dbPath: join(root, 'panel.sqlite'), control: {home: root, runtime, source: root, statePath: join(runtime, 'state.sqlite')}});
    clean.push(async () => { await plain.stop(); await panel.stop(); rmSync(root, {recursive: true, force: true}); });
    expect((await session(plain)).status).toBe(404);
    const opened = await session(panel);
    expect(opened.status).toBe(200);
    expect(JSON.parse(opened.body).token).toEqual(expect.any(String));
    expect(existsSync(join(runtime, 'state.sqlite.native.sqlite'))).toBe(true);
  });
});
