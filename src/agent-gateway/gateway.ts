import {createServer, type IncomingMessage, type Server, type ServerResponse} from 'node:http';
import {spawn} from 'node:child_process';
import {existsSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, relative} from 'node:path';
import {randomUUID, timingSafeEqual} from 'node:crypto';
import {RepoSessions, ReviewSessions, contextTokens} from './repo-sessions.js';
import {DEFAULT_GUARD_HOOK, guardSettings, syncReviewMirror} from './review-guard.js';

/**
 * Agent gateway: a local OpenAI-compatible endpoint (/v1/chat/completions, /v1/models)
 * backed by the user's own logged-in agent CLIs, so any project that speaks the OpenAI
 * API (e.g. AppOS's llm_gateway with backend=api) can use Claude or Codex as a model.
 *
 * Each request runs one headless, tool-less turn in an empty temporary folder:
 *   claude: `claude -p --setting-sources project --tools "" --strict-mcp-config
 *            --no-session-persistence --output-format json` (no user hooks/plugins/MCP)
 *   codex:  `codex exec --json --ephemeral -s read-only --ignore-rules`
 * Model names: "claude", "claude:<model>", "codex", "codex:<model>".
 * Prompts are never logged. Binds to 127.0.0.1; optional bearer token.
 */
export interface ChatMessage {role: string; content: unknown;}
export interface AgentResult {text: string; model: string; inputTokens: number; outputTokens: number; session?: string;}
export class AgentError extends Error { constructor(message: string, readonly status: number, readonly code: string) { super(message); } }
/** research: web lookup only (Claude WebSearch + WebFetch; no file, shell or MCP tools). */
export type AgentRunner = (args: {system?: string; prompt: string; model?: string; timeoutMs: number; research?: boolean; folder?: string; json?: boolean}) => Promise<AgentResult>;

const DEFAULT_SYSTEM = 'You are a plain text-generation backend called by another program. Follow the instructions in the messages exactly and output only the requested answer, with no preamble.';
const estimate = (s: string) => Math.ceil(s.length / 4);
const quota = /usage limit|rate limit|quota|insufficient credits|try again at|too many requests/i;

function run(bin: string, args: string[], input: string, timeoutMs: number, inFolder?: string): Promise<{code: number | null; stdout: string; stderr: string; timedOut: boolean}> {
  // A fresh empty temp folder per call; repo reviews run in the repo chat's own folder.
  // Only the temp folder this function created is ever deleted.
  const temp = inFolder ? undefined : mkdtempSync(join(tmpdir(), 'agent-gateway-'));
  const cwd = inFolder ?? temp!;
  return new Promise(resolve => {
    const child = spawn(bin, args, {cwd, stdio: ['pipe', 'pipe', 'pipe'], env: {...process.env, NO_COLOR: '1'}});
    let stdout = '', stderr = '', timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 3000).unref(); }, timeoutMs);
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.on('error', e => { stderr += String(e); });
    child.on('close', code => { clearTimeout(timer); if (temp) rmSync(temp, {recursive: true, force: true}); resolve({code, stdout, stderr, timedOut}); });
    child.stdin.on('error', () => undefined);
    child.stdin.end(input);
  });
}

