import {createHash} from 'node:crypto';
import {existsSync, readdirSync, readFileSync, statSync} from 'node:fs';
import {basename, dirname, join} from 'node:path';
import type {AgentRegistration} from '../types/messages.js';
import type {BossRole, CompanyDebugEvent, CompanyState} from './company-router.js';
import {discoverMeetingFiles} from './meeting-watch.js';

export interface LiveOfficeAgent {
  id: string;
  name: string;
  kind: 'owner' | 'boss' | 'staff';
  provider: 'owner' | 'claude' | 'codex' | 'gemini' | 'chatgpt' | 'gemini-chat';
  roleLabel: string;
  projectName: string; // formatted as "/<folder>"
  projectPath: string;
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
  projectName: string; // formatted as "/<folder>"
  kind: 'handoff' | 'talk';
  text: string;
  source: 'gemini.md' | 'router' | 'batch';
}

const LOG_LINE_RE = /^-\s+\[(\d{2}-\d{2}\s+\d{2}:\d{2})\]\s+([^:]+):\s*(.+)$/;
const CHAT_ID_RE = /\(([^)]+)\)/;

function projectTag(pathOrName: string): string {
  const clean = pathOrName.trim().replace(/\/+$/, '');
  if (!clean) return '/AgentBridge';
  const base = basename(clean) || clean;
  return base.startsWith('/') ? base : `/${base}`;
}

