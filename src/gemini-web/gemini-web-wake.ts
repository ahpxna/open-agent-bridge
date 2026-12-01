import {execFile} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync} from 'node:fs';
import {dirname, isAbsolute, join, resolve} from 'node:path';
import {type Locator, type Page} from 'playwright-core';
import {GeminiBrowser, profileInUse} from './gemini-browser.js';
import {writeEvent} from '../shared/events.js';
import {macDialog} from './codex-accounts.js';
import {companyBoss, normalizeBossId, readCompany, setCompanyBoss} from './company-roster.js';
import {CompanyRouter} from './company-router.js';
import {nonGeminiContent} from './gemini-file-watch.js';
import {readRegularMeetingFile} from './meeting-file.js';
import {parseMeetingFile} from './meeting-watch.js';

const CHAT_ID_RE = /c_([0-9a-f]{16})/;
const OPEN_STATUS_RE = /^(open|doing)\b/i;
const COOLDOWN_MS = 60_000;
const DEBOUNCE_MS = 20_000;
const QUOTA_COOLDOWN_MS = 15 * 60_000;
const NAV_TIMEOUT_MS = 30_000;
const READY_TIMEOUT_MS = 20_000;
const TOTAL_TIMEOUT_MS = 60_000;
const POST_SEND_WAIT_MS = 10_000;
const HISTORY_TIMEOUT_MS = 12_000;
const QUOTA_RE = /(?:usage|rate)\s+limit|limit\s+reached|reached\s+your\s+limit|available\s+again|try\s+again\s+(?:later|at|in)|hết\s+lượt|đã\s+đạt\s+đến\s+hạn\s+mức/i;

export type WakeSendResult =
  | 'sent'
  | 'busy'
  | 'quota'
  | 'logged_out'
  | 'captcha'
  | 'chat_not_found'
  | 'no_send_box'
  | 'error';

type PauseReason = Extract<WakeSendResult, 'logged_out' | 'captcha' | 'chat_not_found' | 'no_send_box' | 'error'>;

function isPauseReason(reason: WakeSendResult | undefined): reason is PauseReason {
  return reason === 'logged_out' || reason === 'captcha' || reason === 'chat_not_found' || reason === 'no_send_box' || reason === 'error';
}

export interface ChatToWake {
  chat: string;
  task: string;
}

function extractChatId(lines: string[], start: number, end: number): string | undefined {
  let headerEnd = end;
  for (let i = start + 1; i < end; i++) {
    if (/^###\s/.test(lines[i])) {
      headerEnd = i;
      break;
    }
  }
  for (let i = start + 1; i < headerEnd; i++) {
    if (/^\s*Gemini:/i.test(lines[i])) {
      const m = CHAT_ID_RE.exec(lines[i]);
      if (m) return m[1];
    }
  }
  for (let i = start + 1; i < headerEnd; i++) {
    if (/^\s*From:/i.test(lines[i])) {
      const m = CHAT_ID_RE.exec(lines[i]);
      if (m) return m[1];
    }
  }
  return undefined;
}

/**
 * Pure diff over a gemini.md meeting file. A TASK wakes its Gemini chat when someone other than
 * Gemini adds a Log line, or when it is new and its Log is not Gemini's alone (Gemini opening a
 * TASK or editing its own Result never wakes itself). `prev` undefined = first look: baseline only.
 */
