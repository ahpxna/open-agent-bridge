import {request} from 'node:http';
import {homedir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {markWork} from '../gemini-web/live-work.js';
import type {ChatGPTPoll} from './chatgpt-ask.js';

export interface GeminiChatInput { prompt: string; thread: string; chatUrl?: string; code?: string }
export interface GeminiChatAsk { conversationId: string; messageId: string; model: string }
export type GeminiChatPoll = Exclude<ChatGPTPoll, {state: 'answered'}> |
  {state: 'answered'; reply: string; model: string};

export function geminiChatSocket(stateDir = dirname(resolve(process.env.OAB_GEMINI_STATE ??
  join(homedir(), 'AgentBridge', 'runtime', 'gemini-web.sqlite')))): string {
  return join(stateDir, 'gemini-chat.sock');
}

function rpc<T>(path: string, body: object, stateDir?: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const req = request({socketPath: geminiChatSocket(stateDir), path, method: 'POST',
      headers: {'content-type': 'application/json'}}, res => {
      res.setEncoding('utf8');
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('error', reject);
      res.on('end', () => {
        try {
          const result = JSON.parse(data);
          if (res.statusCode !== 200) throw new Error(result.error ?? 'Gemini relay error');
          resolve(result as T);
        } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

export function askGeminiChat(input: GeminiChatInput, stateDir?: string): Promise<GeminiChatAsk> {
  return rpc('/ask', input, stateDir);
}
export function pollGeminiChat(ask: Pick<GeminiChatAsk, 'conversationId' | 'messageId'>, stateDir?: string): Promise<GeminiChatPoll> {
  return rpc('/poll', ask, stateDir);
}
export async function waitGeminiChat(
  ask: Pick<GeminiChatAsk, 'conversationId' | 'messageId'>,
  timeoutMs = 10 * 60_000,
  stateDir?: string,
): Promise<GeminiChatPoll> {
  const deadline = Date.now() + timeoutMs, runtime = stateDir ?? dirname(geminiChatSocket());
  const idle = markWork(runtime, {provider: 'gemini-chat', project: dirname(runtime), title: 'Đang trả lời trên Gemini web'});
  try {
    while (Date.now() < deadline) {
      const res = await pollGeminiChat(ask, stateDir);
      if (res.state !== 'pending') return res;
      await new Promise(r => setTimeout(r, 1500));
    }
    return {state: 'pending'};
  } finally { idle(); }
}
export function probeGeminiChat(stateDir?: string): Promise<string[]> {
  return rpc('/probe', {}, stateDir);
}
