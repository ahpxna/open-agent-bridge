import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {dispatchCall, callTargetNames} from '../gemini-web/company-call.js';
import {bellTarget, CompanyBell} from '../gemini-web/company-bell.js';
import type {AgentRegistration} from '../types/messages.js';
import {companyBoss, readCompany, setCompanyBoss} from '../gemini-web/company-roster.js';
import {appendLog, archiveDone} from '../gemini-web/meeting-file.js';

afterEach(() => { vi.unstubAllEnvs(); });

const claude = '11111111-1111-4111-8111-111111111111';
const codex = '22222222-2222-4222-8222-222222222222';
it('both MCP surfaces share the nine targets and the GPT alias', () => {
  expect(callTargetNames).toEqual(['claude', 'codex', 'codex-desktop', 'codex-cli', 'gemini', 'chatgpt', 'gemini-chat', 'staff', 'tracker', 'gpt']);
});
it('creates one standing desk, queues exact roster targets and never archives the desk', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'company-bell-')), runtime = join(dir, 'runtime'), file = join(dir, 'gemini.md');
  const desktopHome = join(dir, '.codex'), cliHome = join(dir, '.codex-cli');
  const writeRollout = (id: string) => {
    const day = join(desktopHome, 'sessions', '2026', '11', '30');
    mkdirSync(day, {recursive: true});
    writeFileSync(join(day, `rollout-2026-11-30-${id}.jsonl`), JSON.stringify({type: 'session_meta', payload: {id, cwd: dir}}) + '\n');
  };
  mkdirSync(cliHome, {recursive: true});
  writeRollout(claude);
  writeRollout(codex);
  vi.stubEnv('CODEX_HOME', desktopHome);
  vi.stubEnv('OAB_CODEX_CLI_HOME', cliHome);
  const context = {author: 'Claude (' + claude + ')', caller: claude, project: dir, identity: 'global', registryUrl: 'http://localhost:4999', runtime};
  try {
    setCompanyBoss('claude', claude, undefined, runtime);
    setCompanyBoss('codex', claude, undefined, runtime);
    setCompanyBoss('codex', codex, dir, runtime);
    setCompanyBoss('gemini', 'c_0123456789abcdef', dir, runtime);
    expect(companyBoss(readCompany(runtime), dir, 'codex')).toBe(codex);
    expect(await dispatchCall('codex', {prompt: 'review', file}, context)).toEqual({text: 'logged'});
    await dispatchCall('gemini', {prompt: 'implement', file}, context);
    expect(readFileSync(file, 'utf8').match(/## TASK company-desk/g)).toHaveLength(1);
    const bell = new CompanyBell(runtime);
    try {
      bell.scan(file, 'global');
      expect(bell.pending('global').map(e => [e.role, e.target])).toEqual([['codex', codex], ['gemini', 'c_0123456789abcdef']]);
      for (const event of bell.pending('global')) bell.done(event);
      appendLog(file, 'company-desk', 'Claude (' + claude + ')', 'self @Claude');
      appendLog(file, 'company-desk', 'Codex (' + codex + ')', 'self @Codex');
      appendLog(file, 'company-desk', 'Gemini', 'self @Gemini');
      appendLog(file, 'company-desk', 'Gemini', 'please review @Claude');
      bell.scan(file, 'global');
      expect(bell.pending('global').map(e => e.target)).toEqual([claude]);
      bell.scan(file, 'global');
      expect(bell.pending('global')).toHaveLength(1);
    } finally {bell.close();}
    appendLog(file, 'company-desk', 'Claude', 'done', 'done', {now: () => Date.now() - 4 * 3600_000});
    expect(archiveDone(file)).toEqual([]);
    expect(readFileSync(file, 'utf8')).toContain('## TASK company-desk');
    await dispatchCall('tracker', {prompt: 'progress'}, context);
    const reopened = new CompanyBell(runtime);
    try {expect(reopened.pending('global').some(e => e.role === 'tracker')).toBe(true);}
    finally {reopened.close();}
  } finally {rmSync(dir, {recursive: true, force: true});}
});
it('preserves explicit TASK calls without a roster', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'company-legacy-')), file = join(dir, 'gemini.md');
  try {
    writeFileSync(file, '## TASK old · status: open\n### Log\n');
    const result = await dispatchCall('claude', {prompt: 'hello', task: 'old', file}, {
      author: 'Codex (' + codex + ')', caller: codex, project: dir, identity: 'global', registryUrl: 'http://localhost:4999', runtime: join(dir, 'runtime'),
    });
    expect(result.text).toBe('logged');
    expect(readFileSync(file, 'utf8')).toContain('@Claude hello');
    expect(readFileSync(file, 'utf8')).not.toContain('company-desk');
    const bell = new CompanyBell(join(dir, 'runtime'));
    try {
      const [event] = bell.pending('global');
      expect(event).toMatchObject({role:'claude',task:'old'});
      expect(event.target).toBeUndefined();
      const a = (id:string, session:string, projectPath=dir):AgentRegistration => ({agentId:id,entryType:'client',identity:'global',projectPath,sessionContext:{provider:'claude',sessionId:session}} as AgentRegistration);
      expect(bellTarget(event, [a('one',claude)])?.agentId).toBe('one');
      expect(bellTarget(event, [a('one',claude),a('two',codex)])).toBeUndefined();
      expect(bellTarget({...event,target:claude}, [a('unrelated',codex,'/elsewhere'),a('exact',claude)])?.agentId).toBe('exact');
      expect(bellTarget({...event,target:claude}, [a('unrelated',codex)])).toBeUndefined();
    } finally {bell.close();}
  } finally {rmSync(dir, {recursive: true, force: true});}
});
