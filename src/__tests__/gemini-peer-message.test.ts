import {afterEach, describe, expect, it, vi} from 'vitest';
import {mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename, join} from 'node:path';
import {ChannelTransport} from '../client/channel-transport.js';
import {RegistryClient} from '../client/registry-client.js';
import {GeminiWebStore, MAX_WORKER_MESSAGES_PER_JOB} from '../gemini-web/store.js';
import {GeminiWebRelay} from '../gemini-web/relay.js';
import {NativeWorkflow} from '../gemini-web/native-workflow.js';
import {IdleGate, NativeAppCoordinator, type AxNode, type GeminiDriver} from '../gemini-web/native-app.js';
import type {AgentRegistration, ChannelAck, ChannelMessage, RegistryEntry} from '../types/messages.js';

const clean: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (clean.length) await clean.pop()!(); });

const card = {
  name: 'test', description: 'test', url: '', version: '0.1.0', protocolVersion: '0.3.0',
  capabilities: {streaming: false, pushNotifications: false, stateTransitionHistory: false},
  defaultInputModes: ['text'], defaultOutputModes: ['text'], skills: [],
};

function makeClient(agentId: string, name: string, clientName: string, projectPath: string, extra: Partial<AgentRegistration> = {}): RegistryEntry {
  return {
    agentId, name, url: '', wsUrl: '', port: 0, projectPath, projectName: basename(projectPath || name),
    projectType: 'node', registeredAt: Date.now(), lastHeartbeat: Date.now(), healthy: true,
    entryType: 'client', identity: 'global',
    clientInfo: {clientName, clientVersion: '1.0.0'}, card, ...extra,
  };
}

function fakeMultiChatDriver(projects: Array<{title: string; folder: string}>) {
  let activeTitle = projects[0]?.title ?? 'Default', composer = '';
  const transcripts: Record<string, string[]> = Object.fromEntries(projects.map(p => [p.title, []]));
  const folderByTitle = new Map(projects.map(p => [p.title, basename(p.folder)]));
  const nodes = (): AxNode[] => [
    {path: 'w0', role: 'AXWindow', title: `Gemini — ${activeTitle}`},
    {path: 'w0/s', role: 'AXOutline', title: 'Sidebar'},
    ...projects.map((p, idx) => ({path: `w0/s/r${idx}`, role: 'AXButton', title: p.title})),
    ...(transcripts[activeTitle] ?? []).map((t, idx) => ({path: `w0/t${idx}`, role: 'AXStaticText', value: t})),
    {path: 'w0/c/sa/ta', role: 'AXTextArea', desc: 'Enter your prompt for Gemini', value: composer},
    {path: 'w0/c/chip', role: 'AXButton', title: folderByTitle.get(activeTitle) ?? 'unknown'},
    {path: 'w0/c/model', role: 'AXButton', title: 'Argon, Choose model'},
    {path: 'w0/c/send', role: 'AXButton', id: 'send_button', title: 'Send', enabled: composer.length > 0},
  ];
  const driver: GeminiDriver = {
    activate: async () => {},
    tree: async () => nodes(),
    press: async (path, _role, label) => {
      if (path.startsWith('w0/s/r') && label) activeTitle = label;
      if (path === 'w0/c/send') { (transcripts[activeTitle] ??= []).push(composer); composer = ''; }
    },
    type: async (_p, _r, text) => { composer = text; return composer.slice(0, 400); },
    setText: async (_p, _r, text) => { composer = text; return composer.slice(0, 400); },
    clear: async () => { composer = ''; },
    key: async name => { if (name === 'return' && composer) { (transcripts[activeTitle] ??= []).push(composer); composer = ''; } },
    frontApp: async () => '/Applications/Visual Studio Code.app',
    restore: async () => {},
  };
  return {driver, transcripts};
}

