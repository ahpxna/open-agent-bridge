import {closeSync, existsSync, openSync, readSync, readdirSync, statSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {PROMPT_MARKER} from '../client/injection-prompt.js';

/** One thing that happened in a boss's chat, read from the chat's own transcript. */
export interface ChatEvent {
  at: number;
  /** in: someone wrote to the chat; say: the chat answered; do: it ran a tool. */
  kind: 'in' | 'say' | 'do';
  /** Sender of an `in`: 'user', or the peer's name. */
  from?: string;
  text: string;
}

const CHUNK = 4 * 1024 * 1024, REACH = 48 * 1024 * 1024, KEEP = 600;
const SESSION = /^[0-9a-f]{8}-[0-9a-f-]{27}$/i;

type Row = Record<string, any>;
const clip = (text: string, max = 12_000) => text.length > max ? text.slice(0, max) + '…' : text;
const textOf = (content: unknown): string => typeof content === 'string' ? content
  : Array.isArray(content) ? content.map(b => b?.type === 'text' || b?.type === 'input_text' || b?.type === 'Text' ? b.text : '').filter(Boolean).join('\n') : '';
const bare = (text: string) => text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').replace(/^<channel[^>]*>|<\/channel>\s*$/g, '').trim();

function incoming(at: number, origin: Row | undefined, text: string): ChatEvent[] {
  if (origin?.kind !== 'human' && origin?.kind !== 'peer') return [];
  // The bridge hands a peer's message to Codex as a user turn, framed by its own prompt.
  const framed = text.trimStart().startsWith(PROMPT_MARKER);
  const from = origin.kind === 'human' && !framed ? 'user' : String(origin.name ?? /· from (.+?) \(/.exec(text)?.[1] ?? 'Bridge');
  const body = bare(typeof origin.body === 'string' ? origin.body : /-+ BEGIN MESSAGE -+\n([\s\S]*?)\n-+ END MESSAGE -+/.exec(text)?.[1] ?? text);
  return body ? [{at, kind: 'in', from, text: clip(body)}] : [];
}

export function claudeEvents(row: Row): ChatEvent[] {
  if (row.isSidechain) return [];
  const at = Date.parse(row.timestamp ?? '') || 0;
  if (row.type === 'user') return incoming(at, row.origin, textOf(row.message?.content));
  if (row.type === 'attachment') return row.attachment?.type === 'queued_command'
    ? incoming(at, row.attachment.origin, textOf(row.attachment.prompt)) : [];
  if (row.type !== 'assistant' || !Array.isArray(row.message?.content)) return [];
  return row.message.content.flatMap((b: Row): ChatEvent[] => {
    if (b.type === 'text' && b.text?.trim()) return [{at, kind: 'say', text: clip(b.text.trim())}];
    if (b.type !== 'tool_use') return [];
    const i = b.input ?? {}, what = i.description ?? i.file_path ?? i.query ?? i.url ?? i.skill ?? i.intro ?? '';
    return [{at, kind: 'do', text: clip([String(b.name).replace(/^mcp__/, '').replace(/__/g, ' · '), what].filter(Boolean).join(': '), 300)}];
  });
}

export function codexEvents(row: Row): ChatEvent[] {
  const at = Date.parse(row.timestamp ?? '') || 0, p = row.payload ?? {};
  if (row.type !== 'event_msg') return [];
  if (p.type === 'user_message') return incoming(at, {kind: 'human'}, String(p.message ?? ''));
  if (p.type === 'agent_message') return p.message?.trim() ? [{at, kind: 'say', text: clip(p.message.trim())}] : [];
  if (p.type !== 'item_completed') return [];
  const item = p.item ?? {}, text = textOf(item.content);
  switch (item.type) {
    case 'UserMessage': return incoming(at, {kind: 'human'}, text);
    case 'AgentMessage': return text.trim() ? [{at, kind: 'say', text: clip(text.trim())}] : [];
    case 'CommandExecution': return [{at, kind: 'do', text: clip('Chạy lệnh: ' + (item.parsed_cmd?.[0]?.cmd ?? item.command?.at?.(-1) ?? ''), 300)}];
    case 'FileChange': return [{at, kind: 'do', text: clip('Sửa file: ' + Object.keys(item.changes ?? {}).join(', '), 300)}];
    case 'McpToolCall': return [{at, kind: 'do', text: `${item.server} · ${item.tool}`}];
    default: return [];
  }
}

function read(path: string, start: number, end: number): Buffer {
  const fd = openSync(path, 'r'), buffer = Buffer.alloc(end - start);
  try {
    let n = 0;
    while (n < buffer.length) {
      const got = readSync(fd, buffer, n, buffer.length - n, start + n);
      if (!got) break;
      n += got;
    }
    return buffer.subarray(0, n);
  } finally { closeSync(fd); }
}

function parse(text: string, events: (row: Row) => ChatEvent[]): ChatEvent[] {
  return text.split('\n').flatMap(line => {
    // Transcripts are mostly tool output and request copies: skip those rows without parsing them.
    if (!/"type":"(?:user|assistant|attachment|event_msg)"/.test(line.slice(0, 4000)) && !/"type":"(?:user|assistant|attachment)"/.test(line.slice(-4000))) return [];
    try { return events(JSON.parse(line) as Row); } catch { return []; }
  });
}

/** Follows transcripts: the first read goes back far enough for a few messages, later reads take only what was added. */
export class ChatReader {
  private readonly open = new Map<string, {end: number; events: ChatEvent[]}>();
  private readonly paths = new Map<string, string>();
  constructor(private readonly home: string) {}

  events(provider: 'claude' | 'codex', sessionId: string): ChatEvent[] | undefined {
    const path = this.path(provider, sessionId);
    if (!path) return undefined;
    const kind = provider === 'claude' ? claudeEvents : codexEvents, size = statSync(path).size;
    let seen = this.open.get(path);
    if (!seen || size < seen.end) seen = this.first(path, size, kind);
    else if (size > seen.end) {
      const added = read(path, seen.end, size), whole = added.lastIndexOf(10) + 1;
      seen = {end: seen.end + whole, events: [...seen.events, ...parse(added.toString('utf8', 0, whole), kind)].slice(-KEEP)};
    }
    this.open.delete(path);
    this.open.set(path, seen);
    if (this.open.size > 12) this.open.delete(this.open.keys().next().value!);
    return seen.events;
  }

  private first(path: string, size: number, kind: (row: Row) => ChatEvent[]) {
    let start = size, rest: Buffer = Buffer.alloc(0), events: ChatEvent[] = [], end = 0;
    while (start > 0 && size - start < REACH && events.filter(e => e.kind === 'in').length < 8) {
      const from = Math.max(0, start - CHUNK), chunk = Buffer.concat([read(path, from, start), rest]);
      const head = from ? chunk.indexOf(10) + 1 : 0;
      if (from && !head) { rest = chunk; start = from; continue; }
      end ||= from + chunk.lastIndexOf(10) + 1;
      events = [...parse(chunk.toString('utf8', head), kind), ...events];
      rest = Buffer.from(chunk.subarray(0, head));
      start = from;
    }
    return {end, events: events.slice(-KEEP)};
  }

  private path(provider: 'claude' | 'codex', sessionId: string): string | undefined {
    if (!SESSION.test(sessionId)) return undefined;
    const known = this.paths.get(sessionId);
    if (known && existsSync(known)) return known;
    const found = provider === 'claude' ? this.claudePath(sessionId) : this.codexPath(sessionId);
    if (found) this.paths.set(sessionId, found);
    return found;
  }

  private claudePath(sessionId: string): string | undefined {
    const root = join(this.home, '.claude', 'projects');
    try { return readdirSync(root).map(dir => join(root, dir, sessionId + '.jsonl')).find(existsSync); } catch { return undefined; }
  }

  private codexPath(sessionId: string): string | undefined {
    for (const home of ['.codex', '.codex-cli'].map(dir => join(this.home, dir))) {
      try {
        const state = readdirSync(home).filter(n => /^state_\d+\.sqlite$/.test(n)).sort((a, b) => parseInt(b.slice(6)) - parseInt(a.slice(6)))[0];
        if (!state) continue;
        const db = new DatabaseSync(join(home, state), {readOnly: true});
        try {
          const path = db.prepare('SELECT rollout_path FROM threads WHERE id=?').get(sessionId)?.rollout_path;
          if (typeof path === 'string' && existsSync(path)) return path;
        } finally { db.close(); }
      } catch { /* the other Codex home may still have it */ }
    }
    return undefined;
  }
}

/** What the user told the chat, and its last words on each of those turns. Messages from other chats are left out. */
export function conversation(events: ChatEvent[], working: boolean): ChatEvent[] {
  let mine = false;
  return events.filter((e, i) => {
    if (e.kind === 'in') return mine = e.from === 'user';
    if (e.kind === 'do' || !mine) return false;
    const after = events.slice(i + 1).find(x => x.kind !== 'do');
    return after ? after.kind === 'in' : !working;
  });
}

/** The turn in progress, or the last one, from the message that started it. */
export function currentTurn(events: ChatEvent[]): ChatEvent[] {
  return events.slice(Math.max(0, events.map(e => e.kind).lastIndexOf('in')));
}
