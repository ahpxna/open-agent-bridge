import { appendFileSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ChannelMessage } from "../types/messages.js";

/** A bridge notice that needs no action (a held message, a quota change the status line also
 * shows, an event the chat caused itself, a progress line). It never wakes a chat: it stays in the
 * inbox, and a Claude chat sees it as a one-line note on its next prompt (argon-team hook), so it
 * costs no turn of its own. */
export function quietNotice(m: ChannelMessage): boolean {
  return m.meta?.quiet === true && !m.expectsResponse && !m.replyTo && m.kind !== "error" && !m.meta?.requiresUserAction;
}
/** Where quiet notices wait for the session's next prompt (read and emptied by the argon-team hook). */
export function hookNotesDir(): string {
  return join(process.env.OAB_RUNTIME_DIR || join(homedir(), "AgentBridge", "runtime"), "hook-notes");
}
/** Marks that workers' progress notes wait in the registry for this Claude session, so its next
 *  prompt (argon-team hook) collects them inline instead of their costing a turn of their own. */
function batchMark(sessionId: string): string | undefined {
  if (!/^[\w.-]{1,128}$/.test(sessionId)) return undefined;
  return join(process.env.OAB_RUNTIME_DIR || join(homedir(), "AgentBridge", "runtime"), "hook-batch", sessionId);
}
export function markBatch(sessionId: string): void {
  const path = batchMark(sessionId);
  if (!path) return;
  try {
    mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
    writeFileSync(path, "", { mode: 0o600 });
  } catch { /* best effort: the batch timer still delivers */ }
}
export function clearBatchMark(sessionId: string): void {
  const path = batchMark(sessionId);
  if (path) rmSync(path, { force: true });
}
export function noteForSession(sessionId: string, m: ChannelMessage): boolean {
  const text = typeof m.meta?.note === "string" ? m.meta.note : m.content;
  return addHookNote(sessionId, { at: m.createdAt || Date.now(), id: m.messageId, text: text.replace(/\s+/g, " ").slice(0, 400) });
}
export function addHookNote(sessionId: string, note: { at: number; id: string; text: string }, runtime?: string): boolean {
  if (!/^[\w.-]{1,128}$/.test(sessionId)) return false;
  try {
    const dir = runtime ? join(runtime, "hook-notes") : hookNotesDir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, sessionId);
    // Bounded: a chat that stays idle for days keeps only its latest notes.
    try { if (statSync(path).size > 64_000) rmSync(path, { force: true }); } catch { /* none yet */ }
    appendFileSync(path, JSON.stringify(note) + "\n", { mode: 0o600 });
    return true;
  } catch { return false; /* best effort: the notice is still in the inbox */ }
}
