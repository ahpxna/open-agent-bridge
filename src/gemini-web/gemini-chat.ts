import {createHash, randomUUID} from 'node:crypto';
import {mkdirSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import type {Locator, Page} from 'playwright-core';
import {GeminiChatThreads, chatUrl, NEW_CHAT} from './gemini-chat-threads.js';
import {chooseModel, labels} from './gemini-chat-labels.js';
import {buildSanitizedCodeCopy, isGithubRepoUrl} from './gemini-chat-code.js';
import type {GeminiWebWake} from './gemini-web-wake.js';
import type {GeminiChatAsk, GeminiChatInput, GeminiChatPoll} from '../client/gemini-chat-ask.js';
import {jobsDir, startJob} from '../shared/job-log.js';

const PAUSED = 'gemini-web paused: the user runs oab gemini-web login';
const TURN_TIMEOUT = 10 * 60_000;
const READY_TIMEOUT = 20_000;
// Gemini gives a new chat its link only when it starts to answer, which can take over 20 s.
const LINK_TIMEOUT = 90_000;
const RETAIN_MS = 60 * 60_000;
const MAX_PENDING = 32;
/** Chats answering at the same time, each in its own tab. */
const MAX_TABS = 6;
const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);
type PauseReason = 'logged_out' | 'captcha';
class ChatPageError extends Error {
  constructor(message: string, readonly pause?: PauseReason, readonly debugLabel = 'failure') { super(message); }
}

async function visible(locator: Locator): Promise<Locator[]> {
  const found: Locator[] = [];
  for (const item of await locator.all()) if (await item.isVisible()) found.push(item);
  return found;
}
async function one(locator: Locator, what: string, timeout = READY_TIMEOUT): Promise<Locator> {
  await locator.filter({visible: true}).first().waitFor({state: 'visible', timeout}).catch(() => undefined);
  const items = await visible(locator);
  if (items.length !== 1) throw new ChatPageError('Expected one visible ' + what + ', found ' + items.length);
  return items[0];
}
async function snapshot(page: Page, dir: string, label: string): Promise<string> {
  mkdirSync(dir, {recursive: true, mode: 0o700});
  const path = join(dir, Date.now() + '-' + randomUUID() + '-' + label + '.txt');
  const content = await page.locator('body').ariaSnapshot({timeout: 5000})
    .catch(e => 'ARIA snapshot unavailable: ' + errorText(e));
  writeFileSync(path, content, {flag: 'wx', mode: 0o600});
  return path;
}

const composer = (page: Page) => page.getByRole('textbox', {name: labels.composer});
const picker = (page: Page) => page.getByRole('button', {name: labels.modelPicker});
const stop = (page: Page) => page.getByRole('button', {name: labels.stop});
const responses = (page: Page) => page.locator('model-response');

