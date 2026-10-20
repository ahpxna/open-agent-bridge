import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtempSync, readFileSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename, join} from 'node:path';
import type {GeminiWebStore, WebJob} from './store.js';

const exec = promisify(execFile);
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

export interface AxNode {
  path: string; role: string; subrole?: string; title?: string; desc?: string; value?: string;
  id?: string; help?: string; placeholder?: string; enabled?: boolean; focused?: boolean; selected?: boolean; n?: number;
}
/** Accessibility primitives of tools/gemini-driver (fixed to the Gemini app). */
export interface GeminiDriver {
  activate(): Promise<void>;
  tree(depth?: number): Promise<AxNode[]>;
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
export function appDriver(appPath: string, opts: {mayActivate?: () => Promise<boolean>} = {}): GeminiDriver {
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
  // Gemini exposes its window only while frontmost (it may live on another Space, which
  // takes a moment to switch to), and macOS hands focus back to the previous app shortly
  // after each helper run. So every step first brings the window back and waits for it.
  // Background first: when Gemini's window is on the current desktop (e.g. "Assign To:
  // All Desktops", not full screen) Accessibility can read it, set text and press Send
  // without bringing Gemini forward. Only if it is not visible, bring it to the front.
  const visible = async () => (await call(['tree', '0'])).nodes.length > 0;
  const bringForward = async () => {
    for (const deadline = Date.now() + 5000; ; await sleep(200)) {
      await call(['activate']);
      if (await visible()) return;
      if (Date.now() > deadline) throw Error('Gemini window not visible');
    }
  };
  const ensureWindow = async () => { if (!(await visible())) await bringForward(); };
  return {
    // Every operation starts here. The steps inside it may re-show the window freely,
    // but starting one must not pull Gemini over the screen the user is working on.
    async activate() {
      if (await visible()) return;
      if (opts.mayActivate && !(await opts.mayActivate()))
        throw new ScreenInUse('Gemini is not on your screen and you are using the computer; waiting until you step away to bring it forward');
      await bringForward();
    },
    async tree(depth = 60) { await ensureWindow(); return (await call(['tree', String(depth)])).nodes; },
    async press(path, role, l) { await ensureWindow(); await call(['press', path, role, ...(l === undefined ? [] : [l])]); },
    async type(path, role, text) { await ensureWindow(); return (await call(['type', path, role], text)).value ?? ''; },
    async clear(path, role) { await ensureWindow(); await call(['setvalue', path, role], ''); },
    async setText(path, role, text) { await ensureWindow(); return (await call(['setvalue', path, role], text)).value ?? ''; },
    async key(name) { await ensureWindow(); await call(['key', name]); },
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
  };
}

/** What Gemini is showing for one job: its visible thinking summaries and step lines
 * after the job's handoff message, whether it is still running, and whether the app
 * says it is backing up (i.e. writing to) the connected folder. */
export interface JobLog { lines: string[]; running: boolean; writesFolder: boolean; }
export function jobLog(nodes: AxNode[], marker: string): JobLog | undefined {
  const start = nodes.findIndex(n => all(n).includes(marker));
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
async function selectChat(driver: GeminiDriver, target: NativeTarget, settle: number): Promise<AxNode[]> {
  let nodes = await driver.tree();
  if (!observe(nodes).windowTitle.endsWith('— ' + target.title)) {
    nodes = await withSidebar(driver, nodes, settle);
    const row = sidebarChat(nodes, target.title);
    await driver.press(row.path, row.role, label(row));
    for (const deadline = Date.now() + 6 * settle; ;) {
      await sleep(settle / 2);
      nodes = await driver.tree();
      if (observe(nodes).windowTitle.endsWith('— ' + target.title) || Date.now() > deadline) break;
    }
  }
  if (!observe(nodes).windowTitle.endsWith('— ' + target.title)) throw new NativeDeliveryError(`Could not open chat "${target.title}"`, false);
  return nodes;
}
/** Read-only look at the job's chat; restores the app the user was in. */
export async function readJobLog(driver: GeminiDriver, target: NativeTarget, jobId: string, settle = 1200): Promise<JobLog | undefined> {
  const previous = await driver.frontApp();
  try { await driver.activate(); return jobLog(await selectChat(driver, target, settle), `[OAB job ${jobId}]`); }
  finally { await driver.restore(previous); }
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
  let pressed = false;
  try {
    await driver.activate();
    let nodes = await selectChat(driver, target, settle);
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
      seen = observe(nodes = await driver.tree());
      if (!seen.composer || seen.composer.value) return {state: 'retry', detail: 'Could not clear the bridge\'s own unsent draft'};
    }
    const typed = driver.setText ? await driver.setText(seen.composer.path, 'AXTextArea', message)
      : await driver.type(seen.composer.path, 'AXTextArea', message);
    if (!message.startsWith(typed) || typed.length < Math.min(message.length, 300)) {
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
      if (!observe(nodes).composer?.value && nodes.some(n => n.role !== 'AXTextArea' && all(n).includes(message.slice(0, 60)))) return {state: 'sent'};
    }
    return {state: 'failed', detail: 'Send pressed but the clarification was not confirmed in the chat (Gemini may still be busy); not resent'};
  } catch (error) {
    if (error instanceof ScreenInUse || (!pressed && error instanceof NativeDeliveryError && error.busy)) return {state: 'waiting', detail: error.message};
    return {state: pressed ? 'failed' : 'retry', detail: error instanceof Error ? error.message : String(error)};
  } finally { await driver.restore(previous); }
}

export class NativeDeliveryError extends Error {
  /** busy: the chat is working or holds the user's draft; wait for it, it is not a failure. */
  constructor(message: string, readonly permanent: boolean, readonly busy = false) { super(message); }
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
/** True when bringing Gemini forward cannot disturb the user: no keyboard/mouse input for
 * `idleSec` (OAB_UI_IDLE_SEC, default 180) and no app keeping the display awake, such as a
 * playing video or a presentation. */
export async function userAway(idleSec = Number(process.env.OAB_UI_IDLE_SEC) || 180,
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
/** Exactly one sidebar chat whose label is the title, optionally followed by ", <task state>". */
export function sidebarChat(nodes: AxNode[], title: string): AxNode {
  const outline = nodes.find(n => n.role === 'AXOutline' && label(n) === 'Sidebar');
  if (!outline) throw new NativeDeliveryError('Gemini sidebar not visible', false);
  const hits = nodes.filter(n => n.role === 'AXButton' && n.path.startsWith(outline.path + '/') &&
    (label(n) === title || label(n).startsWith(title + ', ')));
  if (hits.length !== 1) throw new NativeDeliveryError(hits.length ? `Chat title "${title}" is ambiguous (${hits.length} matches)` : `Chat "${title}" not found in the Gemini sidebar`, true);
  return hits[0];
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
  let token: string | undefined, sent = false;
  try {
    await driver.activate();
    await sleep(settle / 2);
    let nodes = await withSidebar(driver, await driver.tree(), settle);
    const row = sidebarChat(nodes, target.title);
    await driver.press(row.path, row.role, label(row));
    await sleep(settle);
    // The folder chip and model render a moment after the chat switches.
    let seen = observe(nodes = await driver.tree());
    for (const deadline = Date.now() + 6 * settle; Date.now() < deadline &&
      !(seen.windowTitle.endsWith('— ' + target.title) && seen.folderChip && seen.model && seen.composer);) {
      await sleep(Math.max(200, settle / 2));
      seen = observe(nodes = await driver.tree());
    }
    if (!seen.windowTitle.endsWith('— ' + target.title)) throw new NativeDeliveryError(`Selected window is "${seen.windowTitle}", not chat "${target.title}"`, true);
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
      seen = observe(nodes = await driver.tree());
      if (!seen.composer || seen.composer.value) throw new NativeDeliveryError('Could not clear the stale handoff draft', false);
    }
    if (seen.folderChip !== basename(target.folder)) throw new NativeDeliveryError(`Chat folder is "${seen.folderChip ?? 'none'}", expected "${basename(target.folder)}"`, true);
    if (!/^argon(\s+\S+)?$/i.test(seen.model ?? '')) throw new NativeDeliveryError(`Model is "${seen.model ?? 'unknown'}", not Argon`, true);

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
    // Exact check of what the box now holds (driver returns up to the first 400 characters).
    if (!handoff.startsWith(typed) || typed.length < Math.min(handoff.length, 300)) {
      if (driver.clear) await driver.clear(seen.composer.path, 'AXTextArea').catch(() => undefined);
      throw new NativeDeliveryError('Prompt box did not take the exact handoff text (cleared it; nothing was sent)', false);
    }
    nodes = await driver.tree();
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
    for (const deadline = Date.now() + confirm; Date.now() < deadline;) {
      await sleep(1000);
      nodes = await driver.tree();
      const now = observe(nodes);
      if (!now.composer?.value && nodes.some(n => n.role !== 'AXTextArea' && all(n).includes(marker))) {
        store.checkpointNative(job.id, token, 'submitted', target.title, target.folder, 'task', 'argon', 'not-exposed', 'not-exposed');
        return {state: 'submitted'};
      }
    }
    throw new NativeDeliveryError('Send pressed but the prompt was not confirmed in the chat', true);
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
    await driver.restore(previous);
  }
}
