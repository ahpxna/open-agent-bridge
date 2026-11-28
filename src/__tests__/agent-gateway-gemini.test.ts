import {mkdtempSync, realpathSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import {DatabaseSync} from 'node:sqlite';
import {afterEach, expect, it} from 'vitest';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {createGateway, type AgentRunner} from '../agent-gateway/gateway.js';
import {geminiRunner} from '../agent-gateway/gemini-runner.js';
import {GeminiWebStore} from '../gemini-web/store.js';
import {NativeWorkflow} from '../gemini-web/native-workflow.js';
import {createGeminiWorkerServer} from '../mcp/gemini-worker.js';
import type {AgentRegistration} from '../types/messages.js';

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gateway-gemini-'))), path = join(root, 'queue');
  let now = Date.now();
  const s = new GeminiWebStore(path, () => now), n = new NativeWorkflow(path + '.native.sqlite', () => now);
  n.enable();
  const route = n.bind({project: root, folder: root, title: 'Synthetic answers', account: 'test-account', status: 'active', evidence: 'Synthetic existing chat'});
  s.markNativeDriver('/synthetic/driver.app');
  cleanup.push(() => { s.close(); n.close(); rmSync(root, {recursive: true, force: true}); });
  const chat = {title: route.title, folder: root};
  const latest = () => s.get(s.list().at(-1)!.id)!;
  const deliver = (id = latest().id) => {
    const lease = s.claim(900000, id)!;
    const grant = s.workerGrant(id, lease.token!);
    for (const phase of ['submitting', 'submitted'] as const) s.checkpointNative(id, lease.token!, phase, route.title, root, 'Task', 'Argon', 'not-exposed', route.account);
    return grant;
  };
  const runner = (step: () => void | Promise<void> = () => {}) => geminiRunner(path, chat, {
    pollMs: 10, now: () => now, wait: async ms => { now += ms; await step(); },
  });
  return {s, n, root, path, route, chat, latest, deliver, runner, advance: (ms: number) => { now += ms; }};
}
async function serve(gemini?: AgentRunner, timeoutMs = 1000) {
  const logs: string[] = [];
  const unused: AgentRunner = async () => { throw Error('No CLI may run in these tests'); };
  const server = createGateway({runners: {claude: unused, codex: unused, ...(gemini ? {gemini} : {})}, agentTimeoutMs: {gemini: timeoutMs}, log: line => logs.push(line)});
  // Exercise the registered HTTP handler in memory, with no listener or network.
  const request = (method: string, url: string, body?: unknown) => new Promise<Response>(resolve => {
    const req = Object.assign(Readable.from(body ? [JSON.stringify(body)] : []), {method, url, headers: {}});
    let status = 200;
    server.emit('request', req, {writeHead: (code: number) => { status = code; }, end: (text: string) => resolve(new Response(text, {status}))});
  });
  const post = (extra = {}) => request('POST', '/v1/chat/completions', {model: 'gemini', messages: [{role: 'user', content: 'Synthetic private prompt'}], ...extra});
  return {post, models: () => request('GET', '/v1/models'), logs};
}
const body = (r: any) => JSON.parse(r.content[0].text);

it('finishes a progressing worker MCP answer beyond four hours with the same capability and no plan/change/outbox', async () => {
  const f = fixture(), server = createGeminiWorkerServer(f.path), client = new Client({name: 'synthetic', version: '1'});
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a); await client.connect(b);
  cleanup.push(async () => { await client.close(); await server.close(); });
  let receipt: unknown, auth: {jobId:string;capability:string}, token: string | null | undefined, ticks = 0;
  const g = await serve(f.runner(async () => {
    if (!ticks++) {
      const grant = f.deliver(); auth = {jobId: grant.jobId, capability: grant.capability}; token = f.latest().token;
      const context = body(await client.callTool({name: 'argon_worker_context', arguments: auth}));
      expect(context).toMatchObject({workflow: 'gateway-answer', request: 'Synthetic private prompt', paths: [], files: []});
      expect(grant.prompt).not.toContain('Synthetic private prompt');
      return;
    }
    f.advance(900_000);
    expect(f.latest().token).toBe(token);
    expect(f.latest().state).toBe('submitted');
    f.s.recordOversight(auth.jobId, {lines: [`Synthetic progress ${ticks}`], running: true, writesFolder: false});
    if (ticks <= 18) return;
    expect(body(await client.callTool({name: 'argon_worker_context', arguments: auth}))).toMatchObject({workflow: 'gateway-answer'});
    receipt = body(await client.callTool({name: 'argon_worker_complete', arguments: {...auth, summary: 'Synthetic answer', sources: ['https://example.com/source']}}));
  }), 960_000);
  const response = await g.post(), answer = await response.json() as any;
  expect(response.status).toBe(200);
  expect(answer.model).toBe('gemini');
  expect(answer.choices[0].message.content).toBe('Synthetic answer\n\nSources:\n- https://example.com/source');
  expect(receipt).toMatchObject({queuedForReview: false, applied: false});
  expect((await (await g.models()).json() as any).data.map((m: any) => m.id)).toContain('gemini');
  expect(g.logs.join('\n')).not.toMatch(/Synthetic (private prompt|answer)/);
  expect(f.s.outbox()).toEqual([]); expect(f.n.outbox()).toEqual([]);
  const db = new DatabaseSync(f.path + '.native.sqlite');
  try { for (const table of ['native_plans', 'native_changes']) expect(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n).toBe(0); }
  finally { db.close(); }
});

