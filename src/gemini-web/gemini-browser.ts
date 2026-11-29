import {readlinkSync} from 'node:fs';
import {join} from 'node:path';
import {chromium, type Page} from 'playwright-core';

/** Chrome's SingletonLock outlives a killed Chrome; only a live PID counts. */
export function profileInUse(profileDir: string): boolean {
  let target: string;
  try { target = readlinkSync(join(profileDir, 'SingletonLock')); } catch { return false; }
  const pid = Number(/-(\d+)$/.exec(target)?.[1]);
  if (!pid) return true;
  try { process.kill(pid, 0); return true; }
  catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** Owned by the relay only. Close the leased context before releasing the lock,
 * so interactive login can still take ownership of the profile. */
export class GeminiBrowser {
  private tail: Promise<void> = Promise.resolve();
  constructor(readonly profileDir: string) {}

  async exclusive<T>(run: () => Promise<T>): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>(resolve => { release = resolve; });
    await previous;
    try { return await run(); } finally { release(); }
  }

  /** Called only inside exclusive(). The wake and chat share this launcher. */
  async withPage<T>(timeoutMs: number, run: (page: Page) => Promise<T>): Promise<T> {
    if (profileInUse(this.profileDir)) throw new Error('Gemini Chrome profile is already in use');
    const context = await chromium.launchPersistentContext(this.profileDir, {
      channel: 'chrome', headless: true, viewport: {width: 1280, height: 900},
      ignoreDefaultArgs: ['--use-mock-keychain', '--password-store=basic'],
      timeout: 30_000,
    });
    const timer = setTimeout(() => { void context.close().catch(() => undefined); }, timeoutMs);
    try {
      const page = context.pages()[0] ?? await context.newPage();
      return await run(page);
    } finally {
      clearTimeout(timer);
      await context.close().catch(() => undefined);
    }
  }
}
