import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {AGY_NO_TERMINAL, AGY_PREFLIGHT_EXIT, agyBlocked, agyLimitLine, agyQuotaNotes, agyReporter, agyResetAt, findAgyBinary, recordAgyOutage, ledgerIdsFor, parseAgyRunArgs, parseAgyStream, parseAgyUsage, recordAgyEdit, runAntigravity, type AntigravityRunOptions} from '../gemini-web/antigravity-run.js';
import {NativeWorkflow} from '../gemini-web/native-workflow.js';
import {buildWorkerStatus} from '../gemini-web/worker-status.js';

const NOW = new Date('2026-10-21T15:00:00.000Z').getTime();
const usageJson = (gemini5h: number, thirdParty5h = 0.9) => JSON.stringify({command: {data: {groups: [
  {name: 'Gemini Models', buckets: [{window: '5h', remaining_fraction: gemini5h, reset_time: '2026-10-21T18:00:00Z'}, {window: 'weekly', remaining_fraction: 0.8, reset_time: '2026-10-25T00:00:00Z'}]},
  {name: 'Claude and GPT models', buckets: [{window: '5h', remaining_fraction: thirdParty5h, reset_time: '2026-10-21T17:00:00Z'}, {window: 'weekly', remaining_fraction: 0.9, reset_time: '2026-10-25T00:00:00Z'}]},
]}}});
const stream = (status = 'SUCCESS', response = 'Done now.') => [
  {event: 'init', conversation_id: 'c-1234567890', init: {model: 'gemini-4-hydrogen-high'}},
  {event: 'step_update', step_update: {conversation_id: 'c-1234567890', step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'write_file', tool_info: {name: 'write_file', parameters: {Path: '/w/a.ts'}}}},
  {event: 'step_update', step_update: {conversation_id: 'c-1234567890', step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'run_command', tool_info: {name: 'run_command', parameters: {CommandLine: 'npm test'}}}},
  {event: 'step_update', step_update: {conversation_id: 'c-1234567890', step_index: 3, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Done '}},
  {event: 'step_update', step_update: {conversation_id: 'c-1234567890', step_index: 3, state: 'DONE', step_type: 'agent_response', text_delta: 'now.'}},
  {event: 'result', result: {conversation_id: 'c-1234567890', status, response, usage: {total_tokens: 1234}, denied_actions: [{action: 'command', display_name: 'RunCommand'}]}},
].map(e => JSON.stringify(e)).join('\n');

const clean: Array<() => void> = [];
afterEach(() => { vi.unstubAllEnvs(); while (clean.length) clean.pop()!(); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'agy-run-')), statePath = join(root, 'queue');
  vi.stubEnv('EDIT_LEDGER_HOME', join(root, 'ledger'));
  clean.push(() => rmSync(root, {recursive: true, force: true}));
  const status = () => { const n = new NativeWorkflow(statePath + '.native.sqlite', () => NOW); try { return {out: n.availabilityStatus(), notices: n.availabilityNotices()}; } finally { n.close(); } };
  let printed = '', errors = '';
  const run = (argv: string[], result: {code: number; stdout: string; stderr?: string}, extra: Partial<AntigravityRunOptions> = {}) => {
    const exec = vi.fn(async (_b: string, _a: string[], _c: string, _e: Record<string, string>, _l: (line: string) => void) => ({stderr: '', ...result}));
    const done = runAntigravity(argv, {binary: 'agy', cwd: root, statePath, now: () => NOW, exec, claudeContact: async () => null, git: () => '', usage: async () => parseAgyUsage(usageJson(0.9), NOW),
      out: s => { printed += s; }, err: s => { errors += s; }, ...extra});
    return {exec, done};
  };
  return {root, statePath, status, run, printed: () => printed, errors: () => errors};
}

describe('Antigravity quota', () => {
  it('reads both model groups from agy /usage and refuses a group that is low', () => {
    const u = parseAgyUsage(usageJson(0.1), NOW)!;
    expect(u.groups.map(g => [g.group, g.buckets.length])).toEqual([['gemini', 2], ['3p', 2]]);
    expect(agyBlocked(u, 'gemini', NOW)).toEqual({reason: 'Gemini models: 10% of the 5-hour window left', until: Date.parse('2026-10-21T18:00:00Z')});
    expect(agyBlocked(u, '3p', NOW)).toBeNull();
    // A window whose reset has passed no longer counts.
    expect(agyBlocked(u, 'gemini', Date.parse('2026-10-21T18:00:01Z'))).toBeNull();
    expect(agyQuotaNotes(u, NOW, () => '6 PM')).toEqual(['Gemini models low until 6 PM']);
    expect(parseAgyUsage('not json')).toBeNull();
  });

  it('shows Antigravity in the live worker status, with low groups and group-tagged outages', () => {
    const low = buildWorkerStatus({}, NOW, parseAgyUsage(usageJson(0.9, 0.05), NOW));
    expect(low.summaryLine).toMatch(/Antigravity OK \(Claude and GPT models low until .+\)\./);
    expect(low.antigravityQuota?.groups).toHaveLength(2);
    const out = buildWorkerStatus({antigravity: {state: 'out', reason: 'quota', expiresAt: NOW + 3_600_000, evidence: '[3p] RESOURCE_EXHAUSTED', updatedAt: NOW}}, NOW);
    expect(out.summaryLine).toContain('Antigravity Claude and GPT models OUT (quota) until');
    expect(out.summaryLine).toMatch(/do not give Antigravity Claude and GPT models work; use Gemini\/Claude\. Gemini OK: tasks only via gemini\.md in your project folder \(never commit it\)\. Codex OK\. Claude OK\.$/);
    expect(out.providers.antigravity).toMatchObject({state: 'out'});
    // Never seen: the line stays as it was, and other outages do not point at Antigravity.
    expect(buildWorkerStatus({}, NOW).summaryLine).toBe('Live worker status: Gemini OK: tasks only via gemini.md in your project folder (never commit it). Codex OK. Claude OK.');
    expect(buildWorkerStatus({codex: {state: 'out', reason: 'quota', expiresAt: NOW + 60_000, evidence: 'x', updatedAt: NOW}}, NOW, parseAgyUsage(usageJson(0.9), NOW)).summaryLine)
      .toMatch(/use Gemini\/Claude\. Gemini OK: tasks only via gemini\.md in your project folder \(never commit it\)\. Claude OK\. Antigravity OK\.$/);
  });

  it('keeps a stop until its weekly reset days away, from /usage or from "Resets in 102h15m20s"', () => {
    expect(agyResetAt('error: Individual quota reached. Please upgrade. Resets in 102h15m20s.', NOW)).toBe(NOW + (102 * 3600 + 15 * 60 + 20) * 1000);
    expect(agyResetAt('Resets in 45m', NOW)).toBe(NOW + 45 * 60_000);
    expect(agyResetAt('429 Too Many Requests', NOW)).toBeUndefined();
    const f = fixture(), weekly = NOW + 102 * 3_600_000, reporter = agyReporter(f.root, 'global', NOW);
    recordAgyOutage(f.statePath, reporter, '3p', 'Agent gateway (claude-opus) stopped: Resets in 102h.', weekly, () => NOW);
    expect(f.status().out.antigravity).toMatchObject({reason: 'quota', expiresAt: weekly});
    expect(buildWorkerStatus({antigravity: {state: 'out', reason: 'quota', expiresAt: weekly, evidence: '[3p] x', updatedAt: NOW}}, NOW).summaryLine).not.toMatch(/until \d+:\d+ [AP]M:/);
    // Never past 8 days.
    recordAgyOutage(f.statePath, reporter, '3p', 'later', NOW + 30 * 86_400_000, () => NOW);
    expect(f.status().out.antigravity!.expiresAt).toBeLessThanOrEqual(NOW + 8 * 86_400_000);
  });

  it('finds only real quota error lines', () => {
    for (const error of ['Error: RESOURCE_EXHAUSTED: quota exceeded for gemini-4-hydrogen-high', 'RESOURCE_EXHAUSTED: quota for Gemini models',
      'You have exhausted your capacity on this model.', 'Error: 429 from the model server', '429 Too Many Requests'])
      expect(agyLimitLine(`working\n${error}\n`)).toBe(error);
    // Answers about code or APIs mention quotas, limits and 429s without being an error.
    for (const prose of ['edited src/quota.ts', 'The quota group is nearly exhausted.', 'The gateway returns HTTP 429 to the caller.',
      'asking costs no rate limit', 'I checked the rate limit code in gateway.ts.', '[Agent Bridge] If your usage limit stops you'])
      expect(agyLimitLine(prose)).toBeNull();
    expect(agyLimitLine('Error: 429 from the model server\nretrying\nError: RESOURCE_EXHAUSTED: quota exceeded')).toBe('Error: RESOURCE_EXHAUSTED: quota exceeded');
  });

  it('finds agy in OAB_AGY_BINARY, PATH, or the Gemini app', () => {
    expect(findAgyBinary({OAB_AGY_BINARY: '/x/agy'}, () => false)).toBe('/x/agy');
    expect(findAgyBinary({PATH: '/a:/b'}, p => p === '/b/agy')).toBe('/b/agy');
    expect(findAgyBinary({PATH: ''}, p => p.startsWith('/Applications/Gemini.app'))).toBe('/Applications/Gemini.app/Contents/Helpers/agy');
    expect(findAgyBinary({PATH: ''}, () => false)).toBeNull();
  });
});

describe('oab antigravity run', () => {
  it('parses options, model aliases and the prompt', () => {
    expect(parseAgyRunArgs(['-m', 'sonnet', '--mode', 'plan', '--effort', 'high', '--', 'review', '--this'])).toMatchObject({model: 'claude-sonnet-4-6', mode: 'plan', effort: 'high', prompt: 'review --this'});
    expect(parseAgyRunArgs(['fix', 'it'])).toMatchObject({model: 'gemini-4-hydrogen-high', mode: 'plan', force: false, prompt: 'fix it'});
    expect(() => parseAgyRunArgs(['--mode', 'yolo', 'x'])).toThrow(/plan or accept-edits/);
    expect(() => parseAgyRunArgs(['--bogus', 'x'])).toThrow(/Unknown option/);
    expect(() => parseAgyRunArgs(['--model', 'flash'])).toThrow(/prompt is required/);
  });

  it('reads what a run did from its stream-json events', () => {
    expect(parseAgyStream(stream())).toEqual({conversationId: 'c-1234567890', status: 'SUCCESS', response: 'Done now.', files: ['/w/a.ts'], commands: ['npm test'],
      denied: ['RunCommand'], lastText: 'Done now.', totalTokens: 1234});
  });

  it('runs headless agy with a progress file and its Claude contact, and records nothing on success', async () => {
    const f = fixture(), {exec, done} = f.run(['--model', 'flash-low', '--mode', 'accept-edits', '--', 'fix the parser'], {code: 0, stdout: stream()}, {claudeContact: async () => 'claude-1'});
    expect(await done).toBe(0);
    const [binary, args, , env] = exec.mock.calls[0];
    expect(binary).toBe('agy');
    expect(args).toEqual(['-p', expect.stringMatching(/^\[Agent Bridge\] Your Claude partner .*clientId="claude-1".*overwrite .*antigravity-progress-.*\.md.*\n\nfix the parser$/s),
      '--model', 'gemini-4-hydrogen-low', '--output-format', 'stream-json', '--mode', 'accept-edits', '--add-dir', join(f.root, 'handoffs')]);
    expect(args[1]).toContain(AGY_NO_TERMINAL);
    expect(env).toMatchObject({OAB_AGY_RUN: '1', OAB_CLAUDE_CONTACT: 'claude-1', OAB_AGY_PROGRESS: expect.stringContaining('antigravity-progress-')});
    expect(f.printed()).toContain('[oab antigravity run] conversation c-1234567890 · model gemini-4-hydrogen-low · status SUCCESS · tokens 1234 · edited /w/a.ts');
    expect(f.status()).toEqual({out: {}, notices: []});
  });

  it('defaults to a read-only run and warns agy off terminal commands unless permissions are skipped', async () => {
    const f = fixture(), plan = f.run(['review it'], {code: 0, stdout: stream()});
    expect(await plan.done).toBe(0);
    const [, args] = plan.exec.mock.calls[0];
    expect(args).toEqual(['-p', expect.stringContaining(`${AGY_NO_TERMINAL} This run is read-only`), '--model', 'gemini-4-hydrogen-high', '--output-format', 'stream-json', '--mode', 'plan']);
    const skip = f.run(['--skip-permissions', 'review it'], {code: 0, stdout: stream()});
    expect(await skip.done).toBe(0);
    expect(skip.exec.mock.calls[0][1][1]).not.toContain(AGY_NO_TERMINAL);
  });

  it('refuses to start when the model group is low, names the group that still has quota, and can be forced', async () => {
    const f = fixture(), low = async () => parseAgyUsage(usageJson(0.1), NOW);
    const refused = f.run(['fix it'], {code: 0, stdout: stream()}, {usage: low});
    expect(await refused.done).toBe(AGY_PREFLIGHT_EXIT);
    expect(refused.exec).not.toHaveBeenCalled();
    expect(f.errors()).toContain('not started. Gemini models: 10% of the 5-hour window left');
    expect(f.errors()).toContain('Claude and GPT models still have quota');
    expect(await f.run(['--model', 'sonnet', 'fix it'], {code: 0, stdout: stream()}, {usage: low}).done).toBe(0);
    const forced = f.run(['--oab-force', 'fix it'], {code: 0, stdout: stream()}, {usage: low});
    expect(await forced.done).toBe(0);
    expect(forced.exec.mock.calls[0][1]).not.toContain('--oab-force');
  });

  it('on a quota stop writes the takeover note and records the outage for that model group', async () => {
    const f = fixture();
    const {exec, done} = f.run(['fix the parser'], {code: 1, stdout: stream('ERROR', ''), stderr: 'Error: RESOURCE_EXHAUSTED: quota exceeded for gemini-4-hydrogen-high\n'},
      {usage: vi.fn().mockResolvedValueOnce(parseAgyUsage(usageJson(0.9), NOW)).mockResolvedValueOnce(parseAgyUsage(usageJson(0), NOW))});
    exec.mockImplementation(async (_b, _a, _c, env) => { writeFileSync(env.OAB_AGY_PROGRESS, 'Objective: parser\nDone: tokenizer\nNext: errors'); return {code: 1, stdout: stream('ERROR', ''), stderr: 'Error: RESOURCE_EXHAUSTED: quota exceeded\n'}; });
    expect(await done).toBe(1);
    expect(f.printed()).toContain('CLAUDE TAKEOVER HANDOFF: Antigravity stopped (Error: RESOURCE_EXHAUSTED: quota exceeded)');
    expect(f.printed()).toContain('Done: tokenizer');
    expect(f.printed()).toContain('Files Antigravity edited (kept on disk, not reverted): /w/a.ts');
    expect(f.printed()).toContain('oab antigravity run --conversation c-1234567890');
    const {out, notices} = f.status();
    expect(out.antigravity).toMatchObject({reason: 'quota', expiresAt: Date.parse('2026-10-21T18:00:00Z'), evidence: expect.stringMatching(/^\[gemini\] Headless Antigravity run .*takeover note .*antigravity-c-123456-/)});
    expect(notices).toEqual([expect.objectContaining({provider: 'antigravity', kind: 'outage'})]);
    // The record also refuses the next Gemini-model run when /usage cannot be read, but not a Claude-model one.
    const next = f.run(['again'], {code: 0, stdout: stream()}, {usage: async () => null});
    expect(await next.done).toBe(AGY_PREFLIGHT_EXIT);
    expect(await f.run(['-m', 'opus', 'again'], {code: 0, stdout: stream()}, {usage: async () => null}).done).toBe(0);
  });

  it('fails a SUCCESS run that ended with no answer, and names the blocked tool', async () => {
    const f = fixture(), {done} = f.run(['list the folder'], {code: 0, stdout: stream('SUCCESS', '')});
    expect(await done).toBe(1);
    expect(f.errors()).toContain('oab antigravity run: failed: agy ended its turn with no answer after a blocked tool (RunCommand)');
    expect(f.printed()).toContain('CLAUDE TAKEOVER HANDOFF: Antigravity stopped (agy ended its turn with no answer after a blocked tool (RunCommand))');
    expect(f.status()).toEqual({out: {}, notices: []});
  });

  it('records nothing but the takeover note for an ordinary failure', async () => {
    const f = fixture(), {done} = f.run(['fix it'], {code: 2, stdout: '', stderr: 'unknown model'});
    expect(await done).toBe(2);
    expect(f.printed()).toContain('CLAUDE TAKEOVER HANDOFF: Antigravity stopped (agy exited 2: unknown model)');
    expect(f.status()).toEqual({out: {}, notices: []});
  });
});

describe('Antigravity edit ledger hook', () => {
  it('snapshots the before-version of files agy edits, and ignores other tools', () => {
    const root = mkdtempSync(join(tmpdir(), 'agy-ledger-')), ledger = join(root, 'ledger'), file = join(root, 'a.ts');
    clean.push(() => rmSync(root, {recursive: true, force: true}));
    writeFileSync(file, 'old\n');
    const payload = (name: string, args: Record<string, unknown>) => JSON.stringify({toolCall: {name, args}, conversationId: 'conv-9', workspacePaths: [root], modelName: 'gemini-4-hydrogen-high'});
    const id = recordAgyEdit(payload('edit_file', {Path: 'a.ts', Target: 'old', Replacement: 'new'}), ledger)!;
    expect(id).toMatch(/^\d{8}T\d{6}-[0-9a-f]{6}$/);
    const entry = JSON.parse(readFileSync(join(ledger, 'ledger.jsonl'), 'utf8').trim());
    expect(entry).toMatchObject({id, agent: 'antigravity', session: 'conv-9', cwd: root, tool: 'edit_file', model: 'gemini-4-hydrogen-high', files: [{path: file, existed: true, sha256: expect.any(String)}]});
    expect(readFileSync(join(ledger, 'blobs', entry.files[0].sha256.slice(0, 2), entry.files[0].sha256), 'utf8')).toBe('old\n');
    expect(recordAgyEdit(payload('write_file', {Path: join(root, 'new.ts'), Content: 'x'}), ledger)).toMatch(/T/);
    expect(recordAgyEdit(payload('read_file', {Path: file}), ledger)).toBeNull();
    expect(recordAgyEdit('garbage', ledger)).toBeNull();
    expect(ledgerIdsFor(ledger, 'conv-9')).toHaveLength(2);
    expect(ledgerIdsFor(ledger, 'other')).toEqual([]);
  });
});