export function chatsToWake(
  prev: Record<string, string> | undefined,
  text: string,
  routed: (line: string) => boolean = () => false,
  fallbackChat?: string,
): {next: Record<string, string>; chats: ChatToWake[]} {
  const lines = text.split('\n');
  const next: Record<string, string> = {};
  const chats: ChatToWake[] = [];

  for (const task of parseMeetingFile(text)) {
    const log = task.log === undefined ? [] : lines.slice(task.log + 1, task.end).filter(l => /^\s*-\s*\[/.test(l));
    const others = log.filter(line => {
      if (/^\s*-\s*\[[^\]]*\]\s*ChatGPT(?:\s*\([^)]*\))?:/i.test(line)) return !!task.geminiChair && /@chair\b/i.test(line);
      return !routed(line) && !!nonGeminiContent(line).trim();
    });
    const hash = createHash('sha256').update(others.join('\n'), 'utf8').digest('hex');
    next[task.id] = hash;

    if (!prev || !OPEN_STATUS_RE.test(task.status)) continue;
    const isNew = !Object.hasOwn(prev, task.id);
    if (isNew ? log.length > 0 && others.length === 0 : prev[task.id] === hash) continue;
    const chat = task.geminiSession ?? extractChatId(lines, task.start, task.end) ?? fallbackChat;
    if (chat) chats.push({chat, task: task.id});
  }
  return {next, chats};
}

interface DueEntry {
  at: number;
  task: string;
  file: string;
  retried?: true;
  taskWake?: true;
  direct?: DirectWake;
}

interface DirectWake {id: string; chat: string; prompt: string}
const wakeKey = (chat: string, entry: DueEntry) => entry.direct ? `direct:${entry.direct.id}` : chat;

/** Set by a failed send: nothing is sent until the user logs in again (login Chrome opened, then quit). */
interface Paused {
  reason: PauseReason;
  chat: string;
  entry?: DueEntry;
  at: number;
  loginSeen?: true;
}

interface WakeState {
  files: Record<string, Record<string, string>>;
  due: Record<string, DueEntry>;
  sentAt: Record<string, number>;
  quotaUntil?: Record<string, number>;
  projectChats?: Record<string, string>;
  paused?: Paused;
}

const FAILURE_TEXT: Partial<Record<WakeSendResult, string>> = {
  logged_out: 'phiên đăng nhập Gemini của bridge đã hết hạn',
  captcha: 'Google đang hỏi captcha',
  chat_not_found: 'không thấy chat này trên Gemini web (ID sai hoặc chat trống)',
  no_send_box: 'không gửi được tin (không thấy ô gửi)',
  error: 'Chrome chạy ngầm bị lỗi',
};
const LATER = 'Để sau', RELOGIN = 'Đăng nhập lại';

/** One popup per failure, like the Codex quota one. "Đăng nhập lại" opens the login Chrome on that chat. */
async function askUser(profileDir: string, chat: string, task: string, result: WakeSendResult): Promise<string | null> {
  const why = FAILURE_TEXT[result] ?? result;
  const pick = await macDialog(
    `Gemini web: ${why} (${chat ? `chat ${chat}, TASK ${task}` : task}).\n\nBridge đã dừng gửi tin Gemini web và sẽ không tự thử lại. Đăng nhập lại rồi thoát hẳn Chrome đó (Cmd+Q) thì bridge chạy tiếp.`,
    [LATER, RELOGIN],
  );
  if (pick === RELOGIN)
    await new Promise<void>(res => execFile('open', ['-na', 'Google Chrome', '--args', `--user-data-dir=${profileDir}`, chat ? `https://gemini.google.com/app/${chat}` : 'https://gemini.google.com/app'], () => res()));
  return pick;
}

async function isVisible(locator: Locator): Promise<boolean> {
  try {
    return await locator.first().isVisible();
  } catch {
    return false;
  }
}

async function findSendBox(page: Page): Promise<Locator | undefined> {
  const primary = page.locator('rich-textarea [contenteditable="true"][role="textbox"]').first();
  if (await isVisible(primary)) return primary;
  const fallback = page.locator('[contenteditable="true"][role="textbox"]').first();
  if (await isVisible(fallback)) return fallback;
  return undefined;
}

async function isLoggedOut(page: Page): Promise<boolean> {
  try {
    if (new URL(page.url()).hostname === 'accounts.google.com') return true;
  } catch {
    // ignore malformed URL
  }
  if (await isVisible(page.getByRole('link', {name: /^\s*sign in\s*$/i}))) return true;
  if (await isVisible(page.getByRole('button', {name: /^\s*sign in\s*$/i}))) return true;
  return false;
}

