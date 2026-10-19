import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, rmdirSync, unlinkSync, utimesSync, writeFileSync, type Stats} from 'node:fs';
import {homedir} from 'node:os';
import {basename, dirname, isAbsolute, join, relative, resolve, sep} from 'node:path';
import {fileURLToPath} from 'node:url';

/**
 * Repo reviews (claude:repo) never run in the user's repository itself. They run in a
 * filtered copy of it under ~/AgentBridge/context-exports, without secret files, and a
 * PreToolUse hook denies every Read/Grep/Glob that leaves that copy (absolute paths,
 * "..", "~", symlinks).
 */
export const MIRRORS_ROOT = join(homedir(), 'AgentBridge', 'context-exports', '.review-mirrors');
export const DEFAULT_GUARD_HOOK = fileURLToPath(new URL('./review-guard-hook.js', import.meta.url));
const MAX_FILE_BYTES = 5 * 1024 * 1024, MAX_FILES = 20_000;

const SECRET = [
  /(^|\/)\.env(\.[^/]*)?$/i, /(^|\/)\.envrc$/i,
  /(^|\/)\.?secrets?(\/|$)/i, /(^|\/)backups?(\/|$)/i,
  /\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk|gpg)$/i,
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /(^|\/)\.(npmrc|netrc|pgpass|pypirc|git-credentials)$/i,
  /(^|\/)\.(ssh|aws|gnupg|docker)(\/|$)/i,
  /(^|\/)[^/]*(cookie|token|credential|secret|password|passwd)[^/]*\.(json|txt|ya?ml|ini|cfg|conf|env|db|sqlite3?|csv|pickle|pkl|bin)$/i,
  /(^|\/)cookies?(\.[^/]*)?$/i, /(^|\/)(auth|storage[-_]?state)\.json$/i,
];
/** Not secret, but must not reach the reviewer: repo-level Claude settings could add hooks. */
const SKIP = [/(^|\/)\.claude\/settings(\.local)?\.json$/i];
export const isSecretPath = (rel: string) => SECRET.some(r => r.test(rel.split(sep).join('/')));
const skipped = (rel: string) => isSecretPath(rel) || SKIP.some(r => r.test(rel)) || rel.split('/').includes('..');

export function mirrorPath(repo: string, root = MIRRORS_ROOT): string {
  return join(root, `${basename(repo).replace(/[^\w.-]/g, '_')}-${createHash('sha256').update(repo).digest('hex').slice(0, 10)}`);
}
const HEAVY = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', 'dist', 'build', '.next', '.cache']);
function listFiles(repo: string): string[] {
  try {
    return execFileSync('git', ['-C', repo, 'ls-files', '-co', '--exclude-standard', '-z'],
      {encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000}).split('\0').filter(Boolean);
  } catch {
    const out: string[] = [];
    const walk = (rel: string) => {
      for (const e of readdirSync(join(repo, rel), {withFileTypes: true})) {
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory() && !HEAVY.has(e.name)) walk(r);
        else if (e.isFile()) out.push(r);
        if (out.length > MAX_FILES) return;
      }
    };
    walk('');
    return out;
  }
}

/** Bring the repo's filtered copy up to date: copy new/changed files, delete the rest. */
export function syncReviewMirror(repo: string, root = MIRRORS_ROOT): {mirror: string; files: number; skipped: number} {
  const mirror = mirrorPath(repo, root);
  mkdirSync(mirror, {recursive: true, mode: 0o700});
  const want = new Map<string, Stats>();let skip = 0;
  for (const rel of listFiles(repo)) {
    if (skipped(rel)) { skip++; continue; }
    let st: Stats; try { st = lstatSync(join(repo, rel)); } catch { continue; }
    if (!st.isFile() || st.size > MAX_FILE_BYTES) { skip++; continue; }      // symlinks, folders, huge files
    want.set(rel, st);
  }
  if (want.size > MAX_FILES) throw Object.assign(new Error(`Repository has more than ${MAX_FILES} files to review`), {code: 'repo_too_large'});
  const prune = (rel: string): boolean => {                                  // true when the folder is now empty
    let left = 0;
    for (const e of readdirSync(join(mirror, rel), {withFileTypes: true})) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory() && !e.isSymbolicLink()) { if (prune(r)) rmdirSync(join(mirror, r)); else left++; }
      else if (!e.isFile() || !want.has(r)) unlinkSync(join(mirror, r));
      else left++;
    }
    return left === 0;
  };
  prune('');
  for (const [rel, st] of want) {
    const dst = join(mirror, rel);
    try { const d = lstatSync(dst); if (d.isFile() && d.size === st.size && Math.floor(d.mtimeMs) === Math.floor(st.mtimeMs)) continue; } catch { /* new file */ }
    let fd: number; try { fd = openSync(join(repo, rel), constants.O_RDONLY | constants.O_NOFOLLOW); } catch { continue; }
    try {
      const now = fstatSync(fd); if (!now.isFile() || now.size > MAX_FILE_BYTES) continue;
      mkdirSync(dirname(dst), {recursive: true, mode: 0o700});
      writeFileSync(dst, readFileSync(fd), {mode: 0o600});
      utimesSync(dst, now.atime, now.mtime);
    } finally { closeSync(fd); }
  }
  return {mirror, files: want.size, skipped: skip};
}

/** Path with every existing ancestor resolved through symlinks. */
function realish(p: string): string {
  const rest: string[] = [];let cur = p;
  for (;;) {
    try { return join(realpathSync(cur), ...rest.reverse()); } catch {
      const up = dirname(cur); if (up === cur) return p;
      rest.push(basename(cur)); cur = up;
    }
  }
}
/** The hook's decision for one Read/Grep/Glob call. */
export function guardDecision(event: {tool_name?: string; tool_input?: Record<string, unknown>; cwd?: string}, root: string, origin?: string): {deny: false} | {deny: true; reason: string} {
  const base = realpathSync(root), input = event.tool_input ?? {};
  const candidates: string[] = [];
  for (const k of ['file_path', 'path', 'notebook_path']) if (typeof input[k] === 'string' && input[k]) candidates.push(input[k] as string);
  // Glob's pattern and Grep's glob filter are paths too (Grep's own pattern is a regex).
  const glob = event.tool_name === 'Glob' ? input.pattern : event.tool_name === 'Grep' ? input.glob : undefined;
  if (typeof glob === 'string' && /^~|^\/|(^|\/)\.\.(\/|$)/.test(glob)) candidates.push(glob.split(/[*?[{]/)[0] || '/');
  for (const c of candidates) {
    const abs = c.startsWith('~') ? join(homedir(), c.slice(1)) : resolve(event.cwd ?? base, c);
    const real = realish(abs), inside = real === base || real.startsWith(base + sep);
    if (!inside) return {deny: true, reason: `Outside the review folder. Reviews run in ${base}${origin ? `, a filtered copy of ${origin}: use the same relative path inside it` : ''}.`};
    const rel = relative(base, real);
    if (rel && !isAbsolute(rel) && isSecretPath(rel)) return {deny: true, reason: 'Secret files (.env, keys, credentials) are not available to reviews.'};
  }
  return {deny: false};
}

/** --settings JSON that installs the guard hook for one review folder. */
export function guardSettings(root: string, origin: string, hook = DEFAULT_GUARD_HOOK, node = process.execPath): string {
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  return JSON.stringify({hooks: {PreToolUse: [{matcher: 'Read|Grep|Glob', hooks: [{type: 'command', command: [node, hook, root, origin].map(q).join(' ')}]}]}});
}
