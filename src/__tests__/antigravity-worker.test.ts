import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {AntigravityWorker, parseAgyDirectives} from '../gemini-web/antigravity-worker.js';
import type {AgyJobResult, AgyRunArgs, AgyTrace, AntigravityRunOptions} from '../gemini-web/antigravity-run.js';
import {getPeerType, getPeerTypeLabel} from '../mcp/adapter.js';
import type {ChannelAck, ChannelMessage} from '../types/messages.js';

const clean: Array<() => void> = [];
afterEach(() => { while (clean.length) clean.pop()!(); });
const trace = (extra: Partial<AgyTrace> = {}): AgyTrace => ({conversationId: 'agy-conv-1', status: 'SUCCESS', response: 'The parser is fine.', files: [], commands: [], denied: [], lastText: '', totalTokens: 900, ...extra});
function fixture(job: Partial<AgyJobResult> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agy-worker-')), project = join(root, 'proj');
  clean.push(() => rmSync(root, {recursive: true, force: true}));
  mkdirSync(project);
  const messages: ChannelMessage[] = [], acks: ChannelAck[] = [], posted: ChannelMessage[] = [];
  const agents = [
    {agentId: 'claude-1', name: 'Claude chat', entryType: 'client', identity: 'global', projectPath: project, projectName: 'proj', clientInfo: {clientName: 'claude-code'}},
    {agentId: 'stranger', name: 'Some web page', entryType: 'client', identity: 'global', projectPath: project, projectName: 'proj', clientInfo: {clientName: 'browser-ext'}},
    {agentId: 'chatgpt-worker', name: 'ChatGPT worker', entryType: 'client', identity: 'global', projectPath: root, projectName: 'ChatGPT worker', clientInfo: {clientName: 'chatgpt-worker'}},
  ];
  const transport = {
    registerClient: vi.fn(async () => {}),
    postChannelMessage: vi.fn(async (m: Partial<ChannelMessage>) => { posted.push(m as ChannelMessage); return m as ChannelMessage; }),
    postChannelAck: vi.fn(async (a: Omit<ChannelAck, 'timestamp'>) => { acks.push({...a, timestamp: 0}); }),
  };
  const registry = {
    listAgents: vi.fn(async () => agents as never),
    listChannelConversations: vi.fn(async () => [...new Set(messages.map(m => m.conversationId))].map(conversationId => ({conversationId})) as never),
    getChannelConversation: vi.fn(async (id: string) => ({conversationId: id, messages: messages.filter(m => m.conversationId === id), acknowledgements: acks.filter(a => a.conversationId === id)}) as never),
  };
  const runJob = vi.fn(async (_a: AgyRunArgs, _o: AntigravityRunOptions) => ({code: 0, trace: trace(), ledger: [], ...job}) as AgyJobResult);
  const worker = new AntigravityWorker({registryUrl: 'http://localhost:4999', identity: 'global', projectPath: root, statePath: join(root, 'queue'), transport, registry, runJob, log: () => {}, now: () => 1000});
  const send = (content: string, extra: Partial<ChannelMessage> = {}) => {
    const m: ChannelMessage = {conversationId: 'conv-claude-worker', messageId: `m${messages.length + 1}`, fromAgentId: 'claude-1', toAgentId: 'antigravity-worker', kind: 'chat', content, createdAt: 1, expectsResponse: true, identity: 'global', ...extra};
    messages.push(m);return m;
  };
  const step = async () => { await worker.tick(); await worker.idle(); };
  return {root, project, worker, transport, runJob, send, step, acks, posted};
}

