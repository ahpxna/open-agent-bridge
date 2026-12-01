import {execFile} from 'node:child_process';
import {AsyncLocalStorage} from 'node:async_hooks';
import {randomUUID} from 'node:crypto';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {label, screenLocked, uiIdleSec, userIdleSeconds, type AxNode} from '../gemini-web/native-app.js';
import {tryUiLock} from '../gemini-web/ui-lock.js';
import {AgentError, type AgentRunner} from './gateway.js';

/**
 * ChatGPT chat backend: drives the user's logged-in ChatGPT desktop app through
 * ArgonChatGPTDriver.app (tools/gemini-driver/build-chatgpt.sh), the Accessibility helper
 * the Gemini relay uses, built for /Applications/ChatGPT.app. No cookies, tokens, private
 * endpoints or API keys: only what the app shows on screen.
 *
 * Every call opens a new Temporary Chat (never a chat in the user's history), selects the
 * strongest model from the picker's menu, turns on the profile's tools (Web search and Browser),
 * sends, then reads the answer read-only. The app's menus open only from the keyboard, so these
 * steps bring ChatGPT forward, and every key goes to a control whose focus was checked first.
 * It fails closed: an unrecognized screen is 503, and a limit or a downgrade notice is 429
 * rate_limit; a weaker model's answer is never returned.
 * UI steps hold the cross-process UI lock shared with the Gemini relay (ui-lock.ts).
 */
const exec = promisify(execFile);
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

export interface ChatGptDriver {
  /** Keeps concurrent requests attached to their own temporary windows. */
  withSession?<T>(run: () => Promise<T>): Promise<T>;
  /** Opens and verifies a temporary window before any conversation content is read. */
  newTemporary?(): Promise<void>;
  tree(depth?: number, valueChars?: number): Promise<AxNode[]>;
  /** The app's menu bar and open menus/popovers (paths "m/..."). */
  menus(depth?: number): Promise<AxNode[]>;
  activate(): Promise<void>;
  /** A key event to the app; brings it to the front first. */
  key(name: 'escape' | 'return' | 'down' | 'tab'): Promise<void>;
  /** Moves the keyboard focus to an element; brings the app to the front first. */
  focus(path: string, role: string): Promise<void>;
  press(path: string, role: string, label?: string): Promise<void>;
  showMenu(path: string, role: string, label?: string): Promise<void>;
  /** The focused element, then its ancestors (windows without their title). */
  focused(): Promise<Array<{role: string; label: string}>>;
  setText(path: string, role: string, text: string): Promise<string>;
  type(path: string, role: string, text: string): Promise<string>;
  frontApp(): Promise<string | undefined>;
  restore(app: string | undefined): Promise<void>;
}
/** A driver error code such as "chatgpt-not-running"; may contain UI text, so it never crosses HTTP. */
export class DriverError extends Error {
  constructor(message: string, readonly diagnostic?: string) { super(message); }
}

export function chatgptAppDriver(appPath: string): ChatGptDriver {
  const sessions = new AsyncLocalStorage<{windowId: number}>();
  const fallback = {windowId: 0};
  const session = () => sessions.getStore() ?? fallback;
  const call = async (args: string[], text?: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'argon-chatgpt-'));
    const out = join(dir, 'out.json');
    try {
      const extra = text === undefined ? [] : [join(dir, 'in.txt')];
      if (text !== undefined) writeFileSync(extra[0], text, {mode: 0o600});
      let launchError: unknown;
      await exec('/usr/bin/open', ['-n', '-W', '-g', '-a', appPath, '--args', out, ...args, ...extra], {timeout: 90_000}).catch(e => { launchError = e; });
      for (const deadline = Date.now() + (launchError ? 10_000 : 60_000); ; await sleep(100)) {
        let r: any;
        try { r = JSON.parse(readFileSync(out, 'utf8')); }
        catch { if (Date.now() > deadline) throw new DriverError('no-result'); continue; }
        if (!r.ok) throw new DriverError(String(r.error), typeof r.diagnostic === 'string' ? r.diagnostic.slice(0, 2000) : undefined);
        return r;
      }
    } finally { rmSync(dir, {recursive: true, force: true}); }
  };
  return {
    withSession(run) { return sessions.run({windowId: 0}, run); },
    async newTemporary() {
      session().windowId = 0;
      // The native verifier uses AXFocusedWindow, which requires ChatGPT in front.
      await call(['activate']);
      const result = await call(['newtemporary']);
      if (!Number.isInteger(result.windowId) || result.windowId <= 0) throw new DriverError('temporary-window-unverified');
      session().windowId = result.windowId;
    },
    async tree(depth = 80, valueChars = 300) {
      if (!session().windowId) throw new DriverError('temporary-window-required');
      return (await call(['tree', String(depth), String(valueChars), String(session().windowId)])).nodes;
    },
    async menus(depth = 12) { return (await call(['menus', String(depth), '300', String(session().windowId)])).nodes; },
    async activate() { await call(['activate']); },
    async key(name) { await call(['key', name]); },
    async focus(path, role) { await call(['focus', path, role]); },
    async press(path, role, l) { await call(['press', path, role, ...(l === undefined ? [] : [l])]); },
    async showMenu(path, role, l) { await call(['showmenu', path, role, ...(l === undefined ? [] : [l])]); },
    async focused() { return (await call(['focused', String(session().windowId)])).chain; },
    async setText(path, role, text) { return (await call(['setvalue', path, role], text)).value ?? ''; },
    async type(path, role, text) { return (await call(['type', path, role], text)).value ?? ''; },
    async frontApp() {
      try {
        const front = (await exec('/usr/bin/lsappinfo', ['front'])).stdout.trim();
        return /"LSBundlePath"="([^"]+)"/.exec((await exec('/usr/bin/lsappinfo', ['info', '-only', 'bundlepath', front])).stdout)?.[1];
      } catch { return undefined; }
    },
    async restore(app) {
      if (!app || app.endsWith('/ChatGPT.app')) return;
      if ((await this.frontApp())?.endsWith('/ChatGPT.app')) await exec('/usr/bin/open', ['-a', app]).catch(() => undefined);
    },
  };
}

/** What the runner looks for on screen. Defaults are best guesses; calibrate them with
 * `agent-gateway chatgpt-inspect` and a JSON override (regex strings, case-insensitive). */
