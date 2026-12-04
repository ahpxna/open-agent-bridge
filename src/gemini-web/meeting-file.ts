import {createHash, randomUUID} from 'node:crypto';
import {closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, renameSync, unlinkSync, writeFileSync} from 'node:fs';
import {basename, dirname, join} from 'node:path';
import {parseMeetingFile} from './meeting-watch.js';

const COMPANY_DESK = 'company-desk';

const MAX_BYTES = 2_000_000;
const STATUS_RE = /^(open|doing|done|blocked(?::\s*\S.*)?)$/i;
const LOG_STAMP_RE = /^\s*-\s*\[(\d{2})-(\d{2})\s+(\d{2}):(\d{2})\]/;
const statSig = (st: {ino: number; size: number; mtimeMs: number}) => `${st.ino}:${st.size}:${st.mtimeMs}`;
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const pad = (n: number) => String(n).padStart(2, '0');

/** Reads a regular file (never symlink/FIFO/device) up to 2 MB; undefined if unreadable or changed mid-read. */
export function readRegularMeetingFile(file: string): {sig: string; text: string} | undefined {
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

/** Returns one TASK block's header (start..### Log) plus its last `tail` Log lines, with
 * `(<k> earlier Log lines)` when trimmed; undefined if no such TASK exists. */
export function showTask(text: string, id: string, tail = 8): string | undefined {
  const task = parseMeetingFile(text).find(t => t.id === id);
  if (!task) return undefined;
  const lines = text.split('\n');
  const end = trimEndBlank(lines, task.start, task.end);
  if (task.log === undefined) return lines.slice(task.start, end).join('\n');
  const header = lines.slice(task.start, task.log + 1);
  const body = lines.slice(task.log + 1, end);
  const keep = Math.max(0, Math.floor(tail));
  if (body.length <= keep) return [...header, ...body].join('\n');
  const cut = body.length - keep;
  return [...header, `(${cut} earlier Log lines)`, ...(keep > 0 ? body.slice(-keep) : [])].join('\n');
}

function trimEndBlank(lines: string[], start: number, end: number): number {
  let e = end;
  while (e > start && lines[e - 1].trim() === '') e--;
  return e;
}

function writeChecked(file: string, expectedSig: string, content: string, onBeforeRename?: () => void): boolean {
  const tmp = join(dirname(file), `.${basename(file)}.${process.pid}.${randomUUID()}.tmp`);
  writeFileSync(tmp, content, {mode: 0o600});
  try {
    onBeforeRename?.();
    const cur = lstatSync(file);
    if (!cur.isFile() || statSig(cur) !== expectedSig) {
      try { unlinkSync(tmp); } catch { /* ignore */ }
      return false;
    }
    renameSync(tmp, file);
    return true;
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

/** Appends `- [MM-DD HH:MM] <who>: <text>` to the TASK's Log (creating `### Log` if absent) and
 * optionally replaces its heading `status: …`. Atomically renames only if ino:size:mtimeMs still matches
 * (retries once on concurrent edit, then throws). Returns the new full SHA-256. */
export function appendLog(
  file: string,
  id: string,
  who: string,
  text: string,
  status?: string,
  opts: {now?: () => number; onBeforeRename?: () => void; createStanding?: boolean; once?: {author: string; prefix: string}} = {},
): string {
  const cleanText = text.replace(/\s+/g, ' ').trim().slice(0, 600);
  if (!cleanText) throw new Error('Log text must not be empty');
  const cleanWho = who.replace(/[\r\n:]+/g, ' ').trim();
  if (!cleanWho) throw new Error('Log author must not be empty');
  let cleanStatus: string | undefined;
  if (status !== undefined) {
    cleanStatus = status.replace(/\s+/g, ' ').trim();
    if (!STATUS_RE.test(cleanStatus)) throw new Error(`Invalid status "${status}" (expected open|doing|done|blocked[: reason])`);
  }
  const nowFn = opts.now ?? Date.now;
  for (let attempt = 0; attempt < 2; attempt++) {
    const read = readRegularMeetingFile(file);
    if (!read) throw new Error(`Meeting file unreadable: ${file}`);
    const source = opts.createStanding && id === COMPANY_DESK && !parseMeetingFile(read.text).some(t => t.id === id)
      ? read.text.trimEnd() + '\n\n## TASK company-desk · status: open\n### Log\n' : read.text;
    const task = parseMeetingFile(source).find(t => t.id === id);
    if (!task) throw new Error(`No such TASK "${id}" in ${file}`);
    const lines = source.split('\n');
    if (opts.once && task.log !== undefined) {
      const onceAuthor = opts.once.author.replace(/[\r\n:]+/g, ' ').trim();
      const oncePrefix = opts.once.prefix.replace(/\s+/g, ' ').trim();
      if (!onceAuthor || !oncePrefix) throw new Error('Invalid appendLog once key');
      const duplicate = lines.slice(task.log + 1, task.end).some(line => {
        const match = /^\s*-\s*\[[^\]]*\]\s*([^:]+):\s*(.*)$/.exec(line);
        return !!match && match[1] === onceAuthor && match[2]!.startsWith(oncePrefix);
      });
      if (duplicate) return sha256(source);
    }
    if (cleanStatus !== undefined) {
      lines[task.start] = /status:\s*.*$/i.test(lines[task.start])
        ? lines[task.start].replace(/status:\s*.*$/i, `status: ${cleanStatus}`)
        : `${lines[task.start]} · status: ${cleanStatus}`;
    }
    const d = new Date(nowFn());
    const entry = `- [${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}] ${cleanWho}: ${cleanText}`;
    const insertAt = trimEndBlank(lines, task.start, task.end);
    lines.splice(insertAt, 0, ...(task.log === undefined ? ['### Log', entry] : [entry]));
    const updated = lines.join('\n');
    if (writeChecked(file, read.sig, updated, opts.onBeforeRename)) return sha256(updated);
  }
  throw new Error(`Meeting file changed concurrently: ${file}`);
}

function lastLogTimestamp(lines: string[], start: number, end: number, now: number): {ms: number; ym: string} | undefined {
  for (let i = end - 1; i >= start; i--) {
    const m = LOG_STAMP_RE.exec(lines[i]);
    if (!m) continue;
    const mm = Number(m[1]), dd = Number(m[2]), hh = Number(m[3]), min = Number(m[4]);
    let year = new Date(now).getFullYear();
    let ms = new Date(year, mm - 1, dd, hh, min).getTime();
    if (ms > now + 86_400_000) { year -= 1; ms = new Date(year, mm - 1, dd, hh, min).getTime(); }
    return {ms, ym: `${year}-${pad(mm)}`};
  }
  return undefined;
}

/** Moves `done` TASK blocks whose last Log line is older than `minAgeMs` into `<dir>/gemini-archive/<yyyy-mm>.md`.
 * Skips ids already in the archive, verifies the archive copy before removing from `file`, and guards the rename. */
export function archiveDone(file: string, now = Date.now(), minAgeMs = 2 * 3_600_000): string[] {
  const read = readRegularMeetingFile(file);
  if (!read) return [];
  const lines = read.text.split('\n');
  const tasks = parseMeetingFile(read.text);
  const toArchive: Array<{id: string; start: number; end: number; ym: string}> = [];
  for (const t of tasks) {
    if (t.id === COMPANY_DESK || !/^done\b/i.test(t.status)) continue;
    const stamp = lastLogTimestamp(lines, (t.log ?? t.start) + 1, t.end, now);
    if (!stamp || now - stamp.ms < minAgeMs) continue;
    toArchive.push({id: t.id, start: t.start, end: t.end, ym: stamp.ym});
  }
  if (!toArchive.length) return [];

  const archiveDir = join(dirname(file), 'gemini-archive');
  mkdirSync(archiveDir, {recursive: true});
  const byMonth = new Map<string, typeof toArchive>();
  for (const item of toArchive) {
    const bucket = byMonth.get(item.ym) ?? [];
    bucket.push(item);
    byMonth.set(item.ym, bucket);
  }

  for (const [ym, items] of byMonth) {
    const archiveFile = join(archiveDir, `${ym}.md`);
    const existing = readRegularMeetingFile(archiveFile)?.text ?? '';
    // A block counts as archived only when its exact text is there (a TASK that grew since gets a fresh copy).
    const blocks = items.map(it => lines.slice(it.start, trimEndBlank(lines, it.start, it.end)).join('\n'));
    const additions = blocks.filter(b => !existing.includes(b));
    if (additions.length) {
      const nextArchive = (existing ? `${existing.trimEnd()}\n\n` : `# gemini-archive ${ym}\n\n`) + additions.join('\n\n') + '\n';
      const tmp = join(archiveDir, `.${ym}.md.${process.pid}.${randomUUID()}.tmp`);
      writeFileSync(tmp, nextArchive, {mode: 0o600});
      renameSync(tmp, archiveFile);
    }
    const verified = readRegularMeetingFile(archiveFile)?.text;
    if (!verified || !blocks.every(b => verified.includes(b))) return [];
  }

  const remaining = [...lines];
  for (const item of [...toArchive].sort((a, b) => b.start - a.start)) {
    remaining.splice(item.start, item.end - item.start);
  }
  const updated = remaining.join('\n').replace(/\n{3,}/g, '\n\n');
  return writeChecked(file, read.sig, updated) ? toArchive.map(t => t.id) : [];
}
