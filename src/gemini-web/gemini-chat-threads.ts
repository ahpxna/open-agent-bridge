import {randomUUID} from 'node:crypto';
import {chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {dirname} from 'node:path';

export const NEW_CHAT = 'https://gemini.google.com/app';

export function chatUrl(value: string): string {
  const u = new URL(value);
  if (u.origin !== 'https://gemini.google.com' || u.username || u.password ||
      !/^\/app\/[A-Za-z0-9_-]+\/?$/.test(u.pathname) || u.search || u.hash)
    throw new Error('Expected an exact Gemini chat URL');
  return u.origin + u.pathname.replace(/\/$/, '');
}

export function decodeThreads(raw: string): Map<string, string> {
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid Gemini thread store');
  return new Map(Object.entries(parsed).map(([name, url]) => {
    if (!name.trim() || typeof url !== 'string') throw new Error('Invalid Gemini thread entry');
    return [name, chatUrl(url)];
  }));
}

export function encodeThreads(threads: ReadonlyMap<string, string>): string {
  return JSON.stringify(Object.fromEntries(threads), null, 2) + '\n';
}

export class GeminiChatThreads {
  constructor(private readonly path: string) {}
  private read(): Map<string, string> {
    try { return decodeThreads(readFileSync(this.path, 'utf8')); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return new Map();
      throw e;
    }
  }
  get(name: string): string | undefined { return this.read().get(name); }
  set(name: string, url: string): void {
    if (!name.trim()) throw new Error('Empty Gemini thread name');
    const threads = this.read();
    threads.set(name, chatUrl(url));
    mkdirSync(dirname(this.path), {recursive: true, mode: 0o700});
    const tmp = this.path + '.' + randomUUID() + '.tmp';
    try {
      writeFileSync(tmp, encodeThreads(threads), {flag: 'wx', mode: 0o600});
      chmodSync(tmp, 0o600);
      renameSync(tmp, this.path);
    } finally { rmSync(tmp, {force: true}); }
  }
}