async function isCaptcha(page: Page): Promise<boolean> {
  if (page.url().includes('/sorry/')) return true;
  try {
    return (await page.locator('iframe[src*="recaptcha"]').count()) > 0;
  } catch {
    return false;
  }
}

async function isQuotaLimited(page: Page): Promise<boolean> {
  try {
    // Read the composer notice, not quoted limit text in a previous reply.
    const text = await page.locator('.input-area-container').innerText({timeout: 1_000});
    return QUOTA_RE.test(text);
  } catch {
    return false;
  }
}

const normalizeMessage = (text: string) => text.replace(/\s+/g, ' ').trim();

async function lastBubbleHasWakeUp(page: Page, directMessage?: string): Promise<boolean> {
  const selectors = [
    'user-query',
    '.user-query-container',
    '[data-test-id="user-query"]',
    '.query-text',
  ];
  for (const sel of selectors) {
    try {
      const loc = page.locator(sel);
      const count = await loc.count();
      if (count > 0) {
        const text = (await loc.nth(count - 1).innerText({timeout: 2_000})).trim();
        if (directMessage === undefined ? /@AgentBridge|wake up/i.test(text)
          : normalizeMessage(text) === normalizeMessage(directMessage)) return true;
      }
    } catch {
      // try next selector
    }
  }
  return false;
}

async function sendOnce(chat: string, browser: GeminiBrowser, prompt?: string): Promise<WakeSendResult> {
  const directMessage = prompt;
  try {
    return await browser.withPage(TOTAL_TIMEOUT_MS, async (page): Promise<WakeSendResult> => {
      const expectedPath = `/app/${chat}`;
      await page.goto(`https://gemini.google.com${expectedPath}`, {
        waitUntil: 'domcontentloaded',
        timeout: NAV_TIMEOUT_MS,
      });

      const deadline = Date.now() + READY_TIMEOUT_MS;
      let box: Locator | undefined;
      let redirectedAway = false;

      while (Date.now() < deadline) {
        if (await isLoggedOut(page)) return 'logged_out';
        if (await isCaptcha(page)) return 'captcha';

        let pathname = '';
        try {
          pathname = new URL(page.url()).pathname;
        } catch {
          pathname = '';
        }

        if (pathname === expectedPath) {
          if (await isVisible(page.locator('button[aria-label*="Stop"]'))) return 'busy';
          box = await findSendBox(page);
          if (box) break;
        } else if (await findSendBox(page)) {
          redirectedAway = true;
          break;
        }
        await page.waitForTimeout(400);
      }

      if (await isLoggedOut(page)) return 'logged_out';
      if (await isCaptcha(page)) return 'captcha';

      let finalPath = '';
      try {
        finalPath = new URL(page.url()).pathname;
      } catch {
        finalPath = '';
      }
      if (redirectedAway || finalPath !== expectedPath) return 'chat_not_found';
      // The send box shows before the history: wait for it, so the busy check and the count are real.
      const queries = page.locator('user-query');
      for (const end = Date.now() + HISTORY_TIMEOUT_MS; Date.now() < end && (await queries.count()) === 0;) await page.waitForTimeout(400);
      // An id that is not a real web chat opens an empty new chat: typing there would start a new conversation.
      if ((await queries.count()) === 0 || new URL(page.url()).pathname !== expectedPath) return 'chat_not_found';
      if (await isQuotaLimited(page)) return 'quota';
      if (await isVisible(page.locator('button[aria-label*="Stop"]'))) return 'busy';
      if (!box) box = await findSendBox(page);
      if (!box) return 'no_send_box';
      // Resume only a bridge wake left unsent by the previous version. Preserve other drafts.
      const draft = (await box.innerText()).trim();
      if (directMessage !== undefined) {
        if (draft && normalizeMessage(draft) !== normalizeMessage(directMessage)) return 'busy';
      } else if (draft && draft !== 'wake up' && draft !== '@AgentBridge wake up') return 'busy';

      const before = await queries.count();
      await box.click();
      if (directMessage !== undefined) {
        if (!draft) await box.fill(directMessage);
      } else if (draft === '@AgentBridge wake up') await box.fill('wake up');
      else if (!draft) await page.keyboard.type('wake up');
      await page.waitForTimeout(300);
      if (new URL(page.url()).pathname !== expectedPath) return 'chat_not_found';
      await page.keyboard.press('Enter');
      const sendStart = Date.now();
      let retriedEnter = false;
      for (const end = sendStart + POST_SEND_WAIT_MS; Date.now() < end;) {
        if ((await queries.count()) > before && (await lastBubbleHasWakeUp(page, directMessage))) {
          if (new URL(page.url()).pathname !== expectedPath) return 'chat_not_found';
          // Give the web turn 3s to commit cleanly before closing headless Chrome.
          await page.waitForTimeout(3_000);
          return 'sent';
        }
        if (!retriedEnter && (await queries.count()) === before && Date.now() - sendStart >= 1_200) {
          retriedEnter = true;
          if (new URL(page.url()).pathname !== expectedPath) return 'chat_not_found';
          await page.keyboard.press('Enter').catch(() => undefined);
        }
        await page.waitForTimeout(400);
      }
      return (await isQuotaLimited(page)) ? 'quota' : 'no_send_box';
    });
  } catch {
    return 'error';
  }
}

