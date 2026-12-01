import {randomUUID} from 'node:crypto';
import {realpathSync} from 'node:fs';
import {GeminiWebStore} from '../gemini-web/store.js';
import {NativeWorkflow} from '../gemini-web/native-workflow.js';
import {AgentError, type AgentRunner} from './gateway.js';
import {eventContext} from '../shared/events.js';

export interface GeminiChat {title: string; folder: string; identity?: string;}
interface PollOptions {pollMs?: number; now?: () => number; wait?: (ms: number) => Promise<void>;}
const unavailable = () => new AgentError('Gemini native chat or relay is unavailable', 503, 'gemini_unavailable');
const quota = /quota|(?:usage|rate) limit|too many requests|limit reached|available again|try again (?:later|at|in)/i;

/** Enqueue locally into the native relay. No registry messages, CLI turns or UI access. */
export function geminiRunner(statePath: string, chat?: GeminiChat, options: PollOptions = {}): AgentRunner {
  const now = options.now ?? Date.now;
  const wait = options.wait ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  return async ({system, prompt, timeoutMs, json}) => {
    if (!chat?.title.trim() || !chat.folder) throw unavailable();
    let store: GeminiWebStore | undefined, native: NativeWorkflow | undefined, id: string | undefined;
    try {
      store = new GeminiWebStore(statePath, now);
      native = new NativeWorkflow(statePath + '.native.sqlite', now);
      const route = native.route(chat.folder), identity = chat.identity ?? 'global';
      if (route.title !== chat.title || route.folder !== realpathSync(chat.folder) || !store.nativeDriverActive() || native.accountUnavailable(route.account, identity)) throw unavailable();
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new AgentError('Invalid Gemini timeout', 400, 'invalid_request');
      const content = [system?.trim(), prompt].filter(Boolean).join('\n\n');
      if (!content.trim() || content.length > 256_000) throw new AgentError('Gemini requires 1–256000 characters', 400, 'invalid_request');
      const started = now();
      let deadline = started + timeoutMs, previousState = 'queued';
      const observed = new Set<string>();
      id = 'argon-' + randomUUID().replaceAll('-', '');
      store.enqueue({messageId: id, conversationId: 'gateway-' + id, fromAgentId: 'agent-gateway', toAgentId: 'gemini-web-argon',
        identity, kind: 'task_request', content, createdAt: started, expiresAt: deadline, requiresAck: false, expectsResponse: false,
        meta: {...eventContext(), workflow: 'gateway-answer', nativeRoute: route, responseFormat: json ? 'json' : 'text'}});
      for (;;) {
        const job = store.get(id);
        if (!job) throw unavailable();
        if (job.state === 'completed' && job.result) return {text: job.result, model: 'gemini', inputTokens: Math.ceil(content.length / 4), outputTokens: Math.ceil(job.result.length / 4)};
        if (now() >= deadline) {
          store.endAnswer(id, 'Gateway answer inactivity deadline exceeded; inspect the existing Task before retrying');
          throw new AgentError('Gemini made no observable progress before its inactivity deadline; inspect its existing Task before retrying', 504, 'gemini_stalled');
        }
        if (job.state === 'blocked') throw new AgentError('Gemini could not complete the answer', quota.test(job.detail ?? '') ? 429 : 503, quota.test(job.detail ?? '') ? 'rate_limit' : 'gemini_unavailable');
        if (job.state === 'cancelled' || !store.nativeDriverActive() || native.accountUnavailable(route.account, identity)) throw unavailable();
        const oversight = store.oversight(id);
        let progressed = job.state !== previousState;
        previousState = job.state;
        for (const line of [...oversight.lines, ...oversight.notes]) {
          const value = line.trim();
          if (value && !observed.has(value)) { observed.add(value); progressed = true; }
        }
        if (progressed) {
          deadline = now() + timeoutMs;
          if (!store.renewGatewayAnswer(id, deadline)) throw new AgentError('Gemini answer lease expired; inspect its existing Task before retrying', 504, 'gemini_stalled');
        }
        await wait(Math.min(options.pollMs ?? 250, deadline - now()));
      }
    } catch (error) {
      // Store/driver errors may contain user text. Only fixed messages cross the HTTP boundary.
      if (error instanceof AgentError) throw error;
      throw unavailable();
    } finally {
      try { if (id && store?.get(id)) store.endAnswer(id, 'Gateway request ended without an answer'); }
      finally { native?.close(); store?.close(); }
    }
  };
}
