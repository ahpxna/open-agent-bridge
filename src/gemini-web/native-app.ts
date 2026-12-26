import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtempSync, readFileSync, realpathSync, writeFileSync, rmSync} from 'node:fs';
import {workerStatusPath, type WorkerStatus} from './worker-status.js';
import {tmpdir} from 'node:os';
import {basename, dirname, join} from 'node:path';
import {NativeWorkflow} from './native-workflow.js';
import {GeminiFileWatch, geminiFileWakeText, hasActiveMeetingWaiter, type GeminiFileWake} from './gemini-file-watch.js';
import {tryUiLock} from './ui-lock.js';
import {DEFAULT_OVERSIGHT_SILENCE_MS, type GeminiWebStore, type StuckCause, type WebJob} from './store.js';
import {eventStep, messageContext, tracedDriver, withEventContext, writeEvent} from '../shared/events.js';

const exec = promisify(execFile);
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

export interface AxNode {
  path: string; role: string; subrole?: string; title?: string; desc?: string; value?: string;
  id?: string; help?: string; placeholder?: string; mark?: string; enabled?: boolean; focused?: boolean; selected?: boolean; n?: number;
  /** Menu item shortcut: key and AX modifier bits (1 shift, 2 option, 4 control, 8 no command). */
  cmd?: string; mods?: string;
  /** A control's AX actions, comma-separated (e.g. "AXPress,AXShowMenu"). */
  actions?: string;
}
/** Accessibility primitives of tools/gemini-driver (fixed to the Gemini app). */
export interface GeminiDriver {
  activate(): Promise<void>;
  tree(depth?: number, valueChars?: number): Promise<AxNode[]>;
  press(path: string, role: string, label?: string): Promise<void>;
  type(path: string, role: string, text: string): Promise<string>;
  /** Empty a text box (used only for the bridge's own stale handoff draft). */
  clear?(path: string, role: string): Promise<void>;
  /** Put the whole text into a box at once (AXValue); returns the box's value prefix.
   * Preferred over `type`: per-key events can be dropped when sent fast. */
  setText?(path: string, role: string, text: string): Promise<string>;
  key(name: 'return' | 'escape'): Promise<void>;
  frontApp(): Promise<string | undefined>;
  restore(app: string | undefined): Promise<void>;
}
export const label = (n: AxNode) => n.title || n.desc || n.value || n.help || '';
const all = (n: AxNode) => [n.title, n.desc, n.value, n.help, n.placeholder, n.id].filter(Boolean).join(' | ');

/** Bringing Gemini forward would switch the user's screen while they use the computer. */
export class ScreenInUse extends Error {}
/** Runs ArgonGeminiDriver.app through LaunchServices (`open -W`), so the helper app —
 * not the bridge's node process — holds the Accessibility grant. `mayActivate` decides
 * whether an operation may start by bringing a hidden Gemini window forward. */
export function appDriver(appPath: string, opts: {mayActivate?: () => Promise<boolean>; noStealFocus?: boolean} = {}): GeminiDriver {
  const call = async (args: string[], text?: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'argon-driver-'));
    const out = join(dir, 'out.json');
    try {
      const extra = text === undefined ? [] : [join(dir, 'in.txt')];
      if (text !== undefined) writeFileSync(extra[0], text, {mode: 0o600});
      // `open -W` fails ("Unable to block on applications") when the helper exits before it
      // can wait on it; the helper's result file is the source of truth either way.
      let launchError: unknown;
      await exec('/usr/bin/open', ['-n', '-W', '-g', '-a', appPath, '--args', out, ...args, ...extra], {timeout: 90_000}).catch(e => { launchError = e; });
      for (const deadline = Date.now() + (launchError ? 10_000 : 60_000); ; await sleep(100)) {
        let r: any;
        try { r = JSON.parse(readFileSync(out, 'utf8')); }
        catch { if (Date.now() > deadline) throw Error('Gemini driver gave no result' + (launchError ? ': ' + String(launchError) : '')); continue; }
        if (!r.ok) throw Error('Gemini driver: ' + r.error);
        return r;
      }
    } finally { rmSync(dir, {recursive: true, force: true}); }
  };
  // Background first: when Gemini's window is on the current desktop (e.g. "Assign To:
  // All Desktops", not full screen, not minimized/hidden) Accessibility can read it,
  // set text and press Send without bringing Gemini forward.
  const visible = async () => (await call(['tree', '0'])).nodes.length > 0;
  const noStealMsg = 'The Gemini app has no window the bridge can read, and it will not open one over your screen. Open the Gemini window once: hiding (Cmd+H) or minimizing it is fine, closing it is not';
  const bringForward = async () => {
    if (opts.noStealFocus) throw new ScreenInUse(noStealMsg);
    for (const deadline = Date.now() + 5000; ; await sleep(200)) {
      await call(['activate']);
      if (await visible()) return;
      if (Date.now() > deadline) throw Error('Gemini window not visible');
    }
  };
  // A frozen app also lists no window, but only after the helper's 5 s Accessibility timeout;
  // a closed window is reported at once.
  const readable = async () => {
    for (let quick = 0, deadline = Date.now() + 60_000; quick < 3 && Date.now() < deadline; await sleep(300)) {
      const asked = Date.now();
      if (await visible()) return true;
      if (Date.now() - asked < 4000) quick++;
    }
    return false;
  };
  const ensureWindow = async () => { if (!(await (opts.noStealFocus ? readable() : visible()))) await bringForward(); };
  return tracedDriver({
    // Every operation starts here. In noStealFocus mode, never pull Gemini over the user's screen.
    async activate() {
      if (opts.noStealFocus) return ensureWindow();
      if (await visible()) return;
      if (opts.mayActivate && !(await opts.mayActivate()))
        throw new ScreenInUse('Gemini is not on your screen and you are using the computer; waiting until you step away to bring it forward');
      await bringForward();
    },
    async tree(depth = 60, valueChars = 8192) {
      for (let again = opts.noStealFocus ? 2 : 0; ; again--) {
        await ensureWindow();
        const {nodes} = await call(['tree', String(depth), String(valueChars)]);
        if (nodes.length || again <= 0) return nodes;
      }
    },
    async press(path, role, l) {
      await ensureWindow();
      try {
        await call(['press', path, role, ...(l === undefined ? [] : [l])]);
      } catch (err: any) {
        const m = /label-mismatch at ([^:]+): (.*?) != (.*)$/.exec(err?.message ?? '');
        if (m && stripStatusSuffix(m[2]) === stripStatusSuffix(m[3])) {
          await call(['press', path, role, m[2]]);
          return;
        }
        throw err;
      }
    },
    async type(path, role, text) {
      if (opts.noStealFocus) throw new ScreenInUse('Skipped keystroke typing in background-only mode to avoid stealing focus');
      await ensureWindow();
      return (await call(['type', path, role], text)).value ?? '';
    },
    async clear(path, role) { await ensureWindow(); await call(['setvalue', path, role], ''); },
    async setText(path, role, text) { await ensureWindow(); return (await call(['setvalue', path, role], text)).value ?? ''; },
    async key(name) {
      if (opts.noStealFocus) throw new ScreenInUse('Skipped key event in background-only mode to avoid stealing focus');
      await ensureWindow();
      await call(['key', name]);
    },
    async frontApp() {
      try {
        const front = (await exec('/usr/bin/lsappinfo', ['front'])).stdout.trim();
        // Output looks like: "LSBundlePath"="/Applications/Google Chrome.app"
        return /"LSBundlePath"="([^"]+)"/.exec((await exec('/usr/bin/lsappinfo', ['info', '-only', 'bundlepath', front])).stdout)?.[1];
      } catch { return undefined; }
    },
    // Hand focus back only if the bridge actually brought Gemini forward.
    async restore(app) {
      if (!app || app.endsWith('/Gemini.app')) return;
      const front = await this.frontApp();
      if (front?.endsWith('/Gemini.app')) await exec('/usr/bin/open', ['-a', app]).catch(() => undefined);
    },
  } satisfies GeminiDriver, 'gemini_driver');
}

/** What Gemini is showing for one job: its visible thinking summaries and step lines
 * after the job's handoff message, whether it is still running, and whether the app
 * says it is backing up (i.e. writing to) the connected folder. */
export interface JobLog { lines: string[]; running: boolean; writesFolder: boolean; }
export function jobLog(nodes: AxNode[], marker: string): JobLog | undefined {
  const start = nodes.findIndex(n => normalizePrompt(all(n)).includes(normalizePrompt(marker)));
  if (start < 0) return undefined;
  const lines: string[] = [];
  let writesFolder = false;
  for (const n of nodes.slice(start + 1)) {
    if (!['AXStaticText', 'AXHeading', 'AXTextArea'].includes(n.role)) continue;
    const text = (n.value || n.title || n.desc || '').replace(/\s+/g, ' ').trim();
    if (!text || /^(info|check_circle|Complete)$/.test(text) || text.startsWith('Enter your prompt for Gemini')) continue;
    if (/backups of your connected folders/i.test(text)) { writesFolder = true; continue; }
    if (n.role === 'AXTextArea' && /Enter your prompt/i.test(all(n))) continue;
    if (lines.at(-1) !== text) lines.push(text.slice(0, 600));
  }
  return {lines, running: nodes.some(n => n.role === 'AXButton' && /^Stop response$/i.test(label(n))), writesFolder};
}
/** The chat the window shows ("Gemini — <chat>"), so a bridge step can put the user's chat back. */
export function openChat(nodes: AxNode[]): string | undefined {
  const title = observe(nodes).windowTitle, i = title.indexOf(' — ');
  return i >= 0 ? title.slice(i + 3) || undefined : undefined;
}
/** Gemini has one window, so a bridge step switches the chat the user had open: switch it back.
 * Best effort: a new or renamed chat has no unique sidebar row, and then the job's chat stays open. */
