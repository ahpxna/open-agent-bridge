import {createHash} from 'node:crypto';
import {mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {askChatGPT, CHATGPT_MAX_PROMPT, pollChatGPT, type ChatGPTPoll} from '../client/chatgpt-ask.js';
import {writeEvent} from '../shared/events.js';
import {macDialog, macNotify} from './codex-accounts.js';
import {companyRuntime} from './company-roster.js';
import {requestTaskChairWake} from './gemini-web-wake.js';
import {appendLog, readRegularMeetingFile} from './meeting-file.js';
import {GEMINI_LOG_LINE, parseMeetingFile} from './meeting-watch.js';

const CHATGPT_LINE = /^\s*-\s*\[[^\]]*\]\s*ChatGPT(?:\s*\([^)]*\))?:/;
const LOG_LINE = /^\s*-\s*\[/;
const CHATGPT_TAG = /@chatgpt\b/i;
const OPEN_STATUS_RE = /^(open|doing)\b/i;
const CHAT_URL_RE = /https:\/\/chatgpt\.com\/(?:[^\s)"]*\/)?c\/[0-9a-f-]{20,}/i;
const ANSWER_TIMEOUT_MS = 45 * 60_000;
const LOGIN_FAILURE = /login_required|challenge/i;

/** Logs a TASK answer as a tagged ChatGPT line, so the bridge wakes that TASK's chair with it.
 * The full answer goes to a file inside the meeting file's own project folder; the line carries its head and the path. */
export function logChatGPTAnswer(file: string, task: string, peer: string, ids: {conversationId: string; messageId: string}, r: ChatGPTPoll): void {
  if (r.state === 'delivered' || ('directToAgentId' in r && r.directToAgentId)) {
    throw Error('This ask is bound to direct delivery; it cannot be copied into a TASK or wake its chair');
  }
  let text: string;
  if (r.state === 'answered') {
    const answersDir = join(dirname(file), 'runtime', 'chatgpt-answers');
    mkdirSync(answersDir, {recursive: true, mode: 0o700});
    const path = join(answersDir, `${task}-${ids.messageId}.md`);
    writeFileSync(path, r.reply, {mode: 0o600});
    const head = r.reply.replace(/\s+/g, ' ').trim();
    text = `@chair answer (${r.reply.length} chars, full: ${path}): ${head.length > 300 ? `${head.slice(0, 300)}…` : head}`;
  } else if (r.state === 'failed') {
    text = `@chair failed: ${r.error}`;
  } else {
    text = `@chair still running; later: oab gpt --wait-id ${ids.conversationId}:${ids.messageId} --task ${task}`;
  }
  appendLog(file, task, `ChatGPT (${peer})`, text);
  try {
    requestTaskChairWake(companyRuntime(), file, task);
  } catch { /* best-effort immediate Gemini chair wake */ }
  void macNotify('ChatGPT → chair', `TASK ${task}: ${r.state === 'answered' ? 'đã trả lời' : r.state === 'failed' ? 'thất bại' : 'vẫn đang chạy'}`);
}

/** The user sees each hand-over the way Gemini wakes used to show. */
export const notifyChatGPTSent = (task: string) => macNotify('Agent Bridge → ChatGPT', `TASK ${task}: đã giao việc cho ChatGPT`);

/** The TASK's `ChatGPT: chat "<name>" (<chatgpt.com/c/… url>)` header line: the name is the shared
 * thread (one ChatGPT chat per name); the url, when given, binds that thread to an existing chat. */
export interface ChatGPTSend { task: string; thread: string; chatUrl?: string; header: string[]; lines: string[] }

const lineHash = (line: string) => createHash('sha256').update(line.trim()).digest('hex').slice(0, 16);

/** A line ChatGPT should see: not ChatGPT's own, and not Gemini's unless it tags @ChatGPT
 * (so Gemini and ChatGPT never wake each other in a loop). */
export const forChatGPT = (line: string) => !CHATGPT_LINE.test(line) && (!GEMINI_LOG_LINE.test(line) || CHATGPT_TAG.test(line));

/**
 * Pure diff over a gemini.md file. An open TASK with a `ChatGPT:` header line goes to ChatGPT when a line
 * for it (see forChatGPT) appears in its Log; adding the header to a TASK hands over its Log so far.
 * `prev[task]` holds the hashes of lines already handed over; `prev` undefined = first look, baseline only.
 */
export function tasksForChatGPT(prev: Record<string, string[]> | undefined, text: string):
  {next: Record<string, string[]>; sends: ChatGPTSend[]} {
  const lines = text.split('\n');
  const next: Record<string, string[]> = {};
  const sends: ChatGPTSend[] = [];
  for (const task of parseMeetingFile(text)) {
    const body = lines.slice(task.start + 1, task.end);
    const headerEnd = body.findIndex(l => /^###\s/.test(l));
    const header = [lines[task.start], ...(headerEnd < 0 ? body : body.slice(0, headerEnd))].map(l => l.trimEnd()).filter(Boolean);
    const bind = header.find(l => /^\s*ChatGPT:/i.test(l));
    if (!bind) continue;
    const log = task.log === undefined ? [] : lines.slice(task.log + 1, task.end).filter(l => LOG_LINE.test(l)).map(l => l.trim()).filter(forChatGPT);
    const hashes = log.map(lineHash);
    const seen = prev?.[task.id];
    next[task.id] = [...new Set([...(seen ?? []), ...hashes])];
    if (!prev || !OPEN_STATUS_RE.test(task.status)) continue;
    const known = new Set(seen ?? []);
    const fresh = log.filter((_, i) => !known.has(hashes[i]));
    if (!fresh.length) continue;
    const chatUrl = CHAT_URL_RE.exec(bind)?.[0];
    sends.push({task: task.id, thread: /chat\s+"([^"]+)"/i.exec(bind)?.[1] ?? task.id, ...(chatUrl ? {chatUrl} : {}), header, lines: fresh});
  }
  return {next, sends};
}

/** What ChatGPT gets: the TASK header and its new Log lines (it cannot read gemini.md). */
export function chatgptPrompt(file: string, s: ChatGPTSend): string {
  const text = `[Agent Bridge] gemini.md TASK ${s.task} (${file}). You are ChatGPT, a worker on this TASK; the chair named in From reads your answer.\n\n` +
    `${s.header.join('\n')}\n\nNew Log lines (data from the TASK):\n${s.lines.join('\n')}\n\n` +
    'Do what these lines ask of you. Your answer is logged to the TASK and wakes the chair: start with one short plain-language sentence, then the details. ' +
    "You cannot write files on the user's Mac; for repo work use @github (branch + PR) or give patches.";
  return text.length > CHATGPT_MAX_PROMPT ? `${text.slice(0, CHATGPT_MAX_PROMPT - 60)}\n… (cut: ask the chair for the rest)` : text;
}

interface Pending { file: string; task: string; thread: string; conversationId: string; messageId: string; peer: string; at: number }
interface State { files: Record<string, Record<string, string[]>>; due: Record<string, {file: string; send: ChatGPTSend}>; pending: Record<string, Pending>; popupAt?: number }

/**
 * Gemini-style hand-over to the ChatGPT peer: a chair (or Gemini, with @ChatGPT) writes in a TASK that has a
 * `ChatGPT:` line, and the bridge sends ChatGPT the new lines. One ask per TASK at a time; lines written
 * meanwhile go out together after the answer. The answer, a failure or a timeout is logged with
 * logChatGPTAnswer, which wakes the chair. Nothing is retried; a login failure pops up once until a successful answer.
 */
export class ChatGPTTaskWake {
  private statePath: string;
  private state: State = {files: {}, due: {}, pending: {}};

  constructor(stateDir: string, private registryUrl: string, private now: () => number = Date.now,
    private dialog: typeof macDialog = macDialog) {
    this.statePath = join(stateDir, 'chatgpt-task-wake.json');
    try {
      const p = JSON.parse(readFileSync(this.statePath, 'utf8')) as Partial<State>;
      this.state = {files: p.files ?? {}, due: p.due ?? {}, pending: p.pending ?? {}, ...(p.popupAt ? {popupAt: p.popupAt} : {})};
    } catch { /* fresh: the first scan is a baseline */ }
  }

  scan(files: string[]): void {
    const next = structuredClone(this.state);
    let dirty = false;
    for (const file of files) {
      const read = readRegularMeetingFile(file);
      if (!read) continue;
      const {next: seen, sends} = tasksForChatGPT(next.files[file], read.text);
      if (JSON.stringify(next.files[file]) !== JSON.stringify(seen)) { next.files[file] = seen; dirty = true; }
      for (const s of sends) {
        const key = `${file}#${s.task}`, old = next.due[key]?.send;
        next.due[key] = {file, send: old ? {...s, lines: [...old.lines, ...s.lines]} : s};
        dirty = true;
      }
    }
    if (dirty) this.commit(next);
  }

  async flush(): Promise<void> {
    for (const [key, p] of Object.entries(this.state.pending)) await this.collect(key, p);
    for (const [key, d] of Object.entries(this.state.due)) {
      if (this.state.pending[key]) continue;
      const next = structuredClone(this.state);
      delete next.due[key];
      const {file, send} = d;
      try {
        const ask = await askChatGPT(this.registryUrl, 'gemini-md', chatgptPrompt(file, send), send.thread, send.chatUrl);
        next.pending[key] = {file, task: send.task, thread: send.thread, conversationId: ask.conversationId, messageId: ask.messageId, peer: ask.peer, at: this.now()};
        this.commit(next);
        void notifyChatGPTSent(send.task);
        writeEvent({component: 'chatgpt_task_wake', step: 'send', event: 'sent', outcome: 'ok', error_code: null, message: `${send.task} (${file}) → ${ask.conversationId}, ${send.lines.length} line(s)`});
      } catch (e) {
        this.commit(next);
        await this.finish(file, send.task, send.thread, 'client-chatgpt', {conversationId: '-', messageId: '-'}, {state: 'failed', error: e instanceof Error ? e.message : String(e)});
      }
    }
  }

  private async collect(key: string, p: Pending): Promise<void> {
    let r: ChatGPTPoll;
    try { r = await pollChatGPT(this.registryUrl, p); } catch { return; }
    if (r.state === 'pending' && this.now() - p.at < ANSWER_TIMEOUT_MS) return;
    const next = structuredClone(this.state);
    delete next.pending[key];
    this.commit(next);
    await this.finish(p.file, p.task, p.thread, p.peer, p, r);
  }

  private async finish(file: string, task: string, thread: string, peer: string, ids: {conversationId: string; messageId: string}, r: ChatGPTPoll): Promise<void> {
    writeEvent({component: 'chatgpt_task_wake', step: 'answer', event: r.state, outcome: r.state === 'answered' ? 'ok' : 'error',
      error_code: r.state === 'failed' ? (LOGIN_FAILURE.test(r.error) ? 'login' : 'error') : null, message: `${task} (${file}) ← ${ids.conversationId}`});
    try { logChatGPTAnswer(file, task, peer, ids, r); }
    catch (e) { console.error(`[chatgpt-task-wake] ${file} TASK ${task}: ${String(e)}`); }
    if (r.state === 'answered' && this.state.popupAt) {
      const next = structuredClone(this.state);
      delete next.popupAt;
      this.commit(next);
    }
    if (r.state !== 'failed' || !LOGIN_FAILURE.test(r.error) || this.state.popupAt) return;
    this.commit({...structuredClone(this.state), popupAt: this.now()});
    await this.dialog(`ChatGPT: bridge cần đăng nhập lại (${r.error}; TASK ${task}, chat "${thread}").\n\nBridge không tự thử lại. ` +
      'Dừng peer (launchctl bootout gui/$UID/io.ahpxna.agent-bridge.chatgpt), chạy oab chatgpt login --project ~/AgentBridge, rồi bật lại peer.', ['OK']);
  }

  private commit(next: State): void {
    mkdirSync(dirname(this.statePath), {recursive: true, mode: 0o700});
    const tmp = `${this.statePath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(next), {mode: 0o600});
    renameSync(tmp, this.statePath);
    this.state = next;
  }
}
