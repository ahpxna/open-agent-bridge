import {createServer, type IncomingMessage, type Server, type ServerResponse} from 'node:http';
import {spawn} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join, relative} from 'node:path';
import {randomUUID, timingSafeEqual} from 'node:crypto';
import {RepoSessions, ReviewSessions, contextTokens} from './repo-sessions.js';
import {DEFAULT_GUARD_HOOK, guardSettings, syncReviewMirror} from './review-guard.js';
import {codexLimitLine, codexRunReporter, recordCodexStop} from '../gemini-web/codex-run.js';
import {twinHome, twinProvider, type CodexTwin} from '../gemini-web/codex-twins.js';
import {agyBlocked, agyGroup, agyLimitLine, agyModel, agyReporter, agyResetAt, agyStatePath, fetchAgyUsage, parseAgyStream, recordAgyOutage, type AgyUsage} from '../gemini-web/antigravity-run.js';
import {applicationId, eventId, eventStep, withEventContext, writeEvent} from '../shared/events.js';
import {CallerQuota, CallerQuotaError, type CallerQuotaOptions, type GatewayCaller, type QuotaAccount} from './caller-quota.js';

/**
 * Agent gateway: a local OpenAI-compatible endpoint (/v1/chat/completions, /v1/models)
 * backed by the user's own logged-in agent CLIs, so any project that speaks the OpenAI
 * API (e.g. AppOS's llm_gateway with backend=api) can use Claude or Codex as a model.
 *
 * Each request runs one headless, tool-less turn in an empty temporary folder:
 *   claude: `claude -p --setting-sources project --tools "" --strict-mcp-config
 *            --no-session-persistence --output-format json` (no user hooks/plugins/MCP)
 *   codex:  `codex exec --json --ephemeral -s read-only --ignore-rules` on Codex desktop's
 *           login (~/.codex); codex-cli: the same on its twin's login (~/.codex-cli)
 *   antigravity: `agy -p --mode plan --sandbox --output-format stream-json`
 *   chatgpt: the ChatGPT desktop app through an Accessibility helper (chatgpt-runner.ts)
 * Model names: "claude", "claude:<model>", "codex", "codex:<model>", "codex-cli", "codex-cli:<model>", "antigravity[:research][:<model>]", "chatgpt[:research]".
 * Codex answers and errors name the account (agent_account / error.account), and a usage-limit
 * stop is recorded for that account only.
 * Prompts are never logged. Binds to 127.0.0.1; optional bearer token.
 */
export interface ChatMessage {role: string; content: unknown;}
/** account: which Codex login served the request ("codex" desktop, "codex-cli"). */
export interface AgentResult {text: string; model: string; inputTokens: number; outputTokens: number; session?: string; account?: string;}
export class AgentError extends Error { constructor(message: string, readonly status: number, readonly code: string, readonly account?: string, readonly retryAfter?: number) { super(message); } }
/** research: web lookup only (Claude WebSearch + WebFetch; no file, shell or MCP tools). */
export type AgentRunner = (args: {system?: string; prompt: string; model?: string; timeoutMs: number; research?: boolean; folder?: string; json?: boolean}) => Promise<AgentResult>;

const DEFAULT_SYSTEM = 'You are a plain text-generation backend called by another program. Follow the instructions in the messages exactly and output only the requested answer, with no preamble.';
const estimate = (s: string) => Math.ceil(s.length / 4);
const quota = /usage limit|rate limit|quota|insufficient credits|try again at|too many requests/i;
const AGY_TOOLS_NOTE = '\n\nUse only web search and URL reading tools. Do not run terminal commands, use MCP tools, message other agents or read local files. Give the complete final answer in this reply: do not stop to write a plan or ask for approval.';
const RESEARCH_NOTE ='\n\nUse web search and page fetches to ground every factual claim. End with a "Sources:" list of the URLs you actually used.';