it.each([['Stopped by the user; synthetic private answer', 503], ['Quota exceeded; synthetic private answer', 429]])('maps blocked reason %s to %s without logging it', async (reason, status) => {
  const f = fixture(); let capability = '';
  const g = await serve(f.runner(() => {
    const grant = f.deliver(); capability = grant.capability;
    f.s.workerBlock(grant.jobId, capability, reason);
  }));
  const response = await g.post();
  expect(response.status).toBe(status);
  expect(await response.text()).not.toContain('synthetic private answer');
  expect(g.logs.join('\n')).not.toMatch(/private (prompt|answer)/);
  expect(f.latest().state).toBe('blocked');
  expect(() => f.s.workerComplete(f.latest().id, capability, 'late', [], [])).toThrow('no longer active');
  expect(() => f.s.resolve(f.latest().id, 'pretend done')).toThrow('cannot be completed');
  expect(f.s.outbox()).toEqual([]);
});

it.each(['queued', 'leased', 'submitted'])('times out a %s job with 504, revokes access and never records completion', async phase => {
  const f = fixture(); let capability = '';
  const g = await serve(f.runner(() => {
    if (f.latest().state !== 'queued') return;
    if (phase === 'leased') f.s.claim(900000, f.latest().id);
    if (phase === 'submitted') capability = f.deliver().capability;
  }), 20);
  const response = await g.post();
  expect(response.status).toBe(504);
  expect(f.latest()).toMatchObject({state: phase === 'submitted' ? 'blocked' : 'cancelled', token: null, result: null});
  expect(f.latest().detail).toContain('deadline');
  if (capability) expect(() => f.s.workerComplete(f.latest().id, capability, 'late', [], [])).toThrow('no longer active');
  expect(f.s.outbox()).toEqual([]);
});

it('fails unconfigured gemini aliases with 503 and omits them from models', async () => {
  const g = await serve();
  const response = await g.post();
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({error: {code: 'gemini_unavailable'}});
  expect((await (await g.models()).json() as any).data.map((m: any) => m.id)).not.toContain('gemini');
});

it.each(['no-config', 'wrong-title', 'inactive-relay', 'missing-binding', 'quota'])('fails fast for %s without enqueuing', async problem => {
  const f = fixture();
  if (problem === 'wrong-title') f.chat.title = 'Another chat';
  if (problem === 'inactive-relay') f.s.markNativeDriver(null);
  if (problem === 'missing-binding') f.n.bind({...f.route, status: 'pending'});
  if (problem === 'quota') {
    const claude = {projectPath: f.root, identity: 'global', sessionContext: {provider: 'claude', sessionId: 'synthetic-session'}} as AgentRegistration;
    f.n.reportUnavailable(claude, 'gemini', 'quota', 'Synthetic observed quota');
  }
  const runner = geminiRunner(f.path, problem === 'no-config' ? undefined : f.chat);
  await expect(runner({prompt: 'Synthetic prompt', timeoutMs: 1000})).rejects.toMatchObject({status: 503, code: 'gemini_unavailable'});
  expect(f.s.list()).toEqual([]);
});