export function claudeRunner(bin: string): AgentRunner {
  return async ({system, prompt, model, timeoutMs, research}) => {
    // Research mode may search and fetch web pages, nothing else; it cites the URLs it used.
    const tools = research ? ['--tools', 'WebSearch,WebFetch', '--allowedTools', 'WebSearch', 'WebFetch'] : ['--tools', ''];
    const sys = (system?.trim() || DEFAULT_SYSTEM) + (research ? '\n\nUse web search and page fetches to ground every factual claim. End with a "Sources:" list of the URLs you actually used.' : '');
    const args = ['-p', '--setting-sources', 'project', ...tools, '--strict-mcp-config', '--no-session-persistence',
      '--output-format', 'json', '--system-prompt', sys, ...(model ? ['--model', model] : [])];
    const r = await run(bin, args, prompt, timeoutMs);
    if (r.timedOut) throw new AgentError('Claude did not answer in time', 504, 'timeout');
    let j: any;
    try { j = JSON.parse(r.stdout.trim().split('\n').at(-1) ?? ''); } catch { throw new AgentError(`Claude returned no result: ${(r.stderr || r.stdout).slice(-300)}`, 502, 'agent_error'); }
    if (j.is_error) {
      const msg = String(j.result ?? j.terminal_reason ?? 'error');
      throw new AgentError(`Claude: ${msg.slice(0, 300)}`, quota.test(msg) ? 429 : /not logged in/i.test(msg) ? 401 : 502, quota.test(msg) ? 'rate_limit' : 'agent_error');
    }
    const text = String(j.result ?? '');
    return {text, model: Object.keys(j.modelUsage ?? {})[0] ?? model ?? 'claude',
      inputTokens: Number(j.usage?.input_tokens ?? 0) + Number(j.usage?.cache_read_input_tokens ?? 0) || estimate(prompt), outputTokens: Number(j.usage?.output_tokens ?? 0) || estimate(text)};
  };
}
/**
 * Repo review: "ask directly" in the repository itself, never by forking the user's long
 * chats (one test fork read ~1.1M tokens). The first review starts a fresh read-only
 * Claude session in the repo folder ("AppOS repo review"); later reviews resume that same
 * session, so it accumulates repo knowledge cheaply. If it grows past maxContextTokens a
 * new one is started. Read-only is enforced by the CLI: only Read/Grep/Glob (no Edit,
 * Write or Bash, so no commits or pushes), no MCP servers, no user hooks or plugins.
 * The session runs in a filtered copy of the repo without secret files, and a hook denies
 * reads outside that copy (see review-guard.ts).
 */
