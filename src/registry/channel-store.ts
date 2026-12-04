import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type {
  ChannelAck,
  ChannelConversationListEntry,
  ChannelConversationSnapshot,
  ChannelMessage,
} from "../types/messages.js";

const CHATGPT_STAFF_WINDOW_MS = 24 * 60 * 60_000;

export interface ChatGPTStaffCall {
  conversationId: string;
  messageId: string;
  identity: string;
  thread: string;
  named: boolean;
  taskId?: string;
  status: "pending" | "done" | "failed";
  requestedAt: number;
  lastActivity: number;
}

function staffCalls(snapshot: ChannelConversationSnapshot): ChatGPTStaffCall[] {
  const rows: ChatGPTStaffCall[] = [];
  for (const request of snapshot.messages) {
    const peer = request.toAgentId;
    if (request.kind !== "chat" || request.replyTo || request.expectsResponse !== true ||
        !request.fromAgentId.startsWith("cli-gpt-") || !peer?.startsWith("client-chatgpt-")) continue;

    const identity = request.identity ?? "global";
    const explicit = typeof request.meta?.chatgptThread === "string"
      ? request.meta.chatgptThread.trim() : "";
    const thread = explicit || request.conversationId.replace(/^gpt-/, "");
    const taskId = typeof request.taskId === "string" ? request.taskId.trim() : undefined;
    let lastActivity = request.createdAt;
    let done = false;
    let failed = false;
    for (const reply of snapshot.messages) {
      if (reply.replyTo !== request.messageId || reply.fromAgentId !== peer ||
          reply.toAgentId !== request.fromAgentId || (reply.identity ?? "global") !== identity) continue;
      done = true;
      lastActivity = Math.max(lastActivity, reply.createdAt);
    }
    for (const ack of snapshot.acknowledgements) {
      if (ack.messageId !== request.messageId) continue;
      const fromPeer = ack.actorId === peer && ack.actorType === "bridge";
      const fromRegistry = ack.actorId === "registry" && ack.actorType === "registry";
      if (!fromPeer && !fromRegistry) continue;
      lastActivity = Math.max(lastActivity, ack.timestamp);
      if (fromPeer && ack.state === "answered") done = true;
      if (ack.state === "failed") failed = true;
    }
    rows.push({
      conversationId: request.conversationId, messageId: request.messageId, identity,
      thread, named: !!explicit, taskId: taskId || undefined,
      status: done ? "done" : failed ? "failed" : "pending",
      requestedAt: request.createdAt, lastActivity,
    });
  }
  return rows;
}

export function defaultDbPath(): string {
  // Per-user, NOT process.cwd(): the registry is one shared daemon, and a
  // cwd-relative DB lands inside whatever project it happened to start from —
  // which then gets deleted under it (SQLITE_READONLY_DBMOVED, sends 500).
  return resolve(homedir(), "AgentBridge", "runtime", "registry", "registry.sqlite");
}

export class ChannelStore {
  private db: DatabaseSync;
  private readonly dbPath: string;
  private readonly parsed = new Map<string, { stamp: string; messages: ChannelMessage[]; acknowledgements: ChannelAck[] }>();
  /** Compiled statements, reused across polls instead of compiling the same SQL on every call. */
  private readonly statements = new Map<string, StatementSync>();

