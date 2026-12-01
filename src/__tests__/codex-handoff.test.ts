import {mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, expect, it} from 'vitest';
import {findExactRollout, findRollout, findRolloutSince, readRollout, writeCodexHandoff} from '../gemini-web/codex-handoff.js';

const clean: Array<() => void> = [];
afterEach(() => { while (clean.length) clean.pop()!(); });
const thread = '01a15bb4-3b98-70f3-87f2-90680fd71911';
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'codex-handoff-')), home = join(root, 'codex'), cwd = join(root, 'project');
  clean.push(() => rmSync(root, {recursive: true, force: true}));
  const d = new Date(), dir = join(home, 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
  mkdirSync(dir, {recursive: true});mkdirSync(cwd);
  const since = Date.now() - 60_000, at = (ms: number) => new Date(ms).toISOString();
  const item = (ms: number, it: Record<string, unknown>) => ({timestamp: at(ms), type: 'event_msg', payload: {type: 'item_completed', thread_id: thread, item: it}});
  const records = [
    {timestamp: at(since - 600_000), type: 'session_meta', payload: {id: thread, cwd}},
    {timestamp: at(since - 500_000), type: 'event_msg', payload: {type: 'user_message', message: 'An earlier task'}},
    item(since - 400_000, {type: 'CommandExecution', command: ['/bin/zsh', '-lc', 'ls old'], exit_code: 0}),
    {timestamp: at(since + 1000), type: 'event_msg', payload: {type: 'user_message', message: 'Fix the parser error recovery'}},
    item(since + 2000, {type: 'FileChange', changes: {[join(cwd, 'src/parser.ts')]: {type: 'update'}, '/elsewhere/notes.md': {type: 'add'}}, status: 'completed'}),
    item(since + 3000, {type: 'CommandExecution', command: ['/bin/zsh', '-lc', 'npm test -- parser'], exit_code: 1}),
    item(since + 4000, {type: 'AgentMessage', content: [{type: 'Text', text: 'Tokenizer done; recovery still fails one test'}]}),
  ];
  const path = join(dir, `rollout-2026-10-20T19-45-01-${thread}.jsonl`);
  writeFileSync(path, records.map(r => JSON.stringify(r)).join('\n') + '\nnot json\n');
  return {root, home, cwd, since, path};
}

it('finds a chat rollout by thread, or the newest one in a folder since a run started', () => {
  const f = fixture();
  expect(findRollout(thread, f.home)).toBe(f.path);
  expect(findRollout('ffffffff-0000-0000-0000-000000000000', f.home)).toBeNull();
  expect(findRolloutSince(f.cwd, f.since - 120_000, f.home)).toBe(f.path);
  expect(findRolloutSince('/other', f.since - 120_000, f.home)).toBeNull();
  expect(findRolloutSince(f.cwd, statSync(f.path).mtimeMs + 60_000, f.home)).toBeNull();
  const aged=join(f.home,'sessions','2020','01','01');
  mkdirSync(aged,{recursive:true});
  const old=join(aged,`rollout-2020-01-01-${thread}.jsonl`);
  expect(findExactRollout(thread,f.home)).toBe(f.path);
  writeFileSync(old,readFileSync(f.path));
  expect(()=>findExactRollout(thread,f.home)).toThrow('Ambiguous exact rollout');
  rmSync(f.path);
  expect(findExactRollout(thread,f.home)).toBe(old);
  expect(findRollout(thread,f.home)).toBeNull();
});

it('reads only the stopped run: its prompt, changed files, commands with exit codes and last messages', () => {
  const f = fixture();
  for (const trace of [readRollout(f.path, f.since), readRollout(f.path)]) {
    expect(trace).toEqual({thread, cwd: f.cwd, objective: 'Fix the parser error recovery', filesChanged: ['src/parser.ts', '/elsewhere/notes.md'],
      commands: [{command: 'npm test -- parser', exit: 1}], lastMessages: ['Tokenizer done; recovery still fails one test'], aborted: null});
  }
});

it('writes a private takeover note that tells Claude to continue, not redo', () => {
  const f = fixture(), progress = join(f.root, 'progress.md');
  writeFileSync(progress, 'Done: tokenizer\nNext: recovery');
  const h = writeCodexHandoff({reason: 'usage limit reached', runtimeDir: join(f.root, 'runtime'), thread, rollout: f.path, since: f.since, progressFile: progress});
  expect(statSync(h.path).mode & 0o777).toBe(0o600);
  expect(readFileSync(h.path, 'utf8')).toBe(h.text + '\n');
  expect(h.text).toContain('CLAUDE TAKEOVER HANDOFF: Codex stopped (usage limit reached)');
  expect(h.text).toContain(`Codex chat ${thread} in ${f.cwd}`);
  expect(h.text).toContain('Files Codex changed (kept on disk, not reverted): src/parser.ts, /elsewhere/notes.md');
  expect(h.text).toContain('`npm test -- parser` → 1');
  expect(h.text).toContain('Done: tokenizer\nNext: recovery');
  expect(h.text).toContain('Do not re-confirm the objective, re-review finished steps');
  expect(h.text).not.toContain('ls old');
});
