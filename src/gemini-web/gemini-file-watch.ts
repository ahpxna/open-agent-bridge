import {createHash, randomUUID} from 'node:crypto';
import {closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, unlinkSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {meetingNews, type MeetingNews} from './meeting-news.js';
import {GEMINI_LOG_LINE, parseMeetingFile} from './meeting-watch.js';
import type {NativeTarget} from './native-app.js';

const MAX_BYTES = 2_000_000;

const statSig = (st: {ino: number; size: number; mtimeMs: number}) => `${st.ino}:${st.size}:${st.mtimeMs}`;
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/** Strips `- [...] Gemini:` log lines (outside code fences) so Gemini appending its own
 * reply never triggers a self-wake loop, while any Claude/Codex/user edit changes the hash. */
export function nonGeminiContent(text: string): string {
  const out: string[] = [];
  let fence: string | undefined;
  for (const line of text.split('\n')) {
    const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (mark && mark[0] === fence[0] && mark.length >= fence.length && !line.trim().slice(mark.length).trim()) fence = undefined;
      out.push(line);
      continue;
    }
    if (mark) {
      fence = mark;
      out.push(line);
      continue;
    }
    if (!GEMINI_LOG_LINE.test(line)) out.push(line);
  }
  return out.join('\n');
}

export function hashMeetingContent(text: string): {fullSha256: string; nonGeminiSha256: string} {
  return {fullSha256: sha256(text), nonGeminiSha256: sha256(nonGeminiContent(text))};
}

/** Reads a regular file (never a symlink, FIFO, or device) up to 2 MB; skips if modified mid-read. */
function readRegularFile(file: string): {sig: string; text: string} | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_BYTES) return undefined;
    const buf = Buffer.alloc(MAX_BYTES + 1);
    const n = readSync(fd, buf, 0, buf.length, 0);
    const sig = statSig(st);
    if (n > MAX_BYTES || statSig(fstatSync(fd)) !== sig) return undefined;
    return {sig, text: buf.subarray(0, n).toString('utf8')};
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export interface GeminiFileWake {
  event: string;
  file: string;
  title: string;
  folder: string;
  sha256: string;
  since: number;
  /** The Log lines this edit added. */
  news?: MeetingNews[];
}

export const geminiFileWakeText = (w: Pick<GeminiFileWake, 'file' | 'sha256'>) =>
  `[OAB] ${w.file} updated (${w.sha256.slice(0, 8)}). Read newest task from bottom up, complete it, append concise result to gemini.md. Keep chat reply <=1 line.`;

interface WatchedFileState {
  sig: string;
  fullSha256: string;
  nonGeminiSha256: string;
  /** Marks of the Log lines already seen. */
  lines?: string[];
}

interface WatchState {
  files: Record<string, WatchedFileState>;
  pending: GeminiFileWake[];
}

/**
 * Watches each bound project's `gemini.md` continuously via SHA-256.
 * - First observation records the baseline without waking.
 * - Idle files short-circuit on `ino:size:mtimeMs` (zero disk reads, zero LLM tokens).
 * - Any non-Gemini edit (Claude, Codex, or user) queues one native Gemini Mac App wake
 *   as soon as the file settles for `settleMs` (default 2s).
 * - Edits that only append `- [...] Gemini:` log lines update the stored hashes without
 *   waking Gemini again (preventing self-wake loops).
 */
export class GeminiFileWatch {
  private state: WatchState = {files: {}, pending: []};
  private changedAt = new Map<string, number>();

  constructor(
    private statePath: string,
    private settleMs = 2_000,
    private maxWaitMs = 15_000,
    private now: () => number = () => Date.now(),
  ) {
    try {
      const parsed = JSON.parse(readFileSync(statePath, 'utf8')) as Partial<WatchState>;
      this.state = {files: parsed.files ?? {}, pending: parsed.pending ?? []};
    } catch {
      // Fresh state: every existing file starts as baseline on first scan.
    }
  }

  scan(targets: NativeTarget[]): void {
    const next: WatchState = structuredClone(this.state);
    let dirty = false;

    for (const target of targets) {
      const file = join(target.folder, 'gemini.md');
      let sig: string;
      let mtimeMs: number;
      try {
        const st = lstatSync(file);
        if (!st.isFile()) continue;
        sig = statSig(st);
        mtimeMs = st.mtimeMs;
      } catch {
        continue;
      }

      const before = next.files[file];
      if (before?.sig === sig && before.lines) {
        this.changedAt.delete(file);
        continue;
      }

      const now = this.now();
      const first = this.changedAt.get(file) ?? now;
      this.changedAt.set(file, first);
      if (before && now - mtimeMs < this.settleMs && now - first < this.maxWaitMs) continue;

      const read = readRegularFile(file);
      if (!read || read.sig !== sig) continue;

      const hashes = hashMeetingContent(read.text), {lines, news} = meetingNews(read.text, before?.lines);
      if (before && hashes.nonGeminiSha256 !== before.nonGeminiSha256) {
        const existing = next.pending.find(p => p.file === file);
        if (existing) {
          existing.title = target.title;
          existing.folder = target.folder;
          existing.sha256 = hashes.fullSha256;
          existing.news = [...existing.news ?? [], ...news];
        } else {
          next.pending.push({
            event: randomUUID(),
            file,
            title: target.title,
            folder: target.folder,
            sha256: hashes.fullSha256,
            since: now,
            news,
          });
        }
      }

      next.files[file] = {sig, ...hashes, lines};
      this.changedAt.delete(file);
      dirty = true;
    }

    if (dirty) this.commit(next);
  }