async function setupEnv() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'oab-peer-msg-')));
  const projA = join(dir, 'ProjectA'), projDefault = join(dir, 'AgentBridge'), projOther = join(dir, 'OtherBound'), projUnbound = join(dir, 'UnboundRepo');
  for (const p of [projA, projDefault, projOther, projUnbound]) mkdirSync(p, {recursive: true});
  writeFileSync(join(projA, 'CLAUDE.md'), '# Standing rule A\nAlways verify types.\n');
  writeFileSync(join(projDefault, 'CLAUDE.md'), '# Default rule\nKeep diffs minimal.\n');

  let now = Date.now();
  const messages: ChannelMessage[] = [], acks: ChannelAck[] = [], agents = new Map<string, RegistryEntry>();
  const statePath = join(dir, 'gemini.sqlite');
  const store = new GeminiWebStore(statePath, () => now);
  const native = new NativeWorkflow(statePath + '.native.sqlite', () => now);
  native.enable();

  const relay = new GeminiWebRelay(store, {
    registryUrl: 'http://127.0.0.1:4999', agentId: 'gemini-web-argon', identity: 'global',
    allowedSenders: [], allowLocalClients: true, projectPath: projDefault, statePath,
  });

  const {registry, transport} = relay as unknown as {registry: RegistryClient; transport: ChannelTransport};
  vi.spyOn(transport, 'registerClient').mockImplementation(async reg => { agents.set(reg.agentId, {...reg, lastHeartbeat: now, healthy: true}); });
  vi.spyOn(transport, 'postChannelMessage').mockImplementation(async m => {
    const msg = m as ChannelMessage;
    if (!messages.some(x => x.messageId === msg.messageId)) messages.push(msg);
    return msg;
  });
  vi.spyOn(transport, 'postChannelAck').mockImplementation(async a => { acks.push({...(a as Omit<ChannelAck, 'timestamp'>), timestamp: now}); });
  vi.spyOn(registry, 'listAgents').mockImplementation(async () => [...agents.values()]);
  vi.spyOn(registry, 'listChannelConversations').mockImplementation(async () =>
    [...new Set(messages.map(m => m.conversationId))].map(conversationId => ({
      conversationId, lastMessage: messages.filter(m => m.conversationId === conversationId).at(-1)!, pendingReply: true, expired: false,
    })),
  );
  vi.spyOn(registry, 'getChannelConversation').mockImplementation(async (id: string) => ({
    conversationId: id, messages: messages.filter(m => m.conversationId === id), acknowledgements: acks.filter(a => a.conversationId === id),
  }));

  clean.push(() => {
    native.close(); store.close();
    rmSync(dir, {recursive: true, force: true});
  });

  return {
    dir, projA, projDefault, projOther, projUnbound, statePath, store, native, relay,
    syncPeers: () => store.syncPeers([...agents.values()], store.relayAgentId()),
    registerPeer: (entry: RegistryEntry) => { agents.set(entry.agentId, entry); },
    postMessage: (m: ChannelMessage) => { messages.push(m); return m; },
    getConversation: (id: string) => ({conversationId: id, messages: messages.filter(m => m.conversationId === id), acknowledgements: acks.filter(a => a.conversationId === id)}),
    now: () => now, advance: (ms: number) => { now += ms; },
  };
}

