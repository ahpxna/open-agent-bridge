import {createHash} from 'node:crypto';
import {existsSync, readdirSync, readFileSync, realpathSync, statSync} from 'node:fs';
import {basename, dirname, isAbsolute, join, resolve} from 'node:path';
import type {AgentRegistration} from '../types/messages.js';
import type {BossRole, CompanyDebugEvent, CompanyState} from './company-router.js';
import {bossDisplayName, bossRoleToCodexTwin, normalizeBossRole} from './boss-roles.js';
import {readCompany} from './company-roster.js';
import type {CodexTwin} from './codex-twins.js';
import {linkedWorktree, NativeWorkflow} from './native-workflow.js';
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
  officeProjectPath?: string;
  verified?: boolean;
  chatId: string;
  online: boolean;
  resting: boolean;
  busy: boolean;
  currentTask: string;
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
  source: 'gemini.md' | 'router' | 'batch';
}

const LOG_LINE_RE = /^-\s+\[(\d{2}-\d{2}\s+\d{2}:\d{2})\]\s+([^:]+):\s*(.+)$/;
const UNKNOWN = 'unknown';

function canonicalProject(path: unknown): string | undefined {
  if (typeof path !== 'string' || !path.trim() || !isAbsolute(path)) return undefined;
  try { return realpathSync(path); } catch { return resolve(path); }
}

function temporaryProject(path: string, home: string): boolean {
  return /^(?:\/(?:private\/)?tmp|\/(?:private\/)?var\/folders)(?:\/|$)/.test(path)
    || /\/(?:\.claude\/worktrees|side-session-notes|scratchpad|scratch-workspaces)(?:\/|$)/.test(path)
    || (path.startsWith(home + '/') && /^\.codex[^/]*\/worktrees(?:\/|$)/.test(path.slice(home.length + 1)));
}

function officeProject(path: string, home: string): string | undefined {
  try {
    const worktree = linkedWorktree(path);
    if (worktree) return temporaryProject(worktree.main, home) ? undefined : worktree.main;
  } catch { /* Worktree metadata may disappear while reading. */ }

  const nested = /\/(?:\.claude\/worktrees|side-session-notes|scratchpad)(?:\/|$)/.exec(path);
  if (nested) {
    for (let dir = path.slice(0, nested.index); dir && dir !== dirname(dir); dir = dirname(dir)) {
      if (temporaryProject(dir, home)) break;
      try {
        const worktree = linkedWorktree(dir);
        if (worktree && !temporaryProject(worktree.main, home)) return worktree.main;
        if (statSync(join(dir, '.git')).isDirectory()) return dir;
      } catch { /* No main checkout marker at this level. */ }
    }
    return undefined;
  }
  return temporaryProject(path, home) ? undefined : path;
}

function officeSessionKey(agent: LiveOfficeAgent): string {
  return nonempty(agent.sessionId)
    ? JSON.stringify([agent.identity ?? null, agent.provider, agent.codexHome ?? agent.codexTwin ?? null, agent.sessionId])
    : agent.id;
}