/** Black-box wake enqueue API: any MCP tool, HTTP endpoint, boss, or employee can wake a project's Gemini chat
 * using an explicitly registered project chat ID. */
function resolveProjectGeminiChat(stateDir: string, projectDir: string, cached?: string): string | undefined {
  try {
    const chair = new CompanyRouter(stateDir).readState().projectChairs[projectDir];
    if (chair?.role === 'gemini' && chair.id) {
      const m = CHAT_ID_RE.exec(chair.id);
      if (m) return m[1]!;
    }
  } catch { /* fallback below */ }
  const roster = readCompany(stateDir);
  return companyBoss(roster, projectDir, 'gemini')?.replace(/^c_/, '') ?? cached;
}

export function requestGeminiWake(
  stateDir: string,
  projectDir: string,
  note?: string,
): {chat: string; project: string; file: string} {
  const file = join(projectDir, 'gemini.md');
  let cached: string | undefined;
  try {
    const parsed = JSON.parse(readFileSync(join(stateDir, 'gemini-web-wake.json'), 'utf8')) as Partial<WakeState>;
    cached = parsed.projectChats?.[projectDir];
  } catch { /* ignore */ }
  const chat = resolveProjectGeminiChat(stateDir, projectDir, cached);
  if (!chat) throw Error('No Gemini chat ID configured for this project; provide the existing chat link');
  mkdirSync(stateDir, {recursive: true, mode: 0o700});
  appendFileSync(
    join(stateDir, 'gemini-wake-requests.jsonl'),
    JSON.stringify({chat, project: projectDir, file, task: note?.trim() || 'api-wake', at: Date.now()}) + '\n',
    {mode: 0o600},
  );
  return {chat, project: projectDir, file};
}

/** The Gemini roster is project-scoped and belongs to the dashboard's global namespace.
 * A default, cached wake, native route title or unverified chair is not an exact binding. */
function verifyDirectGeminiTarget(stateDir: string, projectDir: string, sessionId: string): string {
  if (!/^c_[0-9a-f]{16}$/.test(sessionId) || !isAbsolute(projectDir)) throw Error('Invalid Gemini session or project');
  const project = realpathSync(projectDir);
  if (!statSync(project).isDirectory()) throw Error('Gemini project is not a directory');
  const bindings = Object.entries(readCompany(stateDir).projects).flatMap(([path, roles]) => {
    if (!roles.gemini || !isAbsolute(path)) return [];
    let canonical: string;
    try { canonical = realpathSync(path); } catch { canonical = resolve(path); }
    return [{project: canonical, id: normalizeBossId('gemini', roles.gemini)}];
  });
  if (!bindings.some(b => b.project === project && b.id === sessionId) ||
      bindings.some(b => (b.id === sessionId && b.project !== project) || (b.project === project && b.id !== sessionId))) {
    throw Error('Gemini session is not uniquely bound to the selected project');
  }
  return project;
}

