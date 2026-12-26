import {timingSafeEqual} from 'node:crypto';
import {appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync} from 'node:fs';
import {dirname, isAbsolute, join, resolve} from 'node:path';
import {CompanyInstincts, type InstinctHint} from './company-instincts.js';
import {bossRoleToCodexTwin, normalizeBossRole, type BossRole, type BossRoleAlias} from './boss-roles.js';
import {resolveCodexThreadOrigin, sameRepository} from './session-router.js';

export type {BossRole};
export type StaffProvider = 'chatgpt' | 'gemini-chat';
export type AutoTool = '@github' | '@websearch' | '@browser';

export interface ChairAssignment {
  role: BossRole;
  id: string;
}

export interface StaffSlot {
  staffId: string;
  provider: StaffProvider;
  thread: string;
  chatUrl?: string;
  project: string;
  topics: string[];
  lastTask: string;
  lastTools: AutoTool[];
  status: 'idle' | 'busy';
  lastUsedAt: number;
}

export interface CompanyState {
  version: 1;
  poolSize: number;
  chairSecret?: string;
  defaultChair: ChairAssignment;
  projectChairs: Record<string, ChairAssignment>;
  resting: BossRole[];
  staff: StaffSlot[];
}

export interface CompanyDebugEvent {
  ts: string;
  action: 'chair_set' | 'chair_claim' | 'chair_rest' | 'delegate' | 'escalate';
  project?: string;
  detail: string;
}

export interface BossProfile {
  role: BossRole;
  name: string;
  title: string;
  duties: string;
  escalateTo?: BossRole;
}

export const BOSS_PROFILES: BossProfile[] = [
  {
    role: 'claude',
    name: 'Claude',
    title: 'Kiểm soát mã nguồn & Duyệt',
    duties: 'Soát code, kiểm soát chất lượng, duyệt PR/thay đổi hoặc nhận task trực tiếp từ Chủ.',
  },
  {
    role: 'codex',
    name: 'Codex Desktop',
    title: 'Quyết định cấp cao & Code khó',
    duties: 'Phụ Claude quyết định kiến trúc cấp cao, viết phần lõi khó, chạy lệnh hệ thống khi Gemini escalate.',
  },
  {
    role: 'codex-cli',
    name: 'Codex CLI',
    title: 'Quyết định cấp cao & Code khó (CLI)',
    duties: 'Nhận task và chạy lệnh độc lập với Codex Desktop, sử dụng phiên và tài khoản CLI riêng.',
  },
  {
    role: 'gemini',
    name: 'Gemini',
    title: 'Giám đốc Kỹ thuật (CTO)',
    duties: 'Điều hành kỹ thuật, triển khai & deploy; việc vướng quyền máy Mac tự escalate sang Codex.',
    escalateTo: 'codex',
  },
];

/** Compact cheat-sheet (<60 tokens) so any AI seeing the bridge for the first time can act immediately. */
export const AI_BLACKBOX_GUIDE =
  'Company black-box: delegate(project, task) auto-matches the right staff chat ID & @github/@websearch/@browser; escalate(codex, task) runs privileged Mac steps; chair(set/rest) switches chair in 1 call. Bosses decide only; never inspect internal bridge files.';

const GITHUB_RE = /\b(github|repo|pr|pull request|commit|branch|diff|merge|patch|code|refactor|bug|test|typescript|python|vitest|tsc|file|src\/|audit|review|module|service|pipeline|endpoint|schema|function|class|soát|mã nguồn)\b/i;
const WEBSEARCH_RE = /\b(search|websearch|tra cứu|tìm kiếm|docs|documentation|latest|mới nhất|so sánh|pricing|news|article|guide|release)\b/i;
const BROWSER_RE = /https?:\/\/\S+|\b(browser|mở trang|trang web|ui|selector|screenshot|render|login|cloudflare|dom)\b/i;
const LEADING_TOOL_RE = /^\s*@(github|websearch|browser)\b/i;

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'your', 'have', 'will', 'not',
  'cho', 'của', 'với', 'trong', 'này', 'các', 'một', 'được', 'làm', 'khi', 'cần', 'không', 'hãy',
]);