function run(bin: string, args: string[], input: string, timeoutMs: number, inFolder?: string, env: Record<string, string> = {}): Promise<{code: number | null; stdout: string; stderr: string; timedOut: boolean}> {
  // A fresh empty temp folder per call; repo reviews run in the repo chat's own folder.
  // Only the temp folder this function created is ever deleted.
  const temp = inFolder ? undefined : mkdtempSync(join(tmpdir(), 'agent-gateway-'));
  const cwd = inFolder ?? temp!;
  return new Promise(resolve => {
    const child = spawn(bin, args, {cwd, stdio: ['pipe', 'pipe', 'pipe'], env: {...process.env, NO_COLOR: '1', ...env}});
    let stdout = '', stderr = '', timedOut = false;
    // timeoutMs is inactivity, rather than wall time: ongoing streamed work may finish.
    let progressAt = Date.now();
    const timer = setInterval(() => {
      if (Date.now() - progressAt < timeoutMs || timedOut) return;
      timedOut = true; child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 3000).unref();
    }, Math.min(1000, timeoutMs));
    child.stdout.on('data', d => { stdout += d; progressAt = Date.now(); });
    child.stderr.on('data', d => { stderr += d; });
    child.on('error', e => { stderr += String(e); });
    child.on('close', code => { clearInterval(timer); if (temp) rmSync(temp, {recursive: true, force: true}); resolve({code, stdout, stderr, timedOut}); });
    child.stdin.on('error', () => undefined);
    child.stdin.end(input);
  });
}