/** Keep private direct prompts out of the shared meeting/bell routing path. */
export function requestDirectGeminiWake(stateDir: string, projectDir: string, sessionId: string, prompt: string):
  {chat: string; project: string; file: string} {
  const project = verifyDirectGeminiTarget(stateDir, projectDir, sessionId);
  const chat = sessionId.slice(2), file = join(project, 'gemini.md');
  const direct: DirectWake = {id: randomUUID(), chat, prompt};
  mkdirSync(stateDir, {recursive: true, mode: 0o700});
  appendFileSync(join(stateDir, 'gemini-wake-requests.jsonl'),
    JSON.stringify({chat, project, file, task: 'dashboard-direct', direct, at: Date.now()}) + '\n', {mode: 0o600});
  return {chat, project, file};
}

/** A reply belongs to its TASK's explicit chair, never a project-wide or latest-chat guess. */
export function requestTaskChairWake(stateDir: string, file: string, id: string): void {
  const read = readRegularMeetingFile(file);
  if (!read) return;
  const task = parseMeetingFile(read.text).find(t => t.id === id);
  if (!task?.geminiChair || !OPEN_STATUS_RE.test(task.status)) return;
  const chat = task.geminiSession ?? extractChatId(read.text.split('\n'), task.start, task.end);
  if (!chat) return;
  mkdirSync(stateDir, {recursive: true, mode: 0o700});
  const hash = chatsToWake(undefined, read.text).next[id];
  appendFileSync(join(stateDir, 'gemini-wake-requests.jsonl'), JSON.stringify({chat, file, task: id, hash, taskWake: true, at: Date.now()}) + '\n', {mode: 0o600});
}

export class GeminiWebWake {
  private statePath: string;
  private profileDir: string;
  readonly browser: GeminiBrowser;
  private state: WakeState = {files: {}, due: {}, sentAt: {}};

  constructor(
    private stateDir: string,
    private now: () => number = Date.now,
  ) {
    this.statePath = join(stateDir, 'gemini-web-wake.json');
    this.profileDir = join(stateDir, 'gemini-web-profile');
    this.browser = new GeminiBrowser(this.profileDir);
    try {
      const parsed = JSON.parse(readFileSync(this.statePath, 'utf8')) as Partial<WakeState>;
      this.state = {
        files: parsed.files ?? {},
        due: parsed.due ?? {},
        sentAt: parsed.sentAt ?? {},
        quotaUntil: parsed.quotaUntil ?? {},
        projectChats: parsed.projectChats ?? {},
        ...(parsed.paused && isPauseReason(parsed.paused.reason) ? {paused: parsed.paused} : {}),
      };
    } catch {
      // Fresh state: first scan establishes baseline without waking.
    }
  }

  scan(files: string[], routed: (file: string, line: string) => boolean = () => false): void {
    const next: WakeState = structuredClone(this.state);
    let dirty = false;
    const now = this.now();
    for (const file of files) {
      const read = readRegularMeetingFile(file);
      if (!read) continue;
      const prev = next.files[file];
      const projectDir = dirname(file);
      const fallback = resolveProjectGeminiChat(this.stateDir, projectDir, next.projectChats?.[projectDir]);
      const {next: nextHashes, chats} = chatsToWake(prev, read.text, line => routed(file, line), fallback);
      if (JSON.stringify(prev) !== JSON.stringify(nextHashes)) {
        next.files[file] = nextHashes;
        dirty = true;
      }
      for (const {chat, task} of chats) {
        const lastSent = next.sentAt[chat] ?? 0;
        // Debounce 20s so back-to-back writes in gemini.md coalesce into one wake (keep COOLDOWN_MS at 60s).
        next.due[chat] = {at: Math.max(now + DEBOUNCE_MS, lastSent + COOLDOWN_MS), task, file, taskWake: true};
        dirty = true;
      }
    }

    if (dirty) this.commit(next);
  }