describe('Antigravity worker', () => {
  it('runs a local agent\'s task read-only in its folder and sends the answer back once', async () => {
    const f = fixture(), m = f.send('Is the parser correct?');
    await f.step();
    expect(f.acks.map(a => [a.messageId, a.state])).toEqual([['m1', 'delivered_to_bridge'], ['m1', 'answered']]);
    expect(f.runJob).toHaveBeenCalledTimes(1);
    const [args, opts] = f.runJob.mock.calls[0];
    expect(args).toMatchObject({model: 'gemini-4-hydrogen-high', mode: 'plan', conversation: undefined, prompt: expect.stringMatching(/^Task from Claude chat \(claude-1\).*\n\nIs the parser correct\?$/s)});
    expect(opts).toMatchObject({cwd: f.project, identity: 'global', contactLabel: 'The agent that gave you this task (Claude chat)'});
    expect(await opts.claudeContact!()).toBe('claude-1');
    expect(f.posted).toEqual([expect.objectContaining({replyTo: m.messageId, toAgentId: 'claude-1', fromAgentId: 'antigravity-worker', kind: 'chat', expectsResponse: false,
      content: expect.stringMatching(/^The parser is fine\.\n\n— Antigravity worker · model gemini-4-hydrogen-high · plan · .* · agy conversation agy-conv-1 · 900 tokens$/s)})]);
    await f.step();
    expect(f.runJob).toHaveBeenCalledTimes(1);
  });

  it('takes tasks from the ChatGPT/Gemini model workers, read-only whatever mode they ask for', async () => {
    const f = fixture();
    f.send('mode: accept-edits\n\nRewrite it.', {fromAgentId: 'chatgpt-worker', conversationId: 'conv-chatgpt-worker'});
    await f.step();
    expect(f.runJob.mock.calls[0][0]).toMatchObject({mode: 'plan', prompt: expect.stringMatching(/\n\nRewrite it\.$/)});
    expect(f.posted[0]).toMatchObject({toAgentId: 'chatgpt-worker'});
  });

  it('takes model, mode, effort and folder from the first lines, and a reply to its answer continues the agy conversation', async () => {
    const f = fixture({ledger: ['20261021T100000-abcdef'], trace: trace({files: ['/w/a.ts']})});
    f.send(`model: sonnet\nmode: accept-edits\neffort: high\ncwd: ${f.root}\n\nFix the parser.`);
    await f.step();
    expect(f.runJob.mock.calls[0][0]).toMatchObject({model: 'claude-sonnet-4-6', mode: 'accept-edits', effort: 'high', prompt: expect.stringMatching(/\n\nFix the parser\.$/)});
    expect(f.runJob.mock.calls[0][1].cwd).toBe(f.root);
    expect(f.posted[0].content).toContain('edited /w/a.ts · ledger 20261021T100000-abcdef');
    f.send('Now add a test.', {replyTo: f.posted[0].messageId});
    f.send('Unrelated question.');
    await f.step();
    expect(f.runJob.mock.calls.map(c => c[0].conversation)).toEqual([undefined, 'agy-conv-1', undefined]);
  });

  it('leaves unknown senders pending, only reads FYI messages, and does not re-run a task a restart cut off', async () => {
    const f = fixture();
    f.send('do this', {fromAgentId: 'stranger'});
    f.send('FYI: deploy done', {expectsResponse: false});
    await f.step();
    expect(f.runJob).not.toHaveBeenCalled();
    expect(f.acks).toEqual([expect.objectContaining({messageId: 'm2', state: 'displayed_to_client'})]);
    // A run that was going when the worker stopped is not started twice.
    writeFileSync(join(f.root, 'antigravity-worker.json'), JSON.stringify({threads: {}, started: {m3: 1}, done: []}));
    f.send('long task');
    await f.step();
    expect(f.runJob).not.toHaveBeenCalled();
    expect(f.posted).toEqual([expect.objectContaining({replyTo: 'm3', kind: 'error', content: expect.stringContaining('restarted while it was running')})]);
  });

  it('answers with the refusal or the takeover note when agy does not finish', async () => {
    const refused = fixture({code: 75, trace: null, refused: 'not started. Gemini models: 5% of the 5-hour window left'});
    refused.send('task');await refused.step();
    expect(refused.posted[0]).toMatchObject({kind: 'error', content: expect.stringContaining('Antigravity did not start: not started. Gemini models')});
    const stopped = fixture({code: 1, trace: trace({status: 'ERROR', response: ''}), handoff: {path: '/h.md', text: 'CLAUDE TAKEOVER HANDOFF: Antigravity stopped (quota)'}});
    stopped.send('task');await stopped.step();
    expect(stopped.posted[0].content).toContain('Antigravity stopped before finishing.\n\nCLAUDE TAKEOVER HANDOFF');
    expect(stopped.acks.at(-1)).toMatchObject({state: 'answered'});
    const empty = fixture({code: 1, trace: trace({response: ''}), reason: 'agy ended its turn with no answer after a blocked tool (RunCommand)', handoff: {path: '/h.md', text: 'CLAUDE TAKEOVER HANDOFF'}});
    empty.send('task');await empty.step();
    expect(empty.posted[0]).toMatchObject({kind: 'error', content: expect.stringMatching(/^Antigravity stopped before finishing: agy ended its turn with no answer after a blocked tool \(RunCommand\)\.\n\nCLAUDE TAKEOVER HANDOFF/)});
  });

  it('registers as a labelled Antigravity worker row', () => {
    const f = fixture(), r = f.worker.registration();
    expect(r).toMatchObject({agentId: 'antigravity-worker', entryType: 'client', clientInfo: {clientName: 'antigravity-worker'}});
    expect(getPeerType(r as never)).toBe('antigravity-worker');
    expect(getPeerTypeLabel(r as never)).toBe('Antigravity worker');
    expect(parseAgyDirectives('model: opus\nWhat now?')).toEqual({model: 'claude-opus-4-6-thinking', mode: 'plan', prompt: 'What now?'});
    expect(parseAgyDirectives('mode: yolo\nx').mode).toBe('plan');
  });
});
