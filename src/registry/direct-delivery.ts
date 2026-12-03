import {createHash} from 'node:crypto';
import {existsSync, realpathSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {CompanyRouter} from '../gemini-web/company-router.js';
import {classifyRegistrationBossRole} from '../gemini-web/session-router.js';
import type {BossRole} from '../gemini-web/boss-roles.js';
import type {RegistryEntry} from '../types/messages.js';

export interface DirectDeliveryBinding {
  targetAgentId: string;
  identity: string;
  projectHash: string;
  provider: 'claude' | 'codex';
  sessionId: string;
  role: BossRole;
  codexTwin?: 'desktop' | 'cli';
  codexHomeHash?: string;
}

export type DirectDeliveryBindingResult =
  | {ok: true; binding: DirectDeliveryBinding}
  | {ok: false; code: string};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BRIDGE_CLIENT_VERSIONS = new Set(['app-server-bridge', 'acp-bridge', 'opencode-plugin-bridge']);
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

export function canonicalPathHash(path: string): string {
  const absolute = resolve(path);
  let canonical = absolute;
  try {
    if (existsSync(absolute)) canonical = realpathSync(absolute);
  } catch {
    // Keep the resolved path; both sides still have to produce the same exact value.
  }
  return hash(canonical);
}

export function isChatGPTWorker(entry: RegistryEntry | undefined): entry is RegistryEntry {
  return Boolean(entry && entry.entryType === 'client' && entry.agentId.startsWith('client-chatgpt-') &&
    entry.clientInfo?.clientName === 'chatgpt' && entry.clientInfo.clientVersion === 'background-web' && entry.healthy);
}

export function bindDirectDeliveryTarget(
  target: RegistryEntry | undefined,
  worker: RegistryEntry | undefined,
): DirectDeliveryBindingResult {
  if (!isChatGPTWorker(worker)) return {ok: false, code: 'CHATGPT_WORKER_UNAVAILABLE'};
  if (!target) return {ok: false, code: 'DESTINATION_UNKNOWN'};
  if (!target.healthy) return {ok: false, code: 'DESTINATION_OFFLINE'};
  if (target.entryType !== 'client' || target.agentId === 'client-dashboard-ui' ||
      BRIDGE_CLIENT_VERSIONS.has(target.clientInfo?.clientVersion ?? '') ||
      (target.card?.skills?.length ?? 0) !== 0) {
    return {ok: false, code: 'DESTINATION_INCOMPATIBLE'};
  }
  const context = target.sessionContext;
  if (!context || !UUID.test(context.sessionId) || (context.provider !== 'claude' && context.provider !== 'codex')) {
    return {ok: false, code: 'DESTINATION_SESSION_UNRESOLVED'};
  }
  const identity = worker.identity ?? 'global';
  if ((target.identity ?? 'global') !== identity) return {ok: false, code: 'DESTINATION_IDENTITY_MISMATCH'};
  if (!target.projectPath || !worker.projectPath ||
      canonicalPathHash(target.projectPath) !== canonicalPathHash(worker.projectPath)) {
    return {ok: false, code: 'DESTINATION_PROJECT_MISMATCH'};
  }

  const classification = classifyRegistrationBossRole(target);
  if (!classification.ok) return {ok: false, code: 'DESTINATION_SESSION_UNRESOLVED'};
  if (context.provider === 'codex') {
    if ((classification.role !== 'codex' && classification.role !== 'codex-cli') ||
        !context.codexTwin || !context.codexHome || !classification.twin || !classification.home) {
      return {ok: false, code: 'DESTINATION_CODEX_TWIN_UNRESOLVED'};
    }
    return {ok: true, binding: {
      targetAgentId: target.agentId,
      identity,
      projectHash: canonicalPathHash(target.projectPath),
      provider: 'codex',
      sessionId: context.sessionId,
      role: classification.role,
      codexTwin: classification.twin,
      codexHomeHash: canonicalPathHash(classification.home),
    }};
  }
  if (classification.role !== 'claude') return {ok: false, code: 'DESTINATION_SESSION_UNRESOLVED'};
  return {ok: true, binding: {
    targetAgentId: target.agentId,
    identity,
    projectHash: canonicalPathHash(target.projectPath),
    provider: 'claude',
    sessionId: context.sessionId,
    role: classification.role,
  }};
}

export function isDirectDeliveryBinding(value: unknown): value is DirectDeliveryBinding {
  if (!value || typeof value !== 'object') return false;
  const binding = value as Partial<DirectDeliveryBinding>;
  if (typeof binding.targetAgentId !== 'string' || !binding.targetAgentId ||
      typeof binding.identity !== 'string' || !binding.identity || typeof binding.projectHash !== 'string' ||
      !/^[a-f0-9]{64}$/.test(binding.projectHash) ||
      (binding.provider !== 'claude' && binding.provider !== 'codex') ||
      typeof binding.sessionId !== 'string' || !UUID.test(binding.sessionId) ||
      !['claude', 'codex', 'codex-cli'].includes(binding.role ?? '')) return false;
  if (binding.provider === 'codex') {
    return (binding.role === 'codex' || binding.role === 'codex-cli') &&
      (binding.codexTwin === 'desktop' || binding.codexTwin === 'cli') &&
      typeof binding.codexHomeHash === 'string' && /^[a-f0-9]{64}$/.test(binding.codexHomeHash);
  }
  return binding.codexTwin === undefined && binding.codexHomeHash === undefined && binding.role === 'claude';
}

export function matchesDirectDeliveryBinding(
  target: RegistryEntry | undefined,
  worker: RegistryEntry | undefined,
  expected: DirectDeliveryBinding,
): boolean {
  if (!isDirectDeliveryBinding(expected)) return false;
  const current = bindDirectDeliveryTarget(target, worker);
  if (!current.ok) return false;
  const actual = current.binding;
  return actual.targetAgentId === expected.targetAgentId &&
    actual.identity === expected.identity &&
    actual.projectHash === expected.projectHash &&
    actual.provider === expected.provider &&
    actual.sessionId === expected.sessionId &&
    actual.role === expected.role &&
    actual.codexTwin === expected.codexTwin &&
    actual.codexHomeHash === expected.codexHomeHash;
}

export function directDeliveryResting(binding: DirectDeliveryBinding, runtimeDir: string): boolean {
  if (!existsSync(join(runtimeDir, 'company-state.json'))) return false;
  return new CompanyRouter(runtimeDir).readState().resting.includes(binding.role);
}

export function directDeliveryIds(workerAgentId: string, conversationId: string, messageId: string): {
  conversationId: string;
  messageId: string;
} {
  const key = hash(JSON.stringify([workerAgentId, conversationId, messageId]));
  return {conversationId: 'gpt-direct-' + key.slice(0, 40), messageId: 'chatgpt-direct-' + key};
}
