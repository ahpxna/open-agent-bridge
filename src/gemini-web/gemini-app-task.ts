/** Runs one Gemini Task without resubmitting uncertain work. */
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { AxNode, GeminiDriver } from './native-app.js';
import { label, matchesPrompt } from './native-app.js';

type FolderOptions = {
  folder?: string;
  meeting?: string;
  cwd: string;
  prompt: string;
  home: string;
  isDir(p: string): boolean;
  repos(): string[];
};

type TaskOptions = {
  folder: string;
  home: string;
  prompt: string;
  model?: string;
  timeoutMs?: number;
  settleMs?: number;
  pollMs?: number;
  onSent?(title: string): void;
  /** The answer so far. */
  onText?(answer: string): void;
};

export class AppTaskError extends Error {
  constructor(message: string, readonly sent: boolean) {
    super(message);
    this.name = 'AppTaskError';
  }
}

const sleep = (ms: number): Promise<void> =>
  new Promise(r => setTimeout(r, ms));

const inside = (p: string, root: string): boolean => {
  const r = relative(root, p);
  return r !== '' && r !== '..' && !r.startsWith(`..${sep}`) && !isAbsolute(r);
};

const expand = (p: string, home: string): string =>
  p === '~' ? home : p.startsWith(`~${sep}`) ? join(home, p.slice(2)) : p;

const text = (n: AxNode): string => label(n).trim();
const button = (n: AxNode): boolean => n.role === 'AXButton';
const named = (n: AxNode, s: string): boolean =>
  button(n) && text(n).toLowerCase() === s.toLowerCase();

function requiredFolder(p: string, home: string, isDir: (p: string) => boolean): string {
  if (resolve(p) === resolve(home)) throw Error('Refusing to connect the whole home folder');
  if (!isDir(p)) throw Error(`Folder is not a directory: ${p}`);
  return p;
}

