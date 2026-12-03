import {mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, describe, expect, it} from 'vitest';
import {
  bindDirectDeliveryTarget,
  directDeliveryIds,
  directDeliveryResting,
  matchesDirectDeliveryBinding,
} from '../registry/direct-delivery.js';
import type {RegistryEntry} from '../types/messages.js';

let root = '';
const ENV_KEYS = ['HOME', 'CODEX_HOME', 'OAB_CODEX_CLI_HOME'] as const;
let priorEnv: Record<(typeof ENV_KEYS)[number], string | undefined> | undefined;

afterEach(() => {
  if (priorEnv) {
    for (const key of ENV_KEYS) {
      const value = priorEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    priorEnv = undefined;
  }
  if (root) rmSync(root, {recursive: true, force: true});
  root = '';
});

describe('ChatGPT direct delivery binding', () => {
  it('delivers only to the same exact project, identity, session and Codex twin, and respects resting', () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'direct-delivery-')));
    priorEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]])) as typeof priorEnv;
    const desktopHome = join(root, '.codex');
    const cliHome = join(root, '.codex-cli');
    const project = join(root, 'project');
    const otherProject = join(root, 'other-project');
    const runtime = join(root, 'runtime');
    for (const path of [desktopHome, cliHome, project, otherProject, runtime]) mkdirSync(path, {recursive: true});
    process.env.HOME = root;
    process.env.CODEX_HOME = desktopHome;
    process.env.OAB_CODEX_CLI_HOME = cliHome;

    const worker = {
      agentId: 'client-chatgpt-project',
      entryType: 'client',
      identity: 'research',
      projectPath: realpathSync(project),
      clientInfo: {clientName: 'chatgpt', clientVersion: 'background-web'},
      healthy: true,
    } as unknown as RegistryEntry;
    const target = {
      agentId: 'codex-exact-target',
      entryType: 'client',
      identity: 'research',
      projectPath: realpathSync(project),
      sessionContext: {
        provider: 'codex',
        sessionId: '22222222-2222-4222-8222-222222222222',
        codexTwin: 'desktop',
        codexHome: realpathSync(desktopHome),
      },
      clientInfo: {clientName: 'codex', clientVersion: 'desktop'},
      card: {skills: []},
      healthy: true,
    } as unknown as RegistryEntry;

    const bound = bindDirectDeliveryTarget(target, worker);
    expect(bound.ok).toBe(true);
    if (!bound.ok) return;
    expect(matchesDirectDeliveryBinding(target, worker, bound.binding)).toBe(true);
    expect(matchesDirectDeliveryBinding({
      ...target,
      sessionContext: {...target.sessionContext!, sessionId: '33333333-3333-4333-8333-333333333333'},
    }, worker, bound.binding)).toBe(false);
    expect(matchesDirectDeliveryBinding({
      ...target,
      sessionContext: {...target.sessionContext!, codexTwin: 'cli', codexHome: realpathSync(cliHome)},
    }, worker, bound.binding)).toBe(false);
    expect(bindDirectDeliveryTarget(undefined, worker))
      .toMatchObject({ok: false, code: 'DESTINATION_UNKNOWN'});
    expect(bindDirectDeliveryTarget({...target, healthy: false}, worker))
      .toMatchObject({ok: false, code: 'DESTINATION_OFFLINE'});
    expect(bindDirectDeliveryTarget({...target, projectPath: realpathSync(otherProject)}, worker))
      .toMatchObject({ok: false, code: 'DESTINATION_PROJECT_MISMATCH'});
    expect(bindDirectDeliveryTarget({...target, identity: 'personal'}, worker))
      .toMatchObject({ok: false, code: 'DESTINATION_IDENTITY_MISMATCH'});

    const statePath = join(runtime, 'company-state.json');
    const state = {
      version: 1,
      poolSize: 100,
      defaultChair: {role: 'gemini', id: 'c_d49651caadc65d24'},
      projectChairs: {},
      resting: ['codex'],
      staff: [],
    };
    writeFileSync(statePath, JSON.stringify(state));
    expect(directDeliveryResting(bound.binding, runtime)).toBe(true);
    writeFileSync(statePath, JSON.stringify({...state, resting: []}));
    expect(directDeliveryResting(bound.binding, runtime)).toBe(false);

    const first = directDeliveryIds(worker.agentId, 'ask-thread', 'ask-message');
    expect(directDeliveryIds(worker.agentId, 'ask-thread', 'ask-message')).toEqual(first);
    expect(directDeliveryIds(worker.agentId, 'ask-thread', 'another-message').messageId).not.toBe(first.messageId);
  });
});
