import {randomUUID} from 'node:crypto';
import {mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, describe, expect, it} from 'vitest';
import {autoSelectTools, CompanyRouter, matchStaffSlot} from '../gemini-web/company-router.js';
import {codexTwinToBossRole} from '../gemini-web/boss-roles.js';
import {resolveCodexThreadOrigin, sessionContext} from '../gemini-web/session-router.js';

let dir = '';
const HOME_ENV_KEYS = ['HOME', 'CODEX_HOME', 'OAB_CODEX_CLI_HOME'] as const;
let previousHomeEnv: Record<(typeof HOME_ENV_KEYS)[number], string | undefined> | undefined;

afterEach(() => {
  if (previousHomeEnv) {
    for (const key of HOME_ENV_KEYS) {
      const value = previousHomeEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    previousHomeEnv = undefined;
  }
  if (dir) rmSync(dir, {recursive: true, force: true});
  dir = '';
});

describe('CompanyRouter black-box routing', () => {
  it('auto-selects @github, @websearch, and @browser from task intent', () => {
    expect(autoSelectTools('Review PR #5 and fix TypeScript bug in src/relay.ts')).toContain('@github');
    expect(autoSelectTools('Tra cứu tài liệu mới nhất so sánh pricing')).toContain('@websearch');
    expect(autoSelectTools('Mở https://chatgpt.com kiểm tra DOM selector')).toContain('@browser');
    expect(autoSelectTools('Summarize these 3 bullets')).toEqual([]);
  });

  it('reuses the staff chat ID with matching project and topic context instead of spawning random chats', () => {
    const first = matchStaffSlot([], {
      project: '/Users/phanan/AgentBridge',
      topic: 'relay-wake',
      task: 'Fix gemini-web-wake quota retry in src/gemini-web/gemini-web-wake.ts',
      now: 1000,
    });
    expect(first.reused).toBe(false);
    expect(first.tools).toContain('@github');

    const second = matchStaffSlot([first.slot], {
      project: '/Users/phanan/AgentBridge',
      task: 'Add unit test for gemini-web-wake quota backoff',
      now: 2000,
    });
    expect(second.reused).toBe(true);
    expect(second.slot.staffId).toBe(first.slot.staffId);
    expect(second.slot.thread).toBe(first.slot.thread);

    const otherProject = matchStaffSlot([first.slot], {
      project: '/Users/phanan/HackPrinceton',
      task: 'Check lidar roof mesh',
      now: 3000,
    });
    expect(otherProject.reused).toBe(false);
    expect(otherProject.slot.staffId).not.toBe(first.slot.staffId);
  });

  it('keeps exact Desktop/CLI chair bindings and independent rest state without fallback', () => {
    dir = mkdtempSync(join(tmpdir(), 'company-router-'));
    previousHomeEnv = {
      HOME: process.env.HOME,
      CODEX_HOME: process.env.CODEX_HOME,
      OAB_CODEX_CLI_HOME: process.env.OAB_CODEX_CLI_HOME,
    };
    process.env.HOME = dir;

    for (const path of [join(dir, '.codex'), join(dir, '.codex-cli'), join(dir, 'projects', 'desktop'), join(dir, 'projects', 'cli'), join(dir, 'projects', 'claude'), join(dir, 'projects', 'default')]) {
      mkdirSync(path, {recursive: true});
    }
    const desktopHome = realpathSync(join(dir, '.codex'));
    const cliHome = realpathSync(join(dir, '.codex-cli'));
    const projectDesktop = realpathSync(join(dir, 'projects', 'desktop'));
    const projectCli = realpathSync(join(dir, 'projects', 'cli'));
    const projectClaude = realpathSync(join(dir, 'projects', 'claude'));
    const projectDefault = realpathSync(join(dir, 'projects', 'default'));
    process.env.CODEX_HOME = desktopHome;
    process.env.OAB_CODEX_CLI_HOME = cliHome;

    const desktopId = randomUUID();
    const cliId = randomUUID();
    const claudeId = randomUUID();
    const writeRollout = (home: string, id: string, cwd: string) => {
      const now = new Date();
      const day = join(
        home,
        'sessions',
        String(now.getFullYear()),
        String(now.getMonth() + 1).padStart(2, '0'),
        String(now.getDate()).padStart(2, '0'),
      );
      mkdirSync(day, {recursive: true});
      const path = join(day, `rollout-${id}.jsonl`);
      writeFileSync(path, JSON.stringify({type: 'session_meta', payload: {id, cwd}}) + '\n');
      return path;
    };
    writeRollout(desktopHome, desktopId, projectDesktop);
    writeRollout(cliHome, cliId, projectCli);

    const desktopSession = sessionContext({
      CODEX_THREAD_ID: desktopId,
      CODEX_HOME: desktopHome,
      OAB_CODEX_CLI_HOME: cliHome,
    }, 'codex');
    const cliSession = sessionContext({
      CODEX_THREAD_ID: cliId,
      CODEX_HOME: cliHome,
      OAB_CODEX_CLI_HOME: cliHome,
    }, 'codex');
    const claudeSession = sessionContext({CLAUDE_CODE_SESSION_ID: claudeId}, 'claude');

    expect(desktopSession).toMatchObject({
      provider: 'codex',
      sessionId: desktopId,
      codexTwin: 'desktop',
      codexHome: desktopHome,
    });
    expect(cliSession).toMatchObject({
      provider: 'codex',
      sessionId: cliId,
      codexTwin: 'cli',
      codexHome: cliHome,
    });
    expect(claudeSession).toMatchObject({provider: 'claude', sessionId: claudeId});
    expect(resolveCodexThreadOrigin(desktopId)).toMatchObject({
      status: 'resolved',
      twin: 'desktop',
      home: desktopHome,
      cwd: projectDesktop,
    });
    expect(resolveCodexThreadOrigin(cliId)).toMatchObject({
      status: 'resolved',
      twin: 'cli',
      home: cliHome,
      cwd: projectCli,
    });

    if (!desktopSession?.codexTwin || !cliSession?.codexTwin || !claudeSession) {
      throw Error('Expected exact session contexts for all configured chairs');
    }
    const desktopRole = codexTwinToBossRole(desktopSession.codexTwin);
    const cliRole = codexTwinToBossRole(cliSession.codexTwin);
    expect(desktopRole).toBe('codex');
    expect(cliRole).toBe('codex-cli');

    const router = new CompanyRouter(join(dir, 'runtime'), () => 10_000);
    expect(() => router.setChair('codex', '', projectDesktop)).toThrow('valid exact session UUID');
    expect(() => router.setChair('codex', 'sess-claude-1', projectDesktop)).toThrow('valid exact session UUID');
    expect(() => router.setChair('codex-cli', desktopId, projectCli)).toThrow('belongs to desktop home');
    expect(() => router.setChair('codex', desktopId, projectCli)).toThrow('belongs to project');
    expect(() => router.setChair('gemini', desktopId, 'all')).toThrow('valid exact Gemini chat ID');

    router.setChair('claude', claudeSession.sessionId, projectClaude);
    router.setChair('codex-desktop', desktopSession.sessionId, projectDesktop);
    router.setChair(cliRole, cliSession.sessionId, projectCli);
    router.setChair('gemini', 'c_d49651caadc65d24', 'all');

    expect(router.resolveChair(projectDesktop)).toEqual({role: 'codex', id: desktopId});
    expect(router.resolveChair(projectCli)).toEqual({role: 'codex-cli', id: cliId});
    expect(router.resolveChair(projectClaude)).toEqual({role: 'claude', id: claudeId});
    expect(router.resolveChair(projectDefault)).toEqual({role: 'gemini', id: 'c_d49651caadc65d24'});

    router.setResting('codex-desktop', true);
    expect(() => router.resolveChair(projectDesktop)).toThrow('codex is resting');
    expect(router.resolveChair(projectCli)).toEqual({role: 'codex-cli', id: cliId});
    expect(router.resolveChair(projectClaude)).toEqual({role: 'claude', id: claudeId});

    router.setResting('codex-cli', true);
    expect(() => router.resolveChair(projectCli)).toThrow('codex-cli is resting');
    router.setResting('codex-desktop', false);
    expect(router.resolveChair(projectDesktop)).toEqual({role: 'codex', id: desktopId});
    expect(() => router.resolveChair(projectCli)).toThrow('codex-cli is resting');
    router.setResting('codex-cli', false);
    expect(router.resolveChair(projectCli)).toEqual({role: 'codex-cli', id: cliId});

    const missingRuntime = join(dir, 'missing-target-runtime');
    mkdirSync(missingRuntime, {recursive: true});
    writeFileSync(join(missingRuntime, 'company-state.json'), JSON.stringify({
      version: 1,
      poolSize: 100,
      defaultChair: {role: 'codex-cli', id: randomUUID()},
      projectChairs: {},
      resting: [],
      staff: [],
    }));
    expect(() => new CompanyRouter(missingRuntime).resolveChair()).toThrow('is not_found');

    const legacyRuntime = join(dir, 'legacy-runtime');
    mkdirSync(legacyRuntime, {recursive: true});
    writeFileSync(join(legacyRuntime, 'company-state.json'), JSON.stringify({
      version: 1,
      poolSize: 100,
      defaultChair: {role: 'codex-desktop', id: desktopId},
      projectChairs: {},
      resting: [],
      staff: [],
    }));
    expect(new CompanyRouter(legacyRuntime).resolveChair()).toEqual({role: 'codex', id: desktopId});

    const delegated = router.commitDelegation({
      project: projectDesktop,
      task: 'Audit PR #6 in repo',
    });
    expect(delegated.tools).toContain('@github');
    const logs = router.recentDebug(10);
    expect(logs[0].action).toBe('delegate');
    expect(logs.filter(log => log.action === 'chair_set')).toHaveLength(4);
    expect(logs.filter(log => log.action === 'chair_rest')).toHaveLength(4);

    // Secret-code chair takeover (default 0112): rejects wrong code, switches chair and rests previous role.
    expect(() => router.claimChair({secret: '9999', role: 'codex-cli', id: cliId, project: projectCli})).toThrow('Mã bí mật Chair không đúng');
    const claimed = router.claimChair({secret: '0112', role: 'codex-cli', id: cliId, project: projectCli});
    expect(claimed.newChair).toEqual({role: 'codex-cli', id: cliId});
    expect(claimed.previousChair).toEqual({role: 'codex-cli', id: cliId});
    const claimedGlobal = router.claimChair({secret: '0112', role: 'claude', id: claudeId, project: 'all'});
    expect(claimedGlobal.previousChair).toEqual({role: 'gemini', id: 'c_d49651caadc65d24'});
    expect(claimedGlobal.state.resting).toContain('gemini');
    expect(router.resolveChair(projectDefault)).toEqual({role: 'claude', id: claudeId});
  });
});
