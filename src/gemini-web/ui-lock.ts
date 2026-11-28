import {readFileSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';

/** Locks older than this are stale: no UI step of the bridge takes that long. */
export const UI_LOCK_STALE_MS = 5 * 60_000;

/**
 * One cross-process lock for every bridge automation that clicks, types or brings an app
 * forward (the relay's Gemini app driver, the gateway's ChatGPT app driver), so two of them
 * never fight over the screen. Read-only Accessibility reads do not need it. A lock whose
 * process is gone, or that is older than UI_LOCK_STALE_MS, is taken over.
 * Returns a release function, or null when another live owner holds the lock.
 */
export function tryUiLock(dir: string, owner: string, now: () => number = Date.now): (() => void) | null {
  const path = join(dir, 'ui-automation.lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(path, JSON.stringify({pid: process.pid, owner, at: now()}), {flag: 'wx', mode: 0o600});
      return () => { try { if (JSON.parse(readFileSync(path, 'utf8')).pid === process.pid) rmSync(path, {force: true}); } catch { /* already gone */ } };
    } catch (e: any) {
      if (e?.code !== 'EEXIST') throw e;
      let held: {pid?: number; at?: number} = {};
      try { held = JSON.parse(readFileSync(path, 'utf8')); } catch { /* half-written: treat as stale below */ }
      if (held.pid && held.pid !== process.pid && alive(held.pid) && now() - (held.at ?? 0) < UI_LOCK_STALE_MS) return null;
      if (held.pid === process.pid && now() - (held.at ?? 0) < UI_LOCK_STALE_MS) return null;
      rmSync(path, {force: true});
    }
  }
  return null;
}
function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === 'EPERM'; }
}