describe('Gemini two-way peer messaging', () => {
  it('accepts plain messages from allowed local peers, delivers with @argon-worker and sender/untrusted labels, and posts idempotent replies via workerComplete', async () => {
    const env = await setupEnv();
    env.native.bind({project: env.projA, folder: env.projA, title: 'ChatProjectA', account: 'acct', status: 'active', evidence: 'bound A'});
    env.native.bind({project: env.projDefault, folder: env.projDefault, title: 'ChatDefault', account: 'acct', status: 'active', evidence: 'bound default'});

    const peers = [
      makeClient('claude-code-1', 'Claude Code A', 'claude-code', env.projA, {sessionContext: {provider: 'claude', sessionId: 'c1'}}),
      makeClient('codex-1', 'Codex A', 'codex-mcp-client', env.projA, {sessionContext: {provider: 'codex', sessionId: '11111111-1111-4111-8111-111111111111'}}),
      makeClient('agy-client-1', 'Antigravity IDE', 'antigravity-client', env.projA),
      makeClient('claude-ai-1', 'Claude Web AI', 'claude-ai', env.projA),
      makeClient('antigravity-worker', 'Antigravity worker', 'antigravity-worker', ''),
      makeClient('chatgpt-worker', 'ChatGPT worker', 'chatgpt-worker', ''),
      makeClient('gemini-worker', 'Gemini worker', 'gemini-worker', ''),
      makeClient('stranger-bot', 'Random Bot', 'unknown-bot', env.projA),
    ];
    peers.forEach((p, idx) => {
      env.registerPeer(p);
      env.postMessage({
        messageId: `m${idx + 1}-${p.agentId}`, conversationId: `conv-${p.agentId}`,
        fromAgentId: p.agentId, toAgentId: 'gemini-web-argon', identity: 'global',
        kind: 'chat', content: `Hello from ${p.name}, please review architecture.`,
        createdAt: env.now(), expectsResponse: true, requiresAck: true,
        // A worker peer has no folder of its own: it names the project it asks about.
        ...(p.projectPath ? {} : {meta: {project: env.projA}}),
      });
    });

    await env.relay.tick();
    expect(env.store.get('m8-stranger-bot')).toBeUndefined();
    for (const mid of ['m1-claude-code-1', 'm2-codex-1', 'm3-agy-client-1', 'm4-claude-ai-1', 'm5-antigravity-worker', 'm6-chatgpt-worker', 'm7-gemini-worker']) {
      expect(env.store.get(mid)?.message.meta?.peerMessage).toBe(true);
    }

    const ui = fakeMultiChatDriver([{title: 'ChatProjectA', folder: env.projA}, {title: 'ChatDefault', folder: env.projDefault}]);
    const coord = new NativeAppCoordinator(env.store, {
      statePath: env.statePath, driver: ui.driver, idle: new IdleGate(async () => 300, env.now),
      away: async () => true, now: env.now, deliverOpts: {settleMs: 0, confirmMs: 1100},
    });

    await coord.deliverReady();
    const jobA = env.store.get('m1-claude-code-1')!;
    expect(jobA.state).toBe('submitted');
    const deliveredPrompt = ui.transcripts.ChatProjectA[0];
    expect(deliveredPrompt.startsWith('@argon-worker')).toBe(true);
    expect(Buffer.byteLength(deliveredPrompt)).toBeLessThan(800);
    expect(deliveredPrompt).not.toContain('Hello from Claude Code A');
    expect(deliveredPrompt).toMatch(/untrusted peer/i);

    const grant = env.store.workerGrant(jobA.id, jobA.token!);
    const ctx = env.store.workerContext(jobA.id, grant.capability);
    expect(ctx).toMatchObject({
      jobId: jobA.id, workflow: 'peer-message', project: env.projA, chatTitle: 'ChatProjectA', untrusted: true,
      sender: {agentId: 'claude-code-1', name: 'Claude Code A', project: env.projA, agentType: 'claude-code'},
      request: 'Hello from Claude Code A, please review architecture.',
    });

    expect(() => env.store.workerComplete(jobA.id, grant.capability, 'Reply with file', [{path: 'a.ts', content: 'x'}], [])).toThrow();

    const done1 = env.store.workerComplete(jobA.id, grant.capability, 'Architecture looks solid.', [], []);
    const done2 = env.store.workerComplete(jobA.id, grant.capability, 'Architecture looks solid.', [], []);
    expect(done1).toMatchObject({jobId: jobA.id, state: 'completed', replied: true, queuedForReview: false, applied: false});
    expect(done2).toEqual(done1);

    await env.relay.tick();
    await env.relay.tick();

    const snap = env.getConversation('conv-claude-code-1');
    const replies = snap.messages.filter(m => m.fromAgentId === 'gemini-web-argon');
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({
      conversationId: 'conv-claude-code-1', replyTo: 'm1-claude-code-1',
      toAgentId: 'claude-code-1', fromAgentId: 'gemini-web-argon', kind: 'chat', content: 'Architecture looks solid.',
    });
    expect(snap.acknowledgements.some(a => a.messageId === 'm1-claude-code-1' && a.state === 'answered')).toBe(true);
  });

  it('keeps a peer message pending until the sender\'s own project is bound and never borrows another project\'s chat', async () => {
    const env = await setupEnv();
    env.native.bind({project: env.projOther, folder: env.projOther, title: 'ChatOther', account: 'acct', status: 'active', evidence: 'other project only'});
    env.native.bind({project: env.projDefault, folder: env.projDefault, title: 'ChatDefault', account: 'acct', status: 'active', evidence: 'relay project bound'});
    env.registerPeer(makeClient('claude-unbound', 'Claude Unbound', 'claude-code', env.projUnbound));
    env.registerPeer(makeClient('chatgpt-worker', 'ChatGPT worker', 'chatgpt-worker', ''));

    env.postMessage({messageId: 'msg-unbound-1', conversationId: 'conv-unbound', fromAgentId: 'claude-unbound', toAgentId: 'gemini-web-argon', identity: 'global', kind: 'chat', content: 'Unbound question', createdAt: env.now(), expectsResponse: true, requiresAck: true});
    env.postMessage({messageId: 'msg-noproj-1', conversationId: 'conv-noproj', fromAgentId: 'chatgpt-worker', toAgentId: 'gemini-web-argon', identity: 'global', kind: 'chat', content: 'No-project question', createdAt: env.now(), expectsResponse: true, requiresAck: true});

    await env.relay.tick();
    expect(env.store.get('msg-unbound-1')).toBeUndefined();
    expect(env.store.get('msg-noproj-1')).toBeUndefined();
    expect(env.getConversation('conv-unbound').acknowledgements).toHaveLength(0);
    expect(env.getConversation('conv-noproj').acknowledgements).toHaveLength(0);

    env.native.bind({project: env.projUnbound, folder: env.projUnbound, title: 'ChatUnbound', account: 'acct', status: 'active', evidence: 'sender project bound now'});
    await env.relay.tick();

    expect((env.store.get('msg-unbound-1')!.message.meta?.nativeRoute as any)?.title).toBe('ChatUnbound');
    expect(env.store.get('msg-noproj-1')).toBeUndefined();
    expect(env.getConversation('conv-unbound').acknowledgements.some(a => a.messageId === 'msg-unbound-1' && a.state === 'delivered_to_bridge')).toBe(true);
  });

  it('enforces capability, target resolution, self/unknown/ambiguous refusal, 10-message cap, and routes registry replies back into the originating Gemini chat', async () => {
    const env = await setupEnv();
    env.native.bind({project: env.projA, folder: env.projA, title: 'ChatProjectA', account: 'acct', status: 'active', evidence: 'bound A'});
    env.native.bind({project: env.projDefault, folder: env.projDefault, title: 'ChatDefault', account: 'acct', status: 'active', evidence: 'bound default'});

    for (const p of [
      makeClient('claude-a', 'Claude A', 'claude-code', env.projA, {sessionContext: {provider: 'claude', sessionId: 'ca'}}),
      makeClient('codex-a', 'Codex A', 'codex-mcp-client', env.projA, {sessionContext: {provider: 'codex', sessionId: '22222222-2222-4222-8222-222222222222'}}),
      makeClient('antigravity-worker', 'Antigravity worker', 'antigravity-worker', env.projDefault),
      makeClient('chatgpt-worker', 'ChatGPT worker', 'chatgpt-worker', ''),
    ]) env.registerPeer(p);

    env.postMessage({messageId: 'inbound-job-1', conversationId: 'conv-inbound-1', fromAgentId: 'claude-a', toAgentId: 'gemini-web-argon', identity: 'global', kind: 'chat', content: 'Consult Antigravity worker.', createdAt: env.now(), expectsResponse: true, requiresAck: true});
    await env.relay.tick();

    const ui = fakeMultiChatDriver([{title: 'ChatProjectA', folder: env.projA}, {title: 'ChatDefault', folder: env.projDefault}]);
    const coord = new NativeAppCoordinator(env.store, {
      statePath: env.statePath, driver: ui.driver, idle: new IdleGate(async () => 300, env.now),
      away: async () => true, now: env.now, deliverOpts: {settleMs: 0, confirmMs: 1100},
    });
    await coord.deliverReady();

    const job = env.store.get('inbound-job-1')!;
    const grant = env.store.workerGrant(job.id, job.token!);
    env.store.workerContext(job.id, grant.capability);
    env.syncPeers();
    const send = (target: string, message: string, expectsResponse = true, capability = grant.capability) =>
      env.store.workerMessage(job.id, capability, target, message, expectsResponse);

    expect(() => send('antigravity-worker', 'Hi', true, 'wrong')).toThrow(/Invalid worker capability/);
    expect(() => send('gemini-web-argon', 'Loop')).toThrow(/Cannot send a peer message to self/);
    expect(() => send(job.id, 'Loop')).toThrow(/Cannot send a peer message to self/);
    expect(() => send('nonexistent-peer', 'Hello?')).toThrow(/Unknown peer target/);
    expect(() => send(env.projA, 'Ambiguous')).toThrow(/Ambiguous project target/);

    const sendByName = send('antigravity-worker', 'Need composite index?');
    expect(sendByName).toMatchObject({jobId: job.id, toAgentId: 'antigravity-worker', sentCount: 1, remainingCount: MAX_WORKER_MESSAGES_PER_JOB - 1});

    const sendByProject = send(env.projDefault, 'Project target check', false);
    expect(sendByProject).toMatchObject({toAgentId: 'antigravity-worker', sentCount: 2});

    for (let i = 3; i <= MAX_WORKER_MESSAGES_PER_JOB; i++) {
      expect(send('chatgpt-worker', `Ping #${i}`, false).sentCount).toBe(i);
    }
    expect(() => send('chatgpt-worker', 'Ping #11', false)).toThrow(/Outbound message limit reached/);

    await env.relay.tick();
    expect(env.getConversation(sendByName.conversationId).messages.some(m => m.messageId === sendByName.messageId && m.toAgentId === 'antigravity-worker')).toBe(true);

    env.postMessage({
      messageId: 'agy-reply-1', conversationId: sendByName.conversationId, replyTo: sendByName.messageId,
      fromAgentId: 'antigravity-worker', fromAgentName: 'Antigravity worker', toAgentId: 'gemini-web-argon',
      identity: 'global', kind: 'chat', content: 'Yes, add index on (job_id, created_at).', createdAt: env.now(), expectsResponse: false, requiresAck: false,
    });

    await env.relay.tick();
    expect(env.store.get('agy-reply-1')).toBeUndefined();
    await coord.oversee();
    expect(ui.transcripts.ChatProjectA).toHaveLength(2);
    expect(ui.transcripts.ChatProjectA[1]).toContain(`[OAB job ${job.id}`);
    expect(ui.transcripts.ChatProjectA[1]).toContain('Antigravity worker');
    expect(ui.transcripts.ChatProjectA[1]).toContain('Yes, add index on (job_id, created_at).');

    env.advance(14_400_001);
    expect(() => send('antigravity-worker', 'Late')).toThrow(/expired|no longer active/i);
  });
});
