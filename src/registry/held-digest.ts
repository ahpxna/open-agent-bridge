import type { ChannelMessage } from "../types/messages.js";

/** Messages that waited for a Claude chat (usage limit, or offline) reach it as ONE turn: this
 *  text, grouped by sender and conversation. Only the newest question from each sender in a
 *  conversation stays open; earlier ones are listed as superseded. */
export interface HeldDigest {
  text: string;
  /** Older questions replaced by a newer one from the same sender and conversation. */
  superseded: string[];
}

const MAX_TOTAL = 14_000;
const clock = (ms: number) =>
  new Date(ms).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "America/New_York" });
const oneLine = (s: string, max: number) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

export function buildHeldDigest(messages: ChannelMessage[], reason: string, toAgentId: string, maxTotal = MAX_TOTAL): HeldDigest {
  const sorted = [...messages].sort((a, b) => a.createdAt - b.createdAt);
  const groups = new Map<string, ChannelMessage[]>();
  for (const m of sorted) {
    const key = `${m.fromAgentId}\u0000${m.conversationId}`;
    const list = groups.get(key);
    if (list) list.push(m);
    else groups.set(key, [m]);
  }
  const superseded: string[] = [];
  const senders = new Set(sorted.map((m) => m.fromAgentId));
  const first = sorted[0]?.createdAt ?? Date.now(), last = sorted[sorted.length - 1]?.createdAt ?? first;
  // Long digests shorten every line rather than drop senders.
  const lineMax = sorted.length > 30 ? 160 : sorted.length > 12 ? 260 : 600;
  const parts = [
    `Agent Bridge: ${sorted.length} message${sorted.length === 1 ? "" : "s"} from ${senders.size} sender${senders.size === 1 ? "" : "s"} ` +
      `waited while this chat ${reason} (${clock(first)}–${clock(last)} ET). They arrive together here, not as a turn each. ` +
      `Only the newest question from each sender is open; earlier questions it replaced are closed.`,
  ];
  for (const list of groups.values()) {
    const head = list[0]!;
    const questions = list.filter((m) => m.expectsResponse && !m.replyTo);
    const open = questions[questions.length - 1];
    for (const q of questions) if (q !== open) superseded.push(q.messageId);
    const lines = [
      `\n— From ${head.fromAgentName ? `${head.fromAgentName} (${head.fromAgentId})` : head.fromAgentId}, conversation ${head.conversationId}: ` +
        `${list.length} message${list.length === 1 ? "" : "s"}${questions.length > 1 ? `, ${questions.length} questions (${questions.length - 1} superseded)` : ""}`,
    ];
    for (const m of list) {
      if (m === open) continue;
      const tag = m.replyTo ? ` (reply to ${m.replyTo.slice(0, 8)})` : m.expectsResponse ? " (superseded question)" : "";
      lines.push(`  • ${clock(m.createdAt)}${tag}: ${oneLine(m.content, lineMax)}`);
    }
    if (open) {
      const expired = open.expiresAt !== undefined && open.expiresAt <= Date.now();
      lines.push(
        `  OPEN QUESTION ${clock(open.createdAt)}${expired ? " (the asker stopped waiting; answer only if it still matters)" : ""}: ${oneLine(open.content, lineMax * 3)}`,
        `    answer: reply(agentId="${open.fromAgentId}", conversationId="${open.conversationId}", replyTo="${open.messageId}", message=...)`,
      );
    }
    parts.push(lines.join("\n"));
  }
  let text = parts.join("\n");
  if (text.length > maxTotal) {
    text = `${text.slice(0, maxTotal - 200)}\n… (digest cut; channel_inbox and the conversations above hold every message in full; to: ${toAgentId})`;
  }
  return { text, superseded };
}
