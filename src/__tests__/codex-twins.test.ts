import {existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {agyLimitLine} from '../gemini-web/antigravity-run.js';
import {codexLimitLine, runCodex} from '../gemini-web/codex-run.js';
import {codexTwinLinks, defaultCodexTwin, linkCodexTwin, missingTomlTables} from '../gemini-web/codex-twins.js';
import {NativeWorkflow} from '../gemini-web/native-workflow.js';
import {buildWorkerStatus} from '../gemini-web/worker-status.js';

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
    } finally { quiet.forEach(s => s.mockRestore()); }
    expect(existsSync(join(h.cli, 'auth.json'))).toBe(true);
  });
});