export interface ChatGptProfile {
  /** The app's other modes (Work, Codex) can act on the computer; calls run in ChatGPT mode only.
   * `modeSwitch` matches the mode button's label and captures the mode it shows, which must match
   * `chatMode`. Temporary chats hide the button; when it shows another mode the call fails closed. */
  modeSwitch?: RegExp; chatMode?: RegExp;
  /** Menu bar item that opens a new temporary chat in one step; without it, newChat + temporaryOn. */
  newTemporary?: RegExp;
  newChat: RegExp; temporaryOn: RegExp; temporaryActive: RegExp;
  /** The model picker, which shows no model name. `modelMenu` is the item in its menu that opens
   * the model list, and `effortStatus` the effort level that menu shows ("High, 3 of 3."), which
   * must be at its top for the chosen model. */
  modelPicker: RegExp; modelMenu?: RegExp; effortStatus?: RegExp;
  /** Strongest first; options that match the same entry rank by version (GPT-6 before GPT-5.6).
   * An option that is absent (not on this plan) is skipped; one that is present but disabled or
   * limited makes the call 429, never a weaker pick. */
  strongest: RegExp[]; weaker: RegExp; upsell: RegExp;
  /** Tools every call turns on. Typing `toolsKey` and a tool's `query` in the composer opens the
   * tools palette filtered to it, where `option` is its entry; `active` is its pill, a line of the
   * composer's text outside the message. Any other pill fails the call closed. After Send the
   * runner only reads, so a tool that waits for an approval on screen gets none and the call
   * times out. `toolsMenu` is the button that opens the same palette (inspect only). */
  toolsMenu?: RegExp; toolsKey?: string; tools: Array<{option: RegExp; active: RegExp; query: string}>;
  composer: RegExp; input: 'setvalue' | 'type'; send: RegExp; stop: RegExp;
  loggedOut: RegExp; limit: RegExp; downgrade: RegExp; error: RegExp;
  answerRoles: string[]; answerSkip: RegExp; answerEnd: RegExp;
}
export const DEFAULT_PROFILE: ChatGptProfile = {
  modeSwitch: /^switch mode, current mode: (.+)$/i,
  chatMode: /^chatgpt$/i,
  newTemporary: /^new temporary chat$/i,
  newChat: /^new chat$/i,
  temporaryOn: /^(turn on |new )?temporary chat$/i,
  temporaryActive: /turn off temporary chat|won['’]t appear in (your )?history|temporary chats? (are not|aren['’]t|won['’]t be) saved/i,
  modelPicker: /^select (chatgpt )?model$|^model (selector|picker)$|^(choose|switch) (a )?model$/i,
  modelMenu: /^select model$/i,
  effortStatus: /\b(\d+) of (\d+)\b/,
  strongest: [/\bpro\b/i, /\bthinking\b/i, /^gpt-\d/i],
  weaker: /\b(mini|nano|light|instant|fast|auto)\b/i,
  upsell: /\bupgrade\b|\bget (plus|pro)\b|\btry (plus|pro)\b|\blocked\b|access options/i,
  toolsMenu: /^add files and more$/i,
  toolsKey: '@',
  tools: [{option: /^web search\b/i, active: /^(web )?search$/i, query: 'websearch'}, {option: /^browser\b/i, active: /^browser$/i, query: 'browser'}],
  composer: /ask (anything|chatgpt)|message chatgpt|send a message|chat with chatgpt/i,
  input: 'setvalue',
  send: /^send( message| prompt)?$/i,
  stop: /^stop( generating| streaming| response)?$/i,
  loggedOut: /^(log in|sign up|sign in)( to chatgpt)?$/i,
  limit: /(you['’]ve|you have) (reached|hit) (the|your) .{0,60}limit|limit (reached|resets)|usage cap|out of .{0,30}(messages|requests)/i,
  downgrade: /(responses|replies) will use another model|switched to (a |another )?(smaller|lighter|different|another|mini) model/i,
  error: /something went wrong|network error|error (generating|in message stream)|there was an error/i,
  answerRoles: ['AXStaticText'],
  answerSkip: /^(chatgpt said:?|you said:?|thought for\b.*|thinking…?|reasoned for\b.*|searching( the web)?…?|sources)$/i,
  answerEnd: /chatgpt can make mistakes/i,
};
const LIST_KEYS = new Set(['strongest']), OPTIONAL = new Set(['modeSwitch', 'chatMode', 'newTemporary', 'modelMenu', 'effortStatus', 'toolsMenu', 'toolsKey']);
export function parseProfile(raw: Record<string, unknown>): ChatGptProfile {
  const re = (v: unknown, key: string) => {
    if (typeof v !== 'string' || !v) throw new Error(`chatgpt profile: "${key}" must be a regex string`);
    return new RegExp(v, 'i');
  };
  // Typed into the composer, where a line break would send: one line only.
  const typed = (v: unknown, key: string) => {
    if (typeof v !== 'string' || !/^[^\r\n]+$/.test(v)) throw new Error(`chatgpt profile: "${key}" must be one line of text`);
    return v;
  };
  const p: Record<string, unknown> = {...DEFAULT_PROFILE};
  for (const [k, v] of Object.entries(raw)) {
    if (!(k in DEFAULT_PROFILE)) throw new Error(`chatgpt profile: unknown key "${k}"`);
    if (v === null && OPTIONAL.has(k)) p[k] = undefined;
    else if (LIST_KEYS.has(k)) {
      if (!Array.isArray(v) || !v.length) throw new Error(`chatgpt profile: "${k}" must be a non-empty list of regex strings`);
      p[k] = v.map((s, i) => re(s, `${k}[${i}]`));
    } else if (k === 'answerRoles') {
      if (!Array.isArray(v) || !v.every(s => typeof s === 'string')) throw new Error('chatgpt profile: "answerRoles" must be a list of AX roles');
      p[k] = v;
    } else if (k === 'input') {
      if (v !== 'setvalue' && v !== 'type') throw new Error('chatgpt profile: "input" must be "setvalue" or "type"');
      p[k] = v;
    } else if (k === 'toolsKey') p[k] = typed(v, k);
    else if (k === 'tools') {
      if (!Array.isArray(v)) throw new Error('chatgpt profile: "tools" must be a list of {option, active, query}');
      p[k] = v.map((t: Record<string, unknown>, i) => {
        if (!t || typeof t !== 'object') throw new Error(`chatgpt profile: "tools[${i}]" must be {option, active, query}`);
        return {option: re(t.option, `tools[${i}].option`), active: re(t.active, `tools[${i}].active`), query: typed(t.query, `tools[${i}].query`)};
      });
    } else p[k] = re(v, k);
  }
  return p as unknown as ChatGptProfile;
}
export function loadProfile(path?: string): ChatGptProfile {
  return path ? parseProfile(JSON.parse(readFileSync(path, 'utf8'))) : DEFAULT_PROFILE;
}

const PRESSABLE = new Set(['AXButton', 'AXPopUpButton', 'AXMenuButton', 'AXMenuItem', 'AXMenuBarItem', 'AXRadioButton', 'AXCheckBox', 'AXCell', 'AXRow', 'AXLink']);
const PICKERS = new Set(['AXButton', 'AXPopUpButton', 'AXMenuButton']);
const TEXTBOX = new Set(['AXTextArea', 'AXTextField']);
const fields = (n: AxNode) => [n.title, n.desc, n.value, n.help, n.placeholder].filter((s): s is string => !!s);
const matches = (n: AxNode, re: RegExp) => fields(n).some(s => s.length <= 400 && re.test(s));
const parentPath = (p: string) => p.slice(0, Math.max(0, p.lastIndexOf('/')));
const within = (n: AxNode, root: AxNode) => n.path === root.path || n.path.startsWith(root.path + '/');
/** Identity that survives index shifts when a popover is inserted into the tree. */
const shape = (n: AxNode) => `${n.role}\u0000${label(n)}\u0000${n.path.split('/').length}`;
export const findButton = (nodes: AxNode[], re: RegExp) => nodes.find(n => PRESSABLE.has(n.role) && n.enabled !== false && matches(n, re));
export const findPicker = (nodes: AxNode[], re: RegExp) => nodes.find(n => PICKERS.has(n.role) && n.enabled !== false && matches(n, re));
export const findComposer = (nodes: AxNode[], p: ChatGptProfile) => nodes.find(n => TEXTBOX.has(n.role) && (n.id === 'prompt-textarea' || [n.placeholder, n.desc, n.title, n.help].some(s => s && p.composer.test(s))));
/** What a picker shows as selected: its own text and its children's, minus the picker's own name. */
export function shownChoice(nodes: AxNode[], picker: AxNode, pickerRe: RegExp): string {
  const seen = new Set<string>();
  for (const n of nodes) if (within(n, picker)) for (const s of [n.title, n.value, n.desc]) {
    const t = s?.trim();
    if (t && t.length <= 80 && !pickerRe.test(t)) seen.add(t);
  }
  return [...seen].join(' ');
}
/** The mode button and the mode its label shows ("Switch mode, current mode: ChatGPT"). */
function modeOf(nodes: AxNode[], re?: RegExp): {node: AxNode; mode: string} | undefined {
  if (re) for (const n of nodes) for (const s of [n.title, n.desc]) {
    const m = s ? re.exec(s) : null;
    if (m) return {node: n, mode: (m[1] ?? '').trim()};
  }
}
/** First short text on screen (from index `from`) that matches. */
function bannerText(nodes: AxNode[], re: RegExp, from = 0): string | undefined {
  for (const n of nodes.slice(from)) {
    if (TEXTBOX.has(n.role)) continue;
    const hit = fields(n).find(s => s.length <= 400 && re.test(s));
    if (hit) return hit;
  }
}
function pressTarget(nodes: AxNode[], n: AxNode): AxNode | undefined {
  if (PRESSABLE.has(n.role)) return n;
  const byPath = new Map(nodes.map(x => [x.path, x]));
  for (let p = parentPath(n.path); p; p = parentPath(p)) { const a = byPath.get(p); if (a && PRESSABLE.has(a.role)) return a; }
}
/** Index of the last node outside the composer that shows the marker: the end of our message. */
export function markerAt(nodes: AxNode[], marker: string): number {
  const boxes = nodes.filter(n => TEXTBOX.has(n.role));
  let at = -1;
  nodes.forEach((n, i) => { if (!boxes.some(b => within(n, b)) && fields(n).some(s => s.includes(marker))) at = i; });
  return at;
}
/** Answer text after our message, in screen order: pieces under one parent join directly
 * (inline formatting), separate blocks join with a newline. */
export function extractAnswer(nodes: AxNode[], at: number, p: ChatGptProfile): string {
  const boxes = nodes.filter(n => TEXTBOX.has(n.role));
  let out = '', parent: string | undefined;
  for (const n of nodes.slice(at + 1)) {
    if (boxes.some(b => within(n, b))) break;
    const t = n.value || (n.role === 'AXStaticText' ? n.title || n.desc : '') || '';
    if (t && p.answerEnd.test(t)) break;
    if (!p.answerRoles.includes(n.role) || !t || p.answerSkip.test(t.trim())) continue;
    const here = parentPath(n.path);
    out += parent === undefined || here === parent ? t : '\n' + t;
    parent = here;
  }
  return out.trim();
}
/** The JSON value in an answer that ChatGPT showed in a code block (with its language label). */
export function jsonSlice(text: string): string {
  const start = text.search(/[[{]/), end = Math.max(text.lastIndexOf('}'), text.lastIndexOf(']'));
  return start >= 0 && end > start ? text.slice(start, end + 1) : text;
}
/** "in 3 hours", "5:35 PM", "17:35" → the label to show and when to try again. */
export function parseReset(text: string, now: number): {label?: string; until?: number} {
  const rel = /\bin\s+(\d+)\s*(minute|min|hour|hr|day)s?\b/i.exec(text);
  if (rel) {
    const unit = /^d/i.test(rel[2]) ? 86_400_000 : /^h/i.test(rel[2]) ? 3_600_000 : 60_000;
    return {label: rel[0].trim(), until: now + Number(rel[1]) * unit};
  }
  const at = /\b(\d{1,2}):(\d{2})\s*([ap])?\.?m?\.?/i.exec(text);
  if (!at) return {};
  let h = Number(at[1]); const m = Number(at[2]);
  if (at[3]) h = (h % 12) + (/p/i.test(at[3]) ? 12 : 0);
  if (h > 23 || m > 59) return {label: at[0].trim()};
  const d = new Date(now); d.setHours(h, m, 0, 0);
  if (d.getTime() <= now) d.setDate(d.getDate() + 1);
  return {label: at[0].trim(), until: d.getTime()};
}

/** Calibration report (agent-gateway chatgpt-inspect): what each profile entry finds on screen. */
/** One node with every field the profile can match on (long values cut). */
export const detail = (n?: AxNode) => n ? JSON.stringify({path: n.path, role: n.role, subrole: n.subrole, title: n.title, desc: n.desc,
  value: n.value?.slice(0, 120), id: n.id, help: n.help, placeholder: n.placeholder, mark: n.mark, enabled: n.enabled, selected: n.selected, n: n.n,
  actions: n.actions}) : 'NOT FOUND';
const commonPath = (a: string, b: string) => {
  const x = a.split('/'), y = b.split('/');
  let i = 0;
  while (i < x.length && i < y.length && x[i] === y[i]) i++;
  return x.slice(0, i).join('/');
};
/** Nodes under `root` that can be pressed or carry text, outside `skip`. Nothing when `root` is
 * near the window itself, which would also list the sidebar's chat titles. */
const under = (nodes: AxNode[], root: string, skip: AxNode[]) => root.split('/').length < 4 ? [] : nodes.filter(n => n.path.startsWith(root + '/')
  && !skip.some(s => within(n, s)) && (PRESSABLE.has(n.role) || fields(n).length > 0));
export function describeScreen(nodes: AxNode[], menus: AxNode[], p: ChatGptProfile, o: {controls?: boolean} = {}): string[] {
  const all = [...nodes, ...menus];
  const picker = findPicker(nodes, p.modelPicker), shown = picker ? shownChoice(nodes, picker, p.modelPicker) : '';
  const rank = p.strongest.findIndex(re => re.test(shown));
  const mode = modeOf(nodes, p.modeSwitch), box = findComposer(nodes, p);
  return [
    `window nodes: ${nodes.length}, menu nodes: ${menus.length}`,
    `modeSwitch:      ${p.modeSwitch ? detail(mode?.node) + (mode ? ` (mode "${mode.mode}")` : '') : '(not used)'}`,
    `newChat:         ${detail(findButton(all, p.newChat))}`,
    `temporaryOn:     ${detail(findButton(all, p.temporaryOn))}`,
    `temporaryActive: ${detail(all.find(n => matches(n, p.temporaryActive)))}`,
    // Candidates for temporaryActive: short texts that mention temporary chats.
    ...all.filter(n => fields(n).some(s => s.length <= 200 && /temporar/i.test(s))).slice(0, 10).map(n => `  temporary text: ${detail(n)}`),
    `modelPicker:     ${detail(picker)}`,
    `model shown:     ${shown ? `"${shown}"${rank < 0 ? ' (not a strongest model)' : ` (strongest #${rank + 1})`}` : 'none (the runner picks from the menu)'}`,
    ...(picker ? nodes.filter(n => n !== picker && within(n, picker)).slice(0, 15).map(n => `  inside picker: ${detail(n)}`) : []),
    `composer:        ${detail(box)}`,
    // Everything around the composer except the text box itself, e.g. a model name shown beside the picker.
    ...(picker && box ? under(nodes, commonPath(picker.path, box.path), [picker, box]).slice(0, 40).map(n => `  near composer: ${detail(n)}`) : []),
    `send:            ${detail(nodes.find(n => PRESSABLE.has(n.role) && matches(n, p.send)))}`,
    `stop:            ${detail(findButton(nodes, p.stop))}`,
    `loggedOut:       ${detail(findButton(nodes, p.loggedOut))}`,
    `limit/downgrade: ${bannerText(nodes, p.limit) ?? bannerText(nodes, p.downgrade) ?? 'none'}`,
    ...(o.controls ? ['controls:', ...nodes.filter(n => PRESSABLE.has(n.role) || TEXTBOX.has(n.role)).map(n => '  ' + detail(n))] : []),
  ];
}
/** Menus whose items may name the user's chats or files; the menu bar report leaves them out. */
const PRIVATE_MENUS = /^(apple|window|help|services|open recent|recent( chats| items)?|history|chats)$/i;
const shortcut = (key: string, mods: number) => `${mods & 4 ? '⌃' : ''}${mods & 2 ? '⌥' : ''}${mods & 1 ? '⇧' : ''}${mods & 8 ? '' : '⌘'}${key}`;
/** chatgpt-inspect --menubar: every menu bar item as "Menu > Item", with its check mark, shortcut and
 * whether it is off; a model or tool choice may live there with a readable check mark. */
export function describeMenuBar(menus: AxNode[]): string[] {
  const byPath = new Map(menus.map(n => [n.path, n])), out: string[] = [];
  for (const n of menus) {
    if (n.role !== 'AXMenuItem' || !n.title) continue;
    const chain: string[] = [];
    for (let q = parentPath(n.path); q; q = parentPath(q)) {
      const a = byPath.get(q);
      if (a?.title && (a.role === 'AXMenuItem' || a.role === 'AXMenuBarItem')) chain.unshift(a.title);
    }
    if (chain.some(t => PRIVATE_MENUS.test(t))) continue;
    const keys = n.cmd ? '  ' + shortcut(n.cmd, Number(n.mods) || 0) : '';
    out.push(`  ${[...chain, n.title].join(' > ')}${n.mark ? ' ' + n.mark : ''}${keys}${n.enabled === false ? '  (off)' : ''}`);
  }
  return ['menu bar:', ...out.slice(0, 200)];
}
/** Presses (or shows the menu of) the picker found on a fresh read and returns it. SwiftUI can
 * rebuild it between reads (inspect saw an AXButton where the AXPopUpButton had been), so a
 * mismatch at its path is retried on a new read. */
async function pressPicker(d: ChatGptDriver, re: RegExp, wait: (ms: number) => Promise<void>,
  act = (n: AxNode) => d.press(n.path, n.role, label(n))): Promise<AxNode | undefined> {
  for (let i = 0; ; i++) {
    const picker = findPicker(await d.tree(), re);
    if (!picker) return undefined;
    try { await act(picker); return picker; }
    catch (e) {
      if (i >= 2 || !(e instanceof DriverError && /^(path-missing|role-mismatch|label-mismatch)/.test(e.message))) throw e;
      await wait(300);
    }
  }
}
const tops = (nodes: AxNode[]) => nodes.filter(n => n.path.split('/').length === (n.path.startsWith('m/') ? 2 : 1)).length;
/** chatgpt-inspect --open-menus: opens the model picker and the tools menu, each with ChatGPT in the
 * background and then in front (a menu may not stay open in an inactive app). For each it reports
 * how long the press took, what appeared, and where the keyboard focus went; when AXPress shows
 * nothing and the control has AXShowMenu, it tries that too. Escape closes what opened, and the
 * front app is given back. */
export async function probeMenus(d: ChatGptDriver, p: ChatGptProfile, wait: (ms: number) => Promise<void> = sleep): Promise<string[]> {
  const out: string[] = [], front = await d.frontApp();
  const focus = async () => {
    try { return (await d.focused()).map(f => f.label ? `${f.role} "${f.label}"` : f.role).join(' < ') || 'none'; }
    catch (e) { return `unreadable (${e instanceof Error ? e.message : e})`; }
  };
  try {
    for (const [name, re] of [['model picker', p.modelPicker], ['tools menu', p.toolsMenu]] as const) {
      if (!re) { out.push(`${name}: not in the profile`); continue; }
      for (const inFront of [false, true]) {
        const how = `${name} with ChatGPT ${inFront ? 'in front' : 'in the background'}`;
        try {
          if (inFront) { await d.activate(); await wait(800); }
          const nodes = await d.tree(), menus = await d.menus(), before = new Set([...nodes, ...menus].map(shape));
          let opened = false;
          for (const action of ['AXPress', 'AXShowMenu']) {
            let ms = 0;
            const target = await pressPicker(d, re, wait, async n => {
              const t = Date.now();
              await (action === 'AXPress' ? d.press : d.showMenu).call(d, n.path, n.role, label(n));
              ms = Date.now() - t;
            });
            if (!target) { out.push(`${how}: NOT FOUND; nothing pressed`); break; }
            await wait(1500);
            const nodes2 = await d.tree(), menus2 = await d.menus(), where = await focus();
            const fresh = [...nodes2, ...menus2].filter(n => !before.has(shape(n)) && (PRESSABLE.has(n.role) || fields(n).length > 0));
            out.push(`${how}: ${action} on ${detail(target)} took ${ms} ms`,
              `  windows ${tops(nodes)} → ${tops(nodes2)}, other app children ${tops(menus)} → ${tops(menus2)}, window nodes ${nodes.length} → ${nodes2.length}, menu nodes ${menus.length} → ${menus2.length}`,
              `  focus: ${where}`, `  ${fresh.length} new nodes`, ...fresh.slice(0, 80).map(n => '  ' + detail(n)));
            opened = fresh.length > 0 || /\bAXMenu(Item)?\b/.test(where);
            if (opened || !target.actions?.split(',').includes('AXShowMenu')) break;
          }
          if (opened) { await d.key('escape'); await wait(500); }
        } catch (e) { out.push(`${how} failed: ${e instanceof Error ? e.message : e}`); }
      }
    }
  } finally { await d.restore(front); }
  return out;
}

export interface ChatGptRunnerOptions {
  driver: ChatGptDriver; lockDir: string; profile?: ChatGptProfile;
  now?: () => number; wait?: (ms: number) => Promise<void>; idle?: () => Promise<number>; locked?: () => Promise<boolean>;
  /** How long to wait for a pause in the user's typing / for the UI lock. */ idleWaitMs?: number; lockWaitMs?: number;
  pollMs?: number; settleMs?: number;
  /** Receives only redacted UI metadata, never conversation text. */ log?: (line: string) => void;
}
/** Unknown labels (including sidebar titles and message text) are deliberately omitted. */
export function screenDiagnostic(nodes: AxNode[]): string {
  const safe = /^(ChatGPT|Temporary Chat|New Temporary Chat|New chat|Turn off temporary chat|Select ChatGPT model|Select model|Ask ChatGPT|Ask anything|Send|Stop|Stop generating|Add files and more)$/i;
  const roles = new Map<string, number>();
  const controls = new Set<string>();
  for (const n of nodes) {
    if (!/^AX[A-Za-z]{1,40}$/.test(n.role)) continue;
    roles.set(n.role, (roles.get(n.role) ?? 0) + 1);
    if (n.role !== 'AXStaticText' && n.role !== 'AXTextArea' && safe.test(label(n))) controls.add(`${n.role}:${label(n)}`);
  }
  const title = nodes.find(n => n.role === 'AXWindow')?.title;
  return JSON.stringify({window: title && /^(ChatGPT|Temporary Chat)$/i.test(title) ? title : '[redacted or unavailable]', roles: Object.fromEntries(roles), controls: [...controls]}).slice(0, 2000);
}
/** `why` names the check that failed, for the log only (fixed text, never screen text). */
const unrecognized = (why: string) => Object.assign(new AgentError('ChatGPT app screen was not recognized; run agent-gateway chatgpt-inspect to calibrate', 503, 'chatgpt_ui_unrecognized'), {why});
const whyOf = (e: AgentError) => (e as AgentError & {why?: string}).why ?? 'screen';
const screenIsLocked = () => new AgentError('The Mac screen is locked; ChatGPT can be used again once it is unlocked', 503, 'chatgpt_screen_locked');
const noWindow = () => new AgentError('ChatGPT shows no window; open its main window', 503, 'chatgpt_no_window');
/** Where its windows should be, an app with none Accessibility can see shows itself. */
const windowless = (nodes: AxNode[]) => !nodes.length || nodes.some(n => n.role === 'AXApplication');
const DEFAULT_COOLDOWN_MS = 15 * 60_000, MAX_COOLDOWN_MS = 7 * 86_400_000;
/** After a screen it cannot work with, calls fail at once for this long instead of each one
 * bringing ChatGPT forward and reading its whole window again. */
const UI_COOLDOWN_MS = 5 * 60_000; const UI_COOLDOWN_MAX_MS = 60 * 60_000;
const RESEARCH_NOTE = '\n\nSearch the web for this. Ground every factual claim in pages you actually opened, and write out the full URLs (https://...) of those pages in plain text; if the requested JSON has a field for sources, put them there.';
const JSON_NOTE = '\n\nShow the JSON inside one ```json code block.';

export function chatgptRunner(o: ChatGptRunnerOptions): AgentRunner {
  const p = o.profile ?? DEFAULT_PROFILE, now = o.now ?? Date.now, wait = o.wait ?? sleep, idle = o.idle ?? userIdleSeconds, d = o.driver;
  const locked = o.locked ?? screenLocked;
  const log = o.log ?? ((line: string) => console.error(line));
  const settle = () => wait(o.settleMs ?? 800);
  let blocked: {until: number; message: string} | undefined, down: {until: number; error: AgentError} | undefined;
  // Each screen failure in a row doubles the pause (5, 10, 20, 40, then 60 minutes); a good answer resets it.
  let downStreak = 0;
  const outOfQuota = (banner: string) => {
    const r = parseReset(banner, now());
    const message = `ChatGPT's strongest model is not available${r.label ? ` (resets ${r.label})` : ''}`;
    blocked = {until: Math.min(r.until ?? now() + DEFAULT_COOLDOWN_MS, now() + MAX_COOLDOWN_MS), message};
    return new AgentError(message, 429, 'rate_limit');
  };
  const loggedOut = (nodes: AxNode[], from = 0) => {
    if (nodes.slice(from).some(n => PRESSABLE.has(n.role) && matches(n, p.loggedOut))) throw new AgentError('ChatGPT is logged out', 429, 'rate_limit');
  };
  const guard = (nodes: AxNode[], from = 0) => {
    const limit = bannerText(nodes, p.limit, from) ?? bannerText(nodes, p.downgrade, from);
    if (limit) throw outOfQuota(limit);
    loggedOut(nodes, from);
  };
  const press = (n: AxNode) => d.press(n.path, n.role, label(n).length <= 250 ? label(n) : undefined);
  const pressMatching = async (nodes: AxNode[], re: RegExp) => {
    const n = findButton(nodes, re) ?? findButton(await d.menus(), re);
    if (!n) throw unrecognized('button-missing');
    await press(n);
    await settle();
  };
  /** Set while a menu this call opened may still be open; a failed call closes it with Escape. */
  let menuOpen = false;
  /** Focuses a control and checks that it has the focus, so a key goes to it and never to the
   * composer, where Return would send. The app's focus can jump, so it tries three times. */
  const focusOn = async (n: AxNode) => {
    for (let i = 0; i < 3; i++) {
      await d.focus(n.path, n.role); await wait(300);
      const f = (await d.focused())[0];
      if (f?.role === n.role && f.label === label(n)) return;
    }
    throw unrecognized('focus-lost');
  };
  /** Which key opened each menu: Down for a menu button, Return for one that ignores Down. */
  const openKey = new Map<RegExp, 'down' | 'return'>();
  /** Opens a web menu (they ignore AXPress) from the keyboard on its focused button. Returns what
   * the menu added to the screen once `ready` sees it, so a sidebar chat titled like an option
   * ("Pro ...", "Browser ...") never counts. */
  const openMenu = async (re: RegExp, ready: (fresh: AxNode[]) => boolean) => {
    const before = new Set((await d.tree()).map(shape)), known = openKey.get(re);
    for (const key of known ? [known] : ['down', 'return'] as const) {
      const button = findPicker(await d.tree(), re);
      if (!button) throw unrecognized('picker-missing');
      await focusOn(button);
      await d.key(key); menuOpen = true;
      // Chromium publishes the menu asynchronously after the key has been handled.
      for (let tries = 0; tries < 6; tries++) {
        await settle();
        const fresh = (await d.tree()).filter(n => !before.has(shape(n)));
        if (ready(fresh)) { openKey.set(re, key); return fresh; }
      }
    }
    throw unrecognized('menu-not-opened');
  };
  const isMenu = (fresh: AxNode[]) => fresh.some(n => n.role === 'AXMenuItem');
  const version = (s: string) => Number(/\d+(\.\d+)?/.exec(s)?.[0] ?? -1);
  /** The strongest model on offer: by the order of `strongest`, then by version. */
  const strongestOf = (opts: AxNode[]) => {
    for (const re of p.strongest) {
      const hits: Array<{target: AxNode; around: string; v: number}> = [];
      for (const n of opts) {
        const own = fields(n).find(s => s.length <= 200 && re.test(s));
        const target = own && !p.weaker.test(own) ? pressTarget(opts, n) : undefined;
        if (!own || !target) continue;
        const around = opts.filter(x => within(x, target)).flatMap(fields).join(' | ');
        if (!p.upsell.test(around)) hits.push({target, around, v: version(own)});
      }
      if (hits.length) return hits.sort((a, b) => b.v - a.v)[0];
    }
  };
  /** Selects the strongest model and checks the effort level the menu then shows for it. The app
   * shows no selection (the picker has no text, its items no check mark), so the checked focus on
   * the item when Return selects it is the confirmation. Returns the model's name. */
  const chooseModel = async (): Promise<string> => {
    const base = new Set((await d.tree()).map(shape));
    let options = await openMenu(p.modelPicker, isMenu);
    if (p.modelMenu) {
      const item = findButton(options, p.modelMenu);
      if (!item) throw unrecognized('model-submenu-missing');
      const before = new Set((await d.tree()).map(shape));
      await focusOn(item); await d.key('return');
      for (let i = 0; i < 6; i++) {
        await settle();
        options = (await d.tree()).filter(n => !before.has(shape(n)));
        if (strongestOf(options)) break;
      }
    }
    const choice = strongestOf(options);
    if (!choice) throw unrecognized('model-choice-missing');
    if (choice.target.enabled === false || p.limit.test(choice.around)) throw outOfQuota(choice.around);
    await focusOn(choice.target); await d.key('return'); await settle();
    let open = (await d.tree()).filter(n => !base.has(shape(n)));
    if (p.effortStatus) {
      if (!isMenu(open)) open = await openMenu(p.modelPicker, isMenu);
      const level = open.map(n => p.effortStatus!.exec(n.value ?? '')).find(m => m);
      if (!level || level[1] !== level[2]) throw new AgentError('ChatGPT effort is below its highest level; raise it in the model menu', 503, 'chatgpt_effort_low');
    }
    for (let i = 0; isMenu(open); i++) {
      if (i >= 2) throw unrecognized('menu-stuck-open');
      await d.key('escape'); await settle();
      open = (await d.tree()).filter(n => !base.has(shape(n)));
    }
    menuOpen = false;
    return label(choice.target);
  };
  /** Tool pills (Web search, Browser, ...): the composer's text lines outside the message. */
  const pills = (nodes: AxNode[], marker: string): string[] | undefined => {
    const v = findComposer(nodes, p)?.value ?? '', i = v.indexOf(marker), j = v.lastIndexOf(marker);
    if (i < 0 || j <= i) return undefined;
    return `${v.slice(0, i)}\n${v.slice(j + marker.length)}`.split('\n').map(s => s.replace(/[\s￼]+/g, ' ').trim()).filter(Boolean);
  };
  /** Turns on each profile tool that has no pill yet (setting the text removes pills, so this runs
   * after it): `toolsKey` and the tool's query, typed in the composer, open the tools palette
   * filtered to that tool, and Tab picks it. Never Return, which sends; the palette's entries
   * ignore AXPress and close when focused. Then the pills must be exactly the profile's tools. */
  const turnOnTools = async (marker: string) => {
    const read = async () => pills(await d.tree(80, 400_000), marker);
    let on = await read();
    for (const t of p.tools) {
      if (!on || on.some(x => t.active.test(x))) continue;
      const nodes = await d.tree(), box = findComposer(nodes, p);
      if (!p.toolsKey || !box) throw unrecognized('tools-composer-missing');
      const before = new Set(nodes.map(shape));
      await d.type(box.path, box.role, ` ${p.toolsKey}${t.query}`); menuOpen = true; await settle();
      const offered = (await d.tree()).some(n => PRESSABLE.has(n.role) && !before.has(shape(n)) && matches(n, t.option));
      const f = (await d.focused())[0];
      if (!offered || f?.role !== box.role || f.label !== label(box)) throw unrecognized(offered ? 'tools-focus-lost' : 'tools-palette-missing');
      await d.key('tab'); menuOpen = false; await settle();
      on = await read();
    }
    if (!on || !p.tools.every(t => on!.some(x => t.active.test(x))) || !on.every(x => p.tools.some(t => t.active.test(x)))) throw unrecognized('tools-pills-mismatch');
  };

  const ask: AgentRunner = async ({system, prompt, timeoutMs, research, json}) => {
    if (blocked && now() < blocked.until) throw new AgentError(blocked.message, 429, 'rate_limit');
    if (down && now() < down.until) throw down.error;
    if (await locked()) throw screenIsLocked();
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new AgentError('Invalid ChatGPT timeout', 400, 'invalid_request');
    const marker = `[OAB chatgpt ${randomUUID().slice(0, 8)}]`;
    const body = [system?.trim(), prompt.trim()].filter(Boolean).join('\n\n') + (research ? RESEARCH_NOTE : '') + (json ? JSON_NOTE : '');
    if (!prompt.trim() || body.length > 150_000) throw new AgentError('ChatGPT requires 1–150000 characters', 400, 'invalid_request');
    const content = `${marker}\n\n${body}\n\n${marker}`;
    const idleWaitMs = o.idleWaitMs ?? 1_800_000;
    const idleDeadline = now() + idleWaitMs;
    let front: string | undefined, activated = false, step = 'open', model = '', nodes: AxNode[] = [];
    try {
      // 1. UI steps bring ChatGPT forward (its menus open only from the keyboard): wait for a
      // pause in the user's typing, then hold the shared UI lock. A screen not recognized before
      // Send is pressed left nothing behind in ChatGPT, so the steps start over once, from a new
      // temporary chat, before the call fails: a menu or the focus can lag for a moment.
      for (let attempt = 0; ; attempt++) {
        let pressed = false;
        try {
          step = 'open';
          nodes = d.newTemporary ? [] : await d.tree();
          let release: (() => void) | null = null;
          const lockDeadline = now() + (o.lockWaitMs ?? 1_800_000);
          while (!release) {
            if (await idle() < uiIdleSec()) {
              if (now() >= idleDeadline) throw new AgentError(`ChatGPT waited ${Math.round(idleWaitMs / 1000)} seconds for keyboard idle; no prompt was sent`, 503, 'chatgpt_screen_in_use', undefined, 60);
            } else {
              release = tryUiLock(o.lockDir, 'chatgpt-gateway', now);
              if (!release && now() >= lockDeadline) throw new AgentError('Another bridge automation is using the screen', 503, 'chatgpt_ui_busy', undefined, 60);
            }
            if (!release) await wait(1000);
          }
          let typed = false, sent = false;
          menuOpen = false;
          try {
            // The user may have resumed typing while this request waited for the lease.
            if (await idle() < uiIdleSec()) {
              release(); release = null;
              attempt--;
              continue;
            }
            front = await d.frontApp(); activated = true;
            if (d.newTemporary) {
              if (await locked()) throw screenIsLocked();
              await d.newTemporary();
              await settle();
            } else {
              if (windowless(nodes)) {
                await d.activate(); await settle();
                if (windowless(nodes = await d.tree())) throw await locked() ? screenIsLocked() : noWindow();
              }
              loggedOut(nodes);
              const direct = p.newTemporary && findButton(await d.menus(), p.newTemporary);
              if (direct) { await press(direct); await settle(); }
              else await pressMatching(nodes, p.newChat);
            }
            // The first read after ChatGPT starts can be partial, so read again before deciding.
            for (let i = 0; !(nodes = await d.tree()).some(n => matches(n, p.temporaryActive)) && i < 2; i++) await settle();
            if (!nodes.some(n => matches(n, p.temporaryActive))) {
              await pressMatching(nodes, p.temporaryOn);
              if (!(nodes = await d.tree()).some(n => matches(n, p.temporaryActive))) throw unrecognized('temporary-off');
            }
            // Another mode can act on the computer, and the mode button is never pressed blind.
            const mode = modeOf(nodes, p.modeSwitch);
            if (mode && !p.chatMode?.test(mode.mode)) throw unrecognized('chat-mode');
            guard(nodes);
            step = 'model';
            model = await chooseModel();
            nodes = await d.tree();
            guard(nodes);
            if (!nodes.some(n => matches(n, p.temporaryActive))) throw unrecognized('temporary-off');
            step = 'text';
            const box = findComposer(nodes, p);
            if (!box) throw unrecognized('composer-missing');
            typed = true;
            await (p.input === 'type' ? d.type(box.path, box.role, content) : d.setText(box.path, box.role, content));
            // A long text lands a moment after it is set, so the value read back at once can still be
            // the old one: wait until the composer holds all of it.
            for (let i = 0; !pills(await d.tree(80, 400_000), marker); i++) {
              if (i >= 10) throw unrecognized('text-not-landed');
              await settle();
            }
            await settle();
            step = 'tools';
            await turnOnTools(marker);
            step = 'send';
            // The Send button ignores AXPress; Return sends once the focus is on it.
            const send = findButton(await d.tree(), p.send);
            if (!send) throw unrecognized('send-missing');
            await focusOn(send);
            pressed = true;
            await d.key('return');
            for (let tries = 0; ; tries++) {
              await settle();
              nodes = await d.tree(80, 400_000);
              if (markerAt(nodes, marker) >= 0) { sent = true; break; }
              if (tries >= 15) throw new AgentError('ChatGPT did not accept the message', 503, 'chatgpt_send_failed');
            }
          } finally {
            if (menuOpen && !sent) await d.key('escape').catch(() => undefined);
            // Never leave the prompt sitting in the user's composer. Its path moves as its content
            // changes, so it is found again, and text without this call's marker is the user's. Text
            // can land after the failure and a clear a moment after it is set, so this looks until two
            // reads in a row show none of it.
            for (let i = 0, clean = 0; typed && !sent && i < 8 && clean < 2; i++) {
              const box = findComposer(await d.tree().catch(() => []), p);
              if (box?.value?.includes(marker)) { clean = 0; await d.setText(box.path, box.role, '').catch(() => undefined); }
              else clean++;
              await wait(1000);
            }
            release?.();
            if (activated) await d.restore(front);
          }
          break;
        } catch (e) {
          const err = e instanceof AgentError ? e : driverFailure(e);
          if (attempt || pressed || err.code !== 'chatgpt_ui_unrecognized') throw err;
          log(`[agent-gateway] chatgpt screen not recognized at step=${step} (${whyOf(err)}); starting over once; ax=${(err as AgentError & {diagnostic?: string}).diagnostic ?? screenDiagnostic(nodes)}`);
          await settle();
        }
      }
      // 2. Read-only until the answer is complete and stable.
      step = 'answer';
      let last = '', observed = '', missing = 0, progressAt = now();
      const stallMs = Math.max(timeoutMs, 960_000);
      for (;;) {
        await wait(o.pollMs ?? 3000);
        // ChatGPT keeps answering behind a locked screen; it is read once the screen is unlocked.
        if (await locked()) {
          if (now() - progressAt >= Math.max(stallMs, 1_800_000)) throw new AgentError('ChatGPT could not be observed while the screen was locked; generation was not stopped. Inspect its Temporary Chat before retrying', 504, 'chatgpt_observation_blocked');
          continue;
        }
        nodes = await d.tree(80, 400_000);
        if (!nodes.length) {
          if (now() - progressAt >= stallMs) throw unrecognized('answer-tree-empty');
          continue;
        }
        const at = markerAt(nodes, marker);
        if (at < 0) { if (++missing >= 5) throw unrecognized('answer-missing'); continue; }
        missing = 0;
        guard(nodes, at + 1);
        if (bannerText(nodes, p.error, at + 1)) throw new AgentError('ChatGPT reported an error while answering', 503, 'chatgpt_unavailable');
        const busy = nodes.some(n => PRESSABLE.has(n.role) && matches(n, p.stop));
        const answer = extractAnswer(nodes, at, p);
        // Thinking and tool output are progress too; keep them local and never log their text.
        const progress = nodes.slice(at + 1).filter(n => n.role === 'AXStaticText').map(n => n.value || n.title || '').join('\n');
        if (progress && progress !== observed) { observed = progress; progressAt = now(); }
        if (now() - progressAt >= stallMs) throw new AgentError('ChatGPT made no observable answer progress for the stall interval; generation was not stopped. Inspect its Temporary Chat before retrying', 504, 'chatgpt_stalled');
        if (busy || !answer || answer !== last) { last = busy ? '' : answer; continue; }
        const text = json ? jsonSlice(answer) : answer;
        if (research && !/https?:\/\/\S+/.test(text)) throw new AgentError('ChatGPT answered without source URLs', 503, 'chatgpt_no_sources');
        downStreak = 0;
        return {text, model, inputTokens: Math.ceil(content.length / 4), outputTokens: Math.ceil(text.length / 4)};
      }
    } catch (e) {
      // Driver and UI errors may contain screen text. Only fixed messages cross the HTTP boundary.
      const err = e instanceof AgentError ? e : driverFailure(e);
      if (err.code === 'chatgpt_ui_unrecognized') log(`[agent-gateway] chatgpt screen not recognized at step=${step} (${whyOf(err)}); ax=${(err as AgentError & {diagnostic?: string}).diagnostic ?? screenDiagnostic(nodes)}`);
      // A screen that failed twice in a row before sending, or no window, pauses the next calls.
      // A lost answer says nothing about the next call's screen.
      if ((err.code === 'chatgpt_ui_unrecognized' && step !== 'answer') || err.code === 'chatgpt_no_window') down = {until: now() + Math.min(UI_COOLDOWN_MS * 2 ** downStreak++, UI_COOLDOWN_MAX_MS), error: err};
      throw err;
    }
  };
  return args => d.withSession ? d.withSession(() => ask(args)) : ask(args);
}

function driverFailure(e: unknown): AgentError {
  const code = e instanceof DriverError ? e.message : '';
  if (/not-running/.test(code)) return new AgentError('ChatGPT app is not running', 429, 'rate_limit');
  if (/^not-trusted/.test(code)) return new AgentError('ArgonChatGPTDriver has no Accessibility permission', 503, 'chatgpt_unavailable');
  const ui = /^(path-missing|role-mismatch|label-mismatch|press-failed|setvalue-failed|temporary-menu-required|temporary-window-required|temporary-window-unverified|temporary-open-failed|focus-outside-temporary)/.exec(code);
  if (ui) return Object.assign(unrecognized('driver-' + ui[1]), {diagnostic: e instanceof DriverError ? e.diagnostic : undefined});
  return new AgentError('ChatGPT app is unavailable', 503, 'chatgpt_unavailable');
}
