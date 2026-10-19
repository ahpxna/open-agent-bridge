import {closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, statSync, writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {homedir} from 'node:os';
import {basename, dirname, join} from 'node:path';
import {repositoryRoot} from '../gemini-web/session-router.js';

/**
 * The user's existing Claude Code chats, grouped by git repository, so a repo review
 * can run with the context of a chat that already knows that repo. Sessions come from
 * ~/.claude/projects/<escaped folder>/<session id>.jsonl (each line records its cwd).
 * The first use per repo PINS the most recently active session; later uses keep it.
 */
export interface RepoSession {sessionId: string; cwd: string; lastActivity: number; path: string;}
export interface RepoInfo {folder: string; remotes: string[]; sessions: number; lastActivity: string; pinnedSession?: string;}

const real = (p: string) => { try { return realpathSync(p); } catch { return p; } };
const repoOf = (cwd: string) => (existsSync(cwd) ? repositoryRoot(cwd) : undefined) ?? real(cwd);

/** Context size of a chat: the last recorded turn's input + cache tokens (reads only the
 * tail of the transcript). Forking a chat re-reads this much on every call. */
export function contextTokens(path: string): number {
  const size = statSync(path).size, len = Math.min(size, 1024 * 1024), fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n').reverse();
    for (const line of lines) {
      const m = /"usage":\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/.exec(line);
      if (!m) continue;
      const n = (k: string) => Number(new RegExp(`"${k}":(\\d+)`).exec(m[1])?.[1] ?? 0);
      const total = n('input_tokens') + n('cache_read_input_tokens') + n('cache_creation_input_tokens');
      if (total > 0) return total;
    }
  } finally { closeSync(fd); }
  return Math.ceil(size / 4);   // no usage recorded: rough size-based estimate
}
/** First recorded cwd in a transcript (reads only the head of the file). */
function transcriptCwd(path: string): string | undefined {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(256 * 1024);
    const n = readSync(fd, buf, 0, buf.length, 0);
    for (const line of buf.subarray(0, n).toString('utf8').split('\n')) {
      const m = /"cwd":"((?:[^"\\]|\\.)*)"/.exec(line);
      if (m) return JSON.parse(`"${m[1]}"`);
    }
  } finally { closeSync(fd); }
  return undefined;
}

/**
 * The bridge's own review chat per repository ("AppOS repo review"): a fresh, read-only
 * Claude session started in the repo folder on the first review and resumed afterwards,
 * so it builds up knowledge of that repo without loading the user's long chats.
 */
export class ReviewSessions {
  constructor(private home = homedir(), private file = join(homedir(), 'AgentBridge', 'runtime', 'repo-review-sessions.json')) {}
  private read(): Record<string, string> { try { return JSON.parse(readFileSync(this.file, 'utf8')); } catch { return {}; } }
  repoOf(folder: string): string { return repoOf(folder); }
  transcript(repo: string, id: string): string { return join(this.home, '.claude', 'projects', repo.replace(/[^a-zA-Z0-9]/g, '-'), id + '.jsonl'); }
  get(repo: string): string | undefined { return this.read()[repo]; }
  set(repo: string, id: string): void {
    const all = this.read(); all[repo] = id;
    mkdirSync(dirname(this.file), {recursive: true, mode: 0o700});
    const tmp = `${this.file}.${process.pid}.tmp`; writeFileSync(tmp, JSON.stringify(all, null, 2), {mode: 0o600}); renameSync(tmp, this.file);
  }
}
export class RepoSessions {
  constructor(private home = homedir(), private pinFile = join(homedir(), 'AgentBridge', 'runtime', 'repo-sessions.json')) {}
  private pins(): Record<string, string> { try { return JSON.parse(readFileSync(this.pinFile, 'utf8')); } catch { return {}; } }
  private savePins(p: Record<string, string>) {
    mkdirSync(dirname(this.pinFile), {recursive: true, mode: 0o700});
    const tmp = `${this.pinFile}.${process.pid}.tmp`; writeFileSync(tmp, JSON.stringify(p, null, 2), {mode: 0o600}); renameSync(tmp, this.pinFile);
  }
  /** All sessions whose cwd still exists, keyed by repository root. */
  all(): Map<string, RepoSession[]> {
    const root = join(this.home, '.claude', 'projects'), out = new Map<string, RepoSession[]>();
    if (!existsSync(root)) return out;
    for (const dir of readdirSync(root)) {
      let files: string[]; try { files = readdirSync(join(root, dir)).filter(f => f.endsWith('.jsonl')); } catch { continue; }
      for (const f of files) {
        const path = join(root, dir, f);
        let cwd: string | undefined; try { cwd = transcriptCwd(path); } catch { continue; }
        if (!cwd || !existsSync(cwd)) continue;
        const repo = repoOf(cwd);
        const list = out.get(repo) ?? [];
        list.push({sessionId: basename(f, '.jsonl'), cwd, lastActivity: statSync(path).mtimeMs, path});
        out.set(repo, list);
      }
    }
    for (const list of out.values()) list.sort((a, b) => b.lastActivity - a.lastActivity);
    return out;
  }
  /** The pinned (or, first time, most recently active) session for the repo of `folder`. */
  resolve(folder: string): RepoSession & {repo: string; pinned: boolean} {
    const repo = repoOf(folder), sessions = this.all().get(repo) ?? [];
    if (!sessions.length) throw Object.assign(new Error(`No Claude Code chat exists for ${repo}`), {code: 'no_session'});
    const pins = this.pins(), pinned = sessions.find(s => s.sessionId === pins[repo]);
    if (pinned) return {...pinned, repo, pinned: true};
    pins[repo] = sessions[0].sessionId; this.savePins(pins);
    return {...sessions[0], repo, pinned: false};
  }
  list(): RepoInfo[] {
    const pins = this.pins();
    return [...this.all()].map(([folder, sessions]) => {
      let remotes: string[] = [];
      try { remotes = [...new Set(execFileSync('git', ['-C', folder, 'remote', '-v'], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000})
        .split('\n').map(l => l.split(/\s+/)[1]).filter(Boolean))]; } catch { /* not a git repo */ }
      return {folder, remotes, sessions: sessions.length, lastActivity: new Date(sessions[0].lastActivity).toISOString(), pinnedSession: pins[folder]};
    }).sort((a, b) => b.lastActivity.localeCompare(a.lastActivity));
  }
}
