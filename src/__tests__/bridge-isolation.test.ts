import {mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename, join} from 'node:path';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {ArgonJobs} from '../gemini-web/jobs.js';
import {IdleGate, NativeAppCoordinator, ScreenInUse, type AxNode, type GeminiDriver} from '../gemini-web/native-app.js';
import {NativeWorkflow} from '../gemini-web/native-workflow.js';
import {GeminiWebRelay} from '../gemini-web/relay.js';
import {GeminiWebStore, PULL_WINDOW_MS} from '../gemini-web/store.js';
import type {AgentRegistration, ChannelMessage} from '../types/messages.js';

const clean: Array<() => void> = [];
afterEach(() => { vi.restoreAllMocks(); while (clean.length) clean.pop()!(); });

function multiProjectFixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-isolation-'))), statePath = join(root, 'queue');
  let now = Date.now();
  writeFileSync(join(root, 'codex-policy.json'), JSON.stringify({allowProjects: ['/Users/phanan/job-apply-os']}));
  const n = new NativeWorkflow(statePath + '.native.sqlite', () => now, join(root, 'codex-policy.json'), join(root, 'codex'));
  const s = new GeminiWebStore(statePath, () => now);
  n.enable();
  clean.push(() => { s.close(); n.close(); rmSync(root, {recursive: true, force: true}); });
  const makeProject = (name: string) => {
    const dir = join(root, name); mkdirSync(dir, {recursive: true}); writeFileSync(join(dir, 'code.txt'), `${name} v1`);
    const hex = Buffer.from(name).toString('hex').padEnd(12, '0').slice(0, 12);
    const claude: AgentRegistration = {
      agentId: `claude-${name}`, name: `Claude ${name}`, url: '', wsUrl: '', port: 0, entryType: 'client', identity: 'global',
      projectPath: dir, projectName: name, projectType: 'ts', registeredAt: now, clientInfo: {clientName: 'claude-code', clientVersion: 'test'},
      sessionContext: {provider: 'claude', sessionId: `11111111-1111-4111-8111-${hex}`},
      card: {name: 'Claude', description: '', url: '', version: '0.1.0', protocolVersion: '0.3.0', capabilities: {streaming: false, pushNotifications: false, stateTransitionHistory: false}, defaultInputModes: ['text'], defaultOutputModes: ['text'], skills: []},
    };
    const codexSession = `22222222-2222-4222-8222-${hex}`;
    n.bind({project: dir, folder: dir, title: name, account: 'user', status: 'active', evidence: 'test binding'});
    const jobs = new ArgonJobs(s, claude, async m => m, n);
    const submit = async (key: string) => {
      const plan = n.create(claude, codexSession, key, {objective: `Work on ${name}:${key}`, acceptance: ['pass'], constraints: [], paths: ['code.txt']});
      n.confirm(plan.id, claude, plan.hash);
      const res = (await jobs.submit(key, `Prompt ${name}:${key}`, undefined, plan.id)) as {id: string};
      return {plan, jobId: res.id, job: () => s.get(res.id)!};
    };
    return {name, dir, claude, codexSession, jobs, submit};
  };
  return {root, statePath, n, s, now: () => now, advance: (ms: number) => { now += ms; }, makeProject};
}

