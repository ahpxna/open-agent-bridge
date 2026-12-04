import {describe, expect, it} from 'vitest';
import {chatsToWake} from '../gemini-web/gemini-web-wake.js';

const CHAT_A = 'd49651caadc65d24';
const CHAT_B = '90989575a3c7b3d1';

const doc = (blocks: string[]) => ['# gemini.md · meeting room', ...blocks].join('\n\n');

const taskBlock = (opts: {
  id: string;
  status?: string;
  from?: string;
  gemini?: string;
  body?: string[];
  log?: string[];
}) =>
  [
    `## TASK ${opts.id} · status: ${opts.status ?? 'open'}`,
    opts.from ?? 'From: user → Claude chat "AgentBridge" (chair, session 7b41bb18-cc89-4810-833c-8d54bd4efd93)',
    ...(opts.gemini ? [opts.gemini] : []),
    ...(opts.body ?? ['Objective: test wake']),
    '### Result',
    '### Log',
    ...(opts.log ?? ['- [11-27 16:00] Claude: mở việc']),
  ].join('\n');

describe('chatsToWake', () => {
  it('establishes baseline on empty prev without waking any chat', () => {
    const text = doc([
      taskBlock({id: 't1', gemini: `Gemini: chat "AgentBridge" (c_${CHAT_A})`}),
    ]);
    const res = chatsToWake(undefined, text);
    expect(res.chats).toEqual([]);
    expect(Object.keys(res.next)).toEqual(['t1']);
    expect(res.next.t1).toMatch(/^[0-9a-f]{64}$/);
  });

  it('does not spam wake on untagged non-chair progress, and wakes on explicit @Gemini or when Gemini is chair', () => {
    const baseText = doc([
      taskBlock({id: 't1', gemini: `Gemini: chat "AgentBridge" (c_${CHAT_A})`}),
    ]);
    const base = chatsToWake(undefined, baseText);

    const geminiReply = doc([
      taskBlock({
        id: 't1',
        gemini: `Gemini: chat "AgentBridge" (c_${CHAT_A})`,
        log: [
          '- [11-27 16:00] Claude: mở việc',
          `- [11-27 16:01] Gemini: @Gemini tự nhắc mình`,
          `- [11-27 16:02] Gemini (c_${CHAT_A}): xong bước 1`,
        ],
      }),
    ]);
    const afterGemini = chatsToWake(base.next, geminiReply);
    expect(afterGemini.chats).toEqual([]);
    expect(afterGemini.next.t1).toBe(base.next.t1);

    const untaggedProgress = doc([
      taskBlock({
        id: 't1',
        gemini: `Gemini: chat "AgentBridge" (c_${CHAT_A})`,
        log: [
          '- [11-27 16:00] Claude: mở việc',
          '- [11-27 16:03] Codex: tiến độ nội bộ không tag @GeminiOther hay @Gemini-cli',
        ],
      }),
    ]);
    const afterProgress = chatsToWake(afterGemini.next, untaggedProgress);
    expect(afterProgress.chats).toEqual([]);
    expect(afterProgress.next.t1).toBe(base.next.t1);

    const taggedReply = doc([
      taskBlock({
        id: 't1',
        gemini: `Gemini: chat "AgentBridge" (c_${CHAT_A})`,
        log: [
          '- [11-27 16:00] Claude: mở việc',
          '- [11-27 16:05] Claude: @Gemini làm tiếp bước 2',
        ],
      }),
    ]);
    const afterTagged = chatsToWake(afterProgress.next, taggedReply);
    expect(afterTagged.chats).toEqual([{chat: CHAT_A, task: 't1'}]);
    expect(afterTagged.next.t1).not.toBe(base.next.t1);

    const chairFrom = `From: user → Gemini chat (chair, c_${CHAT_A})`;
    const chairBase = chatsToWake(undefined, doc([taskBlock({id: 't-chair', from: chairFrom, log: []})]));
    const chairUpdate = doc([taskBlock({id: 't-chair', from: chairFrom, log: ['- [11-27 16:06] Codex: xong bước 1']})]);
    expect(chatsToWake(chairBase.next, chairUpdate).chats).toEqual([{chat: CHAT_A, task: 't-chair'}]);
  });

  it('uses the explicit Gemini chair before a worker chat in the Gemini header', () => {
    const base = chatsToWake(undefined, doc([taskBlock({id: 'seed'})]));

    const text = doc([
      taskBlock({id: 'seed'}),
      taskBlock({
        id: 'prefer-gemini-line',
        status: 'doing',
        from: `From: user → Gemini chat (c_${CHAT_B})`,
        gemini: `Gemini: chat "AgentBridge" (c_${CHAT_A})`,
      }),
      taskBlock({
        id: 'fallback-from-line',
        status: 'open',
        from: `From: user → Gemini chat (c_${CHAT_B})`,
      }),
      taskBlock({
        id: 'no-chat-id',
        status: 'open',
        gemini: 'Gemini: chat "AgentBridge"',
      }),
    ]);

    const res = chatsToWake(base.next, text);
    expect(res.chats).toEqual([
      {chat: CHAT_B, task: 'prefer-gemini-line'},
      {chat: CHAT_B, task: 'fallback-from-line'},
    ]);
    expect(Object.keys(res.next)).toEqual([
      'seed',
      'prefer-gemini-line',
      'fallback-from-line',
      'no-chat-id',
    ]);
  });

  it('ignores done and blocked tasks while still recording their hashes in next', () => {
    const base = chatsToWake(undefined, doc([taskBlock({id: 'seed'})]));

    const text = doc([
      taskBlock({id: 'seed'}),
      taskBlock({id: 't-done', status: 'done', gemini: `Gemini: c_${CHAT_A}`, log: ['- [11-27 16:00] Claude: @Gemini xong']}),
      taskBlock({id: 't-blocked', status: 'blocked: waiting', gemini: `Gemini: c_${CHAT_B}`, log: ['- [11-27 16:00] Claude: @Gemini kẹt']}),
      taskBlock({id: 't-open', status: 'open', gemini: `Gemini: c_${CHAT_A}`, log: ['- [11-27 16:00] Claude: @Gemini mở việc']}),
    ]);

    const res = chatsToWake(base.next, text);
    expect(res.chats).toEqual([{chat: CHAT_A, task: 't-open'}]);
    expect(res.next['t-done']).toMatch(/^[0-9a-f]{64}$/);
    expect(res.next['t-blocked']).toMatch(/^[0-9a-f]{64}$/);
  });

  it('does not wake on chat id mentioned only inside ### Log', () => {
    const base = chatsToWake(undefined, doc([taskBlock({id: 'seed'})]));
    const text = doc([
      taskBlock({id: 'seed'}),
      taskBlock({
        id: 'log-only-id',
        log: [`- [11-27 16:10] Claude: Gemini: c_${CHAT_A}`],
      }),
    ]);

    const res = chatsToWake(base.next, text);
    expect(res.chats).toEqual([]);
  });

  it('never wakes Gemini web from ChatGPT completion or held-chair log lines', () => {
    const from = `From: user → Gemini task chat "AgentBridge" (acting chair, c_${CHAT_A}; Claude resting)`;
    const base = chatsToWake(undefined, doc([taskBlock({id:'g', from, log:[]})]));
    const answered = doc([taskBlock({id:'g', from, log:['- [11-30 12:00] ChatGPT (peer): @chair @Gemini answer']})]);
    expect(chatsToWake(base.next, answered, () => true).chats).toEqual([]);
    const held = doc([taskBlock({id:'g', from, log:['- [11-30 12:01] bridge: chair 11111111-1111-4111-8111-111111111111 not reachable; wake held']})]);
    expect(chatsToWake(base.next, held, () => false).chats).toEqual([]);
    const tagged = doc([taskBlock({id:'g', from, log:['- [11-30 12:02] Gemini: @Codex review']})]);
    expect(chatsToWake(base.next, tagged, () => true).chats).toEqual([]);
    const claude = doc([taskBlock({id:'c', gemini:`Gemini: c_${CHAT_A}`, log:[]})]);
    const cb = chatsToWake(undefined, claude);
    expect(chatsToWake(cb.next, claude.replace('### Log', '### Log\n- [11-30 12:02] ChatGPT: @chair answer')).chats).toEqual([]);
  });
});
