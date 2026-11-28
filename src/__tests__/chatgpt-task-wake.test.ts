import {describe, expect, it} from 'vitest';
import {tasksForChatGPT} from '../gemini-web/chatgpt-task-wake.js';

const initial = '- [11-27 16:00] Claude: open task';
const claude = '- [11-27 16:01] Claude: review the patch';
const doc = (blocks: string[]) => ['# gemini.md · meeting room', ...blocks].join('\n\n');
const taskBlock = (opts: {id?: string; status?: string; chatgpt?: string | false; log?: string[]} = {}) => [
  `## TASK ${opts.id ?? 't1'} · status: ${opts.status ?? 'open'}`,
  'From: user → Claude chat "AgentBridge" (chair)',
  ...(opts.chatgpt === false ? [] : [opts.chatgpt ?? 'ChatGPT: chat "x"']),
  'Objective: test wake',
  '### Result',
  '### Log',
  ...(opts.log ?? [initial]),
].join('\n');
const baseline = () => tasksForChatGPT(undefined, doc([taskBlock()])).next;

describe('tasksForChatGPT', () => {
  it('records the first look as a baseline without sending', () => {
    const text = doc([taskBlock()]);
    const res = tasksForChatGPT(undefined, text);
    expect(res.sends).toEqual([]);
    expect(res.next.t1).toEqual([expect.stringMatching(/^[0-9a-f]{16}$/)]);
    expect(tasksForChatGPT(res.next, text)).toEqual({next: res.next, sends: []});
  });

  it('sends only the new Claude line on the named thread and does not resend it', () => {
    const text = doc([taskBlock({log: [initial, claude]})]);
    const res = tasksForChatGPT(baseline(), text);
    expect(res.sends).toEqual([{
      task: 't1', thread: 'x',
      header: ['## TASK t1 · status: open', 'From: user → Claude chat "AgentBridge" (chair)', 'ChatGPT: chat "x"', 'Objective: test wake'],
      lines: [claude],
    }]);
    expect(tasksForChatGPT(res.next, text).sends).toEqual([]);
  });

  it('ignores ChatGPT answers even when they contain a wake tag', () => {
    const prev = baseline();
    const text = doc([taskBlock({log: [initial, '- [11-27 16:01] ChatGPT: @ChatGPT answer', '- [11-27 16:02] ChatGPT (peer): @chair done']})]);
    expect(tasksForChatGPT(prev, text)).toEqual({next: prev, sends: []});
  });

  it('ignores Gemini lines unless they explicitly tag ChatGPT', () => {
    const prev = baseline();
    const progress = '- [11-27 16:01] Gemini: progress';
    const tagged = '- [11-27 16:02] Gemini (c_d49651caadc65d24): @ChatGPT review';
    const quiet = tasksForChatGPT(prev, doc([taskBlock({log: [initial, progress]})]));
    expect(quiet).toEqual({next: prev, sends: []});
    const res = tasksForChatGPT(quiet.next, doc([taskBlock({log: [initial, progress, tagged]})]));
    expect(res.sends).toHaveLength(1);
    expect(res.sends[0]).toMatchObject({task: 't1', thread: 'x', lines: [tagged]});
  });

  it('does not send from done or blocked tasks, but sends from doing tasks', () => {
    const res = tasksForChatGPT({}, doc([
      taskBlock({id: 'done', status: 'done'}),
      taskBlock({id: 'blocked', status: 'blocked: waiting'}),
      taskBlock({id: 'doing', status: 'doing'}),
    ]));
    expect(res.sends.map(s => s.task)).toEqual(['doing']);
    expect(Object.keys(res.next)).toEqual(['done', 'blocked', 'doing']);
  });

  it('ignores tasks without a ChatGPT header, including mentions in the log', () => {
    const res = tasksForChatGPT({}, doc([
      taskBlock({chatgpt: false, log: [initial, '- [11-27 16:01] Claude: ChatGPT: chat "x"']}),
    ]));
    expect(res).toEqual({next: {}, sends: []});
  });

  it('extracts the existing chat URL from the ChatGPT header', () => {
    const chatUrl = 'https://chatgpt.com/c/11111111-2222-4333-8444-555555555555';
    const res = tasksForChatGPT({}, doc([taskBlock({chatgpt: `ChatGPT: chat "x" (${chatUrl})`})]));
    expect(res.sends).toHaveLength(1);
    expect(res.sends[0]).toMatchObject({task: 't1', thread: 'x', chatUrl, lines: [initial]});
  });
});