function shortText(raw: string, max = 56): string {
  const clean = raw
    .replace(/@(?:Claude|Codex|Gemini|chair|ChatGPT|GeminiChat)\b/gi, '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\/Users\/\S+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return (clean || raw.trim()).slice(0, max);
}

function extractInlineChatId(who: string): string | undefined {
  const m = CHAT_ID_RE.exec(who);
  return m?.[1]?.trim() || undefined;
}

function classifyActor(who: string, projectKey: string): string {
  const w = who.toLowerCase();
  if (w.startsWith('gemini chat')) return `staff-gem-${projectKey}`;
  if (w.startsWith('gemini')) return `gemini:${projectKey}`;
  if (w.startsWith('codex')) return `codex:${projectKey}`;
  if (w.startsWith('claude')) return `claude:${projectKey}`;
  if (w.startsWith('chatgpt')) return `staff-gpt-${projectKey}`;
  return 'owner';
}

function classifyRecipient(from: string, body: string, currentChair: BossRole, projectKey: string): {to: string; kind: 'handoff' | 'talk'} {
  const b = body.toLowerCase();
  if (b.includes('@codex') && !from.startsWith('codex:')) return {to: `codex:${projectKey}`, kind: 'handoff'};
  if (b.includes('@claude') && !from.startsWith('claude:')) return {to: `claude:${projectKey}`, kind: 'handoff'};
  if (b.includes('@gemini') && !from.startsWith('gemini:')) return {to: `gemini:${projectKey}`, kind: 'handoff'};
  if (b.includes('@chair') && !from.startsWith(`${currentChair}:`)) return {to: `${currentChair}:${projectKey}`, kind: 'handoff'};
  if (b.includes('@chatgpt')) return {to: `staff-gpt-${projectKey}`, kind: 'handoff'};
  if (from.startsWith('gemini:') || from.startsWith('codex:') || from.startsWith('claude:')) {
    const isHandoff = /\b(xong|hoàn tất|done|nộp|merge|commit|pr #|báo cáo|sửa|audit|fix)\b/i.test(body);
    return {to: 'owner', kind: isHandoff ? 'handoff' : 'talk'};
  }
  return {to: `${currentChair}:${projectKey}`, kind: 'handoff'};
}

/**
 * Collects 100% REAL live agents (with exact Chat IDs & /<project> tags) and REAL bridge activity
 * across ALL projects/folders on the Mac using AgentBridge. Zero fake or simulated entries.
 */
export function collectLiveOfficeState(opts: {
  home: string;
  runtimeDir: string;
  state: CompanyState;
  clients: AgentRegistration[];
  debugEvents: CompanyDebugEvent[];
  limit?: number;
}): {liveAgents: LiveOfficeAgent[]; liveActivity: LiveOfficeEvent[]; activeProjects: string[]} {
  const agents = new Map<string, LiveOfficeAgent>();
  const resting = new Set(opts.state.resting);
  const currentChair = opts.state.defaultChair.role;

  // Always include Owner
  agents.set('owner', {
    id: 'owner',
    name: 'Chủ tịch',
    kind: 'owner',
    provider: 'owner',
    roleLabel: 'Owner',
    projectName: '/All',
    projectPath: opts.home,
    chatId: 'user-owner',
    online: true,
    resting: false,
    busy: false,
    currentTask: 'Giám sát toàn bộ dự án qua AgentBridge',
  });

  // Discover ALL gemini.md meeting rooms across the Mac + configured projectChairs
  const discoveredFiles = discoverMeetingFiles(opts.home);
  const meetingFiles = [...new Set([
    join(dirname(opts.runtimeDir), 'gemini.md'),
    ...discoveredFiles,
    ...Object.keys(opts.state.projectChairs).map(p => join(p, 'gemini.md')),
  ])].filter(f => existsSync(f));

  const projectSet = new Set<string>();
  const ensureAgent = (agent: LiveOfficeAgent) => {
    const existing = agents.get(agent.id);
    if (!existing) {
      agents.set(agent.id, agent);
    } else {
      agents.set(agent.id, {
        ...existing,
        chatId: existing.chatId && existing.chatId !== '—' ? existing.chatId : agent.chatId,
        online: existing.online || agent.online,
        busy: existing.busy || agent.busy,
        currentTask: agent.currentTask || existing.currentTask,
      });
    }
  };

  // 1. Live registry clients (real Claude, Codex, ChatGPT peers across ANY project/folder)
  for (const c of opts.clients) {
    const isOffline = 'offline' in c && (c as {offline?: boolean}).offline === true;
    const prov = c.sessionContext?.provider;
    const pPath = c.projectPath || join(opts.home, 'AgentBridge');
    const pName = projectTag(pPath);
    const pKey = pName.slice(1);
    if (prov === 'claude' || prov === 'codex') {
      projectSet.add(pName);
      const chatId = c.sessionContext?.sessionId || c.agentId;
      ensureAgent({
        id: `${prov}:${pKey}`,
        name: prov === 'claude' ? 'Claude' : 'Codex',
        kind: 'boss',
        provider: prov,
        roleLabel: currentChair === prov ? 'CHAIR' : resting.has(prov) ? 'Nghỉ' : 'Boss',
        projectName: pName,
        projectPath: pPath,
        chatId,
        online: !isOffline,
        resting: resting.has(prov),
        busy: false,
        currentTask: c.sessionContext?.title || `Đang chờ lệnh tại ${pName}`,
      });
    } else if (c.agentId.startsWith('client-chatgpt-')) {
      ensureAgent({
        id: 'staff-gpt-AgentBridge',
        name: 'ChatGPT Peer',
        kind: 'staff',
        provider: 'chatgpt',
        roleLabel: 'ChatGPT Staff',
        projectName: '/AgentBridge',
        projectPath: join(opts.home, 'AgentBridge'),
        chatId: c.agentId,
        online: !isOffline,
        resting: false,
        busy: false,
        currentTask: isOffline ? 'Offline' : 'Sẵn sàng nhận việc song song (@github)',
      });
    }
  }

  // 2. Real projectChairs from company-state.json (gives exact Gemini Chair chat IDs per project!)
  for (const [pPath, chair] of Object.entries(opts.state.projectChairs)) {
    const pName = projectTag(pPath);
    const pKey = pName.slice(1);
    projectSet.add(pName);
    ensureAgent({
      id: `${chair.role}:${pKey}`,
      name: chair.role === 'gemini' ? 'Gemini' : chair.role === 'codex-cli' ? 'Codex CLI' : chair.role === 'codex' ? 'Codex' : 'Claude',
      kind: 'boss',
      provider: chair.role === 'codex-cli' ? 'codex' : chair.role,
      roleLabel: 'CHAIR',
      projectName: pName,
      projectPath: pPath,
      chatId: chair.id || '—',
      online: !resting.has(chair.role),
      resting: resting.has(chair.role),
      busy: false,
      currentTask: `Chủ trì dự án ${pName}`,
    });
  }

  // 3. Real Codex lanes from runtime/worker-status.json (exact Codex threadIds per project!)
  const workerStatusPath = join(opts.runtimeDir, 'worker-status.json');
  if (existsSync(workerStatusPath)) {
    try {
      const ws = JSON.parse(readFileSync(workerStatusPath, 'utf8')) as {
        lanes?: Array<{lane?: string; threadId?: string; cwd?: string; lastTask?: string; running?: boolean}>;
      };
      for (const lane of ws.lanes ?? []) {
        if (!lane.threadId || !lane.cwd) continue;
        const pName = projectTag(lane.cwd);
        const pKey = pName.slice(1);
        projectSet.add(pName);
        ensureAgent({
          id: `codex:${pKey}`,
          name: 'Codex',
          kind: 'boss',
          provider: 'codex',
          roleLabel: currentChair === 'codex' ? 'CHAIR' : 'Boss',
          projectName: pName,
          projectPath: lane.cwd,
          chatId: lane.threadId,
          online: true,
          resting: resting.has('codex'),
          busy: Boolean(lane.running),
          currentTask: lane.lastTask ? `Task: ${lane.lastTask}` : `Lane ${lane.lane ?? 'meeting'}`,
        });
      }
    } catch {
      // ignore malformed worker-status.json
    }
  }

  // 4. Real staff slots from company-state.json
  for (const s of opts.state.staff) {
    const pName = projectTag(s.project);
    projectSet.add(pName);
    ensureAgent({
      id: s.staffId,
      name: s.staffId,
      kind: 'staff',
      provider: s.provider,
      roleLabel: s.provider === 'chatgpt' ? 'ChatGPT Staff' : 'Gemini Staff',
      projectName: pName,
      projectPath: s.project,
      chatId: s.chatUrl || s.thread || s.staffId,
      online: true,
      resting: false,
      busy: s.status === 'busy',
      currentTask: s.lastTask || `Thread ${s.thread}`,
    });
  }

  // 5. Real live events from ALL discovered gemini.md files across the Mac
  const events: LiveOfficeEvent[] = [];
  const seenEv = new Set<string>();
  const addEvent = (ev: Omit<LiveOfficeEvent, 'id'>) => {
    const id = createHash('sha256').update(`${ev.ts}|${ev.projectName}|${ev.from}|${ev.to}|${ev.text}`).digest('hex').slice(0, 12);
    if (seenEv.has(id)) return;
    seenEv.add(id);
    events.push({id, ...ev});
  };

  // Sort meeting files by most recently modified so newest real activity across ANY project comes first
  const sortedMeetingFiles = meetingFiles
    .map(f => ({f, mtime: statSync(f).mtimeMs}))
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, 8);

  for (const {f: file} of sortedMeetingFiles) {
    const projDir = dirname(file);
    const pName = projectTag(projDir);
    const pKey = pName.slice(1);
    try {
      const content = readFileSync(file, 'utf8');
      const lines = content.split('\n');
      const matched: Array<{ts: string; who: string; body: string}> = [];
      for (const line of lines) {
        const m = LOG_LINE_RE.exec(line.trim());
        if (m) matched.push({ts: m[1]!, who: m[2]!.trim(), body: m[3]!.trim()});
      }
      // Sort by actual MM-DD HH:MM timestamp newest-first so old lines never overshadow fresh handoffs
      matched.sort((a, b) => b.ts.localeCompare(a.ts));
      for (const item of matched.slice(0, 12)) {
        const from = classifyActor(item.who, pKey);
        const inlineId = extractInlineChatId(item.who);
        const {to, kind} = classifyRecipient(from, item.body, currentChair, pKey);
        if (inlineId && from !== 'owner') {
          const prov = from.startsWith('gemini:') ? 'gemini'
            : from.startsWith('codex:') ? 'codex'
            : from.startsWith('claude:') ? 'claude'
            : from.startsWith('staff-gem-') ? 'gemini-chat' : 'chatgpt';
          projectSet.add(pName);
          ensureAgent({
            id: from,
            name: prov === 'gemini' ? 'Gemini' : prov === 'codex' ? 'Codex' : prov === 'claude' ? 'Claude' : prov === 'gemini-chat' ? 'Gemini Chat' : 'ChatGPT',
            kind: prov === 'chatgpt' || prov === 'gemini-chat' ? 'staff' : 'boss',
            provider: prov,
            roleLabel: prov === 'chatgpt' || prov === 'gemini-chat' ? 'Staff' : resting.has(prov as BossRole) ? 'Nghỉ' : currentChair === prov ? 'CHAIR' : 'Boss',
            projectName: pName,
            projectPath: projDir,
            chatId: inlineId,
            online: !resting.has(prov as BossRole),
            resting: resting.has(prov as BossRole),
            busy: false,
            currentTask: shortText(item.body, 70),
          });
        }
        if (from === to) continue;
        addEvent({
          ts: item.ts,
          from,
          to,
          projectName: pName,
          kind,
          text: shortText(item.body),
          source: 'gemini.md',
        });
      }
    } catch {
      // ignore unreadable file
    }
  }

  // 6. Real active batch manifests (e.g. 10-bot @github audit threads with exact conversationId!)
  const answersDir = join(opts.runtimeDir, 'chatgpt-answers');
  if (existsSync(answersDir)) {
    try {
      const manifests = readdirSync(answersDir)
        .filter(f => f.includes('-batch-') && f.endsWith('.json'))
        .map(f => ({f, mtime: statSync(join(answersDir, f)).mtimeMs}))
        .sort((a, b) => b.mtime - a.mtime)
        .slice(0, 2);
      const cutoff = Date.now() - 2 * 3600_000;
      for (const {f, mtime} of manifests) {
        if (mtime < cutoff) continue;
        const data = JSON.parse(readFileSync(join(answersDir, f), 'utf8')) as {
          task?: string;
          meetingFile?: string;
          items?: Array<{thread: string; conversationId: string; messageId: string}>;
        };
        const pPath = data.meetingFile ? dirname(data.meetingFile) : join(opts.home, 'AgentBridge');
        const pName = projectTag(pPath);
        const pKey = pName.slice(1);
        projectSet.add(pName);
        const summaryFile = join(answersDir, f.replace(/\.json$/, '-summary.md'));
        const stillRunning = !existsSync(summaryFile);
        const ts = new Date(mtime).toTimeString().slice(0, 5);
        for (const it of (data.items ?? []).slice(0, 10)) {
          ensureAgent({
            id: it.conversationId,
            name: it.thread.slice(0, 14),
            kind: 'staff',
            provider: 'chatgpt',
            roleLabel: 'ChatGPT @github',
            projectName: pName,
            projectPath: pPath,
            chatId: `${it.conversationId} (${it.messageId.slice(0, 8)})`,
            online: true,
            resting: false,
            busy: stillRunning,
            currentTask: stillRunning ? `Đang chạy lô ${data.task ?? ''}: ${it.thread}` : `Đã xong lô ${data.task ?? ''}: ${it.thread}`,
          });
        }
        if ((data.items?.length ?? 0) > 0) {
          addEvent({
            ts,
            from: `${currentChair}:${pKey}`,
            to: data.items![0]!.conversationId,
            projectName: pName,
            kind: 'handoff',
            text: `Phát lô ${data.items!.length} bot ChatGPT (${data.task ?? 'batch'})`,
            source: 'batch',
          });
        }
      }
    } catch {
      // ignore batch read errors
    }
  }

  // 7. Real company-router debug events
  for (const d of opts.debugEvents.slice(0, 10)) {
    const pName = projectTag(d.project || 'AgentBridge');
    const pKey = pName.slice(1);
    const ts = d.ts.slice(11, 16);
    if (d.action === 'delegate') {
      const staffMatch = /\b(bot-[a-z]+-\d+)\b/i.exec(d.detail);
      addEvent({
        ts,
        from: `${currentChair}:${pKey}`,
        to: staffMatch?.[1] ?? `staff-gpt-${pKey}`,
        projectName: pName,
        kind: 'handoff',
        text: shortText(d.detail),
        source: 'router',
      });
    } else if (d.action === 'escalate') {
      addEvent({
        ts,
        from: `gemini:${pKey}`,
        to: `codex:${pKey}`,
        projectName: pName,
        kind: 'handoff',
        text: shortText(d.detail),
        source: 'router',
      });
    }
  }

  // Global sort newest timestamp first across all projects
  events.sort((a, b) => b.ts.localeCompare(a.ts));
  return {
    liveAgents: [...agents.values()],
    liveActivity: events.slice(0, opts.limit ?? 30),
    activeProjects: [...projectSet].sort(),
  };
}
