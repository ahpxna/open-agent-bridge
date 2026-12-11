import {createHash} from 'node:crypto';
import {existsSync, readFileSync, realpathSync, statSync} from 'node:fs';
import {basename, dirname, isAbsolute, join, resolve} from 'node:path';
import type {AgentRegistration, ChannelConversationSnapshot} from '../types/messages.js';
import type {BossRole, CompanyDebugEvent, CompanyState} from './company-router.js';
import {bossDisplayName, bossRoleToCodexTwin, normalizeBossRole} from './boss-roles.js';
import {readCompany} from './company-roster.js';
import type {CodexTwin} from './codex-twins.js';
import {NativeWorkflow} from './native-workflow.js';
import {classifyRegistrationBossRole} from './session-router.js';
import {discoverMeetingFiles} from './meeting-watch.js';

export interface LiveOfficeAgent {
  id: string;
  name: string;
  kind: 'owner' | 'boss' | 'staff';
  provider: 'owner' | 'claude' | 'codex' | 'gemini' | 'chatgpt' | 'gemini-chat';
  bossRole?: BossRole;
  codexTwin?: CodexTwin;
  codexHome?: string;
  identity?: string;
  sessionId?: string;
  agentId?: string;
  roleLabel: string;
  projectName: string;
  projectPath: string;
  chatId: string;
  online: boolean;
  resting: boolean;
  busy: boolean;
  currentTask: string;
  status?: 'queued' | 'working' | 'done' | 'failed';
  lastUpdate?: number;
}

export interface LiveOfficeEvent {
  id: string;
  ts: string;
  from: string;
  to: string;
  projectName: string;
  projectPath?: string;
  kind: 'handoff' | 'talk';
  text: string;
  source: 'gemini.md' | 'router' | 'batch' | 'registry';
}

const LOG_LINE_RE = /^-\s+\[(\d{2}-\d{2}\s+\d{2}:\d{2})\]\s+([^:]+):\s*(.+)$/;
const UNKNOWN = 'unknown';

function canonicalProject(path: unknown): string | undefined {
  if (typeof path !== 'string' || !path.trim() || !isAbsolute(path)) return undefined;
  try { return realpathSync(path); } catch { return resolve(path); }
}

// Worktree grouping is presentation-only: exact routing paths and IDs stay intact.
function mainCheckout(path: string): string {
  let cursor = path;
  while (true) {
    const dotGit = join(cursor, '.git');
    try {
      if (statSync(dotGit).isDirectory()) return cursor;
      const pointer = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, 'utf8'))?.[1]?.trim();
      if (pointer) {
        const gitDir = resolve(cursor, pointer);
        const common = resolve(gitDir, readFileSync(join(gitDir, 'commondir'), 'utf8').trim());
        if (basename(common) === '.git') return canonicalProject(dirname(common)) ?? path;
      }
    } catch { /* No usable Git metadata at this level. */ }
    const parent = dirname(cursor);
    if (parent === cursor) return path;
    cursor = parent;
  }
}

