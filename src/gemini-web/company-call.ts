import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {basename, dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {askChatGPT, buildPrompt, waitChatGPT, type ChatGPTPoll, type ChatGPTAsk} from '../client/chatgpt-ask.js';
import {askGeminiChat, waitGeminiChat} from '../client/gemini-chat-ask.js';
import {appendLog, readRegularMeetingFile} from './meeting-file.js';
import {meetingRoom, parseMeetingFile, projectRoot} from './meeting-watch.js';
import {CompanyBell} from './company-bell.js';
import {bossTags, companyBoss, companyRuntime, COMPANY_DESK, readCompany} from './company-roster.js';
import {bossDisplayName, type BossRole} from './boss-roles.js';
import {classifyRegistrationBossRole, sessionContext} from './session-router.js';
import {CompanyRouter, enrichPromptWithAutoTool} from './company-router.js';

export interface CallInput {prompt: string; task?: string; thread?: string; chatUrl?: string; code?: string; file?: string; waitSec?: number; structuredReceipt?: boolean; deliverTo?: string}
export interface CallContext {
  author: string; caller: string; project: string; identity: string; registryUrl: string; runtime?: string;
  /** MCP worker validates its selected meeting before any filesystem write. */
  meeting?: (file?: string) => string;
}
export interface CallResult {text: string; isError?: boolean}
export function cliCaller(env = process.env): {author: string; caller: string} {
  const primary = env.CODEX_THREAD_ID?.trim(), alternate = env.AGENT_BRIDGE_CODEX_THREAD_ID?.trim();
  if (primary && alternate && primary.toLowerCase() !== alternate.toLowerCase()) {
    throw Error('Conflicting Codex thread IDs; caller identity unresolved');
  }
  const callerEnv = {...env, CODEX_THREAD_ID: primary || undefined,
    AGENT_BRIDGE_CODEX_THREAD_ID: alternate || undefined,
    CLAUDE_CODE_SESSION_ID: env.CLAUDE_CODE_SESSION_ID?.trim() || undefined};
  const claude = sessionContext(callerEnv, 'claude'), codex = sessionContext(callerEnv, 'codex');
  if (claude && (codex || primary || alternate)) throw Error('Ambiguous Claude/Codex caller identity');
  const source = codex ?? claude;
  if (!source) throw Error('Refusing to log without an exact caller session UUID');
  // CODEX_HOME identifies the calling process, not a new configured Desktop home.
  // Validate against the independent configured homes rather than allowing the
  // caller's home to redefine the Desktop twin.
  const homeEnv = {...callerEnv, CODEX_HOME: undefined};
  const origin = classifyRegistrationBossRole({sessionContext: source}, {env: homeEnv});
  if (!origin.ok) throw Error('Caller identity unresolved: ' + origin.detail);
  return {author: bossDisplayName(origin.role) + ' (' + origin.sessionId + ')', caller: origin.sessionId};
}
function callMeeting(input: CallInput, context: CallContext, standing = false): string {
  if (context.meeting) return context.meeting(input.file);
  const file = input.file ? resolve(input.file) : meetingRoom(context.project) ?? (standing ? join(projectRoot(context.project), 'gemini.md') : undefined);
  if (!file) throw Error('No gemini.md meeting room found for this directory (pass --file <path>)');
  return file;
}
const OPEN_TASK_STATUS_RE = /^(open|doing)\b/i;

function resolveBossTask(file: string, role: BossRole, explicitTask?: string): {task: string; reopenDesk: boolean} {
  if (explicitTask?.trim()) return {task: explicitTask.trim(), reopenDesk: false};
  const read = existsSync(file) ? readRegularMeetingFile(file) : undefined;
  if (!read) return {task: COMPANY_DESK, reopenDesk: false};
  const tasks = parseMeetingFile(read.text);
  const openNonDesk = tasks.filter(t => t.id !== COMPANY_DESK && OPEN_TASK_STATUS_RE.test(t.status));
  const exactRole = openNonDesk.find(t => (role === 'gemini' ? !!t.geminiChair : t.bossRole === role));
  if (exactRole) return {task: exactRole.id, reopenDesk: false};
  if (openNonDesk.length > 0) return {task: openNonDesk[0]!.id, reopenDesk: false};
  const desk = tasks.find(t => t.id === COMPANY_DESK);
  return {task: COMPANY_DESK, reopenDesk: !!desk && !OPEN_TASK_STATUS_RE.test(desk.status)};
}

function withBossTag(tag: string, prompt: string): string {
  const trimmed = prompt.trim();
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const leadingRe = new RegExp(`^${escaped}(?![a-z0-9_-])`, 'i');
  return leadingRe.test(trimmed) ? trimmed : `${tag} ${trimmed}`;
}

function bossCall(role: BossRole, input: CallInput, context: CallContext): CallResult {
  const runtime = context.runtime ?? companyRuntime();
  // Enforce resting guard whenever company-state.json exists or caller uses structured Messenger API (`say`).
  const hasRouterState = existsSync(join(runtime, 'company-state.json'));
  if (hasRouterState || input.structuredReceipt) {
    const state = new CompanyRouter(runtime).readState();
    if (state.resting.includes(role)) {
      const msg = input.structuredReceipt
        ? JSON.stringify({ok: false, error: 'TARGET_RESTING', to: role, detail: `${role} is currently resting; message held.`})
        : `TARGET_RESTING: ${role} is currently resting`;
      return {isError: true, text: msg};
    }
  }
  const tag = '@' + role[0].toUpperCase() + role.slice(1);
  // Never publish a twin mention if the installed meeting parser would wake
  // another boss (including a partially upgraded relay).
  const parsed = bossTags('- [call] Caller: ' + tag);
  if (parsed.length !== 1 || parsed[0] !== role) throw Error('Meeting parser cannot route ' + role + ' exactly; call held');
  const file = callMeeting(input, context, !input.task);
  const roster = readCompany(runtime);
  // Only Gemini web wake needs an explicit c_... chat ID; Codex/Claude are auto-discovered by relay.
  if (!input.task && role === 'gemini' && !companyBoss(roster, dirname(file), role)) throw Error('No company ' + role + ' configured; use oab company set');
  if (!input.task && !existsSync(file)) {
    try {writeFileSync(file, '# gemini.md · meeting room\n', {mode: 0o600, flag: 'wx'});}
    catch (err) {if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;}
  }
  const {task, reopenDesk} = resolveBossTask(file, role, input.task);
  const taggedPrompt = withBossTag(tag, input.prompt);
  if (input.task && role === 'gemini' && !companyBoss(roster, dirname(file), role)) {
    appendLog(file, task, context.author, taggedPrompt);
    return {
      text: input.structuredReceipt
        ? JSON.stringify({ok: true, to: role, task, file, reopenedDesk: false, queued: false, status: 'logged_only'})
        : 'logged',
    };
  }
  const bell = new CompanyBell(runtime);
  let queuedEventId: string | undefined;
  try {
    bell.scan(file, context.identity);
    const beforeIds = new Set(bell.pending(context.identity).map(e => e.event));
    appendLog(
      file,
      task,
      context.author,
      taggedPrompt,
      reopenDesk ? 'open' : undefined,
      {createStanding: task === COMPANY_DESK},
    );
    bell.scan(file, context.identity);
    const added = bell.pending(context.identity).filter(e => !beforeIds.has(e.event) && e.role === role);
    queuedEventId = added[added.length - 1]?.event;
  } finally {bell.close();}
  if (input.structuredReceipt) {
    return {
      text: JSON.stringify({
        ok: true,
        to: role,
        task,
        file,
        reopenedDesk: reopenDesk,
        queued: !!queuedEventId,
        ...(queuedEventId ? {eventId: queuedEventId} : {}),
        status: queuedEventId ? 'queued_for_wake' : 'logged_only',
      }),
    };
  }
  return {text: 'logged'};
}
export function gptResult(r: ChatGPTPoll, ids: Pick<ChatGPTAsk, 'conversationId' | 'messageId'>): CallResult {
  if (r.state === 'answered') return {text: r.reply};
  if (r.state === 'delivered') return {text: 'delivered directly to ' + r.toAgentId};
  if (r.state === 'failed') return {text: (r.directToAgentId ? 'direct delivery to ' + r.directToAgentId + ' failed: ' : 'ChatGPT failed: ') + r.error, isError: true};
  return {text: (r.directToAgentId ? 'direct delivery pending to ' + r.directToAgentId + '; ' : 'pending; ') +
    'call bridge_wait with conversationId=' + ids.conversationId + ' messageId=' + ids.messageId};
}
async function chatgptCall(input: CallInput, context: CallContext): Promise<CallResult> {
  if (input.deliverTo !== undefined && input.task) throw Error('deliverTo cannot be combined with --task; direct delivery does not wake a TASK chair');
  const file = input.task ? callMeeting(input, context) : undefined;
  const ids = await askChatGPT(
    context.registryUrl,
    context.caller,
    buildPrompt(enrichPromptWithAutoTool(input.prompt)),
    input.thread ?? (basename(context.project) || 'default'),
    input.chatUrl,
    input.deliverTo !== undefined ? {deliverTo: input.deliverTo, projectPath: context.project, identity: context.identity} : undefined,
  );
  if (file) {
    const cli = fileURLToPath(new URL('../cli/index.js', import.meta.url));
    const child = spawn(process.execPath, [cli, 'gpt', '--wait-id', ids.conversationId + ':' + ids.messageId,
      '--task', input.task!, '--meeting', file, '--registry-url', context.registryUrl], {detached: true, stdio: 'ignore'});
    child.unref();
    return {text: 'sent; the answer will be logged to TASK ' + input.task + ' and wake its chair'};
  }
  const ms = Math.round((input.waitSec ?? 2) * 1000);
  return gptResult(ms > 0 ? await waitChatGPT(context.registryUrl, ids, ms) : {state: 'pending'}, ids);
}
function trackerCall(input: CallInput, context: CallContext): CallResult {
  const bell = new CompanyBell(context.runtime ?? companyRuntime());
  try {
    bell.enqueue({event: randomUUID(), role: 'tracker', line: context.author + ': ' + input.prompt,
      task: input.task, identity: context.identity, since: Date.now()});
  } finally {bell.close();}
  return {text: 'queued for tracker'};
}
/** P3: Relay-owned Gemini plain-chat employee (Neon/Auto + optional --code). */
async function geminiChatCall(input: CallInput, context: CallContext): Promise<CallResult> {
  const file = input.task ? callMeeting(input, context) : undefined;
  const ids = await askGeminiChat({
    prompt: buildPrompt(input.prompt),
    thread: input.thread ?? (basename(context.project) || 'default'),
    chatUrl: input.chatUrl,
    code: input.code,
  }, context.runtime);
  if (file) {
    const cli = fileURLToPath(new URL('../cli/index.js', import.meta.url));
    const child = spawn(process.execPath, [cli, 'gem', '--wait-id', ids.conversationId + ':' + ids.messageId,
      '--task', input.task!, '--meeting', file], {detached: true, stdio: 'ignore'});
    child.unref();
    return {text: `sent (${ids.model}); answer will be logged to TASK ${input.task} and wake its chair`};
  }
  const ms = Math.round((input.waitSec ?? 2) * 1000);
  const r = ms > 0 ? await waitGeminiChat(ids, ms, context.runtime) : {state: 'pending' as const};
  return r.state === 'answered' ? {text: r.reply}
    : r.state === 'failed' ? {text: 'Gemini chat failed: ' + r.error, isError: true}
    : {text: `pending (${ids.model}); call oab gem --wait-id ${ids.conversationId}:${ids.messageId}`};
}
function geminiQuotaOut(runtime?: string): boolean {
  try {
    const statusPath = join(runtime ?? companyRuntime(), 'worker-status.json');
    if (!existsSync(statusPath)) return false;
    const data = JSON.parse(readFileSync(statusPath, 'utf8')) as {providers?: {gemini?: {state?: string}}};
    const st = data.providers?.gemini?.state;
    return st === 'quota' || st === 'out' || st === 'exhausted';
  } catch {
    return false;
  }
}
async function staffCall(input: CallInput, context: CallContext): Promise<CallResult> {
  // P3 staff priority: Gemini quota ok → ChatGPT then Gemini chat; Gemini quota out → Gemini chat (Auto) then ChatGPT.
  const order: Array<() => Promise<CallResult>> = geminiQuotaOut(context.runtime)
    ? [() => geminiChatCall(input, context), () => chatgptCall(input, context)]
    : [() => chatgptCall(input, context), () => geminiChatCall(input, context)];
  let lastErr: unknown;
  for (const run of order) {
    try { return await run(); }
    catch (err) { lastErr = err; }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}
type Handler = (input: CallInput, context: CallContext) => CallResult | Promise<CallResult>;
const boss = (role: BossRole): Handler => (input, context) => bossCall(role, input, context);
/** The only target dispatch table. The CLI's existing GPT flags remain implemented by registerGptCommand. */
export const CALL_TARGETS = {
  claude: boss('claude'),
  codex: boss('codex'),
  'codex-desktop': boss('codex'),
  'codex-cli': boss('codex-cli'),
  gemini: boss('gemini'),
  chatgpt: chatgptCall,
  'gemini-chat': geminiChatCall,
  staff: staffCall,
  tracker: trackerCall,
} satisfies Record<string, Handler>;
export type CallTarget = keyof typeof CALL_TARGETS;
const targetNames = Object.keys(CALL_TARGETS);
export const callTargetNames: [string, ...string[]] = [targetNames[0]!, ...targetNames.slice(1), 'gpt'];
export async function dispatchCall(to: string, input: CallInput, context: CallContext): Promise<CallResult> {
  const name = to === 'gpt' ? 'chatgpt' : to;
  if (!Object.hasOwn(CALL_TARGETS, name)) throw Error('Unknown call target: ' + to);
  if (input.deliverTo !== undefined && (typeof input.deliverTo !== 'string' ||
      !input.deliverTo || input.deliverTo.trim() !== input.deliverTo)) throw Error('deliverTo must be one exact registered agent ID');
  if (input.deliverTo !== undefined && name !== 'chatgpt') throw Error('deliverTo is supported only for the ChatGPT destination');
  if (input.deliverTo !== undefined && input.task) throw Error('deliverTo cannot be combined with --task; direct delivery does not wake a TASK chair');
  if (!input.prompt.trim()) throw Error('empty prompt');
  return CALL_TARGETS[name as CallTarget](input, context);
}

export interface BatchCallItem {
  to?: string;
  thread: string;
  prompt: string;
  chatUrl?: string;
}
export interface BatchCallResult {
  dispatched: Array<{thread: string; conversationId?: string; messageId?: string; text: string; isError?: boolean}>;
}
/** Black-box parallel fan-out API for agents: queues every item into its own ChatGPT/staff thread
 * immediately (worker paces sends 1-by-1 internally while waiting for all replies in parallel).
 * When --task is set, spawns ONE single batch-waiter that consolidates all answers into 1 summary file
 * and writes ONE @chair wake line to gemini.md only when the entire batch settles. */
export async function dispatchBatchCall(
  items: BatchCallItem[],
  opts: {task?: string; file?: string},
  context: CallContext,
): Promise<BatchCallResult> {
  if (!Array.isArray(items) || items.length === 0) throw Error('items must be a non-empty array');
  const dispatched: BatchCallResult['dispatched'] = [];
  const task = opts.task?.trim() || COMPANY_DESK;
  let meetingFile: string | undefined;
  try {
    meetingFile = callMeeting({prompt: items[0]!.prompt, task, file: opts.file}, context, !opts.task);
    if (!existsSync(meetingFile)) {
      try {writeFileSync(meetingFile, '# gemini.md · meeting room\n', {mode: 0o600, flag: 'wx'});}
      catch (err) {if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;}
    }
    if (!opts.task) {
      appendLog(meetingFile, task, context.author, `Queued ${items.length} batch tasks`, undefined, {createStanding: true});
    }
  } catch {
    meetingFile = undefined;
  }
  const tracked: Array<{thread: string; conversationId: string; messageId: string}> = [];
  for (const item of items) {
    const target = (item.to ?? 'chatgpt').trim() || 'chatgpt';
    try {
      if (target === 'chatgpt' || target === 'gpt' || target === 'staff') {
        const ids = await askChatGPT(context.registryUrl, context.caller, buildPrompt(enrichPromptWithAutoTool(item.prompt)), item.thread, item.chatUrl);
        tracked.push({thread: item.thread, conversationId: ids.conversationId, messageId: ids.messageId});
        dispatched.push({thread: item.thread, conversationId: ids.conversationId, messageId: ids.messageId,
          text: meetingFile ? `queued -> ${ids.conversationId} (AUTO-WAKE ARMED: bridge will wake the TASK's chair when done; do NOT ask user to message back)` : `queued -> ${ids.conversationId}:${ids.messageId}`});
      } else {
        const res = await dispatchCall(target, {prompt: item.prompt, task, thread: item.thread, chatUrl: item.chatUrl, file: opts.file, waitSec: 0}, context);
        dispatched.push({thread: item.thread, text: res.text, isError: res.isError});
      }
    } catch (error) {
      dispatched.push({thread: item.thread, text: error instanceof Error ? error.message : String(error), isError: true});
    }
  }
  if (meetingFile && tracked.length > 0) {
    const batchDir = join(dirname(meetingFile), 'runtime', 'chatgpt-answers');
    mkdirSync(batchDir, {recursive: true, mode: 0o700});
    const batchId = `${task}-batch-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const manifestPath = join(batchDir, `${batchId}.json`);
    writeFileSync(manifestPath, JSON.stringify({batchId, task, meetingFile, registryUrl: context.registryUrl, items: tracked}, null, 2), {mode: 0o600});
    const cli = fileURLToPath(new URL('../cli/index.js', import.meta.url));
    const child = spawn(process.execPath, [cli, 'call', 'batch-wait', manifestPath], {detached: true, stdio: 'ignore'});
    child.unref();
  }
  return {dispatched};
}