function multiChatGemini(
  projects: Array<{name: string; dir: string}>,
  opts: {drafts?: Record<string, string>; generating?: Set<string>; wrongWindowFor?: Record<string, string>; screenInUse?: () => boolean; thinkingFor?: Record<string, {lines: string[]; running: boolean}>} = {},
) {
  const drafts = {...(opts.drafts ?? {})}, transcripts: Record<string, string[]> = Object.fromEntries(projects.map(p => [p.name, []]));
  let selected = projects[0]?.name ?? 'New chat', windowTitle = `Gemini — ${selected}`, treeReads = 0;
  const tree = (): AxNode[] => {
    treeReads++;
    const current = projects.find(p => p.name === selected), chip = current ? basename(current.dir) : 'none', draft = drafts[selected] ?? '';
    const nodes: AxNode[] = [{path: '0', role: 'AXWindow', title: windowTitle}, {path: '0/0/0/0/3/0', role: 'AXOutline', desc: 'Sidebar'}];
    projects.forEach((p, idx) => { nodes.push({path: `0/0/0/0/3/0/${idx}/0/0`, role: 'AXButton', desc: `${p.name}, Ready`}); });
    nodes.push(
      {path: '0/0/0/2/0', role: 'AXScrollArea', desc: 'What’s next?'},
      {path: '0/0/0/2/0/0', role: 'AXTextArea', title: 'What’s next?', help: 'Enter your prompt for Gemini.', ...(draft ? {value: draft} : {})},
      {path: '0/0/0/2/1', role: 'AXButton', title: 'Attach', desc: 'Add files and tools'},
      {path: '0/0/0/2/3', role: 'AXButton', title: chip, desc: chip},
      {path: '0/0/0/2/5', role: 'AXButton', title: 'Argon, Choose model', desc: 'Next model'},
      draft ? {path: '0/0/0/2/6', role: 'AXButton', title: 'Send message', desc: 'Send message'} : {path: '0/0/0/2/6', role: 'AXButton', id: 'mic_button', title: 'Use microphone', desc: 'Use microphone'},
    );
    if (opts.generating?.has(selected)) nodes.push({path: '0/0/0/2/9', role: 'AXButton', desc: 'Stop response'});
    for (const [idx, msg] of (transcripts[selected] ?? []).entries()) nodes.push({path: `0/0/0/2/7/0/${idx}/0/0/0`, role: 'AXHeading', title: msg});
    const thinking = opts.thinkingFor?.[selected];
    if (thinking && (transcripts[selected]?.length ?? 0) > 0) {
      thinking.lines.forEach((line, idx) => { nodes.push({path: `0/0/0/2/8/0/${idx}`, role: 'AXStaticText', value: line}); });
      if (thinking.running) nodes.push({path: '0/0/0/2/9', role: 'AXButton', desc: 'Stop response'});
    }
    return nodes;
  };
  const send = () => { const draft = drafts[selected] ?? ''; if (!draft) return; transcripts[selected] = [...(transcripts[selected] ?? []), draft]; drafts[selected] = ''; };
  const driver: GeminiDriver = {
    async activate() { if (opts.screenInUse?.()) throw new ScreenInUse('Screen in use'); },
    async tree() { return tree(); },
    async press(path) {
      const m = /^0\/0\/0\/0\/3\/0\/(\d+)\/0\/0$/.exec(path);
      if (m) { const target = projects[Number(m[1])]!; selected = target.name; const wrong = opts.wrongWindowFor?.[target.name]; windowTitle = wrong ? `Gemini — ${wrong}` : `Gemini — ${target.name}`; return; }
      if (path === '0/0/0/2/6') send();
    },
    async type(_p, _r, text) { drafts[selected] = (drafts[selected] ?? '') + text; return drafts[selected].slice(0, 400); },
    async setText(_p, _r, text) { drafts[selected] = text; return text.slice(0, 400); },
    async clear() { drafts[selected] = ''; },
    async key(name) { if (name === 'return') send(); },
    async frontApp() { return '/Applications/Google Chrome.app'; },
    async restore() {},
  };
  return {driver, drafts, transcripts, treeReads: () => treeReads};
}

