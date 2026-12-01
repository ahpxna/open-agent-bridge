import express, {type Express, type Request, type Response} from 'express';
import {AsyncLocalStorage} from 'node:async_hooks';
import {homedir} from 'node:os';
import {join, resolve} from 'node:path';
import {existsSync, readFileSync, realpathSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {NativeWorkflow, USER_UI, digest, type Plan, type Change, type NativeRoute} from '../gemini-web/native-workflow.js';
import {GeminiWebStore} from '../gemini-web/store.js';
import {SessionRouter, classifyRegistrationBossRole, localThreads} from '../gemini-web/session-router.js';
import {BOSS_ROLES, BOSS_ROLE_ALIASES, bossRoleToCodexTwin, bossDisplayName, normalizeBossRole} from '../gemini-web/boss-roles.js';
import {configuredCodexHomes, twinHome, type CodexTwin} from '../gemini-web/codex-twins.js';
import {takeOver, giveBack} from '../gemini-web/takeover.js';
import {buildWorkerStatus} from '../gemini-web/worker-status.js';
import {AI_BLACKBOX_GUIDE, BOSS_PROFILES, CompanyRouter, enrichPromptWithAutoTool, type AutoTool, type BossRole, type StaffProvider} from '../gemini-web/company-router.js';
import {collectLiveOfficeState} from '../gemini-web/company-activity.js';
import {requestGeminiWake} from '../gemini-web/gemini-web-wake.js';
import {normalizeBossId, readCompany} from '../gemini-web/company-roster.js';
import {askChatGPT, buildPrompt} from '../client/chatgpt-ask.js';
import {askGeminiChat} from '../client/gemini-chat-ask.js';
import {savedCodexAccounts, codexAccountQuotas} from '../gemini-web/codex-accounts.js';
import {latestCodexRateReading, codexLiveRateLimits} from '../gemini-web/codex-quota.js';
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
}
const text = z.string().trim().min(1).max(4000);
type ScopedRpcContext = {codexTwin: CodexTwin; codexHome: string};
type CodexRpcContext = {codexTwin?: CodexTwin; codexHome?: string};
type ContextThreadApi = {
  read(id: string, context?: CodexRpcContext): Promise<{id: string; cwd: string}>;
  create(cwd: string, context?: CodexRpcContext): Promise<string>;
  name(id: string, title: string, context?: CodexRpcContext): Promise<void>;
};
const jsonEqual = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export function mountControlApi(app: Express, options: ControlOptions = {}) {
  const home = options.home ?? homedir(), runtime = options.runtime ?? join(home, 'AgentBridge/runtime');
  const source = options.source ?? join(home, 'AgentBridge/source'), statePath = options.statePath ?? process.env.OAB_GEMINI_STATE ?? join(runtime, 'gemini-web.sqlite');
  const codexEnv = options.home ? {...process.env, CODEX_HOME: join(home, '.codex'), OAB_CODEX_CLI_HOME: join(home, '.codex-cli')} : process.env;
  const native = options.native ?? new NativeWorkflow(statePath + '.native.sqlite', Date.now, join(runtime, 'codex-policy.json'), twinHome('desktop', codexEnv), twinHome('cli', codexEnv));
  const jobs = options.jobs ?? new GeminiWebStore(statePath);
  let router: SessionRouter;
  const rpcContexts = new AsyncLocalStorage<ScopedRpcContext>();
  const files = new ControlFiles(home, runtime, source, join(runtime, 'edit-history'), options.profilePath,
    () => native.userPlans().flatMap(p => p.paths.map(path => resolve(native.planRoot(p), path))));
  const journal = new ControlJournal(join(runtime, 'control-history.jsonl'));
  const company = new CompanyRouter(runtime);
  const services = new ControlServices(home, runtime, files.ledger, options.exec, options.schedule);
  const registryUrl = options.registryUrl ?? 'http://localhost:4999', registry = new RegistryClient(registryUrl), transport = new ChannelTransport({registryUrl});
  const clients = options.clients ?? (async () => {
    const [live, offline] = await Promise.all([registry.listAgents(), registry.listOfflineClients()]);
    return [...live, ...offline.filter(c => !live.some(a => a.agentId === c.agentId))];
  });
  const post = options.post ?? ((message: ChannelMessage) => transport.postChannelMessage(message));
  const bossRole = z.enum(BOSS_ROLE_ALIASES).transform(value => normalizeBossRole(value)!);
  const bindingFields = {identity: text.optional(), projectPath: text.optional(), agentId: text.optional(), sessionId: text.optional(),
    codexTwin: z.enum(['desktop', 'cli']).optional(), codexHome: z.never().optional()};
  type Binding = {identity?: string; projectPath?: string; agentId?: string; sessionId?: string; codexTwin?: CodexTwin; id?: string; project?: string};
  const connection = (a: AgentRegistration) => 'offline' in a && a.offline === true ? 'offline' :
    'healthy' in a && a.healthy !== true ? 'unknown' : 'online';
  const classify = (a: AgentRegistration) => classifyRegistrationBossRole(a, {env: codexEnv});
  const bindingView = (a: AgentRegistration) => {
    const result = classify(a);
    return result.ok ? {bossRole: result.role, provider: result.provider, codexTwin: result.twin, codexHome: result.home,
      id: a.agentId, agentId: a.agentId, sessionId: result.sessionId, identity: a.identity ?? 'global', projectPath: a.projectPath,
      status: connection(a), online: connection(a) === 'online', busy: null} : undefined;
  };
  const samePath = (left: string | undefined, right: string | undefined) => {
    if (!left || !right) return left === right;
    try { return realpathSync(left) === realpathSync(right); }
    catch { return resolve(left) === resolve(right); }
  };
  function checkedProject(input: Binding) {
    if (input.project && input.projectPath && !samePath(input.project, input.projectPath)) throw Error('Project selectors disagree');
    return input.projectPath ?? input.project;
  }
  function checkTwin(role: BossRole, input: Binding) {
    if (input.codexTwin !== undefined && input.codexTwin !== bossRoleToCodexTwin(role)) throw Error('Codex twin does not match boss role');
  }
  async function selectBoss(role: BossRole, input: Binding) {
    checkTwin(role, input);
    const path = checkedProject(input), identity = input.identity ?? 'global';
    if (!path && !input.id && !input.agentId && !input.sessionId) throw Error('An exact project or chat ID is required');
    const matches = (await clients()).flatMap(a => {
      const b = bindingView(a);
      return b && b.bossRole === role && b.identity === identity && (!path || samePath(b.projectPath, path)) &&
        (!input.id || b.agentId === input.id || b.sessionId === input.id) &&
        (!input.agentId || b.agentId === input.agentId) && (!input.sessionId || b.sessionId === input.sessionId) ? [{a, b}] : [];
    });
    if (matches.length !== 1) throw Error(matches.length ? 'Ambiguous boss binding; specify exact agent ID, project and identity' : 'No verified boss binding matches the request');
    return matches[0]!;
  }
  function selectGemini(input: Binding) {
    checkTwin('gemini', input);
    const path = checkedProject(input);
    if (!path || (input.identity ?? 'global') !== 'global') throw Error('Gemini requires an exact globally scoped project chat binding');
    const chair = company.readState().projectChairs[path];
    const roster = readCompany(runtime);
    const ids = [chair?.role === 'gemini' ? chair.id : undefined, Object.hasOwn(roster.projects, path) ? roster.projects[path].gemini : undefined]
      .filter((id): id is string => !!id).map(id => normalizeBossId('gemini', id));
    const unique = [...new Set(ids)];
    if (unique.length !== 1 || [input.id, input.agentId, input.sessionId].some(id => id && normalizeBossId('gemini', id) !== unique[0])) throw Error('No unique verified Gemini project chat binding');
    // Gemini's exact chat ID is display metadata, not a registry agent ID or a send endpoint.
    return {id: unique[0]!, agentId: unique[0]!, chatId: unique[0]!, bossRole: 'gemini' as const,
      provider: 'gemini' as const, sessionId: unique[0]!, projectPath: path, identity: 'global',
      online: false, status: 'unknown' as const, busy: null};
  }
  const accountView = (codexHome: string) => savedCodexAccounts(codexHome).map(a => ({id: a.id, email: a.email, plan: a.plan, savedAt: a.savedAt}));
  async function verifiedThreadContext(id: string): Promise<ScopedRpcContext> {
    const matches = (await clients()).flatMap(a => {
      const b = bindingView(a);
      return b?.provider === 'codex' && b.sessionId === id && b.codexTwin && b.codexHome ? [b] : [];
    });
    if (matches.length !== 1) throw Error(matches.length ? 'Thread ID is registered to multiple Codex bindings; specify an exact twin'
      : 'No verified Codex registration owns this thread ID');
    return {codexTwin: matches[0]!.codexTwin!, codexHome: matches[0]!.codexHome!};
  }
  function completeRpcContext(context?: CodexRpcContext): ScopedRpcContext | undefined {
    if (!context || (!context.codexTwin && !context.codexHome)) return undefined;
    if (!context.codexTwin || !context.codexHome) throw Error('Codex RPC requires both verified twin and home');
    return {codexTwin: context.codexTwin, codexHome: context.codexHome};
  }
  const threadApi = localThreads() as ContextThreadApi;
  const contextualThreadApi: ContextThreadApi = {
    read: async (id, context) => threadApi.read(id, completeRpcContext(context) ?? rpcContexts.getStore() ?? await verifiedThreadContext(id)),
    create: async (cwd, context) => {
      const selected = completeRpcContext(context) ?? rpcContexts.getStore();
      if (!selected) throw Error('Codex thread creation requires an explicit verified twin/home context');
      return threadApi.create(cwd, selected);
    },
    name: async (id, title, context) => threadApi.name(id, title, completeRpcContext(context) ?? rpcContexts.getStore() ?? await verifiedThreadContext(id)),
  };
  router = options.router ?? new SessionRouter(statePath + '.routes.sqlite', contextualThreadApi);
  const twinSelection = z.object({role: bossRole.optional(), bossRole: bossRole.optional(), codexTwin: z.enum(['desktop', 'cli']).optional(), codexHome: z.never().optional()});
  function selectedTwin(raw: unknown): CodexTwin {
    const input = twinSelection.parse(raw);
    const role = input.bossRole ?? input.role;
    if (input.bossRole && input.role && input.bossRole !== input.role) throw Error('Boss role selectors disagree');
    const twin = role ? bossRoleToCodexTwin(role) : undefined;
    if (role && !twin || twin && input.codexTwin && twin !== input.codexTwin) throw Error('Invalid Codex twin selection');
    return twin ?? input.codexTwin ?? 'desktop';
  }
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

  get('/workers', async req => {
    const selected = selectedTwin(req.query), homes = configuredCodexHomes(codexEnv);
    const all = await clients(), bindings = all.flatMap(a => {const b = bindingView(a); return b ? [b] : [];});
    const codexTwins = Object.fromEntries((['desktop', 'cli'] as const).map(twin => {
      const role = twin === 'desktop' ? 'codex' : 'codex-cli';
      const sessions = bindings.filter(b => b.bossRole === role);
      const status = sessions.some(b => b.online) ? 'online' : sessions.some(b => b.status === 'unknown') || !sessions.length ? 'unknown' : 'offline';
      return [twin, {bossRole: role, provider: 'codex', codexTwin: twin, codexHome: homes[twin], status,
        online: status === 'online', busy: null, sessions, accounts: accountView(homes[twin]), reading: latestCodexRateReading(0, homes[twin])}];
    }));
    return {routes: native.routes(), status: buildWorkerStatus(native.availabilityStatus()),
      clients: all.filter(a => a.sessionContext && ['claude','codex'].includes(a.sessionContext.provider)).map(a => ({agentId:a.agentId, name:a.name, projectPath:a.projectPath, status: 'unknown', online: false, ...bindingView(a)})),
      outages: native.userAvailability().map(({key, body}) => ({key, ...body, login: undefined})),
      holds: jobs.holds(), codexTwin: selected, codexAccounts: accountView(homes[selected]),
      codexReading: latestCodexRateReading(0, homes[selected]), codexTwins, antigravity: readAgyUsageCache(join(runtime, 'antigravity-usage.json'))};
  });
  write('/workers/availability', async req => {
    const input = z.object({...bindingFields, project: text, provider: z.enum(['gemini', 'codex', 'codex-desktop', 'codex-cli', 'claude', 'antigravity']), bossRole: bossRole.optional(), action: z.enum(['report', 'clear']), reason: z.enum(['quota', 'tools', 'login', 'permission']).optional(), evidence: text.max(2000), expiresAt: z.number().int().optional()}).parse(req.body);
    const providerRole = normalizeBossRole(input.provider);
    const role = input.bossRole ?? (input.provider === 'codex' && input.codexTwin === 'cli' ? 'codex-cli' : providerRole);
    if (input.bossRole && input.bossRole !== providerRole && !(input.provider === 'codex' && input.bossRole === 'codex-cli')) throw Error('Provider and boss role disagree');
    const worker = role ?? 'antigravity';
    if (role) checkTwin(role, input);
    else if (input.codexTwin) throw Error('Codex twin requires a Codex provider');
    if (!samePath(checkedProject(input), input.project)) throw Error('Project selectors disagree');
    const path = project(input.project);
    const explicit = !!(input.agentId || input.sessionId);
    let a: AgentRegistration | undefined;
    if (worker === 'codex' || worker === 'codex-cli' || worker === 'claude') {
      a = (await selectBoss(worker, {...input, project: path})).a;
    } else if (explicit) {
      const matches = (await clients()).filter(a => a.projectPath === path && (a.identity ?? 'global') === (input.identity ?? 'global') &&
        !!a.sessionContext && (!input.agentId || a.agentId === input.agentId) && (!input.sessionId || a.sessionContext.sessionId === input.sessionId));
      if (matches.length === 1) a = matches[0];
    } else if (!input.identity || input.identity === 'global') a = actor(path);
    if (!a || (!explicit && input.action === 'report' && input.reason !== 'quota' && worker !== 'codex' && worker !== 'codex-cli' && worker !== 'claude')) throw Error('Chọn chat cụ thể cho sự cố công cụ, đăng nhập hoặc quyền');
    if (input.action === 'report' && !input.reason) throw Error('Cần lý do');
    const before = native.userAvailabilitySnapshot();
    return journal.run('availability', worker, before, true, () => input.action === 'report'
      ? native.reportUnavailable(a, worker, input.reason!, input.evidence, input.expiresAt)
      : native.clearUnavailable(a, worker, input.evidence), () => native.userAvailabilitySnapshot());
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
  write('/workers/quota', req => {
    const twin = selectedTwin(req.body ?? {}), homes = configuredCodexHomes(codexEnv);
    return journal.run('quota', 'workers', readAgyUsageCache(join(runtime, 'antigravity-usage.json')), false, async () => {
      if (options.quota) {
        if (twin !== 'desktop') throw Error('Injected quota reader does not accept a Codex twin');
        return options.quota();
      }
      const binary = process.env.OAB_CODEX_BINARY ?? 'codex', agy = findAgyBinary();
      const [codex, accounts, antigravity] = await Promise.all([codexLiveRateLimits(binary, 20_000, {home: homes[twin]}), codexAccountQuotas(binary, homes[twin]), agy ? fetchAgyUsage(agy, runtime) : null]);
      return {codex, accounts, antigravity, codexTwin: twin, codexHome: homes[twin]};
    }, () => readAgyUsageCache(join(runtime, 'antigravity-usage.json')));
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
    confirm(req);
    const input = z.object({...bindingFields, role: bossRole.optional(), bossRole: bossRole.optional(),
      key: text, threadId: z.string().uuid(), expectedThread: z.string().uuid()}).parse(req.body);
    const before = router.list().find(r => r.source_key === input.key); if (!before) throw Error('Không có cặp chat');
    if (input.role && input.bossRole && input.role !== input.bossRole) throw Error('Boss role selectors disagree');
    if (before.thread_id !== input.expectedThread) throw Error('Cặp chat đã đổi; tải lại');
    if (input.sessionId && input.sessionId !== input.threadId) throw Error('Session ID must equal the selected thread ID');
    if (input.projectPath && !samePath(input.projectPath, before.cwd)) throw Error('Selected project does not match the paired Claude route');
    const role = input.bossRole ?? input.role ?? (input.codexTwin === 'cli' ? 'codex-cli' : input.codexTwin === 'desktop' ? 'codex' : undefined);
    if (role !== 'codex' && role !== 'codex-cli') throw Error('Pairing requires an explicit Codex Desktop or CLI role');
    const {b: binding} = await selectBoss(role, {...input, identity: input.identity ?? 'global',
      projectPath: before.cwd, sessionId: input.threadId});
    if (!binding.codexTwin || !binding.codexHome) throw Error('Selected Codex binding has no verified RPC home');
    const priorRpcContext = await verifiedThreadContext(before.thread_id);
    const selectedRpcContext = {codexTwin: binding.codexTwin, codexHome: binding.codexHome};
    const snapshot = {...before, previousRpcContext: priorRpcContext,
      selectedBinding: {bossRole: binding.bossRole, identity: binding.identity, projectPath: binding.projectPath,
        agentId: binding.agentId, sessionId: binding.sessionId, codexTwin: binding.codexTwin, codexHome: binding.codexHome}};
    if (native.userPlans().some(p => p.claude.sessionContext?.sessionId === before.source_id && p.jobId)) throw Error('Job ghim cặp chat; cần giải quyết job trước');
    return journal.run('pair', input.key, snapshot, true,
      () => rpcContexts.run(selectedRpcContext, () => router.userPair(input.key, input.threadId, input.expectedThread)),
      () => router.list().find(r => r.source_key === input.key));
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
      const before = e.before as {thread_id: string; source_id: string; detail: string | null; previousRpcContext?: ScopedRpcContext};
      const after = e.after as {thread_id: string};
      if (!jsonEqual(router.list().find(r => r.source_key === e.target), after)) throw Error('Cặp chat đã đổi');
      if (native.userPlans().some(p => p.claude.sessionContext?.sessionId === before.source_id && p.jobId)) throw Error('Job ghim cặp chat; cần giải quyết job trước');
      const context = before.previousRpcContext ?? await verifiedThreadContext(before.thread_id);
      return rpcContexts.run(context, () => router.userPair(e.target, before.thread_id, after.thread_id, before.detail));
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
  get('/company', async () => {
    const state = company.readState();
    const allClients = await clients();
    const onlineProviders = new Set<string>(allClients.filter(c => connection(c) === 'online').map(c => c.sessionContext?.provider ?? (c.agentId.startsWith('client-chatgpt-') ? 'chatgpt' : '')));
    const bindings = allClients.flatMap(a => {const b = bindingView(a); return b ? [{a, b}] : [];});
    const roster = readCompany(runtime);
    const geminiProjects = [...new Set([...Object.keys(roster.projects), ...Object.keys(state.projectChairs)])];
    const geminiBindings = geminiProjects.flatMap(project => {
      try {return [selectGemini({project})];} catch {return [];}
    });
    const projects = [...new Set([...native.routes().map(r => r.project), ...Object.keys(state.projectChairs)])];
    const debug = company.recentDebug(20);
    const officeState = {...state, projectChairs: {...state.projectChairs}};
    for (const [path, roles] of Object.entries(roster.projects)) {
      if (roles.gemini && !officeState.projectChairs[path]) {
        officeState.projectChairs[path] = {role: 'gemini', id: normalizeBossId('gemini', roles.gemini)};
      }
    }
    const {liveAgents, liveActivity, activeProjects} = collectLiveOfficeState({
      home, runtimeDir: runtime, state: officeState, clients: allClients, debugEvents: debug, identity: 'global',
    } as Parameters<typeof collectLiveOfficeState>[0] & {identity?: string});
    const homes = configuredCodexHomes(codexEnv);
    type OfficeAgent = (typeof liveAgents)[number] & {
      bossRole?: BossRole; codexTwin?: CodexTwin; codexHome?: string; identity?: string;
      sessionId?: string; agentId?: string; status?: string;
    };
    const officeAgents = liveAgents as unknown as OfficeAgent[];
    const enrichedLiveAgents = officeAgents.map(agent => {
      const registered = bindings.filter(({a,b}) => agent.kind === 'boss' && agent.provider === b.provider &&
        agent.identity === b.identity && samePath(agent.projectPath, b.projectPath) && agent.agentId === a.agentId &&
        agent.sessionId === b.sessionId && agent.bossRole === b.bossRole && agent.codexTwin === b.codexTwin &&
        agent.codexHome === b.codexHome);
      if (registered.length === 1) {
        const {a,b} = registered[0]!;
        const isChair = state.projectChairs[b.projectPath]?.role === b.bossRole &&
          state.projectChairs[b.projectPath]?.id === b.sessionId && b.identity === 'global' &&
          bindings.filter(x => x.b.bossRole === b.bossRole && samePath(x.b.projectPath, b.projectPath) &&
            x.b.identity === b.identity && x.b.sessionId === b.sessionId).length === 1;
        return {...agent, name: bossDisplayName(b.bossRole), provider: b.provider, bossRole: b.bossRole,
          codexTwin: b.codexTwin, codexHome: b.codexHome, identity: b.identity, agentId: a.agentId,
          sessionId: b.sessionId, chatId: b.sessionId, status: b.status, online: b.online,
          roleLabel: state.resting.includes(b.bossRole) ? 'Nghỉ' : isChair ? 'CHAIR' : 'Boss',
          resting: state.resting.includes(b.bossRole), busy: null, currentTask: a.sessionContext?.title ?? agent.currentTask};
      }
      const gemini = geminiBindings.filter(b => agent.kind === 'boss' && agent.provider === 'gemini' &&
        agent.bossRole === 'gemini' && agent.identity === b.identity && samePath(agent.projectPath, b.projectPath) &&
        agent.chatId === b.sessionId);
      if (gemini.length === 1) {
        const b = gemini[0]!;
        return {...agent, id: agent.id, name: 'Gemini', provider: 'gemini', bossRole: 'gemini' as const,
          identity: b.identity, agentId: b.agentId, sessionId: b.sessionId, chatId: b.chatId,
          status: 'unknown', online: false, roleLabel: 'CHAIR', resting: state.resting.includes('gemini'),
          busy: null, currentTask: 'Exact Gemini chat binding; headless wake only'};
      }
      // Keep collector IDs and its honest unresolved/offline placeholders untouched.
      return agent;
    });
    return {
      owner: {name: 'Chủ tịch (User)', title: 'Chủ công ty · Người ra quyết định tối cao'},
      bosses: BOSS_ROLES.map(role => {
        const profile = BOSS_PROFILES.find(b => b.role === role) ?? BOSS_PROFILES.find(b => b.role === 'codex')!;
        const sessions = role === 'gemini' ? geminiBindings : bindings.filter(({b}) => b.bossRole === role).map(({b}) => b);
        const status = sessions.some(b => b.online) ? 'online' : sessions.some(b => b.status === 'unknown') || !sessions.length ? 'unknown' : 'offline';
        return {...profile, role, bossRole: role, name: bossDisplayName(role), provider: role === 'codex-cli' ? 'codex' : role,
          codexTwin: bossRoleToCodexTwin(role), codexHome: role === 'codex' ? homes.desktop : role === 'codex-cli' ? homes.cli : undefined,
          sessions, status, online: status === 'online', busy: null,
          resting: state.resting.includes(role), isDefaultChair: state.defaultChair.role === role};
      }),
      state,
      chatgptOnline: onlineProviders.has('chatgpt'),
      projects,
      activeProjects,
      debug,
      liveAgents: enrichedLiveAgents,
      liveActivity,
      guide: AI_BLACKBOX_GUIDE,
    };
  });
  write('/company/chair', async req => {
    const input = z.object({...bindingFields, action: z.enum(['set', 'rest', 'unrest']), role: bossRole.optional(), bossRole: bossRole.optional(), id: text.optional(), project: text.optional()}).parse(req.body);
    const role = input.bossRole ?? input.role;
    if (!role || input.role && input.bossRole && input.role !== input.bossRole) throw Error('A single canonical boss role is required');
    checkTwin(role, input);
    const scope = checkedProject(input);
    if (input.action !== 'set') {
      if (scope || input.id || input.agentId || input.sessionId || input.identity) throw Error('Rest/unrest is role-wide; scoped resting is not supported');
      return {ok: true, state: company.setResting(role, input.action === 'rest')};
    }
    if (input.identity && input.identity !== 'global') throw Error('Company chair storage cannot persist a non-global identity');
    const global = !scope || scope === 'all';
    const selectors = {...input, project: global ? undefined : scope, projectPath: undefined};
    const target = role === 'gemini' ? selectGemini(selectors) : (await selectBoss(role, selectors)).b;
    if (global && Object.keys(company.readState().projectChairs).some(path => path !== target.projectPath)) {
      throw Error('Global chair would overwrite another project binding; set the chair per project');
    }
    return {ok: true, state: company.setChair(role, target.sessionId, global ? undefined : target.projectPath), target};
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
    const prompt = `${prefix}[Project: ${input.project}] ${input.task}\nTrả lời ngắn gọn, đúng trọng tâm.`;
    let dispatch: unknown = null;
    let dispatchError: string | null = null;
    if (match.slot.provider === 'chatgpt') {
      try {
        dispatch = await askChatGPT(registryUrl, 'company-gui', prompt, match.slot.thread, match.slot.chatUrl);
      } catch (e) {
        dispatchError = e instanceof Error ? e.message : String(e);
      }
    }
    return {ok: !dispatchError, match, dispatch, dispatchError};
  });
  write('/company/escalate', async req => {
    const input = z.object({...bindingFields, from: bossRole, to: bossRole, project: text, task: text, id: text.optional()}).parse(req.body);
    if (input.to === 'gemini') throw Error('Gemini escalation requires an exact Gemini dispatch API');
    const {a: target, b: binding} = await selectBoss(input.to, input);
    if (!binding.online) throw Error('Target is not verified online');
    company.logDebug('escalate', `${input.from} → ${input.to}: ${input.task.slice(0, 120)}`, input.project);
    const message: ChannelMessage = {
      messageId: randomUUID(),
      conversationId: `escalate-${input.from}-${input.to}-${target.agentId}`,
      fromAgentId: `company-${input.from}`,
      fromAgentName: `Company (${input.from})`,
      toAgentId: target.agentId,
      identity: binding.identity,
      meta: {targetSession: binding.sessionId, bossRole: binding.bossRole, codexTwin: binding.codexTwin, codexHome: binding.codexHome, projectPath: binding.projectPath},
      kind: 'chat',
      content: `[ESCALATE ${input.from} → ${input.to}] (${input.project}) ${input.task}`,
      createdAt: Date.now(),
      requiresAck: true,
      expectsResponse: false,
    };
    const receipt = await post(message);
    return {ok: true, toAgentId: target.agentId, messageId: message.messageId, target: binding, receipt};
  });
  write('/company/wake-gemini', req => {
    const input = z.object({project: z.string().max(1024).optional(), message: z.string().max(200).optional()}).parse(req.body ?? {});
    const projectDir = input.project?.trim() ? resolve(input.project.trim()) : join(home, 'AgentBridge');
    const queued = requestGeminiWake(runtime, projectDir, input.message);
    return {ok: true, queued, wakeMessage: '@AgentBridge '};
  });
  write('/company/chat-agent', async req => {
    const input = z.object({
      ...bindingFields,
      provider: z.enum(['claude', 'codex', 'codex-desktop', 'codex-cli', 'gemini', 'chatgpt', 'gemini-chat']),
      bossRole: bossRole.optional(),
      chatId: text.optional(),
      prompt: text,
    }).parse(req.body ?? {});
    const providerRole = normalizeBossRole(input.provider);
    const role = input.bossRole ?? (input.provider === 'codex' && input.codexTwin === 'cli' ? 'codex-cli' : providerRole);
    if (input.bossRole && input.bossRole !== providerRole && !(input.provider === 'codex' && input.bossRole === 'codex-cli')) throw Error('Provider and boss role disagree');
    if (!role && (input.codexTwin || input.agentId || input.sessionId || input.identity)) throw Error('Boss binding selectors require a boss provider');
    const projDir = input.projectPath ?? join(home, 'AgentBridge');
    if (role && role !== 'gemini') {
      const {a: target, b: binding} = await selectBoss(role, {...input, id: input.chatId});
      if (!binding.online) throw Error('Target is not verified online');
      const message: ChannelMessage = {
        messageId: randomUUID(),
        conversationId: `owner-chat-${target.agentId}`,
        fromAgentId: 'user-ui',
        fromAgentName: 'Chủ tịch (Owner)',
        toAgentId: target.agentId,
        identity: binding.identity,
        meta: {targetSession: binding.sessionId, bossRole: binding.bossRole, codexTwin: binding.codexTwin, codexHome: binding.codexHome, projectPath: binding.projectPath},
        kind: 'chat',
        content: input.prompt,
        createdAt: Date.now(),
        requiresAck: true,
        expectsResponse: false,
      };
      const receipt = await post(message);
      return {ok: true, target: binding, receipt, detail: `Submitted to registry for ${bossDisplayName(role)} (${binding.sessionId}); delivery is not confirmed.`};
    }
    if (role === 'gemini') {
      const target = selectGemini({...input, id: input.chatId});
      // The existing wake API resolves its own target and cannot accept the verified ID.
      // Do not append a task or enqueue a wake against a possibly different chat.
      throw Error(`Exact Gemini dispatch unavailable for ${target.sessionId}; use a wake API accepting the verified binding`);
    }
    if (input.provider === 'chatgpt') {
      const raw = (input.chatId ?? '').replace(/\s*\([^)]*\)\s*$/, '').trim();
      const thread = raw && !raw.startsWith('client-chatgpt-') ? raw.replace(/^gpt-/, '') : (projDir.split('/').pop() || 'owner-chat');
      const ids = await askChatGPT(registryUrl, 'owner-ui', buildPrompt(enrichPromptWithAutoTool(input.prompt)), thread);
      return {ok: true, conversationId: ids.conversationId, messageId: ids.messageId, detail: `Đã gửi tới ChatGPT (${ids.conversationId}).`};
    }
    const rawGem = (input.chatId ?? '').replace(/\s*\([^)]*\)\s*$/, '').trim();
    const gIds = await askGeminiChat({prompt: buildPrompt(input.prompt), thread: rawGem || 'owner-chat'}, runtime);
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
