import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ChannelMessage, OfflineClient, RegistryEntry } from "../types/messages.js";
import { defaultDbPath } from "./channel-store.js";
import { ChatDiscovery, type ChatDiscoveryOptions } from "./chat-discovery.js";
import { canonicalCodexHome, isCodexTwin } from "../gemini-web/codex-twins.js";
import { worktreeOrigin } from "../gemini-web/session-router.js";
import { ChatWakeManager, type ChatWakeOptions, type WakeDecision, type WakeRunRecord } from "./chat-wake.js";

// Heartbeats arrive every 30 s per session; the last-seen time only needs to be this exact.
const TOUCH_INTERVAL_MS = 10 * 60_000;

function homeKey(home: unknown): string | undefined {
  return typeof home === "string" && home.trim() ? canonicalCodexHome(home) : undefined;
}

/** Canonical project identity. A worktree is equivalent to its origin only when Git
 *  verifies that relationship; an arbitrary folder move is a different project. */
function canonicalProjectKey(entry: { projectPath?: unknown; originPath?: unknown }): string | undefined {
  if (typeof entry.projectPath !== "string" || !entry.projectPath.trim()) return undefined;
  const canonicalPath = (path: string): string => {
    const resolved = resolve(path);
    try { return existsSync(resolved) ? realpathSync(resolved) : resolved; }
    catch { return resolved; }
  };
  const project = canonicalPath(entry.projectPath);
  if (typeof entry.originPath !== "string" || !entry.originPath.trim()) return project;
  const verifiedOrigin = worktreeOrigin(project);
  if (!verifiedOrigin) return project;
  const origin = canonicalPath(verifiedOrigin);
  return canonicalPath(entry.originPath) === origin ? origin : project;
}

export interface ClientDirectoryOptions extends ChatDiscoveryOptions {
  discovery?: ChatDiscovery | ChatDiscoveryOptions | false;
  wake?: ChatWakeOptions;
}

export interface QueuedOfflineMessageRow {
  messageId: string;
  conversationId: string;
  toAgentId: string;
  sessionKey: string | null;
  createdAt: number;
}

/** Client sessions that registered at least once or were discovered from local transcripts,
 *  kept after their process exits so a message to a stopped chat can wait for it instead of
 *  failing. Rows hold registration metadata only (project, client, chat id and title), never
 *  message content. */
export class ClientDirectory {
  private readonly db: DatabaseSync;
  private readonly touched = new Map<string, number>();
  private readonly discovery: ChatDiscovery | null;
  readonly wakeManager: ChatWakeManager;

