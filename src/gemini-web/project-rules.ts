import {existsSync, readdirSync, readFileSync, realpathSync, statSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {basename, join} from 'node:path';
import {homedir} from 'node:os';

/**
 * The user's rules for ONE project, gathered from where Claude and Codex keep them, so
 * all three agents (Claude, Codex, Gemini) work under the same rule set:
 * - project instruction files (CLAUDE.md, .claude/CLAUDE.md, CLAUDE.local.md, AGENTS.md,
 *   AGENTS.override.md, GEMINI.md, .claude/rules/*.md) in the project folder and its
 *   worktree;
 * - the user's per-project rules that Claude saved as feedback memories, for the project
 *   folder and every worktree of it (~/.claude/projects/<escaped path>/memory);
 * - account-wide user rules (~/.claude/CLAUDE.md, ~/.codex/AGENTS.md, ~/.gemini/GEMINI.md)
 *   without the bridge's own managed block.
 * Codex's auto memories mix every project, so they are not included.
 */
export interface ProjectRule {source: string; path: string; sha256: string; content: string;}

const MAX_FILE = 12_000, MAX_TOTAL = 60_000;
const managed = /<!-- argon-team:managed:start -->[\s\S]*?<!-- argon-team:managed:end -->/g;
const escapeForClaude = (path: string) => path.replace(/[^a-zA-Z0-9]/g, '-');
const read = (path: string) => { try { return statSync(path).isFile() ? readFileSync(path, 'utf8') : undefined; } catch { return undefined; } };
const real = (path: string) => { try { return realpathSync(path); } catch { return path; } };

function frontmatterType(text: string): string | undefined {
  const fm = /^---\n([\s\S]*?)\n---/.exec(text)?.[1];
  return fm ? /^\s*type:\s*([\w-]+)/m.exec(fm)?.[1] : undefined;
}

export function collectProjectRules(folder: string, root: string = folder, home = process.env.OAB_RULES_HOME ?? homedir()): ProjectRule[] {
  const found: Array<{source: string; path: string; content: string}> = [];
  const dirs = [...new Set([real(root), real(folder)])];
  for (const dir of dirs) {
    for (const name of ['CLAUDE.md', '.claude/CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', 'AGENTS.override.md', 'GEMINI.md']) {
      const content = read(join(dir, name));
      if (content?.trim()) found.push({source: 'project instructions', path: join(dir, name), content});
    }
    const rulesDir = join(dir, '.claude', 'rules');
    if (existsSync(rulesDir)) for (const f of readdirSync(rulesDir).filter(f => f.endsWith('.md')).sort()) {
      const content = read(join(rulesDir, f));
      if (content?.trim()) found.push({source: 'project rules', path: join(rulesDir, f), content});
    }
  }
  // Claude's per-project memory folders: the project itself and all its worktrees.
  const projects = join(home, '.claude', 'projects');
  const keys = dirs.map(escapeForClaude);
  if (existsSync(projects)) for (const d of readdirSync(projects).sort()) {
    if (!keys.some(k => d === k || d.startsWith(k + '--claude-worktrees-'))) continue;
    const memory = join(projects, d, 'memory');
    if (!existsSync(memory)) continue;
    for (const f of readdirSync(memory).filter(f => f.endsWith('.md') && f !== 'MEMORY.md').sort()) {
      const content = read(join(memory, f));
      if (content && frontmatterType(content) === 'feedback') found.push({source: 'user rule saved by Claude for this project', path: join(memory, f), content});
    }
  }
  for (const [source, path] of [['account rules (Claude)', join(home, '.claude', 'CLAUDE.md')], ['account rules (Codex)', join(home, '.codex', 'AGENTS.md')], ['account rules (Gemini)', join(home, '.gemini', 'GEMINI.md')]]) {
    const content = read(path)?.replace(managed, '').trim();
    if (content) found.push({source, path, content});
  }
  // Same rule text saved in several places (e.g. one memory per worktree) is sent once.
  const seen = new Set<string>(), rules: ProjectRule[] = [];
  let total = 0;
  for (const r of found) {
    const sha256 = createHash('sha256').update(r.content).digest('hex');
    // Compare the rule text itself (memory front matter differs per copy).
    const body = r.content.replace(/^---\n[\s\S]*?\n---\n?/, '').replace(/\s+/g, ' ').trim();
    if (seen.has(body)) continue;
    seen.add(body);
    let content = r.content.length > MAX_FILE ? r.content.slice(0, MAX_FILE) + `\n[truncated: ${basename(r.path)} is longer]` : r.content;
    if (total + content.length > MAX_TOTAL) content = `[omitted to stay within the rules budget: ${r.path}]`;
    total += content.length;
    rules.push({source: r.source, path: r.path, sha256, content});
  }
  return rules;
}