function projectTag(path: string): string {
  return '/' + (basename(path) || path.replace(/^\/+/, ''));
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function officeId(scope: string, identity: string | undefined, project: string,
  role: string, home: string | undefined, exactId: string): string {
  // Null is deliberately not the documented registry default ("global").
  return 'office:' + digest([scope, identity ?? null, digest(project), role, home ?? null, exactId]);
}

function shortText(raw: string, max = 56): string {
  const clean = raw
    .replace(/@(?:Claude|Codex(?:-desktop|-cli)?|Gemini|chair|ChatGPT|GeminiChat)\b/gi, '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\/Users\/\S+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return (clean || raw.trim()).slice(0, max);
}

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function actorLabel(raw: string): string {
  return raw.trim().replace(/^@/, '').toLowerCase().replace(/\s+/g, '-');
}

/** Read-only office projection. Configuration and historical text are not liveness
 * evidence; never use a provider, basename or most recent registration as an identity. */
export function collectLiveOfficeState(opts: {
  home: string;
  runtimeDir: string;
  state: CompanyState;
  clients: AgentRegistration[];
  debugEvents: CompanyDebugEvent[];
  limit?: number;
  now?: number;
  chatgptConversations?: ChannelConversationSnapshot[];
  /** Explicit scope for otherwise unscoped meeting/config records, if known by caller. */
  identity?: string;
}): {liveAgents: LiveOfficeAgent[]; liveActivity: LiveOfficeEvent[]; activeProjects: string[]} {
  const agents = new Map<string, LiveOfficeAgent>();
  const aliases = new Map<string, Set<string>>();
  const projects = new Set<string>();
  const now = opts.now ?? Date.now();
  const offlineCutoff = now - 24 * 3600_000;
  const terminalCutoff = now - 10 * 60_000;
  const originPaths = new Map<string, string>();
  for (const c of opts.clients) {
    const path = canonicalProject(c.projectPath), origin = canonicalProject(c.originPath);
    if (path && origin && path !== origin) originPaths.set(path, origin);
  }
  const knownProjects = [...new Set([
    ...Object.keys(opts.state.projectChairs),
    ...Object.keys(readCompany(opts.runtimeDir).projects),
    ...originPaths.values(),
  ].map(canonicalProject).filter((p): p is string => !!p))].sort((a, b) => b.length - a.length);
  const departments = new Map<string, string>();
  const department = (path: string): string => {
    const cached = departments.get(path);
    if (cached) return cached;
    const root = mainCheckout(originPaths.get(path) ?? path);
    const grouped = knownProjects.find(p => root === p || root.startsWith(p + '/')) ?? root;
    departments.set(path, grouped);
    return grouped;
  };
  const resting = new Set(opts.state.resting);
  const explicitIdentity = nonempty(opts.identity) ? opts.identity : undefined;

  const track = (agent: LiveOfficeAgent, verifiedIds?: string[]) => {
    projects.add(department(agent.projectPath));
    const previous = agents.get(agent.id);
    // IDs only coincide for the same complete tuple (or same source placeholder).
    agents.set(agent.id, previous ? {
      ...previous,
      online: previous.online || agent.online,
      busy: previous.busy || agent.busy,
      currentTask: agent.busy || !previous.online ? agent.currentTask : previous.currentTask,
    } : agent);
    if (verifiedIds) {
      const ids = aliases.get(agent.id) ?? new Set<string>();
      for (const id of verifiedIds) if (nonempty(id)) ids.add(id);
      aliases.set(agent.id, ids);
    }
  };

  const owner: LiveOfficeAgent = {
    id: 'owner', name: 'Chủ tịch', kind: 'owner', provider: 'owner',
    roleLabel: 'Owner', projectName: '/All', projectPath: opts.home,
    chatId: 'user-owner', online: true, resting: false, busy: false,
    currentTask: 'Giám sát toàn bộ dự án qua AgentBridge',
  };
  agents.set(owner.id, owner);

  // 1. Registry: the documented default namespace applies only to registrations.
  for (const c of opts.clients) {
    const project = canonicalProject(c.projectPath);
    if (!project || !nonempty(c.agentId)) continue;
    const identity = c.identity ?? 'global';
    if (!nonempty(identity)) continue;
    const online = !('offline' in c && c.offline === true);
    if (!online && ('lastHeartbeat' in c && typeof c.lastHeartbeat === 'number' ? c.lastHeartbeat : c.registeredAt) < offlineCutoff) continue;
    // The background peer is infrastructure, not a separate employee.
    if (c.agentId.startsWith('client-chatgpt-')) continue;
    const result = classifyRegistrationBossRole(c);
    if (result.ok) {
      const {role, provider, sessionId, twin, home} = result;
      const id = officeId('verified', identity, project, role, home, sessionId);
      track({
        id, name: bossDisplayName(role), kind: 'boss', provider, bossRole: role,
        codexTwin: twin, codexHome: home, identity, sessionId,
        agentId: c.agentId, roleLabel: resting.has(role) ? 'Nghỉ' : 'Boss',
        projectName: projectTag(project), projectPath: project, chatId: sessionId,
        online, resting: resting.has(role), busy: false,
        currentTask: c.sessionContext?.title || 'Đang chờ lệnh tại ' + projectTag(project),
      }, [sessionId, c.agentId]);
    } else if (c.sessionContext?.provider === 'codex' || c.sessionContext?.provider === 'claude') {
      // Keep unresolved registrations visible but not selectable as verified actors.
      const provider = c.sessionContext.provider;
      track({
        id: officeId('unresolved-registration', identity, project, provider, undefined, c.agentId),
        name: provider === 'codex' ? 'Codex (unresolved)' : 'Claude (unresolved)',
        kind: 'boss', provider, identity, agentId: c.agentId,
        sessionId: c.sessionContext.sessionId, roleLabel: 'Unresolved',
        projectName: projectTag(project), projectPath: project,
        chatId: c.sessionContext.sessionId || c.agentId,
        online: false, resting: false, busy: false, currentTask: result.detail,
      });
    }
  }

  // 2. Worker lanes: a home must be present and validated. Without an explicit
  // namespace, the lane cannot be merged into any registry identity.
  const workerStatusPath = join(opts.runtimeDir, 'worker-status.json');
  if (existsSync(workerStatusPath)) {
    try {
      const ws = JSON.parse(readFileSync(workerStatusPath, 'utf8')) as {
        lanes?: Array<{lane?: string; threadId?: string; cwd?: string; home?: string;
          identity?: string; lastTask?: string; running?: boolean; codexTwin?: CodexTwin}>;
      };
      for (const lane of ws.lanes ?? []) {
        if (!lane.running && statSync(workerStatusPath).mtimeMs < offlineCutoff) continue;
        const project = canonicalProject(lane.cwd);
        if (!project || !nonempty(lane.threadId)) continue;
        const identity = nonempty(lane.identity) ? lane.identity : explicitIdentity;
        const result = nonempty(lane.home) ? classifyRegistrationBossRole({
          sessionContext: {provider: 'codex', sessionId: lane.threadId,
            codexHome: lane.home, codexTwin: lane.codexTwin},
        }) : undefined;
        const bound = result?.ok === true && identity !== undefined;
        const role = result?.ok ? result.role : undefined;
        const home = result?.ok ? result.home : undefined;
        const verifiedIds = bound ? [lane.threadId] : undefined;
        track({
          id: officeId(bound ? 'verified' : 'unresolved-lane', identity, project,
            role ?? 'codex', home, lane.threadId),
          name: role ? bossDisplayName(role) : 'Codex (unresolved)',
          kind: 'boss', provider: 'codex', bossRole: role, codexTwin: result?.ok ? result.twin : undefined,
          codexHome: home, identity, sessionId: lane.threadId,
          roleLabel: bound ? 'Boss' : 'Unresolved',
          projectName: projectTag(project), projectPath: project, chatId: lane.threadId,
          online: bound && lane.running === true, resting: role ? resting.has(role) : false,
          busy: bound && lane.running === true,
          currentTask: bound ? (lane.lastTask ? 'Task: ' + lane.lastTask : 'Lane ' + (lane.lane ?? 'meeting'))
            : result?.ok ? 'Lane identity unavailable' : result?.detail ?? 'Lane home unavailable',
        }, verifiedIds);
      }
    } catch { /* Ignore unreadable worker status. */ }
  }

  // 2.5 Rostered Gemini & Claude bosses from company.json, bound Gemini native_routes,
  // and claude-reviewer-sessions.json so every project's Gemini and Claude appear in the office.
  const roster = readCompany(opts.runtimeDir);
  const seenGeminiProjects = new Set<string>();
  const seenClaudeProjects = new Set<string>();
  for (const a of agents.values()) {
    if (a.kind === 'boss' && a.provider === 'gemini') seenGeminiProjects.add(a.projectPath);
    if (a.kind === 'boss' && a.provider === 'claude') seenClaudeProjects.add(a.projectPath);
  }
  for (const [path, roles] of Object.entries(roster.projects)) {
    const project = canonicalProject(path);
    if (!project) continue;
    const identity = explicitIdentity ?? 'global';
    const geminiId = nonempty(roles.gemini) ? roles.gemini.trim() : undefined;
    if (geminiId) {
      seenGeminiProjects.add(project);
      track({
        id: officeId('verified', identity, project, 'gemini', undefined, geminiId),
        name: bossDisplayName('gemini'), kind: 'boss', provider: 'gemini', bossRole: 'gemini',
        identity, sessionId: geminiId,
        roleLabel: resting.has('gemini') ? 'Nghỉ' : 'Boss',
        projectName: projectTag(project), projectPath: project, chatId: geminiId,
        online: true, resting: resting.has('gemini'), busy: false,
        currentTask: 'Gemini Task Boss tại ' + projectTag(project),
      }, [geminiId]);
    }
    const claudeId = nonempty(roles.claude) ? roles.claude.trim() : undefined;
    if (claudeId) {
      seenClaudeProjects.add(project);
      track({
        id: officeId('verified', identity, project, 'claude', undefined, claudeId),
        name: bossDisplayName('claude'), kind: 'boss', provider: 'claude', bossRole: 'claude',
        identity, sessionId: claudeId,
        roleLabel: resting.has('claude') ? 'Nghỉ' : 'Boss',
        projectName: projectTag(project), projectPath: project, chatId: claudeId,
        online: false, resting: resting.has('claude'), busy: false,
        currentTask: resting.has('claude') ? 'Claude đang nghỉ tại ' + projectTag(project) : 'Claude Boss tại ' + projectTag(project),
      }, [claudeId]);
    }
  }
  // Bound Gemini Task routes across all projects (gemini-web.sqlite.native.sqlite)
  const nativeDbPath = join(opts.runtimeDir, 'gemini-web.sqlite.native.sqlite');
  if (existsSync(nativeDbPath)) {
    try {
      const nw = new NativeWorkflow(nativeDbPath);
      try {
        for (const r of nw.routes()) {
          if (r.status !== 'active') continue;
          const project = canonicalProject(r.folder || r.project);
          if (!project || seenGeminiProjects.has(project)) continue;
          seenGeminiProjects.add(project);
          const identity = explicitIdentity ?? 'global';
          const routeId = nonempty(r.title) ? r.title.trim() : basename(project);
          track({
            id: officeId('verified', identity, project, 'gemini', undefined, routeId),
            name: bossDisplayName('gemini'), kind: 'boss', provider: 'gemini', bossRole: 'gemini',
            identity, sessionId: routeId,
            roleLabel: resting.has('gemini') ? 'Nghỉ' : 'Boss',
            projectName: projectTag(project), projectPath: project, chatId: routeId,
            online: true, resting: resting.has('gemini'), busy: false,
            currentTask: 'Gemini Task (' + routeId + ') tại ' + projectTag(project),
          }, [routeId]);
        }
      } finally { nw.close(); }
    } catch { /* Ignore unreadable native routes DB. */ }
  }
  // Saved Claude reviewer sessions (claude-reviewer-sessions.json)
  const claudeSessionsPath = join(opts.runtimeDir, 'claude-reviewer-sessions.json');
  if (existsSync(claudeSessionsPath)) {
    try {
      const raw = JSON.parse(readFileSync(claudeSessionsPath, 'utf8')) as Record<string, unknown>;
      for (const [path, sess] of Object.entries(raw)) {
        const project = canonicalProject(path);
        const claudeId = nonempty(sess) ? sess.trim() : undefined;
        if (!project || !claudeId || seenClaudeProjects.has(project)) continue;
        seenClaudeProjects.add(project);
        const identity = explicitIdentity ?? 'global';
        track({
          id: officeId('verified', identity, project, 'claude', undefined, claudeId),
          name: bossDisplayName('claude'), kind: 'boss', provider: 'claude', bossRole: 'claude',
          identity, sessionId: claudeId,
          roleLabel: resting.has('claude') ? 'Nghỉ' : 'Boss',
          projectName: projectTag(project), projectPath: project, chatId: claudeId,
          online: false, resting: resting.has('claude'), busy: false,
          currentTask: resting.has('claude') ? 'Claude đang nghỉ (resting) · ' + projectTag(project) : 'Claude Reviewer · ' + projectTag(project),
        }, [claudeId]);
      }
    } catch { /* Ignore unreadable claude-reviewer-sessions.json. */ }
  }

  // 3. Configuration placeholders: a chair assignment lacks a verified
  // namespace/home. Never promote it to live or merge it by role or chat ID alone.
  const chairs = new Map<string, CompanyState['defaultChair']>();
  for (const [path, chair] of Object.entries(opts.state.projectChairs)) {
    const project = canonicalProject(path);
    const role = normalizeBossRole(chair.role);
    if (!project || !role) continue;
    chairs.set(project, {...chair, role});
    const exactId = chair.id || '—';
    const chairIdentity = explicitIdentity ?? (role === 'gemini' ? 'global' : undefined);
    const matching = chairIdentity && nonempty(chair.id)
      ? [...agents.values()].filter(a => aliases.has(a.id) && a.identity === chairIdentity
        && a.projectPath === project && a.bossRole === role && a.sessionId === chair.id
        && (a.provider !== 'codex' || (a.codexTwin === bossRoleToCodexTwin(role) && a.codexHome)))
      : [];
    if (matching.length === 1) {
      matching[0]!.roleLabel = 'CHAIR';
      continue;
    }
    track({
      id: officeId('configured-chair', explicitIdentity, project, role, undefined, exactId),
      name: bossDisplayName(role), kind: 'boss', provider: role === 'codex-cli' ? 'codex' : role,
      bossRole: role, codexTwin: bossRoleToCodexTwin(role), identity: explicitIdentity,
      roleLabel: 'CHAIR', projectName: projectTag(project), projectPath: project, chatId: exactId,
      online: false, resting: resting.has(role), busy: false,
      currentTask: 'Configured chair (offline / unverified)',
    });
  }

  for (const s of opts.state.staff) {
    // ChatGPT staff are projected exclusively from actual asks below; pool configuration is not liveness.
    if (s.provider === 'chatgpt' || s.lastUsedAt < offlineCutoff) continue;
    const project = canonicalProject(s.project);
    if (!project || !nonempty(s.staffId)) continue;
    const staffIdentity = explicitIdentity ?? 'global';
    const staffSession = nonempty(s.thread) ? s.thread : s.staffId;
    track({
      id: officeId('configured-staff', staffIdentity, project, s.provider, undefined, s.staffId),
      name: s.staffId, kind: 'staff', provider: s.provider, identity: staffIdentity,
      sessionId: staffSession,
      roleLabel: 'Gemini Staff',
      projectName: projectTag(project), projectPath: project,
      chatId: s.chatUrl || s.thread || s.staffId, online: false, resting: false, busy: false,
      currentTask: s.lastTask || 'Configured staff (offline)',
    }, [staffSession, s.staffId]);
  }

  // Resolve exact IDs before names. A legacy exact session/agent ID may establish
  // its namespace only if it uniquely identifies a verified tuple in this project.
  const candidates = (project: string, identity?: string) => [...agents.values()].filter(a =>
    aliases.has(a.id) && a.projectPath === project && (identity === undefined || a.identity === identity));
  const unique = (matches: LiveOfficeAgent[]): string => matches.length === 1 ? matches[0]!.id : UNKNOWN;

  const roleMatches = (label: string, a: LiveOfficeAgent): boolean => {
    const token = actorLabel(label);
    if (token === 'codex') return a.provider === 'codex'; // legacy unsuffixed provider is ambiguous across twins
    const role = normalizeBossRole(token);
    if (role) return a.bossRole === role;
    if (token === 'geminichat' || token === 'gemini-chat') return a.provider === 'gemini-chat';
    return token === 'chatgpt' && a.provider === 'chatgpt';
  };

  const exact = (raw: string, project: string, identity?: string, label?: string): string =>
    unique(candidates(project, identity).filter(a =>
      (a.id === raw || aliases.get(a.id)?.has(raw)) && (!label || roleMatches(label, a))));

  const actor = (raw: string, project: string, identity?: string): string => {
    const inline = /^(.+?)\s*\(([^)]+)\)\s*$/.exec(raw.trim());
    if (inline) return exact(inline[2]!.trim(), project, identity, inline[1]!);
    const token = raw.trim().replace(/^@/, '');
    if (['owner', 'chủ tịch', 'user-owner'].includes(token.toLowerCase())) return 'owner';
    const byId = exact(token, project, identity);
    if (byId !== UNKNOWN) return byId;
    if (identity === undefined) return UNKNOWN;
    const matches = candidates(project, identity).filter(a => roleMatches(token, a));
    // An unsuffixed legacy Codex name must not silently become the CLI role.
    if (actorLabel(token) === 'codex' && matches.some(a => a.bossRole !== 'codex')) return UNKNOWN;
    return unique(matches);
  };

  const chairFor = (project: string, identity?: string): string => {
    if (identity === undefined) return UNKNOWN;
    const chair = chairs.get(project) ?? opts.state.defaultChair;
    const role = normalizeBossRole(chair.role);
    return role && nonempty(chair.id) ? unique(candidates(project, identity).filter(a =>
      a.bossRole === role && aliases.get(a.id)?.has(chair.id))) : UNKNOWN;
  };

  const events: LiveOfficeEvent[] = [];
  const seenEv = new Set<string>();
  const addEvent = (project: string, ev: Omit<LiveOfficeEvent, 'id' | 'projectName' | 'projectPath'>) => {
    const id = digest([ev.ts, project, ev.from, ev.to, ev.text, ev.source]);
    if (seenEv.has(id)) return;
    seenEv.add(id);
    events.push({id, projectName: projectTag(project), projectPath: project, ...ev});
  };

  // 4. Registry asks are the authoritative thread lifecycle. Aggregate by the
  // actual conversation and namespace, preferring outstanding work over a
  // completed ask when several questions share a conversation.
  type Ask = {message: ChannelConversationSnapshot['messages'][number];
    status: NonNullable<LiveOfficeAgent['status']>; updated: number};
  const threads = new Map<string, Ask>();
  const priority = (a: Ask) => a.status === 'working' ? 2 : a.status === 'queued' ? 1 : 0;
  for (const snap of opts.chatgptConversations ?? []) {
    for (const message of snap.messages) {
      if (!message.expectsResponse || !message.toAgentId?.startsWith('client-chatgpt-') || message.replyTo) continue;
      const identity = message.identity ?? 'global';
      const acks = snap.acknowledgements.filter(a => a.messageId === message.messageId
        && (a.actorId === message.toAgentId || a.actorType === 'registry'))
        .sort((a, b) => b.timestamp - a.timestamp);
      const ack = acks[0];
      const reply = snap.messages.find(m => m.replyTo === message.messageId && m.fromAgentId === message.toAgentId);
      const status: Ask['status'] = reply || ack?.state === 'answered' ? 'done'
        : ack?.state === 'failed' || (message.expiresAt !== undefined && message.expiresAt <= now) ? 'failed'
        : acks.some(a => a.actorId === message.toAgentId && a.state !== 'queued') ? 'working' : 'queued';
      const updated = Math.max(message.createdAt, ack?.timestamp ?? 0, reply?.createdAt ?? 0,
        status === 'failed' && message.expiresAt !== undefined && message.expiresAt <= now ? message.expiresAt : 0);
      const terminal = status === 'done' || status === 'failed';
      if (updated < (terminal ? terminalCutoff : offlineCutoff)) continue;
      const key = JSON.stringify([identity, snap.conversationId]);
      const next = {message, status, updated};
      const previous = threads.get(key);
      if (!previous || priority(next) > priority(previous)
        || (priority(next) === priority(previous) && updated >= previous.updated)) threads.set(key, next);
    }
  }
  for (const {message, status, updated} of threads.values()) {
    const identity = message.identity ?? 'global';
    const caller = message.fromAgentId.replace(/^cli-gpt-/, '');
    const callerProjects = new Set(opts.clients.filter(c => (c.identity ?? 'global') === identity
      && (c.agentId === caller || c.sessionContext?.sessionId === caller))
      .map(c => canonicalProject(c.projectPath)).filter((p): p is string => !!p));
    const project = canonicalProject(message.meta?.projectPath)
      ?? (callerProjects.size === 1 ? [...callerProjects][0]! : opts.home);
    const thread = nonempty(message.meta?.thread) ? message.meta.thread : message.conversationId.replace(/^gpt-/, '');
    // Conversation identity is stable even if its current ask came from another worktree.
    const id = officeId('chatgpt-thread', identity, '', 'chatgpt', undefined, message.conversationId);
    const busy = status === 'queued' || status === 'working';
    track({
      id, name: thread, kind: 'staff', provider: 'chatgpt', identity,
      sessionId: message.conversationId, roleLabel: 'ChatGPT Staff',
      projectName: projectTag(project), projectPath: project, chatId: message.conversationId,
      online: busy, resting: false, busy, status, lastUpdate: updated,
      currentTask: status + ': ' + thread,
    }, [message.conversationId]);
    const from = caller === 'owner-ui' || caller === 'company-gui' ? 'owner'
      : exact(caller, project, identity);
    addEvent(project, {ts: new Date(updated).toTimeString().slice(0, 5),
      from: status === 'done' || status === 'failed' ? id : from,
      to: status === 'done' || status === 'failed' ? from : id,
      kind: 'handoff', text: shortText('ChatGPT ' + status + ': ' + thread), source: 'registry'});
  }

  // 5. Meeting activity is historical evidence only: it cannot create live agents.
  const meetingFiles = [...new Set([
    join(dirname(opts.runtimeDir), 'gemini.md'),
    ...discoverMeetingFiles(opts.home),
    ...Object.keys(opts.state.projectChairs).map(p => join(p, 'gemini.md')),
  ])];
  const sortedMeetingFiles = meetingFiles.flatMap(f => {
    try { return [{f, mtime: statSync(f).mtimeMs}]; } catch { return []; }
  }).sort((a, b) => b.mtime - a.mtime).slice(0, 8);

  for (const {f: file} of sortedMeetingFiles) {
    const project = canonicalProject(dirname(file));
    if (!project) continue;
    try {
      const matched: Array<{ts: string; who: string; body: string}> = [];
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        const m = LOG_LINE_RE.exec(line.trim());
        if (m) matched.push({ts: m[1]!, who: m[2]!.trim(), body: m[3]!.trim()});
      }
      matched.sort((a, b) => b.ts.localeCompare(a.ts));
      for (const item of matched.slice(0, 12)) {
        const from = actor(item.who, project, explicitIdentity);
        const identity = explicitIdentity ?? agents.get(from)?.identity;
        const mentions = [...item.body.matchAll(/@([\w-]+(?::[\w-]+)?)(?:\s*\(([^)]+)\))?/g)];
        const targets = new Set(mentions.map(m => {
          const label = m[1]!;
          if (label.toLowerCase() === 'chair' && !m[2]) return chairFor(project, identity);
          return actor(m[2] ? label + ' (' + m[2] + ')' : label, project, identity);
        }));
        // Several targets or unresolved targets cannot be represented as one edge.
        const to = targets.size === 1 ? [...targets][0]! : UNKNOWN;
        if (from !== UNKNOWN && from === to) continue;
        addEvent(project, {ts: item.ts, from, to, kind: mentions.length ? 'handoff' : 'talk',
          text: shortText(item.body), source: 'gemini.md'});
      }
    } catch { /* Ignore unreadable meeting file. */ }
  }

  // 6. Legacy debug records contain no structured sender identity or target
  // session; do not reconstruct an edge from today's chair or a generic provider.
  for (const d of opts.debugEvents.slice(0, 10)) {
    if (d.action !== 'delegate' && d.action !== 'escalate') continue;
    const project = canonicalProject(d.project);
    if (!project) continue;
    const staffMatch = d.action === 'delegate' ? /\b(bot-[a-z]+-\d+)\b/i.exec(d.detail) : null;
    addEvent(project, {ts: d.ts.slice(11, 16), from: UNKNOWN,
      to: staffMatch ? exact(staffMatch[1]!, project, explicitIdentity) : UNKNOWN,
      kind: 'handoff', text: shortText(d.detail), source: 'router'});
  }

  // Preserve short display names for unique basenames; collisions must remain
  // distinct in the GUI's project selector and on every agent/event.
  const byTag = new Map<string, number>();
  for (const project of projects) {
    const tag = projectTag(project);
    byTag.set(tag, (byTag.get(tag) ?? 0) + 1);
  }
  const label = (project: string) => (byTag.get(projectTag(project)) ?? 0) > 1 ? project : projectTag(project);
  for (const a of agents.values()) if (a.kind !== 'owner') a.projectName = label(department(a.projectPath));
  for (const ev of events) if (ev.projectPath) ev.projectName = label(department(ev.projectPath));
  events.sort((a, b) => b.ts.localeCompare(a.ts));
  return {
    liveAgents: [...agents.values()],
    liveActivity: events.slice(0, opts.limit ?? 30),
    activeProjects: [...projects].map(label).sort(),
  };
}