/** Automatically selects appropriate ChatGPT/Gemini-chat tools from task intent. */
export function autoSelectTools(task: string, explicit?: AutoTool[]): AutoTool[] {
  if (explicit && explicit.length > 0) return [...new Set(explicit)];
  const picks: AutoTool[] = [];
  if (GITHUB_RE.test(task)) picks.push('@github');
  if (BROWSER_RE.test(task)) picks.push('@browser');
  if (WEBSEARCH_RE.test(task)) picks.push('@websearch');
  return picks;
}

/** Auto-prepends the best-matching tool (@github / @browser / @websearch) when the caller did not specify one. */
export function enrichPromptWithAutoTool(prompt: string): string {
  const trimmed = prompt.trim();
  if (!trimmed || LEADING_TOOL_RE.test(trimmed)) return trimmed;
  const tools = autoSelectTools(trimmed);
  return tools.length > 0 ? `${tools[0]}\n${trimmed}` : trimmed;
}

/** Extracts normalized topic keywords for context matching across related tasks. */
export function extractTopics(text: string): string[] {
  const raw = text.toLowerCase().match(/[a-z0-9][a-z0-9._-]{2,}/g) ?? [];
  const seen = new Set<string>();
  for (const w of raw) {
    if (STOP_WORDS.has(w) || /^\d+$/.test(w)) continue;
    seen.add(w);
    if (seen.size >= 12) break;
  }
  return [...seen];
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'general';
}

export interface StaffMatchResult {
  slot: StaffSlot;
  reused: boolean;
  score: number;
  tools: AutoTool[];
  hints?: InstinctHint[];
}

/**
 * Matches a task to an existing staff member that already holds relevant project/topic context,
 * or allocates a fresh slot from the 100-bot pool when none fits (or `newChat` is true).
 */
export function matchStaffSlot(
  staff: StaffSlot[],
  req: {
    project: string;
    task: string;
    topic?: string;
    prefer?: StaffProvider;
    tools?: AutoTool[];
    newChat?: boolean;
    now?: number;
  },
): StaffMatchResult {
  const now = req.now ?? Date.now();
  const project = req.project.trim() || 'AgentBridge';
  const queryTopics = extractTopics(`${req.topic ?? ''} ${req.task}`);
  const tools = autoSelectTools(req.task, req.tools);

  let best: StaffSlot | undefined;
  let bestScore = -1;

  if (!req.newChat) {
    for (const s of staff) {
      if (s.project !== project) continue;
      if (req.prefer && s.provider !== req.prefer) continue;
      if (s.status === 'busy') continue;
      const overlap = queryTopics.filter(t => s.topics.includes(t)).length;
      // Same project already gives a strong baseline (+2) so related tasks stay in the same chat.
      const score = 2 + overlap * 3;
      if (score > bestScore || (score === bestScore && best && s.lastUsedAt > best.lastUsedAt)) {
        best = s;
        bestScore = score;
      }
    }
  }

  if (best) {
    const mergedTopics = [...new Set([...queryTopics, ...best.topics])].slice(0, 16);
    const updated: StaffSlot = {
      ...best,
      topics: mergedTopics,
      lastTask: req.task.slice(0, 140),
      lastTools: tools,
      lastUsedAt: now,
    };
    return {slot: updated, reused: true, score: bestScore, tools};
  }

  const provider: StaffProvider = req.prefer ?? 'chatgpt';
  const nextIndex = staff.length + 1;
  const staffId = `bot-${provider === 'chatgpt' ? 'gpt' : 'gem'}-${String(nextIndex).padStart(3, '0')}`;
  const topicSlug = slugify(req.topic || queryTopics.slice(0, 2).join('-') || 'main');
  const thread = `${slugify(project)}-${topicSlug}`.slice(0, 64);
  const slot: StaffSlot = {
    staffId,
    provider,
    thread,
    project,
    topics: queryTopics,
    lastTask: req.task.slice(0, 140),
    lastTools: tools,
    status: 'idle',
    lastUsedAt: now,
  };
  return {slot, reused: false, score: 0, tools};
}