  private q(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  constructor(dbPath = defaultDbPath()) {
    this.dbPath = dbPath;
    this.db = this.open();
  }

  private open(): DatabaseSync {
    mkdirSync(dirname(this.dbPath), { recursive: true });
    const db = new DatabaseSync(this.dbPath);
    // The homedir DB is shared by every registry daemon a user starts: WAL lets
    // one read while another writes, busy_timeout waits out cross-process locks
    // instead of throwing SQLITE_BUSY straight into a 500.
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec(`
      CREATE TABLE IF NOT EXISTS channel_messages (
        message_id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_channel_messages_conversation
        ON channel_messages (conversation_id, created_at);

      CREATE TABLE IF NOT EXISTS channel_acks (
        ack_id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_channel_acks_conversation
        ON channel_acks (conversation_id, timestamp);

      CREATE TABLE IF NOT EXISTS channel_suppressed_conversations (
        conversation_id TEXT PRIMARY KEY,
        suppressed_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS chatgpt_staff_history (
        message_id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        identity TEXT NOT NULL,
        last_activity INTEGER NOT NULL,
        body TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_chatgpt_staff_history_activity
        ON chatgpt_staff_history (last_activity);
    `);
    return db;
  }

  /** Run a write, self-healing when the DB file was deleted/moved under the
   *  running daemon (SQLite reports "attempt to write a readonly database").
   *  Reopening recreates the file + schema and retries once; the prior history
   *  is already gone with the deleted inode, but the registry keeps serving
   *  instead of 500ing on every send until a manual restart. */
  private writable<T>(fn: () => T, conversationIds?: readonly string[]): T {
    // Forget only what this write touches; without ids, forget everything.
    if (conversationIds) for (const id of conversationIds) this.parsed.delete(id);
    else this.parsed.clear();
    try {
      return fn();
    } catch (err) {
      if (!/readonly database/i.test(String(err))) throw err;
      console.error(`[ChannelStore] DB at ${this.dbPath} became readonly (deleted under us?) — reopening`);
      // Open the replacement BEFORE discarding the old handle: if reopen fails
      // we keep the previous (still readable) handle and surface the original
      // write error, instead of bricking reads too.
      let next: DatabaseSync;
      try {
        next = this.open();
      } catch (reopenErr) {
        console.error(`[ChannelStore] reopen failed, keeping old handle: ${String(reopenErr)}`);
        throw err;
      }
      try {
        this.db.close();
      } catch {
        // Old handle already unusable.
      }
      this.db = next;
      this.statements.clear();
      return fn();
    }
  }

  /** Look up an existing message by id, regardless of conversation. */
  getMessage(messageId: string): ChannelMessage | undefined {
    const row = this.q(`
      SELECT payload_json
      FROM channel_messages
      WHERE message_id = ?
    `).get(messageId) as { payload_json: string } | undefined;
    return row ? (JSON.parse(row.payload_json) as ChannelMessage) : undefined;
  }

  /** Create a new message, or return the existing one if its `messageId` is already
   *  persisted. The returned `created` flag tells the caller whether this was a fresh
   *  insert (and therefore needs to be broadcast) or a duplicate retry that the caller
   *  should silently dedup.
   *
   *  Idempotency is keyed on `messageId`. Senders that retry `POST /channel/messages`
   *  with the same explicit `messageId` will only see one broadcast and one row in
   *  `channel_messages`. */
  createMessage(input: Omit<ChannelMessage, "conversationId" | "messageId" | "createdAt"> & {
    conversationId?: string;
    messageId?: string;
    createdAt?: number;
  }): { message: ChannelMessage; created: boolean } {
    if (input.messageId) {
      const existing = this.getMessage(input.messageId);
      if (existing) return { message: existing, created: false };
    }

    const message: ChannelMessage = {
      ...input,
      conversationId: input.conversationId ?? randomUUID(),
      messageId: input.messageId ?? randomUUID(),
      createdAt: input.createdAt ?? Date.now(),
      attemptCount: input.attemptCount ?? 1,
    };

    this.writable(() =>
      this.q(`
        INSERT INTO channel_messages (message_id, conversation_id, created_at, payload_json)
        VALUES (?, ?, ?, ?)
      `).run(
        message.messageId,
        message.conversationId,
        message.createdAt,
        JSON.stringify(message),
      ),
      [message.conversationId],
    );

    return { message, created: true };
  }

  addAck(ack: ChannelAck): ChannelAck {
    const ackId = randomUUID();
    this.writable(() =>
      this.q(`
        INSERT INTO channel_acks (ack_id, conversation_id, message_id, timestamp, payload_json)
        VALUES (?, ?, ?, ?, ?)
      `).run(
        ackId,
        ack.conversationId,
        ack.messageId,
        ack.timestamp,
        JSON.stringify(ack),
      ),
      [ack.conversationId],
    );
    return ack;
  }

  recentChatGPTStaff(identity: string, now: number): ChatGPTStaffCall[] {
    const since = now - CHATGPT_STAFF_WINDOW_MS;
    const history = this.q(`
      SELECT body FROM chatgpt_staff_history AS h
      WHERE h.identity = ? AND h.last_activity >= ?
        AND NOT EXISTS (
          SELECT 1 FROM channel_suppressed_conversations AS s
          WHERE s.conversation_id = h.conversation_id
        )
    `).all(identity, since) as Array<{body: string}>;
    const byMessage = new Map<string, ChatGPTStaffCall>();
    for (const {body} of history) {
      const row = JSON.parse(body) as ChatGPTStaffCall;
      byMessage.set(row.messageId, row);
    }

    const recent = this.q(`
      SELECT conversation_id FROM channel_messages
      WHERE conversation_id GLOB 'gpt-*' AND created_at >= ?
      UNION
      SELECT conversation_id FROM channel_acks
      WHERE conversation_id GLOB 'gpt-*' AND timestamp >= ?
    `).all(since, since) as Array<{conversation_id: string}>;
    for (const {conversation_id} of recent) {
      const snapshot = this.getConversation(conversation_id);
      if (!snapshot) continue;
      for (const row of staffCalls(snapshot)) {
        if (row.identity === identity && row.lastActivity >= since) byMessage.set(row.messageId, row);
      }
    }

    const names = new Map<string, Set<string>>();
    for (const row of byMessage.values()) {
      if (!row.named) continue;
      const set = names.get(row.conversationId) ?? new Set<string>();
      set.add(row.thread);
      names.set(row.conversationId, set);
    }

    const byThread = new Map<string, ChatGPTStaffCall>();
    const rows = [...byMessage.values()].sort((a, b) =>
      b.requestedAt - a.requestedAt || b.messageId.localeCompare(a.messageId));
    for (const row of rows) {
      const set = names.get(row.conversationId);
      const inherited = !row.named && set?.size === 1 ? [...set][0] : undefined;
      const thread = inherited ?? row.thread;
      const previous = byThread.get(thread);
      if (previous) {
        previous.lastActivity = Math.max(previous.lastActivity, row.lastActivity);
      } else {
        byThread.set(thread, {...row, thread, named: row.named || inherited !== undefined});
      }
    }
    return [...byThread.values()].sort((a, b) =>
      b.lastActivity - a.lastActivity || a.thread.localeCompare(b.thread));
  }

  getConversation(conversationId: string): ChannelConversationSnapshot | undefined {
    if (this.isConversationSuppressed(conversationId)) return undefined;
    // Same stamp as listConversations, so a conversation polled by id is parsed once per change too.
    const m = this.q(`
      SELECT COUNT(*) AS n, MAX(created_at) AS last, MAX(rowid) AS top
      FROM channel_messages WHERE conversation_id = ?
    `).get(conversationId) as { n: number; last: number; top: number };
    if (!m.n) return undefined;
    const a = this.q(`
      SELECT COUNT(*) AS n, MAX(rowid) AS top
      FROM channel_acks WHERE conversation_id = ?
    `).get(conversationId) as { n: number; top: number };
    const { messages, acknowledgements } = this.loadParsed(
      conversationId,
      `${m.n}:${m.last}:${m.top}|${a.n ? `${a.n}:${a.top}` : ""}`,
    );
    if (messages.length === 0) return undefined;

    return { conversationId, messages, acknowledgements };
  }

  listConversations(filter?: { pendingOnly?: boolean }): ChannelConversationListEntry[] {
    // Every inbox poll lists all conversations. One grouped pass per table (served by the
    // conversation indexes) gives each conversation a stamp; only a conversation whose stamp
    // moved (rows added, removed or retried, by us or by another connection) is read and
    // parsed again. Newest conversation first.
    const rows = this.q(`
      SELECT conversation_id AS id, COUNT(*) AS n, MAX(created_at) AS last, MAX(rowid) AS top
      FROM channel_messages
      GROUP BY conversation_id
      ORDER BY last DESC, top DESC
    `).all() as Array<{ id: string; n: number; last: number; top: number }>;
    const ackStamps = new Map(
      (this.q(`
        SELECT conversation_id AS id, COUNT(*) AS n, MAX(rowid) AS top
        FROM channel_acks
        GROUP BY conversation_id
      `).all() as Array<{ id: string; n: number; top: number }>).map((a) => [a.id, `${a.n}:${a.top}`]),
    );
    const suppressed = new Set(
      (this.q(`SELECT conversation_id AS id FROM channel_suppressed_conversations`).all() as Array<{ id: string }>)
        .map((r) => r.id),
    );

    const entries: ChannelConversationListEntry[] = [];
    const live = new Set<string>();
    for (const row of rows) {
      live.add(row.id);
      if (suppressed.has(row.id)) continue;

      const stamp = `${row.n}:${row.last}:${row.top}|${ackStamps.get(row.id) ?? ""}`;
      const { messages, acknowledgements } = this.loadParsed(row.id, stamp);
      if (messages.length === 0) continue;
      const entry = this.summarizeConversation(row.id, messages, acknowledgements);

      if (filter?.pendingOnly && !entry.pendingReply) continue;

      entries.push(entry);
    }
    // Conversations deleted elsewhere leave the cache too.
    for (const id of this.parsed.keys()) if (!live.has(id)) this.parsed.delete(id);

    return entries;
  }

  /** Delete every conversation whose most recent message is older than `cutoff`
   *  (a timestamp in ms). Removes the corresponding rows from `channel_messages`,
   *  `channel_acks`, and `channel_suppressed_conversations`. Returns the number
   *  of conversations deleted, for logging.
   *
   *  Used by the registry's hourly maintenance sweep to bound SQLite growth on
   *  long-running registries. Conversations actively used keep their `created_at`
   *  refreshed via every new inbound message, so the cutoff effectively measures
   *  "time since last activity". */
  deleteConversationsOlderThan(cutoff: number): number {
    const stale = this.q(`
      SELECT conversation_id, MAX(created_at) AS last_activity
      FROM channel_messages
      GROUP BY conversation_id
      HAVING last_activity < ?
    `).all(cutoff) as Array<{ conversation_id: string }>;

    if (stale.length === 0) return 0;

    // Statements prepared inside the callback so a self-heal reopen re-prepares
    // them against the fresh handle instead of the closed one.
    this.writable(() => {
      const deleteMessages = this.q(`DELETE FROM channel_messages WHERE conversation_id = ?`);
      const deleteAcks = this.q(`DELETE FROM channel_acks WHERE conversation_id = ?`);
      const deleteSuppressed = this.q(`DELETE FROM channel_suppressed_conversations WHERE conversation_id = ?`);
      for (const row of stale) {
        deleteMessages.run(row.conversation_id);
        deleteAcks.run(row.conversation_id);
        deleteSuppressed.run(row.conversation_id);
      }
    }, stale.map((row) => row.conversation_id));
    return stale.length;
  }

  /** Delete conversations that have reached a TERMINAL status (`answered` or
   *  `failed`) and whose last activity is older than `cutoff`. Keeps the store
   *  (and therefore every agent's inbox + the per-call scan) small so a burst of
   *  handled traffic never buries or stalls fresh messages. Returns the count.
   *
   *  Distinct from `deleteConversationsOlderThan` (a long retention backstop):
   *  this targets already-resolved threads on a much shorter horizon. */
  deleteTerminalConversationsOlderThan(cutoff: number, now = Date.now()): number {
    const since = now - CHATGPT_STAFF_WINDOW_MS;
    return this.writable(() => {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const candidates = this.listConversations().filter(entry =>
          (entry.status === "answered" || entry.status === "failed") &&
          (entry.lastMessage?.createdAt ?? 0) < cutoff);
        this.q("DELETE FROM chatgpt_staff_history WHERE last_activity < ?").run(since);
        const archive = this.q(`
          INSERT OR REPLACE INTO chatgpt_staff_history
            (message_id, conversation_id, identity, last_activity, body)
          VALUES (?, ?, ?, ?, ?)
        `);
        const deleteMessages = this.q(`DELETE FROM channel_messages WHERE conversation_id = ?`);
        const deleteAcks = this.q(`DELETE FROM channel_acks WHERE conversation_id = ?`);
        const deleteSuppressed = this.q(`DELETE FROM channel_suppressed_conversations WHERE conversation_id = ?`);
        for (const {conversationId} of candidates) {
          if (conversationId.startsWith("gpt-")) {
            const snapshot = this.getConversation(conversationId);
            if (snapshot) {
              for (const row of staffCalls(snapshot)) {
                if (row.status !== "pending" && row.lastActivity >= since) {
                  archive.run(row.messageId, conversationId, row.identity, row.lastActivity, JSON.stringify(row));
                }
              }
            }
          }
          deleteMessages.run(conversationId);
          deleteAcks.run(conversationId);
          deleteSuppressed.run(conversationId);
          this.parsed.delete(conversationId);
        }
        this.db.exec("COMMIT");
        return candidates.length;
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    }, []);
  }

  /** Find messages that are awaiting a reply but whose `expiresAt` deadline has
   *  passed without ever receiving a terminal ack (`answered` or `failed`). Used
   *  by the registry's ack sweeper to mark stuck conversations as failed and
   *  notify subscribers, instead of letting them sit in `pending` forever. */
  findExpiredAwaitingReply(now: number): ChannelMessage[] {
    const expired: ChannelMessage[] = [];
    const entries = this.listConversations();
    for (const entry of entries) {
      if (!entry.expired) continue;
      const { messages, acknowledgements: acks } = this.loadParsed(entry.conversationId);
      const latestAckByMessage = new Map<string, ChannelAck>();
      for (const ack of acks) latestAckByMessage.set(ack.messageId, ack);
      for (const msg of messages) {
        if (!msg.expectsResponse) continue;
        if (typeof msg.expiresAt !== "number" || msg.expiresAt > now) continue;
        const lastAck = latestAckByMessage.get(msg.messageId);
        if (lastAck?.state === "answered" || lastAck?.state === "failed") continue;
        expired.push(msg);
      }
    }
    return expired;
  }

  retryMessage(conversationId: string, messageId: string): ChannelMessage | undefined {
    const row = this.q(`
      SELECT payload_json
      FROM channel_messages
      WHERE conversation_id = ? AND message_id = ?
    `).get(conversationId, messageId) as { payload_json: string } | undefined;

    if (!row) return undefined;

    const current = JSON.parse(row.payload_json) as ChannelMessage;
    const retried: ChannelMessage = {
      ...current,
      attemptCount: (current.attemptCount ?? 1) + 1,
      createdAt: Date.now(),
    };

    const result = this.writable(() =>
      this.q(`
        UPDATE channel_messages
        SET created_at = ?, payload_json = ?
        WHERE message_id = ?
      `).run(retried.createdAt, JSON.stringify(retried), messageId),
      [conversationId],
    );
    // Post-heal the row may be gone (fresh DB): report not-found, not success.
    if (Number(result.changes ?? 0) === 0) return undefined;

    return retried;
  }

  suppressConversation(conversationId: string): boolean {
    const exists = this.q(`
      SELECT 1
      FROM channel_messages
      WHERE conversation_id = ?
      LIMIT 1
    `).get(conversationId);
    if (!exists) return false;

    this.writable(() =>
      this.q(`
        INSERT OR REPLACE INTO channel_suppressed_conversations (conversation_id, suppressed_at)
        VALUES (?, ?)
      `).run(conversationId, Date.now()),
      [conversationId],
    );
    return true;
  }

  reviveConversation(conversationId: string): boolean {
    const result = this.writable(() =>
      this.q(`
        DELETE FROM channel_suppressed_conversations
        WHERE conversation_id = ?
      `).run(conversationId),
      [conversationId],
    );
    return Number(result.changes ?? 0) > 0;
  }

  isConversationSuppressed(conversationId: string): boolean {
    const row = this.q(`
      SELECT 1
      FROM channel_suppressed_conversations
      WHERE conversation_id = ?
      LIMIT 1
    `).get(conversationId);
    return Boolean(row);
  }

  /** A conversation's history as listConversations reads it: every worker's inbox poll lists all
   *  conversations, so each one is parsed once per change instead of once per poll. */
  private loadParsed(conversationId: string, stamp?: string): { messages: ChannelMessage[]; acknowledgements: ChannelAck[] } {
    let hit = this.parsed.get(conversationId);
    if (!hit || (stamp !== undefined && hit.stamp !== stamp)) {
      hit = { stamp: stamp ?? "", messages: this.loadMessages(conversationId), acknowledgements: this.loadAcks(conversationId) };
      this.parsed.set(conversationId, hit);
    }
    return hit;
  }

  private loadMessages(conversationId: string): ChannelMessage[] {
    const rows = this.q(`
      SELECT payload_json
      FROM channel_messages
      WHERE conversation_id = ?
      ORDER BY created_at ASC
    `).all(conversationId) as Array<{ payload_json: string }>;

    return rows.map((row) => JSON.parse(row.payload_json) as ChannelMessage);
  }

  private loadAcks(conversationId: string): ChannelAck[] {
    const rows = this.q(`
      SELECT payload_json
      FROM channel_acks
      WHERE conversation_id = ?
      ORDER BY timestamp ASC
    `).all(conversationId) as Array<{ payload_json: string }>;

    return rows.map((row) => JSON.parse(row.payload_json) as ChannelAck);
  }

  private summarizeConversation(
    conversationId: string,
    messages: ChannelMessage[],
    acknowledgements: ChannelAck[],
  ): ChannelConversationListEntry {
    const now = Date.now();
    const lastMessage = messages[messages.length - 1]!;
    const latestAckByMessage = new Map<string, ChannelAck>();

    for (const ack of acknowledgements) {
      latestAckByMessage.set(ack.messageId, ack);
    }

    const pendingMessages = messages.filter((message) => {
      if (!message.expectsResponse) return false;
      const lastAck = latestAckByMessage.get(message.messageId);
      return lastAck?.state !== "answered" && lastAck?.state !== "failed";
    });

    const expired = pendingMessages.some(
      (message) => typeof message.expiresAt === "number" && message.expiresAt <= now,
    );
    const pendingReply = pendingMessages.length > 0 && !expired;
    const lastAckState = acknowledgements.length > 0
      ? acknowledgements[acknowledgements.length - 1]!.state
      : undefined;

    let status: ChannelConversationListEntry["status"] = "active";
    if (expired) status = "expired";
    else if (pendingMessages.length > 0) status = "pending";
    else if (lastAckState === "failed") status = "failed";
    else if (lastAckState === "answered") status = "answered";

    return {
      conversationId,
      lastMessage,
      pendingReply,
      expired,
      lastAckState,
      pendingCount: pendingMessages.length,
      pendingMessageIds: pendingMessages.map((message) => message.messageId),
      status,
    };
  }
}