  pending(): GeminiFileWake[] {
    return [...this.state.pending];
  }

  done(w: Pick<GeminiFileWake, 'event'>): void {
    this.commit({...this.state, pending: this.state.pending.filter(p => p.event !== w.event)});
  }

  expired(w: Pick<GeminiFileWake, 'since'>): boolean {
    return this.now() - w.since >= 86_400_000;
  }

  private commit(next: WatchState): void {
    const tmp = this.statePath + '.tmp';
    writeFileSync(tmp, JSON.stringify(next), {mode: 0o600});
    renameSync(tmp, this.statePath);
    this.state = next;
  }
}

/** The meeting file's hashes and its open TASK ids (fenced examples ignored), for a Gemini chat that pulls work itself (no UI). */
export function readMeetingSnapshot(file: string): {fullSha256: string; nonGeminiSha256: string; openTasks: string[]} | undefined {
  const read = readRegularFile(file);
  if (!read) return undefined;
  const openTasks = parseMeetingFile(read.text).filter(t => /^(open|doing)\b/i.test(t.status)).map(t => t.id);
  return {...hashMeetingContent(read.text), openTasks};
}

/** Resolves once the file's non-Gemini content differs from `afterNonGeminiSha` and has been still for
 * `settleMs` (a last read at the deadline skips the settle), or with changed=false at `timeoutMs`.
 * Idle cost: one lstat a second; never touches the UI. */
export async function waitForMeetingChange(file: string, afterNonGeminiSha: string, timeoutMs: number,
  opts: {pollMs?: number; settleMs?: number; now?: () => number} = {}): Promise<{changed: boolean; fullSha256?: string; nonGeminiSha256?: string; elapsedMs: number}> {
  const now = opts.now ?? Date.now, start = now(), poll = opts.pollMs ?? 1_000, settle = opts.settleMs ?? 1_500;
  let lastSig: string | undefined;
  for (;;) {
    const last = now() - start >= timeoutMs;
    try {
      const st = lstatSync(file);
      const sig = st.isFile() ? statSig(st) : undefined;
      if (sig && sig !== lastSig && (last || now() - st.mtimeMs >= settle)) {
        lastSig = sig;
        const snap = readMeetingSnapshot(file);
        if (snap && snap.nonGeminiSha256 !== afterNonGeminiSha)
          return {changed: true, fullSha256: snap.fullSha256, nonGeminiSha256: snap.nonGeminiSha256, elapsedMs: now() - start};
      }
    } catch { /* missing for now: keep waiting */ }
    if (last) return {changed: false, elapsedMs: now() - start};
    await new Promise(r => setTimeout(r, poll));
  }
}

/** Gemini chats waiting on a meeting file through MCP: one small file per waiter, so concurrent waiters
 * never overwrite each other and each removes only its own. The relay skips its notice while one is live. */
const waiterDir = (stateDir: string) => join(stateDir, 'meeting-waiters');
const fileKey = (file: string) => createHash('sha256').update(file).digest('hex').slice(0, 16);
export function addMeetingWaiter(stateDir: string, file: string, untilMs: number): () => void {
  const dir = waiterDir(stateDir), path = join(dir, `${fileKey(file)}-${randomUUID()}.json`);
  mkdirSync(dir, {recursive: true, mode: 0o700});
  writeFileSync(path, JSON.stringify({file, until: untilMs}), {mode: 0o600});
  return () => { try { unlinkSync(path); } catch { /* already gone */ } };
}
export function hasActiveMeetingWaiter(stateDir: string, file: string, now = Date.now()): boolean {
  const dir = waiterDir(stateDir), key = fileKey(file) + '-';
  let names: string[];
  try { names = readdirSync(dir).filter(n => n.startsWith(key)); } catch { return false; }
  return names.some(n => {
    try {
      const w = JSON.parse(readFileSync(join(dir, n), 'utf8')) as {file: string; until: number};
      if (w.until > now) return w.file === file;
      unlinkSync(join(dir, n));
    } catch { /* unreadable or raced: ignore */ }
    return false;
  });
}