export function claudeRepoRunner(bin: string, reviews: ReviewSessions, maxContextTokens = 150_000,
  guard: {mirrors?: string; hook?: string} = {}): AgentRunner {
  return async ({system, prompt, model, timeoutMs, folder}) => {
    if (!folder) throw new AgentError('claude:repo needs "target": {"folder": "/abs/path"} (or the folder in "user")', 400, 'target_required');
    if (!existsSync(folder)) throw new AgentError(`Folder not found: ${folder}`, 404, 'folder_not_found');
    const hook = guard.hook ?? DEFAULT_GUARD_HOOK;
    if (!existsSync(hook)) throw new AgentError('Repo reviews are unavailable: the read guard is missing (rebuild the bridge)', 503, 'guard_missing');
    const repo = reviews.repoOf(folder), known = reviews.get(repo);
    let mirror: string;
    try { mirror = syncReviewMirror(repo, guard.mirrors).mirror; } catch (e: any) {
      throw new AgentError(`Could not prepare the review copy: ${String(e?.message ?? e).slice(0, 200)}`, e?.code === 'repo_too_large' ? 413 : 500, e?.code ?? 'review_copy_failed');
    }
    const resume = !!known && existsSync(reviews.transcript(mirror, known)) && contextTokens(reviews.transcript(mirror, known)) <= maxContextTokens;
    const id = resume ? known! : randomUUID();
    const sub = relative(repo, folder);
    const note = "READ-ONLY repository review requested by the user's AppOS pipeline. Only Read, Grep and Glob are available; do not attempt edits, commands, commits or pushes. Read the code you need and answer the request directly." +
      ` You are in a filtered copy of ${repo} with secret files (.env, keys, credentials) removed; stay inside this folder.` +
      (sub && !sub.startsWith('..') ? ` The request is about its "${sub}" folder.` : '');
    const args = ['-p', ...(resume ? ['--resume', id] : ['--session-id', id, '--name', 'AppOS repo review']), '--setting-sources', 'project',
      '--tools', 'Read,Grep,Glob', '--allowedTools', 'Read', 'Grep', 'Glob', '--strict-mcp-config', '--output-format', 'json',
      '--settings', guardSettings(mirror, repo, hook),
      '--append-system-prompt', system?.trim() ? `${note}\n\n${system.trim()}` : note, ...(model ? ['--model', model] : [])];
    const r = await run(bin, args, prompt, timeoutMs, mirror);
    if (r.timedOut) throw new AgentError('Repo review did not finish in time', 504, 'timeout');
    let j: any;
    try { j = JSON.parse(r.stdout.trim().split('\n').at(-1) ?? ''); } catch { throw new AgentError(`Claude returned no result: ${(r.stderr || r.stdout).slice(-300)}`, 502, 'agent_error'); }
    if (j.is_error) {
      const msg = String(j.result ?? j.terminal_reason ?? 'error');
      throw new AgentError(`Claude: ${msg.slice(0, 300)}`, quota.test(msg) ? 429 : 502, quota.test(msg) ? 'rate_limit' : 'agent_error');
    }
    reviews.set(repo, id);
    const text = String(j.result ?? '');
    return {text, model: Object.keys(j.modelUsage ?? {})[0] ?? 'claude', session: id,
      inputTokens: Number(j.usage?.input_tokens ?? 0) + Number(j.usage?.cache_read_input_tokens ?? 0) || estimate(prompt), outputTokens: Number(j.usage?.output_tokens ?? 0) || estimate(text)};
  };
}
export function codexRunner(bin: string): AgentRunner {
  return async ({system, prompt, model, timeoutMs}) => {
    const args = ['exec', '--json', '--ephemeral', '--skip-git-repo-check', '-s', 'read-only', '--ignore-rules', ...(model ? ['-m', model] : []), '-'];
    const r = await run(bin, args, `${system?.trim() || DEFAULT_SYSTEM}\n\n${prompt}`, timeoutMs);
    if (r.timedOut) throw new AgentError('Codex did not answer in time', 504, 'timeout');
    const texts: string[] = [];let usage: any, failure: string | undefined;
    for (const line of r.stdout.split('\n')) {
      let e: any; try { e = JSON.parse(line); } catch { continue; }
      if (e.type === 'item.completed' && e.item?.type === 'agent_message') texts.push(String(e.item.text ?? ''));
      if (e.type === 'turn.completed') usage = e.usage;
      if (e.type === 'turn.failed' || e.type === 'error') failure = String(e.error?.message ?? e.message ?? line);
    }
    const all = failure ?? (r.code !== 0 ? (r.stderr || r.stdout) : '');
    if (failure || (!texts.length && r.code !== 0)) throw new AgentError(`Codex: ${all.slice(-300)}`, quota.test(all) ? 429 : 502, quota.test(all) ? 'rate_limit' : 'agent_error');
    const text = texts.at(-1) ?? '';
    return {text, model: model ?? 'codex', inputTokens: Number(usage?.input_tokens ?? 0) || estimate(prompt), outputTokens: Number(usage?.output_tokens ?? 0) || estimate(text)};
  };
}

