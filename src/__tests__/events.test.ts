import {mkdtempSync, readFileSync, readdirSync, rmSync, statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {AddressInfo} from 'node:net';
import {expect, it, vi} from 'vitest';
import {AgentError, createGateway, type AgentRunner} from '../agent-gateway/gateway.js';
import {eventError, eventStep, tracedDriver, withEventContext, writeEvent} from '../shared/events.js';

it('keeps concurrent requests separate, redacts and rotates events, and survives an unwritable sink', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oab-events-')), path = join(dir, 'events.jsonl');
  vi.stubEnv('OAB_EVENT_LOG_PATH', path);
  vi.stubEnv('OAB_EVENT_LOG_MAX_BYTES', '1048576');
  vi.stubEnv('OAB_EVENT_LOG_BACKUPS', '2');
  const rows = () => readFileSync(path, 'utf8').trim().split('\n').map(s => JSON.parse(s));
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  const driver = tracedDriver({async newTemporary() {}, async tree() { return 'private-screen'; }}, 'chatgpt_driver');
  const runner: AgentRunner = async ({prompt}) => {
    await driver.newTemporary(); await driver.tree();
    if (prompt === 'private-prompt') await gate;
    if (prompt === 'fail') throw new AgentError('password=private-error https://session.invalid/token', 503, 'driver_unavailable');
    return {text: 'private-answer', model: 'test', inputTokens: 1, outputTokens: 1};
  };
  const server = createGateway({runners: {claude: runner, codex: runner}, maxConcurrent: 1, log() { throw Error('broken stderr'); }});
  try {
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/chat/completions`;
    const post = (id?: string, prompt = 'private-prompt') => fetch(url, {method: 'POST', headers: {'content-type': 'application/json',
      ...(id ? {'X-JobOS-Request-Id': id, 'X-JobOS-Application-Id': id + '-app'} : {})},
      body: JSON.stringify({model: 'claude', messages: [{role: 'user', content: prompt}]})});
    const a = post('trace-a');
    await vi.waitFor(() => expect(rows().some(e => e.component === 'chatgpt_driver')).toBe(true));
    const b = post('trace-b', 'second');
    try { await vi.waitFor(() => expect(rows().some(e => e.request_id === 'trace-b' && e.event === 'queue_enter')).toBe(true)); }
    finally { release(); }
    const responses = await Promise.all([a, b]);
    expect(responses.map(r => r.headers.get('X-JobOS-Request-Id'))).toEqual(['trace-a', 'trace-b']);
    await Promise.all(responses.map(r => r.text()));
    const failed = await post(undefined, 'fail'); await failed.text();
    expect(failed.status).toBe(503);
    const generated = failed.headers.get('X-JobOS-Request-Id'); expect(generated).toMatch(/^[a-f\d-]{36}$/);
    for (const id of ['trace-a', 'trace-b']) {
      const events = rows().filter(e => e.request_id === id);
      expect(events.every(e => e.application_id === id + '-app')).toBe(true);
      expect(events).toEqual(expect.arrayContaining([expect.objectContaining({component: 'gateway', event: 'received'}),
        expect.objectContaining({component: 'gateway', event: 'end', outcome: 'ok'}),
        expect.objectContaining({component: 'chatgpt_driver', step: 'temporary', event: 'end', outcome: 'ok'})]));
    }
    expect(rows()).toContainEqual(expect.objectContaining({request_id: generated, component: 'gateway', event: 'end', error_code: 'driver_unavailable', outcome: 'error'}));
    writeEvent({component: 'test', step: 'sanitize', event: 'check', outcome: 'ok',
      message: 'https://session.invalid/secret token=private-token password="private password" otp=123456 /tmp/auth.json\n' + 'x'.repeat(600)});
    const text = readFileSync(path, 'utf8');
    expect(eventError(new Error('not-trusted: private-screen'))).toBe('accessibility_not_trusted');
    for (const secret of ['private-prompt', 'private-answer', 'private-screen', 'private-error', 'private-token', 'private password', '123456', 'session.invalid', '/tmp/auth.json']) expect(text).not.toContain(secret);
    for (const event of rows()) {
      expect(Object.keys(event).sort()).toEqual(['ts','system','component','pid','request_id','application_id','step','event','outcome','error_code','message','duration_ms'].sort());
      expect(event.message.length).toBeLessThanOrEqual(500); expect(event.system).toBe('agentbridge');
      expect(new Date(event.ts).toISOString()).toBe(event.ts);
    }
    vi.stubEnv('OAB_EVENT_LOG_MAX_BYTES', '900');
    for (let i = 0; i < 8; i++) writeEvent({component: 'test', step: 'rotate', event: 'check', outcome: 'ok', message: 'x'.repeat(300)});
    expect(readdirSync(dir).sort()).toEqual(['events.jsonl', 'events.jsonl.1', 'events.jsonl.2']);
    for (const file of readdirSync(dir)) {
      expect(statSync(join(dir, file)).mode & 0o777).toBe(0o600);
      expect(() => readFileSync(join(dir, file), 'utf8').trim().split('\n').forEach(s => JSON.parse(s))).not.toThrow();
    }
    vi.stubEnv('OAB_EVENT_LOG_PATH', dir); // EISDIR is intentionally unreachable in a healthy deployment.
    expect(() => writeEvent({component: 'test', step: 'sink', event: 'check', outcome: 'error'})).not.toThrow();
    const original = new Error('original');
    await expect(withEventContext({request_id: 'sink', application_id: null}, () => eventStep('test', 'sink', async () => { throw original; }))).rejects.toBe(original);
    expect((await post('sink', 'second')).status).toBe(200);
  } finally {
    release();
    await new Promise<void>(r => server.close(() => r()));
    vi.unstubAllEnvs(); rmSync(dir, {recursive: true, force: true});
  }
});
