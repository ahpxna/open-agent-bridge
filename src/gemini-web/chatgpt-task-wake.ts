import {createHash} from 'node:crypto';
import {mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {askChatGPT, CHATGPT_MAX_PROMPT, pollChatGPT, type ChatGPTPoll} from '../client/chatgpt-ask.js';
import {ChannelTransport} from '../client/channel-transport.js';
import {RegistryClient} from '../client/registry-client.js';
import {writeEvent} from '../shared/events.js';
import {macDialog, macNotify} from './codex-accounts.js';
import {appendLog, readRegularMeetingFile} from './meeting-file.js';
import {CHATGPT_LOG, GEMINI_LOG_LINE, HELD_CHAIR_LOG, parseMeetingFile} from './meeting-watch.js';
import {classifyRegistrationBossRole} from './session-router.js';

const LOG_LINE = /^\s*-\s*\[/;
const CHATGPT_TAG = /@chatgpt\b/i;
const OPEN_STATUS_RE = /^(open|doing)\b/i;
const CHAT_URL_RE = /https:\/\/chatgpt\.com\/(?:[^\s)"]*\/)?c\/[0-9a-f-]{20,}/i;
const ANSWER_TIMEOUT_MS = 45 * 60_000;
const LOGIN_FAILURE = /login_required|challenge/i;
const SESSION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONVERSATION_ID = /^gpt-[A-Za-z0-9._-]{1,196}$/;
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

export type TaskWakeCaller = {provider: 'claude' | 'codex'; sessionId: string; identity: string};
export interface ChatGPTWakeIds {conversationId: string; messageId: string}
export interface ChatGPTTaskWakeRecord extends ChatGPTWakeIds {
  file: string;
  task: string;
  caller?: TaskWakeCaller | null;
}

export function taskWakeCaller(
  identity: string,
  env: NodeJS.ProcessEnv,
  bound?: Pick<TaskWakeCaller, 'provider' | 'sessionId'>,
): TaskWakeCaller | undefined {
  const claude = env.CLAUDE_CODE_SESSION_ID?.trim();
  const codex = env.CODEX_THREAD_ID?.trim();
  const source = claude ? {provider: 'claude' as const, sessionId: claude}
    : codex ? {provider: 'codex' as const, sessionId: codex}
    : bound;
  if (!source || !identity.trim()) return undefined;
  const sessionId = source.sessionId.trim().toLowerCase()
    .replace(source.provider === 'claude' ? /^local_/ : /$^/, '');
  if (!SESSION_UUID.test(sessionId)) return undefined;
  return {provider: source.provider, sessionId, identity};
}

function isTaskWakeCaller(value: unknown): value is TaskWakeCaller {
  if (!value || typeof value !== 'object') return false;
  const caller=value as Partial<TaskWakeCaller>;
  return (caller.provider==='claude'||caller.provider==='codex') &&
    typeof caller.sessionId==='string' && SESSION_UUID.test(caller.sessionId) &&
    typeof caller.identity==='string' && !!caller.identity.trim();
}

export function parseChatGPTWaitId(value: string): ChatGPTWakeIds {
  const parts=value.split(':');
  if(parts.length!==2||!parts[0]||!parts[1]||!CONVERSATION_ID.test(parts[0])||!SESSION_UUID.test(parts[1]))
    throw new Error('Invalid --wait-id; expected a ChatGPT conversation ID and message UUID');
  return {conversationId:parts[0],messageId:parts[1]};
}

function taskWakeRecordPath(file:string,task:string,ids:ChatGPTWakeIds):string {
  if(!TASK_ID.test(task)||task.trim()!==task)throw new Error('Invalid TASK id for ChatGPT wake');
  if(!CONVERSATION_ID.test(ids.conversationId)||!SESSION_UUID.test(ids.messageId))throw new Error('Invalid ChatGPT request ID for TASK wake');
  const read=readRegularMeetingFile(file);
  if(!read||!parseMeetingFile(read.text).some(t=>t.id===task))throw new Error(`No such TASK "${task}" in ${file}`);
  return join(dirname(file),'runtime','chatgpt-answers',`${task}-${ids.messageId}.wake.json`);
}

/** Persist the original dispatch binding before a detached waiter is started. */
export function writeTaskWakeRecord(file:string,task:string,ids:ChatGPTWakeIds,caller?:TaskWakeCaller):string {
  if(caller&&!isTaskWakeCaller(caller))throw new Error('Invalid captured TASK wake caller');
  const path=taskWakeRecordPath(file,task,ids);
  mkdirSync(dirname(path),{recursive:true,mode:0o700});
  const record:ChatGPTTaskWakeRecord={conversationId:ids.conversationId,messageId:ids.messageId,file,task,caller:caller??null};
  try {writeFileSync(path,JSON.stringify(record,null,2),{mode:0o600,flag:'wx'});}
  catch(error) {
    if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;
    let existing:ChatGPTTaskWakeRecord;
    try {existing=JSON.parse(readFileSync(path,'utf8')) as ChatGPTTaskWakeRecord;}
    catch {throw new Error('Existing ChatGPT TASK wake record is unreadable');}
    if(existing.conversationId!==record.conversationId||existing.messageId!==record.messageId||
      existing.file!==record.file||existing.task!==record.task||
      JSON.stringify(existing.caller??null)!==JSON.stringify(record.caller))
      throw new Error('ChatGPT TASK wake record conflicts with the original dispatch');
  }
  return path;
}

/** Legacy waiters without a matching sidecar intentionally remain callerless. */
export function readTaskWakeCaller(file:string,task:string,ids:ChatGPTWakeIds):TaskWakeCaller|undefined {
  const path=taskWakeRecordPath(file,task,ids);
  let record:ChatGPTTaskWakeRecord;
  try {record=JSON.parse(readFileSync(path,'utf8')) as ChatGPTTaskWakeRecord;}
  catch {return undefined;}
  if(record.conversationId!==ids.conversationId||record.messageId!==ids.messageId||record.file!==file||record.task!==task)
    return undefined;
  return isTaskWakeCaller(record.caller)?record.caller:undefined;
}

/** Write the full answer as before and return the compact TASK log body. */
export function chatGPTCompletionBody(file:string,task:string,ids:ChatGPTWakeIds,r:ChatGPTPoll):string {
  if(r.state==='answered') {
    if(!TASK_ID.test(task)||task.trim()!==task||!SESSION_UUID.test(ids.messageId))throw new Error('Invalid TASK answer file identity');
    const answersDir=join(dirname(file),'runtime','chatgpt-answers');
    mkdirSync(answersDir,{recursive:true,mode:0o700});
    const path=join(answersDir,`${task}-${ids.messageId}.md`);
    writeFileSync(path,r.reply,{mode:0o600});
    const head=r.reply.replace(/\s+/g,' ').trim();
    return `@chair answer (${r.reply.length} chars, full: ${path}): ${head.length>300?`${head.slice(0,300)}…`:head}`;
  }
  if(r.state==='failed')return `@chair failed: ${r.error}`;
  return `@chair still running; later: oab gpt --wait-id ${ids.conversationId}:${ids.messageId} --task ${task}`;
}

/** One completion path for detached single and batch waiters. */
export async function finishTaskChatGPT(
  registryUrl:string,file:string,task:string,peer:string,event:string,body:string,caller?:TaskWakeCaller,
  state:ChatGPTPoll['state']='answered',
):Promise<void> {
  const routeCaller=caller&&isTaskWakeCaller(caller)?caller:undefined;
  const key=createHash('sha256').update(JSON.stringify([file,task,event])).digest('hex');
  const author=`ChatGPT (${peer}${routeCaller?'; direct wake':''})`;
  appendLog(file,task,author,`[wake ${key}] ${body}`,undefined,{once:{author,prefix:`[wake ${key}]`}});
  void macNotify('ChatGPT → chair',`TASK ${task}: ${state==='answered'?'đã trả lời':state==='failed'?'thất bại':'vẫn đang chạy'}`);
  if(!routeCaller)return;
  try {
    const agents=await new RegistryClient(registryUrl).listAgents();
    const targets=agents.flatMap(agent=>{
      if(agent.entryType!=='client'||agent.healthy===false||(agent.identity??'global')!==routeCaller.identity)return [];
      const binding=classifyRegistrationBossRole(agent);
      if(!binding.ok||binding.provider!==routeCaller.provider||
        binding.sessionId.toLowerCase().replace(/^local_/,'')!==routeCaller.sessionId||!agent.projectPath)return [];
      return [{agent,binding}];
    });
    if(targets.length!==1)throw new Error(`TASK ${task}: caller ${routeCaller.sessionId} has no unique live registration; answer logged`);
    const [{agent,binding}]=targets;
    await new ChannelTransport({registryUrl}).postChannelMessage({
      messageId:`chatgpt-task-wake-${key}`,
      conversationId:'meeting-watch',
      fromAgentId:'bridge-chatgpt-task',
      fromAgentName:'Agent Bridge (gemini.md)',
      toAgentId:agent.agentId,
      identity:routeCaller.identity,
      kind:'chat',
      createdAt:Date.now(),
      requiresAck:false,
      expectsResponse:false,
      meta:{
        meetingWatch:true,file,taskId:task,bossRole:binding.role,
        targetProvider:binding.provider,targetSessionId:binding.sessionId,
        targetProject:agent.projectPath,
        ...(binding.twin&&binding.home?{codexTwin:binding.twin,codexHome:binding.home}:{})
      },
      content:`ChatGPT completion for TASK ${task} (${file}). Worker output follows.\n${body}`,
    });
  } catch(error) {
    const detail=error instanceof Error?error.message:String(error);
    writeEvent({component:'chatgpt_task_wake',step:'direct-delivery',event:'failed',outcome:'error',error_code:'registry',message:`TASK ${task}: ${detail}`});
    void macNotify('ChatGPT TASK wake failed',detail).catch(()=>{});
    throw error;
  }
}

/** Complete a single waiter result with phase-aware dedupe and the original dispatch binding. */
export async function completeChatGPTWait(
  registryUrl:string,file:string,task:string,peer:string,ids:ChatGPTWakeIds,result:ChatGPTPoll,caller?:TaskWakeCaller,
):Promise<void>{
  const phase=result.state==='pending'?'pending':'settled';
  await finishTaskChatGPT(registryUrl,file,task,peer,`${ids.messageId}:${phase}`,chatGPTCompletionBody(file,task,ids,result),caller,result.state);
}

/** The user sees each hand-over the way Gemini wakes used to show. */
export const notifyChatGPTSent = (task: string) => macNotify('Agent Bridge → ChatGPT', `TASK ${task}: đã giao việc cho ChatGPT`);

/** The TASK's `ChatGPT: chat "<name>" (<chatgpt.com/c/… url>)` header line: the name is the shared
 * thread (one ChatGPT chat per name); the url, when given, binds that thread to an existing chat. */
export interface ChatGPTSend { task: string; thread: string; chatUrl?: string; header: string[]; lines: string[] }

const lineHash = (line: string) => createHash('sha256').update(line.trim()).digest('hex').slice(0, 16);

/** A line ChatGPT should see: not ChatGPT's own, and not Gemini's unless it tags @ChatGPT
 * (so Gemini and ChatGPT never wake each other in a loop). */
export const forChatGPT = (line: string) => !CHATGPT_LOG.test(line) && !HELD_CHAIR_LOG.test(line) && (!GEMINI_LOG_LINE.test(line) || CHATGPT_TAG.test(line));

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
 * finishTaskChatGPT, which wakes the chair. Nothing is retried; a login failure pops up once until a successful answer.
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
    try {
      await completeChatGPTWait(this.registryUrl,file,task,peer,ids,r);
    } catch (e) { console.error(`[chatgpt-task-wake] ${file} TASK ${task}: ${String(e)}`); }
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
