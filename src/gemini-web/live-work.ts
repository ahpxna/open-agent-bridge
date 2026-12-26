import { mkdirSync, openSync, readSync, readdirSync, readFileSync, rmSync, statSync, closeSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export interface LiveWork {
  provider: 'claude' | 'codex' | 'chatgpt' | 'gemini' | 'gemini-chat' | 'antigravity';
  /** Exact chat ID, when the source has one. */
  sessionId?: string;
  project?: string;
  title?: string;
  codexHome?: string;
  since?: number;
}

function aliveDefault(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function files(dir: string, suffix: string): string[] {
  try {
    return readdirSync(dir)
      .filter(name => name.endsWith(suffix))
      .map(name => join(dir, name));
  } catch {
    return [];
  }
}

function parse(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch {
    return null;
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function database<T>(path: string, query: (db: DatabaseSync) => T): T | undefined {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    return query(db);
  } catch {
    return undefined;
  } finally {
    try {
      db?.close();
    } catch {
      // An unreadable source must not affect other sources.
    }
  }
}

function codexState(home: string): string | undefined {
  let best = -1;
  let path: string | undefined;
  for (const file of files(home, '.sqlite')) {
    const match = /^state_(\d+)\.sqlite$/.exec(file.slice(home.length + 1));
    if (!match) continue;
    const n = Number(match[1]);
    if (Number.isSafeInteger(n) && n > best) {
      best = n;
      path = file;
    }
  }
  return path;
}

function lastEvent(path: string): string | undefined {
  let fd: number | undefined;
  try {
    const size = statSync(path).size;
    const start = Math.max(0, size - 256 * 1024);
    const buffer = Buffer.alloc(size - start);
    fd = openSync(path, 'r');
    let offset = 0;
    while (offset < buffer.length) {
      const n = readSync(fd, buffer, offset, buffer.length - offset, start + offset);
      if (n === 0) break;
      offset += n;
    }
    let lines = buffer.subarray(0, offset).toString('utf8').split('\n');
    if (start > 0) lines = lines.slice(1);
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const event = record(JSON.parse(lines[i] ?? ''));
        if (event?.type !== 'event_msg') continue;
        const type = record(event.payload)?.type;
        if (type === 'task_started' || type === 'task_complete' || type === 'turn_aborted') {
          return type;
        }
      } catch {
        continue;
      }
    }
    return undefined;
  } catch {
    return 'unreadable';
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* Ignore close failures. */ }
    }
  }
}

export function readLiveWork(o: {
  home: string;
  runtimeDir: string;
  now?: number;
  alive?: (pid: number) => boolean;
}): LiveWork[] {
  const now = o.now ?? Date.now();
  const isAlive = (pid: number): boolean => {
    try { return (o.alive ?? aliveDefault)(pid); } catch { return false; }
  };
  const result: LiveWork[] = [];

  for (const path of files(join(o.home, '.claude', 'sessions'), '.json')) {
    const data = record(parse(path));
    if (!data || data.status !== 'busy' || !isAlive(data.pid as number)) continue;
    const sessionId = str(data.sessionId);
    const project = str(data.cwd);
    if (!sessionId || !project) continue;
    result.push({
      provider: 'claude', sessionId, project,
      title: str(data.name), since: num(data.statusUpdatedAt)
    });
  }

  for (const home of [join(o.home, '.codex'), join(o.home, '.codex-cli')]) {
    const state = codexState(home);
    if (!state) continue;
    const rows = database(state, db => db.prepare(
      'SELECT id, rollout_path, cwd, title FROM threads WHERE updated_at_ms > ? ORDER BY updated_at_ms DESC LIMIT 40'
    ).all(now - 24 * 60 * 60 * 1000));
    for (const raw of rows ?? []) {
      try {
        const row = record(raw);
        const path = str(row?.rollout_path);
        const sessionId = str(row?.id);
        if (!path || !sessionId || now - statSync(path).mtimeMs > 30 * 60 * 1000) continue;
        const event = lastEvent(path);
        if (event === 'unreadable' || event === 'task_complete' || event === 'turn_aborted') continue;
        result.push({
          provider: 'codex', sessionId, project: str(row?.cwd),
          title: str(row?.title), codexHome: home
        });
      } catch {
        continue;
      }
    }
  }

  // The ChatGPT peer acknowledges a job when it takes it and again when it ends; it gives up after 45 minutes.
  const jobs = database(join(o.runtimeDir, 'registry', 'registry.sqlite'), db => db.prepare(
    `SELECT conversation_id AS conversation, min(timestamp) AS since FROM channel_acks
     WHERE timestamp > ? AND json_extract(payload_json, '$.actorId') LIKE 'client-chatgpt-%'
     GROUP BY message_id HAVING max(json_extract(payload_json, '$.state') IN ('answered', 'failed')) = 0`
  ).all(now - 45 * 60 * 1000));
  for (const job of jobs ?? []) {
    const sessionId = str(job.conversation);
    if (sessionId) result.push({ provider: 'chatgpt', sessionId, since: num(job.since) });
  }

  for (const path of files(join(o.runtimeDir, 'live-work'), '.json')) {
    const data = record(parse(path));
    const work = record(data?.work);
    const since = num(work?.since);
    if (!data || !work || !isAlive(data.pid as number) ||
        since === undefined || now - since > 6 * 60 * 60 * 1000) {
      try { rmSync(path, { force: true }); } catch { /* Ignore. */ }
      continue;
    }
    if (['claude', 'codex', 'chatgpt', 'gemini', 'gemini-chat', 'antigravity'].includes(String(work.provider))) {
      result.push(work as unknown as LiveWork);
    }
  }
  return result;
}

export function markWork(runtimeDir: string, work: Omit<LiveWork, 'since'>): () => void {
  const dir = join(runtimeDir, 'live-work');
  const path = join(dir, `${process.pid}-${randomUUID()}.json`);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(path, JSON.stringify({
      pid: process.pid, work: { ...work, since: Date.now() }
    }), { mode: 0o600, flag: 'wx' });
    return () => {
      try { rmSync(path, { force: true }); } catch { /* Ignore. */ }
    };
  } catch {
    return () => {};
  }
}