export async function reopenChat(driver: GeminiDriver, chat: string | undefined, jobChat: string, settle: number): Promise<void> {
  if (!chat || chat === jobChat) return;
  try {
    const nodes = await driver.tree(60, 256);
    if (openChat(nodes) === chat) return;
    const row = sidebarChat(await withSidebar(driver, nodes, settle), chat);
    await driver.press(row.path, row.role, label(row));
  } catch { /* leave the job's chat open */ }
}
const AX_PRESS_25205 = /press-failed:\s*-25205\b/;
async function selectChat(driver: GeminiDriver, target: NativeTarget, settle: number, first?: AxNode[], valueChars?: number): Promise<AxNode[]> {
  const readTree = () => valueChars === undefined ? driver.tree() : driver.tree(60, valueChars);
  let nodes = first ?? await readTree();
  if (!observe(nodes).windowTitle.endsWith('— ' + target.title)) {
    nodes = await withSidebar(driver, nodes, settle);
    const row = sidebarChat(nodes, target.title);
    // SwiftUI sidebar rows in Gemini.app can switch chats and still return AXError -25205.
    // Poll the window title before failing so a successful switch is not treated as an error.
    await driver.press(row.path, row.role, label(row)).catch(e => {
      if (!AX_PRESS_25205.test(String(e))) throw e;
    });
    for (const deadline = Date.now() + 6 * settle; ;) {
      await sleep(Math.max(200, settle / 2));
      nodes = await readTree();
      const s = observe(nodes);
      if ((s.windowTitle.endsWith('— ' + target.title) && s.folderChip && s.composer) || Date.now() > deadline) break;
    }
  }
  if (!observe(nodes).windowTitle.endsWith('— ' + target.title)) throw new NativeDeliveryError(`Could not open chat "${target.title}"`, false);
  return nodes;
}
/** Read-only look at the job's chat; restores the app the user was in. */
export async function readJobLog(driver: GeminiDriver, target: NativeTarget, jobId: string, settle = 1200): Promise<JobLog | undefined> {
  const previous = await driver.frontApp();
  let userChat: string | undefined;
  try {
    await driver.activate();
    const first = await driver.tree();
    userChat = openChat(first);
    return jobLog(await selectChat(driver, target, settle, first), `[OAB job ${jobId}]`);
  } finally { await reopenChat(driver, userChat, target.title, settle); await driver.restore(previous); }
}
/** Opens the job's chat and, if the app dropped it to another model, chooses Argon/Neon again.
 * Returns the model seen first and whether it was switched; restores the app and chat the user had. */
export async function recheckChatModel(driver: GeminiDriver, target: NativeTarget, settle = 1200): Promise<{model?: string; switched: boolean}> {
  const previous = await driver.frontApp();
  let userChat: string | undefined;
  try {
    await driver.activate();
    const first = await driver.tree();
    userChat = openChat(first);
    const nodes = await selectChat(driver, target, settle, first), model = observe(nodes).model;
    if (!model || ARGON_MODEL.test(model)) return {model, switched: false};
    await ensureArgonModel(driver, nodes, settle);
    return {model, switched: true};
  } finally { await reopenChat(driver, userChat, target.title, settle); await driver.restore(previous); }
}
/**
 * Types a Claude/Codex clarification into the job's existing Gemini chat, mid-task if
 * the app accepts it. Same checks as delivery (unique title, folder chip, no draft).
 * Returns 'sent' only when the text is visible in the transcript afterwards.
 */
