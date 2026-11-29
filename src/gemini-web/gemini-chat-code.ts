import {execFileSync} from 'node:child_process';
import {copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';

export const MAX_CODE_FILES = 2000;
export const MAX_CODE_BYTES = 50 * 1024 * 1024;

const GITHUB_URL_RE = /^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+(?:\/.*)?$/;

const BLOCKED_SEGMENTS = new Set(['runtime', 'node_modules', '.git']);

export function isGithubRepoUrl(raw: string): boolean {
  return GITHUB_URL_RE.test(raw.trim());
}

/** Returns true if a repo-relative path must never be uploaded to Gemini chat. */
export function isBlockedCodePath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = norm.split('/');
  if (parts.some(p => BLOCKED_SEGMENTS.has(p))) return true;
  const base = (parts[parts.length - 1] ?? '').toLowerCase();
  if (base.startsWith('.env')) return true;
  if (base.endsWith('.pem')) return true;
  if (base.includes('secret') || base.includes('token')) return true;
  if (/^auth.*\.json$/i.test(base)) return true;
  return false;
}

export interface SanitizedCodeCopy {
  dir: string;
  files: number;
  bytes: number;
  cleanup: () => void;
}

/**
 * Builds a sanitized temporary copy of a git repository's tracked files (`git ls-files`),
 * stripping secrets, auth files, runtime/, node_modules/, and .git/, and enforcing
 * the <=2000 files and <=50 MB safety caps.
 */
export function buildSanitizedCodeCopy(folder: string): SanitizedCodeCopy {
  const root = resolve(folder);
  const raw = execFileSync('git', ['-C', root, 'ls-files', '-z'], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const tracked = raw.split('\0').filter(Boolean);
  const allowed = tracked.filter(rel => !isBlockedCodePath(rel));
  if (allowed.length === 0) throw new Error('No uploadable tracked files found in ' + root);
  if (allowed.length > MAX_CODE_FILES) {
    throw new Error(`Code upload exceeds ${MAX_CODE_FILES} files (${allowed.length} tracked files)`);
  }

  let totalBytes = 0;
  const entries: Array<{rel: string; src: string; size: number}> = [];
  for (const rel of allowed) {
    const src = join(root, rel);
    let st;
    try {
      st = statSync(src);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    totalBytes += st.size;
    if (totalBytes > MAX_CODE_BYTES) {
      throw new Error(`Code upload exceeds ${Math.round(MAX_CODE_BYTES / (1024 * 1024))} MB cap`);
    }
    entries.push({rel, src, size: st.size});
  }

  const dir = mkdtempSync(join(tmpdir(), 'oab-gem-code-'));
  for (const {rel, src} of entries) {
    const dest = join(dir, rel);
    mkdirSync(dirname(dest), {recursive: true, mode: 0o700});
    copyFileSync(src, dest);
  }
  return {
    dir,
    files: entries.length,
    bytes: totalBytes,
    cleanup: () => rmSync(dir, {recursive: true, force: true}),
  };
}