/** Strip a single surrounding ```json … ``` fence some models add despite instructions. */
export function unfence(text: string): string {
  const m = /^\s*```(?:json)?\s*\n([\s\S]*?)\n?```\s*$/i.exec(text);
  return m ? m[1].trim() : text.trim();
}
/** OpenAI messages → one system prompt + one transcript prompt. */
export function flatten(messages: ChatMessage[]): {system?: string; prompt: string} {
  const text = (c: unknown) => typeof c === 'string' ? c : Array.isArray(c) ? c.map(p => (p as any)?.text ?? '').join('') : String(c ?? '');
  const system = messages.filter(m => ['system', 'developer'].includes(m.role)).map(m => text(m.content)).join('\n\n') || undefined;
  const rest = messages.filter(m => !['system', 'developer'].includes(m.role));
  if (rest.length === 1 && rest[0].role === 'user') return {system, prompt: text(rest[0].content)};
  return {system, prompt: rest.map(m => `${m.role === 'assistant' ? 'Assistant' : 'User'}:\n${text(m.content)}`).join('\n\n') + '\n\nAssistant:'};
}
export type AgentKind = 'claude' | 'codex' | 'repo' | 'gemini';
export function pickAgent(model: string): {agent: AgentKind; model?: string; research?: boolean} {
  const repo = /^claude:repo(?::(.+))?$/i.exec(model.trim());
  if (repo) return {agent: 'repo', model: repo[1]};
  if (/^gemini$/i.test(model.trim())) return {agent: 'gemini'};
  // gemini is always Argon in the bound Gemini app chat; no client may pick another Gemini model.
  if (/^gemini[:-]/i.test(model.trim())) throw new AgentError(`"${model}" is not available: use plain "gemini" (Gemini Argon in the app)`, 400, 'model_not_found');
  const r = /^claude[:-]research(?::(.+))?$/i.exec(model.trim());
  if (r) return {agent: 'claude', model: r[1], research: true};
  const m = /^(claude|codex)(?::(.+))?$/i.exec(model.trim());
  if (m) return {agent: m[1].toLowerCase() as 'claude' | 'codex', model: m[2]};
  if (/^claude-/i.test(model)) return {agent: 'claude', model};
  throw new AgentError(`Unknown model "${model}". Use claude, claude:research, claude:repo, gemini, codex or codex:<model>.`, 400, 'model_not_found');
}

/** Tiny per-agent concurrency limit so a pipeline burst cannot launch dozens of CLIs. */
class Limiter {
  private active = 0; private queue: Array<() => void> = [];
  constructor(private max: number) {}
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) await new Promise<void>(r => this.queue.push(r));
    this.active++;
    try { return await fn(); } finally { this.active--; this.queue.shift()?.(); }
  }
}

export interface GatewayOptions {
  runners: Record<'claude' | 'codex', AgentRunner> & Partial<Record<'repo' | 'gemini', AgentRunner>>;
  /** Lists the user's repos that have Claude chats (GET /v1/repos), for claude:repo. */ repos?: RepoSessions;
  token?: string; maxConcurrent?: number; timeoutMs?: number;
  /** Longer per-agent timeouts: repo reviews run tools, Gemini goes through the app. */ agentTimeoutMs?: Partial<Record<AgentKind, number>>;
  log?: (line: string) => void;}