export function resolveTaskFolder(o: FolderOptions): string {
  const home = resolve(o.home);
  if (o.folder) {
    let p = expand(o.folder, home);
    if (!p.includes('/') && !o.isDir(resolve(o.cwd, p))) p = join(home, p);
    else p = resolve(o.cwd, p);
    return requiredFolder(p, home, o.isDir);
  }
  if (o.meeting) {
    const p = dirname(resolve(o.cwd, expand(o.meeting, home)));
    return requiredFolder(p, home, o.isDir);
  }
  const cwd = resolve(o.cwd);
  if (inside(cwd, home)) {
    const first = relative(home, cwd).split(sep)[0] ?? '';
    if (first && !first.startsWith('.') &&
      !['Desktop', 'Documents', 'Downloads', 'Library'].includes(first)) {
      return requiredFolder(join(home, first), home, o.isDir);
    }
  }
  const hits = [...new Set(o.repos().filter(p => {
    const name = basename(p);
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(^|[^\\p{L}\\p{N}_.\\-/]|/)${escaped}(?=$|[^\\p{L}\\p{N}_.\\-/]|/)`, 'iu');
    return re.test(o.prompt);
  }).map(p => resolve(p)))];
  if (hits.length === 1) return requiredFolder(hits[0]!, home, o.isDir);
  throw Error('Which folder? Pass --folder <path>' +
    (hits.length > 1 ? `; candidates: ${hits.map(p => basename(p)).join(', ')}` : ''));
}

async function press(d: GeminiDriver, n: AxNode): Promise<void> {
  try {
    await d.press(n.path, n.role, text(n));
  } catch (e) {
    if (!String(e).includes('-25204')) throw e;
  }
}

/** Opens a menu and picks from it. The opening press blocks while the menu is up, so the pick runs
 * beside it. On a busy Mac the menu may not open at all; opening it again is harmless. */
async function menu(
  d: GeminiDriver,
  trigger: AxNode,
  choose: (nodes: AxNode[]) => AxNode | undefined
): Promise<{ item?: AxNode; nodes: AxNode[] }> {
  const closed = (await d.tree(24, 400000)).length;
  for (let attempt = 0; attempt < 3; attempt++) {
    const pending = press(d, trigger).then(() => undefined, e => e);
    let open: AxNode[] | undefined;
    let item: AxNode | undefined;
    for (let i = 0; i < 12 && !item; i++) {
      const seen = await d.tree(24, 400000);
      item = choose(seen);
      if (seen.length > closed) open = seen;
      if (item) await press(d, item);
      else if (open && seen.length <= closed) break;
      else await sleep(250);
    }
    const error = await pending;
    if (error) throw error;
    if (item || open) return { item, nodes: open ?? [] };
  }
  throw new AppTaskError(`The ${text(trigger)} menu did not open`, false);
}

function composer(nodes: AxNode[]): AxNode {
  const areas = nodes.filter(n => n.role === 'AXTextArea');
  const re = /assign a task|ask gemini|what.s next|enter your prompt/i;
  const found = areas.find(n =>
    re.test([n.placeholder, n.title, n.desc, n.value].join(' ')));
  if (found) return found;
  if (areas.length === 1) return areas[0]!;
  throw new AppTaskError('Cannot identify the Gemini composer', false);
}

function folderChip(nodes: AxNode[], folder: string): boolean {
  return nodes.some((n, i) => named(n, basename(folder)) &&
    nodes.some((m, j) => Math.abs(i - j) < 8 && named(m, 'Remove')));
}

function modelButton(nodes: AxNode[]): AxNode | undefined {
  return nodes.find(n => button(n) && /, Choose model$/i.test(text(n)));
}

function currentModel(nodes: AxNode[]): string {
  return text(modelButton(nodes) ?? { path: '', role: '' })
    .replace(/, Choose model$/i, '');
}

function chatTitle(nodes: AxNode[]): string | undefined {
  const window = nodes.find(n => n.role === 'AXWindow' &&
    /^Gemini\s*[—–-]\s*/.test(n.title ?? ''));
  const title = window?.title?.replace(/^Gemini\s*[—–-]\s*/, '').trim();
  return title && title !== 'New chat' ? title : undefined;
}

const lastIndex = (nodes: AxNode[], hit: (n: AxNode) => boolean): number =>
  nodes.reduce((last, n, i) => hit(n) ? i : last, -1);

/** Index of our own message in the transcript, which also proves the right chat is showing:
 * the app renames a new chat while it works, so its title does not. */
function promptIndex(nodes: AxNode[], prompt: string): number {
  const flat = (s: string): string => s.replace(/\s+/g, ' ').trim();
  const head = flat(prompt).slice(0, 80);
  return lastIndex(nodes, n => n.role === 'AXStaticText' && flat(text(n)).startsWith(head));
}

/** The text between our message (or the last finished work step) and the answer's own buttons.
 * Groups nest differently from chat to chat, so this goes by reading order. */
function replyText(nodes: AxNode[], from: number): string {
  // The buttons themselves exist only while the pointer is over the answer; their group always does.
  const actions = lastIndex(nodes, n => n.role === 'AXGroup' && text(n) === 'Response actions');
  const end = actions > from ? actions : lastIndex(nodes, n => button(n) && n.id === 'copy-button');
  if (from < 0 || end < from) return '';
  const complete = lastIndex(nodes.slice(0, end), n => n.role === 'AXStaticText' && text(n) === 'Complete');
  const texts = nodes.slice(Math.max(from, complete) + 1, end)
    .filter(n => n.role === 'AXStaticText' || n.role === 'AXTextArea');
  // A text area repeats its own text in child nodes: keep the outermost only.
  const blocks = texts.filter(n => !texts.some(m => n.path.startsWith(m.path + '/')));
  const parts: string[] = [];
  for (const n of blocks) {
    const content = n.value || n.title || n.desc || '';
    // A code block shows its language as a line of its own, then a text area named after it.
    if (n.role === 'AXTextArea' && n.desc && parts.at(-1) === n.desc) {
      parts[parts.length - 1] = `\`\`\`${n.desc.toLowerCase()}\n${content.trimEnd()}\n\`\`\``;
    } else if (content) parts.push(content);
  }
  return parts.join('\n').trimEnd();
}

const sidebarOpen = (nodes: AxNode[]): boolean =>
  nodes.some(n => n.id === 'sidebar_header_search');

async function toggleSidebar(d: GeminiDriver, nodes: AxNode[], settle: number): Promise<void> {
  const toggle = nodes.find(n => n.id === 'sidebar_toggle');
  if (!toggle) throw new AppTaskError('Sidebar toggle missing', false);
  await press(d, toggle);
  await sleep(settle);
}

/** Leaving a chat could lose what the user was typing there. */
function refuseDraft(nodes: AxNode[]): void {
  if ((composer(nodes).value ?? '').trim()) {
    throw new AppTaskError('The Gemini app holds an unsent draft; it was left alone', false);
  }
}

/** Runs one new Task chat and waits for its answer; the sidebar is left as it was found. */
export async function runAppTask(
  d: GeminiDriver,
  o: TaskOptions
): Promise<{ title: string; model: string; reply: string }> {
  const settle = o.settleMs ?? 800;
  const poll = o.pollMs ?? 3000;
  const timeout = o.timeoutMs ?? 1_200_000;
  const wanted = o.model ?? 'Helium';
  const folder = resolve(o.folder);
  const home = resolve(o.home);
  let sent = false;
  let wasOpen: boolean | undefined;
  let title = '';
  try {
    await d.activate();
    let nodes = await d.tree(4);
    wasOpen = sidebarOpen(nodes);
    if (wasOpen) await toggleSidebar(d, nodes, settle);
    nodes = await d.tree(24, 400000);
    refuseDraft(nodes);
    await toggleSidebar(d, nodes, settle);
    const fresh = (await d.tree(4)).find(n => named(n, 'New chat'));
    if (!fresh) throw new AppTaskError('New chat button missing', false);
    await press(d, fresh);
    await sleep(settle);
    await toggleSidebar(d, await d.tree(4), settle);
    nodes = await d.tree(24, 400000);
    refuseDraft(nodes);
    let mode = nodes.find(n => button(n) && n.id === 'chat-input-mode-assign');
    if (!mode) throw new AppTaskError('Task mode unavailable', false);
    if (mode.selected !== true) {
      await press(d, mode);
      await sleep(settle);
      nodes = await d.tree(24, 400000);
      mode = nodes.find(n => button(n) && n.id === 'chat-input-mode-assign');
      if (mode?.selected !== true) throw new AppTaskError('Task mode did not activate', false);
    }
    if (!folderChip(nodes, folder)) {
      const folders = nodes.find(n => named(n, 'Folders'));
      if (!folders) throw new AppTaskError('Folders button missing', false);
      const display = inside(folder, home) ? `~/${relative(home, folder)}` : folder;
      const result = await menu(d, folders, tree => {
        // The list itself is a menu item too, so match the row that directly holds the path.
        const row = tree.find(n => n.role === 'AXStaticText' && text(n) === display);
        return row && tree.find(n => n.role === 'AXMenuItem' && n.path === dirname(row.path));
      });
      if (!result.item) {
        const connected = result.nodes.filter(n => n.role === 'AXStaticText' &&
          (n.value ?? n.title ?? '').startsWith('~/')).map(text);
        throw new AppTaskError(
          `Folder ${folder} is not connected to the Gemini app yet. In the app: new Task, Folders, Add new folder, pick it once. Connected: ${connected.join(', ')}`,
          false
        );
      }
      await sleep(settle);
      nodes = await d.tree(24, 400000);
      if (!folderChip(nodes, folder)) throw new AppTaskError('Folder selection was not confirmed', false);
    }
    let model = modelButton(nodes);
    if (!model) throw new AppTaskError('Model selector missing', false);
    if (!currentModel(nodes).toLowerCase().startsWith(wanted.toLowerCase())) {
      const result = await menu(d, model, tree =>
        tree.find(n => button(n) &&
          text(n).toLowerCase().endsWith(`, ${wanted.toLowerCase()}`)));
      if (!result.item) throw new AppTaskError(`Model ${wanted} unavailable`, false);
      await sleep(settle);
      nodes = await d.tree(24, 400000);
      model = modelButton(nodes);
      if (!model || !currentModel(nodes).toLowerCase().startsWith(wanted.toLowerCase())) {
        throw new AppTaskError('Model selection was not confirmed', false);
      }
    }
    if (!d.setText) throw new AppTaskError('Text input unavailable', false);
    await d.setText(composer(nodes).path, composer(nodes).role, o.prompt);
    let verified = false;
    for (let i = 0; i < 6; i++) {
      nodes = await d.tree(24, 400000);
      if (matchesPrompt(composer(nodes).value ?? '', o.prompt)) {
        verified = true;
        break;
      }
      await sleep(settle);
    }
    if (!verified) throw new AppTaskError('Prompt was not verified', false);
    const send = nodes.find(n => button(n) && n.id === 'send_button' && n.enabled !== false);
    if (!send) throw new AppTaskError('Submit is unavailable', false);
    sent = true;
    await d.press(send.path, send.role, text(send));
    const start = Date.now();
    let previous = '';
    let stable = 0;
    while (Date.now() - start < timeout) {
      await sleep(poll);
      nodes = await d.tree(24, 400000);
      const from = promptIndex(nodes, o.prompt);
      const observed = from < 0 ? undefined : chatTitle(nodes);
      if (!title && observed) o.onSent?.(observed);
      title = observed ?? title;
      if (!title && Date.now() - start > 60_000) {
        throw new AppTaskError('Sent but the app did not open the chat; check the Gemini app before sending again', true);
      }
      if (!observed) continue;
      if (nodes.some(n => button(n) &&
        /^(Allow|Approve|Confirm|Always allow)$/i.test(text(n)))) {
        throw new AppTaskError(`Gemini is waiting for your approval in the app (chat "${title}")`, true);
      }
      const running = nodes.some(n => button(n) && n.id === 'stop_button');
      const shown = replyText(nodes, from);
      o.onText?.(shown);
      const reply = !running ? shown : '';
      stable = reply && reply === previous ? stable + 1 : 0;
      previous = reply;
      if (stable >= 1) return { title, model: currentModel(nodes) || wanted, reply };
    }
    throw new AppTaskError(
      `No answer after ${Math.ceil(timeout / 60000)} min; the task may still run in the app chat "${title}"`,
      true
    );
  } catch (e) {
    if (e instanceof AppTaskError) throw e;
    throw new AppTaskError(String(e), sent);
  } finally {
    try {
      if (wasOpen !== undefined) {
        const nodes = await d.tree(4);
        if (sidebarOpen(nodes) !== wasOpen) await toggleSidebar(d, nodes, 0);
      }
    } catch { /* Restoration must not hide task errors. */ }
  }
}
