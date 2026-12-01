import {execFileSync} from 'node:child_process';
import {existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {agyLimitLine} from '../gemini-web/antigravity-run.js';
import {codexLimitLine, runCodex} from '../gemini-web/codex-run.js';
import {codexTwinLinks, defaultCodexTwin, linkCodexTwin, missingTomlTables} from '../gemini-web/codex-twins.js';
import {normalizeBossRole} from '../gemini-web/boss-roles.js';
import {resolveLegacyBossBinding} from '../gemini-web/company-roster.js';
import {classifyRegistrationBossRole, resolveCodexThreadOrigin, sessionContext} from '../gemini-web/session-router.js';
import {NativeWorkflow} from '../gemini-web/native-workflow.js';
import {buildWorkerStatus} from '../gemini-web/worker-status.js';
import {buildStableClientAgentId} from '../mcp/adapter.js';
import {buildDiscoveredClientAgentId} from '../registry/chat-discovery.js';
import {ClientDirectory} from '../registry/client-directory.js';
import {AgentStore} from '../registry/store.js';
import type {AgentRegistration} from '../types/messages.js';

const clean: Array<() => void> = [];
afterEach(() => { vi.unstubAllEnvs(); while (clean.length) clean.pop()!(); });
function homes() {
  const root = mkdtempSync(join(tmpdir(), 'codex-twins-')), desktop = join(root, 'desktop'), cli = join(root, 'cli'), backupRoot = join(root, 'backups');
  clean.push(() => rmSync(root, {recursive: true, force: true}));
  mkdirSync(join(desktop, 'skills'), {recursive: true});mkdirSync(join(cli, 'skills'), {recursive: true});
  writeFileSync(join(desktop, 'AGENTS.md'), 'shared rules\n');writeFileSync(join(desktop, 'config.toml'), 'model = "a"\n\n[projects."/x"]\ntrust_level = "trusted"\n');
  writeFileSync(join(desktop, 'memories_1.sqlite'), 'db');
  writeFileSync(join(cli, 'auth.json'), '{}');writeFileSync(join(cli, 'AGENTS.md'), 'old rules\n');
  writeFileSync(join(cli, 'config.toml'), 'model = "b"\n\n[projects."/x"]\ntrust_level = "trusted"\n\n[hooks.state."/cli/hooks.json:pre_tool_use:0:0"]\ntrusted_hash = "sha256:1"\n');
  writeFileSync(join(cli, 'memories_1.sqlite'), 'own db');
  return {root, desktop, cli, backupRoot};
}

describe('Codex desktop and CLI twins', () => {
  it('links the shared context, keeps the CLI copies in a backup and its own config tables in the shared config', () => {
    const h = homes(), first = linkCodexTwin({...h, now: 1});
    expect(Object.fromEntries(first.map(e => [e.name, e.state]))).toMatchObject({'AGENTS.md': 'linked', 'config.toml': 'linked', skills: 'linked', 'memories_1.sqlite': 'held', 'hooks.json': 'absent'});
    expect(readlinkSync(join(h.cli, 'AGENTS.md'))).toBe(join(h.desktop, 'AGENTS.md'));
    expect(readFileSync(join(h.cli, 'AGENTS.md'), 'utf8')).toBe('shared rules\n');
    const shared = readFileSync(join(h.desktop, 'config.toml'), 'utf8');
    expect(shared).toContain('model = "a"');expect(shared).toContain('[hooks.state."/cli/hooks.json:pre_tool_use:0:0"]\ntrusted_hash = "sha256:1"');
    expect(shared.match(/\[projects\."\/x"\]/g)).toHaveLength(1);
    const backup = first.find(e => e.name === 'AGENTS.md')!.note!.replace(/^.*moved to /, '');
    expect(readFileSync(backup, 'utf8')).toBe('old rules\n');
    expect(readFileSync(join(h.cli, 'memories_1.sqlite'), 'utf8')).toBe('own db');
    // Codex replaced config.toml with an atomic write: it is linked back and its new table kept.
    renameSync(join(h.cli, 'config.toml'), join(h.root, 'gone'));
    writeFileSync(join(h.cli, 'config.toml'), shared + '\n[projects."/new"]\ntrust_level = "trusted"\n');
    const again = linkCodexTwin({...h, now: 2, moveSqlite: true});
    expect(again.find(e => e.name === 'config.toml')).toMatchObject({state: 'linked', note: expect.stringContaining('1 table(s)')});
    expect(again.find(e => e.name === 'AGENTS.md')).toEqual({name: 'AGENTS.md', state: 'ok'});
    expect(again.find(e => e.name === 'memories_1.sqlite')!.state).toBe('linked');
    expect(readFileSync(join(h.desktop, 'config.toml'), 'utf8')).toContain('[projects."/new"]');
    expect(codexTwinLinks(h).every(l => l.linked)).toBe(true);
    expect(lstatSync(join(h.cli, 'auth.json')).isSymbolicLink()).toBe(false);
  });

  it('does nothing without a CLI login, and headless runs default to the CLI twin only when it has one', () => {
    const h = homes();rmSync(join(h.cli, 'auth.json'));
    expect(linkCodexTwin(h)).toEqual([]);
    expect(defaultCodexTwin({OAB_CODEX_CLI_HOME: h.cli})).toBe('desktop');
    writeFileSync(join(h.cli, 'auth.json'), '{}');
    expect(defaultCodexTwin({OAB_CODEX_CLI_HOME: h.cli})).toBe('cli');
    expect(defaultCodexTwin({OAB_CODEX_CLI_HOME: h.cli, CODEX_HOME: h.cli})).toBe('cli');
    expect(defaultCodexTwin({OAB_CODEX_CLI_HOME: h.cli, CODEX_HOME: h.desktop})).toBe('desktop');
  });

  it('finds tables only the own config has', () => {
    expect(missingTomlTables('[a]\nx = 1\n', '[a]\nx = 2\n\n[b]\ny = 1\n')).toEqual(['[b]\ny = 1']);
  });

  it('quotes the usage-limit error, not the echoed prompt', () => {
    const log = '[Agent Bridge] If your usage limit stops you, Claude continues\nasking costs no rate limit\nERROR: You\'ve hit your usage limit. Try again at 5:44 PM.\n';
    expect(codexLimitLine(log)).toBe('ERROR: You\'ve hit your usage limit. Try again at 5:44 PM.');
    expect(codexLimitLine('[Agent Bridge] If your usage limit stops you\n')).toBeNull();
    expect(agyLimitLine('asking costs no rate limit\nError: RESOURCE_EXHAUSTED: quota exceeded for model\n')).toBe('Error: RESOURCE_EXHAUSTED: quota exceeded for model');
    expect(agyLimitLine('asking costs no rate limit\n')).toBeNull();
  });

  it('runs on the CLI twin with its own home and records its outage apart from Codex desktop', async () => {
    const h = homes(), statePath = join(h.root, 'queue'), now = new Date('2026-10-24T17:00:00.000Z').getTime();
    vi.stubEnv('OAB_CODEX_CLI_HOME', h.cli);vi.stubEnv('CODEX_HOME', h.desktop);vi.stubEnv('OAB_CODEX_TWIN_BACKUPS', h.backupRoot);
    const native = () => new NativeWorkflow(statePath + '.native.sqlite', () => now, join(h.root, 'policy.json'), h.desktop, h.cli);
    const result = (code: number, tail: string) => vi.fn(async (_b: string, _a: string[], _c: string, _e: Record<string, string>) => ({code, tail}));
    const exec = result(1, 'ERROR: You\'ve hit your usage limit. Try again at 9:44 PM.\n');
    const quiet = [vi.spyOn(process.stdout, 'write').mockImplementation(() => true), vi.spyOn(process.stderr, 'write').mockImplementation(() => true)];
    try {
      expect(await runCodex(['--json', 'fix it'], {cwd: h.root, statePath, now: () => now, exec, claudeContact: async () => null, progressDir: join(h.root, 'p'), twin: 'cli', reading: () => null})).toBe(1);
      expect(exec.mock.calls[0][3]).toMatchObject({CODEX_HOME: h.cli});
      const n = native();
      try {
        const out = n.availabilityStatus();
        expect(out['codex-cli']).toMatchObject({reason: 'quota', evidence: expect.stringContaining('Headless Codex CLI run failed')});
        expect(out.codex).toBeUndefined();
        expect(buildWorkerStatus(out, now, null, true).summaryLine).toMatch(/Codex CLI OUT \(quota\).*use Gemini\/Codex\/Claude\..*Codex OK\./);
      } finally { n.close(); }
      // The desktop twin is not held back by the CLI twin's outage.
      const desktop = result(0, 'done');
      expect(await runCodex(['--oab-desktop', '--json', 'go'], {cwd: h.root, statePath, now: () => now, exec: desktop, claudeContact: async () => null, progressDir: join(h.root, 'p'), reading: () => null})).toBe(0);
      expect(desktop.mock.calls[0][1]).not.toContain('--oab-desktop');
      expect(desktop.mock.calls[0][3]).toMatchObject({CODEX_HOME: h.desktop});
      // The run linked the CLI twin's shared context to the desktop home first.
      expect(readlinkSync(join(h.cli, 'AGENTS.md'))).toBe(join(h.desktop, 'AGENTS.md'));
      const refused = result(0, 'done');
      expect(await runCodex(['--json', 'go'], {cwd: h.root, statePath, now: () => now, exec: refused, claudeContact: async () => null, progressDir: join(h.root, 'p'), twin: 'cli', reading: () => null})).toBe(75);
      expect(refused).not.toHaveBeenCalled();
    } finally { for (const spy of quiet) spy.mockRestore(); }
    expect(existsSync(join(h.cli, 'auth.json'))).toBe(true);
  });

  it('classifies Desktop vs CLI registrations, guards UUID collisions, and fails closed on legacy/ambiguous bindings', () => {
    const h = homes();
    const env = {CODEX_HOME: h.desktop, OAB_CODEX_CLI_HOME: h.cli};
    vi.stubEnv('CODEX_HOME', h.desktop);
    vi.stubEnv('OAB_CODEX_CLI_HOME', h.cli);
    const writeRollout = (home: string, id: string, cwd: string) => {
      const dir = join(home, 'sessions', '2026', '11', '30');
      mkdirSync(dir, {recursive: true});
      writeFileSync(join(dir, `rollout-2026-11-30-${id}.jsonl`), JSON.stringify({type: 'session_meta', payload: {id, cwd}}) + '\n');
    };
    const desktopId = '11111111-1111-4111-8111-111111111111';
    const cliId = '22222222-2222-4222-8222-222222222222';
    const bothId = '33333333-3333-4333-8333-333333333333';
    const missingId = '44444444-4444-4444-8444-444444444444';
    writeRollout(h.desktop, desktopId, h.root);
    writeRollout(h.cli, cliId, h.root);
    writeRollout(h.desktop, bothId, h.root);
    writeRollout(h.cli, bothId, h.root);

    expect(normalizeBossRole('codex-desktop')).toBe('codex');
    expect(normalizeBossRole('codex-cli')).toBe('codex-cli');
    expect(sessionContext({OAB_CODEX_CLI_HOME: h.cli, CODEX_THREAD_ID: cliId, CODEX_HOME: h.cli}, 'codex')).toMatchObject({codexTwin: 'cli'});
    expect(sessionContext({OAB_CODEX_CLI_HOME: h.cli, CODEX_THREAD_ID: missingId}, 'codex')).toEqual({provider: 'codex', sessionId: missingId});

    expect(classifyRegistrationBossRole({sessionContext: {provider: 'codex', sessionId: desktopId, codexTwin: 'desktop', codexHome: h.desktop}}, {env})).toMatchObject({ok: true, role: 'codex', twin: 'desktop'});
    expect(classifyRegistrationBossRole({sessionContext: {provider: 'codex', sessionId: cliId, codexTwin: 'cli', codexHome: h.cli}}, {env})).toMatchObject({ok: true, role: 'codex-cli', twin: 'cli'});
    expect(classifyRegistrationBossRole({sessionContext: {provider: 'codex', sessionId: cliId, codexTwin: 'desktop', codexHome: h.cli}}, {env})).toMatchObject({ok: false, reason: 'twin_home_mismatch'});
    expect(classifyRegistrationBossRole({sessionContext: {provider: 'codex', sessionId: bothId}}, {env})).toMatchObject({ok: false, reason: 'ambiguous_codex_twin'});
    expect(classifyRegistrationBossRole({sessionContext: {provider: 'codex', sessionId: missingId}}, {env})).toMatchObject({ok: false, reason: 'unresolved_codex_twin'});

    expect(resolveCodexThreadOrigin(bothId, {env})).toMatchObject({status: 'ambiguous'});
    expect(resolveLegacyBossBinding('codex', desktopId, {env})).toMatchObject({status: 'ok', role: 'codex', twin: 'desktop'});
    expect(resolveLegacyBossBinding('codex', cliId, {env})).toMatchObject({status: 'mismatch', suggestedRole: 'codex-cli', twin: 'cli'});
    expect(resolveLegacyBossBinding('codex', bothId, {env})).toMatchObject({status: 'ambiguous'});
    expect(resolveLegacyBossBinding('codex', missingId, {env})).toMatchObject({status: 'unresolved'});

    // R3: runtime enum & home type validation (no silent default-to-Desktop).
    expect(classifyRegistrationBossRole({sessionContext: {provider: 'codex', sessionId: cliId, codexTwin: 'clii' as any}}, {env})).toMatchObject({ok: false, reason: 'invalid_codex_twin'});
    expect(classifyRegistrationBossRole({sessionContext: {provider: 'codex', sessionId: cliId, codexTwin: '' as any}}, {env})).toMatchObject({ok: false, reason: 'invalid_codex_twin'});
    expect(classifyRegistrationBossRole({sessionContext: {provider: 'codex', sessionId: cliId, codexHome: ''}}, {env})).toMatchObject({ok: false, reason: 'unknown_codex_home'});

    // R1: real generated IDs keep Desktop legacy-compatible and give CLI a distinct ID domain.
    const realDesktopId = buildStableClientAgentId('codex-mcp-client', h.root, 'global', bothId, 'desktop');
    const realLegacyId = buildStableClientAgentId('codex-mcp-client', h.root, 'global', bothId);
    const realCliId = buildStableClientAgentId('codex-mcp-client', h.root, 'global', bothId, 'cli');
    expect(realDesktopId).toBe(realLegacyId);
    expect(realCliId).not.toBe(realDesktopId);
    expect(buildDiscoveredClientAgentId('codex-mcp-client', h.root, 'global', bothId, 'cli')).toBe(realCliId);

    const store = new AgentStore();
    const base: AgentRegistration = {
      agentId: 'a', name: 'proj', url: '', wsUrl: '', port: 0, projectPath: h.root, projectName: 'proj', projectType: 'node',
      registeredAt: 1, entryType: 'client', identity: 'global', clientInfo: {clientName: 'codex-mcp-client', clientVersion: '1'},
      card: {name: 'proj', description: '', url: '', version: '1', protocolVersion: '0.3.0', defaultInputModes: ['text'], defaultOutputModes: ['text'], capabilities: {streaming: false, pushNotifications: false, stateTransitionHistory: false}, skills: []},
    };
    const desktopEntry = store.register({...base, agentId: realDesktopId, sessionContext: {provider: 'codex', sessionId: bothId, codexTwin: 'desktop', codexHome: h.desktop}});
    const cliEntry = store.register({...base, agentId: realCliId, sessionContext: {provider: 'codex', sessionId: bothId, codexTwin: 'cli', codexHome: h.cli}});
    expect(store.list().map(a => a.agentId).sort()).toEqual([realCliId, realDesktopId].sort());
    // R1: conflicting re-use of an existing agentId is rejected BEFORE mutation (including legacy vs explicit).
    expect(() => store.register({...base, agentId: realDesktopId, sessionContext: {provider: 'codex', sessionId: bothId, codexTwin: 'cli', codexHome: h.cli}})).toThrow(/Conflicting registration/);
    expect(() => store.register({...base, agentId: realDesktopId, sessionContext: {provider: 'codex', sessionId: bothId}})).toThrow(/Conflicting registration/);
    expect(() => store.register({...base, agentId: 'bad-enum', sessionContext: {provider: 'codex', sessionId: cliId, codexTwin: 'clii' as any}})).toThrow(/invalid_codex_twin/);
    expect(() => store.register({...base, agentId: 'bad-mismatch', sessionContext: {provider: 'codex', sessionId: cliId, codexTwin: 'desktop', codexHome: h.cli}})).toThrow(/twin_home_mismatch/);
    // R2: findBySession fails closed on ambiguity and succeeds with explicit twin scope.
    expect(store.findBySession('codex', bothId, 'global')).toBeUndefined();
    expect(store.findBySession('codex', bothId, 'global', {codexTwin: 'cli'})?.agentId).toBe(realCliId);
    expect(store.findBySession('codex', bothId, 'global', {codexTwin: 'desktop'})?.agentId).toBe(realDesktopId);
    // R1: deregistering Desktop never removes CLI.
    expect(store.deregister(realDesktopId)).toBe(true);
    expect(store.get(realCliId)?.agentId).toBe(realCliId);

    // R2: ClientDirectory keeps both twins & identities distinct and never lets Desktop steal CLI offline messages.
    const dir = new ClientDirectory(':memory:', {discovery: false});
    try {
      dir.record(desktopEntry, 1);
      dir.record(cliEntry, 2);
      const off = dir.offline(new Set());
      expect(off.map(c => c.agentId).sort()).toEqual([realCliId, realDesktopId].sort());
      expect(dir.findOfflineById(realDesktopId)?.agentId).toBe(realDesktopId);
      const desktopClaim = {agentId: realDesktopId, provider: 'codex' as const, sessionId: bothId, codexTwin: 'desktop' as const, codexHome: h.desktop, cwd: h.root, identity: 'global'};
      const cliClaim = {...desktopClaim, agentId: realCliId, codexTwin: 'cli' as const, codexHome: h.cli};

      // A session key (bare OR scoped) never substitutes for an explicit destination.
      dir.enqueueOfflineMessage({messageId: 'm-unresolved', conversationId: 'conv-1', toAgentId: 'old-unresolved-target', sessionKey: `codex:${bothId}`, createdAt: 8});
      dir.enqueueOfflineMessage({messageId: 'm-expired', conversationId: 'conv-1', toAgentId: 'expired-other-identity-target', sessionKey: `codex:desktop:${bothId}`, createdAt: 9});
      dir.enqueueOfflineMessage({messageId: 'm-desktop-only', conversationId: 'conv-1', toAgentId: realDesktopId, sessionKey: `codex:desktop:${bothId}`, createdAt: 9});
      const legacyClaim = {agentId: 'legacy-caller', provider: 'codex' as const, sessionId: bothId, cwd: h.root, identity: 'global'};
      expect(dir.claimOfflineMessages(legacyClaim)).toEqual([]);
      // A truly unbound legacy caller stays held. The exact registered Desktop ID supplies
      // its verified twin/home when a SessionStart hook omits those optional fields.
      expect(dir.claimOfflineMessages({...desktopClaim, codexHome: h.cli})).toEqual([]);
      expect(dir.claimOfflineMessages({...desktopClaim, identity: 'other'})).toEqual([]);
      expect(dir.claimOfflineMessages({...legacyClaim, agentId: realLegacyId}).map(r => r.messageId)).toEqual(['m-desktop-only']);
      expect(dir.claimOfflineMessages(desktopClaim)).toEqual([]);
      dir.enqueueOfflineMessage({messageId: 'm-unregistered-agent', conversationId: 'conv-1', toAgentId: 'unregistered-codex', sessionKey: `codex:desktop:${bothId}`, createdAt: 9});
      expect(dir.claimOfflineMessages({...desktopClaim, agentId: 'unregistered-codex'})).toEqual([]);
      expect(dir.isQueuedOffline('m-unregistered-agent')).toBe(true);
      expect(dir.isQueuedOffline('m-unresolved')).toBe(true);
      expect(dir.isQueuedOffline('m-expired')).toBe(true);

      dir.enqueueOfflineMessage({messageId: 'm-cli-only', conversationId: 'conv-1', toAgentId: realCliId, sessionKey: `codex:${bothId}`, createdAt: 10});
      expect(dir.claimOfflineMessages({agentId: realDesktopId, provider: 'codex', sessionId: bothId, codexTwin: 'desktop', cwd: h.root, identity: 'global'})).toEqual([]);
      expect(dir.claimOfflineMessages({agentId: realCliId, provider: 'codex', sessionId: bothId, codexTwin: 'cli', cwd: h.root, identity: 'global'}).map(r => r.messageId)).toEqual(['m-cli-only']);
      expect(dir.claimOfflineMessages(cliClaim)).toEqual([]);
      expect(dir.isQueuedOffline('m-unresolved')).toBe(true);
      expect(dir.isQueuedOffline('m-expired')).toBe(true);

      // A reconnect under a different generated ID retains the old binding until delivery.
      const movedCwd = join(h.root, 'moved');
      const movedId = buildStableClientAgentId('codex-mcp-client', movedCwd, 'global', bothId, 'desktop');
      dir.enqueueOfflineMessage({messageId: 'm-reconnect', conversationId: 'conv-1', toAgentId: realDesktopId, sessionKey: `codex:desktop:${bothId}`, createdAt: 11});
      dir.record({...desktopEntry, agentId: movedId, projectPath: movedCwd}, 5);
      const movedClaim = {...desktopClaim, agentId: movedId, cwd: movedCwd, codexHome: h.desktop + '/../desktop'};
      expect(dir.claimOfflineMessages({...movedClaim, codexHome: h.cli})).toEqual([]);
      expect(dir.claimOfflineMessages(cliClaim)).toEqual([]);
      // A matching UUID/home/twin is not enough to move a destination to an unrelated folder.
      expect(dir.claimOfflineMessages(movedClaim)).toEqual([]);
      expect(dir.isQueuedOffline('m-reconnect')).toBe(true);
      expect(dir.isQueuedOffline('m-unresolved')).toBe(true);
      expect(dir.isQueuedOffline('m-expired')).toBe(true);

      // Same twin/UUID under two different identities must not evict each other.
      const idA = buildStableClientAgentId('codex-mcp-client', h.root, 'project-a', desktopId, 'desktop');
      const idB = buildStableClientAgentId('codex-mcp-client', h.root, 'project-b', desktopId, 'desktop');
      dir.record({...desktopEntry, agentId: idA, identity: 'project-a', sessionContext: {provider: 'codex', sessionId: desktopId, codexTwin: 'desktop', codexHome: h.desktop}}, 3);
      dir.record({...desktopEntry, agentId: idB, identity: 'project-b', sessionContext: {provider: 'codex', sessionId: desktopId, codexTwin: 'desktop', codexHome: h.desktop}}, 4);
      expect(dir.offline(new Set(), 'project-a').map(c => c.agentId)).toEqual([idA]);
      expect(dir.offline(new Set(), 'project-b').map(c => c.agentId)).toEqual([idB]);

      // Same identity/session/twin/home but different projects cannot claim each other's targets.
      const projectA = join(h.root, 'project-a');
      const projectB = join(h.root, 'project-b');
      mkdirSync(projectA);
      mkdirSync(projectB);
      const projectAId = buildStableClientAgentId('codex-mcp-client', projectA, 'global', desktopId, 'desktop');
      const projectBId = buildStableClientAgentId('codex-mcp-client', projectB, 'global', desktopId, 'desktop');
      const projectContext = {provider: 'codex' as const, sessionId: desktopId, codexTwin: 'desktop' as const, codexHome: h.desktop};
      dir.record({...desktopEntry, agentId: projectAId, projectPath: projectA, identity: 'global', sessionContext: projectContext}, 5);
      dir.enqueueOfflineMessage({messageId: 'm-project-a', conversationId: 'conv-1', toAgentId: projectAId, sessionKey: `codex:desktop:${desktopId}`, createdAt: 12});
      dir.record({...desktopEntry, agentId: projectBId, projectPath: projectB, identity: 'global', sessionContext: projectContext}, 6);
      const projectBClaim = {...desktopClaim, agentId: projectBId, sessionId: desktopId, cwd: projectB};
      expect(dir.claimOfflineMessages(projectBClaim)).toEqual([]);
      expect(dir.isQueuedOffline('m-project-a')).toBe(true);
      expect(dir.claimOfflineMessages({...projectBClaim, agentId: projectAId, cwd: projectA}).map(r => r.messageId)).toEqual(['m-project-a']);

      // A real linked worktree is an explicitly verified origin relationship, so it may reconnect.
      const gitProject = join(h.root, 'git-project');
      const gitWorktree = join(h.root, 'git-project-worktree');
      mkdirSync(gitProject);
      const git = (...args: string[]) => execFileSync('git', [
        '-C', gitProject, '-c', 'user.email=test@example.com', '-c', 'user.name=Test', ...args,
      ], {stdio: 'ignore'});
      git('init', '-q');
      git('commit', '-q', '--allow-empty', '-m', 'init');
      git('worktree', 'add', '-q', gitWorktree);
      const originSessionId = '55555555-5555-4555-8555-555555555555';
      const originId = buildStableClientAgentId('codex-mcp-client', gitProject, 'global', originSessionId, 'desktop');
      const worktreeId = buildStableClientAgentId('codex-mcp-client', gitWorktree, 'global', originSessionId, 'desktop');
      const originContext = {...projectContext, sessionId: originSessionId};
      dir.record({...desktopEntry, agentId: originId, projectPath: gitProject, identity: 'global', sessionContext: originContext}, 7);
      dir.enqueueOfflineMessage({messageId: 'm-worktree-origin', conversationId: 'conv-1', toAgentId: originId, sessionKey: `codex:desktop:${originSessionId}`, createdAt: 13});
      dir.record({...desktopEntry, agentId: worktreeId, projectPath: gitWorktree, originPath: gitProject, identity: 'global', sessionContext: originContext}, 8);
      const worktreeClaim = {...desktopClaim, agentId: worktreeId, sessionId: originSessionId, cwd: gitWorktree};
      expect(dir.claimOfflineMessages(worktreeClaim).map(r => r.messageId)).toEqual(['m-worktree-origin']);
    } finally {
      dir.close();
    }
  });
});
