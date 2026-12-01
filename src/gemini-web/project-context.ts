import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, readdirSync, readFileSync} from 'node:fs';
import {basename, join, resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {CompanyInstincts} from './company-instincts.js';

export interface ProjectContextPacket {
  projectDir: string;
  name: string;
  branch: string;
  sha: string;
  cached: boolean;
  approxTokens: number;
  packet: string;
}

function safeGit(cwd: string, args: string[]): string {
  try {
    return execFileSync('git', ['-C', cwd, ...args], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']}).trim();
  } catch {
    return '';
  }
}

function readPackageSummary(dir: string): {stack: string; scripts: string[]} {
  const pkgPath = join(dir, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
        name?: string;
        scripts?: Record<string, string>;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const deps = Object.keys({...pkg.dependencies, ...pkg.devDependencies});
      const keyDeps = deps.filter(d => /^(typescript|vitest|vue|react|next|express|playwright|commander|tailwindcss|vite|three)/.test(d)).slice(0, 6);
      const scripts = Object.keys(pkg.scripts ?? {}).filter(s => /^(build|test|dev|lint|typecheck|check)/.test(s)).slice(0, 6);
      return {stack: `Node/TS (${keyDeps.join(', ') || 'std'})`, scripts};
    } catch {
      // ignore malformed package.json
    }
  }
  if (existsSync(join(dir, 'pyproject.toml'))) return {stack: 'Python (pyproject)', scripts: []};
  return {stack: 'Generic repo', scripts: []};
}

function summarizeStructure(dir: string): string[] {
  const ignore = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'runtime', 'coverage', '__pycache__']);
  try {
    const entries = readdirSync(dir, {withFileTypes: true})
      .filter(e => !e.name.startsWith('.') && !ignore.has(e.name))
      .slice(0, 14)
      .map(e => (e.isDirectory() ? `${e.name}/` : e.name));
    const srcDir = join(dir, 'src');
    if (existsSync(srcDir)) {
      const sub = readdirSync(srcDir, {withFileTypes: true})
        .filter(e => !e.name.startsWith('.'))
        .slice(0, 10)
        .map(e => `src/${e.name}${e.isDirectory() ? '/' : ''}`);
      return [...entries.slice(0, 8), ...sub];
    }
    return entries;
  } catch {
    return [];
  }
}

/**
 * Wave 2 — ProjectContextCompiler (<480 tokens, <50ms cached by Git HEAD SHA, 0 LLM calls):
 * Compiles a terse, high-signal onboarding packet for any brand-new AI chat across local projects.
 */
export function compileProjectContext(opts: {
  dir: string;
  runtimeDir: string;
  refresh?: boolean;
}): ProjectContextPacket {
  const projectDir = resolve(opts.dir);
  const name = basename(projectDir) || 'project';
  const branch = safeGit(projectDir, ['rev-parse', '--abbrev-ref', 'HEAD']) || 'nogit';
  const sha = safeGit(projectDir, ['rev-parse', '--short', 'HEAD']) || 'nogit';

  mkdirSync(opts.runtimeDir, {recursive: true, mode: 0o700});
  const db = new DatabaseSync(join(opts.runtimeDir, 'context-cache.sqlite'));
  try {
    db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS context_packets (
        project_dir TEXT PRIMARY KEY,
        sha TEXT NOT NULL,
        branch TEXT NOT NULL,
        packet TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);

    if (!opts.refresh && sha !== 'nogit') {
      const row = db.prepare('SELECT packet, branch FROM context_packets WHERE project_dir=? AND sha=?')
        .get(projectDir, sha) as {packet: string; branch: string} | undefined;
      if (row) {
        return {
          projectDir,
          name,
          branch: row.branch,
          sha,
          cached: true,
          approxTokens: Math.ceil(row.packet.length / 4),
          packet: row.packet,
        };
      }
    }

    const {stack, scripts} = readPackageSummary(projectDir);
    const tree = summarizeStructure(projectDir);
    const commits = safeGit(projectDir, ['log', '-n', '4', '--format=%h %s']).split('\n').filter(Boolean);

    let hints: string[] = [];
    try {
      const instincts = new CompanyInstincts(opts.runtimeDir);
      try {
        hints = instincts.selectHints(name, `${name} ${stack}`, 2).map(h => h.action);
      } finally {
        instincts.close();
      }
    } catch {
      hints = [];
    }

    const lines = [
      `# Project: ${name} (${branch} @ ${sha})`,
      `Path: ${projectDir}`,
      `Stack: ${stack}${scripts.length ? ` | Scripts: ${scripts.join(', ')}` : ''}`,
      tree.length ? `Layout: ${tree.join(', ')}` : '',
      commits.length ? `Recent:\n${commits.map(c => `- ${c.slice(0, 90)}`).join('\n')}` : '',
      hints.length ? `Habits:\n${hints.map(h => `- ${h}`).join('\n')}` : '',
    ].filter(Boolean);

    // Strictly enforce <= 1,800 chars (~450 tokens) onboarding cap.
    const packet = lines.join('\n').slice(0, 1800);
    db.prepare(`
      INSERT INTO context_packets (project_dir, sha, branch, packet, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(project_dir) DO UPDATE SET sha=excluded.sha, branch=excluded.branch, packet=excluded.packet, updated_at=excluded.updated_at
    `).run(projectDir, sha, branch, packet, Date.now());

    return {
      projectDir,
      name,
      branch,
      sha,
      cached: false,
      approxTokens: Math.ceil(packet.length / 4),
      packet,
    };
  } finally {
    db.close();
  }
}
