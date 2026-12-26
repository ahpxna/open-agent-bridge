import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {promisify} from 'node:util';
import {chromium, type Browser, type Page} from 'playwright-core';

const run = promisify(execFile);
const HOME = 'https://gemini.google.com/app';
const ACCOUNT = 'a[href*="accounts.google.com/SignOutOptions"]';

export const CHROME_CLOSED = "the bridge's Chrome is not running (launchctl kickstart gui/$UID/io.ahpxna.agent-bridge.chatgpt)";

/** The debugging port of the bridge's one Chrome, from `ps` lines; it changes at every start. */
export function bridgeChromePort(ps: string): number | undefined {
  for (const line of ps.split('\n')) {
    if (line.includes('--type=') || !/--user-data-dir=\S*\/\.open-agent-bridge\/chatgpt\//.test(line)) continue;
    const port = Number(/--remote-debugging-port=(\d+)/.exec(line)?.[1]);
    if (port) return port;
  }
  return undefined;
}

/** Gemini web lives in tabs of the bridge's own Chrome, the one the ChatGPT peer starts and the user
 * signed in to for both sites. The relay only opens and closes its own tabs there. */
export class GeminiBrowser {
  private tail: Promise<void> = Promise.resolve();

  /** Typing into Gemini happens in one tab at a time; waiting for an answer needs no turn. */
  async exclusive<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>(resolve => { release = resolve; });
    await previous;
    try { return await work(); } finally { release(); }
  }

  private async port(): Promise<number | undefined> {
    return bridgeChromePort((await run('ps', ['-axo', 'command='], {maxBuffer: 16_000_000})).stdout);
  }

  /** The user may quit this Chrome at any time; the ChatGPT peer, its owner, opens it again. */
  private async open(): Promise<number> {
    await run('launchctl', ['kill', 'SIGUSR2', `gui/${process.getuid!()}/io.ahpxna.agent-bridge.chatgpt`]).catch(() => undefined);
    for (const end = Date.now() + 40_000; Date.now() < end; await new Promise(r => setTimeout(r, 500))) {
      const port = await this.port();
      if (port && await fetch(`http://127.0.0.1:${port}/json/version`).then(r => r.ok, () => false)) return port;
    }
    throw new Error(CHROME_CLOSED);
  }

  async running(): Promise<boolean> { return (await this.port()) !== undefined; }

  private async connected<T>(work: (browser: Browser) => Promise<T>): Promise<T> {
    const port = await this.port() ?? await this.open();
    const browser = await chromium.connectOverCDP('http://127.0.0.1:' + port, {timeout: 30_000});
    // Closing a CDP connection only disconnects: Chrome and the other tabs stay.
    try { return await work(browser); } finally { await browser.close().catch(() => undefined); }
  }

  /** Runs in a new tab that never comes to the front, and closes it. */
  async withPage<T>(timeoutMs: number, work: (page: Page) => Promise<T>): Promise<T> {
    return this.connected(async browser => {
      const url = 'about:blank#' + randomUUID();
      const session = await browser.newBrowserCDPSession();
      const tab = {url, newWindow: false, background: true};
      await session.send('Target.createTarget', tab).catch(async e => {
        // Its last window was closed: a minimized window never shows on screen.
        if (!String(e).includes('no browser is open')) throw e;
        await session.send('Target.createTarget', {...tab, newWindow: true, windowState: 'minimized'} as typeof tab);
      });
      const find = () => browser.contexts().flatMap(c => c.pages()).find(p => p.url() === url);
      let page = find();
      for (const end = Date.now() + 10_000; !page && Date.now() < end; page = find()) await new Promise(r => setTimeout(r, 100));
      if (!page) throw new Error('Chrome did not open a tab for Gemini');
      const own = page, timer = setTimeout(() => { void own.close().catch(() => undefined); }, timeoutMs);
      try { return await work(own); }
      finally { clearTimeout(timer); await own.close().catch(() => undefined); }
    });
  }

  /** Shows a Gemini tab in the bridge's Chrome for the user to sign in or answer a captcha, and
   * waits for it. The tab stays open: it is the user's. */
  async signIn(chat = '', timeoutMs = 10 * 60_000): Promise<boolean> {
    return this.connected(async browser => {
      const page = await browser.contexts()[0]!.newPage();
      await page.goto(chat ? `${HOME}/${chat}` : HOME, {waitUntil: 'commit', timeout: 30_000}).catch(() => undefined);
      await page.bringToFront();
      await run('osascript', ['-l', 'JavaScript', '-e', FRONT, String(await this.pid())]).catch(() => undefined);
      for (const end = Date.now() + timeoutMs; Date.now() < end && !page.isClosed(); await new Promise(r => setTimeout(r, 1500)))
        if (page.url().startsWith(HOME) && await page.locator(ACCOUNT).count().catch(() => 0)) return true;
      return false;
    });
  }

  private async pid(): Promise<number | undefined> {
    const {stdout} = await run('ps', ['-axo', 'pid=,command='], {maxBuffer: 16_000_000});
    const line = stdout.split('\n').find(l => bridgeChromePort(l));
    return line ? Number.parseInt(line, 10) : undefined;
  }
}
/** Two Chromes may run: only this process is brought forward. */
const FRONT = `ObjC.import('AppKit'); function run(a) { $.NSRunningApplication.runningApplicationWithProcessIdentifier(Number(a[0])).activateWithOptions(3); }`;
