import { closeSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

/** What the registry sends a chat that Claude's usage limit stopped, once the limit resets. */
export const CLAUDE_RESUME_TEXT = "tiếp tục";

/** A Claude Code chat whose last turn ended on the account's usage limit and that nobody has
 *  continued since. */
export interface ClaudeLimitStop {
  sessionId: string;
  cwd: string;
  transcriptPath: string;
  /** When the limit error was written (ms). */
  hitAt: number;
  /** When the limit message says the limit resets (ms), if it says. */
  resetAt?: number;
  text: string;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** `timeZone`'s UTC offset at instant `at`, in ms (wall clock = instant + offset). */
function zoneOffset(at: number, timeZone: string): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
    }).formatToParts(new Date(at)).map((p) => [p.type, Number(p.value)]),
  ) as Record<string, number>;
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - Math.floor(at / 1000) * 1000;
}

/** The first moment after `hitAt` that a Claude usage-limit message names as its reset:
 *  "You've hit your session limit · resets 2am (America/New_York)", "… resets Oct 25, 8am (…)",
 *  or the older "Claude AI usage limit reached|1761292800". */
export function parseClaudeResetAt(text: string, hitAt: number): number | undefined {
  const epoch = /\|(\d{10})\b/.exec(text);
  if (epoch) return Number(epoch[1]) * 1000;
  const m = /\bresets\s+(?:(?:on\s+)?([a-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b\s*(?:\(([^)]+)\))?/i.exec(text);
  if (!m) return undefined;
  const [, mon, day, h, min, ampm, zone] = m;
  const timeZone = zone?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const hour = (Number(h) % 12) + (ampm!.toLowerCase() === "pm" ? 12 : 0);
  const minute = Number(min ?? 0);
  let offset: number;
  try {
    offset = zoneOffset(hitAt, timeZone);
  } catch {
    return undefined;
  }
  const local = new Date(hitAt + offset);
  let year = local.getUTCFullYear();
  let month = local.getUTCMonth();
  let date = local.getUTCDate();
  if (mon) {
    month = MONTHS.indexOf(mon.toLowerCase());
    if (month < 0) return undefined;
    date = Number(day);
  }
  // The offset at the reset itself, so a daylight-saving change in between still lands right.
  const instant = (y: number, mo: number, d: number) => {
    const wall = Date.UTC(y, mo, d, hour, minute);
    return wall - zoneOffset(wall - offset, timeZone);
  };
  let at = instant(year, month, date);
  if (at <= hitAt) at = mon ? instant(++year, month, date) : instant(year, month, date + 1);
  return at;
}

const LIMIT_TEXT = /\bhit your (?:\w+ )?limit\b|\busage limit reached\b|\blimit reached\b/i;
/** Claude Code also tags "<model> requires usage credits. Switch to another model" as rate_limit:
 *  that never resets on its own, so continuing only repeats the same error. */
const NO_RESET_TEXT = /\brequires usage credits\b|\bswitch to another model\b/i;
const LOCAL_COMMAND = /^\s*<(?:command-|local-command-)/;
const TAIL_BYTES = 128 * 1024;

interface TranscriptEntry {
  type?: string;
  isMeta?: boolean;
  isSidechain?: boolean;
  isApiErrorMessage?: boolean;
  error?: string;
  timestamp?: string;
  cwd?: string;
  sessionId?: string;
  message?: { model?: string; content?: unknown };
}

function entryText(e: TranscriptEntry): string {
  const c = e.message?.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((p) => (p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string" ? (p as { text: string }).text : "")).join("\n");
  return "";
}

/** A turn the user or a tool really took: not a local slash command's echo, not a meta note. */
function isTurn(e: TranscriptEntry): boolean {
  if (e.isMeta || e.isSidechain) return false;
  if (e.type === "assistant") return true;
  if (e.type !== "user") return false;
  const c = e.message?.content;
  if (typeof c === "string") return !LOCAL_COMMAND.test(c);
  return Array.isArray(c) && c.some((p) => !(p && typeof p === "object" && (p as { type?: unknown }).type === "text" && LOCAL_COMMAND.test(String((p as { text?: unknown }).text ?? ""))));
}

function isLimitError(e: TranscriptEntry): boolean {
  if (e.type !== "assistant" || e.isApiErrorMessage !== true) return false;
  const text = entryText(e);
  return !NO_RESET_TEXT.test(text) && (e.error === "rate_limit" || LIMIT_TEXT.test(text));
}

interface TailScan {
  stop?: { at: number; text: string };
  /** The newest answer Claude actually gave in this transcript (ms). */
  okAt?: number;
  cwd?: string;
  sessionId?: string;
}

function scanTail(file: string, size: number): TailScan {
  let fd: number | undefined;
  let text = "";
  try {
    fd = openSync(file, "r");
    const start = Math.max(0, size - TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    text = buf.toString("utf8", 0, readSync(fd, buf, 0, buf.length, start));
    if (start > 0) text = text.slice(text.indexOf("\n") + 1);
  } catch {
    return {};
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  const out: TailScan = {};
  let last: TranscriptEntry | undefined;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let e: TranscriptEntry;
    try {
      e = JSON.parse(line) as TranscriptEntry;
    } catch {
      continue;
    }
    if (typeof e.cwd === "string") out.cwd = e.cwd;
    if (typeof e.sessionId === "string") out.sessionId = e.sessionId;
    if (!isTurn(e)) continue;
    last = e;
    const at = Date.parse(e.timestamp ?? "");
    if (e.type === "assistant" && !e.isApiErrorMessage && e.message?.model !== "<synthetic>" && Number.isFinite(at)) {
      out.okAt = Math.max(out.okAt ?? 0, at);
    }
  }
  if (last && isLimitError(last)) {
    const at = Date.parse(last.timestamp ?? "");
    if (Number.isFinite(at)) out.stop = { at, text: entryText(last) };
  }
  return out;
}

export interface ClaudeResumeOptions {
  /** Where Claude Code keeps transcripts (default $CLAUDE_CONFIG_DIR/projects or ~/.claude/projects). */
  projectsRoot?: string;
  statePath: string;
  /** Tell the chat to continue; true once the message is handed to the bridge. */
  send: (stop: ClaudeLimitStop) => Promise<boolean>;
  now?: () => number;
  /** Chats stopped longer ago than this are left alone (default 8 days: a weekly limit plus a day). */
  maxAgeMs?: number;
  /** Wait this long after the stated reset (default 2 min). */
  graceMs?: number;
  /** When the message names no reset time and no other chat has answered since (default 5 h). */
  fallbackMs?: number;
  log?: (line: string) => void;
}

interface ResumeState {
  /** sessionId → hitAt of the stop already answered with "continue". */
  sent: Record<string, number>;
  /** sessionId → recent send times, to cap repeats. */
  recent: Record<string, number[]>;
}

const DAY_MS = 86_400_000;
const MAX_SENDS_PER_DAY = 4;

/** Finds Claude Code chats that the account's usage limit stopped and, once the limit has reset
 *  (the time the message names, or any chat answering again after the stop), tells each of those
 *  exact chats to continue, once per stop. */
export class ClaudeQuotaResumer {
  private readonly seen = new Map<string, { mtimeMs: number; size: number; scan: TailScan }>();
  private running = false;
  /** The latest tick's scan, so senders can be told a chat is stopped without another scan. */
  private last: { stops: ClaudeLimitStop[]; okAt: number } | null = null;

  constructor(private readonly options: ClaudeResumeOptions) {}

  /** Until when Claude's usage limit keeps this chat from taking turns, or undefined when it can.
   *  The chat's own unanswered stop counts until it is due to resume; another chat's stop counts
   *  only when its message named the reset time (the limit belongs to the account). Any answer
   *  after a stop means the limit has reset. */
  limitedUntil(sessionId?: string): number | undefined {
    if (!this.last) return undefined;
    const now = this.now();
    let until: number | undefined;
    for (const stop of this.last.stops) {
      if (this.last.okAt > stop.hitAt) continue;
      if (stop.sessionId !== sessionId && stop.resetAt === undefined) continue;
      const due = stop.resetAt !== undefined ? stop.resetAt + (this.options.graceMs ?? 120_000) : stop.hitAt + (this.options.fallbackMs ?? 5 * 3_600_000);
      if (now < due && (until === undefined || due > until)) until = due;
    }
    return until;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private root(): string {
    return this.options.projectsRoot ?? join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "projects");
  }

  private load(): ResumeState {
    try {
      const s = JSON.parse(readFileSync(this.options.statePath, "utf8")) as Partial<ResumeState>;
      return { sent: s.sent ?? {}, recent: s.recent ?? {} };
    } catch {
      return { sent: {}, recent: {} };
    }
  }

  private save(state: ResumeState): void {
    mkdirSync(dirname(this.options.statePath), { recursive: true });
    const tmp = `${this.options.statePath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    renameSync(tmp, this.options.statePath);
  }

  /** Every recent main-chat transcript's stop (if it ended on the limit), and the newest answer
   *  any of them got. Transcripts are re-read only when they change. */
  scan(): { stops: ClaudeLimitStop[]; okAt: number } {
    const now = this.now();
    const maxAge = this.options.maxAgeMs ?? 8 * DAY_MS;
    const stops: ClaudeLimitStop[] = [];
    let okAt = 0;
    const live = new Set<string>();
    let dirs: string[] = [];
    try {
      dirs = readdirSync(this.root());
    } catch {
      return { stops, okAt };
    }
    for (const dir of dirs) {
      let names: string[] = [];
      try {
        names = readdirSync(join(this.root(), dir)).filter((n) => n.endsWith(".jsonl"));
      } catch {
        continue;
      }
      for (const name of names) {
        const file = join(this.root(), dir, name);
        let st: ReturnType<typeof statSync>;
        try {
          st = statSync(file);
        } catch {
          continue;
        }
        if (now - st.mtimeMs > maxAge) continue;
        live.add(file);
        let hit = this.seen.get(file);
        if (!hit || hit.mtimeMs !== st.mtimeMs || hit.size !== st.size) {
          hit = { mtimeMs: st.mtimeMs, size: st.size, scan: scanTail(file, st.size) };
          this.seen.set(file, hit);
        }
        const s = hit.scan;
        okAt = Math.max(okAt, s.okAt ?? 0);
        if (s.stop && now - s.stop.at <= maxAge) {
          stops.push({
            sessionId: s.sessionId ?? basename(name, ".jsonl"),
            cwd: s.cwd ?? "",
            transcriptPath: file,
            hitAt: s.stop.at,
            resetAt: parseClaudeResetAt(s.stop.text, s.stop.at),
            text: s.stop.text,
          });
        }
      }
    }
    for (const file of this.seen.keys()) if (!live.has(file)) this.seen.delete(file);
    return { stops, okAt };
  }

  /** Has the limit that made this stop reset? */
  private resetFor(stop: ClaudeLimitStop, okAt: number): boolean {
    if (okAt > stop.hitAt) return true;
    const due = stop.resetAt !== undefined ? stop.resetAt + (this.options.graceMs ?? 120_000) : stop.hitAt + (this.options.fallbackMs ?? 5 * 3_600_000);
    return this.now() >= due;
  }

  /** One pass: returns how many chats were told to continue. */
  async tick(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      const { stops, okAt } = this.scan();
      this.last = { stops, okAt };
      const state = this.load();
      const now = this.now();
      // A chat that went on (or aged out) needs no record; a later stop is a new one.
      const stopped = new Set(stops.map((s) => s.sessionId));
      let changed = false;
      for (const id of Object.keys(state.sent)) {
        if (!stopped.has(id)) {
          delete state.sent[id];
          changed = true;
        }
      }
      let sent = 0;
      for (const stop of stops) {
        if (state.sent[stop.sessionId] === stop.hitAt) continue;
        if (!stop.cwd || !this.resetFor(stop, okAt)) continue;
        const recent = (state.recent[stop.sessionId] ?? []).filter((t) => now - t < DAY_MS);
        if (recent.length >= MAX_SENDS_PER_DAY) continue;
        let ok = false;
        try {
          ok = await this.options.send(stop);
        } catch {
          ok = false;
        }
        if (!ok) continue;
        state.sent[stop.sessionId] = stop.hitAt;
        state.recent[stop.sessionId] = [...recent, now];
        sent++;
        this.options.log?.(`Claude usage limit reset: told chat ${stop.sessionId} (${stop.cwd}) to continue`);
      }
      if (sent || changed) this.save(state);
      return sent;
    } finally {
      this.running = false;
    }
  }
}
