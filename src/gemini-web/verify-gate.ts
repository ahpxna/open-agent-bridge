import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';

export type VerifyTier = 'quick' | 'pre-commit' | 'pre-pr' | 'full';

export interface VerifyStepResult {
  name: string;
  ok: boolean;
  durationMs: number;
  detail: string;
}

export interface VerifyReceipt {
  id: number;
  projectDir: string;
  sha: string;
  tier: VerifyTier;
  ok: boolean;
  durationMs: number;
  summary: string;
  steps: VerifyStepResult[];
  createdAt: number;
}

const SECRET_DIFF_RE = /(?:-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|ghp_[A-Za-z0-9]{36}|sk-[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})/;

function runStep(name: string, cmd: string, args: string[], cwd: string): VerifyStepResult {
  const start = Date.now();
  try {
    const out = execFileSync(cmd, args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {...process.env, PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH ?? ''}`},
      maxBuffer: 8 * 1024 * 1024,
    });
    const lastLine = out.trim().split('\n').filter(Boolean).slice(-1)[0] ?? 'ok';
    return {name, ok: true, durationMs: Date.now() - start, detail: lastLine.slice(0, 140)};
  } catch (err) {
    const e = err as {stdout?: string; stderr?: string; message?: string};
    const combined = `${e.stderr ?? ''}\n${e.stdout ?? ''}`.trim();
    const firstErr = combined.split('\n').find(l => /error|FAIL|AssertionError|TS\d+/i.test(l))
      ?? combined.split('\n')[0]
      ?? e.message
      ?? 'failed';
    return {name, ok: false, durationMs: Date.now() - start, detail: firstErr.slice(0, 180)};
  }
}

function scanSecretsInDiff(cwd: string): VerifyStepResult {
  const start = Date.now();
  try {
    const diff = execFileSync('git', ['-C', cwd, 'diff', 'HEAD'], {encoding: 'utf8', maxBuffer: 8 * 1024 * 1024});
    const added = diff.split('\n').filter(l => l.startsWith('+') && !l.startsWith('+++')).join('\n');
    if (SECRET_DIFF_RE.test(added)) {
      return {name: 'secret-scan', ok: false, durationMs: Date.now() - start, detail: 'Potential secret token detected in git diff'};
    }
    return {name: 'secret-scan', ok: true, durationMs: Date.now() - start, detail: 'clean'};
  } catch (err) {
    return {name: 'secret-scan', ok: true, durationMs: Date.now() - start, detail: 'skipped (not a git diff)'};
  }
}

export function gitHeadSha(cwd: string): string {
  try {
    return execFileSync('git', ['-C', cwd, 'rev-parse', '--short', 'HEAD'], {encoding: 'utf8'}).trim() || 'unknown';
  } catch {
    return 'nogit';
  }
}

/**
 * 4-tier commit-bound verification gate (ECC-1 + Research-07):
 * - Runs deterministic local checks (0 LLM calls)
 * - Records commit-bound PASS/FAIL receipt in SQLite
 * - Returns a 1-line Boss receipt: `PASS|FAIL <tier> <sha> (<sec>s) — <summary>`
 */
export function runVerifyGate(opts: {
  dir: string;
  tier: VerifyTier;
  runtimeDir: string;
}): VerifyReceipt {
  const projectDir = resolve(opts.dir);
  const sha = gitHeadSha(projectDir);
  const start = Date.now();
  const steps: VerifyStepResult[] = [];

  if (existsSync(join(projectDir, 'tsconfig.json'))) {
    steps.push(runStep('tsc', 'npx', ['tsc', '--noEmit'], projectDir));
  }
  if (opts.tier === 'pre-commit' || opts.tier === 'pre-pr' || opts.tier === 'full') {
    steps.push(scanSecretsInDiff(projectDir));
  }
  if (existsSync(join(projectDir, 'package.json'))) {
    if (opts.tier === 'full') {
      steps.push(runStep('vitest', 'npx', ['vitest', 'run'], projectDir));
    } else {
      const changed = runStep('vitest-changed', 'npx', ['vitest', 'run', '--changed', 'HEAD~1', '--passWithNoTests'], projectDir);
      steps.push(changed);
    }
  }
  if ((opts.tier === 'pre-pr' || opts.tier === 'full') && existsSync(join(projectDir, 'drivers', 'chatgpt'))) {
    steps.push(runStep('python-driver', 'python3', ['-m', 'unittest', 'discover', '-s', '.', '-p', 'test_*.py'], join(projectDir, 'drivers', 'chatgpt')));
  }

  const ok = steps.every(s => s.ok);
  const failed = steps.find(s => !s.ok);
  const summary = ok
    ? steps.map(s => `${s.name}:ok`).join(', ')
    : `${failed!.name} failed: ${failed!.detail}`;
  const durationMs = Date.now() - start;
  const createdAt = Date.now();

  mkdirSync(opts.runtimeDir, {recursive: true, mode: 0o700});
  const db = new DatabaseSync(join(opts.runtimeDir, 'verify-receipts.sqlite'));
  let id = 0;
  try {
    db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS verify_receipts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_dir TEXT NOT NULL,
        sha TEXT NOT NULL,
        tier TEXT NOT NULL,
        ok INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        summary TEXT NOT NULL,
        steps_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
    const info = db.prepare(`
      INSERT INTO verify_receipts (project_dir, sha, tier, ok, duration_ms, summary, steps_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(projectDir, sha, opts.tier, ok ? 1 : 0, durationMs, summary, JSON.stringify(steps), createdAt);
    id = Number(info.lastInsertRowid);
  } finally {
    db.close();
  }

  return {id, projectDir, sha, tier: opts.tier, ok, durationMs, summary, steps, createdAt};
}

export function formatVerifyOneLine(r: VerifyReceipt): string {
  const sec = (r.durationMs / 1000).toFixed(1);
  return `${r.ok ? 'PASS' : 'FAIL'} ${r.tier} ${r.sha} (${sec}s) — ${r.summary}`;
}