/** The user asked that every message to Gemini names its skill so the app runs the Argon Worker skill. */
export const SKILL_TAG = '@argon-worker';
const OURS = /^(@argon-worker\s+)?\[OAB job /;
export async function sendClarification(driver: GeminiDriver, target: NativeTarget, jobId: string, author: string, text: string,
  opts: {settleMs?: number; confirmMs?: number; jobOver?: (id: string) => boolean} = {}): Promise<{state: 'sent' | 'retry' | 'failed' | 'waiting'; detail?: string}> {
  const settle = opts.settleMs ?? 1200, confirm = opts.confirmMs ?? 15000;
  const previous = await driver.frontApp();
  const message = `${SKILL_TAG} [OAB job ${jobId} · clarification from ${author}] ${text.replace(/\s+/g, ' ').trim()}`;
  let pressed = false, userChat: string | undefined;
  try {
    await driver.activate();
    const first = await driver.tree();
    userChat = openChat(first);
    let nodes = await selectChat(driver, target, settle, first);
    let seen = observe(nodes);
    if (seen.folderChip !== basename(target.folder)) return {state: 'failed', detail: `Chat folder is "${seen.folderChip ?? 'none'}", expected "${basename(target.folder)}"`};
    // The app takes no new message while it generates; pressing Send then leaves the text
    // as a draft. Wait for the turn to end instead (not counted as a failed attempt).
    if (nodes.some(n => n.role === 'AXButton' && /^Stop response$/i.test(label(n))))
      return {state: 'waiting', detail: 'Gemini is still generating in this chat; the clarification waits for the turn to end'};
    if (!seen.composer) return {state: 'retry', detail: 'Prompt box not found'};
    if (seen.composer.value) {
      // This bridge's own unsent text for this job (or a job that is over) is safe to replace;
      // anything else is the user's draft.
      const draft = seen.composer.value, ids = [...draft.matchAll(/argon-[0-9a-f]{16,}/g)].map(m => m[0]);
      const ours = OURS.test(draft) && ids.length > 0 && ids.every(id => id === jobId || opts.jobOver?.(id));
      if (!ours || !driver.clear) return {state: 'retry', detail: 'The prompt box has an unsent draft; not overwriting it'};
      await driver.clear(seen.composer.path, 'AXTextArea');
      nodes = await driver.tree();
      seen = observe(nodes);
      if (!seen.composer || seen.composer.value) return {state: 'retry', detail: 'Could not clear the bridge\'s own unsent draft'};
    }
    const typed = driver.setText ? await driver.setText(seen.composer.path, 'AXTextArea', message)
      : await driver.type(seen.composer.path, 'AXTextArea', message);
    if (!await took(driver, typed, message, Math.min(confirm, 10_000))) {
      if (driver.clear) await driver.clear(seen.composer.path, 'AXTextArea').catch(() => undefined);
      return {state: 'retry', detail: 'Prompt box did not take the exact clarification (cleared it; nothing was sent)'};
    }
    nodes = await driver.tree();
    const send = observe(nodes).send;
    pressed = true;
    if (send) await driver.press(send.path, send.role); else await driver.key('return');
    for (const deadline = Date.now() + confirm; Date.now() < deadline;) {
      await sleep(1000);
      nodes = await driver.tree();
      if (!observe(nodes).composer?.value && nodes.some(n => n.role !== 'AXTextArea' && normalizePrompt(all(n)).includes(normalizePrompt(message.slice(0, 60))))) return {state: 'sent'};
    }
    return {state: 'failed', detail: 'Send pressed but the clarification was not confirmed in the chat (Gemini may still be busy); not resent'};
  } catch (error) {
    if (error instanceof ScreenInUse || (!pressed && error instanceof NativeDeliveryError && error.busy)) return {state: 'waiting', detail: error.message};
    return {state: pressed ? 'failed' : 'retry', detail: error instanceof Error ? error.message : String(error)};
  } finally { await reopenChat(driver, userChat, target.title, settle); await driver.restore(previous); }
}

/**
 * Types a compact gemini.md wake-up notice directly into the bound Gemini Mac App chat,
 * so the local Mac folder bridge stays attached and zero cloud schedules are needed.
 */
export async function sendMeetingWake(driver: GeminiDriver, target: NativeTarget, wake: Pick<GeminiFileWake, 'file' | 'sha256'>,
  opts: {settleMs?: number; confirmMs?: number} = {}): Promise<{state: 'sent' | 'retry' | 'failed' | 'waiting'; detail?: string}> {
  const settle = opts.settleMs ?? 1200, confirm = opts.confirmMs ?? 15000;
  const previous = await driver.frontApp();
  const message = geminiFileWakeText(wake);
  let pressed = false, userChat: string | undefined;
  try {
    await driver.activate();
    const first = await driver.tree(60, 512);
    userChat = openChat(first);
    let nodes = await selectChat(driver, target, settle, first, 512);
    let seen = observe(nodes);
    if (seen.folderChip !== basename(target.folder)) return {state: 'failed', detail: `Chat folder is "${seen.folderChip ?? 'none'}", expected "${basename(target.folder)}"`};
    if (nodes.some(n => n.role === 'AXButton' && /^Stop response$/i.test(label(n))))
      return {state: 'waiting', detail: 'Gemini is still generating in this chat; meeting wake waits for the turn to end'};
    if (!seen.composer) return {state: 'retry', detail: 'Prompt box not found'};
    if (seen.composer.value) {
      const draft = seen.composer.value;
      if (!draft.startsWith('[OAB] ') || !driver.clear) return {state: 'waiting', detail: 'The prompt box has an unsent draft; not overwriting it'};
      await driver.clear(seen.composer.path, 'AXTextArea');
      nodes = await driver.tree(60, 512);
      seen = observe(nodes);
      if (!seen.composer || seen.composer.value) return {state: 'retry', detail: 'Could not clear stale wake draft'};
    }
    const typed = driver.setText ? await driver.setText(seen.composer.path, 'AXTextArea', message)
      : await driver.type(seen.composer.path, 'AXTextArea', message);
    if (!await took(driver, typed, message, Math.min(confirm, 10_000))) {
      if (driver.clear) await driver.clear(seen.composer.path, 'AXTextArea').catch(() => undefined);
      return {state: 'retry', detail: 'Prompt box did not take the exact wake message (cleared it; nothing was sent)'};
    }
    nodes = await driver.tree(60, 512);
    const send = observe(nodes).send;
    pressed = true;
    if (send) {
      try {
        await driver.press(send.path, send.role);
      } catch (e) {
        if (!AX_PRESS_25205.test(String(e))) throw e;
        await sleep(Math.min(500, settle));
        const after = await driver.tree(60, 512);
        if (observe(after).composer?.value) await driver.key('return');
      }
    } else {
      await driver.key('return');
    }
    for (const deadline = Date.now() + confirm; Date.now() < deadline;) {
      await sleep(1000);
      nodes = await driver.tree(60, 512);
      if (!observe(nodes).composer?.value && nodes.some(n => n.role !== 'AXTextArea' && normalizePrompt(all(n)).includes(normalizePrompt(message.slice(0, 60))))) return {state: 'sent'};
    }
    return {state: 'failed', detail: 'Send pressed but meeting wake was not confirmed in the chat; not resent'};
  } catch (error) {
    if (error instanceof ScreenInUse || (!pressed && error instanceof NativeDeliveryError && error.busy)) return {state: 'waiting', detail: error.message};
    return {state: pressed ? 'failed' : 'retry', detail: error instanceof Error ? error.message : String(error)};
  } finally { await reopenChat(driver, userChat, target.title, settle); await driver.restore(previous); }
}

const PLACEHOLDERS = [
  /Enter your prompt for Gemini(\. Type @ for connectors, skills and more\.)?/gi,
  /What[’']s next\?/gi,
  /Ask anything/gi,
];
const MENTION_CHIP = /^(@?(?:argon[- ]?worker|Argon Worker)|[\uFFFC\uFFFD])+\s*/i;

/** Whether the prompt box took the text. A long text lands a moment after it is set (more so in
 *  a long chat), so the value read back at once can still be the old one: read it again. */
export function normalizePrompt(text: string): string {
  let s = text.normalize('NFKC')
    .replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, '')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"');
  for (const p of PLACEHOLDERS) s = s.replace(p, '');
  return s.replace(/\s+/gu, ' ').trim();
}

export function matchesPrompt(actual: string, expected: string): boolean {
  const normActual = normalizePrompt(actual);
  const normExpected = normalizePrompt(expected);
  if (normActual === normExpected) return true;
  // If expected starts with @argon-worker, Gemini may render the mention chip as \uFFFC,
  // "@Argon Worker", "argon-worker", or omit it from AXValue entirely.
  const stripChip = (s: string) => s.replace(MENTION_CHIP, '').trim();
  const chipActual = stripChip(normActual);
  const chipExpected = stripChip(normExpected);
  if (chipActual && chipActual === chipExpected) return true;
  return false;
}

/** Where a readback first differs, with long hex/base64 runs (job capability) masked. */
export function readbackDiff(actual: string, expected: string): string {
  const a = normalizePrompt(actual), e = normalizePrompt(expected), mask = (s: string) => JSON.stringify(s.replace(/[A-Za-z0-9_-]{16,}/g, '<id>'));
  let i = 0; while (i < a.length && i < e.length && a[i] === e[i]) i++;
  return `got ${a.length} chars, want ${e.length}; first difference at ${i}: got ${mask(a.slice(Math.max(0, i - 30), i + 50))} want ${mask(e.slice(Math.max(0, i - 30), i + 50))}`;
}
async function took(driver: GeminiDriver, typed: string, text: string, waitMs: number): Promise<boolean> {
  const holds = (v: string) => matchesPrompt(v, text);
  // setvalue returns only 399 bytes. Read the whole AX value, never accept a matching prefix.
  if (!holds(typed)) typed = observe(await driver.tree(60, Math.min(400000, Buffer.byteLength(text) * 2 + 1024))).composer?.value ?? '';
  for (const deadline = Date.now() + waitMs; !holds(typed);) {
    if (Date.now() >= deadline) { console.error(`[Gemini native] prompt readback mismatch: ${readbackDiff(typed, text)}`); return false; }
    await sleep(500);
    typed = observe(await driver.tree(60, Math.min(400000, Buffer.byteLength(text) * 2 + 1024))).composer?.value ?? '';
  }
  return true;
}

export class NativeDeliveryError extends Error {
  /** busy: the chat is working or holds the user's draft; wait for it, it is not a failure. */
  constructor(message: string, readonly permanent: boolean, readonly busy = false) { super(message); }
}
export const MODEL_FALLBACK_COOLDOWN_MS = 30 * 60_000;
/** How long delivery stays on the chat after Send, switching the model back if the app drops it. */
export function modelWatchMs(): number { return (Number(process.env.OAB_GEMINI_MODEL_WATCH_SEC) || 45) * 1000; }
/** After delivery, how long and how often the relay re-checks a running job's chat model (user away only). */
export function modelRecheckMs(): {total: number; every: number} {
  return {total: (Number(process.env.OAB_GEMINI_MODEL_RECHECK_MIN) || 10) * 60_000, every: (Number(process.env.OAB_GEMINI_MODEL_RECHECK_SEC) || 60) * 1000};
}
export interface NativeTarget { title: string; folder: string; }

/** Seconds since the user's last keyboard/mouse input (IOHIDSystem HIDIdleTime; no
 * permission needed). The Gemini app hides its window whenever it is not frontmost, so
 * every UI step has to bring it forward; the relay waits for idle moments to do that. */
export async function userIdleSeconds(): Promise<number> {
  try {
    const {stdout} = await exec('/usr/sbin/ioreg', ['-c', 'IOHIDSystem', '-d', '4'], {maxBuffer: 4_000_000});
    const ns = /"HIDIdleTime" = (\d+)/.exec(stdout)?.[1];
    return ns ? Number(ns) / 1e9 : Infinity;
  } catch { return Infinity; }
}
/** True while the Mac's screen is locked. Apps then show Accessibility no windows (the app
 * itself stands where its windows would be), so UI work has nothing to read and waits. */
export async function screenLocked(): Promise<boolean> {
  try {
    const {stdout} = await exec('/usr/sbin/ioreg', ['-n', 'Root', '-d1', '-k', 'IOConsoleUsers'], {maxBuffer: 4_000_000});
    return /"CGSSessionScreenIsLocked"=Yes/.test(stdout);
  } catch { return false; }
}
/** Seconds without keyboard/mouse input after which the user no longer counts as using the
 * computer (OAB_UI_IDLE_SEC, default 10). UI work also never waits longer than this for a pause. */
export function uiIdleSec(): number { return Number(process.env.OAB_UI_IDLE_SEC) || 10; }
/** A pause in typing/clicking long enough to type into a Gemini window that is already visible. */
const SHORT_PAUSE_SEC = 3;
/** Seconds after the last keyboard/mouse input during which a user with Gemini in front still counts
 * as using it (OAB_GEMINI_IN_USE_SEC, default 120). */
export function geminiInUseSec(): number { return Number(process.env.OAB_GEMINI_IN_USE_SEC) || 120; }
/** True while the user works in the Gemini app itself: it is the frontmost app and they typed or
 * clicked recently. Its single window would switch chats under them, so the bridge then waits as
 * long as that takes instead of the usual short pause. */
export async function userInGemini(front: () => Promise<string | undefined>, idle: () => Promise<number> = userIdleSeconds): Promise<boolean> {
  return !!(await front())?.endsWith('/Gemini.app') && (await idle()) < geminiInUseSec();
}
/** True when bringing Gemini forward cannot disturb the user: no keyboard/mouse input for
 * `idleSec` (see uiIdleSec) and no app keeping the display awake, such as a
 * playing video or a presentation. */
export async function userAway(idleSec = uiIdleSec(),
  idle: () => Promise<number> = userIdleSeconds, assertions: () => Promise<string> = async () => (await exec('/usr/bin/pmset', ['-g', 'assertions'])).stdout): Promise<boolean> {
  if (await idle() < idleSec) return false;
  try { return !/^\s*PreventUserIdleDisplaySleep\s+[1-9]/m.test(await assertions()); } catch { return true; }
}
/** Gate for UI work: proceed when the user has been idle `idleSec`, or once `maxWaitMs`
 * has passed since this work first became ready (so nothing waits forever). */
export class IdleGate {
  private since = new Map<string, number>();
  constructor(private idle: () => Promise<number> = userIdleSeconds, private now: () => number = Date.now) {}
  async ready(key: string, idleSec: number, maxWaitMs: number): Promise<boolean> {
    const first = this.since.get(key) ?? this.now();
    this.since.set(key, first);
    if (this.now() - first >= maxWaitMs || (await this.idle()) >= idleSec) { this.since.delete(key); return true; }
    return false;
  }
}
/** What the visible Gemini window shows for the selected chat. */
export interface Observed { windowTitle: string; folderChip?: string; model?: string; composer?: AxNode; send?: AxNode; }

export function observe(nodes: AxNode[]): Observed {
  const win = nodes.find(n => n.role === 'AXWindow');
  const composers = nodes.filter(n => n.role === 'AXTextArea' && /Enter your prompt for Gemini/i.test(all(n)));
  const composer = composers.length === 1 ? composers[0] : undefined;
  // Composer controls are siblings of the text area's scroll area.
  const box = composer?.path.split('/').slice(0, -2).join('/');
  const controls = box ? nodes.filter(n => n.role === 'AXButton' && n.path.startsWith(box + '/') && n.path.split('/').length === box.split('/').length + 1) : [];
  const modelButton = controls.find(n => /, Choose model/i.test(all(n)));
  const known = /^(Attach|Remove|Share screen|Expand text|Collapse text|Submit)$|Choose model|microphone|^Send|^Stop/i;
  // The folder chip is the one composer control that is none of the known buttons
  // (a long draft adds "Expand text"; with text in the box the send button reads "Submit").
  const chips = controls.filter(n => label(n) && !known.test(label(n)) && !['mic_button', 'send_button', 'expand_button'].includes(n.id ?? ''));
  const send = controls.find(n => (n.id === 'send_button' || /\b(send|submit)\b|gửi/i.test(all(n))) && n.enabled !== false);
  return {
    windowTitle: win?.title ?? '',
    folderChip: chips.length === 1 ? label(chips[0]) : undefined,
    model: modelButton ? /^([^,]+),/.exec(label(modelButton))?.[1]?.trim() : undefined,
    composer, send,
  };
}
const SIDEBAR_TOGGLE = /show sidebar|open sidebar|toggle sidebar|expand sidebar|hiện thanh bên|mở thanh bên/i;
const hasSidebar = (nodes: AxNode[]) => nodes.some(n => n.role === 'AXOutline' && label(n) === 'Sidebar');
/** A narrow window hides the sidebar: press its own toggle once; if it stays hidden, wait for the user
 * (a busy wait, never a counted failure). Nothing but that one toggle is pressed. */
export async function withSidebar(driver: GeminiDriver, nodes: AxNode[], settle: number): Promise<AxNode[]> {
  if (hasSidebar(nodes)) return nodes;
  const toggle = nodes.find(n => n.role === 'AXButton' && SIDEBAR_TOGGLE.test(all(n)) && n.enabled !== false);
  if (toggle) {
    await driver.press(toggle.path, toggle.role, label(toggle));
    await sleep(settle);
    nodes = await driver.tree();
    if (hasSidebar(nodes)) return nodes;
  }
  throw new NativeDeliveryError('Gemini sidebar is hidden; widen the Gemini window or open its sidebar. The job waits and is delivered then', false, true);
}
export const STATUS_SUFFIX = /,\s*(in progress|ready|complete|completed|failed|error|paused|busy|generating|thinking)\b.*$/i;
export function stripStatusSuffix(text: string): string {
  return text.replace(STATUS_SUFFIX, '').trim();
}

/** Exactly one sidebar chat whose label is the title, optionally followed by ", <task state>".
 * Strips known status suffixes (e.g. ", In progress", ", Ready") before exact title match.
 * Not final: one read can catch the sidebar mid-redraw, so the coordinator retries and blocks
 * only after MISSING_CHAT_BLOCK_MS. The message names the closest labels for diagnosis. */
export function sidebarChat(nodes: AxNode[], title: string): AxNode {
  const outline = nodes.find(n => n.role === 'AXOutline' && label(n) === 'Sidebar');
  if (!outline) throw new NativeDeliveryError('Gemini sidebar not visible', false);
  const rows = nodes.filter(n => n.role === 'AXButton' && n.path.startsWith(outline.path + '/'));
  const hits = rows.filter(n => stripStatusSuffix(label(n)) === title);
  if (hits.length === 1) return hits[0];
  const near = rows.map(label).filter(l => l.toLowerCase().includes(title.toLowerCase())).slice(0, 5).map(l => JSON.stringify(l)).join(', ');
  throw new NativeDeliveryError(hits.length ? `Chat title "${title}" is ambiguous (${hits.length} matches: ${near})`
    : `Chat "${title}" not found in the Gemini sidebar (${rows.length} chats listed${near ? `; similar: ${near}` : ''})`, false);
}

/** Argon as the app labels it: "Argon", "Argon 3" or with a version prefix ("3 Argon"), never the
 * "Argon Worker" connector chip. */
export const ARGON_MODEL = /^(?:\d+(?:\.\d+)?\s+)?(?:argon|neon)(?:\s+(?!worker\b)\S+)?$/i;
/** If the active chat's selected model is not Argon (e.g. "Flash"), open the model picker,
 * choose Argon, and read the model back to verify. Block only if switching fails; the error
 * names the choices the picker offered. The picker is always closed again. */
export async function ensureArgonModel(driver: GeminiDriver, nodes: AxNode[], settle: number): Promise<AxNode[]> {
  let seen = observe(nodes);
  if (ARGON_MODEL.test(seen.model ?? '')) return nodes;

  const modelButton = nodes.find(n => n.role === 'AXButton' && /, Choose model/i.test(all(n)));
  if (!modelButton) throw new NativeDeliveryError(`Model is "${seen.model ?? 'unknown'}", not Argon`, true);
  const before = new Set(nodes.map(n => n.path));

  await driver.press(modelButton.path, modelButton.role, label(modelButton));
  await sleep(settle);
  nodes = await driver.tree();

  const choice = (n: AxNode) => ['AXMenuItem', 'AXButton', 'AXRadioButton', 'AXCell', 'AXRow'].includes(n.role) && n.path !== modelButton.path;
  const isArgonItem = (n: AxNode) => choice(n) && n.enabled !== false && ARGON_MODEL.test(label(n).replace(/,.*$/, '').trim());
  const offered = nodes.filter(n => choice(n) && !before.has(n.path) && label(n)).map(n => label(n).replace(/,.*$/, '').trim()).slice(0, 12);

  const option = nodes.find(isArgonItem);
  if (option) {
    await driver.press(option.path, option.role, label(option));
    await sleep(settle);
    nodes = await driver.tree();
  }
  // Close the picker whenever it is still open (also when no Argon entry was found).
  if (!option || nodes.some(isArgonItem) || nodes.some(n => choice(n) && !before.has(n.path))) {
    await driver.key('escape').catch(() => undefined);
    await sleep(settle / 2);
    nodes = await driver.tree();
  }

  seen = observe(nodes);
  if (!ARGON_MODEL.test(seen.model ?? '')) {
    console.error(`[Gemini native] model picker offered: ${JSON.stringify(offered)}`);
    throw new NativeDeliveryError(`Model is "${seen.model ?? 'unknown'}", not Argon${option ? '' : `; the model picker offered ${offered.length ? offered.map(o => JSON.stringify(o)).join(', ') : 'no readable choices'}`}`, true);
  }
  return nodes;
}

/**
 * Delivers one native job into its exact existing Gemini Task chat:
 * select the unique chat → verify window title, folder chip and Argon → claim →
 * checkpoint(submitting) → job-scoped handoff prompt → type → Send → verify the
 * prompt is in the transcript → checkpoint(submitted). Never sends twice: after
 * Send is pressed, any doubt blocks the job for inspection instead of retrying.
 */
export async function deliverNative(store: GeminiWebStore, job: WebJob, target: NativeTarget, driver: GeminiDriver,
  opts: {settleMs?: number; confirmMs?: number} = {}): Promise<{state: string; detail?: string}> {
  const settle = opts.settleMs ?? 1200, confirm = opts.confirmMs ?? 15000;
  const previous = await driver.frontApp();
  let token: string | undefined, sent = false, userChat: string | undefined;
  try {
    await driver.activate();
    await sleep(settle / 2);
    const first = await driver.tree();
    userChat = openChat(first);
    let nodes = await withSidebar(driver, first, settle);
    const row = sidebarChat(nodes, target.title);
    // SwiftUI sidebar rows may switch chats (or already be selected) and still return AXPress -25205.
    await driver.press(row.path, row.role, label(row)).catch(e => { if (userChat !== target.title && !AX_PRESS_25205.test(String(e))) throw e; });
    await sleep(settle);
    // The folder chip and model render a moment after the chat switches.
    nodes = await driver.tree();
    let seen = observe(nodes);
    for (const deadline = Date.now() + 6 * settle; Date.now() < deadline &&
      !(seen.windowTitle.endsWith('— ' + target.title) && seen.folderChip && seen.model && seen.composer);) {
      await sleep(Math.max(200, settle / 2));
      nodes = await driver.tree();
      seen = observe(nodes);
    }
    if (!seen.windowTitle.endsWith('— ' + target.title)) throw new NativeDeliveryError(`Selected window is "${seen.windowTitle}", not chat "${target.title}"`, false);
    // Transient states first: a busy chat or a draft must never turn into a permanent block.
    if (nodes.some(n => n.role === 'AXButton' && /^Stop response$/i.test(label(n))))
      throw new NativeDeliveryError('Gemini is still generating in this chat; waiting for it to finish', false, true);
    if (!seen.composer) throw new NativeDeliveryError('Prompt box not found', false);
    if (seen.composer.value) {
      // After Stop, Gemini puts the last prompt back in the box. If that is this bridge's own
      // handoff for a job that is already over, it is safe to clear; anything else is the user's.
      // Match every job id in the text: a draft can be garbled, but its jobId="…" survives.
      const draft = seen.composer.value;
      const ids = [...draft.matchAll(/argon-[0-9a-f]{16,}/g)].map(m => m[0]);
      // Ours if it names a job that is over, or this queued job itself (an earlier attempt
      // that was never sent).
      const over = OURS.test(draft) &&
        ids.some(id => id === job.id || ['blocked', 'completed', 'cancelled'].includes(store.get(id)?.state ?? ''));
      if (!over || !driver.clear) throw new NativeDeliveryError('The prompt box has an unsent draft; not overwriting it', false, true);
      await driver.clear(seen.composer.path, 'AXTextArea');
      nodes = await driver.tree();
      seen = observe(nodes);
      if (!seen.composer || seen.composer.value) throw new NativeDeliveryError('Could not clear the stale handoff draft', false);
    }
    if (seen.folderChip !== basename(target.folder)) throw new NativeDeliveryError(`Chat folder is "${seen.folderChip ?? 'none'}", expected "${basename(target.folder)}"`, true);
    nodes = await ensureArgonModel(driver, nodes, settle);
    seen = observe(nodes);
    if (!seen.composer) throw new NativeDeliveryError('Prompt box not found', false);

    const claimed = store.claim(900_000, job.id);
    if (!claimed?.token) return {state: 'skipped', detail: 'Job is no longer queued'};
    token = claimed.token;
    store.checkpointNative(job.id, token, 'submitting', target.title, target.folder, 'task', 'argon', 'not-exposed', 'not-exposed');
    const grant = store.workerGrant(job.id, token);
    const marker = `[OAB job ${job.id}]`;
    const handoff = `${SKILL_TAG} ${grant.prompt}`;
    if(job.message.meta?.workflow==='gateway-answer'&&!driver.setText)throw new NativeDeliveryError('Answer delivery requires whole-text Accessibility input', true);
    const typed = driver.setText ? await driver.setText(seen.composer.path, 'AXTextArea', handoff)
      : await driver.type(seen.composer.path, 'AXTextArea', handoff);
    // Compare the full value after normalizing app typography and whitespace.
    if (!await took(driver, typed, handoff, Math.min(confirm, 10_000))) {
      if (driver.clear) await driver.clear(seen.composer.path, 'AXTextArea').catch(() => undefined);
      throw new NativeDeliveryError(`Prompt box did not take the normalized full handoff (${Buffer.byteLength(handoff)} bytes; cleared it; nothing was sent)`, false);
    }
    nodes = await driver.tree();
    // The app can switch the model while the prompt sits in the box: check the model again right before Send.
    const preSend = observe(nodes).model;
    if (!ARGON_MODEL.test(preSend ?? '')) {
      console.error(`[Gemini native] ${job.id}: model is "${preSend ?? 'unknown'}" right before Send; choosing it again`);
      nodes = await ensureArgonModel(driver, nodes, settle);
      if (!matchesPrompt(observe(nodes).composer?.value ?? '', handoff)) {
        if (driver.clear) await driver.clear(seen.composer.path, 'AXTextArea').catch(() => undefined);
        throw new NativeDeliveryError('The prompt box changed while switching the model back (cleared it; nothing was sent)', false);
      }
    }
    const send = observe(nodes).send;
    if(job.message.meta?.workflow==='gateway-answer'){
      const active=store.get(job.id);
      if(active?.state!=='submitting'||active.token!==token||(active.message.expiresAt??0)<=Date.now()){
        if(driver.clear&&observe(nodes).composer?.value===handoff)await driver.clear(seen.composer.path,'AXTextArea').catch(()=>undefined);
        return {state:'blocked',detail:'Gateway request ended before Send'};
      }
    }
    sent = true;
    if (send) await driver.press(send.path, send.role); else await driver.key('return');
    // Stay on the chat for the watch window: the app often drops to a lighter model ("4 Hydrogen")
    // about 20–25 s after Send. Only the model is switched back (no Stop, no resend); the run goes on.
    const sentAt = Date.now(), watchUntil = sentAt + Math.max(confirm, modelWatchMs());
    let confirmed = false;
    while (Date.now() < watchUntil && (confirmed || Date.now() < sentAt + confirm)) {
      await sleep(1000);
      nodes = await driver.tree();
      const now = observe(nodes);
      if (now.model && !ARGON_MODEL.test(now.model)) {
        console.error(`[Gemini native] ${job.id}: Gemini switched to "${now.model}" after Send; switching back`);
        try { nodes = await ensureArgonModel(driver, nodes, settle); }
        catch (error) { console.error(`[Gemini native] ${job.id}: could not switch back: ${error instanceof Error ? error.message : String(error)}`); }
        continue;
      }
      if (confirmed) continue;
      // Gemini's first worker call confirms delivery too (reading a long chat back is slow).
      if (['submitted', 'completed'].includes(store.get(job.id)?.state ?? '')) { confirmed = true; continue; }
      if (!now.composer?.value && nodes.some(n => n.role !== 'AXTextArea' && normalizePrompt(all(n)).includes(normalizePrompt(marker)))) {
        store.checkpointNative(job.id, token, 'submitted', target.title, target.folder, 'task', 'argon', 'not-exposed', 'not-exposed');
        confirmed = true;
      }
    }
    if (!confirmed) throw new NativeDeliveryError('Send pressed but the prompt was not confirmed in the chat', true);
    return {state: 'submitted'};
  } catch (error) {
    // Nothing was claimed yet: the job simply waits until the user steps away.
    if (error instanceof ScreenInUse && !token) return {state: 'waiting', detail: error.message};
    const detail = `Native Gemini delivery: ${error instanceof Error ? error.message : String(error)}`;
    if (token) {
      // Before Send nothing reached Gemini; after Send the outcome is uncertain. Either way
      // block once with the reason (Claude's labelled fallback applies); never resend.
      try { store.block(job.id, token, sent ? detail + ' (uncertain: inspect the chat before resolving)' : detail); } catch { /* lease already gone */ }
      return {state: 'blocked', detail};
    }
    if (error instanceof NativeDeliveryError && error.permanent) {
      const claimed = store.claim(900_000, job.id);
      if (claimed?.token) store.block(job.id, claimed.token, detail);
      return {state: 'blocked', detail};
    }
    return {state: error instanceof NativeDeliveryError && error.busy ? 'busy' : 'retry', detail};
  } finally {
    // Gemini keeps working on the task in the background; the user gets their own chat back.
    await reopenChat(driver, userChat, target.title, settle);
    await driver.restore(previous);
  }
}

export const SCREEN_IN_USE_NOTICE_MS = 2 * 60_000;
const SCREEN_IN_USE_UNBLOCK = `Delivery types into Gemini only while its window is visible on the current desktop, or after you have been idle ${uiIdleSec()} seconds. Assign the Gemini app to All Desktops (Dock → right-click Gemini → Options → All Desktops, not full screen) or pause for ${uiIdleSec()} seconds; delivery then continues automatically.`;
const SCREEN_LOCKED_UNBLOCK = 'Unlock the Mac: apps show no windows while the screen is locked. Delivery then continues automatically.';
const GEMINI_IN_USE_UNBLOCK = `Nothing to do: the bridge never switches the Gemini window while the user works in it. It continues once they switch to another app or leave Gemini idle for ${geminiInUseSec()} seconds, and then reopens the chat they had open.`;
/** How long a job's chat may stay missing (or ambiguous) in the sidebar before the job is blocked. */
export const MISSING_CHAT_BLOCK_MS = 10 * 60_000;
function classifyStuck(detail: string): {cause: StuckCause; unblock: string} {
  if (/unsent draft/i.test(detail)) return {cause: 'draft', unblock: 'Send or clear the unsent draft in the Gemini app chat; delivery retries automatically.'};
  if (/still generating/i.test(detail)) return {cause: 'generating', unblock: 'Wait for the current response to finish or press Stop in the Gemini app; delivery retries automatically.'};
  if (/Selected window is|Could not open chat/i.test(detail)) return {cause: 'wrong_window', unblock: 'Keep the Gemini app window accessible on the target chat; delivery is transient and retries automatically without blocking.'};
  if (/not found in the Gemini sidebar|ambiguous/i.test(detail)) return {cause: 'missing_route', unblock: 'Restore or rename the exact chat title in the Gemini sidebar to match the active binding; delivery retries for 10 minutes, then the job is blocked.'};
  return {cause: 'ui_transient', unblock: 'Open the Gemini sidebar and composer in the Gemini app; delivery retries automatically.'};
}

export interface NativeCoordinatorOptions {
  statePath: string;
  driver?: GeminiDriver;
  idle?: IdleGate;
  away?: () => Promise<boolean>;
  /** Whether the user is working in the Gemini app right now (see userInGemini). */
  inGemini?: () => Promise<boolean>;
  /** Whether the Mac's screen is locked (see screenLocked); UI work waits while it is. Never locked by default. */
  locked?: () => Promise<boolean>;
  now?: () => number;
  deliverOpts?: {settleMs?: number; confirmMs?: number};
  wakeLegacy?: (job: WebJob) => Promise<void>;
  silenceMs?: number;
}
/** Coordinates multi-project native Gemini deliveries and fallback UI oversight without
 * letting one stuck chat block or delay other projects. */
export class NativeAppCoordinator {
  private attempts = new Map<string, {n: number; next: number; busySince?: number; missingSince?: number}>();
  /** Folder → time until which deliveries wait after Gemini fell back from Argon. */
  private fallbackUntil = new Map<string, number>();
  private clarifyNext = new Map<string, number>();
  /** Delivered jobs whose chat model is re-checked for a while (the app may drop Neon mid-run). */
  private modelWatch = new Map<string, {target: NativeTarget; until: number; next: number}>();
  private screenWaitSince = new Map<string, number>();
  private fileWatch?: GeminiFileWatch;
  private wakeAttempts = new Map<string, {n: number; next: number}>();
  private idle: IdleGate;
  private away: () => Promise<boolean>;
  private inGemini: () => Promise<boolean>;
  private isLocked: () => Promise<boolean>;
  private now: () => number;
  constructor(private store: GeminiWebStore, private opts: NativeCoordinatorOptions) {
    this.now = opts.now ?? Date.now;
    this.idle = opts.idle ?? new IdleGate(userIdleSeconds, this.now);
    this.away = opts.away ?? (() => userAway());
    this.inGemini = opts.inGemini ?? (async () => !!opts.driver && userInGemini(() => opts.driver!.frontApp()));
    this.isLocked = opts.locked ?? (async () => false);
  }
  /** A job held back by the screen gate: logged once, shown on the job, and told to its owner after a short wait. */
  private waiting(job: WebJob, desc: {title: string; project: string}, detail: string, unblock = SCREEN_IN_USE_UNBLOCK): void {
    const since = this.screenWaitSince.get(job.id);
    if (since === undefined) {
      this.screenWaitSince.set(job.id, this.now());
      console.error(`[Gemini native] ${job.id} → "${desc.title}" (${desc.project}): waiting — ${detail}`);
    }
    this.store.noteWaiting(job.id, detail);
    if (since !== undefined && this.now() - since >= SCREEN_IN_USE_NOTICE_MS)
      this.store.notifyStuck(job, 'screen_in_use', `not delivered for ${Math.round((this.now() - since) / 60_000)} minutes: ${detail}`, unblock, desc);
  }
  private describe(job: WebJob): {title: string; project: string; folder: string; planId?: string} {
    const n = new NativeWorkflow(this.opts.statePath + '.native.sqlite', this.now);
    try { return n.describeJob(job.message); } finally { n.close(); }
  }
  async deliverJob(job: WebJob): Promise<{state: string; detail?: string}> {
    const s = this.store, desc = this.describe(job);
    const a = this.attempts.get(job.id) ?? {n: 0, next: 0};
    if (this.now() < a.next) return {state: 'cooldown'};
    // A locked screen hides every window: retrying would only count the chat as missing.
    if (await this.isLocked()) {
      this.waiting(job, desc, 'the Mac screen is locked; delivery continues once it is unlocked', SCREEN_LOCKED_UNBLOCK);
      return {state: 'waiting'};
    }
    if (await this.inGemini()) {
      this.waiting(job, desc, `you are using the Gemini app; delivery waits until you switch to another app or leave it for ${geminiInUseSec()} seconds`, GEMINI_IN_USE_UNBLOCK);
      return {state: 'waiting'};
    }
    if (!(await this.idle.ready('deliver:' + job.id, SHORT_PAUSE_SEC, uiIdleSec() * 1000))) {
      this.waiting(job, desc, `you are using the computer; delivery waits for a short pause (at most ${uiIdleSec()} seconds)`);
      return {state: 'waiting'};
    }
    let target: NativeTarget;
    const n = new NativeWorkflow(this.opts.statePath + '.native.sqlite', this.now);
    try {
      const r = n.jobRoute(job.message, false);
      if (job.message.meta?.workflow !== 'gateway-answer') {
        const fresh = n.isJobFresh(job.message);
        if (!fresh.fresh) {
          // Never delivered, so nothing is lost: block it (block() tells the owner) instead of
          // leaving it queued, where it would hold every later job for the same chat.
          console.error(`[Gemini native] ${job.id} → "${desc.title}" (${desc.project}): stale plan — ${fresh.reason}`);
          const c = s.claim(900_000, job.id);
          if (c?.token) s.block(job.id, c.token, `Not deliverable, the plan went stale before delivery: ${fresh.reason}. Create and confirm a new objective revision with argon_plan.`);
          this.attempts.delete(job.id);
          return {state: 'stale', detail: fresh.reason};
        }
      }
      target = {title: r.title, folder: r.folder};
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (job.message.meta?.workflow === 'gateway-answer') {
        s.endAnswer(job.id, 'Gemini native binding is unavailable');
        console.error(`[Gemini native] ${job.id} → "${desc.title}" (${desc.project}): binding unavailable`);
        return {state: 'blocked', detail: msg};
      }
      a.n++; a.next = this.now() + 60_000; this.attempts.set(job.id, a);
      s.deferChatTurn(job.chatUrl);
      console.error(`[Gemini native] ${job.id} → "${desc.title}" (${desc.project}): ${msg}`);
      s.notifyStuck(job, 'missing_route', msg, 'Restore or bind the exact active Gemini chat route with native-config.', desc);
      return {state: 'missing_route', detail: msg};
    } finally { n.close(); }
    if (s.heldFor(target.folder)) { s.deferChatTurn(job.chatUrl); return {state: 'held'}; }
    // After a model fallback the chat would answer with the lighter model again: wait out the cooldown.
    if ((this.fallbackUntil.get(target.folder) ?? 0) > this.now()) { s.deferChatTurn(job.chatUrl); return {state: 'held', detail: 'Gemini fell back from Argon recently; waiting for the cooldown'}; }
    const r = await withEventContext(messageContext(job.message), () => eventStep('gemini_native', 'deliver', () => deliverNative(s, job, target, this.opts.driver!, this.opts.deliverOpts)));
    writeEvent({...messageContext(job.message), component: 'gemini_native', step: 'deliver', event: r.state,
      outcome: ['waiting', 'busy', 'retry'].includes(r.state) ? 'wait' : r.state === 'submitted' ? 'ok' : r.state === 'skipped' ? 'skip' : 'error',
      error_code: ['waiting', 'busy', 'retry', 'submitted', 'skipped'].includes(r.state) ? null : 'delivery_failed', message: 'Native delivery state: ' + r.state});
    if (r.state === 'waiting') {
      a.next = this.now() + uiIdleSec() * 1000; this.attempts.set(job.id, a);
      this.waiting(job, {title: target.title, project: target.folder}, r.detail ?? 'Gemini is not on your screen and you are using the computer');
      return r;
    }
    if (this.screenWaitSince.delete(job.id)) s.noteWaiting(job.id, null);
    if (r.state === 'blocked' && /fell back to "/.test(r.detail ?? '')) {
      this.fallbackUntil.set(target.folder, this.now() + MODEL_FALLBACK_COOLDOWN_MS);
      if (job.message.meta?.nativePlanId) {
        const nw = new NativeWorkflow(this.opts.statePath + '.native.sqlite', this.now);
        try { nw.reportUnavailable(nw.jobPlan(job.message, false).claude, 'gemini', 'tools', `Bound chat "${target.title}": ${r.detail}`.slice(0, 2000), this.now() + MODEL_FALLBACK_COOLDOWN_MS); }
        catch (error) { console.error(`[Gemini native] ${job.id}: could not record the model fallback: ${String(error)}`); }
        finally { nw.close(); }
      }
    }
    console.error(`[Gemini native] ${job.id} → "${target.title}" (${target.folder}): ${r.state}${r.detail && job.message.meta?.workflow !== 'gateway-answer' ? ' — ' + r.detail : ''}`);
    if (r.state === 'busy' || r.state === 'retry') {
      const {cause, unblock} = classifyStuck(r.detail ?? r.state);
      if (cause !== 'missing_route') delete a.missingSince;
      else a.missingSince ??= this.now();
      if (a.missingSince !== undefined && this.now() - a.missingSince >= MISSING_CHAT_BLOCK_MS) {
        // Still missing after retries. Nothing was typed, so block with the reason (block() tells the owner).
        const c = s.claim(900_000, job.id);
        if (c?.token) s.block(job.id, c.token, `Native Gemini delivery: still missing after ${MISSING_CHAT_BLOCK_MS / 60_000} minutes of retries: ${r.detail}`);
        this.attempts.delete(job.id);
        return {state: 'blocked', detail: r.detail};
      }
      s.notifyStuck(job, cause, r.detail ?? r.state, unblock, {title: target.title, project: target.folder});
      s.deferChatTurn(job.chatUrl);
      a.n++; a.busySince ??= this.now();
      a.next = this.now() + (r.state === 'busy' ? 180_000 : 60_000);
      this.attempts.set(job.id, a);
      return r;
    }
    this.attempts.delete(job.id);
    if (r.state === 'submitted') {
      const w = modelRecheckMs();
      this.modelWatch.set(job.id, {target, until: this.now() + w.total, next: this.now() + w.every});
    }
    return r;
  }
  /** The model watcher: while a delivered job runs (first minutes only) and the user is away, peek at
   * its chat about once a minute and switch the model back to Argon/Neon if the app dropped it. */
  async watchModels(): Promise<void> { if (this.opts.driver && this.modelWatch.size) await this.locked('gemini-relay model watch', () => this.watchModelsLocked()); }
  private async watchModelsLocked(): Promise<void> {
    const driver = this.opts.driver!, every = modelRecheckMs().every;
    for (const [id, w] of this.modelWatch) {
      const job = this.store.get(id);
      if (!job || !['submitted', 'submitting'].includes(job.state) || this.now() > w.until) { this.modelWatch.delete(id); continue; }
      if (this.now() < w.next) continue;
      if (await this.isLocked() || await this.inGemini() || !(await this.away()) || this.store.heldFor(w.target.folder)) return;
      w.next = this.now() + every;
      try {
        const r = await recheckChatModel(driver, w.target, this.opts.deliverOpts?.settleMs);
        if (r.switched) console.error(`[Gemini native] ${id} → "${w.target.title}": model watch switched "${r.model}" back to Argon/Neon`);
      } catch (error) {
        if (!(error instanceof ScreenInUse)) console.error(`[Gemini native] ${id} → "${w.target.title}": model watch: ${error instanceof Error ? error.message : String(error)}`);
      }
      return; // one chat per tick
    }
  }
  /** UI work runs only while this process holds the shared automation lock (see ui-lock.ts);
   * when another bridge driver holds it, this tick does nothing and the next one retries. */
  private async locked(owner: string, work: () => Promise<void>): Promise<void> {
    const release = tryUiLock(dirname(this.opts.statePath), owner, this.now);
    if (!release) return;
    try { await work(); } finally { release(); }
  }
  /** Watches each active bound project's gemini.md via SHA-256 (0 tokens, ~0 CPU when unchanged)
   * and wakes the matching native Gemini Mac App chat immediately when non-Gemini content changes. */
  async wakeGeminiMeetings(): Promise<void> {
    // Typing into the Gemini window takes the user's screen, so by default the relay only posts a
    // macOS notification (no focus, no window) and Gemini pulls work itself via argon_worker_wait_meeting.
    const uiWake = !!this.opts.driver && process.env.OAB_GEMINI_UI_WAKE === '1';
    const n = new NativeWorkflow(this.opts.statePath + '.native.sqlite', this.now);
    let routes: NativeTarget[];
    try {
      routes = n.routes().filter(r => r.status === 'active').map(r => ({title: r.title, folder: r.folder}));
    } finally { n.close(); }
    if (!routes.length) return;
    const settleMs = Number(process.env.OAB_GEMINI_FILE_SETTLE_MS) || 2_000;
    this.fileWatch ??= new GeminiFileWatch(this.opts.statePath + '.gemini-file-watch.json', settleMs, 15_000, this.now);
    this.fileWatch.scan(routes);
    if (!this.fileWatch.pending().length) return;
    if (!uiWake) { await this.noticeGeminiMeetings(); return; }
    await this.locked('gemini-relay meeting wake', () => this.wakeGeminiMeetingsLocked());
  }
  /** One passive notification per change, skipped while a Gemini chat already waits on that file. */
  private async noticeGeminiMeetings(): Promise<void> {
    const watch = this.fileWatch!, dir = dirname(this.opts.statePath);
    // While Gemini is out (quota/outage) its work goes to ChatGPT, so the notice names ChatGPT.
    let geminiOut = false;
    try { geminiOut = (JSON.parse(readFileSync(workerStatusPath(this.opts.statePath), 'utf8')) as WorkerStatus).providers?.gemini?.state !== 'ok'; } catch { /* no status: notify */ }
    for (const w of watch.pending()) {
      watch.done(w);
      let real = w.file;
      try { real = realpathSync(w.file); } catch { /* gone: notify with the watched path */ }
      if (watch.expired(w) || hasActiveMeetingWaiter(dir, real, this.now())) continue;
      const body = `${w.title}: gemini.md có việc mới (${w.sha256.slice(0, 8)})`.replace(/["\\\r\n]/g, ' ');
      await new Promise<void>(res => execFile('/usr/bin/osascript', ['-e', `display notification "${body}" with title "Agent Bridge → ${geminiOut ? 'ChatGPT' : 'Gemini'}"`], {timeout: 10_000}, () => res()));
      writeEvent({component: 'gemini_native', step: 'meeting_wake', event: 'notified', outcome: 'ok', error_code: null, message: `${w.title} (${w.file}): notification only`});
    }
  }
  private async wakeGeminiMeetingsLocked(): Promise<void> {
    const watch = this.fileWatch!, driver = this.opts.driver!;
    for (const w of watch.pending()) {
      if (watch.expired(w)) { watch.done(w); this.wakeAttempts.delete(w.event); continue; }
      if (this.store.heldFor(w.folder)) continue;
      const a = this.wakeAttempts.get(w.event) ?? {n: 0, next: 0};
      if (this.now() < a.next) continue;
      if (await this.isLocked() || await this.inGemini()) return;
      if (!(await this.idle.ready('meeting-wake:' + w.event, SHORT_PAUSE_SEC, uiIdleSec() * 1000))) return;
      const r = await sendMeetingWake(driver, {title: w.title, folder: w.folder}, w, this.opts.deliverOpts);
      writeEvent({component: 'gemini_native', step: 'meeting_wake', event: r.state,
        outcome: r.state === 'sent' ? 'ok' : r.state === 'failed' ? 'error' : 'wait',
        error_code: r.state === 'failed' ? 'meeting_wake_failed' : null,
        message: `${w.title} (${w.file}): ${r.state}${r.detail ? ' — ' + r.detail : ''}`});
      if (r.state === 'sent') {
        console.error(`[gemini.md → Gemini] woke "${w.title}" (${w.file}, sha256:${w.sha256.slice(0, 8)})`);
        watch.done(w); this.wakeAttempts.delete(w.event);
        return;
      }
      if (r.state === 'waiting') { a.next = this.now() + 15_000; this.wakeAttempts.set(w.event, a); continue; }
      a.n++; a.next = this.now() + 30_000; this.wakeAttempts.set(w.event, a);
      console.error(`[gemini.md → Gemini] "${w.title}" ${r.state}: ${r.detail ?? ''}`);
      if (r.state === 'failed' || a.n >= 5) { watch.done(w); this.wakeAttempts.delete(w.event); }
    }
  }
  async deliverReady(): Promise<void> { await this.locked('gemini-relay deliver', () => this.deliverReadyLocked()); }
  private async deliverReadyLocked(): Promise<void> {
    const s = this.store;
    for (const queued of s.ready()) {
      const job = s.get(queued.id);
      if (!job || job.state !== 'queued') continue;
      if (!s.ready().some(r => r.id === job.id)) continue;
      if (this.opts.driver && job.chatUrl.startsWith('native-task:')) {
        const res = await this.deliverJob(job);
        // Once one chat receives a fresh handoff, it holds the UI until it calls argon_worker_context.
        // A stuck chat (busy/retry/stale/missing_route/held) did not submit, so the next chat delivers in this same tick.
        if (res.state === 'submitted') break;
        continue;
      }
      if (job.message.meta?.workflow === 'gateway-answer') continue;
      try { await this.opts.wakeLegacy?.(job); }
      catch (error) {
        const desc = this.describe(job);
        console.error(`[Gemini route] ${job.id} → "${desc.title}" (${desc.project}): ${String(error)}`);
      }
    }
  }
  async oversee(): Promise<void> { if (this.opts.driver) await this.locked('gemini-relay oversight', () => this.overseeLocked()); }
  private async overseeLocked(): Promise<void> {
    if (!this.opts.driver) return;
    const s = this.store, driver = this.opts.driver;
    const clarifyFailed = (job: WebJob, c: {id: string; author: string; text: string}, detail: string, desc: {title: string; project: string}) => {
      const n = new NativeWorkflow(this.opts.statePath + '.native.sqlite', this.now);
      try {
        n.notify(job.message, ['claude', 'codex'], 'clarify-failed:' + c.id, `Agent Bridge: the clarification from ${c.author} for job ${job.id} was NOT delivered to Gemini: ${detail}. Text: ${c.text.slice(0, 500)}. Check argon_job(action="log", id="${job.id}") and resend or block the job; informational, no reply needed.`);
      } catch (error) {
        console.error(`[Gemini clarify] ${job.id} → "${desc.title}" (${desc.project}): notify: ${String(error)}`);
      } finally { n.close(); }
    };
    const jobOver = (id: string) => ['blocked', 'completed', 'cancelled'].includes(s.get(id)?.state ?? '');
    let inUse: boolean | undefined;
    const userInApp = async () => inUse ??= await this.inGemini();
    for (const c of s.pendingClarifications()) {
      if ((this.clarifyNext.get(c.id) ?? 0) > this.now()) continue;
      if (await this.isLocked()) return;
      if (await userInApp()) break;
      if (!(await this.idle.ready('clarify:' + c.id, SHORT_PAUSE_SEC, uiIdleSec() * 1000))) return;
      const job = s.get(c.jobId);
      if (!job || !['submitted', 'submitting'].includes(job.state)) {
        const desc = job ? this.describe(job) : {title: 'unrouted', project: 'unrouted'};
        s.markClarification(c.id, 'failed', 'Job is no longer running in Gemini');
        if (job) clarifyFailed(job, c, 'the job is no longer running in Gemini', desc);
        continue;
      }
      const desc = this.describe(job);
      if (s.heldFor(desc.folder)) continue;
      const r = await withEventContext(messageContext(job.message), () => eventStep('gemini_native', 'clarify', () => sendClarification(driver, {title: desc.title, folder: desc.folder}, job.id, c.author, c.text, {...this.opts.deliverOpts, jobOver})));
      writeEvent({...messageContext(job.message), component: 'gemini_native', step: 'clarify', event: r.state, outcome: r.state === 'sent' ? 'ok' : r.state === 'failed' ? 'error' : 'wait', error_code: r.state === 'failed' ? 'delivery_unconfirmed' : null});
      if (r.state === 'waiting') { this.clarifyNext.set(c.id, this.now() + 30_000); return; }
      const final = r.state === 'retry' && c.attempts >= 4 ? 'failed' : r.state === 'retry' ? 'pending' : r.state;
      s.markClarification(c.id, final, r.detail); this.clarifyNext.set(c.id, this.now() + 20_000);
      if (final === 'failed') clarifyFailed(job, c, r.detail ?? 'unknown', desc);
      console.error(`[Gemini clarify] ${job.id} → "${desc.title}" (${desc.project}): ${final}${r.detail ? ' — ' + r.detail : ''}`);
      return;
    }
    // Behind a locked screen Gemini's chat cannot be read, so a working job would look stopped.
    if (await this.isLocked()) return;
    const job = s.oversightDue(this.opts.silenceMs ?? DEFAULT_OVERSIGHT_SILENCE_MS)[0];
    if (!job) return;
    const desc = this.describe(job);
    try {
      if (!s.workerAccepted(job.id)) {
        if (await userInApp() || !(await this.away())) return;
        const n = new NativeWorkflow(this.opts.statePath + '.native.sqlite', this.now);
        try {
          const route = n.jobRoute(job.message, false);
          if (s.heldFor(route.folder)) return;
          const log = await readJobLog(driver, route, job.id, this.opts.deliverOpts?.settleMs);
          s.recordOversight(job.id, log ?? {lines: [], running: false, writesFolder: false});
          // A plain AX value containing @argon-worker does not attest a mention chip
          // or connector attachment. Only a context call proves the worker picked up.
          const missing = (log?.lines ?? []).find(l => !normalizePrompt(l).includes(`[OAB job ${job.id}]`) && !/If this tool is unavailable, say/i.test(normalizePrompt(l)) && /argon worker connector not attached|(?:connector|argon.worker|argon_worker_context).{0,100}(?:not attached|not available|unavailable|not connected|not enabled|missing)|(?:no access|cannot access|do not have|don't have).{0,80}(?:connector|argon_worker_context)/i.test(normalizePrompt(l)));
          if (missing) {
            if (job.message.meta?.nativePlanId) n.reportUnavailable(n.jobPlan(job.message, false).claude, 'gemini', 'tools', `Bound chat reported: ${missing}`.slice(0, 2000));
            s.blockStopped(job.id, `Argon Worker connector not attached in the bound chat: ${missing.slice(0, 500)}. No argon_worker_context call was received.`);
          } else if (!log?.running && this.now() - (s.idleSince(job.id) ?? this.now()) >= 120_000) {
            s.blockStopped(job.id, 'Gemini did not call argon_worker_context after delivery and 2 minutes idle. Connector attachment is unconfirmed; no worker execution was accepted.');
          }
        } finally { n.close(); }
        return;
      }
      if (job.message.meta?.workflow !== 'gateway-answer') {
        const n = new NativeWorkflow(this.opts.statePath + '.native.sqlite', this.now);
        let fresh: {fresh: true} | {fresh: false; reason: string};
        try { fresh = n.isJobFresh(job.message); } finally { n.close(); }
        if (!fresh.fresh) {
          console.error(`[Gemini check-in] ${job.id} → "${desc.title}" (${desc.project}): ${fresh.reason}`);
          s.markOversightStale(job.id);
          s.notifyStuck(job, 'stale_plan', fresh.reason, 'Create and confirm a new objective revision with argon_plan, or wait for the running worker to submit its stale-flagged proposal.', desc);
          return;
        }
      }
      if (await userInApp() || !(await this.away())) return;
      if (job.message.meta?.workflow === 'gateway-answer') {
        const n = new NativeWorkflow(this.opts.statePath + '.native.sqlite', this.now);
        try {
          const route = n.jobRoute(job.message); if (s.heldFor(route.folder)) return;
          const log = await withEventContext(messageContext(job.message), () => eventStep('gemini_native', 'oversight', () => readJobLog(driver, route, job.id, this.opts.deliverOpts?.settleMs)));
          s.recordOversight(job.id, {lines: [], running: log?.running ?? false, writesFolder: log?.writesFolder ?? false});
          const quota = (log?.lines ?? []).some(l => /(usage|rate) limit|quota|limit reached|available again|try again (later|at|in)/i.test(l));
          if (log && !log.running && quota) { n.reportAccountQuota(route.account, job.message.identity); s.endAnswer(job.id, 'Gemini quota exhausted'); }
          else if (log?.writesFolder) s.endAnswer(job.id, 'Gemini attempted folder writes during an answer-only request');
          else if (!log?.running && this.now() - (s.idleSince(job.id) ?? this.now()) >= 600_000) s.endAnswer(job.id, 'Gemini stopped without submitting an answer');
        } finally { n.close(); }
        return;
      }
      const n = new NativeWorkflow(this.opts.statePath + '.native.sqlite', this.now);
      let p: ReturnType<NativeWorkflow['jobPlan']>;
      try { p = n.jobPlan(job.message); } finally { n.close(); }
      const route = n.liveRoute(p.route);
      if (s.heldFor(route.folder)) return;
      const log = await withEventContext(messageContext(job.message), () => eventStep('gemini_native', 'oversight', () => readJobLog(driver, {title: route.title, folder: route.folder}, job.id, this.opts.deliverOpts?.settleMs)));
      const wasIdle = s.idleSince(job.id) !== null;
      const fresh = s.recordOversight(job.id, log ?? {lines: [], running: false, writesFolder: false});
      console.error(`[Gemini check-in] ${job.id} → "${route.title}" (${route.project}): ${log ? `${fresh.length} new line(s), ${log.running ? 'running' : 'not running'}${log.writesFolder ? ', writes connected folder' : ''}` : 'handoff message not visible'}`);
      const last = (log?.lines ?? []).slice(-6).map(l => '- ' + l);
      const quota = (log?.lines ?? []).slice(-8).find(l => /(usage|rate) limit|quota|limit reached|available again|try again (later|at|in)/i.test(l));
      if (log && !log.running && quota) {
        const nw = new NativeWorkflow(this.opts.statePath + '.native.sqlite', this.now);
        try { nw.reportUnavailable(p.claude, 'gemini', 'quota', `Gemini app showed: ${quota}`.slice(0, 2000)); }
        catch (error) { console.error(`[Gemini check-in] ${job.id} → "${route.title}" (${route.project}): availability: ${String(error)}`); }
        finally { nw.close(); }
        s.blockStopped(job.id, `Gemini ran out of quota mid-task ("${quota.slice(0, 200)}"). No result was submitted.`);
        return;
      }
      if (!log || !log.running) {
        const since = s.idleSince(job.id) ?? this.now();
        if (this.now() - since >= 600_000) {
          s.blockStopped(job.id, `Gemini stopped without submitting a result (stopped by the user, an error, or an unanswered question) and stayed idle 10 minutes. Last visible lines: ${(log?.lines ?? []).slice(-4).join(' / ').slice(0, 800)}`);
          return;
        }
        if (!wasIdle) {
          const nw = new NativeWorkflow(this.opts.statePath + '.native.sqlite', this.now);
          try {
            nw.notify(job.message, ['codex', 'claude'], `idle:${job.id}:${since}`, [`Agent Bridge: Gemini is no longer generating on job ${job.id} ("${route.title}") and has NOT submitted a result, so the job is not done.`,
              `Last visible lines:`, ...last, `If it stopped to ask something or went off track, answer with argon_job(action="clarify", id="${job.id}", text="...") within 10 minutes and it continues; otherwise the job is blocked and Claude uses the labelled fallback.`].join('\n'));
          } finally { nw.close(); }
        }
        return;
      }
      if (!fresh.length && !(log.writesFolder && s.oversight(job.id).checkins === 0)) return;
      // The receiving chat wrote the plan, so the objective is not repeated, and only the newest
      // lines go out (each check-in stays in its context for the rest of the chat).
      const text = [`Agent Bridge check-in: Gemini is ${log.running ? 'still working' : 'no longer generating'} on job ${job.id} ("${route.title}", plan ${p.id}). New visible steps:`,
        ...fresh.slice(-12).map(l => '- ' + l.slice(0, 200)),
        ...(log.writesFolder ? [`WARNING: Gemini says it is backing up the connected folder, so it may write to ${route.folder} outside the review queue. Check git status; if so, clarify: no file changes, return a proposal via argon_worker_complete.`] : []),
        `Off track (hallucination, wrong context, scope drift)? argon_job(action="clarify", id="${job.id}", text="<short correction>"). On track: do nothing, no reply. Full log: argon_job(action="log").`].join('\n');
      const nw = new NativeWorkflow(this.opts.statePath + '.native.sqlite', this.now);
      // Only the first check-in (did Gemini understand the task?) and a folder-write warning start a
      // Claude turn; later ones are notes on its next prompt, and argon_job(action="log") has them all.
      const loud = s.oversight(job.id).checkins === 0 || log.writesFolder;
      try { nw.notify(job.message, ['codex', 'claude'], `checkin:${job.id}:${this.now()}`, text, loud ? {} : {quiet: true, note: `Gemini check-in on job ${job.id}: ${fresh.slice(-3).join(' / ').slice(0, 300)}`}); } finally { nw.close(); }
      s.markOversightNotified(job.id);
    } catch (error) {
      if (!(error instanceof ScreenInUse)) {
        console.error(`[Gemini check-in] ${job.id} → "${desc.title}" (${desc.project}): ${String(error)}`);
      }
    }
  }
}