it('revokes an enqueued request if the relay disappears', async () => {
  const f = fixture();
  await expect(f.runner(() => f.s.markNativeDriver(null))({prompt: 'Synthetic prompt', timeoutMs: 1000})).rejects.toMatchObject({status: 503});
  expect(f.latest().state).toBe('cancelled');
});

it('preserves valid JSON, including citations inside the requested schema', async () => {
  const f = fixture(), text = '{"answer":"synthetic","sources":["https://example.com"]}';
  const g = await serve(f.runner(() => {
    const grant = f.deliver();
    expect(f.s.workerContext(grant.jobId, grant.capability)).toMatchObject({responseFormat: 'json'});
    f.s.workerComplete(grant.jobId, grant.capability, '```json\n' + text + '\n```', [], [], ['https://example.com']);
  }));
  const response = await g.post({response_format: {type: 'json_object'}});
  expect(response.status).toBe(200);
  expect((await response.json() as any).choices[0].message.content).toBe(text);
});

it('enforces capability, file and source boundaries, and makes identical answer retries safe', async () => {
  const f = fixture();
  await f.runner(() => {
    const grant = f.deliver(), id = grant.jobId, cap = grant.capability;
    expect(() => f.s.workerContext(id, 'wrong')).toThrow('capability');
    expect(() => f.s.workerContext(id, cap, ['private.txt'])).toThrow('no file scope');
    expect(() => f.s.workerComplete(id, cap, 'answer', [{path: 'file', content: 'change'}], [])).toThrow('cannot propose files');
    for (const source of ['file:///private.txt', 'https://user:password@example.com', 'https://example.com\ninjected'])
      expect(() => f.s.workerComplete(id, cap, 'answer', [], [], [source])).toThrow('HTTP(S)');
    const receipt = f.s.workerComplete(id, cap, 'answer', [], [], ['https://example.com']);
    expect(f.s.workerComplete(id, cap, 'answer', [], [], ['https://example.com'])).toEqual(receipt);
    expect(() => f.s.workerComplete(id, cap, 'different', [], [])).toThrow('differs');
  })({prompt: 'Synthetic prompt', timeoutMs: 1000});
});

it('rejects a late answer before the HTTP poll runs and caps heartbeat at the request deadline', async () => {
  const f = fixture(); let first = true;
  await expect(f.runner(() => {
    if (!first) return; first = false;
    const grant = f.deliver(), deadline = f.latest().message.expiresAt!;
    expect(f.s.workerHeartbeat(grant.jobId, grant.capability).leaseUntil).toBe(deadline);
    f.advance(1001);
    expect(() => f.s.workerComplete(grant.jobId, grant.capability, 'late answer', [], [])).toThrow('deadline expired');
  })({prompt: 'Synthetic prompt', timeoutMs: 1000})).rejects.toMatchObject({status: 504});
  expect(f.latest().state).toBe('blocked');
});

it('reports deadline expiry as 504 even when the relay expires the lease before the next poll', async () => {
  const f = fixture();
  await expect(f.runner(() => {
    const grant = f.deliver();
    f.s.workerHeartbeat(grant.jobId, grant.capability);
    f.advance(1001);
    f.s.ready();
    expect(f.latest().state).toBe('blocked');
    expect(f.latest().detail).not.toContain('quota');
  })({prompt: 'Synthetic prompt', timeoutMs: 1000})).rejects.toMatchObject({status: 504});
});

it('keeps answer jobs serialized by the shared native lease and rejects changed bindings', async () => {
  const f = fixture();
  const message = (id: string) => ({messageId: id, conversationId: id, fromAgentId: 'agent-gateway', kind: 'task_request' as const, content: 'Synthetic request', createdAt: Date.now(), expiresAt: Date.now() + 60000, meta: {workflow: 'gateway-answer', nativeRoute: f.route}});
  f.s.enqueue(message('first')); f.s.enqueue(message('second'));
  const grant = f.deliver('first');
  f.s.workerContext('first', grant.capability);
  expect(f.s.claim(900000, 'second')).toBeUndefined();
  f.s.workerBlock('first', grant.capability, 'Stopped');
  expect(f.s.claim(900000, 'second')).toBeTruthy();
  f.n.bind({...f.route, title: 'Renamed'});
  expect(() => f.s.workerGrant('second', f.s.get('second')!.token!)).toThrow('binding changed');
  expect(() => f.s.enqueue({...message('third'), meta: {...message('third').meta, nativePlanId: 'not-a-plan'}})).toThrow('cannot carry a plan');
});