/** Normalize exact provider IDs without accepting one provider's ID shape for another. */
function normalizeChairId(role: BossRole, raw: unknown): string {
  const id = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (role === 'gemini') {
    if (!/^(?:c_)?[0-9a-f]{16}$/.test(id)) throw Error('Chair requires a valid exact Gemini chat ID');
    return id.startsWith('c_') ? id : `c_${id}`;
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) {
    throw Error('Chair requires a valid exact session UUID');
  }
  return id;
}

function requireBossRole(raw: unknown): BossRole {
  const role = typeof raw === 'string' ? normalizeBossRole(raw) : undefined;
  if (!role) throw Error('Invalid boss role');
  return role;
}

function requireChairAssignment(value: unknown, scope: string): ChairAssignment {
  if (!value || typeof value !== 'object') {
    throw Error(`Chair unavailable: missing assignment for ${scope}`);
  }
  const {role: rawRole, id} = value as {role?: unknown; id?: unknown};
  const role = typeof rawRole === 'string' ? normalizeBossRole(rawRole) : undefined;
  if (!role) throw Error(`Chair unavailable: invalid exact assignment for ${scope}`);
  try {
    return {role, id: normalizeChairId(role, id)};
  } catch {
    throw Error(`Chair unavailable: invalid exact assignment for ${scope}`);
  }
}

function canonicalProjectPath(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    return absolute;
  }
}

/** Codex chairs must resolve to their own configured twin; an ID's UUID shape alone is not proof. */
function requireChairTarget(assignment: ChairAssignment, project?: string): ChairAssignment {
  const expectedTwin = bossRoleToCodexTwin(assignment.role);
  if (!expectedTwin) return assignment;

  const origin = resolveCodexThreadOrigin(assignment.id);
  if (origin.status !== 'resolved') {
    throw Error(`Chair unavailable: ${assignment.role} target ${assignment.id} is ${origin.status}: ${origin.reason}`);
  }
  if (origin.twin !== expectedTwin) {
    throw Error(`Chair unavailable: ${assignment.role} target belongs to ${origin.twin} home (${origin.home}); expected ${expectedTwin}`);
  }
  if (project && isAbsolute(project)) {
    const expectedProject = canonicalProjectPath(project);
    const targetProject = canonicalProjectPath(origin.cwd);
    if (targetProject !== expectedProject && !sameRepository(targetProject, expectedProject)) {
      throw Error(`Chair unavailable: ${assignment.role} target belongs to project ${origin.cwd}; expected ${project}`);
    }
  }
  return assignment;
}

const DEFAULT_STATE: CompanyState = {
  version: 1,
  poolSize: 100,
  defaultChair: {role: 'gemini', id: 'c_d49651caadc65d24'},
  projectChairs: {
    '/Users/phanan/AgentBridge': {role: 'gemini', id: 'c_d49651caadc65d24'},
    '/Users/phanan/job-apply-os': {role: 'gemini', id: 'c_457f612352b3f7de'},
  },
  resting: ['claude'],
  staff: [],
};

/**
 * Single source of truth for Company Chair switching, Staff context-ID matching,
 * auto tool selection, and centralized 1-file debugging (`runtime/logs/company-router.jsonl`).
 */
export class CompanyRouter {
  private statePath: string;
  private debugPath: string;

  constructor(private runtimeDir: string, private now: () => number = Date.now) {
    this.statePath = join(runtimeDir, 'company-state.json');
    this.debugPath = join(runtimeDir, 'logs', 'company-router.jsonl');
  }

