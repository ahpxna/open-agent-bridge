import {mkdirSync, readFileSync, renameSync, writeFileSync, unlinkSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {homedir} from 'node:os';
import {dirname, join} from 'node:path';
import {meetingRoom, projectRoot} from './meeting-watch.js';
import {
  BOSS_ROLES, BOSS_ROLE_ALIASES, bossDisplayName, bossRoleToCodexTwin, codexTwinToBossRole,
  isBoss, normalizeBossRole, type BossRole, type BossRoleAlias,
} from './boss-roles.js';
import {resolveCodexThreadOrigin} from './session-router.js';
import type {CodexTwin} from './codex-twins.js';

export {BOSS_ROLES, BOSS_ROLE_ALIASES, bossDisplayName, isBoss, normalizeBossRole, type BossRole, type BossRoleAlias};
type Roles = Partial<Record<BossRole, string>>;
export interface CompanyRoster {default: Roles; projects: Record<string, Roles>}
export const COMPANY_DESK = 'company-desk';
export const companyRuntime = () => dirname(process.env.OAB_GEMINI_STATE ?? join(homedir(), 'AgentBridge/runtime/gemini-web.sqlite'));
export function normalizeBossId(role: BossRole, id: string): string {
  const clean = id.trim().toLowerCase();
  if (role === 'gemini') {
    if (!/^(?:c_)?[0-9a-f]{16}$/.test(clean)) throw Error('Gemini ID must be c_ followed by 16 hex digits');
    return clean.startsWith('c_') ? clean : 'c_' + clean;
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(clean)) throw Error('Expected a chat session UUID');
  return clean;
}

export type LegacyBossBindingResolution =
  | {status: 'ok'; role: BossRole; id: string; twin?: CodexTwin; home?: string}
  | {status: 'mismatch'; role: BossRole; id: string; suggestedRole: 'codex' | 'codex-cli'; twin: CodexTwin; home: string; reason: string}
  | {status: 'ambiguous'; role: BossRole; id: string; homes: string[]; reason: string}
  | {status: 'unresolved'; role: BossRole; id: string; reason: string};

/** Read-only fail-closed resolver for legacy company.json/company-state.json bindings (Part A.6).
 *  Never mutates config files; reports mismatch with suggestedRole when a legacy `codex` ID belongs to CLI. */
export function resolveLegacyBossBinding(
  role: BossRole,
  id: string,
  opts: {env?: NodeJS.ProcessEnv; desktopHome?: string; cliHome?: string} = {},
): LegacyBossBindingResolution {
  const normalized = normalizeBossId(role, id);
  const expectedTwin = bossRoleToCodexTwin(role);
  if (!expectedTwin) return {status: 'ok', role, id: normalized};
  const origin = resolveCodexThreadOrigin(normalized, opts);
  if (origin.status === 'resolved') {
    if (origin.twin === expectedTwin) {
      return {status: 'ok', role, id: normalized, twin: origin.twin, home: origin.home};
    }
    const suggestedRole = codexTwinToBossRole(origin.twin);
    return {
      status: 'mismatch',
      role,
      id: normalized,
      suggestedRole,
      twin: origin.twin,
      home: origin.home,
      reason: `Binding ${role} (${normalized}) belongs to ${origin.twin} home (${origin.home}); rebind explicitly to ${suggestedRole}`,
    };
  }
  if (origin.status === 'ambiguous') {
    return {status: 'ambiguous', role, id: normalized, homes: origin.homes, reason: origin.reason};
  }
  return {status: 'unresolved', role, id: normalized, reason: origin.reason};
}
export function readCompany(runtime = companyRuntime()): CompanyRoster {
  try {
    const raw = JSON.parse(readFileSync(join(runtime, 'company.json'), 'utf8')) as CompanyRoster;
    if (!raw.default || !raw.projects || Array.isArray(raw.default) || Array.isArray(raw.projects)) throw Error('Invalid company roster');
    return raw;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {default: {}, projects: {}};
    throw err;
  }
}
function requireBossRole(raw: BossRoleAlias): BossRole {
  const role = normalizeBossRole(raw);
  if (!role) throw Error(`Unknown boss role: ${raw}`);
  return role;
}

/** A configured UUID alone does not establish the Codex twin. Hold on any
 *  unresolved, mismatched or ambiguous origin; never substitute another role. */
function verifiedBossId(role: BossRole, id: string): string {
  const binding = resolveLegacyBossBinding(role, id);
  if (binding.status !== 'ok') throw Error(`Company boss binding held: ${binding.reason}`);
  return binding.id;
}

export function companyBoss(roster: CompanyRoster, project: string, alias: BossRoleAlias): string | undefined {
  const role = requireBossRole(alias);
  const room = meetingRoom(project), root = room ? dirname(room) : projectRoot(project);
  const id = (Object.hasOwn(roster.projects, root) ? roster.projects[root][role] : undefined) ?? roster.default[role];
  return id === undefined ? undefined : verifiedBossId(role, id);
}
export function setCompanyBoss(alias: BossRoleAlias, id: string, project?: string, runtime = companyRuntime()): CompanyRoster {
  const role = requireBossRole(alias);
  const value = verifiedBossId(role, id), roster = readCompany(runtime);
  if (project) {
    const room = meetingRoom(project);
    const key = room ? dirname(room) : projectRoot(project);
    roster.projects[key] = {...(Object.hasOwn(roster.projects, key) ? roster.projects[key] : {}), [role]: value};
  } else roster.default[role] = value;
  mkdirSync(runtime, {recursive: true, mode: 0o700});
  const file = join(runtime, 'company.json'), tmp = file + '.' + randomUUID() + '.tmp';
  try {writeFileSync(tmp, JSON.stringify(roster, null, 2) + '\n', {mode: 0o600, flag: 'wx'}); renameSync(tmp, file);}
  finally {try {unlinkSync(tmp);} catch {/* already renamed */}}
  return roster;
}
// Match complete role tokens, longest first; a hyphenated unknown role must
// not be treated as its shorter valid prefix.
const bossTagPattern = new RegExp(
  String.raw`(?<![\p{L}\p{N}\p{M}_@-])@(${[...BOSS_ROLE_ALIASES].sort((a, b) => b.length - a.length).join('|')})(?![\p{L}\p{N}\p{M}_@-])`,
  'giu',
);

/** Explicit mentions in a log's message, not in its author or in arbitrary markdown. */
export function bossTags(line: string): BossRole[] {
  const body = /^\s*-\s*\[[^\]]+\]\s*[^:]+:\s*(.*)$/.exec(line)?.[1];
  if (!body) return [];
  // ChatGPT answer excerpts are data rather than new instructions; @chair remains legacy.
  if (/^\s*-\s*\[[^\]]+\]\s*ChatGPT(?:\s*\([^)]*\))?:/i.test(line)) return [];
  const roles = new Set<BossRole>();
  for (const match of body.matchAll(bossTagPattern)) {
    const role = normalizeBossRole(match[1]);
    if (role) roles.add(role);
  }
  return [...roles];
}
