import type {CodexTwin} from './codex-twins.js';

export const BOSS_ROLES = ['claude', 'codex', 'codex-cli', 'gemini'] as const;
export type BossRole = typeof BOSS_ROLES[number];

export const BOSS_ROLE_ALIASES = ['claude', 'codex', 'codex-desktop', 'codex-cli', 'gemini'] as const;
export type BossRoleAlias = typeof BOSS_ROLE_ALIASES[number];

export const isBoss = (role: string): role is BossRole => (BOSS_ROLES as readonly string[]).includes(role);

/** Normalizes external CLI/MCP/API/parser role aliases to canonical BossRole. */
export function normalizeBossRole(raw: string): BossRole | undefined {
  const clean = raw.trim().toLowerCase();
  if (clean === 'codex-desktop') return 'codex';
  return isBoss(clean) ? clean : undefined;
}

export function bossDisplayName(role: BossRole): string {
  switch (role) {
    case 'claude': return 'Claude';
    case 'codex': return 'Codex Desktop';
    case 'codex-cli': return 'Codex CLI';
    case 'gemini': return 'Gemini';
  }
}

export function bossRoleToCodexTwin(role: BossRole): CodexTwin | undefined {
  if (role === 'codex') return 'desktop';
  if (role === 'codex-cli') return 'cli';
  return undefined;
}

export function codexTwinToBossRole(twin: CodexTwin): 'codex' | 'codex-cli' {
  return twin === 'cli' ? 'codex-cli' : 'codex';
}