  /** Called only by the relay; preserves the existing cooldown, pause and browser ownership. */
  enqueueCompanyWake(chat: string, task: string, file: string): void {
    const next = structuredClone(this.state);
    next.due[chat] = {at: Math.max(this.now(), (next.sentAt[chat] ?? 0) + COOLDOWN_MS), task, file};
    this.commit(next);
  }

  get paused(): boolean { return !!this.state.paused; }

  /** Employee failures share the same persisted pause, but must never enqueue a wake. */
  async pauseChat(reason: PauseReason): Promise<void> {
    if (this.state.paused) return;
    this.commit({...structuredClone(this.state), paused: {reason, chat: '', at: this.now()}});
    const pick = await askUser(this.profileDir, '', 'Gemini chat', reason);
    writeEvent({component: 'gemini_web_wake', step: 'popup', event: pick === RELOGIN ? 'relogin' : 'later', outcome: 'skip', error_code: null, message: `Gemini chat: ${pick ?? 'no answer'}`});
  }

  private ingestWakeRequests(): void {
    const reqPath = join(this.stateDir, 'gemini-wake-requests.jsonl');
    if (!existsSync(reqPath)) return;
    const tmp = `${reqPath}.${process.pid}.drain`;
    try { renameSync(reqPath, tmp); } catch { return; }
    let raw = '';
    try { raw = readFileSync(tmp, 'utf8'); } catch { return; }
    finally { try { unlinkSync(tmp); } catch { /* ignore */ } }
    const next: WakeState = structuredClone(this.state);
    let dirty = false;
    const now = this.now();
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const req = JSON.parse(line) as {chat?: string; task?: string; file?: string; hash?: string; taskWake?: true; direct?: DirectWake};
        if (!req.chat || !req.file) continue;
        if (req.direct && (req.taskWake || req.direct.chat !== req.chat ||
            !/^[0-9a-f-]{36}$/.test(req.direct.id) || typeof req.direct.prompt !== 'string' || !req.direct.prompt.trim())) continue;
        if (req.taskWake && req.task && req.hash) {
          // A direct answer wake consumes the same snapshot as scan(), without hiding later edits.
          const read = readRegularMeetingFile(req.file);
          const hash = read && chatsToWake(undefined, read.text).next[req.task];
          if (hash === req.hash) next.files[req.file] = {...next.files[req.file], [req.task]: hash};
        }
        const lastSent = next.sentAt[req.chat] ?? 0;
        const entry: DueEntry = {at: Math.max(now, lastSent + COOLDOWN_MS), task: req.task || 'api-wake', file: req.file,
          ...(req.taskWake ? {taskWake: true} : {}), ...(req.direct ? {direct: req.direct} : {})};
        next.due[wakeKey(req.chat, entry)] = entry;
        dirty = true;
      } catch { /* skip malformed line */ }
    }
    if (dirty) this.commit(next);
  }

  async flush(): Promise<void> {
    this.ingestWakeRequests();
    const mode = (process.env.OAB_GEMINI_WAKE_MODE ?? 'web').trim().toLowerCase();
    if (mode === 'notify') {
      // Optional desktop-only mode keeps Connected Folders on the local Gemini app.
      // Submitting from web pulls the Gemini Desktop Task chat onto Google's cloud Linux VM
      // and drops macOS Connected Folders. Fire a passive macOS notification instead.
      const entries = Object.entries(this.state.due);
      const now = this.now();
      let dirty = false;
      const next: WakeState = structuredClone(this.state);
      for (const [chat, entry] of entries) {
        // A passive notification cannot deliver a private direct prompt.
        if (entry.direct || entry.at > now) continue;
        if (JSON.stringify(next.due[chat]) === JSON.stringify(entry)) delete next.due[chat];
        next.sentAt[chat] = now;
        dirty = true;
        const safeTask = entry.task.replace(/["\\]/g, '');
        execFile('osascript', ['-e', `display notification "TASK ${safeTask} có cập nhật mới — mở Gemini.app để chạy cục bộ (giữ Connected Folders)" with title "Agent Bridge → Gemini"`], () => undefined);
        writeEvent({
          component: 'gemini_web_wake',
          step: 'notify',
          event: 'notified_desktop',
          outcome: 'ok',
          error_code: null,
          message: `${entry.task} (${entry.file}) → desktop notify (avoid cloud web pull for ${chat})`,
        });
      }
      if (dirty) this.commit(next);
      return;
    }
    if (!existsSync(this.profileDir)) return;
    await this.browser.exclusive(() => this.flushLocked());
  }

  private async flushLocked(): Promise<void> {
    if (!this.resume()) return;
    const entries = Object.entries(this.state.due);
    for (const [key, entry] of entries) {
      const chat = entry.direct?.chat ?? key;
      const lastSent = this.state.sentAt[chat];
      if (Math.max(entry.at, lastSent === undefined ? 0 : lastSent + COOLDOWN_MS, this.state.quotaUntil?.[chat] ?? 0) > this.now()) continue;
      if (entry.direct) {
        try { verifyDirectGeminiTarget(this.stateDir, dirname(entry.file), 'c_' + chat); }
        catch {
          const next = structuredClone(this.state);
          delete next.due[key];
          this.commit(next);
          writeEvent({component: 'gemini_web_wake', step: 'send', event: 'binding_invalid', outcome: 'error',
            error_code: 'binding_invalid', message: `Direct Gemini binding changed: ${chat} (${entry.file})`});
          continue;
        }
      }
      if (entry.taskWake) {
        const read = readRegularMeetingFile(entry.file);
        const task = read && parseMeetingFile(read.text).find(t => t.id === entry.task);
        const expected = task && (task.geminiSession ?? extractChatId(read!.text.split('\n'), task.start, task.end)
          ?? resolveProjectGeminiChat(this.stateDir, dirname(entry.file)));
        if (!task || !OPEN_STATUS_RE.test(task.status) || expected !== chat) {
          const next = structuredClone(this.state);
          delete next.due[key];
          this.commit(next);
          continue;
        }
      }
      if (profileInUse(this.profileDir)) continue;

      const projectDir = dirname(entry.file);
      const targetChat = chat;
      let result: WakeSendResult;
      if (!/^[0-9a-f]{16}$/.test(targetChat)) {
        result = 'chat_not_found';
      } else {
        result = await sendOnce(targetChat, this.browser, entry.direct?.prompt);
      }
      const now = this.now();
      const next: WakeState = structuredClone(this.state);
      // A newer wake queued by scan() while this one was sending stays due.
      if (JSON.stringify(next.due[key]) === JSON.stringify(entry)) delete next.due[key];
      if (result === 'sent') delete next.quotaUntil?.[chat];
      if (result === 'sent' && !entry.direct && !targetChat.startsWith('auto:')) {
        next.projectChats = {...(next.projectChats ?? {}), [projectDir]: targetChat};
        try { setCompanyBoss('gemini', 'c_' + targetChat, projectDir, this.stateDir); } catch { /* best-effort */ }
      }

      if (result === 'sent' || result === 'busy') {
        next.sentAt[chat] = now;
        if (targetChat !== chat) next.sentAt[targetChat] = now;
      }
      if (result === 'busy' && !entry.retried && !next.due[key]) {
        next.due[key] = {...entry, at: now + COOLDOWN_MS, retried: true};
      }
      // Quota can expire by itself; browser/send failures require the user's intervention.
      const transient = result === 'quota';
      if (transient) {
        next.quotaUntil = {...next.quotaUntil, [chat]: now + QUOTA_COOLDOWN_MS};
        next.sentAt[chat] = now;
        next.due[key] = {...entry, at: now + QUOTA_COOLDOWN_MS};
      }
      const shouldPause = isPauseReason(result);
      if (isPauseReason(result)) next.paused = {reason: result, chat: targetChat, entry, at: now};
      this.commit(next);

      const chatLabel = targetChat !== chat ? `${chat}→${targetChat}` : targetChat;
      if (result === 'sent') {
        writeEvent({
          component: 'gemini_web_wake',
          step: 'send',
          event: 'sent',
          outcome: 'ok',
          error_code: null,
          message: `${entry.task} (${entry.file}) → ${chatLabel}`,
        });
      } else if (result === 'busy') {
        writeEvent({
          component: 'gemini_web_wake',
          step: 'send',
          event: 'busy',
          outcome: 'wait',
          error_code: null,
          message: `${entry.task} (${entry.file}) → ${chatLabel}${entry.retried ? ' (already retried)' : ' (re-queued 60s)'}`,
        });
      } else if (transient) {
        const mins = Math.round(QUOTA_COOLDOWN_MS / 60_000);
        writeEvent({
          component: 'gemini_web_wake',
          step: 'send',
          event: result,
          outcome: 'wait',
          error_code: result,
          message: `${entry.task} (${entry.file}) → ${chatLabel}: ${result}; auto-retry in ${mins}m`,
        });
      } else {
        writeEvent({
          component: 'gemini_web_wake',
          step: 'send',
          event: result,
          outcome: 'error',
          error_code: result,
          message: `${entry.task} (${entry.file}) → ${chatLabel}: ${result}${shouldPause ? '; paused until the user logs in again' : '; not paused'}`,
        });
        if (!shouldPause) continue;
        const pick = await askUser(this.profileDir, targetChat, entry.task, result);
        writeEvent({component: 'gemini_web_wake', step: 'popup', event: pick === RELOGIN ? 'relogin' : 'later', outcome: 'skip', error_code: null, message: `${chatLabel}: ${pick ?? 'no answer'}`});
        return;
      }
    }
  }

  /** While paused nothing is sent. Clearing `paused` on disk, or opening and quitting a login Chrome
   * on the profile, ends the pause and sends the pending wake once more. */
  private resume(): boolean {
    const p = this.state.paused;
    if (!p) return true;
    try {
      const disk = JSON.parse(readFileSync(this.statePath, 'utf8')) as Partial<WakeState>;
      if (!disk.paused) {
        const next: WakeState = structuredClone(this.state);
        delete next.paused;
        if (p.entry) next.due[wakeKey(p.chat, p.entry)] ??= {...p.entry, at: this.now()};
        this.commit(next);
        writeEvent({component: 'gemini_web_wake', step: 'resume', event: 'resumed', outcome: 'ok', error_code: null, message: `cleared on disk after ${p.reason}; resending to ${p.chat}`});
        return true;
      }
    } catch { /* ignore unreadable disk state */ }
    const inUse = profileInUse(this.profileDir);
    if (inUse || !p.loginSeen) {
      if (inUse && !p.loginSeen) this.commit({...structuredClone(this.state), paused: {...p, loginSeen: true}});
      return false;
    }
    const next: WakeState = structuredClone(this.state);
    delete next.paused;
    if (p.entry) next.due[wakeKey(p.chat, p.entry)] ??= {...p.entry, at: this.now()};
    this.commit(next);
    writeEvent({component: 'gemini_web_wake', step: 'resume', event: 'resumed', outcome: 'ok', error_code: null, message: `after ${p.reason}${p.entry ? `; resending to ${p.chat}` : ''}`});
    return true;
  }

  private commit(next: WakeState): void {
    mkdirSync(dirname(this.statePath), {recursive: true, mode: 0o700});
    const tmp = `${this.statePath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(next), {mode: 0o600});
    renameSync(tmp, this.statePath);
    this.state = next;
  }
}