function officeAgentPriority(agent: LiveOfficeAgent, verified: boolean): number {
  return (verified ? 16 : 0) + (agent.online ? 8 : 0) + (agent.busy ? 4 : 0)
    + (agent.roleLabel === 'CHAIR' ? 2 : 0) + (agent.agentId ? 1 : 0);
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
  /** Explicit scope for otherwise unscoped meeting/config records, if known by caller. */
  identity?: string;
}): {liveAgents: LiveOfficeAgent[]; liveActivity: LiveOfficeEvent[]; activeProjects: string[]} {
  const agents = new Map<string, LiveOfficeAgent>();
  const aliases = new Map<string, Set<string>>();
  const resting = new Set(opts.state.resting);
  const explicitIdentity = nonempty(opts.identity) ? opts.identity : undefined;

  const track = (agent: LiveOfficeAgent, verifiedIds?: string[]) => {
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
    } else if (c.agentId.startsWith('client-chatgpt-')) {
      track({
        id: officeId('verified', identity, project, 'chatgpt', undefined, c.agentId),
        name: 'ChatGPT Peer', kind: 'staff', provider: 'chatgpt', identity,
        agentId: c.agentId, roleLabel: 'ChatGPT Staff',
        projectName: projectTag(project), projectPath: project, chatId: c.agentId,
        online, resting: false, busy: false,
        currentTask: online ? 'Sẵn sàng nhận việc song song (@github)' : 'Offline',
      }, [c.agentId]);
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
            identity,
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
      roleLabel: 'CHAIR', verified: false, projectName: projectTag(project), projectPath: project, chatId: exactId,
      online: false, resting: resting.has(role), busy: false,
      currentTask: 'Configured chair (offline / unverified)',
    });
  }

  for (const s of opts.state.staff) {
    const project = canonicalProject(s.project);
    if (!project || !nonempty(s.staffId)) continue;
    const staffIdentity = explicitIdentity ?? 'global';
    const staffSession = nonempty(s.thread) ? s.thread : s.staffId;
    track({
      id: officeId('configured-staff', staffIdentity, project, s.provider, undefined, s.staffId),
      name: s.staffId, kind: 'staff', provider: s.provider, identity: staffIdentity,
      sessionId: staffSession,
      roleLabel: s.provider === 'chatgpt' ? 'ChatGPT Staff' : 'Gemini Staff',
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

  // 4. Batch manifests are historical/work evidence, not a registry connection.
  const answersDir = join(opts.runtimeDir, 'chatgpt-answers');
  if (existsSync(answersDir)) {
    try {
      const manifests = readdirSync(answersDir).filter(f => f.includes('-batch-') && f.endsWith('.json'))
        .flatMap(f => {try {return [{f, mtime: statSync(join(answersDir, f)).mtimeMs}];} catch {return [];}})
        .sort((a, b) => b.mtime - a.mtime).slice(0, 2);
      const cutoff = Date.now() - 2 * 3600_000;
      for (const {f, mtime} of manifests) {
        if (mtime < cutoff) continue;
        const data = JSON.parse(readFileSync(join(answersDir, f), 'utf8')) as {
          task?: string; meetingFile?: string; identity?: string;
          items?: Array<{thread: string; conversationId: string; messageId: string}>;
        };
        const project = canonicalProject(data.meetingFile ? dirname(data.meetingFile) : undefined);
        if (!project) continue;
        const identity = nonempty(data.identity) ? data.identity : explicitIdentity;
        const stillRunning = !existsSync(join(answersDir, f.replace(/\.json$/, '-summary.md')));
        const ts = new Date(mtime).toTimeString().slice(0, 5);
        for (const it of (data.items ?? []).slice(0, 10)) {
          if (!nonempty(it.conversationId)) continue;
          const id = officeId('batch-conversation', identity, project, 'chatgpt', undefined, it.conversationId);
          if (stillRunning) {
            track({
              id, name: it.thread.slice(0, 14), kind: 'staff', provider: 'chatgpt', identity,
              sessionId: it.conversationId, roleLabel: 'ChatGPT @github',
              projectName: projectTag(project), projectPath: project,
              chatId: it.conversationId, online: false, resting: false, busy: true,
              currentTask: 'Đang chạy lô ' + (data.task ?? '') + ': ' + it.thread,
            }, identity !== undefined ? [it.conversationId] : undefined);
          }
          const target = stillRunning
            ? identity !== undefined ? id : UNKNOWN
            : exact(it.conversationId, project, identity);
          addEvent(project, {ts, from: UNKNOWN, to: target, kind: 'handoff',
            text: shortText('Phát lô ChatGPT (' + (data.task ?? 'batch') + '): ' + it.thread), source: 'batch'});
        }
      }
    } catch { /* Ignore unreadable batch manifests. */ }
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

  const home = canonicalProject(opts.home) ?? opts.home;
  const projectPaths = new Map<string, string | undefined>();
  const known = new Set<string>();
  for (const agent of agents.values()) {
    if (agent.kind === 'owner' || projectPaths.has(agent.projectPath)) continue;
    const project = officeProject(agent.projectPath, home);
    projectPaths.set(agent.projectPath, project);
    if (project) known.add(project);
  }

  // Claude temp paths can contain an encoded project directory. Bind it only
  // when precisely one project already discovered by the office matches.
  const encoded = new Map<string, string | null>();
  for (const project of known) {
    if (project === home || !project.startsWith(home + '/')) continue;
    const key = project.replace(/[^A-Za-z0-9-]/g, '-');
    encoded.set(key, encoded.has(key) ? null : project);
  }

  const displayProject = (path: string): string | undefined => {
    const direct = projectPaths.has(path) ? projectPaths.get(path) : officeProject(path, home);
    if (direct) return direct;
    const scratch = /^\/(?:private\/)?tmp\/claude-\d+\/(-[^/]+)\//.exec(path);
    if (scratch) return encoded.get(scratch[1]!) ?? undefined;
    const nested = /\/(?:side-session-notes|scratchpad)(?:\/|$)/.exec(path);
    if (nested) {
      for (let dir = path.slice(0, nested.index); dir && dir !== dirname(dir); dir = dirname(dir)) {
        if (dir !== home && known.has(dir)) return dir;
      }
    }
    return undefined;
  };

  const representatives = new Map<string, LiveOfficeAgent>();
  for (const agent of agents.values()) {
    const project = agent.kind === 'owner' ? home : displayProject(agent.projectPath);
    if (!project) continue;
    const candidate = {...agent, officeProjectPath: project};
    const key = officeSessionKey(agent);
    const previous = representatives.get(key);
    if (!previous ||
        officeAgentPriority(candidate, aliases.has(candidate.id)) >
        officeAgentPriority(previous, aliases.has(previous.id))) {
      representatives.set(key, candidate);
    }
  }

  const liveAgents = [...representatives.values()];
  const byId = new Map(liveAgents.map(agent => [agent.id, agent]));
  const projects = new Set(liveAgents.flatMap(agent =>
    agent.kind === 'owner' || !agent.officeProjectPath ? [] : [agent.officeProjectPath]));

  const eventEndpoint = (id: string, project: string): string => {
    if (byId.has(id)) return id;
    const source = agents.get(id);
    if (!source || !aliases.has(id)) return UNKNOWN;
    const winner = representatives.get(officeSessionKey(source));
    return winner && aliases.has(winner.id) && winner.bossRole === source.bossRole &&
      winner.officeProjectPath === project && displayProject(source.projectPath) === project
      ? winner.id : UNKNOWN;
  };
  const retainedActivity = events.flatMap(event => {
    const project = event.projectPath && displayProject(event.projectPath);
    if (!project) return [];
    const from = eventEndpoint(event.from, project);
    const to = eventEndpoint(event.to, project);
    if (from === to && from !== UNKNOWN) return [];
    return [{...event, from, to, projectPath: project}];
  });

  // History contributes to label disambiguation, never to active project membership.
  const labelProjects = new Set([
    ...projects,
    ...retainedActivity.flatMap(event => event.projectPath ? [event.projectPath] : []),
  ]);
  const byTag = new Map<string, number>();
  for (const project of labelProjects) {
    const tag = projectTag(project);
    byTag.set(tag, (byTag.get(tag) ?? 0) + 1);
  }
  const label = (project: string) => (byTag.get(projectTag(project)) ?? 0) > 1 ? project : projectTag(project);
  for (const agent of liveAgents) {
    if (agent.kind !== 'owner' && agent.officeProjectPath) agent.projectName = label(agent.officeProjectPath);
  }

  const liveActivity = retainedActivity.map(event => ({
    ...event,
    projectName: label(event.projectPath ?? event.projectName),
  }));
  liveActivity.sort((a, b) => b.ts.localeCompare(a.ts));
  return {
    liveAgents,
    liveActivity: liveActivity.slice(0, opts.limit ?? 30),
    activeProjects: [...projects].map(label).sort(),
  };
}
