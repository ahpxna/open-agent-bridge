import express, {type Express, type Request, type Response} from 'express';
import {homedir} from 'node:os';
import {join, resolve} from 'node:path';
import {existsSync, readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {NativeWorkflow, USER_UI, digest, type Plan, type Change, type NativeRoute} from '../gemini-web/native-workflow.js';
import {GeminiWebStore} from '../gemini-web/store.js';
import {SessionRouter} from '../gemini-web/session-router.js';
import {takeOver, giveBack} from '../gemini-web/takeover.js';
import {buildWorkerStatus} from '../gemini-web/worker-status.js';
import {AI_BLACKBOX_GUIDE, BOSS_PROFILES, CompanyRouter, enrichPromptWithAutoTool, type AutoTool, type BossRole, type StaffProvider} from '../gemini-web/company-router.js';
import {bossRoleToCodexTwin, normalizeBossRole} from '../gemini-web/boss-roles.js';
import {configuredCodexHomes, validateCodexTwinHome, type CodexTwin} from '../gemini-web/codex-twins.js';
import {classifyRegistrationBossRole} from '../gemini-web/session-router.js';
import {collectLiveOfficeState} from '../gemini-web/company-activity.js';
import {readLiveWork} from '../gemini-web/live-work.js';
import {ChatReader, conversation, currentTurn} from '../gemini-web/chat-view.js';
import {jobsDir, readJobs, type EmployeeJob} from '../shared/job-log.js';
import {chairOf, projectOf} from '../client/chats.js';
import {DatabaseSync} from 'node:sqlite';
import {requestGeminiWake} from '../gemini-web/gemini-web-wake.js';
import {readCompany} from '../gemini-web/company-roster.js';
import {askChatGPT, buildPrompt} from '../client/chatgpt-ask.js';
import {askGeminiChat} from '../client/gemini-chat-ask.js';
import {savedCodexAccounts, codexAccountQuotas, codexAppRunning, restartCodexApp, saveActiveCodexAccount, switchCodexAccount} from '../gemini-web/codex-accounts.js';
import {switchAndContinue} from '../gemini-web/codex-continue.js';
import {CodexResumeQueue} from '../gemini-web/codex-run.js';
import {defaultCodexBinary} from '../gemini-web/codex-app-server.js';
import {latestCodexRateReading, codexLiveRateLimits, cachedCodexLiveRateLimits} from '../gemini-web/codex-quota.js';
import {readAgyUsageCache, fetchAgyUsage, findAgyBinary} from '../gemini-web/antigravity-run.js';
import {RegistryClient} from '../client/registry-client.js';
import {ChannelTransport} from '../client/channel-transport.js';
import type {AgentRegistration, ChannelMessage} from '../types/messages.js';
import {ControlFiles, assertRegularPath} from './control-files.js';
import {ControlJournal, type ControlEntry} from './control-journal.js';
import {ControlServices, SERVICE_NAMES, type ControlExec, type ServiceSchedule} from './control-services.js';
import {assertNoSecrets, controlBoundary, controlSession, publicValue, sensitivePath} from './control-security.js';

export interface ControlOptions {
  home?: string; runtime?: string; source?: string; statePath?: string; registryUrl?: string; profilePath?: string;
  native?: NativeWorkflow; jobs?: GeminiWebStore; router?: SessionRouter;
  clients?: () => Promise<AgentRegistration[]>; post?: (message: ChannelMessage) => Promise<unknown>;
  exec?: ControlExec; schedule?: ServiceSchedule;
  quota?: () => Promise<unknown>; gatewayModels?: () => Promise<unknown>;
  codexSwitch?: {account: typeof switchCodexAccount; andContinue: typeof switchAndContinue};
}
const text = z.string().trim().min(1).max(4000);
const provider = z.enum(['gemini', 'codex', 'claude', 'antigravity']);
const jsonEqual = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export function mountControlApi(app: Express, options: ControlOptions = {}) {
  const home = options.home ?? homedir(), runtime = options.runtime ?? join(home, 'AgentBridge/runtime');
  const source = options.source ?? join(home, 'AgentBridge/source'), statePath = options.statePath ?? process.env.OAB_GEMINI_STATE ?? join(runtime, 'gemini-web.sqlite');
  const native = options.native ?? new NativeWorkflow(statePath + '.native.sqlite', Date.now, join(runtime, 'codex-policy.json'), join(home, '.codex'));
  const jobs = options.jobs ?? new GeminiWebStore(statePath), router = options.router ?? new SessionRouter(statePath + '.routes.sqlite');
  const files = new ControlFiles(home, runtime, source, join(runtime, 'edit-history'), options.profilePath,
    () => native.userPlans().flatMap(p => p.paths.map(path => resolve(native.planRoot(p), path))));
  const journal = new ControlJournal(join(runtime, 'control-history.jsonl'));
  const company = new CompanyRouter(runtime);
  const services = new ControlServices(home, runtime, files.ledger, options.exec, options.schedule);
  const registryUrl = options.registryUrl ?? 'http://localhost:4999', registry = new RegistryClient(registryUrl), transport = new ChannelTransport({registryUrl});
  const clients = options.clients ?? (async () => {
    const [live, offline] = await Promise.all([registry.listAgents(), registry.listOfflineClients()]);
    const connected = new Set(live.map(a => a.agentId));
    return [...live, ...offline.filter(c => !connected.has(c.agentId))];
  });
  const post = options.post ?? ((message: ChannelMessage) => transport.postChannelMessage(message));
  const project = (value: unknown) => {
    const path = text.parse(value);
    if (!native.routes().some(r => r.project === path)) throw Error('Dự án không có route đã biết');
    return path;
  };
  const actor = (path: string): AgentRegistration => ({agentId: 'user-ui', name: 'Người dùng', identity: 'global',
    projectPath: path, projectName: path, projectType: 'control', port: 0, url: '', wsUrl: '', registeredAt: 0,
    sessionContext: {provider: 'claude', sessionId: 'user-ui'}, card: {name: 'Người dùng', description: '', url: '', version: '1', protocolVersion: '0.3.0', defaultInputModes: ['text'], defaultOutputModes: ['text'], capabilities: {streaming: false, pushNotifications: false, stateTransitionHistory: false}, skills: []}} as AgentRegistration);
  const findJob = (id: string) => { const job = jobs.get(id); if (!job) throw Error('Không có job'); return job; };
  const jobView = (id: string) => {
    const job = findJob(id);
    return {id: job.id, state: job.state, detail: job.detail, createdAt: job.createdAt, planId: job.message.meta?.nativePlanId,
      project: native.describeJob(job.message).project, request: job.message.content, result: job.result, oversight: jobs.oversight(id)};
  };
  const findChange = (id: string) => { const c = native.userChanges().find(c => c.id === id); if (!c) throw Error('Không có thay đổi'); return c; };
  const safeChange = (c: Change) => {
    const p = native.planById(c.planId);
    return {...c, files: c.files.map(f => {
      const path = resolve(native.planRoot(p), f.path); files.allowed(path);
      return {path: f.path, before: files.version(path).content, after: f.content};
    })};
  };
  const planView = (p: Plan) => ({id: p.id, project: p.route.project, objective: p.objective, acceptance: p.acceptance,
    constraints: p.constraints, paths: p.paths, priority: p.priority, hash: p.hash, confirmed: p.confirmed, jobId: p.jobId});
  const api = express.Router();
  api.use(controlBoundary, express.json({limit: '3mb'}));
  api.get('/session', (_req, res) => res.json(controlSession()));
  let tail: Promise<unknown> = Promise.resolve();
  const get = (path: string, fn: (req: Request) => unknown | Promise<unknown>) => api.get(path, async (req, res) => {
    try { res.json(publicValue(await fn(req))); } catch (e) { fail(res, e); }
  });
  const write = (path: string, fn: (req: Request) => unknown | Promise<unknown>) => api.post(path, async (req, res) => {
    const run = tail.then(async () => { assertNoSecrets(req.body); return fn(req); });
    tail = run.catch(() => undefined);
    try { res.json(publicValue(await run)); } catch (e) { fail(res, e); }
  });
  function fail(res: Response, error: unknown) {
    const parseError = error && typeof error === 'object' && 'type' in error && error.type === 'entity.parse.failed';
    res.status(400).json(publicValue({error: parseError ? 'JSON không hợp lệ' : error instanceof Error ? error.message : 'Thao tác thất bại'}));
  }
  function confirm(req: Request) { if (req.body.confirm !== true) throw Error('Cần xác nhận thao tác'); }

  const safeCodexHomes = () => {
    try { return configuredCodexHomes(); }
    catch { return {desktop: join(home, '.codex'), cli: join(home, '.codex-cli')}; }
  };
  get('/workers', async () => {
    const homes = safeCodexHomes();
    return {
      routes: native.routes(),
      status: buildWorkerStatus(native.availabilityStatus()),
      clients: (await clients()).filter(a => a.sessionContext && ['claude','codex'].includes(a.sessionContext.provider)).map(a => {
        const cls = classifyRegistrationBossRole(a);
        return {agentId: a.agentId, name: a.name, projectPath: a.projectPath, ...(cls.ok ? {bossRole: cls.role, codexTwin: cls.twin, codexHome: cls.home} : {})};
      }),
      outages: native.userAvailability().map(({key, body}) => ({key, ...body, login: undefined})),
      holds: jobs.holds(),
      codexAccounts: savedCodexAccounts(homes.desktop).map(a => ({id: a.id, email: a.email, plan: a.plan, savedAt: a.savedAt})),
      codexReading: cachedCodexLiveRateLimits(homes.desktop) ?? latestCodexRateReading(0, homes.desktop),
      codexCliAccounts: savedCodexAccounts(homes.cli).map(a => ({id: a.id, email: a.email, plan: a.plan, savedAt: a.savedAt})),
      codexCliReading: cachedCodexLiveRateLimits(homes.cli) ?? latestCodexRateReading(0, homes.cli),
      antigravity: readAgyUsageCache(join(runtime, 'antigravity-usage.json')),
    };
  });
  write('/workers/availability', async req => {
    const input = z.object({project: text, provider, action: z.enum(['report', 'clear']), agentId: text.optional(), reason: z.enum(['quota', 'tools', 'login', 'permission']).optional(), evidence: text.max(2000), expiresAt: z.number().int().optional()}).parse(req.body);
    const path = project(input.project);
    const a = input.agentId ? (await clients()).find(a => a.agentId === input.agentId && a.projectPath === path && a.sessionContext) : actor(path);
    if (!a || (!input.agentId && input.action === 'report' && input.reason !== 'quota')) throw Error('Chọn chat cụ thể cho sự cố công cụ, đăng nhập hoặc quyền');
    if (input.action === 'report' && !input.reason) throw Error('Cần lý do');
    const before = native.userAvailabilitySnapshot();
    return journal.run('availability', input.provider, before, true, () => input.action === 'report'
      ? native.reportUnavailable(a, input.provider, input.reason!, input.evidence, input.expiresAt)
      : native.clearUnavailable(a, input.provider, input.evidence), () => native.userAvailabilitySnapshot());
  });
  write('/workers/outages/:key/clear', req => {
    const key = text.parse(req.params.key), evidence = text.max(2000).parse(req.body.evidence);
    return journal.run('availability', key, native.userAvailabilitySnapshot(), true, () => native.userClearAvailability(key, evidence), () => native.userAvailabilitySnapshot());
  });
  write('/workers/hold', req => {
    const input = z.object({scope: text, action: z.enum(['hold', 'release']), minutes: z.number().int().min(1).max(1440).default(120)}).parse(req.body);
    const scope = input.scope === 'all' ? 'all' : project(input.scope), before = jobs.holds();
    return journal.run<unknown>('hold', scope, before, true, () => input.action === 'hold' ? takeOver(statePath, scope, input.minutes, 'user-ui') : giveBack(statePath, scope), () => jobs.holds());
  });
  write('/workers/quota', () => journal.run('quota', 'workers', readAgyUsageCache(join(runtime, 'antigravity-usage.json')), false, async () => {
    if (options.quota) return options.quota();
    const binary = defaultCodexBinary(), agy = findAgyBinary(), homes = safeCodexHomes();
    const [codex, codexCli, accounts, cliAccounts, antigravity] = await Promise.all([
      codexLiveRateLimits(binary, 20_000, {home: homes.desktop}),
      codexLiveRateLimits(binary, 20_000, {home: homes.cli}),
      codexAccountQuotas(binary, homes.desktop),
      codexAccountQuotas(binary, homes.cli),
      agy ? fetchAgyUsage(agy, runtime) : null,
    ]);
    return {codex, codexCli, accounts, cliAccounts, antigravity};
  }, () => readAgyUsageCache(join(runtime, 'antigravity-usage.json'))));
  const twinInput = z.enum(['desktop', 'cli']);
  const resumes = <T>(use: (q: CodexResumeQueue) => T) => { const q = new CodexResumeQueue(statePath); try { return use(q); } finally { q.close(); } };
  // A write: it starts Codex on each saved login, so it must not overlap a switch.
  write('/codex/accounts', async req => {
    const twin = twinInput.parse(req.body.twin), codexHome = safeCodexHomes()[twin], binary = defaultCodexBinary();
    const active = await saveActiveCodexAccount(binary, codexHome);
    const accounts = (await codexAccountQuotas(binary, codexHome)).map(q => ({id: q.account.id, email: q.account.email, plan: q.account.plan, reading: q.reading}));
    return {active: active?.id ?? null, accounts, appRunning: twin === 'desktop' && await codexAppRunning(),
      waiting: resumes(q => q.list().filter(r => r.state === 'pending' && r.home === codexHome).length)};
  });
  write('/codex/switch', req => {
    confirm(req);
    const input = z.object({twin: twinInput, account: text.max(256), chat: z.string().uuid().optional(), confirm: z.literal(true)}).parse(req.body);
    const {account, andContinue} = options.codexSwitch ?? {account: switchCodexAccount, andContinue: switchAndContinue};
    const binary = defaultCodexBinary(), codexHome = safeCodexHomes()[input.twin];
    return journal.run('codex-account', input.twin, null, false, async () => {
      const done = input.chat ? await andContinue({binary, statePath, email: input.account, chat: input.chat, twin: input.twin, terminal: false}) : null;
      const r = done?.account ?? await account(binary, input.account, codexHome);
      return {switched: r.switched, reason: r.reason, email: r.to?.email ?? null,
        opened: done?.opened ?? null, command: done?.command ?? null, background: done?.background.length ?? 0};
    }, () => ({account: input.account, chat: input.chat}));
  });
  write('/codex/continue', req => {
    confirm(req);
    const twin = twinInput.parse(req.body.twin);
    return journal.run('codex-continue', twin, null, false, () => resumes(q => q.continueNow(safeCodexHomes()[twin]).length), () => null);
  });
  write('/codex/restart-app', req => {
    confirm(req);
    return journal.run('codex-restart-app', 'desktop', null, false, restartCodexApp, () => null);
  });
  get('/jobs', req => ({plans: native.userPlans().filter(p => !req.query.project || p.route.project === req.query.project).map(planView),
    jobs: jobs.list().map(j => jobView(j.id)).filter(j => !req.query.project || j.project === req.query.project)}));
  write('/jobs/:id/clarify', req => {
    const id = String(req.params.id), content = text.parse(req.body.text), before = jobs.oversight(id);
    return journal.run('clarify', id, before, true, () => {
      const result = jobs.addClarification(id, 'user-ui', '@argon-worker ' + content.replace(/^@argon-worker\s*/, ''));
      try { native.notify(findJob(id).message, ['claude', 'codex'], result.id, `Người dùng gửi làm rõ cho Gemini: ${content}`); } catch { /* persisted clarification still delivers */ }
      return result;
    }, () => jobs.oversight(id));
  });
  write('/jobs/:id/cancel', req => {
    confirm(req); const id = String(req.params.id), before = jobView(id);
    return journal.run('cancel', id, before, true, () => jobs.cancelQueued(id), () => jobView(id));
  });
  write('/jobs/:id/resubmit', req => {
    confirm(req); const old = findJob(String(req.params.id));
    if (!['cancelled', 'completed'].includes(old.state)) throw Error('Chỉ gửi lại job đã hủy hoặc hoàn tất; job chưa rõ kết quả cần được xử lý trước');
    const p = native.planById(String(old.message.meta?.nativePlanId)), content = text.parse(req.body.text), id = 'argon-user-' + randomUUID();
    const message: ChannelMessage = {...old.message, messageId: id, content: native.prompt(p, '@argon-worker ' + content), createdAt: Date.now(), expiresAt: Date.now() + 86_400_000};
    if (native.unavailable(p.claude, 'gemini')) throw Error('Gemini đang không khả dụng');
    return journal.run('resubmit', id, {planId: p.id, previousJob: old.id}, true, async () => {
      native.userReplaceJob(p.id, old.id, id);
      try { jobs.enqueue(message); } catch (e) { native.userReplaceJob(p.id, id, old.id); throw e; }
      return jobView(id);
    }, () => jobs.get(id) ? jobView(id) : null);
  });
  get('/changes', () => native.userChanges().map(c => ({id: c.id, planId: c.planId, hash: c.hash, state: c.state, auditBy: c.auditBy, approvedBy: c.approvedBy, evidence: c.evidence, ledger: c.ledger})));
  get('/changes/:id', req => safeChange(findChange(String(req.params.id))));
  write('/changes/:id/:action', req => {
    confirm(req);
    const id = String(req.params.id), action = z.enum(['audit', 'approve', 'apply', 'reject']).parse(req.params.action), hash = text.parse(req.body.hash), before = findChange(id);
    const evidence = z.array(text).min(1).max(20).parse(req.body.evidence ?? (action === 'audit' || action === 'reject' ? undefined : ['Người dùng xác nhận trong bảng điều khiển']));
    const verdict = z.enum(['accepted', 'needs_changes']).parse(req.body.verdict ?? 'accepted');
    for (const f of before.files) files.allowed(resolve(native.planRoot(native.planById(before.planId)), f.path));
    return journal.run('change-' + action, id, before, action !== 'apply', () => {
      if (action === 'audit') return native.audit(id, USER_UI, hash, verdict, evidence);
      if (action === 'approve') return native.approve(id, USER_UI, hash);
      if (action === 'reject') return native.userReject(id, hash, evidence);
      return native.apply(id, USER_UI, hash);
    }, () => findChange(id));
  });
  get('/chats', async () => ({clients: (await clients()).filter(a => ['claude', 'codex'].includes(a.sessionContext?.provider ?? '')).map(a => ({agentId: a.agentId, name: a.name, projectPath: a.projectPath,
    sessionContext: {provider: a.sessionContext?.provider, sessionId: a.sessionContext?.sessionId, title: a.sessionContext?.title}, offline: 'offline' in a && a.offline === true})), routes: native.routes(), pairs: router.list()}));
  write('/chats/message', async req => {
    const input = z.object({agentId: text, text: text}).parse(req.body), target = (await clients()).find(a => a.agentId === input.agentId);
    if (!target) throw Error('Không có chat này trong registry');
    const message: ChannelMessage = {messageId: randomUUID(), conversationId: 'user-ui-' + target.agentId, fromAgentId: 'user-ui', fromAgentName: 'Người dùng', toAgentId: target.agentId,
      identity: target.identity ?? 'global', kind: 'chat', content: input.text, createdAt: Date.now(), requiresAck: true, expectsResponse: false};
    return journal.run('message', target.agentId, null, false, () => post(message), () => ({messageId: message.messageId, content: message.content}));
  });
  write('/chats/route', req => {
    confirm(req);
    const input = z.object({project: text, folder: text, title: text.max(256), account: text.max(256), evidence: text, status: z.enum(['active', 'pending', 'legacy'])}).parse(req.body);
    project(input.project); const before = native.routes().find(r => r.project === input.project) ?? null;
    if (req.body.revision !== before?.revision) throw Error('Route đã đổi; tải lại');
    return journal.run('route', input.project, before, true, () => native.bind(input), () => native.routes().find(r => r.project === input.project));
  });
  write('/chats/pair', async req => {
    confirm(req); const input = z.object({key: text, threadId: z.string().uuid(), expectedThread: z.string().uuid()}).parse(req.body);
    const before = router.list().find(r => r.source_key === input.key); if (!before) throw Error('Không có cặp chat');
    if (native.userPlans().some(p => p.claude.sessionContext?.sessionId === before.source_id && p.jobId)) throw Error('Job ghim cặp chat; cần giải quyết job trước');
    return journal.run('pair', input.key, before, true, () => router.userPair(input.key, input.threadId, input.expectedThread), () => router.list().find(r => r.source_key === input.key));
  });
  get('/files', () => Object.entries(files.paths).map(([id, path]) => ({id, path})));
  get('/files/:id', req => files.version(files.path(String(req.params.id))));
  write('/files/:id', req => {
    confirm(req); const id = String(req.params.id), input = z.object({content: z.string(), hash: z.string().nullable()}).parse(req.body);
    files.validate(id, input.content); const path = files.path(id), before = files.version(path);
    return journal.run('file', path, before, true, () => files.save(id, input.content, input.hash), () => files.version(path));
  });
  get('/ledger', req => files.entries(typeof req.query.path === 'string' ? req.query.path : undefined));
  write('/ledger/preview', req => files.preview(text.parse(req.body.id), text.parse(req.body.path)));
  write('/ledger/rollback', req => {
    confirm(req); const {id, path, previewHash} = z.object({id: text, path: text, previewHash: text}).parse(req.body), before = files.version(path);
    return journal.run('file', path, before, true, () => files.rollback(id, path, previewHash), () => files.version(path));
  });
  get('/services', async () => Promise.all(SERVICE_NAMES.map(async name => { try { return {...await services.status(name), result: services.result(name)}; } catch { return {name, error: 'Không đọc được dịch vụ'}; } })));
  get('/services/:name/logs', req => services.logs(String(req.params.name)));
  write('/services/:name/restart', async req => {
    confirm(req); const name = String(req.params.name), before = await services.status(name);
    return journal.run('restart', name, before, false, () => services.restart(name), () => services.result(name));
  });
  write('/services/:name/arguments', async req => {
    confirm(req); const name = String(req.params.name), input = z.object({arguments: z.array(z.string()), hash: text}).parse(req.body), before = await services.status(name);
    return journal.run('service', name, before, true, () => services.save(name, input.arguments, input.hash), () => services.status(name));
  });
  get('/models', async () => {
    if (options.gatewayModels) return options.gatewayModels();
    const tokenPath = join(runtime, 'agent-gateway.token'); assertRegularPath(tokenPath);
    const token = existsSync(tokenPath) ? readFileSync(tokenPath, 'utf8').trim() : '';
    const response = await fetch('http://127.0.0.1:4997/v1/models', {headers: token ? {authorization: 'Bearer ' + token} : {}, signal: AbortSignal.timeout(5000)});
    if (!response.ok) throw Error('Gateway không trả danh sách model');
    const body = await response.json() as {data?: Array<{id: string}>};
    return {models: body.data?.map(m => m.id) ?? []};
  });
  get('/history', () => journal.entries().map(e => ({...e, before: e.action.startsWith('change-') ? {state: (e.before as Change).state, hash: (e.before as Change).hash} : e.before,
    after: e.action.startsWith('change-') && e.after ? {state: (e.after as Change).state, hash: (e.after as Change).hash} : e.after})));
  write('/history/:id/preview', req => {
    const entry = journal.get(String(req.params.id)); if (!entry.undoable || entry.status !== 'done') throw Error('Không thể hoàn tác thao tác này');
    return {entry, previewHash: digest(JSON.stringify(entry))};
  });
  write('/history/:id/undo', async req => {
    confirm(req); const entry = journal.get(String(req.params.id));
    if (!entry.undoable || entry.status !== 'done' || req.body.previewHash !== digest(JSON.stringify(entry))) throw Error('Cần xem thử bản ghi hiện tại trước');
    const result = await journal.run('undo', entry.id, entry.after, false, () => undo(entry), () => ({restored: entry.before}));
    entry.status = 'undone'; journal.write(entry); return result;
  });
  async function undo(e: ControlEntry): Promise<unknown> {
    if (e.action === 'availability') return native.userRestoreAvailability(e.before as ReturnType<NativeWorkflow['userAvailabilitySnapshot']>, e.after as ReturnType<NativeWorkflow['userAvailabilitySnapshot']>);
    if (e.action === 'route') return native.userRestoreRoute(e.before as NativeRoute | null, e.after as NativeRoute);
    if (e.action.startsWith('change-')) return native.userRestoreChange(e.before as Change, e.after as Change);
    if (e.action === 'hold') {
      if (!jsonEqual(jobs.holds(), e.after)) throw Error('Trạng thái giữ đã đổi');
      const prior = (e.before as ReturnType<GeminiWebStore['holds']>).find(h => h.scope === GeminiWebStore.holdScope(e.target));
      if (prior && prior.until > Date.now()) return takeOver(statePath, e.target, Math.max(1, (prior.until - Date.now()) / 60_000), 'user-ui undo');
      return giveBack(statePath, e.target);
    }
    if (e.action === 'cancel') {
      if (!jsonEqual(jobView(e.target), e.after)) throw Error('Job đã thay đổi');
      return jobs.userRestoreCancelled(e.target, (e.before as {detail?: string}).detail ?? null);
    }
    if (e.action === 'clarify') {
      const before = e.before as ReturnType<GeminiWebStore['oversight']>, after = e.after as typeof before;
      const added = after.clarifications.filter((c: any) => !before.clarifications.some((p: any) => p.id === c.id)) as Array<{id: string}>;
      if (added.length !== 1) throw Error('Lịch sử làm rõ không khớp');
      return jobs.userUndoClarification(added[0].id);
    }
    if (e.action === 'resubmit') {
      const before = e.before as {planId: string; previousJob: string};
      if (findJob(e.target).state !== 'queued') throw Error('Job đã bắt đầu; không thể hoàn tác');
      native.userReplaceJob(before.planId, e.target, before.previousJob);
      try { return jobs.cancelQueued(e.target); }
      catch (error) { native.userReplaceJob(before.planId, before.previousJob, e.target); throw error; }
    }
    if (e.action === 'pair') {
      const before = e.before as {thread_id: string; source_id: string; detail: string | null}, after = e.after as {thread_id: string};
      if (!jsonEqual(router.list().find(r => r.source_key === e.target), after)) throw Error('Cặp chat đã đổi');
      if (native.userPlans().some(p => p.claude.sessionContext?.sessionId === before.source_id && p.jobId)) throw Error('Job ghim cặp chat; cần giải quyết job trước');
      return router.userPair(e.target, before.thread_id, after.thread_id, before.detail);
    }
    if (e.action === 'file') {
      const before = e.before as ReturnType<ControlFiles['version']>, after = e.after as typeof before;
      if (files.version(e.target).hash !== after.hash || before.redacted) throw Error('Tệp đã đổi hoặc có dữ liệu bị ẩn');
      const id = Object.entries(files.paths).find(([, p]) => p === e.target)?.[0]; if (id && before.exists) files.validate(id, before.content);
      return {ledgerId: files.write(e.target, before.exists ? before.content : null, 'control undo ' + e.id)};
    }
    if (e.action === 'service') {
      const before = e.before as Awaited<ReturnType<ControlServices['status']>>, after = e.after as typeof before;
      return services.save(e.target, before.arguments, after.hash!);
    }
    throw Error('Thao tác bên ngoài đã gửi không thể thu hồi');
  }
  const bossRoleSchema = z.enum(['claude', 'codex', 'codex-desktop', 'codex-cli', 'gemini']);
  const codexTwinSchema = z.enum(['desktop', 'cli']);
  const matchVerifiedClient = (
    all: AgentRegistration[],
    selector: {
      bossRole?: BossRole;
      codexTwin?: CodexTwin;
      codexHome?: string;
      agentId?: string;
      sessionId?: string;
      identity?: string;
      projectPath?: string;
    },
  ): {target?: AgentRegistration; error?: string} => {
    const expectedRole = selector.bossRole;
    const expectedTwin = selector.codexTwin ?? (expectedRole ? bossRoleToCodexTwin(expectedRole) : undefined);
    let expectedHome: string | undefined;
    if (expectedTwin || selector.codexHome !== undefined) {
      const checked = validateCodexTwinHome(expectedTwin, selector.codexHome);
      if (!checked.ok) return {error: checked.detail};
      expectedHome = checked.home;
    }
    const wantProject = selector.projectPath ? resolve(selector.projectPath) : undefined;
    const candidates = all.filter(a => {
      if (selector.agentId && a.agentId !== selector.agentId) return false;
      if (selector.identity && (a.identity ?? 'global') !== selector.identity) return false;
      if (wantProject && resolve(a.projectPath) !== wantProject) return false;
      const cls = classifyRegistrationBossRole(a);
      if (!cls.ok) return false;
      if (expectedRole && cls.role !== expectedRole) return false;
      if (expectedTwin && cls.twin !== expectedTwin) return false;
      if (expectedHome && cls.home !== expectedHome) return false;
      if (selector.sessionId && cls.sessionId !== selector.sessionId) return false;
      return true;
    });
    if (candidates.length === 1) return {target: candidates[0]};
    if (candidates.length > 1) {
      const onlineOnly = candidates.filter(c => !('offline' in c && c.offline));
      if (onlineOnly.length === 1) return {target: onlineOnly[0]};
      return {error: `Mục tiêu không duy nhất (${candidates.length} phiên khớp); cần chọn chính xác Chat ID.`};
    }
    return {error: `Không tìm thấy phiên ${expectedRole ?? 'agent'} khớp điều kiện đã chọn.`};
  };

  // Live events can arrive in bursts. A missing login or a failed quota
  // provider must not launch a fresh subprocess on every dashboard read.
  const quotaAttempts = new Map<string, number>();
  function refreshDue(key: string, now: number) {
    if (now - (quotaAttempts.get(key) ?? 0) < 30_000) return false;
    quotaAttempts.set(key, now);
    return true;
  }

  get('/company', async () => {
    const state = company.readState();
    const allClients = await clients();
    const onlineRoles = new Set<string>();
    let chatgptOnline = false;
    for (const c of allClients) {
      if (('offline' in c && c.offline) || ('healthy' in c && c.healthy === false)) continue;
      if (c.agentId.startsWith('client-chatgpt-')) chatgptOnline = true;
      const cls = classifyRegistrationBossRole(c);
      if (cls.ok) onlineRoles.add(cls.role);
    }
    const homes = safeCodexHomes();
    const nowMs = Date.now();
    // Kick off non-blocking realtime quota refresh when cache is absent or older than 90s
    // (skip when options.quota is injected in unit tests so tests stay fast and isolated).
    if (!options.quota) {
      const binary = defaultCodexBinary();
      for (const h of [homes.desktop, homes.cli]) {
        const cached = cachedCodexLiveRateLimits(h);
        if ((!cached || nowMs - cached.at > 90_000) && refreshDue(h, nowMs)) {
          void codexLiveRateLimits(binary, 15_000, {home: h}).catch(() => null);
        }
      }
      const agyCache = readAgyUsageCache(join(runtime, 'antigravity-usage.json'));
      if ((!agyCache || nowMs - (agyCache.at ?? 0) > 300_000) && refreshDue('agy', nowMs)) {
        const agy = findAgyBinary();
        if (agy) void fetchAgyUsage(agy, runtime).catch(() => null);
      }
    }
    const desktopLive = cachedCodexLiveRateLimits(homes.desktop);
    const desktopReading = desktopLive ?? latestCodexRateReading(0, homes.desktop);
    const cliLive = cachedCodexLiveRateLimits(homes.cli);
    const cliReading = cliLive ?? latestCodexRateReading(0, homes.cli);
    const agyUsage = readAgyUsageCache(join(runtime, 'antigravity-usage.json'));
    const geminiGroup = agyUsage?.groups?.find(g => g.group === 'gemini' || /gemini/i.test(g.name));
    const gemini5h = geminiGroup?.buckets?.find(b => b.window === '5h');
    const gemini7d = geminiGroup?.buckets?.find(b => b.window === 'weekly');
    const claudeOutages = native.userAvailability().filter(({body}) => body.provider === 'claude');
    const claudeStatus = native.availabilityStatus().claude;
    const codexHomes = {
      desktop: {
        home: homes.desktop,
        accounts: savedCodexAccounts(homes.desktop).map(a => ({id: a.id, email: a.email, plan: a.plan, savedAt: a.savedAt})),
        reading: desktopReading,
      },
      cli: {
        home: homes.cli,
        accounts: savedCodexAccounts(homes.cli).map(a => ({id: a.id, email: a.email, plan: a.plan, savedAt: a.savedAt})),
        reading: cliReading,
      },
    };
    const buildBossQuota = (role: BossRole) => {
      if (role === 'codex' || role === 'codex-cli') {
        const live = role === 'codex' ? desktopLive : cliLive;
        const r = role === 'codex' ? desktopReading : cliReading;
        if (!r) return {source: 'none', stale: true, statusText: 'Chưa đọc được quota (đang làm mới…)'};
        const ageMs = Math.max(0, nowMs - r.at);
        return {
          source: live ? 'live' : 'rollout',
          stale: ageMs > (live ? 120_000 : 10 * 60_000),
          at: r.at,
          primaryUsed: r.primary,
          secondaryUsed: r.secondary,
          primaryResetsAt: r.primaryResetsAt,
          secondaryResetsAt: r.secondaryResetsAt,
          reached: r.reached,
        };
      }
      if (role === 'gemini') {
        if (geminiGroup && (gemini5h || gemini7d)) {
          return {
            source: 'agy',
            stale: agyUsage?.at ? nowMs - agyUsage.at > 15 * 60_000 : false,
            at: agyUsage?.at ?? null,
            primaryRemaining: gemini5h ? Math.round(gemini5h.remaining * 100) : null,
            secondaryRemaining: gemini7d ? Math.round(gemini7d.remaining * 100) : null,
            primaryResetsAt: gemini5h?.resetAt ?? null,
            secondaryResetsAt: gemini7d?.resetAt ?? null,
            reached: (gemini5h?.remaining ?? 1) <= 0 || (gemini7d?.remaining ?? 1) <= 0,
          };
        }
        return {source: 'availability', stale: false, statusText: 'Gemini Task sẵn sàng (web)'};
      }
      // Claude
      if (claudeOutages.length > 0) {
        const o = claudeOutages[0]!.body;
        return {
          source: 'availability',
          stale: false,
          at: o.reportedAt,
          primaryResetsAt: o.expiresAt,
          reached: o.reason === 'quota',
          statusText: `${o.reason === 'quota' ? 'Hết quota' : o.reason}${o.evidence ? ': ' + o.evidence.slice(0, 60) : ''}`,
        };
      }
      return {
        source: 'availability',
        stale: false,
        reached: claudeStatus?.reason === 'quota',
        ...(claudeStatus?.expiresAt ? {primaryResetsAt: claudeStatus.expiresAt} : {}),
        statusText: claudeStatus
          ? `${claudeStatus.reason === 'quota' ? 'Hết quota' : claudeStatus.reason}${claudeStatus.evidence ? ': ' + claudeStatus.evidence.slice(0, 60) : ''}`
          : state.resting.includes('claude')
            ? 'Đang nghỉ (resting) · Quota OK'
            : 'Quota OK · Sẵn sàng',
      };
    };
    const projects = [...new Set([...native.routes().map(r => r.project), ...Object.keys(state.projectChairs)])];
    const debug = company.recentDebug(20);
    const {liveAgents, liveActivity, activeProjects} = collectLiveOfficeState({
      home,
      runtimeDir: runtime,
      statePath,
      state,
      clients: allClients,
      debugEvents: debug,
      work: readLiveWork({home, runtimeDir: runtime}),
      identity: 'global',
    });
    return {
      owner: {name: 'Chủ tịch (User)', title: 'Chủ công ty · Người ra quyết định tối cao'},
      bosses: BOSS_PROFILES.map(b => ({
        ...b,
        codexTwin: bossRoleToCodexTwin(b.role),
        codexHome: b.role === 'codex' ? homes.desktop : b.role === 'codex-cli' ? homes.cli : undefined,
        quotaReading: b.role === 'codex' ? codexHomes.desktop.reading : b.role === 'codex-cli' ? codexHomes.cli.reading : undefined,
        quotaInfo: buildBossQuota(b.role),
        accountsCount: b.role === 'codex' ? codexHomes.desktop.accounts.length : b.role === 'codex-cli' ? codexHomes.cli.accounts.length : undefined,
        online: onlineRoles.has(b.role) || liveAgents.some(a => a.bossRole === b.role && a.online),
        resting: state.resting.includes(b.role),
        isDefaultChair: state.defaultChair.role === b.role,
      })),
      codexHomes,
      roster: readCompany(runtime),
      state,
      chatgptOnline,
      projects,
      activeProjects,
      debug,
      liveAgents,
      liveActivity,
      guide: AI_BLACKBOX_GUIDE,
    };
  });
  const reader = new ChatReader(home);
  const jobLine = (j: EmployeeJob) => ({id: j.id, who: j.who, state: j.state, at: j.startedAt, boss: j.boss, project: j.project,
    title: j.prompt.replace(/^\s*(?:@\w+\s+|\[[^\]]*\]\s*)*/, '').split('\n')[0]!.slice(0, 120)});
  /** Bridge messages between two chats, whichever connection each used. */
  const between = (mine: Set<string>, theirs: Set<string>) => {
    const path = join(runtime, 'registry', 'registry.sqlite');
    if (!mine.size || !theirs.size || !existsSync(path)) return [];
    const db = new DatabaseSync(path, {readOnly: true});
    try {
      const rows = db.prepare('SELECT payload_json FROM channel_messages WHERE created_at > ? ORDER BY created_at DESC LIMIT 2000')
        .all(Date.now() - 7 * 86_400_000) as Array<{payload_json: string}>;
      return rows.map(r => JSON.parse(r.payload_json) as ChannelMessage)
        .filter(m => [[mine, theirs], [theirs, mine]].some(([from, to]) => from!.has(m.fromAgentId) && to!.has(m.toAgentId ?? '')))
        .slice(0, 30).map(m => ({at: m.createdAt, me: mine.has(m.fromAgentId), from: m.fromAgentName, text: m.content}));
    } finally { db.close(); }
  };
  /** One boss's chat or one employee's job: who it works under, what they said to each other, what it is saying now. */
  get('/company/chat', async req => {
    const q = z.object({
      job: z.string().max(128).optional(), who: z.enum(['chatgpt', 'gemini-web', 'gemini-app', 'antigravity']).optional(),
      provider: z.enum(['claude', 'codex']).optional(), session: z.string().max(128).optional(), project: z.string().max(1024).optional(),
    }).parse(req.query);
    const jobs = readJobs(jobsDir(runtime));
    if (q.job || q.who) {
      const job = q.job ? jobs.find(j => j.id === q.job) : jobs.find(j => j.who === q.who);
      const thread = job ? jobs.filter(j => j.id === job.id || (j.who === job.who && j.boss === job.boss && !!job.chat && j.chat === job.chat)).slice(0, 10).reverse() : [];
      return {
        kind: 'employee', working: job?.state === 'working', state: job?.state, job: job?.id, who: job?.who ?? q.who, model: job?.model,
        chat: job?.chat, project: job?.project, boss: job?.boss ? {session: job.boss} : undefined, startedAt: job?.startedAt, updatedAt: job?.updatedAt,
        messages: thread.flatMap(j => [{at: j.startedAt, me: false, text: j.prompt},
          ...(j.state === 'working' ? [] : [{at: j.updatedAt, me: true, text: j.answer || 'Không có câu trả lời.'}])]),
        live: job ? [{at: job.updatedAt, kind: 'say', text: job.answer}] : [],
        jobs: jobs.filter(j => j.who === (job?.who ?? q.who)).slice(0, 20).map(jobLine),
      };
    }
    const {provider, session} = q;
    if (!provider || !session) throw Error('Thiếu phiên cần xem');
    const events = reader.events(provider, session);
    const working = readLiveWork({home, runtimeDir: runtime}).some(w => !w.jobId && w.sessionId === session);
    const chair = q.project ? chairOf(company.readState(), projectOf(q.project)) : undefined;
    const boss = chair?.id && chair.id !== session ? chair : undefined;
    const all = boss ? await clients() : [];
    const ids = (id: string) => new Set(all.filter(c => c.sessionContext?.sessionId === id).map(c => c.agentId));
    const sent = boss ? between(ids(session), ids(boss.id)) : [];
    const said = conversation(events ?? [], working).map(e => ({at: e.at, me: e.kind === 'say', from: e.from, text: e.text}));
    return {
      kind: 'boss', working, found: !!events, chat: session, project: q.project,
      boss: boss ? {role: boss.role, session: boss.id} : {role: 'owner'},
      messages: [...said, ...sent].sort((a, b) => a.at - b.at).slice(-40),
      live: currentTurn(events ?? []).slice(-120),
      jobs: jobs.filter(j => j.boss === session).slice(0, 20).map(jobLine),
    };
  });
  write('/company/chair', req => {
    const input = z.object({
      action: z.enum(['set', 'clear', 'rest', 'unrest']),
      role: bossRoleSchema,
      bossRole: bossRoleSchema.optional(),
      codexTwin: codexTwinSchema.optional(),
      codexHome: z.string().max(1024).optional(),
      agentId: z.string().max(256).optional(),
      sessionId: z.string().max(128).optional(),
      identity: z.string().max(128).optional(),
      id: z.string().max(128).optional(),
      project: z.string().max(512).optional(),
      projectPath: z.string().max(1024).optional(),
    }).parse(req.body);
    const role = normalizeBossRole(input.bossRole ?? input.role)!;
    if (input.bossRole && normalizeBossRole(input.bossRole) !== normalizeBossRole(input.role)) {
      throw Error('role và bossRole không khớp');
    }
    const expectedTwin = bossRoleToCodexTwin(role);
    if (expectedTwin && (input.codexTwin !== undefined || input.codexHome !== undefined)) {
      if (input.codexTwin && input.codexTwin !== expectedTwin) {
        throw Error(`codexTwin (${input.codexTwin}) không khớp vai trò ${role}`);
      }
      const checked = validateCodexTwinHome(expectedTwin, input.codexHome);
      if (!checked.ok) throw Error(checked.detail);
    }
    if (input.action === 'set') {
      const targetId = (input.sessionId ?? input.id ?? '').trim();
      const targetProject = (input.project ?? input.projectPath)?.trim();
      return {ok: true, state: company.setChair(role, targetId, targetProject)};
    }
    if (input.action === 'clear') return {ok: true, state: company.clearChair(input.project ?? '')};
    return {ok: true, state: company.setResting(role, input.action === 'rest')};
  });
  write('/company/claim-chair', async req => {
    const input = z.object({
      secret: text.max(128),
      role: bossRoleSchema,
      id: z.string().max(128).optional(),
      sessionId: z.string().max(128).optional(),
      project: z.string().max(512).optional(),
      projectPath: z.string().max(1024).optional(),
      restPrevious: z.boolean().optional(),
    }).parse(req.body);
    const role = normalizeBossRole(input.role)!;
    const targetId = (input.sessionId ?? input.id ?? '').trim();
    const targetProject = (input.project ?? input.projectPath)?.trim();
    const claimed = company.claimChair({
      secret: input.secret,
      role,
      id: targetId,
      project: targetProject,
      restPrevious: input.restPrevious,
    });
    let handoverSent = false;
    if (claimed.previousChair.id !== claimed.newChair.id || claimed.previousChair.role !== claimed.newChair.role) {
      const all = await clients();
      const oldTarget = all.find(a =>
        !('offline' in a && a.offline) &&
        a.sessionContext?.sessionId?.toLowerCase() === claimed.previousChair.id.toLowerCase(),
      );
      if (oldTarget) {
        await post({
          messageId: randomUUID(),
          conversationId: `chair-handover-${claimed.previousChair.id}`,
          fromAgentId: 'user-ui',
          fromAgentName: 'Chủ tịch (Chair Handover)',
          toAgentId: oldTarget.agentId,
          identity: oldTarget.identity ?? 'global',
          kind: 'chat',
          content: `[CHAIR HANDOVER] Quyền Chair${targetProject && targetProject !== 'all' ? ` (${targetProject})` : ''} đã bàn giao sang ${claimed.newChair.role} (${claimed.newChair.id}) bằng mã xác thực của Chủ tịch. Hãy chốt ngắn trạng thái hiện tại nếu cần rồi nghỉ.`,
          createdAt: Date.now(),
          requiresAck: false,
          expectsResponse: false,
        }).then(() => { handoverSent = true; }).catch(() => { /* best effort */ });
      }
    }
    return {ok: true, ...claimed, handoverSent};
  });
  write('/company/delegate', async req => {
    const input = z.object({
      project: text,
      task: text,
      topic: z.string().max(120).optional(),
      prefer: z.enum(['chatgpt', 'gemini-chat']).optional(),
      tools: z.array(z.enum(['@github', '@websearch', '@browser'])).optional(),
      newChat: z.boolean().optional(),
      dryRun: z.boolean().optional(),
    }).parse(req.body);
    const reqObj = {
      project: input.project,
      task: input.task,
      topic: input.topic,
      prefer: input.prefer as StaffProvider | undefined,
      tools: input.tools as AutoTool[] | undefined,
      newChat: input.newChat,
    };
    if (input.dryRun) return {ok: true, preview: company.planDelegation(reqObj)};
    const match = company.commitDelegation(reqObj);
    const prefix = match.tools.length ? `${match.tools[0]}\n` : '';
    const prompt = `${prefix}${input.task}\nTrả lời ngắn gọn, đúng trọng tâm.`;
    let dispatch: unknown = null;
    let dispatchError: string | null = null;
    if (match.slot.provider === 'chatgpt') {
      try {
        dispatch = await askChatGPT(registryUrl, 'company-gui', prompt, match.slot.thread, match.slot.chatUrl, input.project);
      } catch (e) {
        dispatchError = e instanceof Error ? e.message : String(e);
      }
    }
    return {ok: !dispatchError, match, dispatch, dispatchError};
  });
  write('/company/escalate', async req => {
    const input = z.object({
      from: bossRoleSchema,
      to: z.enum(['codex', 'codex-desktop', 'codex-cli', 'claude']),
      project: text,
      task: text,
      agentId: z.string().max(256).optional(),
      sessionId: z.string().max(128).optional(),
      identity: z.string().max(128).optional(),
      codexTwin: codexTwinSchema.optional(),
      codexHome: z.string().max(1024).optional(),
    }).parse(req.body);
    const fromRole = normalizeBossRole(input.from)!;
    const toRole = normalizeBossRole(input.to)!;
    const onlineClients = (await clients()).filter(a => !('offline' in a && a.offline));
    const resolvedTarget = matchVerifiedClient(onlineClients, {
      bossRole: toRole,
      codexTwin: input.codexTwin,
      codexHome: input.codexHome,
      agentId: input.agentId,
      sessionId: input.sessionId,
      identity: input.identity,
      projectPath: input.project,
    });
    company.logDebug('escalate', `${fromRole} → ${toRole}: ${input.task.slice(0, 120)}`, input.project);
    if (!resolvedTarget.target) {
      return {ok: false, error: resolvedTarget.error ?? `Không tìm thấy chat ${toRole} đang online trong ${input.project} để nhận escalate.`};
    }
    const target = resolvedTarget.target;
    const cls = classifyRegistrationBossRole(target);
    const message: ChannelMessage = {
      messageId: randomUUID(),
      conversationId: `escalate-${fromRole}-${toRole}`,
      fromAgentId: `company-${fromRole}`,
      fromAgentName: `Company (${fromRole})`,
      toAgentId: target.agentId,
      identity: target.identity ?? 'global',
      kind: 'chat',
      content: `[ESCALATE ${fromRole} → ${toRole}] (${input.project}) ${input.task}`,
      createdAt: Date.now(),
      requiresAck: true,
      expectsResponse: false,
      meta: cls.ok ? {
        bossRole: cls.role,
        ...(cls.twin ? {codexTwin: cls.twin} : {}),
        ...(cls.home ? {codexHome: cls.home} : {}),
      } : undefined,
    };
    await post(message);
    return {ok: true, toAgentId: target.agentId, messageId: message.messageId};
  });
  write('/company/wake-gemini', req => {
    const input = z.object({project: z.string().max(1024).optional(), message: z.string().max(200).optional()}).parse(req.body ?? {});
    const projectDir = input.project?.trim() ? resolve(input.project.trim()) : join(home, 'AgentBridge');
    const queued = requestGeminiWake(runtime, projectDir, input.message);
    return {ok: true, queued, wakeMessage: '@AgentBridge '};
  });
  write('/company/chat-agent', async req => {
    const input = z.object({
      provider: z.enum(['claude', 'codex', 'codex-desktop', 'codex-cli', 'gemini', 'chatgpt', 'gemini-chat']),
      bossRole: bossRoleSchema.optional(),
      codexTwin: codexTwinSchema.optional(),
      codexHome: z.string().max(1024).optional(),
      agentId: z.string().max(256).optional(),
      sessionId: z.string().max(128).optional(),
      identity: z.string().max(128).optional(),
      chatId: z.string().max(256).optional(),
      projectPath: z.string().max(1024).optional(),
      prompt: text,
    }).parse(req.body ?? {});
    if (input.provider === 'gemini') {
      return {ok: false, error: 'Gemini direct send unavailable: use a regular TASK with the exact Gemini chat.'};
    }
    const projDir = input.projectPath?.trim() ? resolve(input.projectPath.trim()) : join(home, 'AgentBridge');
    const normalizedRole = normalizeBossRole(input.bossRole ?? input.provider);
    if (normalizedRole === 'claude' || normalizedRole === 'codex' || normalizedRole === 'codex-cli') {
      const all = await clients();
      const cid = (input.sessionId ?? input.chatId ?? '').trim();
      const resolvedTarget = matchVerifiedClient(all, {
        bossRole: normalizedRole,
        codexTwin: input.codexTwin,
        codexHome: input.codexHome,
        agentId: input.agentId,
        sessionId: cid && !cid.startsWith('client-') ? cid : undefined,
        identity: input.identity,
        projectPath: input.projectPath?.trim() ? projDir : undefined,
      });
      if (!resolvedTarget.target) {
        return {ok: false, error: resolvedTarget.error ?? `Không tìm thấy phiên ${normalizedRole} (${cid || projDir}) trong registry.`};
      }
      const target = resolvedTarget.target;
      const cls = classifyRegistrationBossRole(target);
      const message: ChannelMessage = {
        messageId: randomUUID(),
        conversationId: `owner-chat-${target.agentId}`,
        fromAgentId: 'user-ui',
        fromAgentName: 'Chủ tịch (Owner)',
        toAgentId: target.agentId,
        identity: target.identity ?? 'global',
        kind: 'chat',
        content: input.prompt,
        createdAt: Date.now(),
        requiresAck: true,
        expectsResponse: false,
        meta: cls.ok ? {
          bossRole: cls.role,
          ...(cls.twin ? {codexTwin: cls.twin} : {}),
          ...(cls.home ? {codexHome: cls.home} : {}),
        } : undefined,
      };
      await post(message);
      return {ok: true, detail: `Đã gửi trực tiếp tới ${normalizedRole.toUpperCase()} (${cid || target.agentId}).`};
    }
    if (input.provider === 'chatgpt') {
      const raw = (input.chatId ?? '').replace(/\s*\([^)]*\)\s*$/, '').trim();
      const thread = raw && !raw.startsWith('client-chatgpt-') ? raw.replace(/^gpt-/, '') : (projDir.split('/').pop() || 'owner-chat');
      const ids = await askChatGPT(registryUrl, 'owner-ui', buildPrompt(enrichPromptWithAutoTool(input.prompt)), thread, undefined, projDir);
      return {ok: true, conversationId: ids.conversationId, messageId: ids.messageId, detail: `Đã gửi tới ChatGPT (${ids.conversationId}).`};
    }
    const rawGem = (input.chatId ?? '').replace(/\s*\([^)]*\)\s*$/, '').trim();
    const gIds = await askGeminiChat({prompt: buildPrompt(input.prompt), thread: rawGem || 'owner-chat', project: projDir}, runtime);
    return {ok: true, conversationId: gIds.conversationId, messageId: gIds.messageId, detail: `Đã gửi tới Gemini Chat (${gIds.model}).`};
  });
  api.use((error: unknown, _req: Request, res: Response, _next: express.NextFunction) => fail(res, error));
  app.use('/api/control', api);
  // Black-box localhost HTTP API for employees/scripts/agents to wake Gemini without CSRF session cookies.
  app.post('/api/company/wake-gemini', express.json({limit: '64kb'}), (req: Request, res: Response) => {
    try {
      const input = z.object({project: z.string().max(1024).optional(), message: z.string().max(200).optional()}).parse(req.body ?? {});
      const projectDir = input.project?.trim() ? resolve(input.project.trim()) : join(home, 'AgentBridge');
      const queued = requestGeminiWake(runtime, projectDir, input.message);
      res.json(publicValue({ok: true, queued, wakeMessage: '@AgentBridge '}));
    } catch (e) { fail(res, e); }
  });
  return {close() { if (!options.native) native.close(); if (!options.jobs) jobs.close(); if (!options.router) router.close(); }, files, journal};
}