describe('Part B — multi-project bridge isolation and outage resilience', () => {
  it('B1: a 24h outage record followed by a 15-minute report keeps the 24h expiry and appends evidence', () => {
    const f = multiProjectFixture(), p1 = f.makeProject('AppOS'), twentyFourHours = f.now() + 24 * 3600_000;
    f.n.reportUnavailable(p1.claude, 'codex', 'quota', 'daily limit until 21:09', twentyFourHours);
    f.advance(60_000);
    const updated = f.n.reportUnavailable(p1.claude, 'codex', 'quota', 'short 15m report at 01:07', f.now() + 15 * 60_000);
    expect(updated.expiresAt).toBe(twentyFourHours);
    expect(updated.evidence).toContain('daily limit until 21:09');
    expect(updated.evidence).toContain('short 15m report at 01:07');
    const gemini24h = f.now() + 24 * 3600_000;
    f.n.reportUnavailable(p1.claude, 'gemini', 'quota', 'Gemini 24h limit', gemini24h);
    f.n.reportUnavailable(p1.claude, 'gemini', 'quota', 'Gemini 15m retry', f.now() + 15 * 60_000);
    expect(f.n.unavailable(p1.claude, 'gemini')?.expiresAt).toBe(gemini24h);
    expect(f.n.unavailable(p1.claude, 'gemini')?.evidence).toContain('Gemini 15m retry');
  });

  it('B2 & B3: a draft in chat 1 still lets chat 2 deliver in the same tick, with one notice to chat 1 owner and never waking Codex', async () => {
    const f = multiProjectFixture(), p1 = f.makeProject('ProjectOne'), p2 = f.makeProject('ProjectTwo');
    const j1 = await p1.submit('task-1'); f.advance(10); const j2 = await p2.submit('task-2');
    const ui = multiChatGemini([p1, p2], {drafts: {ProjectOne: 'user unsent draft in chat 1'}});
    const coord = new NativeAppCoordinator(f.s, {statePath: f.statePath, driver: ui.driver, idle: new IdleGate(async () => 300, f.now), away: async () => true, now: f.now, deliverOpts: {settleMs: 0, confirmMs: 1100}});
    await coord.deliverReady();
    expect(j1.job().state).toBe('queued');
    expect(j2.job().state).toBe('submitted');
    expect(ui.transcripts.ProjectTwo[0]).toContain(`[OAB job ${j2.jobId}]`);
    f.advance(200_000);
    const grant2 = f.s.workerGrant(j2.jobId, j2.job().token!);
    f.s.workerContext(j2.jobId, grant2.capability);
    await coord.deliverReady();
    const stuckNotices = f.s.outbox().filter(o => o.payload.meta?.stuck);
    expect(stuckNotices).toHaveLength(1);
    expect(stuckNotices[0].payload.toAgentId).toBe(p1.claude.agentId);
    expect(stuckNotices[0].payload.content).toContain(j1.jobId);
    expect(stuckNotices[0].payload.content).toContain('unsent draft');
    expect(stuckNotices[0].payload.content).toContain('To unblock:');
    expect(f.n.outbox().some(e => e.payload.toAgentId === 'astra-audit')).toBe(false);
  });

  it('B3: a wrong window after selecting the chat is transient (retries later, never blocks) and notifies the owner once', async () => {
    const f = multiProjectFixture(), p1 = f.makeProject('AgentBridge'), p2 = f.makeProject('OtherRepo');
    const j1 = await p1.submit('fix-bridge'); f.advance(10); const j2 = await p2.submit('fix-other');
    const wrongWindowFor: Record<string, string> = {AgentBridge: 'job-apply-os'};
    const ui = multiChatGemini([p1, p2], {wrongWindowFor});
    const coord = new NativeAppCoordinator(f.s, {statePath: f.statePath, driver: ui.driver, idle: new IdleGate(async () => 300, f.now), away: async () => true, now: f.now, deliverOpts: {settleMs: 0, confirmMs: 1100}});
    for (let i = 0; i < 6; i++) {
      await coord.deliverReady();
      if (i === 0) { expect(j2.job().state).toBe('submitted'); const g2 = f.s.workerGrant(j2.jobId, j2.job().token!); f.s.workerContext(j2.jobId, g2.capability); }
      f.advance(65_000);
    }
    expect(j1.job().state).toBe('queued');
    const notices = f.s.outbox().filter(o => o.payload.meta?.stuck && o.payload.meta?.jobId === j1.jobId);
    expect(notices).toHaveLength(1);
    expect(notices[0].payload.meta?.cause).toBe('wrong_window');
    delete wrongWindowFor.AgentBridge;
    await coord.deliverReady();
    expect(j1.job().state).toBe('submitted');
  });

  it('B3: a chat missing from the sidebar is retried (one notice), delivered when it reappears, and blocked only after 10 minutes', async () => {
    const f = multiProjectFixture(), p1 = f.makeProject('job-apply-os'), p2 = f.makeProject('Gone');
    const j1 = await p1.submit('fix-appos'); f.advance(10); const j2 = await p2.submit('fix-gone');
    const listed: Array<{name: string; dir: string}> = [];
    const ui = multiChatGemini(listed);
    const coord = new NativeAppCoordinator(f.s, {statePath: f.statePath, driver: ui.driver, idle: new IdleGate(async () => 300, f.now), away: async () => true, now: f.now, deliverOpts: {settleMs: 0, confirmMs: 1100}});
    const stuck = (id: string) => f.s.outbox().filter(o => o.payload.meta?.stuck && o.payload.meta?.jobId === id);
    for (let i = 0; i < 3; i++) { await coord.deliverReady(); f.advance(65_000); }
    expect([j1.job().state, j2.job().state]).toEqual(['queued', 'queued']);
    expect(stuck(j1.jobId)).toHaveLength(1);
    expect(stuck(j1.jobId)[0].payload.meta?.cause).toBe('missing_route');
    listed.push(p1);
    await coord.deliverReady();
    expect(j1.job().state).toBe('submitted');
    expect(ui.transcripts['job-apply-os']).toHaveLength(1);
    const g1 = f.s.workerGrant(j1.jobId, j1.job().token!); f.s.workerContext(j1.jobId, g1.capability);
    for (let i = 0; i < 6; i++) { f.advance(65_000); await coord.deliverReady(); }
    expect(j2.job().state).toBe('queued');
    for (let i = 0; i < 3; i++) { f.advance(65_000); await coord.deliverReady(); }
    expect(j2.job().state).toBe('blocked');
    expect(j2.job().detail).toMatch(/still missing after 10 minutes.*"Gone" not found in the Gemini sidebar/);
    expect(ui.transcripts.Gone ?? []).toHaveLength(0);
  });

  it('B2 & B3: a stale plan logs job id and route, sends one notice, stops UI check-ins, keeps lease, and queues later complete flagged stale', async () => {
    const f = multiProjectFixture(), p1 = f.makeProject('AgentBridge'), j1 = await p1.submit('stale-test');
    const ui = multiChatGemini([p1], {thinkingFor: {AgentBridge: {lines: ['Thinking step 1'], running: true}}});
    const coord = new NativeAppCoordinator(f.s, {statePath: f.statePath, driver: ui.driver, idle: new IdleGate(async () => 300, f.now), away: async () => true, now: f.now, deliverOpts: {settleMs: 0, confirmMs: 1100}});
    await coord.deliverReady();
    const grant = f.s.workerGrant(j1.jobId, j1.job().token!);
    f.s.workerContext(j1.jobId, grant.capability, ['code.txt']);
    const leaseBefore = j1.job().leaseUntil;
    writeFileSync(join(p1.dir, 'code.txt'), 'modified on disk while running');
    f.advance(11 * 60_000);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const readsBefore = ui.treeReads();
    await coord.oversee(); await coord.oversee(); f.advance(15 * 60_000); await coord.oversee();
    const checkInLogs = errSpy.mock.calls.map(c => String(c[0])).filter(l => l.includes('[Gemini check-in]'));
    expect(checkInLogs).toHaveLength(1);
    expect(checkInLogs[0]).toContain(j1.jobId);
    expect(checkInLogs[0]).toContain('AgentBridge');
    expect(ui.treeReads()).toBe(readsBefore);
    expect(j1.job().leaseUntil).toBe(leaseBefore);
    const stuckNotices = f.s.outbox().filter(o => o.payload.meta?.stuck && o.payload.meta?.jobId === j1.jobId);
    expect(stuckNotices).toHaveLength(1);
    expect(stuckNotices[0].payload.meta?.cause).toBe('stale_plan');
    const receipt = f.s.workerComplete(j1.jobId, grant.capability, 'Completed proposal despite concurrent change', [{path: 'code.txt', content: 'proposed new content'}], ['vitest passed']);
    expect(receipt).toMatchObject({jobId: j1.jobId, state: 'completed', queuedForReview: true, applied: false, stale: true});
    expect(f.n.changes(p1.claude)[0]).toMatchObject({planId: j1.plan.id, state: 'pending', stale: true});
  });

  it('a queued job whose plan went stale before delivery is blocked, so a newer job for the same chat is delivered', async () => {
    const f = multiProjectFixture(), p1 = f.makeProject('StaleQueued'), j1 = await p1.submit('old');
    writeFileSync(join(p1.dir, 'code.txt'), 'changed by another writer');
    f.advance(10); const j2 = await p1.submit('revision');
    const ui = multiChatGemini([p1]);
    const coord = new NativeAppCoordinator(f.s, {statePath: f.statePath, driver: ui.driver, idle: new IdleGate(async () => 300, f.now), away: async () => true, now: f.now, deliverOpts: {settleMs: 0, confirmMs: 1100}});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await coord.deliverReady(); await coord.deliverReady();
    expect(j1.job().state).toBe('blocked');
    expect(j1.job().detail).toContain('stale before delivery');
    expect(j2.job().state).toBe('submitted');
    expect(ui.transcripts.StaleQueued).toHaveLength(1);
    expect(ui.transcripts.StaleQueued[0]).toContain(`[OAB job ${j2.jobId}]`);
    expect(f.s.outbox().filter(o => o.payload.meta?.blocked && o.payload.content.includes(j1.jobId))).toHaveLength(1);
  });

  it('B4: a recent heartbeat means no UI read, while 10 minutes of silence triggers one; relay forwards progress notes to owner Claude chat', async () => {
    const f = multiProjectFixture(), p1 = f.makeProject('ProjectAlpha'), j1 = await p1.submit('hb-test');
    const ui = multiChatGemini([p1], {thinkingFor: {ProjectAlpha: {lines: ['Visible thinking after silence'], running: true}}});
    const coord = new NativeAppCoordinator(f.s, {statePath: f.statePath, driver: ui.driver, idle: new IdleGate(async () => 300, f.now), away: async () => true, now: f.now, deliverOpts: {settleMs: 0, confirmMs: 1100}});
    await coord.deliverReady();
    const grant = f.s.workerGrant(j1.jobId, j1.job().token!);
    f.s.workerContext(j1.jobId, grant.capability);
    const readsAfterDeliver = ui.treeReads();
    f.advance(4 * 60_000);
    expect(f.s.workerHeartbeat(j1.jobId, grant.capability, 'Finished step 1')).toMatchObject({noteRecorded: true, batched: false});
    f.advance(30_000);
    expect(f.s.workerHeartbeat(j1.jobId, grant.capability, 'Too soon')).toMatchObject({noteRecorded: true, batched: true});
    f.advance(4 * 60_000);
    expect(f.s.workerHeartbeat(j1.jobId, grant.capability, 'Finished step 2')).toMatchObject({noteRecorded: true, batched: true});
    f.advance(60_000);
    await coord.oversee();
    expect(ui.treeReads()).toBe(readsAfterDeliver);
    const relay = new GeminiWebRelay(f.s, {registryUrl: 'http://127.0.0.1:1', agentId: 'gemini-web-argon', identity: 'global', allowedSenders: [p1.claude.agentId], projectPath: p1.dir, statePath: f.statePath});
    const {registry, transport} = relay as unknown as {registry: {listAgents: () => Promise<AgentRegistration[]>; listChannelConversations: () => Promise<[]>}; transport: {registerClient: () => Promise<void>; postChannelMessage: (m: ChannelMessage) => Promise<ChannelMessage>; postChannelAck: (a: unknown) => Promise<void>}};
    const posted: ChannelMessage[] = [], acked: unknown[] = [];
    vi.spyOn(transport, 'registerClient').mockResolvedValue();
    vi.spyOn(registry, 'listAgents').mockResolvedValue([p1.claude]);
    vi.spyOn(registry, 'listChannelConversations').mockResolvedValue([]);
    vi.spyOn(transport, 'postChannelMessage').mockImplementation(async m => { posted.push(m); return m; });
    vi.spyOn(transport, 'postChannelAck').mockImplementation(async (a: unknown) => { acked.push(a); });
    await relay.tick();
    // The first note goes at once; later ones wait for the 10-minute batch.
    expect(posted.filter(m => m.meta?.heartbeat).map(m => m.content)).toEqual([expect.stringContaining('Finished step 1')]);
    expect(acked).toHaveLength(0);
    f.advance(9 * 60_000 + 1);
    await coord.oversee();
    expect(ui.treeReads()).toBeGreaterThan(readsAfterDeliver);
    expect(f.s.oversight(j1.jobId).lines).toContain('Visible thinking after silence');
    await relay.tick();
    const hbPosted = posted.filter(m => m.meta?.heartbeat);
    expect(hbPosted).toHaveLength(2);
    expect(hbPosted[1].content).toContain('2 notes: (1) Too soon; (2) Finished step 2');
    expect(f.s.oversight(j1.jobId).notes).toEqual(['Finished step 1', 'Too soon', 'Finished step 2']);
    await relay.tick();
    expect(posted.filter(m => m.meta?.heartbeat)).toHaveLength(2);
  });

  it('B4: delivers handoffs round-robin across 3 chats, one per chat per turn', async () => {
    const f = multiProjectFixture(), c1 = f.makeProject('ChatOne'), c2 = f.makeProject('ChatTwo'), c3 = f.makeProject('ChatThree');
    const j1a = await c1.submit('1a'); f.advance(5); const j1b = await c1.submit('1b'); f.advance(5);
    const j2a = await c2.submit('2a'); f.advance(5); const j2b = await c2.submit('2b'); f.advance(5); const j3a = await c3.submit('3a');
    expect(f.s.ready().map(j => j.id)).toEqual([j1a.jobId, j2a.jobId, j3a.jobId]);
    const ui = multiChatGemini([c1, c2, c3]);
    const coord = new NativeAppCoordinator(f.s, {statePath: f.statePath, driver: ui.driver, idle: new IdleGate(async () => 300, f.now), away: async () => true, now: f.now, deliverOpts: {settleMs: 0, confirmMs: 1100}});
    const deliveredOrder: string[] = [];
    for (let t = 0; t < 5; t++) {
      await coord.deliverReady();
      for (const item of [j1a, j1b, j2a, j2b, j3a]) {
        const job = item.job();
        if (job.state === 'submitted' && !deliveredOrder.includes(job.id)) {
          deliveredOrder.push(job.id);
          const grant = f.s.workerGrant(job.id, job.token!);
          f.s.workerContext(job.id, grant.capability);
          f.s.workerComplete(job.id, grant.capability, `Done ${job.id}`, [], ['ok']);
        }
      }
      // This Gemini never calls argon_worker_next: the relay types the next handoff once the pull window passes.
      f.advance(PULL_WINDOW_MS + 1);
    }
    expect(deliveredOrder).toEqual([j1a.jobId, j2a.jobId, j3a.jobId, j1b.jobId, j2b.jobId]);
  }, 15_000);

  it('B3: shows a screen-in-use wait on the job at once, tells the owning Claude chat once after 2 minutes, and clears it on delivery', async () => {
    const f = multiProjectFixture(), p1 = f.makeProject('ScreenBusyProject'), j1 = await p1.submit('wait-screen');
    let busy = true;
    const ui = multiChatGemini([p1], {screenInUse: () => busy});
    const coord = new NativeAppCoordinator(f.s, {statePath: f.statePath, driver: ui.driver, idle: new IdleGate(async () => 300, f.now), away: async () => false, now: f.now, deliverOpts: {settleMs: 0, confirmMs: 1100}});
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await coord.deliverReady();
      expect(f.s.outbox().filter(o => o.payload.meta?.stuck)).toHaveLength(0);
      expect(j1.job().detail).toBe('waiting: Screen in use');
      f.advance(2 * 60_000 + 1000);
      await coord.deliverReady();
      f.advance(60_000);
      await coord.deliverReady();
      const notices = f.s.outbox().filter(o => o.payload.meta?.stuck);
      expect(notices).toHaveLength(1);
      expect(notices[0].payload.meta?.cause).toBe('screen_in_use');
      expect(notices[0].payload.content).toContain(j1.jobId);
      expect(notices[0].payload.content).toContain('All Desktops');
      expect(log.mock.calls.filter(c => String(c[0]).includes(`${j1.jobId} → `) && String(c[0]).includes('waiting'))).toHaveLength(1);
      busy = false; f.advance(60_000);
      await coord.deliverReady();
      expect(j1.job().state).toBe('submitted');
      expect(j1.job().detail ?? '').not.toMatch(/^waiting:/);
    } finally { log.mockRestore(); }
  });

  it('B4: waits while the Mac screen is locked, without counting the chat as missing, and delivers once it is unlocked', async () => {
    const f = multiProjectFixture(), p1 = f.makeProject('LockedProject'), j1 = await p1.submit('wait-lock');
    let locked = true;
    const ui = multiChatGemini([p1]);
    const coord = new NativeAppCoordinator(f.s, {statePath: f.statePath, driver: ui.driver, idle: new IdleGate(async () => 300, f.now), away: async () => true, locked: async () => locked, now: f.now, deliverOpts: {settleMs: 0, confirmMs: 1100}});
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (let i = 0; i < 4; i++) { await coord.deliverReady(); f.advance(60_000); }
      expect(j1.job().state).toBe('queued');
      expect(j1.job().detail).toContain('screen is locked');
      const notices = f.s.outbox().filter(o => o.payload.meta?.stuck);
      expect(notices.map(o => o.payload.meta?.cause)).toEqual(['screen_in_use']);
      expect(notices[0].payload.content).toContain('Unlock the Mac');
      locked = false;
      await coord.deliverReady();
      expect(j1.job().state).toBe('submitted');
      // Locked again while Gemini works: no check-in reads the hidden chat, so the job is never taken for stopped.
      const grant = f.s.workerGrant(j1.jobId, j1.job().token!);
      f.s.workerContext(j1.jobId, grant.capability, ['code.txt']);
      locked = true;
      const reads = ui.treeReads();
      for (let i = 0; i < 4; i++) { f.advance(6 * 60_000); await coord.oversee(); }
      expect(ui.treeReads()).toBe(reads);
      expect(j1.job().state).toBe('submitted');
    } finally { log.mockRestore(); }
  });

  it('B5: while the user keeps typing, a job for a visible Gemini chat waits at most 10 seconds for a pause', async () => {
    const f = multiProjectFixture(), p1 = f.makeProject('TypingProject'), j1 = await p1.submit('typing');
    const ui = multiChatGemini([p1]);
    const coord = new NativeAppCoordinator(f.s, {statePath: f.statePath, driver: ui.driver, idle: new IdleGate(async () => 0, f.now), away: async () => false, now: f.now, deliverOpts: {settleMs: 0, confirmMs: 1100}});
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await coord.deliverReady();
      expect(j1.job().state).toBe('queued');
      expect(j1.job().detail).toBe('waiting: you are using the computer; delivery waits for a short pause (at most 10 seconds)');
      f.advance(9_000);
      await coord.deliverReady();
      expect(j1.job().state).toBe('queued');
      f.advance(1_000);
      await coord.deliverReady();
      expect(j1.job().state).toBe('submitted');
    } finally { log.mockRestore(); }
  });
});