export function claudeRunner(bin: string): AgentRunner {
  return async ({system, prompt, model, timeoutMs, research}) => {
    // Research mode may search and fetch web pages, nothing else; it cites the URLs it used.
    const tools = research ? ['--tools', 'WebSearch,WebFetch', '--allowedTools', 'WebSearch', 'WebFetch'] : ['--tools', ''];
    const sys = (system?.trim() || DEFAULT_SYSTEM) + (research ? RESEARCH_NOTE : '');
    const args = ['-p', '--setting-sources', 'project', ...tools, '--strict-mcp-config', '--no-session-persistence',
      '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--system-prompt', sys, ...(model ? ['--model', model] : [])];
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
  guard: {mirrors?: string; hook?: string; name?: string} = {}): AgentRunner {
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
    const args = ['-p', ...(resume ? ['--resume', id] : ['--session-id', id, '--name', guard.name ?? 'AppOS repo review']), '--setting-sources', 'project',
      '--tools', 'Read,Grep,Glob', '--allowedTools', 'Read', 'Grep', 'Glob', '--strict-mcp-config', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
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
/** Codex features that add tools to a turn. A gateway call wants one text answer, so all are off
 * (code_mode_host stays: turning it off only adds a warning). */
const CODEX_TOOL_FEATURES = ['apps', 'plugins', 'memories', 'hooks', 'multi_agent', 'image_generation', 'browser_use', 'browser_use_external',
  'computer_use', 'in_app_browser', 'shell_tool', 'skill_search', 'tool_suggest', 'goals', 'sleep_tool', 'unified_exec', 'view_image'];
/** Codex's own base instructions are written for a coding agent; a gateway call replaces them with
 * this short text (measured 11-13: 25.6K input tokens per call with the user's setup, 9.7K bare). */
const CODEX_GATEWAY_INSTRUCTIONS = 'You are a text-generation backend called by another program. Follow the request exactly and output only the requested answer: no preamble, no commentary, no markdown fences unless asked.\n';
export function codexInstructionsFile(dir: string): string[] {
  try {
    const path = join(dir, 'gateway-codex-instructions.md');
    if (!existsSync(path) || readFileSync(path, 'utf8') !== CODEX_GATEWAY_INSTRUCTIONS) { mkdirSync(dir, {recursive: true, mode: 0o700}); writeFileSync(path, CODEX_GATEWAY_INSTRUCTIONS, {mode: 0o600}); }
    return ['-c', `model_instructions_file=${JSON.stringify(path)}`];
  } catch { return []; }
}
/** The login's own model choice (top-level model keys of its config.toml), kept when the rest of
 * that config (plugins, MCP servers, hooks, memories) is left out of a gateway call. */
export function codexModelConfig(home: string): string[] {
  try {
    const top = readFileSync(join(home, 'config.toml'), 'utf8').split(/^\[/m)[0], out: string[] = [];
    for (const k of ['model', 'model_reasoning_effort', 'service_tier']) {
      const m = new RegExp(`^${k}\\s*=\\s*"([\\w.:-]{1,64})"\\s*$`, 'm').exec(top);
      if (m) out.push('-c', `${k}="${m[1]}"`);
    }
    return out;
  } catch { return []; }
}
export function codexRunner(bin: string, o: {twin?: CodexTwin; statePath?: string} = {}): AgentRunner {
  const twin = o.twin ?? 'desktop', account = twinProvider(twin), who = twin === 'cli' ? 'Codex CLI' : 'Codex';
  return async ({system, prompt, model, timeoutMs}) => {
    // Bare turn: the user's Codex setup (21 plugins, MCP servers, hooks, memories, skills) would add
    // its tool schemas to every call's input and let the model loop through tool calls, each
    // re-sending the whole prompt. Only the login's model settings are kept.
    const args = ['exec', '--json', '--ephemeral', '--skip-git-repo-check', '-s', 'read-only', '--ignore-rules', '--ignore-user-config',
      ...codexModelConfig(twinHome(twin)), ...codexInstructionsFile(o.statePath ? dirname(o.statePath) : tmpdir()),
      ...CODEX_TOOL_FEATURES.flatMap(f => ['--disable', f]), ...(model ? ['-m', model] : []), '-'];
    const r = await run(bin, args, `${system?.trim() || DEFAULT_SYSTEM}\n\n${prompt}`, timeoutMs, undefined, {CODEX_HOME: twinHome(twin)});
    if (r.timedOut) throw new AgentError(`${who} did not answer in time`, 504, 'timeout', account);
    const texts: string[] = [];let usage: any, failure: string | undefined;
    for (const line of r.stdout.split('\n')) {
      let e: any; try { e = JSON.parse(line); } catch { continue; }
      if (e.type === 'item.completed' && e.item?.type === 'agent_message') texts.push(String(e.item.text ?? ''));
      if (e.type === 'turn.completed') usage = e.usage;
      if (e.type === 'turn.failed' || e.type === 'error') failure = String(e.error?.message ?? e.message ?? line);
    }
    const all = failure ?? (r.code !== 0 ? (r.stderr || r.stdout) : '');
    if (failure || (!texts.length && r.code !== 0)) {
      const limit = codexLimitLine(all);
      if (limit && o.statePath) try { recordCodexStop(o.statePath, codexRunReporter(process.cwd(), 'global', Date.now(), 'agent gateway'), twin, limit, `Agent gateway (${model ?? account}) stopped: ${limit}`); } catch { /* the 429 still tells the caller */ }
      throw new AgentError(`${who}: ${all.slice(-300)}`, quota.test(all) ? 429 : 502, quota.test(all) ? 'rate_limit' : 'agent_error', account);
    }
    const text = texts.at(-1) ?? '';
    return {text, model: model ?? account, account, inputTokens: Number(usage?.input_tokens ?? 0) || estimate(prompt), outputTokens: Number(usage?.output_tokens ?? 0) || estimate(text)};
  };
}
/**
 * Antigravity (`agy`): one headless plan-mode turn in an empty temp folder, so it can search
 * the web but has no project to edit and no terminal. Model names are agy's or its short
 * names (flash, flash-low, sonnet, opus, gpt); the default is Gemini Flash. The model group's
 * live quota is read first (a local command, no model turn): a group below the start limits,
 * or a run that stops on its quota, answers 429 and the stop is recorded account-wide.
 */
/** agy's own counts from its result event (output includes thinking), so callers can price a run. */
function agyTokens(stdout: string): {input: number; output: number} | null {
  for (const line of stdout.split('\n').reverse()) {
    let e: any; try { e = JSON.parse(line); } catch { continue; }
    const u = e?.event === 'result' ? e.result?.usage : undefined;
    if (u) return {input: Number(u.input_tokens ?? 0), output: Number(u.output_tokens ?? 0)};
  }
  return null;
}
export function antigravityRunner(bin: string, o: {statePath?: string; usage?: () => Promise<AgyUsage | null>} = {}): AgentRunner {
  const statePath = o.statePath ?? agyStatePath();
  const usage = o.usage ?? (() => fetchAgyUsage(bin, dirname(statePath)));
  return async ({system, prompt, model, timeoutMs, research}) => {
    const name = agyModel(model || 'flash'), group = agyGroup(name);
    const low = await usage().then(u => u && agyBlocked(u, group), () => null);
    if (low) throw new AgentError(`Antigravity: ${low.reason}; refreshes ${new Date(low.until).toISOString()}`, 429, 'rate_limit');
    const sys = (system?.trim() || DEFAULT_SYSTEM) + AGY_TOOLS_NOTE + (research ? RESEARCH_NOTE : '');
    // --disable-slash-commands would also switch plan mode off, so it is not passed.
    const args = ['-p', `${sys}\n\n${prompt}`, '--model', name, '--output-format', 'stream-json', '--mode', 'plan', '--sandbox'];
    // OAB_AGY_RUN marks a bounded headless run: the bridge plugin's SessionStart hook then does
    // not ask agy to attach, a terminal command headless agy refuses, which ends the turn empty.
    const r = await run(bin, args, '', timeoutMs, undefined, {OAB_AGY_RUN: '1'});
    if (r.timedOut) throw new AgentError('Antigravity did not answer in time', 504, 'timeout');
    const trace = parseAgyStream(r.stdout), text = trace.response.trim();
    if (r.code === 0 && trace.status === 'SUCCESS' && text) {
      const used = agyTokens(r.stdout);
      return {text, model: name, inputTokens: used?.input || estimate(prompt), outputTokens: used?.output || estimate(text)};
    }
    const limit = agyLimitLine(`${r.stderr}\n${trace.response}`);
    if (limit) {
      const b = await usage().then(u => u && agyBlocked(u, group), () => null);
      try { recordAgyOutage(statePath, agyReporter(process.cwd(), 'global', Date.now()), group, `Agent gateway (${name}) stopped: ${limit}`, b?.until ?? agyResetAt(limit, Date.now()) ?? Date.now() + 900_000); } catch { /* the 429 still tells the caller */ }
      throw new AgentError(`Antigravity: ${limit}`, 429, 'rate_limit');
    }
    throw new AgentError(`Antigravity: ${trace.status && trace.status !== 'SUCCESS' ? `status ${trace.status}` : `exit ${r.code}`} ${(r.stderr || '').slice(-200)}`.trim(), 502, 'agent_error');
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
export type AgentKind = 'claude' | 'codex' | 'codex-cli' | 'repo' | 'gemini' | 'antigravity' | 'chatgpt';
export function pickAgent(model: string): {agent: AgentKind; model?: string; research?: boolean} {
  const repo = /^claude:repo(?::(.+))?$/i.exec(model.trim());
  if (repo) return {agent: 'repo', model: repo[1]};
  // chatgpt is always the strongest model in the ChatGPT app; no client may pick a weaker one.
  const gpt = /^chatgpt(:research)?$/i.exec(model.trim());
  if (gpt) return {agent: 'chatgpt', ...(gpt[1] ? {research: true} : {})};
  if (/^chatgpt[:-]/i.test(model.trim())) throw new AgentError(`"${model}" is not available: use "chatgpt" or "chatgpt:research" (the strongest ChatGPT model in the app)`, 400, 'model_not_found');
  if (/^gemini$/i.test(model.trim())) return {agent: 'gemini'};
  // gemini is always Argon in the bound Gemini app chat; no client may pick another Gemini model.
  if (/^gemini[:-]/i.test(model.trim())) throw new AgentError(`"${model}" is not available: use plain "gemini" (Gemini Argon in the app)`, 400, 'model_not_found');
  const agy = /^antigravity(:research)?(?::(.+))?$/i.exec(model.trim());
  if (agy) return {agent: 'antigravity', model: agy[2], ...(agy[1] ? {research: true} : {})};
  const r = /^claude[:-]research(?::(.+))?$/i.exec(model.trim());
  if (r) return {agent: 'claude', model: r[1], research: true};
  const cli = /^codex-cli(?::(.+))?$/i.exec(model.trim());
  if (cli) return {agent: 'codex-cli', model: cli[1]};
  const m = /^(claude|codex)(?::(.+))?$/i.exec(model.trim());
  if (m) return {agent: m[1].toLowerCase() as 'claude' | 'codex', model: m[2]};
  if (/^claude-/i.test(model)) return {agent: 'claude', model};
  throw new AgentError(`Unknown model "${model}". Use claude, claude:research, claude:repo, gemini, chatgpt, chatgpt:research, codex, codex:<model>, codex-cli, codex-cli:<model> or antigravity[:research][:<model>].`, 400, 'model_not_found');
}

/** Tiny per-agent concurrency limit so a pipeline burst cannot launch dozens of CLIs. */
class Limiter {
  private active = 0; private queue: Array<() => void> = [];
  constructor(private max: number) {}
  async run<T>(fn: () => Promise<T>, agent: string): Promise<T> {
    const started = Date.now(), queued = this.active >= this.max;
    if (queued) {
      writeEvent({component: 'gateway', step: agent + '.limiter', event: 'queue_enter', outcome: 'wait', duration_ms: 0});
      await new Promise<void>(r => this.queue.push(r));
    }
    this.active++;
    writeEvent({component: 'gateway', step: agent + '.limiter', event: 'queue_wait', outcome: queued ? 'ok' : 'skip', duration_ms: Date.now() - started});
    try { return await fn(); } finally { this.active--; this.queue.shift()?.(); }
  }
}

export interface GatewayOptions {
  runners: Record<'claude' | 'codex', AgentRunner> & Partial<Record<'codex-cli' | 'repo' | 'gemini' | 'antigravity' | 'chatgpt', AgentRunner>>;
  /** Lists the user's repos that have Claude chats (GET /v1/repos), for claude:repo. */ repos?: RepoSessions;
  token?: string; maxConcurrent?: number; timeoutMs?: number;
  callerQuota?: CallerQuotaOptions;
  /** Longer per-agent timeouts: repo reviews run tools, Gemini goes through the app. */ agentTimeoutMs?: Partial<Record<AgentKind, number>>;
  log?: (line: string) => void;}
export function createGateway(o: GatewayOptions): Server {
  const callerQuota = o.callerQuota ? new CallerQuota(o.callerQuota) : undefined;
  const limits: Record<AgentKind, Limiter> = {claude: new Limiter(o.maxConcurrent ?? 2), codex: new Limiter(o.maxConcurrent ?? 2), 'codex-cli': new Limiter(o.maxConcurrent ?? 2), repo: new Limiter(o.maxConcurrent ?? 2), gemini: new Limiter(1), antigravity: new Limiter(o.maxConcurrent ?? 2), chatgpt: new Limiter(1)};
  const log = (line: string) => { try { (o.log ?? console.error)(line); } catch { /* logging cannot fail a request */ } };
  const send = (res: ServerResponse, status: number, body: unknown) => { res.writeHead(status, {'content-type': 'application/json'}); res.end(JSON.stringify(body)); };
  const fail = (res: ServerResponse, e: unknown) => {
    const err = e instanceof AgentError ? e : new AgentError(String(e), 500, 'internal_error');
    if (err.retryAfter) res.setHeader('Retry-After', String(Math.max(1, Math.ceil(err.retryAfter))));
    send(res, err.status, {error: {message: err.message, type: err.code, code: err.code, ...(err.account ? {account: err.account} : {}), ...(err.retryAfter ? {retry_after: Math.max(1, Math.ceil(err.retryAfter))} : {})}});
  };
  const matchesToken = (req: IncomingMessage, token: string | undefined) => {
    if (!token) return false;
    const got = Buffer.from(String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '')), want = Buffer.from(token);
    return got.length === want.length && timingSafeEqual(got, want);
  };
  const server = createServer((req, res) => {
    const trace = {request_id: eventId(req.headers['x-jobos-request-id']) ?? randomUUID(), application_id: eventId(req.headers['x-jobos-application-id'])};
    return withEventContext(trace, async () => {
    const received = Date.now();
    let step = 'http', errorCode: string | null = null, ended = false;
    writeEvent({component: 'gateway', step, event: 'received', outcome: 'ok', duration_ms: 0});
    const end = () => {
      if (ended) return; ended = true;
      const aborted = !res.writableFinished;
      writeEvent({...trace, component: 'gateway', step, event: 'end', outcome: aborted || errorCode || res.statusCode >= 400 ? 'error' : 'ok',
        error_code: aborted ? 'client_disconnected' : errorCode, message: aborted ? 'Client disconnected' : `HTTP ${res.statusCode}`, duration_ms: Date.now() - received});
    };
    try {
      res.setHeader('X-JobOS-Request-Id', trace.request_id);
      res.once('finish', end); res.once('close', end);
    } catch { /* diagnostic attachment must never fail a request */ }
    const path = (req.url ?? '').split('?')[0].replace(/\/+$/, '');
    try {
      step = 'authorize';
      const caller: GatewayCaller = 'jobos';
      if (o.token && !matchesToken(req, o.token)) throw new AgentError('Missing or wrong bearer token', 401, 'invalid_api_key');
      if (req.method === 'GET' && path.endsWith('/usage')) return send(res, 200, callerQuota?.summary() ?? {enabled: false});
      if (req.method === 'GET' && path.endsWith('/models')) {
        const ids = ['claude', 'claude:research', ...(o.runners.repo ? ['claude:repo'] : []), ...(o.runners.gemini ? ['gemini'] : []), ...(o.runners.chatgpt ? ['chatgpt', 'chatgpt:research'] : []), 'codex', ...(o.runners['codex-cli'] ? ['codex-cli'] : []), ...(o.runners.antigravity ? ['antigravity', 'antigravity:research'] : [])];
        return send(res, 200, {object: 'list', data: ids.map(id => ({id, object: 'model', owned_by: 'agent-gateway'}))});
      }
      if (req.method === 'GET' && path.endsWith('/repos')) {
        if (!o.repos) throw new AgentError('Repo listing is not enabled', 404, 'not_found');
        return send(res, 200, {object: 'list', data: o.repos.list()});
      }
      if (req.method !== 'POST' || !path.endsWith('/chat/completions')) throw new AgentError('Not found', 404, 'not_found');
      step = 'parse';
      let raw = '';
      for await (const chunk of req) { raw += chunk; if (raw.length > 4_000_000) throw new AgentError('Request too large', 413, 'too_large'); }
      const body = JSON.parse(raw || '{}');
      trace.application_id ??= applicationId(body.application_id);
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
      const timeoutMs = o.agentTimeoutMs?.[pick.agent] ?? o.timeoutMs ?? 960_000;
      step = pick.agent + '.runner';
      const account: QuotaAccount | undefined = pick.agent === 'repo' || pick.agent === 'claude' ? 'claude' : pick.agent === 'codex' || pick.agent === 'codex-cli' ? pick.agent : undefined;
      const result = await limits[pick.agent].run(async () => {
        let receipt: string | undefined;
        try {
          if (account && callerQuota) receipt = await callerQuota.begin(account, caller, estimate((system ?? '') + flat.prompt));
          const answer = await eventStep('runner.' + pick.agent, 'run', () => runner({system, prompt: flat.prompt, model: pick.model, research: pick.research, folder, timeoutMs, json}));
          if (receipt) callerQuota!.finish(receipt, answer);
          writeEvent({component: 'gateway.usage', step: account ?? pick.agent, event: 'complete', outcome: 'ok', message: `caller=${caller} input_tokens=${answer.inputTokens} output_tokens=${answer.outputTokens}`});
          return answer;
        } catch (e) {
          if (receipt) callerQuota!.finish(receipt);
          if (e instanceof CallerQuotaError) {
            writeEvent({component: 'gateway.usage', step: e.account, event: 'denied', outcome: 'error', error_code: e.code, message: `caller=${caller} retry_after=${e.retryAfter}`});
            throw new AgentError(e.message, e.status, e.code, e.account, e.retryAfter);
          }
          throw e;
        }
      }, pick.agent);
      if (json) result.text = unfence(result.text);
      log(`[agent-gateway] ${pick.agent}${pick.model ? ':' + pick.model : ''} ok ${Date.now() - started}ms in=${result.inputTokens} out=${result.outputTokens} (ran ${result.model})`);
      // Echo the requested alias so callers can price/cache by the name they asked for;
      // chatgpt reports the model the app confirmed it answered with.
      if (pick.agent !== 'chatgpt') result.model = requested;
      const id = 'chatcmpl-' + randomUUID(), created = Math.floor(Date.now() / 1000);
      const usage = {prompt_tokens: result.inputTokens, completion_tokens: result.outputTokens, total_tokens: result.inputTokens + result.outputTokens};
      if (body.stream) {
        res.writeHead(200, {'content-type': 'text/event-stream', 'cache-control': 'no-cache'});
        res.write(`data: ${JSON.stringify({id, object: 'chat.completion.chunk', created, model: result.model, choices: [{index: 0, delta: {role: 'assistant', content: result.text}, finish_reason: null}]})}\n\n`);
        res.write(`data: ${JSON.stringify({id, object: 'chat.completion.chunk', created, model: result.model, choices: [{index: 0, delta: {}, finish_reason: 'stop'}], usage, ...(result.account ? {agent_account: result.account} : {})})}\n\n`);
        return res.end('data: [DONE]\n\n');
      }
      send(res, 200, {id, object: 'chat.completion', created, model: result.model,
        choices: [{index: 0, message: {role: 'assistant', content: result.text}, finish_reason: 'stop'}], usage, ...(result.session ? {agent_session: result.session} : {}), ...(result.account ? {agent_account: result.account} : {})});
    } catch (e) {
      errorCode = e instanceof AgentError ? e.code : e instanceof SyntaxError ? 'invalid_request' : 'internal_error';
      log(`[agent-gateway] request failed status=${e instanceof AgentError ? e.status : e instanceof SyntaxError ? 400 : 500} code=${e instanceof AgentError ? e.code : 'invalid_or_internal_error'}`);
      fail(res, e instanceof SyntaxError ? new AgentError('Invalid JSON body', 400, 'invalid_request') : e);
    }
    });
  });
  server.once('close', () => callerQuota?.close());
  return server;
}
