import {mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {GeminiFileWatch, geminiFileWakeText, hashMeetingContent, waitForMeetingChange} from '../gemini-web/gemini-file-watch.js';
import {meetingNews, newsNotice} from '../gemini-web/meeting-news.js';
import {IdleGate, NativeAppCoordinator, type AxNode, type GeminiDriver} from '../gemini-web/native-app.js';
import {NativeWorkflow} from '../gemini-web/native-workflow.js';
import {GeminiWebStore} from '../gemini-web/store.js';

let dir = '';
afterEach(() => {
  vi.unstubAllEnvs();
  if (dir) rmSync(dir, {recursive: true, force: true});
  dir = '';
});

function fakeDriver(title: string, folderName: string) {
  let composerValue = '';
  const transcript: string[] = [];
  const sent: string[] = [];
  const tree = (): AxNode[] => [
    {path: '0', role: 'AXWindow', title: `Gemini — ${title}`},
    {path: '0/0', role: 'AXOutline', title: 'Sidebar'},
    {path: '0/0/0', role: 'AXButton', title},
    ...transcript.map((t, i) => ({path: `0/1/${i}`, role: 'AXStaticText', value: t})),
    {path: '0/2/0/0', role: 'AXTextArea', placeholder: 'Enter your prompt for Gemini', value: composerValue},
    {path: '0/2/1', role: 'AXButton', title: folderName},
    {path: '0/2/2', role: 'AXButton', id: 'send_button', title: 'Submit', enabled: true},
  ];
  const driver: GeminiDriver = {
    activate: async () => undefined,
    tree: async () => tree(),
    press: async (p) => {
      if (p === '0/2/2') {
        sent.push(composerValue);
        transcript.push(composerValue);
        composerValue = '';
      }
    },
    type: async (_p, _r, text) => { composerValue = text; return text; },
    setText: async (_p, _r, text) => { composerValue = text; return text; },
    clear: async () => { composerValue = ''; },
    key: async () => undefined,
    frontApp: async () => '/Applications/Visual Studio Code.app',
    restore: async () => undefined,
  };
  return {driver, sent};
}

describe('GeminiFileWatch & native meeting wake', () => {
  it('ignores baseline and Gemini-only log appends, but wakes immediately on Claude/Codex edits', () => {
    dir = mkdtempSync(join(tmpdir(), 'gemini-file-watch-'));
    const proj = join(dir, 'HackPrinceton');
    mkdirSync(proj);
    const file = join(proj, 'gemini.md');
    const state = join(dir, 'watch.json');
    let now = Date.now() + 60_000;
    const watch = new GeminiFileWatch(state, 2_000, 15_000, () => now);
    const target = {title: 'HackPrinceton', folder: proj};

    // Baseline scan: never wakes.
    writeFileSync(file, '# gemini.md\n## TASK t1 · status: open\n### Log\n- [11-26 16:00] Claude: init\n');
    watch.scan([target]);
    expect(watch.pending()).toEqual([]);

    // Gemini appends its own reply: fullSha256 changes, nonGeminiSha256 does NOT -> zero self-wake!
    now += 5_000;
    writeFileSync(file, '# gemini.md\n## TASK t1 · status: open\n### Log\n- [11-26 16:00] Claude: init\n- [11-26 16:01] Gemini: done\n');
    utimesSync(file, new Date(now), new Date(now - 3_000));
    watch.scan([target]);
    expect(watch.pending()).toEqual([]);

    // Claude adds a new task: waits for 2s settle, then queues exactly 1 wake.
    now += 5_000;
    writeFileSync(file, '# gemini.md\n## TASK t1 · status: open\n### Log\n- [11-26 16:00] Claude: init\n- [11-26 16:01] Gemini: done\n- [11-26 16:02] Claude: follow-up task\n');
    utimesSync(file, new Date(now), new Date(now - 500));
    watch.scan([target]);
    expect(watch.pending()).toEqual([]); // still settling (< 2s)

    now += 2_000;
    watch.scan([target]);
    const pending = watch.pending();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({file, title: 'HackPrinceton', folder: proj});
    expect(geminiFileWakeText(pending[0])).toContain(file);
    expect(geminiFileWakeText(pending[0])).toContain(pending[0].sha256.slice(0, 8));

    // The notice names who wrote to whom, never Gemini by default.
    expect(newsNotice('HackPrinceton', watch.pending()[0].news!)).toEqual({title: 'Claude · HackPrinceton', body: 'follow-up task'});
    const log = '## TASK t2 · status: doing\nFrom: user → Claude chat "x" (chair, session 11111111-1111-4111-8111-111111111111)\n### Log\n[16:00] Claude (11111111-1111-4111-8111-111111111111): start\n';
    const seen = meetingNews(log).lines;
    expect(newsNotice('Cloud', meetingNews(`${log}[16:03] Claude (11111111-1111-4111-8111-111111111111): @Codex take the backup part\n- [16:04] Claude: noted\n`, seen).news))
      .toEqual({title: 'Claude → Codex · Cloud', body: 'take the backup part (+1 dòng khác)'});
    expect(meetingNews(`${log}- [16:05] Codex: @chair done\n`, seen).news[0]).toMatchObject({from: 'Codex', to: 'Claude', text: 'done'});

    // Symlink gemini.md is never followed.
    const linkProj = join(dir, 'Linked');
    mkdirSync(linkProj);
    symlinkSync(file, join(linkProj, 'gemini.md'));
    watch.scan([{title: 'Linked', folder: linkProj}]);
    expect(watch.pending()).toHaveLength(1);

    watch.done(pending[0]);
    expect(new GeminiFileWatch(state, 2_000, 15_000, () => now).pending()).toEqual([]);
  });

  it('delivers compact wake via NativeAppCoordinator when bound project gemini.md changes (only with OAB_GEMINI_UI_WAKE=1)', async () => {
    vi.stubEnv('OAB_GEMINI_UI_WAKE', '1');
    dir = mkdtempSync(join(tmpdir(), 'gemini-native-wake-'));
    const proj = join(dir, 'HackPrinceton');
    mkdirSync(proj);
    const file = join(proj, 'gemini.md');
    writeFileSync(file, '# gemini.md\n');
    const statePath = join(dir, 'gemini-web.sqlite');
    let now = Date.now() + 60_000;

    const nw = new NativeWorkflow(statePath + '.native.sqlite', () => now);
    nw.bind({project: proj, folder: proj, title: 'HackPrinceton', account: 'test@example.com', status: 'active', evidence: 'test'});
    nw.enable();
    nw.close();

    const store = new GeminiWebStore(statePath);
    const {driver, sent} = fakeDriver('HackPrinceton', 'HackPrinceton');
    const coord = new NativeAppCoordinator(store, {
      statePath,
      driver,
      idle: new IdleGate(async () => 300, () => now),
      away: async () => true,
      inGemini: async () => false,
      now: () => now,
      deliverOpts: {settleMs: 10, confirmMs: 1500},
    });

    try {
      // Baseline scan: 0 wakes sent.
      await coord.wakeGeminiMeetings();
      expect(sent).toHaveLength(0);

      // Claude writes a new task -> settles -> coordinator wakes Gemini Mac App directly!
      now += 5_000;
      const updated = '# gemini.md\n## TASK t2 · status: open\n- [11-26 16:50] Claude: please review\n';
      writeFileSync(file, updated);
      utimesSync(file, new Date(now), new Date(now - 3_000));
      await coord.wakeGeminiMeetings();
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain(file);
      expect(sent[0]).toContain(hashMeetingContent(updated).fullSha256.slice(0, 8));

      // Next tick with no further changes: 0 additional wakes sent.
      now += 5_000;
      await coord.wakeGeminiMeetings();
      expect(sent).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  it('tolerates SwiftUI AXError -25205 when switching sidebar chats and pressing Send', async () => {
    const {sendMeetingWake} = await import('../gemini-web/native-app.js');
    let activeChat = 'OtherChat';
    let composerValue = '';
    const transcript: string[] = [];
    let returnPressed = 0;

    const tree = (): AxNode[] => [
      {path: '0', role: 'AXWindow', title: `Gemini — ${activeChat}`},
      {path: '0/0', role: 'AXOutline', title: 'Sidebar'},
      {path: '0/0/0', role: 'AXButton', title: 'OtherChat'},
      {path: '0/0/1', role: 'AXButton', title: 'job-apply-os-2'},
      ...transcript.map((t, i) => ({path: `0/1/${i}`, role: 'AXStaticText', value: t})),
      {path: '0/2/0/0', role: 'AXTextArea', placeholder: 'Enter your prompt for Gemini', value: composerValue},
      {path: '0/2/1', role: 'AXButton', title: activeChat === 'job-apply-os-2' ? 'job-apply-os' : 'OtherFolder'},
      {path: '0/2/2', role: 'AXButton', id: 'send_button', title: 'Submit', enabled: true},
    ];
    const driver: GeminiDriver = {
      activate: async () => undefined,
      tree: async () => tree(),
      press: async (p) => {
        if (p === '0/0/1') {
          activeChat = 'job-apply-os-2';
          throw new Error('Gemini driver: press-failed: -25205');
        }
        if (p === '0/0/0') {
          activeChat = 'OtherChat';
          throw new Error('Gemini driver: press-failed: -25205');
        }
        if (p === '0/2/2') {
          throw new Error('Gemini driver: press-failed: -25205');
        }
      },
      type: async (_p, _r, text) => { composerValue = text; return text; },
      setText: async (_p, _r, text) => { composerValue = text; return text; },
      clear: async () => { composerValue = ''; },
      key: async (k) => {
        if (k === 'return') {
          returnPressed++;
          transcript.push(composerValue);
          composerValue = '';
        }
      },
      frontApp: async () => '/Applications/Visual Studio Code.app',
      restore: async () => undefined,
    };

    const res = await sendMeetingWake(
      driver,
      {title: 'job-apply-os-2', folder: '/Users/phanan/job-apply-os'},
      {file: '/Users/phanan/job-apply-os/gemini.md', sha256: 'f218089daca9a75a'},
      {settleMs: 10, confirmMs: 1500},
    );
    expect(res).toEqual({state: 'sent'});
    expect(returnPressed).toBe(1);
    expect(activeChat).toBe('OtherChat');
  });

  it('waitForMeetingChange ignores Gemini-only log lines, wakes on a Claude edit, and times out cleanly', async () => {
    dir = mkdtempSync(join(tmpdir(), 'gemini-wait-'));
    const file = join(dir, 'gemini.md'), base = '## TASK t1 · status: open\n### Log\n';
    writeFileSync(file, base);
    const after = hashMeetingContent(base).nonGeminiSha256, fast = {pollMs: 20, settleMs: 0};
    writeFileSync(file, base + '- [11-26 21:00] Gemini: done\n');
    expect((await waitForMeetingChange(file, after, 150, fast)).changed).toBe(false);
    setTimeout(() => writeFileSync(file, base + '- [11-26 21:01] Claude: next step\n'), 50);
    const r = await waitForMeetingChange(file, after, 2_000, fast);
    expect(r.changed).toBe(true);
    expect(r.nonGeminiSha256).not.toBe(after);
  });
});