export function createGateway(o: GatewayOptions): Server {
  const limits: Record<AgentKind, Limiter> = {claude: new Limiter(o.maxConcurrent ?? 2), codex: new Limiter(o.maxConcurrent ?? 2), repo: new Limiter(o.maxConcurrent ?? 2), gemini: new Limiter(1)};
  const log = o.log ?? (l => console.error(l));
  const send = (res: ServerResponse, status: number, body: unknown) => { res.writeHead(status, {'content-type': 'application/json'}); res.end(JSON.stringify(body)); };
  const fail = (res: ServerResponse, e: unknown) => {
    const err = e instanceof AgentError ? e : new AgentError(String(e), 500, 'internal_error');
    send(res, err.status, {error: {message: err.message, type: err.code, code: err.code}});
  };
  const authorized = (req: IncomingMessage) => {
    if (!o.token) return true;
    const got = Buffer.from(String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '')), want = Buffer.from(o.token);
    return got.length === want.length && timingSafeEqual(got, want);
  };
  return createServer(async (req, res) => {
    const path = (req.url ?? '').split('?')[0].replace(/\/+$/, '');
    try {
      if (!authorized(req)) throw new AgentError('Missing or wrong bearer token', 401, 'invalid_api_key');
      if (req.method === 'GET' && path.endsWith('/models')) {
        const ids = ['claude', 'claude:research', ...(o.runners.repo ? ['claude:repo'] : []), ...(o.runners.gemini ? ['gemini'] : []), 'codex'];
        return send(res, 200, {object: 'list', data: ids.map(id => ({id, object: 'model', owned_by: 'agent-gateway'}))});
      }
      if (req.method === 'GET' && path.endsWith('/repos')) {
        if (!o.repos) throw new AgentError('Repo listing is not enabled', 404, 'not_found');
        return send(res, 200, {object: 'list', data: o.repos.list()});
      }
      if (req.method !== 'POST' || !path.endsWith('/chat/completions')) throw new AgentError('Not found', 404, 'not_found');
      let raw = '';
      for await (const chunk of req) { raw += chunk; if (raw.length > 4_000_000) throw new AgentError('Request too large', 413, 'too_large'); }
      const body = JSON.parse(raw || '{}');
      if (!Array.isArray(body.messages) || !body.messages.length) throw new AgentError('messages required', 400, 'invalid_request');
      const requested = String(body.model ?? '');
      const pick = pickAgent(requested);
      const flat = flatten(body.messages);
      // OpenAI JSON mode: the schema lives in the prompt; insist on bare JSON and unwrap fences.
      const json = body.response_format?.type === 'json_object' || body.response_format?.type === 'json_schema';
      const system = json ? `${flat.system ?? DEFAULT_SYSTEM}\n\nRespond with one valid JSON value only: no prose, no markdown code fences.` : flat.system;
      const started = Date.now();
      const runner = o.runners[pick.agent];
      if (!runner) throw pick.agent === 'gemini'
        ? new AgentError('Gemini native chat is not configured', 503, 'gemini_unavailable')
        : new AgentError(`Model "${requested}" is not enabled on this gateway`, 404, 'model_not_found');
      const folder = typeof body.target?.folder === 'string' ? body.target.folder : typeof body.user === 'string' && body.user.startsWith('/') ? body.user : undefined;
      const timeoutMs = o.agentTimeoutMs?.[pick.agent] ?? o.timeoutMs ?? 300_000;
      const result = await limits[pick.agent].run(() => runner({system, prompt: flat.prompt, model: pick.model, research: pick.research, folder, timeoutMs, json}));
      if (json) result.text = unfence(result.text);
      log(`[agent-gateway] ${pick.agent}${pick.model ? ':' + pick.model : ''} ok ${Date.now() - started}ms in=${result.inputTokens} out=${result.outputTokens} (ran ${result.model})`);
      // Echo the requested alias so callers can price/cache by the name they asked for.
      result.model = requested;
      const id = 'chatcmpl-' + randomUUID(), created = Math.floor(Date.now() / 1000);
      const usage = {prompt_tokens: result.inputTokens, completion_tokens: result.outputTokens, total_tokens: result.inputTokens + result.outputTokens};
      if (body.stream) {
        res.writeHead(200, {'content-type': 'text/event-stream', 'cache-control': 'no-cache'});
        res.write(`data: ${JSON.stringify({id, object: 'chat.completion.chunk', created, model: result.model, choices: [{index: 0, delta: {role: 'assistant', content: result.text}, finish_reason: null}]})}\n\n`);
        res.write(`data: ${JSON.stringify({id, object: 'chat.completion.chunk', created, model: result.model, choices: [{index: 0, delta: {}, finish_reason: 'stop'}], usage})}\n\n`);
        return res.end('data: [DONE]\n\n');
      }
      send(res, 200, {id, object: 'chat.completion', created, model: result.model,
        choices: [{index: 0, message: {role: 'assistant', content: result.text}, finish_reason: 'stop'}], usage, ...(result.session ? {agent_session: result.session} : {})});
    } catch (e) {
      log(`[agent-gateway] request failed status=${e instanceof AgentError ? e.status : e instanceof SyntaxError ? 400 : 500} code=${e instanceof AgentError ? e.code : 'invalid_or_internal_error'}`);
      fail(res, e instanceof SyntaxError ? new AgentError('Invalid JSON body', 400, 'invalid_request') : e);
    }
  });
}
