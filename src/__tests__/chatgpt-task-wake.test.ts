import {mkdtempSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {completeChatGPTWait, parseChatGPTWaitId, readTaskWakeCaller, taskWakeCaller, tasksForChatGPT, writeTaskWakeRecord} from '../gemini-web/chatgpt-task-wake.js';
import {chatsToWake} from '../gemini-web/gemini-web-wake.js';
import {MeetingWatch} from '../gemini-web/meeting-watch.js';

vi.mock('../gemini-web/codex-accounts.js', () => ({macDialog: vi.fn(async () => ''), macNotify: vi.fn(async () => {})}));

let tempDir='';
afterEach(() => {vi.unstubAllGlobals(); if(tempDir)rmSync(tempDir,{recursive:true,force:true}); tempDir='';});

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

describe('direct ChatGPT TASK wake', () => {
  it('captures only a verified caller, persists its route, and wakes that exact Claude session idempotently', async () => {
    tempDir=mkdtempSync(join(tmpdir(),'chatgpt-direct-wake-'));
    const file=join(tempDir,'gemini.md'),state=join(tempDir,'meeting-watch.json');
    const task='t-direct-wake',fakeCodex='01a23dff-1111-4111-8111-111111111111';
    const claude='11111111-1111-4111-8111-111111111111',other='22222222-2222-4222-8222-222222222222';
    const chat='d49651caadc65d24';
    const initial=[
      '# gemini.md · meeting room',
      `## TASK ${task} · status: open`,
      `From: user → Codex CLI chat "AgentBridge" (chair, session ${fakeCodex})`,
      `Gemini: chat "AgentBridge" (c_${chat})`,
      '### Result','### Log',
    ].join('\n');
    writeFileSync(file,initial);
    const now=Date.now()+60_000,watch=new MeetingWatch(state,0,0,()=>now);
    watch.scan([file]);
    const base=chatsToWake(undefined,initial);
    const caller=taskWakeCaller('tenant',{}, {provider:'claude',sessionId:claude});
    expect(caller).toEqual({provider:'claude',sessionId:claude,identity:'tenant'});
    expect(taskWakeCaller('tenant',{CLAUDE_CODE_SESSION_ID:'not-a-session'})).toBeUndefined();
    expect(taskWakeCaller('tenant',{CLAUDE_CODE_SESSION_ID:`local_${claude}` })).toEqual(caller);
    expect(taskWakeCaller('tenant',{}, {provider:'codex',sessionId:fakeCodex})).toEqual({provider:'codex',sessionId:fakeCodex,identity:'tenant'});

    const ids={conversationId:'gpt-direct-wake',messageId:'33333333-3333-4333-8333-333333333333'};
    const recordPath=writeTaskWakeRecord(file,task,ids,caller);
    expect(statSync(recordPath).mode&0o777).toBe(0o600);
    const originalCaller=readTaskWakeCaller(file,task,ids);
    expect(originalCaller).toEqual(caller);
    expect(parseChatGPTWaitId(`${ids.conversationId}:${ids.messageId}`)).toEqual(ids);
    expect(()=>parseChatGPTWaitId('bad:request:id')).toThrow(/Invalid --wait-id/);

    const agents=[
      {agentId:'claude-exact',entryType:'client',healthy:true,identity:'tenant',projectPath:tempDir,sessionContext:{provider:'claude',sessionId:claude,title:'AgentBridge'}},
      {agentId:'claude-other',entryType:'client',healthy:true,identity:'tenant',projectPath:tempDir,sessionContext:{provider:'claude',sessionId:other,title:'AgentBridge'}},
    ];
    const posts:Array<Record<string,unknown>>=[],stored=new Map<string,Record<string,unknown>>();
    const fetchMock=vi.fn(async (input:unknown,init?:{method?:string;body?:BodyInit|null})=>{
      const url=String(input);
      if(url.endsWith('/agents'))return new Response(JSON.stringify(agents),{status:200,headers:{'Content-Type':'application/json'}});
      if(url.endsWith('/channel/messages')){
        const message=JSON.parse(String(init?.body)) as Record<string,unknown>;
        posts.push(message);if(!stored.has(String(message.messageId)))stored.set(String(message.messageId),message);
        return new Response(JSON.stringify(message),{status:200,headers:{'Content-Type':'application/json'}});
      }
      return new Response('{}',{status:404});
    });
    vi.stubGlobal('fetch',fetchMock);
    const result={state:'answered' as const,reply:'@chair @Gemini answer OK'};
    await completeChatGPTWait('http://registry',file,task,'peer',ids,result,originalCaller);
    await completeChatGPTWait('http://registry',file,task,'peer',ids,result,caller);

    const text=readFileSync(file,'utf8');
    expect(text.match(/ChatGPT \(peer; direct wake\):/g)).toHaveLength(1);
    expect(text).toContain('[wake ');
    expect(text).toContain('@chair @Gemini answer OK');
    expect(readFileSync(join(tempDir,'runtime','chatgpt-answers',`${task}-${ids.messageId}.md`),'utf8')).toBe(result.reply);
    expect(posts).toHaveLength(2);
    expect(new Set(posts.map(p=>p.messageId)).size).toBe(1);
    expect(stored.size).toBe(1);
    const [wake]=[...stored.values()];
    expect(wake).toMatchObject({
      conversationId:'meeting-watch',toAgentId:'claude-exact',identity:'tenant',
      requiresAck:false,expectsResponse:false,
      meta:{meetingWatch:true,file,taskId:task,targetProvider:'claude',targetSessionId:claude,targetProject:tempDir},
    });
    expect(posts.every(p=>p.toAgentId!=='claude-other'&&p.toAgentId!=='headless-fake-codex')).toBe(true);

    watch.scan([file]);
    expect(watch.pending()).toEqual([]);
    const after=chatsToWake(base.next,readFileSync(file,'utf8'));
    expect(after.chats).toEqual([]);
  });
});