/** The answer as text, with every code block fenced (the page shows them as a box with a header). */
const answerText = (response: Locator) => response.evaluate((el: any) => {
  const md = el.querySelector('message-content .markdown') ?? el.querySelector('.markdown');
  if (!md) return '';
  let text: string = md.innerText;
  for (const box of md.querySelectorAll('code-block')) {
    const shown: string = box.innerText.trim(), code: string | undefined = box.querySelector('code')?.innerText;
    if (!code || !shown) continue;
    const fence = '`'.repeat(Math.max(3, ...(code.match(/`+/g) ?? []).map(t => t.length + 1)));
    const lang = shown.startsWith(code.trim()) ? '' : shown.split('\n')[0]!.trim().toLowerCase();
    text = text.replace(shown, () => `${fence}${lang}\n${code.trimEnd()}\n${fence}`);
  }
  return text.trim();
}, undefined, {timeout: 5000}) as Promise<string>;

async function checkAccess(page: Page): Promise<void> {
  if (page.url().includes('/sorry/') ||
      (await visible(page.getByRole('checkbox', {name: labels.captcha}).or(page.getByRole('heading', {name: labels.captcha})))).length)
    throw new ChatPageError('Gemini captcha', 'captcha');
  if (new URL(page.url()).hostname === 'accounts.google.com' ||
      (await visible(page.getByRole('link', {name: labels.signIn}).or(page.getByRole('button', {name: labels.signIn})))).length)
    throw new ChatPageError('Gemini login required', 'logged_out');
}

async function ready(page: Page): Promise<Locator> {
  const until = Date.now() + READY_TIMEOUT;
  do {
    await checkAccess(page);
    const boxes = await visible(composer(page));
    if (boxes.length === 1) return boxes[0];
    if (boxes.length > 1) throw new ChatPageError('Ambiguous Gemini composer');
    await page.waitForTimeout(250);
  } while (Date.now() < until);
  throw new ChatPageError('Missing Gemini composer (no_send_box)');
}

async function taskActive(page: Page): Promise<boolean> {
  const active = page.getByRole('button', {name: labels.task, pressed: true})
    .or(page.getByRole('tab', {name: labels.task, selected: true}))
    .or(page.getByRole('menuitemcheckbox', {name: labels.task, checked: true}))
    .or(page.getByRole('switch', {name: labels.task, checked: true}))
    .or(page.getByRole('checkbox', {name: labels.task, checked: true}))
    .or(page.getByRole('button', {name: labels.exitTask}))
    .or(page.getByRole('region', {name: labels.taskWorkspace}))
    .or(page.getByRole('heading', {name: labels.taskWorkspace}));
  return (await visible(active)).length > 0;
}

async function openChat(page: Page, url: string): Promise<boolean> {
  await page.goto(url, {waitUntil: 'domcontentloaded', timeout: 30_000});
  await ready(page);
  if (await taskActive(page)) {
    // Never mutate an existing Task or send into it. Use a fresh plain chat.
    await page.goto(NEW_CHAT, {waitUntil: 'domcontentloaded', timeout: 30_000});
    await ready(page);
    if (await taskActive(page)) throw new ChatPageError('Task mode still active in a fresh Gemini chat');
    if (new URL(page.url()).origin + new URL(page.url()).pathname !== NEW_CHAT)
      throw new ChatPageError('Fresh Gemini chat did not open');
    return false;
  }
  if (url !== NEW_CHAT && chatUrl(page.url()) !== url)
    throw new ChatPageError('Gemini redirected away from the requested chat');
  if (url === NEW_CHAT && new URL(page.url()).origin + new URL(page.url()).pathname !== NEW_CHAT)
    throw new ChatPageError('Fresh Gemini chat did not open');
  return url !== NEW_CHAT;
}

async function selectModel(page: Page): Promise<string> {
  const button = await one(picker(page), 'model picker');
  if (labels.helium.test((await button.getAttribute('aria-label')) || (await button.innerText()))) return 'Helium';
  await button.click();
  const candidates = page.getByRole('menuitem', {name: labels.helium}).or(page.getByRole('option', {name: labels.helium}))
    .or(page.getByRole('radio', {name: labels.helium}))
    .or(page.getByRole('menuitem', {name: labels.auto})).or(page.getByRole('option', {name: labels.auto}))
    .or(page.getByRole('radio', {name: labels.auto}))
    .or(page.getByRole('menuitemradio', {name: labels.helium})).or(page.getByRole('menuitemradio', {name: labels.auto}))
    .or(page.getByRole('menu', {name: /.*/}).or(page.getByRole('listbox', {name: /.*/})).or(page.getByRole('dialog', {name: /.*/}))
      .getByRole('button', {name: /Helium|^(Auto|Tự động)/i}));
  await candidates.filter({visible: true}).first().waitFor({state: 'visible', timeout: READY_TIMEOUT});
  const items = await Promise.all((await visible(candidates)).map(async locator => ({
    locator,
    label: ((await locator.getAttribute('aria-label')) || (await locator.innerText())).trim(),
    disabled: !(await locator.isEnabled()),
  })));
  const chosen = chooseModel(items);
  if (!chosen) throw new ChatPageError('Neither Helium nor Auto is enabled');
  await chosen.locator.click();
  return labels.helium.test(chosen.label) ? 'Helium' : 'Auto';
}

/** P2: Attach a GitHub repo URL or sanitized git-tracked folder copy via + → More uploads → Import code. */
async function attachCode(page: Page, code: string): Promise<void> {
  const target = code.trim();
  if (!target) return;
  const isGh = isGithubRepoUrl(target);
  const copy = isGh ? undefined : buildSanitizedCodeCopy(target);
  try {
    await (await one(page.getByRole('button', {name: labels.add}), 'add menu')).click();
    const more = page.getByRole('menuitem', {name: labels.moreUploads}).or(page.getByRole('button', {name: labels.moreUploads}));
    await (await one(more, 'more uploads')).click();
    const imp = page.getByRole('menuitem', {name: labels.importCode}).or(page.getByRole('button', {name: labels.importCode}));
    await (await one(imp, 'import code')).click();
    const dialog = page.getByRole('dialog', {name: labels.importCode});
    await one(dialog, 'import code dialog');
    if (isGh) {
      const ghBtn = dialog.getByRole('button', {name: labels.githubOption}).or(dialog.getByRole('tab', {name: labels.githubOption}));
      if ((await visible(ghBtn)).length === 1) await ghBtn.first().click();
      const urlBox = await one(dialog.getByRole('textbox', {name: labels.githubUrlInput}).or(dialog.locator('input[type="url"], input[type="text"]')), 'GitHub URL input');
      await urlBox.fill(target);
      await (await one(dialog.getByRole('button', {name: labels.importConfirm}), 'import confirm')).click();
    } else if (copy) {
      const folderBtn = dialog.getByRole('button', {name: labels.folderOption}).or(dialog.getByRole('tab', {name: labels.folderOption}));
      if ((await visible(folderBtn)).length === 1) await folderBtn.first().click();
      const dirInput = dialog.locator('input[type="file"][webkitdirectory], input[type="file"]').first();
      await dirInput.setInputFiles(copy.dir);
    }
    await dialog.waitFor({state: 'hidden', timeout: READY_TIMEOUT}).catch(() => undefined);
    const chip = page.getByRole('button', {name: labels.attachmentChip}).or(page.locator('[data-test-id*="attachment"], .file-preview, .attachment-chip'));
    await chip.filter({visible: true}).first().waitFor({state: 'visible', timeout: READY_TIMEOUT})
      .catch(() => { throw new ChatPageError('Attached code chip did not appear before send', undefined, 'code-attach'); });
  } finally {
    copy?.cleanup();
  }
}

/** A new response must exist, remain unchanged and have no visible Stop control.
 * The old response is never accepted as the answer to a new prompt. */
async function waitAnswer(page: Page, before: number, onText: (text: string) => void): Promise<string> {
  const until = Date.now() + TURN_TIMEOUT;
  let previous = '', stableSince = 0;
  while (Date.now() < until) {
    await checkAccess(page);
    const items = await visible(responses(page));
    const last = items.length > before ? items[items.length - 1] : undefined;
    const text = last ? await answerText(last) : '';
    onText(text);
    if (!text || (await visible(stop(page))).length || text !== previous) {
      previous = text;
      stableSince = 0;
    } else {
      stableSince ||= Date.now();
      if (Date.now() - stableSince >= 2000 && last) return text;
    }
    await page.waitForTimeout(400);
  }
  throw new ChatPageError('Gemini response timed out');
}

interface Job {
  conversationId: string;
  finished?: number;
  result: GeminiChatPoll;
}

/** In-process driver. Only the relay constructs it; callers use the local IPC client. */
export class GeminiChat {
  private readonly threads: GeminiChatThreads;
  private readonly debugDir: string;
  private readonly jobs = new Map<string, Job>();
  /** Last job of each thread: a thread answers one question at a time. */
  private readonly turns = new Map<string, Promise<unknown>>();
  private tabs = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(private readonly wake: GeminiWebWake, private readonly stateDir: string) {
    this.threads = new GeminiChatThreads(join(stateDir, 'gemini-chat-threads.json'));
    this.debugDir = join(stateDir, 'gemini-chat-debug');
  }

  private checkPaused(): void {
    if (this.wake.paused) throw new Error(PAUSED);
  }

  private prune(): void {
    const cutoff = Date.now() - RETAIN_MS;
    for (const [id, job] of this.jobs) if (job.finished && job.finished < cutoff) this.jobs.delete(id);
  }

  async ask(input: GeminiChatInput): Promise<GeminiChatAsk> {
    this.checkPaused();
    if (typeof input.prompt !== 'string' || !input.prompt.trim() || input.prompt.length > 89_000)
      throw new Error('Gemini prompt must contain 1–89000 characters');
    if (typeof input.thread !== 'string' || !input.thread.trim() || input.thread.length > 200)
      throw new Error('Gemini thread must contain 1–200 characters');
    if (input.chatUrl !== undefined) {
      if (typeof input.chatUrl !== 'string') throw new Error('Invalid Gemini chat URL');
      chatUrl(input.chatUrl);
    }
    this.prune();
    if ([...this.jobs.values()].filter(j => j.result.state === 'pending').length >= MAX_PENDING)
      throw new Error('Gemini chat queue is full');
    const thread = input.thread.trim();
    const conversationId = 'gem-' + createHash('sha256').update(thread).digest('hex');
    const messageId = randomUUID();
    const job: Job = {conversationId, result: {state: 'pending'}};
    this.jobs.set(messageId, job);

    const log = startJob({id: messageId, who: 'gemini-web', prompt: input.prompt, chat: thread,
      boss: input.boss, project: input.project}, jobsDir(this.stateDir));
    return new Promise<GeminiChatAsk>((resolve, reject) => {
      const turn = (this.turns.get(thread) ?? Promise.resolve()).then(() => this.inTab(async page => {
        // Only the typing takes its turn; the answers of several chats come in side by side.
        const {before, model} = await this.wake.browser.exclusive(() => this.send(page, thread, input));
        log({chat: this.threads.get(thread) ?? thread, model});
        resolve({conversationId, messageId, model});
        const reply = await waitAnswer(page, before, answer => log({answer}));
        job.result = {state: 'answered', reply, model};
        log({state: 'answered', answer: reply});
      })).catch(e => {
        job.result = {state: 'failed', error: errorText(e)};
        log({state: 'failed', answer: errorText(e)});
        reject(e);
      }).finally(() => {
        job.finished = Date.now();
        if (this.turns.get(thread) === turn) this.turns.delete(thread);
      });
      this.turns.set(thread, turn);
    });
  }

  /** Types the prompt into the right chat. A failed send is never repeated. */
  private async send(page: Page, thread: string, input: GeminiChatInput): Promise<{before: number; model: string}> {
    this.checkPaused();
    const url = input.chatUrl ? chatUrl(input.chatUrl) : this.threads.get(thread) ?? NEW_CHAT;
    const continuing = await openChat(page, url);
    if (continuing) await responses(page).filter({visible: true}).first().waitFor({state: 'visible', timeout: READY_TIMEOUT});
    if ((await visible(stop(page))).length) throw new ChatPageError('Gemini chat is already generating');
    const model = await selectModel(page).catch(e => {
      throw new ChatPageError('Gemini model picker: ' + errorText(e), undefined, 'model-picker');
    });
    if (input.code?.trim()) await attachCode(page, input.code);
    const box = await ready(page);
    if (await taskActive(page)) throw new ChatPageError('Refusing to send inside Gemini Task');
    const before = (await visible(responses(page))).length;
    await box.fill(input.prompt);
    if (await taskActive(page)) throw new ChatPageError('Refusing to send inside Gemini Task');
    await (await one(page.getByRole('button', {name: labels.send}), 'send button')).click();
    // The send creates the chat's link: keep it even if the answer fails later.
    await page.waitForURL(u => {
      try { chatUrl(u.href); return true; } catch { return false; }
    }, {timeout: LINK_TIMEOUT, waitUntil: 'domcontentloaded'});
    this.threads.set(thread, chatUrl(page.url()));
    return {before, model};
  }

  private async inTab(run: (page: Page) => Promise<void>): Promise<void> {
    if (this.tabs >= MAX_TABS) await new Promise<void>(go => this.waiting.push(go));
    else this.tabs++;
    try { await this.onPage(run); }
    finally {
      const next = this.waiting.shift();
      if (next) next(); else this.tabs--;
    }
  }

  poll(ask: Pick<GeminiChatAsk, 'conversationId' | 'messageId'>): GeminiChatPoll {
    this.prune();
    const job = this.jobs.get(ask.messageId);
    return job?.conversationId === ask.conversationId ? job.result :
      {state: 'failed', error: 'Unknown or expired Gemini message (relay may have restarted)'};
  }

  async probe(): Promise<string[]> {
    this.checkPaused();
    return this.wake.browser.exclusive(async () => {
      this.checkPaused();
      return this.onPage(async page => {
        await openChat(page, NEW_CHAT);
        const paths = [await snapshot(page, this.debugDir, 'new-chat')];
        await (await one(page.getByRole('button', {name: labels.add}), 'add menu')).click();
        paths.push(await snapshot(page, this.debugDir, 'add-menu'));
        const more = page.getByRole('menuitem', {name: labels.moreUploads}).or(page.getByRole('button', {name: labels.moreUploads}));
        await (await one(more, 'more uploads')).click();
        paths.push(await snapshot(page, this.debugDir, 'more-uploads'));
        const code = page.getByRole('menuitem', {name: labels.importCode}).or(page.getByRole('button', {name: labels.importCode}));
        await (await one(code, 'import code')).click();
        const dialog = page.getByRole('dialog', {name: labels.importCode});
        await one(dialog, 'import code dialog');
        paths.push(await snapshot(page, this.debugDir, 'import-code'));
        await (await one(dialog.getByRole('button', {name: labels.close}), 'close import dialog')).click();
        await (await one(picker(page), 'model picker')).click();
        paths.push(await snapshot(page, this.debugDir, 'model-picker'));
        return paths;
      });
    });
  }

  private async onPage<T>(run: (page: Page) => Promise<T>): Promise<T> {
    let pause: PauseReason | undefined;
    try {
      return await this.wake.browser.withPage(TURN_TIMEOUT + 90_000, async page => {
        try { return await run(page); }
        catch (e) {
          if (e instanceof ChatPageError) pause = e.pause;
          const path = await snapshot(page, this.debugDir, e instanceof ChatPageError ? e.debugLabel : 'failure');
          throw new Error(errorText(e) + '; ARIA snapshot: ' + path);
        }
      });
    } catch (e) {
      if (pause) void this.wake.pauseChat(pause).catch(err => console.error('[gemini-chat pause]', err));
      throw e;
    }
  }
}