  readState(): CompanyState {
    let raw: string;
    try {
      raw = readFileSync(this.statePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return structuredClone(DEFAULT_STATE);
      throw error;
    }
    const parsed = JSON.parse(raw) as Partial<CompanyState>;
    const projectChairs = Object.fromEntries(
      Object.entries(parsed.projectChairs ?? DEFAULT_STATE.projectChairs).map(([project, chair]) =>
        [project, requireChairAssignment(chair, project)]),
    );
    return {
      version: 1,
      poolSize: parsed.poolSize ?? 100,
      ...(typeof parsed.chairSecret === 'string' && parsed.chairSecret.trim() ? {chairSecret: parsed.chairSecret.trim()} : {}),
      defaultChair: requireChairAssignment(parsed.defaultChair ?? DEFAULT_STATE.defaultChair, 'default'),
      projectChairs,
      resting: Array.isArray(parsed.resting)
        ? [...new Set(parsed.resting.map(requireBossRole))]
        : [...DEFAULT_STATE.resting],
      staff: Array.isArray(parsed.staff) ? parsed.staff : [],
    };
  }

  private writeState(state: CompanyState): void {
    mkdirSync(dirname(this.statePath), {recursive: true, mode: 0o700});
    const tmp = `${this.statePath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 2), {mode: 0o600});
    renameSync(tmp, this.statePath);
  }

  logDebug(action: CompanyDebugEvent['action'], detail: string, project?: string): CompanyDebugEvent {
    const entry: CompanyDebugEvent = {
      ts: new Date(this.now()).toISOString(),
      action,
      ...(project ? {project} : {}),
      detail: detail.slice(0, 300),
    };
    try {
      mkdirSync(dirname(this.debugPath), {recursive: true, mode: 0o700});
      appendFileSync(this.debugPath, JSON.stringify(entry) + '\n', {mode: 0o600});
    } catch {
      // best-effort debug log
    }
    return entry;
  }

  recentDebug(limit = 20): CompanyDebugEvent[] {
    if (!existsSync(this.debugPath)) return [];
    try {
      const lines = readFileSync(this.debugPath, 'utf8').trim().split('\n').filter(Boolean);
      return lines.slice(-limit).reverse().map(l => JSON.parse(l) as CompanyDebugEvent);
    } catch {
      return [];
    }
  }

  /** Resolves only the configured chair; resting, unresolved, or mismatched targets are unavailable. */
  resolveChair(project?: string): ChairAssignment {
    const state = this.readState();
    const hasProjectOverride = !!project && Object.prototype.hasOwnProperty.call(state.projectChairs, project);
    const candidate = hasProjectOverride ? state.projectChairs[project!]! : state.defaultChair;
    if (state.resting.includes(candidate.role)) {
      throw Error(`Chair unavailable: ${candidate.role} is resting`);
    }
    return requireChairTarget(candidate, hasProjectOverride ? project : undefined);
  }

  setChair(rawRole: BossRoleAlias, rawId: string, project?: string): CompanyState {
    const role = requireBossRole(rawRole);
    const id = normalizeChairId(role, rawId);
    const assignment = {role, id};
    requireChairTarget(assignment, project && project !== 'all' ? project : undefined);
    const state = this.readState();
    state.resting = state.resting.filter(r => r !== role);
    if (project && project !== 'all') {
      state.projectChairs = {...state.projectChairs, [project]: assignment};
    } else {
      // Global default changes must not overwrite explicit project bindings.
      state.defaultChair = assignment;
    }
    this.writeState(state);
    this.logDebug('chair_set', `chair → ${role} (${id})`, project ?? 'all');
    return state;
  }

  clearChair(project: string): CompanyState {
    if (!project.trim() || project === 'all') throw Error('Expected a project path');
    const state = this.readState();
    if (Object.prototype.hasOwnProperty.call(state.projectChairs, project)) {
      delete state.projectChairs[project];
      this.writeState(state);
      this.logDebug('chair_set', 'chair → default', project);
    }
    return state;
  }

  setResting(rawRole: BossRoleAlias, resting: boolean): CompanyState {
    const role = requireBossRole(rawRole);
    const state = this.readState();
    const set = new Set(state.resting);
    if (resting) set.add(role);
    else set.delete(role);
    state.resting = [...set];
    this.writeState(state);
    this.logDebug('chair_rest', `${role} → ${resting ? 'resting' : 'active'}`);
    return state;
  }

  /** Verify the owner's secret code (default 0112), hand over Chair to the caller, and optionally rest the old chair role. */
  claimChair(opts: {
    secret: string;
    role: BossRoleAlias;
    id: string;
    project?: string;
    restPrevious?: boolean;
  }): {state: CompanyState; previousChair: ChairAssignment; newChair: ChairAssignment} {
    const provided = (opts.secret ?? '').trim();
    const current = this.readState();
    const expected = (current.chairSecret ?? process.env.OAB_CHAIR_SECRET ?? '0112').trim();
    const a = Buffer.from(provided, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (!provided || a.length !== b.length || !timingSafeEqual(a, b)) {
      throw Error('Mã bí mật Chair không đúng');
    }
    const scope = opts.project && opts.project !== 'all' ? opts.project : undefined;
    const previousChair = scope && Object.prototype.hasOwnProperty.call(current.projectChairs, scope)
      ? current.projectChairs[scope]!
      : current.defaultChair;
    const role = requireBossRole(opts.role);
    const id = normalizeChairId(role, opts.id);
    const newChair: ChairAssignment = {role, id};
    requireChairTarget(newChair, scope);
    const nextState = this.setChair(role, id, opts.project);
    if ((scope ? opts.restPrevious === true : opts.restPrevious !== false) && previousChair.role !== role) {
      const rested = this.setResting(previousChair.role, true);
      this.logDebug('chair_claim', `${previousChair.role} (${previousChair.id}) → ${role} (${id}); old chair rested`, opts.project ?? 'all');
      return {state: rested, previousChair, newChair};
    }
    this.logDebug('chair_claim', `${previousChair.role} (${previousChair.id}) → ${role} (${id})`, opts.project ?? 'all');
    return {state: nextState, previousChair, newChair};
  }

  /** Preview or commit a black-box delegation decision (auto chat-ID match + auto tools). */
  private lookupHints(project: string, task: string): InstinctHint[] {
    try {
      const store = new CompanyInstincts(this.runtimeDir, this.now);
      try {
        return store.selectHints(project, task, 2);
      } finally {
        store.close();
      }
    } catch {
      return [];
    }
  }

  planDelegation(req: {
    project: string;
    task: string;
    topic?: string;
    prefer?: StaffProvider;
    tools?: AutoTool[];
    newChat?: boolean;
  }): StaffMatchResult {
    const state = this.readState();
    const match = matchStaffSlot(state.staff, {...req, now: this.now()});
    const hints = this.lookupHints(req.project, req.task);
    return hints.length ? {...match, hints} : match;
  }

  commitDelegation(req: {
    project: string;
    task: string;
    topic?: string;
    prefer?: StaffProvider;
    tools?: AutoTool[];
    newChat?: boolean;
  }): StaffMatchResult {
    const state = this.readState();
    const match = matchStaffSlot(state.staff, {...req, now: this.now()});
    const hints = this.lookupHints(req.project, req.task);
    const idx = state.staff.findIndex(s => s.staffId === match.slot.staffId);
    if (idx >= 0) state.staff[idx] = match.slot;
    else state.staff.push(match.slot);
    this.writeState(state);
    this.logDebug(
      'delegate',
      `${match.reused ? 'reused' : 'new'} ${match.slot.staffId} (${match.slot.provider}, thread=${match.slot.thread}, tools=${match.tools.join(',') || 'none'}, hints=${hints.length})`,
      req.project,
    );
    return hints.length ? {...match, hints} : match;
  }
}
