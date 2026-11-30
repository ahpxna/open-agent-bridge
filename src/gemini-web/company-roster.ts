import {mkdirSync, readFileSync, renameSync, writeFileSync, unlinkSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {homedir} from 'node:os';
import {dirname, join} from 'node:path';
import {meetingRoom, projectRoot} from './meeting-watch.js';

export const BOSS_ROLES = ['claude', 'codex', 'gemini'] as const;
export type BossRole = typeof BOSS_ROLES[number];
type Roles = Partial<Record<BossRole, string>>;
export interface CompanyRoster {default: Roles; projects: Record<string, Roles>}
export const COMPANY_DESK = 'company-desk';
export const companyRuntime = () => dirname(process.env.OAB_GEMINI_STATE ?? join(homedir(), 'AgentBridge/runtime/gemini-web.sqlite'));
export const isBoss = (role: string): role is BossRole => (BOSS_ROLES as readonly string[]).includes(role);
export function normalizeBossId(role: BossRole, id: string): string {
  const clean = id.trim().toLowerCase();
  if (role === 'gemini') {
    if (!/^(?:c_)?[0-9a-f]{16}$/.test(clean)) throw Error('Gemini ID must be c_ followed by 16 hex digits');
    return clean.startsWith('c_') ? clean : 'c_' + clean;
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(clean)) throw Error('Expected a chat session UUID');
  return clean;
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
export function companyBoss(roster: CompanyRoster, project: string, role: BossRole): string | undefined {
  const room = meetingRoom(project), root = room ? dirname(room) : projectRoot(project);
  const id = (Object.hasOwn(roster.projects, root) ? roster.projects[root][role] : undefined) ?? roster.default[role];
  return id === undefined ? undefined : normalizeBossId(role, id);
}
export function setCompanyBoss(role: BossRole, id: string, project?: string, runtime = companyRuntime()): CompanyRoster {
  const roster = readCompany(runtime), value = normalizeBossId(role, id);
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
/** Explicit mentions in a log's message, not in its author or in arbitrary markdown. */
export function bossTags(line: string): BossRole[] {
  const body = /^\s*-\s*\[[^\]]+\]\s*[^:]+:\s*(.*)$/.exec(line)?.[1];
  if (!body) return [];
  // ChatGPT answer excerpts are data rather than new instructions; @chair remains legacy.
  if (/^\s*-\s*\[[^\]]+\]\s*ChatGPT(?:\s*\([^)]*\))?:/i.test(line)) return [];
  return [...new Set([...body.matchAll(/@(claude|codex|gemini)\b/gi)].map(m => m[1].toLowerCase() as BossRole))];
}
