import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, describe, expect, it} from 'vitest';
import {appendLog, archiveDone, showTask} from '../gemini-web/meeting-file.js';
import {parseMeetingFile} from '../gemini-web/meeting-watch.js';

let dir = '';
afterEach(() => {
  if (dir) rmSync(dir, {recursive: true, force: true});
  dir = '';
});

describe('meeting-file', () => {
  it('showTask returns header + tail Log lines with cut marker and undefined for unknown id', () => {
    const text = [
      '# gemini.md',
      '',
      '## TASK t-one · status: open',
      'From: Claude chat "AgentBridge"',
      'Objective: test',
      '### Result',
      '### Log',
      '- [11-26 10:00] Claude: line 1',
      '- [11-26 10:01] Gemini: line 2',
      '- [11-26 10:02] Claude: line 3',
      '- [11-26 10:03] Gemini: line 4',
      '- [11-26 10:04] Claude: line 5',
      '',
      '## TASK t-two · status: done',
      '### Log',
      '- [11-26 11:00] Claude: done',
    ].join('\n');

    const cut = showTask(text, 't-one', 2);
    expect(cut).toBeDefined();
    expect(cut).toContain('## TASK t-one · status: open');
    expect(cut).toContain('### Log\n(3 earlier Log lines)\n- [11-26 10:03] Gemini: line 4\n- [11-26 10:04] Claude: line 5');
    expect(cut).not.toContain('line 1');
    expect(cut).not.toContain('t-two');

    const full = showTask(text, 't-one', 8);
    expect(full).toContain('line 1');
    expect(full).not.toContain('earlier Log lines');

    expect(showTask(text, 'missing-task')).toBeUndefined();
  });

  it('appendLog adds timestamped one-line entry, updates status, and guards concurrent renames', () => {
    dir = mkdtempSync(join(tmpdir(), 'meeting-file-append-'));
    const file = join(dir, 'gemini.md');
    writeFileSync(file, [
      '# gemini.md',
      '',
      '## TASK t-append · status: open',
      'Objective: append test',
      '### Result',
      '',
      '## TASK t-other · status: open',
      '### Log',
      '- [11-26 12:00] Claude: keep me',
      '',
    ].join('\n'));

    const fixedNow = () => new Date(2026, 10, 26, 22, 15).getTime();
    const sha = appendLog(file, 't-append', 'Gemini (c_0123456789abcdef)', 'hello\nworld   from test', 'doing', {now: fixedNow});
    expect(sha).toMatch(/^[0-9a-f]{64}$/);
    const after = readFileSync(file, 'utf8');
    expect(after).toContain('## TASK t-append · status: doing');
    expect(after).toContain('### Log\n- [11-26 22:15] Gemini (c_0123456789abcdef): hello world from test');
    expect(after).toContain('- [11-26 12:00] Claude: keep me');

    // Concurrent modification on both attempts must refuse to overwrite and throw.
    let muts = 0;
    expect(() =>
      appendLog(file, 't-append', 'Claude (7b41bb18)', 'should fail', undefined, {
        now: fixedNow,
        onBeforeRename: () => {
          muts++;
          writeFileSync(file, readFileSync(file, 'utf8') + `\n- [11-26 22:16] Claude: race ${muts}\n`);
        },
      }),
    ).toThrow(/changed concurrently/i);
    expect(muts).toBe(2);
  });

  it('appendLog once deduplicates an exact author and body prefix without changing the current digest', () => {
    dir = mkdtempSync(join(tmpdir(), 'meeting-file-once-'));
    const file = join(dir, 'gemini.md');
    writeFileSync(file, ['# gemini.md', '', '## TASK t-once · status: open', '### Log', '- [11-26 12:00] Claude: start', ''].join('\n'));
    const once = {author: 'ChatGPT (peer; direct wake)', prefix: '[wake abc123]'};
    const first = appendLog(file, 't-once', once.author, '[wake abc123] original completion', undefined,
      {now: () => new Date(2026, 10, 26, 22, 15).getTime(), once});
    const replay = appendLog(file, 't-once', once.author, '[wake abc123] replay with different text', undefined,
      {now: () => new Date(2026, 10, 26, 22, 16).getTime(), once});
    const after = readFileSync(file, 'utf8');
    expect(replay).toBe(first);
    expect(after.match(/ChatGPT \(peer; direct wake\):/g)).toHaveLength(1);
    expect(after).toContain('[wake abc123] original completion');
    expect(after).not.toContain('replay with different text');
  });

  it('archiveDone moves old done tasks to gemini-archive/<yyyy-mm>.md, skips duplicates and fresh/open tasks', () => {
    dir = mkdtempSync(join(tmpdir(), 'meeting-file-archive-'));
    const file = join(dir, 'gemini.md');
    const archiveDir = join(dir, 'gemini-archive');
    mkdirSync(archiveDir);
    writeFileSync(join(archiveDir, '2026-11.md'), '# gemini-archive 2026-11\n\n## TASK t-dup · status: done\nObjective: duplicate id\n### Log\n- [11-26 10:00] Claude: already archived\n');

    writeFileSync(file, [
      '# gemini.md',
      '',
      '## TASK t-old-done · status: done',
      'Objective: old done task',
      '### Log',
      '- [11-26 18:00] Claude: finished',
      '',
      '## TASK t-dup · status: done',
      'Objective: duplicate id',
      '### Log',
      '- [11-26 10:00] Claude: already archived',
      '',
      '## TASK t-fresh-done · status: done',
      '### Log',
      '- [11-26 21:30] Claude: just finished',
      '',
      '## TASK t-open · status: open',
      '### Log',
      '- [11-26 10:00] Claude: still open',
      '',
    ].join('\n'));

    const now = new Date(2026, 10, 26, 22, 0).getTime();
    const moved = archiveDone(file, now, 2 * 3_600_000);
    expect(moved).toEqual(['t-old-done', 't-dup']);

    const remainingIds = parseMeetingFile(readFileSync(file, 'utf8')).map(t => t.id);
    expect(remainingIds).toEqual(['t-fresh-done', 't-open']);

    const archived = readFileSync(join(archiveDir, '2026-11.md'), 'utf8');
    const archivedIds = parseMeetingFile(archived).map(t => t.id);
    expect(archivedIds).toEqual(['t-dup', 't-old-done']);
  });
});