  constructor(dbPath: string, options: ClientDirectoryOptions = {}) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS known_clients (
        agent_id TEXT PRIMARY KEY,
        session_key TEXT,
        last_seen INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_known_clients_session ON known_clients (session_key);

      CREATE TABLE IF NOT EXISTS offline_messages (
        message_id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        to_agent_id TEXT NOT NULL,
        session_key TEXT,
        created_at INTEGER NOT NULL,
        delivered_at INTEGER,
        delivered_to_agent_id TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_offline_messages_target
        ON offline_messages (session_key, to_agent_id, delivered_at, created_at);
    `);

    const explicitOpts =
      typeof options.discovery === "object" && options.discovery !== null
        ? { ...options, ...options.discovery }
        : options;
    const hasExplicitRoots = Boolean(
      explicitOpts.claudeProjectsRoot ||
        explicitOpts.claudeRoot ||
        explicitOpts.codexRoot ||
        explicitOpts.codexHome ||
        process.env.OAB_CLAUDE_PROJECTS_ROOT ||
        process.env.OAB_CODEX_ROOT,
    );
    const defaultClaudeProjectsRoot =
      hasExplicitRoots || dbPath === defaultDbPath()
        ? explicitOpts.claudeProjectsRoot ??
          (explicitOpts.claudeRoot ? join(explicitOpts.claudeRoot, "projects") : undefined)
        : join(dirname(dbPath), ".claude", "projects");
    const defaultCodexRoot =
      hasExplicitRoots || dbPath === defaultDbPath()
        ? explicitOpts.codexRoot ?? explicitOpts.codexHome
        : join(dirname(dbPath), ".codex");

    if (options.discovery === false) {
      this.discovery = null;
    } else if (options.discovery instanceof ChatDiscovery) {
      this.discovery = options.discovery;
    } else if (hasExplicitRoots || dbPath === defaultDbPath()) {
      this.discovery = new ChatDiscovery(explicitOpts);
    } else {
      this.discovery = new ChatDiscovery({
        ...explicitOpts,
        claudeProjectsRoot: defaultClaudeProjectsRoot,
        codexRoot: defaultCodexRoot,
      });
    }

    const baseRuntimeDir =
      options.wake?.runtimeDir ??
      (dbPath === defaultDbPath() ? dirname(dirname(dbPath)) : join(dirname(dbPath), "runtime"));
    this.wakeManager = new ChatWakeManager(this.db, {
      runtimeDir: baseRuntimeDir,
      claudeProjectsRoot: defaultClaudeProjectsRoot,
      codexRoot: defaultCodexRoot,
      ...(typeof explicitOpts.now === "function" ? { now: explicitOpts.now } : {}),
      ...options.wake,
    });
  }

  /** Whether a registry entry is a chat someone could message: not the dashboard, a bridge
   *  daemon (its chat is listed through the inner client) or a skilled agent. */
  static isChat(entry: RegistryEntry): boolean {
    if (entry.entryType !== "client" || entry.agentId === "client-dashboard-ui") return false;
    const version = entry.clientInfo?.clientVersion ?? "";
    return !["app-server-bridge", "acp-bridge", "opencode-plugin-bridge"].includes(version) && (entry.card?.skills?.length ?? 0) === 0;
  }

  static scopedSessionKey(ctx?: { provider?: string; sessionId?: string; codexTwin?: string }): string | null {
    if (!ctx?.provider || !ctx?.sessionId) return null;
    if (ctx.provider === "codex" && (ctx.codexTwin === "desktop" || ctx.codexTwin === "cli")) {
      return `codex:${ctx.codexTwin}:${ctx.sessionId}`;
    }
    return `${ctx.provider}:${ctx.sessionId}`;
  }

  /** Remember a registered chat. A chat that comes back under another id replaces only its
   *  older row with the same identity, provider, session, Codex twin/home and canonical project,
   *  retaining any old binding still referenced by an undelivered message. */
  record(entry: RegistryEntry, at = Date.now()): void {
    if (!ClientDirectory.isChat(entry)) return;
    const sessionKey = ClientDirectory.scopedSessionKey(entry.sessionContext);
    if (entry.sessionContext?.sessionId) {
      const entryIdentity = entry.identity ?? "global";
      const entryTwin = entry.sessionContext.codexTwin ?? "";
      const entryHome = entry.sessionContext.codexHome ?? "";
      const entryProject = canonicalProjectKey(entry);
      const bareKey = `${entry.sessionContext.provider}:${entry.sessionContext.sessionId}`;
      const existing = this.db
        .prepare("SELECT agent_id, payload_json FROM known_clients WHERE (session_key = ? OR session_key = ?) AND agent_id != ?")
        .all(sessionKey, bareKey, entry.agentId) as Array<{ agent_id: string; payload_json: string }>;
      for (const row of existing) {
        try {
          const parsed = JSON.parse(row.payload_json) as Omit<RegistryEntry, "lastHeartbeat" | "healthy">;
          const prevIdentity = parsed.identity ?? "global";
          const prevTwin = parsed.sessionContext?.codexTwin ?? "";
          const prevHome = parsed.sessionContext?.codexHome ?? "";
          const prevProject = canonicalProjectKey(parsed);
          if (prevIdentity !== entryIdentity) continue;
          if (entry.sessionContext.provider === "codex" &&
            (prevTwin !== entryTwin || prevHome !== entryHome || !entryProject || prevProject !== entryProject)) continue;
          this.db.prepare(`DELETE FROM known_clients WHERE agent_id = ?
            AND NOT EXISTS (SELECT 1 FROM offline_messages WHERE to_agent_id = ? AND delivered_at IS NULL)`)
            .run(row.agent_id, row.agent_id);
        } catch { /* keep unparseable row untouched */ }
      }
    }
    const { lastHeartbeat: _heartbeat, healthy: _healthy, ...registration } = entry;
    this.db.prepare(`
      INSERT INTO known_clients (agent_id, session_key, last_seen, payload_json) VALUES (?, ?, ?, ?)
      ON CONFLICT(agent_id) DO UPDATE SET session_key = excluded.session_key, last_seen = excluded.last_seen, payload_json = excluded.payload_json
    `).run(entry.agentId, sessionKey, at, JSON.stringify(registration));
    this.touched.set(entry.agentId, at);
  }

  /** Note that a known chat was alive at `at`. `force` writes even when it was noted recently
   *  (used when it disconnects). */
  touch(agentId: string, at = Date.now(), force = false): void {
    if (!force && at - (this.touched.get(agentId) ?? 0) < TOUCH_INTERVAL_MS) return;
    this.db.prepare("UPDATE known_clients SET last_seen = ? WHERE agent_id = ?").run(at, agentId);
    this.touched.set(agentId, at);
  }

  /** Known and discovered chats that are not connected now, most recently seen first. */
  offline(
    liveAgentIds: ReadonlySet<string>,
    identity?: string,
    liveSessions: ReadonlySet<string> = new Set(),
  ): OfflineClient[] {
    const rows = this.db.prepare("SELECT session_key, last_seen, payload_json FROM known_clients ORDER BY last_seen DESC").all() as Array<{
      session_key: string | null;
      last_seen: number;
      payload_json: string;
    }>;

    const discoveredList =
      this.discovery && (identity === undefined || identity === "global")
        ? this.discovery.discoverOfflineClients(identity ?? "global")
        : [];
    const discoveredByScoped = new Map<string, OfflineClient>();
    const discoveredByAgentId = new Map<string, OfflineClient>();
    for (const d of discoveredList) {
      discoveredByAgentId.set(d.agentId, d);
      const dKey = ClientDirectory.scopedSessionKey(d.sessionContext);
      if (dKey) {
        discoveredByScoped.set(`${d.identity ?? "global"}\0${dKey}`, d);
      }
    }

    const seenAgentIds = new Set<string>(liveAgentIds);
    const seenScopedKeys = new Set<string>();
    const isLiveSession = (rowIdentity: string, scopedKey: string | null): boolean => {
      if (!scopedKey) return false;
      return liveSessions.has(`${rowIdentity}\0${scopedKey}`) || liveSessions.has(scopedKey);
    };
    const result: OfflineClient[] = [];

    for (const row of rows) {
      const registration = JSON.parse(row.payload_json) as Omit<RegistryEntry, "lastHeartbeat" | "healthy">;
      const rowIdentity = registration.identity ?? "global";
      const scopedKey = ClientDirectory.scopedSessionKey(registration.sessionContext) ?? row.session_key;
      const dedupeKey = scopedKey ? `${rowIdentity}\0${scopedKey}` : null;

      if (liveAgentIds.has(registration.agentId) || isLiveSession(rowIdentity, scopedKey) || (dedupeKey && seenScopedKeys.has(dedupeKey))) {
        seenAgentIds.add(registration.agentId);
        if (dedupeKey) seenScopedKeys.add(dedupeKey);
        continue;
      }

      seenAgentIds.add(registration.agentId);
      if (dedupeKey) seenScopedKeys.add(dedupeKey);

      if (identity !== undefined && rowIdentity !== identity) continue;

      const disc = (dedupeKey ? discoveredByScoped.get(dedupeKey) : undefined) ?? discoveredByAgentId.get(registration.agentId);
      const mergedSessionContext = registration.sessionContext
        ? {
            ...registration.sessionContext,
            ...(disc?.sessionContext?.title && !registration.sessionContext.title
              ? { title: disc.sessionContext.title }
              : {}),
            ...(disc?.sessionContext?.codexTwin && !registration.sessionContext.codexTwin && !registration.sessionContext.codexHome
              ? { codexTwin: disc.sessionContext.codexTwin, ...(disc.sessionContext.codexHome ? { codexHome: disc.sessionContext.codexHome } : {}) }
              : {}),
          }
        : disc?.sessionContext;
      const lastSeen = disc ? Math.max(row.last_seen, disc.lastHeartbeat) : row.last_seen;

      result.push({
        ...registration,
        ...(disc?.originPath && !registration.originPath ? { originPath: disc.originPath } : {}),
        ...(mergedSessionContext ? { sessionContext: mergedSessionContext } : {}),
        lastHeartbeat: lastSeen,
        healthy: false,
        offline: true,
      });
    }

    for (const disc of discoveredList) {
      const discIdentity = disc.identity ?? "global";
      const scopedKey = ClientDirectory.scopedSessionKey(disc.sessionContext);
      const dedupeKey = scopedKey ? `${discIdentity}\0${scopedKey}` : null;
      if (seenAgentIds.has(disc.agentId)) continue;
      if (isLiveSession(discIdentity, scopedKey) || (dedupeKey && seenScopedKeys.has(dedupeKey))) continue;
      seenAgentIds.add(disc.agentId);
      if (dedupeKey) seenScopedKeys.add(dedupeKey);
      result.push(disc);
    }

    result.sort((a, b) => b.lastHeartbeat - a.lastHeartbeat);
    return result;
  }

  /** Find an offline chat by its agentId across known_clients and discovered chats. */
  findOfflineById(
    agentId: string,
    liveAgentIds: ReadonlySet<string> = new Set(),
    liveSessions: ReadonlySet<string> = new Set(),
  ): OfflineClient | undefined {
    return this.offline(liveAgentIds, undefined, liveSessions).find((c) => c.agentId === agentId);
  }

  /** Record a durable offline message waiting for its target session to register or report in. */
  enqueueOfflineMessage(params: {
    messageId: string;
    conversationId: string;
    toAgentId: string;
    sessionKey?: string | null;
    createdAt: number;
  }): void {
    this.db.prepare(`
      INSERT INTO offline_messages (message_id, conversation_id, to_agent_id, session_key, created_at, delivered_at)
      VALUES (?, ?, ?, ?, ?, NULL)
      ON CONFLICT(message_id) DO UPDATE SET
        session_key = COALESCE(offline_messages.session_key, excluded.session_key)
    `).run(
      params.messageId,
      params.conversationId,
      params.toAgentId,
      params.sessionKey ?? null,
      params.createdAt,
    );
  }

  /** Whether a message is currently queued for an offline chat and not yet delivered. */
  isQueuedOffline(messageId: string): boolean {
    const row = this.db
      .prepare("SELECT 1 FROM offline_messages WHERE message_id = ? AND delivered_at IS NULL")
      .get(messageId);
    return Boolean(row);
  }

  /** Sessions with undelivered queued messages whose key starts with `prefix` (e.g. "claude:"). */
  pendingSessionKeys(prefix: string): string[] {
    const rows = this.db
      .prepare("SELECT DISTINCT session_key FROM offline_messages WHERE delivered_at IS NULL AND substr(session_key, 1, ?) = ?")
      .all(prefix.length, prefix) as Array<{ session_key: string }>;
    return rows.map((r) => r.session_key);
  }

  /** Pending (undelivered) messageIds queued for a session. */
  pendingOfflineMessageIdsForSession(sessionKey: string, toAgentId?: string): string[] {
    const rows = this.db
      .prepare(`
        SELECT message_id
        FROM offline_messages
        WHERE delivered_at IS NULL
          AND (session_key = ? OR (? IS NOT NULL AND to_agent_id = ?))
        ORDER BY created_at ASC, rowid ASC
      `)
      .all(sessionKey, toAgentId ?? null, toAgentId ?? null) as Array<{ message_id: string }>;
    return rows.map((r) => r.message_id);
  }

  /** Update the persisted `toAgentId` of a channel message when an offline session reconnects
   *  under its live clientAgentId, so subsequent GET /channel/conversations/:id reads match. */
  retargetChannelMessage(messageId: string, resolvedAgentId: string): ChannelMessage | undefined {
    const row = this.db
      .prepare("SELECT payload_json FROM channel_messages WHERE message_id = ?")
      .get(messageId) as { payload_json: string } | undefined;
    if (!row) return undefined;
    const msg = JSON.parse(row.payload_json) as ChannelMessage;
    if (msg.toAgentId === resolvedAgentId) return msg;
    const updated: ChannelMessage = { ...msg, toAgentId: resolvedAgentId };
    this.db
      .prepare("UPDATE channel_messages SET payload_json = ? WHERE message_id = ?")
      .run(JSON.stringify(updated), messageId);
    return updated;
  }

  maybeWakeSession(params: {
    provider: "claude" | "codex";
    sessionId: string;
    cwd: string;
    originPath?: string;
    transcriptPath?: string;
    identity?: string;
    triggerMessageIds: string[];
    isLiveInRegistry: boolean;
    senderWakeRun?: boolean;
    prompt?: string;
  }): Promise<WakeDecision> {
    return this.wakeManager.maybeWake(params);
  }

  listWakeRuns(limit = 50): WakeRunRecord[] {
    return this.wakeManager.listWakeRuns(limit);
  }

  /** Atomically claim undelivered offline messages for a registering or hook-reporting session,
   *  in creation order, so they are delivered once even across registry restarts. */
  claimOfflineMessages(params: {
    agentId?: string;
    provider?: "claude" | "codex";
    sessionId?: string;
    codexTwin?: "desktop" | "cli";
    codexHome?: string;
    cwd?: string;
    identity?: string;
    now?: number;
  }): QueuedOfflineMessageRow[] {
    let self: Omit<RegistryEntry, "lastHeartbeat" | "healthy"> | undefined;
    if (params.agentId) {
      const row = this.db.prepare("SELECT payload_json FROM known_clients WHERE agent_id = ?")
        .get(params.agentId) as { payload_json: string } | undefined;
      if (row) {
        try { self = JSON.parse(row.payload_json); }
        catch { return []; }
      }
    }
    const ctx = self?.sessionContext;
    const identity = params.identity ?? self?.identity ?? "global";
    const provider = params.provider ?? ctx?.provider;
    const sessionId = params.sessionId ?? ctx?.sessionId;
    const callerTwin = params.codexTwin ?? ctx?.codexTwin;
    const callerHome = homeKey(params.codexHome ?? ctx?.codexHome);
    const callerProject = canonicalProjectKey(self ?? { projectPath: params.cwd });
    if (self && ((self.identity ?? "global") !== identity ||
      (ctx?.provider && ctx.provider !== provider) ||
      (ctx?.sessionId && ctx.sessionId !== sessionId))) return [];

    // A legacy Desktop ID is also the generated ID of a twin-less caller. An ID
    // alone cannot resolve that collision or supply missing Codex home metadata.
    if (provider === "codex") {
      if (!isCodexTwin(callerTwin) || !callerHome) return [];
      if (self && (ctx?.provider !== "codex" || !ctx.sessionId ||
        ctx.codexTwin !== callerTwin || homeKey(ctx.codexHome) !== callerHome)) return [];
    }

    const scopedKey = ClientDirectory.scopedSessionKey({ provider, sessionId, codexTwin: callerTwin });
    const bareKey = provider && sessionId ? `${provider}:${sessionId}` : null;
    const candidateAgentIds = new Set<string>();
    if (params.agentId && (provider !== "codex" || self)) candidateAgentIds.add(params.agentId);
    const knownAgentIds = new Set<string>();
    const foreignAgentIds = new Set<string>();
    const bindings = new Set<string>();
    const bindingKey = (rowIdentity: string, twin: unknown, home: unknown, project: string | undefined) =>
      JSON.stringify([rowIdentity, twin ?? null, homeKey(home) ?? null, project ?? null]);
    const callerBinding = bindingKey(identity, callerTwin, callerHome, callerProject);
    const matchesBinding = (rowIdentity: string, twin: unknown, home: unknown, project: string | undefined) => {
      if (provider === "codex") {
        const key = bindingKey(rowIdentity, twin, home, project);
        bindings.add(key);
        return Boolean(callerProject && project && key === callerBinding);
      }
      return rowIdentity === identity;
    };

    if (bareKey) {
      const allKnown = this.db
        .prepare("SELECT agent_id, payload_json FROM known_clients WHERE session_key = ? OR session_key = ? OR session_key LIKE ?")
        .all(scopedKey, bareKey, provider === "codex" ? `codex:%:${sessionId}` : bareKey) as Array<{
          agent_id: string;
          payload_json: string;
        }>;
      for (const row of allKnown) {
        knownAgentIds.add(row.agent_id);
        try {
          const parsed = JSON.parse(row.payload_json) as Omit<RegistryEntry, "lastHeartbeat" | "healthy">;
          const target = parsed.sessionContext;
          if (target && target.provider === provider && target.sessionId === sessionId &&
            matchesBinding(parsed.identity ?? "global", target.codexTwin, target.codexHome, canonicalProjectKey(parsed))) {
            candidateAgentIds.add(row.agent_id);
          } else {
            foreignAgentIds.add(row.agent_id);
          }
        } catch { foreignAgentIds.add(row.agent_id); }
      }
      if (this.discovery) {
        const knownById = this.db.prepare("SELECT 1 FROM known_clients WHERE agent_id = ?");
        for (const d of this.discovery.discover()) {
          if (d.provider !== provider || d.sessionId !== sessionId) continue;
          // Discovery exposes global bindings only. Never override a recorded binding.
          const equivalent = matchesBinding(
            "global",
            d.codexTwin,
            d.codexHome,
            canonicalProjectKey({ projectPath: d.cwd, originPath: d.originProject }),
          );
          if (knownAgentIds.has(d.agentId) || knownById.get(d.agentId)) continue;
          if (equivalent) candidateAgentIds.add(d.agentId);
          else foreignAgentIds.add(d.agentId);
        }
      }
    }
    const bareAmbiguous = provider === "codex" &&
      (!callerProject || bindings.size !== 1 || !bindings.has(callerBinding));
    // A registered agentId is an exact destination: its persisted, validated twin/home
    // binding can disambiguate a hook that omits those optional fields. Bare legacy callers
    // without a registered self-binding remain held when the session UUID is ambiguous.
    const verifiedSelfBinding = Boolean(
      provider === "codex" && self && params.agentId && ctx?.provider === "codex" &&
      ctx.sessionId === sessionId && isCodexTwin(ctx.codexTwin) && callerHome && callerProject,
    );
    if (provider === "codex" && !params.codexTwin && bareAmbiguous && !verifiedSelfBinding) return [];
    if (!scopedKey && candidateAgentIds.size === 0) return [];

    const now = params.now ?? Date.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const rows = this.db
        .prepare(`
          SELECT message_id, conversation_id, to_agent_id, session_key, created_at
          FROM offline_messages
          WHERE delivered_at IS NULL
          ORDER BY created_at ASC, rowid ASC
        `)
        .all() as Array<{
        message_id: string;
        conversation_id: string;
        to_agent_id: string;
        session_key: string | null;
        created_at: number;
      }>;

      const matched = rows.filter((r) => {
        // An explicit destination is authoritative; session keys cannot prove equivalence.
        if (r.to_agent_id) {
          return candidateAgentIds.has(r.to_agent_id) && !foreignAgentIds.has(r.to_agent_id);
        }
        if (bareKey && r.session_key === bareKey) return !bareAmbiguous;
        return Boolean(scopedKey && r.session_key === scopedKey);
      });

      if (matched.length > 0) {
        const markStmt = this.db.prepare(`
          UPDATE offline_messages
          SET delivered_at = ?, delivered_to_agent_id = ?
          WHERE message_id = ? AND delivered_at IS NULL
        `);
        for (const row of matched) {
          markStmt.run(now, params.agentId ?? scopedKey ?? row.to_agent_id, row.message_id);
        }
      }
      this.db.exec("COMMIT");
      return matched.map((r) => ({
        messageId: r.message_id,
        conversationId: r.conversation_id,
        toAgentId: r.to_agent_id,
        sessionKey: r.session_key,
        createdAt: r.created_at,
      }));
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /** Drop queue rows for conversations the channel store has independently determined are
   *  terminal and old enough to expire. A queue row is removed only while its channel message
   *  still exists as evidence; missing messages remain held rather than guessed expired. */
  pruneOfflineMessagesForConversations(conversationIds: readonly string[]): number {
    if (conversationIds.length === 0) return 0;
    const remove = this.db.prepare(`
      DELETE FROM offline_messages
      WHERE conversation_id = ?
        AND EXISTS (
          SELECT 1 FROM channel_messages
          WHERE message_id = offline_messages.message_id
            AND conversation_id = offline_messages.conversation_id
        )
    `);
    let removed = 0;
    for (const conversationId of conversationIds) {
      removed += Number(remove.run(conversationId).changes);
    }
    return removed;
  }

  /** Forget old chats after first retiring queue rows whose channel messages have expired.
   *  A still-undelivered message keeps its exact target registration available for reconnect. */
  prune(before: number, sessionlessBefore = before): number {
    // Retire queued references only when their channel message is known to have expired:
    // either its explicit expiry passed or its entire conversation reached retention age.
    // Missing channel rows are not proof of expiry, so their bindings remain protected.
    const hasChannelMessages = this.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'channel_messages'")
      .get();
    if (hasChannelMessages) {
      const queued = this.db.prepare(`
        SELECT om.message_id, om.created_at, cm.payload_json,
          (SELECT MAX(activity.created_at)
           FROM channel_messages activity
           WHERE activity.conversation_id = om.conversation_id) AS last_activity
        FROM offline_messages om
        LEFT JOIN channel_messages cm
          ON cm.message_id = om.message_id AND cm.conversation_id = om.conversation_id
      `).all() as Array<{
        message_id: string;
        created_at: number;
        payload_json: string | null;
        last_activity: number | null;
      }>;
      const removeQueueRow = this.db.prepare("DELETE FROM offline_messages WHERE message_id = ?");
      const now = Date.now();
      for (const row of queued) {
        let explicitlyExpired = false;
        if (row.payload_json) {
          try {
            const message = JSON.parse(row.payload_json) as ChannelMessage;
            explicitlyExpired =
              typeof message.expiresAt === "number" && Number.isFinite(message.expiresAt) && message.expiresAt <= now;
          } catch { continue; }
        }
        const conversationExpired = typeof row.last_activity === "number" && row.last_activity < before;
        // A deleted conversation leaves no channel rows to inspect. Bound that orphan only
        // after its own creation time has crossed the same retention horizon.
        const agedOrphan = row.payload_json === null && row.last_activity === null && row.created_at < before;
        if (explicitlyExpired || conversationExpired || agedOrphan) removeQueueRow.run(row.message_id);
      }
    }

    const removed = this.db.prepare(`
      DELETE FROM known_clients
      WHERE (last_seen < ? OR (session_key IS NULL AND last_seen < ?))
        AND NOT EXISTS (
          SELECT 1 FROM offline_messages
          WHERE to_agent_id = known_clients.agent_id AND delivered_at IS NULL
        )
    `).run(before, sessionlessBefore);
    return Number(removed.changes);
  }

  close(): void {
    this.db.close();
  }
}
