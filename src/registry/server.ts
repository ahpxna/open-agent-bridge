// Registry HTTP server — central discovery service on :4999
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { WebSocketServer, WebSocket } from "ws";
import { permitsRegistryRequest } from "./browser-boundary.js";
import { AgentStore } from "./store.js";
import { RegistryEventBus } from "./events.js";
import { ChannelStore, defaultDbPath } from "./channel-store.js";
import { ClientDirectory, type ClientDirectoryOptions } from "./client-directory.js";
import { buildDiscoveredClientAgentId } from "./chat-discovery.js";
import { CLAUDE_RESUME_TEXT, ClaudeQuotaResumer, type ClaudeLimitStop } from "./claude-resume.js";
import { mountControlApi, type ControlOptions } from "./control-api.js";
import { loadCodexPolicy } from "../gemini-web/codex-policy.js";
import { companyRuntime } from "../gemini-web/company-roster.js";
import {
  bindDirectDeliveryTarget,
  directDeliveryIds,
  directDeliveryResting,
  isChatGPTWorker,
  isDirectDeliveryBinding,
  matchesDirectDeliveryBinding,
} from "./direct-delivery.js";
import { clearBatchMark, markBatch, noteForSession, quietNotice } from "../shared/quiet-notes.js";
import { buildHeldDigest } from "./held-digest.js";
import { confirmOnMac, formatUserCommand, pickCommandTarget, type UserCommandInput } from "./user-command.js";
import type { RegistryEvent } from "./events.js";
import type {
  AgentRegistration,
  AgentListFilter,
  AgentMessage,
  ChannelAck,
  ChannelDeliveryState,
  ChannelMessage,
  RegistryEntry,
  WakeAttemptReceipt,
} from "../types/messages.js";

const REGISTRY_PORT = 4999;
const HEALTH_CHECK_INTERVAL_MS = 60_000;
const ACK_SWEEP_INTERVAL_MS = 60_000;
const CONVERSATION_CLEANUP_INTERVAL_MS = 60 * 60_000; // hourly
const CONVERSATION_RETENTION_MS = 30 * 24 * 60 * 60_000; // 30 days
const SESSIONLESS_CLIENT_RETENTION_MS = 24 * 60 * 60_000; // clients nothing can resume: 1 day
// Resolved (answered/failed) threads are pruned aggressively so a burst of
// handled traffic never buries or stalls fresh messages in any inbox.
const TERMINAL_SWEEP_INTERVAL_MS = 5 * 60_000; // every 5 min
const TERMINAL_RETENTION_MS = 60 * 60_000; // keep resolved threads 60 min
/** Ack author of a message held for a Claude chat at its usage limit (see holdForLimit). */
const HOLD_ACTOR = "registry-hold";
/** Ack author of a worker's progress note batched for a Claude chat (see holdAsBatch). */
const BATCH_ACTOR = "registry-batch";
/** Batched notes reach an idle Claude chat as one turn at the latest this long after the oldest. */
const BATCH_MAX_WAIT_MS = Number(process.env.OAB_BATCH_MAX_WAIT_MS) || 60 * 60_000;
/** Senders whose progress notes are batched: worker runs (`oab codex run`, Codex, Antigravity). */
const BATCH_SENDER = /^client-(codex|antigravity)/;
/** What a batched digest says about why its messages waited. */
const BATCH_REASON =
  "was idle: workers' progress notes are batched, and reach a chat with its next prompt, with a message that needs it now, or at most once an hour";
const CLAUDE_RESUME_INTERVAL_MS = 60_000;
const clockET = (ms: number) => new Date(ms).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "America/New_York" });
/** The user's own command, typed in their tracker chat while away and relayed by it. */
const REMOTE_COMMAND = /^\s*L[ỆE]NH USER\b/i;
/** What a woken offline chat is told when the registry wakes it to continue after the limit. */
const CLAUDE_RESUME_WAKE_PROMPT =
  `${CLAUDE_RESUME_TEXT}\n\n(Agent Bridge: your Claude usage limit has reset. This chat stopped on it mid-task: continue that task from where it stopped.)`;

// Resolve the built dashboard. In a production/global install it ships next to
// the compiled server at dist/dashboard (`build:all` copies it there). In dev
// (tsx from src/) it lives at <repo>/dashboard/dist. Prefer the shipped copy and
// fall back to the dev path so both `node dist/...` and `pnpm dev` serve assets.
// fileURLToPath (not URL.pathname): pathname leaves spaces percent-encoded
// ("10.%20PERSONAL"), so existsSync fails on any repo path containing a space.
const dashboardDir =
  [
    new URL("../dashboard", import.meta.url), // dist/registry -> dist/dashboard (shipped)
    new URL("../../dashboard/dist", import.meta.url), // src/registry -> <repo>/dashboard/dist (dev)
  ]
    .map((u) => fileURLToPath(u))
    .find((p) => existsSync(p)) ?? fileURLToPath(new URL("../dashboard", import.meta.url));

export interface RegistryServerOptions extends ClientDirectoryOptions {
  dbPath?: string;
  /** Mount the hand-edit control panel API. It opens the real runtime stores, so only the registry service enables it. */
  control?: boolean | ControlOptions;
  /** Tell Claude chats the usage limit stopped to continue once it resets. Only the registry service enables it. */
  claudeResume?: boolean;
  /** Where the tracker chat is named (default ~/AgentBridge/runtime/codex-policy.json). */
  codexPolicyPath?: string;
}

export class RegistryServer {
  private eventBus = new RegistryEventBus();
  private store = new AgentStore(this.eventBus);
  private channelStore: ChannelStore;
  private directory: ClientDirectory;
  private app = express();
  private httpServer: ReturnType<typeof createServer> | null = null;
  private healthCheckTimer: NodeJS.Timeout | null = null;
  private ackSweepTimer: NodeJS.Timeout | null = null;
  private conversationCleanupTimer: NodeJS.Timeout | null = null;
  private terminalSweepTimer: NodeJS.Timeout | null = null;
  private claudeResumeTimer: NodeJS.Timeout | null = null;
  private claudeResumer: ClaudeQuotaResumer | null = null;
  /** Proves a post came from this process: only the registry may mark a quota resume. */
  private readonly internalKey = randomUUID();
  private wsClients = new Set<WebSocket>();
  private agentWsMap = new Map<string, WebSocket>();
  private control: { close(): void } | null = null;

  constructor(private readonly port = REGISTRY_PORT, private readonly options: RegistryServerOptions = {}) {
    const dbPath = options.dbPath ?? defaultDbPath();
    this.channelStore = new ChannelStore(dbPath);
    this.directory = new ClientDirectory(dbPath, options);
    if (options.claudeResume) {
      this.claudeResumer = new ClaudeQuotaResumer({
        statePath: join(dirname(dbPath), "claude-resume.json"),
        send: (stop) => this.sendClaudeResume(stop),
        log: (line) => console.error(`[Registry] ${line}`),
      });
    }
    this.eventBus.on("event", (event: RegistryEvent) => this.noteClient(event));
    this.setupRoutes(options.control);
  }

  /** Keep the directory of known chats current and drain queued offline messages on registration. */
  private noteClient(event: RegistryEvent): void {
    try {
      const agentId = (event.data as { agentId?: string } | null)?.agentId;
      if (event.type === "agent.registered") {
        const entry = event.data as RegistryEntry;
        this.directory.record(entry);
        // A new client registers before its socket identifies; the identify handler delivers then.
        // Claiming here would mark the queue delivered while nothing can receive it yet.
        if (!this.agentWsMap.has(entry.agentId)) return;
        this.deliverOfflineQueueForSession({
          agentId: entry.agentId,
          provider: entry.sessionContext?.provider,
          sessionId: entry.sessionContext?.sessionId,
          codexTwin: entry.sessionContext?.codexTwin,
          codexHome: entry.sessionContext?.codexHome,
          cwd: entry.projectPath,
          identity: entry.identity,
          trigger: "agent.registered",
        });
      } else if (agentId && event.type === "agent.heartbeat") {
        this.directory.touch(agentId);
      } else if (agentId && (event.type === "agent.deregistered" || event.type === "agent.removed")) {
        this.directory.touch(agentId, Date.now(), true);
      }
    } catch (err) {
      console.error(`[Registry] client directory update failed: ${err instanceof Error ? err.message : err}`);
    }
  }

  private liveSets(): { liveIds: Set<string>; liveSessions: Set<string> } {
    const entries = this.store.list();
    const liveIds = new Set(entries.map((e) => e.agentId));
    const liveSessions = new Set<string>();
    for (const e of entries) {
      const key = ClientDirectory.scopedSessionKey(e.sessionContext);
      if (key) liveSessions.add(`${e.identity ?? "global"}\0${key}`);
    }
    return { liveIds, liveSessions };
  }

  /** Deliver any durably queued offline messages for the registering or hook-reporting session,
   *  in creation order and exactly once across registry restarts. */
  private deliverOfflineQueueForSession(params: {
    agentId?: string;
    provider?: "claude" | "codex";
    sessionId?: string;
    codexTwin?: "desktop" | "cli";
    codexHome?: string;
    cwd?: string;
    identity?: string;
    trigger: string;
    /** Return the digest for the caller to show (the chat's prompt hook) instead of pushing it as a turn. */
    inline?: boolean;
  }): ChannelMessage[] {
    // A Claude chat still at its usage limit keeps its queue: each delivery would only start a
    // turn that fails on the limit. The resume tick delivers it once the limit resets.
    if (params.provider === "claude" && params.sessionId && this.claudeResumer?.limitedUntil(params.sessionId) !== undefined) return [];
    const claimed = this.directory.claimOfflineMessages({
      agentId: params.agentId,
      provider: params.provider,
      sessionId: params.sessionId,
      codexTwin: params.codexTwin,
      codexHome: params.codexHome,
      cwd: params.cwd,
      identity: params.identity,
    });
    if (claimed.length === 0) return [];

    const liveMatch =
      (params.agentId ? this.store.get(params.agentId) : undefined) ??
      (params.provider && params.sessionId
        ? this.store.findBySession(params.provider, params.sessionId, params.identity ?? "global", {
            codexTwin: params.codexTwin,
            codexHome: params.codexHome,
          })
        : undefined);
    const resolvedAgentId = liveMatch?.agentId ?? params.agentId;

    const pending: ChannelMessage[] = [];
    let hold: "limit" | "batch" | undefined;
    for (const row of claimed) {
      const msg = this.channelStore.getMessage(row.messageId);
      if (!msg) continue;
      const acks = this.channelStore.getConversation(row.conversationId)?.acknowledgements.filter((a) => a.messageId === msg.messageId) ?? [];
      // A held or batched message is delivered even after its asker stopped waiting (its content
      // still matters to the chat); only an answer settles it.
      const holder = acks.find((a) => a.actorId === HOLD_ACTOR || a.actorId === BATCH_ACTOR)?.actorId;
      if (holder) {
        if (acks.some((a) => a.state === "answered")) continue;
        hold = holder === HOLD_ACTOR ? "limit" : (hold ?? "batch");
      } else if (acks.some((a) => ["delivered_to_bridge", "displayed_to_client", "answered", "failed"].includes(a.state))) continue;
      pending.push(msg);
    }
    // Everything that waited for a Claude chat reaches it as one turn, not one turn per message.
    const claude = (params.provider ?? liveMatch?.sessionContext?.provider) === "claude";
    const claudeSession = params.provider === "claude" ? params.sessionId : liveMatch?.sessionContext?.sessionId;
    if (claude && claudeSession) clearBatchMark(claudeSession);
    if (claude && (hold || pending.length > 1 || params.inline)) {
      const reason = hold === "limit" ? "was at its Claude usage limit" : hold === "batch" ? BATCH_REASON : "was not running";
      return this.deliverDigest(pending, resolvedAgentId, reason, params.trigger, params.inline);
    }

    const delivered: ChannelMessage[] = [];
    for (const msg of pending) {
      const outboundMsg: ChannelMessage =
        resolvedAgentId && msg.toAgentId !== resolvedAgentId
          ? (this.directory.retargetChannelMessage(msg.messageId, resolvedAgentId) ?? {
              ...msg,
              toAgentId: resolvedAgentId,
            })
          : msg;

      const ack = this.channelStore.addAck({
        conversationId: msg.conversationId,
        messageId: msg.messageId,
        state: "delivered_to_bridge",
        actorId: resolvedAgentId ?? (params.provider && params.sessionId ? `${params.provider}:${params.sessionId}` : "registry"),
        actorType: "registry",
        timestamp: Date.now(),
        detail: `Delivered queued offline message on ${params.trigger}`,
      });

      this.eventBus.broadcast({
        type: "channel.message",
        timestamp: new Date().toISOString(),
        data: outboundMsg,
      });
      this.eventBus.broadcast({
        type: "channel.ack",
        timestamp: new Date().toISOString(),
        data: ack,
      });

      const wsTarget = resolvedAgentId ?? outboundMsg.toAgentId;
      if (wsTarget) {
        this.sendToAgent(wsTarget, {
          type: "channel.message",
          timestamp: new Date().toISOString(),
          data: outboundMsg,
        });
      }

      delivered.push(outboundMsg);
    }
    return delivered;
  }

  /** One message carrying every queued message for a Claude chat (held-digest.ts). The originals
   *  are acked as shown (or superseded), so no chat bridge surfaces them one by one later. */
  private deliverDigest(pending: ChannelMessage[], agentId: string | undefined, reason: string, trigger: string, inline = false): ChannelMessage[] {
    if (pending.length === 0) return [];
    const toAgentId = agentId ?? pending[pending.length - 1]!.toAgentId!;
    // Inline digests go into a prompt hook's added context, which Claude Code keeps short.
    const { text, superseded } = buildHeldDigest(pending, reason, toAgentId, inline ? 8_000 : undefined);
    const { message: digest } = this.channelStore.createMessage({
      fromAgentId: "agent-bridge-digest",
      fromAgentName: "Agent Bridge",
      toAgentId,
      kind: "chat",
      content: text,
      expectsResponse: false,
      requiresAck: false,
      identity: pending[0]!.identity,
      meta: { heldDigest: true, folded: pending.map((m) => m.messageId) },
    });
    const now = new Date().toISOString();
    for (const m of pending) {
      if (m.toAgentId !== toAgentId) this.directory.retargetChannelMessage(m.messageId, toAgentId);
      const replaced = superseded.includes(m.messageId);
      const ack = this.channelStore.addAck({
        conversationId: m.conversationId,
        messageId: m.messageId,
        state: replaced ? "failed" : "displayed_to_client",
        actorId: "registry",
        actorType: "registry",
        timestamp: Date.now(),
        detail: replaced
          ? `Superseded by a later question from the same sender; shown inside digest ${digest.messageId} (${trigger})`
          : `Shown inside digest ${digest.messageId}, one turn for ${pending.length} waiting message(s) (${trigger})`,
      });
      this.eventBus.broadcast({ type: "channel.ack", timestamp: now, data: ack });
    }
    if (inline) {
      // The caller shows it inside the chat's current prompt; terminal, so no chat bridge's
      // catch-up sync pushes it as a turn later.
      const ack = this.channelStore.addAck({
        conversationId: digest.conversationId,
        messageId: digest.messageId,
        state: "displayed_to_client",
        actorId: "registry",
        actorType: "registry",
        timestamp: Date.now(),
        detail: `Shown inline with the chat's prompt (${trigger}); it started no turn`,
      });
      this.eventBus.broadcast({ type: "channel.ack", timestamp: now, data: ack });
    } else {
      this.eventBus.broadcast({ type: "channel.message", timestamp: now, data: digest });
      this.sendToAgent(toAgentId, { type: "channel.message", timestamp: now, data: digest });
    }
    console.error(`[Registry] Delivered ${pending.length} waiting message(s) to ${toAgentId} as one digest${inline ? " inline" : ""} (${trigger})`);
    return [digest];
  }

  /** A message for a Claude chat that the usage limit stops: kept until the limit resets, then
   *  delivered with the others in one digest. Acked as shown (by HOLD_ACTOR) so no chat bridge's
   *  catch-up sync pushes it into the stopped chat as a turn that would fail. */
  private holdForLimit(message: ChannelMessage, sessionId: string, until: number): NonNullable<ChannelMessage["held"]> {
    const at = clockET(until);
    const pendingFromSender = this.queueForClaude(message, sessionId, HOLD_ACTOR,
      `Held: the chat is at its Claude usage limit until about ${at} ET; it gets this with the other held messages as one digest turn then`);
    return { kind: "limit", until, reason: `Claude usage limit until about ${at} ET`, pendingFromSender };
  }

  /** A worker's progress note for a Claude chat that is not waiting for it: it starts no turn. The
   *  chat reads it with its next prompt (argon-team hook), with the next message that needs the chat
   *  now, or in one digest turn once the oldest note has waited BATCH_MAX_WAIT_MS. */
  private holdAsBatch(message: ChannelMessage, sessionId: string): NonNullable<ChannelMessage["held"]> {
    const sessionKey = `claude:${sessionId}`;
    const waiting = this.directory.pendingOfflineMessageIdsForSession(sessionKey).map((id) => this.channelStore.getMessage(id)?.createdAt ?? Date.now());
    const until = Math.min(message.createdAt || Date.now(), ...waiting) + BATCH_MAX_WAIT_MS;
    const at = clockET(until);
    const pendingFromSender = this.queueForClaude(message, sessionId, BATCH_ACTOR,
      `Batched progress note: the chat reads it with its next prompt or next urgent message, or with the other notes as one turn by about ${at} ET; it started no turn`);
    markBatch(sessionId);
    return {
      kind: "batch",
      until,
      reason: `progress note batched; the chat reads it with its next prompt or next urgent message, at the latest about ${at} ET`,
      pendingFromSender,
    };
  }

  /** Queue a message for a Claude chat's session, acked as shown by `actor` so no chat bridge's
   *  catch-up sync pushes it into the chat as a turn of its own. Returns how many messages from the
   *  same sender now wait there. */
  private queueForClaude(message: ChannelMessage, sessionId: string, actor: string, detail: string): number {
    const sessionKey = `claude:${sessionId}`;
    this.directory.enqueueOfflineMessage({
      messageId: message.messageId,
      conversationId: message.conversationId,
      toAgentId: message.toAgentId!,
      sessionKey,
      createdAt: message.createdAt,
    });
    const ack = this.channelStore.addAck({
      conversationId: message.conversationId,
      messageId: message.messageId,
      state: "displayed_to_client",
      actorId: actor,
      actorType: "registry",
      timestamp: Date.now(),
      detail,
    });
    this.eventBus.broadcast({ type: "channel.ack", timestamp: new Date().toISOString(), data: ack });
    return this.directory
      .pendingOfflineMessageIdsForSession(sessionKey)
      .filter((id) => this.channelStore.getMessage(id)?.fromAgentId === message.fromAgentId).length;
  }

  /** A worker's progress note that no one waits on: batched for a Claude chat (holdAsBatch).
   *  Questions, answers to the chat's own questions, errors, the user's commands and anything that
   *  needs the user go through at once. */
  private batchable(message: ChannelMessage): boolean {
    if (message.kind !== "chat" || message.expectsResponse || !BATCH_SENDER.test(message.fromAgentId)) return false;
    const meta = message.meta ?? {};
    if (meta.requiresUserAction || meta.userRemoteCommand || meta.claudeQuotaResume === true || REMOTE_COMMAND.test(message.content)) return false;
    if (message.replyTo) {
      const asked = this.channelStore.getMessage(message.replyTo);
      if (asked?.expectsResponse && asked.fromAgentId === message.toAgentId) return false;
    }
    return true;
  }

  /** Every minute: deliver what waits for live Claude chats — at once when their usage limit has
   *  reset or something urgent waits, and batched progress notes once the oldest is due. */
  private flushHeldClaude(now = Date.now()): void {
    for (const key of this.directory.pendingSessionKeys("claude:")) {
      const sessionId = key.slice("claude:".length);
      if (this.claudeResumer?.limitedUntil(sessionId) !== undefined) continue;
      const live = this.store.findBySession("claude", sessionId);
      if (!live || !this.agentWsMap.has(live.agentId)) continue;
      const waiting = this.directory
        .pendingOfflineMessageIdsForSession(key)
        .map((id) => this.channelStore.getMessage(id))
        .filter((m): m is ChannelMessage => Boolean(m));
      const notesOnly = waiting.length > 0 && waiting.every((m) => this.batchable(m));
      if (notesOnly && now - Math.min(...waiting.map((m) => m.createdAt)) < BATCH_MAX_WAIT_MS) continue;
      this.deliverOfflineQueueForSession({
        agentId: live.agentId,
        provider: "claude",
        sessionId,
        cwd: live.projectPath,
        identity: live.identity,
        trigger: notesOnly ? "batch interval" : "queued messages due",
      });
    }
  }

  private setupRoutes(control?: boolean | ControlOptions): void {
    // Refuse browser cross-origin access and DNS-rebinding Host values before reading a body.
    this.app.use((req, res, next) => {
      if (!permitsRegistryRequest(req)) { res.status(403).json({error: "Registry accepts local clients and its same-origin dashboard only"}); return; }
      next();
    });
    // The control API parses its own bodies, so it goes before the shared JSON parser.
    if (control) {
      this.control = mountControlApi(this.app, { registryUrl: `http://localhost:${this.port}`, ...(control === true ? {} : control) });
    }
    this.app.use(express.json({limit: "1mb"}));

    // Dashboard static files
    if (existsSync(dashboardDir)) {
      this.app.use("/dashboard", express.static(dashboardDir));
    } else {
      this.app.get("/dashboard", (_req, res) => {
        res.status(503).send(
          "Dashboard not built. Run: pnpm run build:dashboard"
        );
      });
    }

    // Register an agent
    this.app.post("/agents", (req, res) => {
      const registration = req.body as AgentRegistration;
      try {
        const entry = this.store.register(registration);
        res.status(201).json(entry);
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : "Invalid agent registration" });
      }
    });

    // Deregister an agent
    this.app.delete("/agents/:id", (req, res) => {
      const removed = this.store.deregister(req.params.id);
      res.json({ removed });
    });

    // Heartbeat
    this.app.post("/agents/:id/heartbeat", (req, res) => {
      const updated = this.store.heartbeat(req.params.id);
      if (!updated) {
        res.status(404).json({ error: "Agent not found" });
        return;
      }
      res.json({ ok: true, timestamp: Date.now() });
    });

    // List agents (with optional filters)
    this.app.get("/agents", (req, res) => {
      const filter: AgentListFilter = {
        skill: req.query.skill as string | undefined,
        project: req.query.project as string | undefined,
        healthy: req.query.healthy === "true" ? true : req.query.healthy === "false" ? false : undefined,
        entryType: req.query.entryType as "agent" | "client" | undefined,
      };
      res.json(this.store.list(filter));
    });

    // Chats that registered before or were discovered on disk and are not connected now.
    // A message sent to one waits in the channel store and is replayed when that chat reconnects.
    this.app.get("/clients/offline", (req, res) => {
      const { liveIds, liveSessions } = this.liveSets();
      res.json(
        this.directory.offline(
          liveIds,
          typeof req.query.identity === "string" ? req.query.identity : undefined,
          liveSessions,
        ),
      );
    });

    // Recent offline-chat wake attempts and usage metadata (local only, behind permitsRegistryRequest).
    this.app.get("/clients/wakes", (req, res) => {
      const rawLimit = typeof req.query.limit === "string" ? Number.parseInt(req.query.limit, 10) : 50;
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 50;
      res.json(this.directory.listWakeRuns(limit));
    });

    // SessionStart / UserPromptSubmit hook report-in: drains queued offline messages for this session in order once.
    const handleSessionHook = (req: express.Request, res: express.Response) => {
      const body = (req.body ?? {}) as {
        provider?: "claude" | "codex";
        sessionId?: string;
        agentId?: string;
        hookEventName?: string;
        event?: string;
        cwd?: string;
        title?: string;
        identity?: string;
        /** argon-team prompt hook: return what waits as one digest for the prompt to show. */
        inline?: boolean;
      };
      if (!body.sessionId && !body.agentId) {
        res.status(400).json({ error: "sessionId or agentId is required" });
        return;
      }
      // A prompt hook that gave up waiting would never show what it collects: leave it queued.
      if (body.inline === true && (req.destroyed || req.socket.destroyed)) return;
      const trigger = body.hookEventName ?? body.event ?? "SessionStart";
      const delivered = this.deliverOfflineQueueForSession({
        agentId: body.agentId,
        provider: body.provider,
        sessionId: body.sessionId,
        cwd: body.cwd,
        identity: body.identity,
        trigger,
        inline: body.inline === true && body.provider === "claude",
      });
      res.json({ ok: true, delivered, count: delivered.length });
    };
    this.app.post("/clients/session-hook", handleSessionHook);
    this.app.post("/hooks/session", handleSessionHook);

    // Get specific agent
    this.app.get("/agents/:id", (req, res) => {
      const entry = this.store.get(req.params.id);
      if (!entry) {
        res.status(404).json({ error: "Agent not found" });
        return;
      }
      res.json(entry);
    });

    // Registry health
    this.app.get("/health", (_req, res) => {
      res.json({
        status: "ok",
        agents: this.store.count(),
        wsConnections: this.agentWsMap.size,
        wsDashboardClients: this.wsClients.size,
        timestamp: new Date().toISOString(),
      });
    });

    // AG-UI SSE proxy — forward streaming from dashboard → agent
    // Avoids cross-origin fetch issues; dashboard uses /agents/:id/ag-ui (same-origin via proxy)
    this.app.post("/agents/:id/ag-ui", async (req, res) => {
      const entry = this.store.get(req.params.id);
      if (!entry || !entry.url) {
        res.status(404).json({ error: "Agent not found or has no URL" });
        return;
      }

      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Connection", "keep-alive");
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.flushHeaders();

      let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
      req.on("close", () => { reader?.cancel(); });

      try {
        const upstream = await fetch(`${entry.url}/ag-ui`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(req.body),
        });

        if (!upstream.ok || !upstream.body) {
          res.write(`data: ${JSON.stringify({ type: "RUN_ERROR", message: `Agent HTTP ${upstream.status}` })}\n\n`);
          res.end();
          return;
        }

        reader = upstream.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done || !res.writable) break;
          res.write(value);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        res.write(`data: ${JSON.stringify({ type: "RUN_ERROR", message: msg })}\n\n`);
      }
      res.end();
    });

    // Task lifecycle events from agents
    this.app.post("/events", (req, res) => {
      const { agentId, agentName, taskId, state, skillId, timestamp, payload, clientId, clientName, provider, sessionId, hookEventName } = req.body as {
        agentId: string;
        agentName: string;
        taskId: string;
        state: string;
        skillId?: string;
        timestamp: string;
        payload?: unknown;
        clientId?: string;
        clientName?: string;
        provider?: "claude" | "codex";
        sessionId?: string;
        hookEventName?: string;
      };

      const event: RegistryEvent = {
        type: "task.update",
        timestamp: timestamp ?? new Date().toISOString(),
        data: { agentId, agentName, taskId, state, skillId, timestamp, payload, clientId, clientName },
      };

      this.eventBus.broadcast(event);

      if (
        (state === "SessionStart" || state === "UserPromptSubmit" || hookEventName === "SessionStart" || hookEventName === "UserPromptSubmit") &&
        (sessionId || agentId)
      ) {
        const delivered = this.deliverOfflineQueueForSession({
          agentId,
          provider,
          sessionId,
          trigger: hookEventName ?? state,
        });
        res.json({ ok: true, delivered, count: delivered.length });
        return;
      }

      res.json({ ok: true });
    });

    // Push a notification to the Claude terminal via claude/channel
    this.app.post("/notify-claude", (req, res) => {
      const { agentId, agentName, toAgentId, content, meta, conversationId, messageId, replyTo, taskId, requiresAck, expectsResponse, expiresAt } = req.body as {
        agentId?: string;
        agentName?: string;
        toAgentId?: string;
        content: string;
        meta?: Record<string, unknown>;
        conversationId?: string;
        messageId?: string;
        replyTo?: string;
        taskId?: string;
        requiresAck?: boolean;
        expectsResponse?: boolean;
        expiresAt?: number;
      };

      if (!content) {
        res.status(400).json({ error: "content is required" });
        return;
      }

      const { message, created } = this.channelStore.createMessage({
        conversationId,
        messageId,
        replyTo,
        fromAgentId: agentId ?? "unknown",
        fromAgentName: agentName,
        taskId,
        toAgentId: toAgentId ?? "claude",
        kind: "chat",
        content,
        meta,
        expiresAt,
        requiresAck,
        expectsResponse,
      });

      // Idempotency: if a duplicate `messageId` was posted (e.g. client retried due
      // to a transient network error), the store returns the original row and we
      // suppress the rebroadcast so receivers don't see it twice.
      if (created) {
        this.eventBus.broadcast({
          type: "channel.message",
          timestamp: new Date().toISOString(),
          data: message,
        });

        // Backward-compatible event for older listeners
        this.eventBus.broadcast({
          type: "claude.notify",
          timestamp: new Date().toISOString(),
          data: { agentId, agentName, content, meta, conversationId: message.conversationId, messageId: message.messageId },
        });

        // Targeted delivery: if message has a specific recipient, send directly to their WS.
        // sendToAgent evicts the agentWsMap entry if the socket has died since the
        // last keepalive cycle.
        if (message.toAgentId) {
          this.sendToAgent(message.toAgentId, {
            type: "channel.message",
            timestamp: new Date().toISOString(),
            data: message,
          });
        }
      }

      res.json({ ok: true, conversationId: message.conversationId, messageId: message.messageId, deduplicated: !created });
    });

    // `oab order`: the user's own command typed at this Mac, in the orchestration form. It counts as
    // the user's command only after they confirm it in a macOS dialog, so no script or agent can forge one.
    this.app.post("/user/command", async (req, res) => {
      const c = req.body as UserCommandInput;
      const text = typeof c?.text === "string" ? c.text.trim() : "";
      if (!text || text.length > 8000) { res.status(400).json({ error: "text (1-8000 characters) is required" }); return; }
      const project = (typeof c.project === "string" ? c.project : "").replace(/\/+$/, "");
      const target = typeof c.to === "string" && c.to ? this.store.get(c.to) : pickCommandTarget(this.store.list(), project);
      if (!target) { res.status(404).json({ error: `No live Claude or Codex chat for ${project || "that project"}; pass --to <agentId> (oab list)` }); return; }
      const content = formatUserCommand(c, project || target.projectPath);
      if (!await confirmOnMac(`Gửi lệnh này tới ${target.name}?\n\n${content}`)) { res.status(403).json({ error: "Not sent: not confirmed in the macOS dialog" }); return; }
      const address = this.httpServer?.address();
      const port = address && typeof address === "object" ? address.port : this.port;
      const sent = await fetch(`http://localhost:${port}/channel/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-oab-internal": this.internalKey },
        body: JSON.stringify({ fromAgentId: "codex-progress-tracker", fromAgentName: "User (oab order)", toAgentId: target.agentId,
          kind: "chat", content, expectsResponse: false, meta: { userCommandSource: "console" } }),
      });
      res.status(sent.status).json({ to: target.agentId, name: target.name, ...(await sent.json().catch(() => ({}))) });
    });

    this.app.post("/channel/messages", async (req, res) => {
      const body = req.body as Partial<ChannelMessage>;

      if (!body.content || !body.fromAgentId || !body.kind) {
        res.status(400).json({ error: "fromAgentId, kind and content are required" });
        return;
      }
      const requestedDeliverTo = body.meta?.deliverTo;
      if (body.meta?.directDelivery !== undefined) {
        res.status(400).json({error: "directDelivery metadata is registry-owned"});
        return;
      }
      body.meta = this.registryMeta(body, req.get("x-oab-internal") === this.internalKey);
      if (requestedDeliverTo !== undefined) {
        if (typeof requestedDeliverTo !== "string" || !requestedDeliverTo ||
            requestedDeliverTo.trim() !== requestedDeliverTo) {
          res.status(400).json({error: "deliverTo must be one exact registered agent ID"});
          return;
        }
        if (body.kind !== "chat" || body.expectsResponse !== true || body.taskId) {
          res.status(400).json({error: "direct delivery requires a response-bearing ChatGPT chat ask without a TASK"});
          return;
        }
        const worker = body.toAgentId ? this.store.get(body.toAgentId) : undefined;
        if (!isChatGPTWorker(worker) || !this.agentWsMap.has(worker.agentId)) {
          res.status(409).json({error: "CHATGPT_WORKER_OFFLINE"});
          return;
        }
        const target = this.store.get(requestedDeliverTo);
        const bound = bindDirectDeliveryTarget(target, worker);
        if (!bound.ok) {
          let code = bound.code;
          if (!target) {
            const {liveIds, liveSessions} = this.liveSets();
            if (this.directory.findOfflineById(requestedDeliverTo, liveIds, liveSessions)) code = "DESTINATION_OFFLINE";
          }
          res.status(409).json({error: code});
          return;
        }
        if (!target || !this.agentWsMap.has(target.agentId)) {
          res.status(409).json({error: "DESTINATION_OFFLINE"});
          return;
        }
        if ((body.identity ?? "global") !== (worker.identity ?? "global")) {
          res.status(409).json({error: "REQUEST_IDENTITY_MISMATCH"});
          return;
        }
        try {
          if (directDeliveryResting(bound.binding, companyRuntime())) {
            res.status(409).json({error: "TARGET_RESTING"});
            return;
          }
        } catch {
          res.status(409).json({error: "COMPANY_STATE_UNAVAILABLE"});
          return;
        }
        const meta = {...(body.meta ?? {})};
        for (const key of ["directDelivery", "wakeIfOffline", "queuedOffline", "targetProvider",
          "targetSessionId", "targetCodexTwin", "targetProject", "senderWakeRun", "claudeQuotaResume", "userRemoteCommand"]) {
          delete meta[key];
        }
        body.identity = worker.identity ?? "global";
        body.meta = {...meta, directDelivery: bound.binding};
      }

      const revived = body.conversationId
        ? this.channelStore.reviveConversation(body.conversationId)
        : false;
      const { message, created } = this.channelStore.createMessage({
        conversationId: body.conversationId,
        messageId: body.messageId,
        replyTo: body.replyTo,
        fromAgentId: body.fromAgentId,
        fromAgentName: body.fromAgentName,
        toAgentId: body.toAgentId,
        taskId: body.taskId,
        kind: body.kind,
        content: body.content,
        meta: body.meta,
        createdAt: body.createdAt,
        expiresAt: body.expiresAt,
        attemptCount: body.attemptCount,
        requiresAck: body.requiresAck,
        expectsResponse: body.expectsResponse,
        identity: body.identity,
      });

      let queuedOfflineAck: ChannelAck | undefined;
      let wakeReceipt: WakeAttemptReceipt | undefined;
      let heldReceipt: ChannelMessage["held"];

      // Idempotency: if a duplicate `messageId` was posted, suppress all broadcasts.
      // The 200 response below still echoes the canonical persisted message so the
      // caller can treat the retry as success.
      if (created) {
        // Send revive BEFORE the message so receiving clients clear deletedConversationIds
        // before trackMessage() runs — otherwise the message would be silently dropped.
        if (revived) {
          this.eventBus.broadcast({
            type: "channel.conversation.revived",
            timestamp: new Date().toISOString(),
            data: { conversationId: message.conversationId },
          });
        }

        const isLiveTarget = message.toAgentId ? Boolean(this.store.get(message.toAgentId)) : false;
        const { liveIds, liveSessions } = this.liveSets();
        const offlineTarget =
          !isLiveTarget && message.toAgentId
            ? this.directory.findOfflineById(message.toAgentId, liveIds, liveSessions)
            : undefined;
        const metaProvider =
          typeof message.meta?.targetProvider === "string"
            ? (message.meta.targetProvider as "claude" | "codex")
            : offlineTarget?.sessionContext?.provider;
        const metaSessionId =
          typeof message.meta?.targetSessionId === "string"
            ? message.meta.targetSessionId
            : offlineTarget?.sessionContext?.sessionId;
        const metaCodexTwin =
          offlineTarget?.sessionContext?.codexTwin ??
          (message.meta?.targetCodexTwin === "desktop" || message.meta?.targetCodexTwin === "cli"
            ? message.meta.targetCodexTwin
            : undefined);
        const sessionKey = ClientDirectory.scopedSessionKey({
          provider: metaProvider,
          sessionId: metaSessionId,
          codexTwin: metaCodexTwin,
        });
        const isOfflineQueued =
          !isLiveTarget && Boolean(offlineTarget || message.meta?.queuedOffline || (metaProvider && metaSessionId));

        // A quiet notice to a Claude chat costs it no turn: it becomes a one-line note its next
        // prompt shows (argon-team hook) and stays in the inbox. Done here, not in each chat's own
        // bridge process, so chats started before this rule follow it too.
        const claudeTarget = (isLiveTarget ? this.store.get(message.toAgentId!) : offlineTarget)?.sessionContext;
        const quietSession = quietNotice(message) && claudeTarget?.provider === "claude" ? claudeTarget.sessionId : undefined;
        // A Claude chat stopped by the usage limit cannot take a turn: hold the message (the
        // sender is told at once) instead of starting a turn that fails, once per message.
        const limitUntil =
          !quietSession && claudeTarget?.provider === "claude" && message.toAgentId && message.meta?.claudeQuotaResume !== true
            ? this.claudeResumer?.limitedUntil(claudeTarget.sessionId)
            : undefined;
        // A live Claude chat: workers' progress notes wait for its next prompt instead of each
        // starting a turn, and a message it must see now brings the waiting notes along.
        const claudeLive =
          isLiveTarget && claudeTarget?.provider === "claude" && message.meta?.claudeQuotaResume !== true
            ? claudeTarget.sessionId
            : undefined;
        if (limitUntil !== undefined) {
          heldReceipt = this.holdForLimit(message, claudeTarget!.sessionId, limitUntil);
        } else if (claudeLive && !quietSession && this.batchable(message)) {
          heldReceipt = this.holdAsBatch(message, claudeLive);
        } else if (claudeLive && !quietSession && this.directory.pendingOfflineMessageIdsForSession(`claude:${claudeLive}`).length > 0) {
          this.directory.enqueueOfflineMessage({
            messageId: message.messageId,
            conversationId: message.conversationId,
            toAgentId: message.toAgentId!,
            sessionKey: `claude:${claudeLive}`,
            createdAt: message.createdAt,
          });
          this.deliverOfflineQueueForSession({
            agentId: message.toAgentId,
            provider: "claude",
            sessionId: claudeLive,
            identity: message.identity,
            trigger: "a message that needs the chat now",
          });
        } else if (quietSession && noteForSession(quietSession, message)) {
          const ack = this.channelStore.addAck({
            conversationId: message.conversationId,
            messageId: message.messageId,
            // Terminal for every chat bridge's catch-up sync, so no chat surfaces it as a turn later.
            state: "displayed_to_client",
            actorId: "registry",
            actorType: "registry",
            timestamp: Date.now(),
            detail: "Quiet notice: shown as a note on the chat's next prompt; it started no turn",
          });
          this.eventBus.broadcast({ type: "channel.ack", timestamp: new Date().toISOString(), data: ack });
        } else if (isOfflineQueued && message.toAgentId) {
          this.directory.enqueueOfflineMessage({
            messageId: message.messageId,
            conversationId: message.conversationId,
            toAgentId: message.toAgentId,
            sessionKey,
            createdAt: message.createdAt,
          });
          queuedOfflineAck = this.channelStore.addAck({
            conversationId: message.conversationId,
            messageId: message.messageId,
            state: "queued-offline" as ChannelDeliveryState,
            actorId: "registry",
            actorType: "registry",
            timestamp: Date.now(),
            detail: "Queued for offline chat; will deliver on registration or session hook",
          });
          this.eventBus.broadcast({
            type: "channel.ack",
            timestamp: new Date().toISOString(),
            data: queuedOfflineAck,
          });

          if (message.meta?.wakeIfOffline === true && metaProvider && metaSessionId) {
            const wakeKey = `${metaProvider}:${metaSessionId}`;
            const targetCwd =
              (typeof message.meta?.targetProject === "string" ? message.meta.targetProject : undefined) ??
              offlineTarget?.projectPath ??
              "";
            try {
              const pendingIds = this.directory.pendingOfflineMessageIdsForSession(wakeKey, message.toAgentId);
              const decision = await this.directory.maybeWakeSession({
                provider: metaProvider,
                sessionId: metaSessionId,
                cwd: targetCwd,
                originPath: offlineTarget?.originPath,
                transcriptPath: offlineTarget?.sessionContext?.transcriptPath,
                identity: message.identity ?? offlineTarget?.identity ?? "global",
                triggerMessageIds: pendingIds.length > 0 ? pendingIds : [message.messageId],
                // The chat may be live under another agent id (its folder changed).
                isLiveInRegistry: liveSessions.has(wakeKey),
                senderWakeRun: message.meta?.senderWakeRun === true,
                ...(message.meta?.claudeQuotaResume === true ? { prompt: CLAUDE_RESUME_WAKE_PROMPT } : {}),
              });
              wakeReceipt = {
                started: decision.started,
                sessionKey: decision.sessionKey,
                provider: decision.provider,
                sessionId: decision.sessionId,
                ...(decision.runId !== undefined ? { runId: decision.runId } : {}),
                ...(decision.reason ? { reason: decision.reason } : {}),
              };
            } catch {
              // The message is already queued; a failed wake attempt must not fail the send.
              wakeReceipt = { started: false, sessionKey: wakeKey, provider: metaProvider, sessionId: metaSessionId, reason: "wake-error" };
            }
          }
        } else {
          this.eventBus.broadcast({
            type: "channel.message",
            timestamp: new Date().toISOString(),
            data: message,
          });

          // Targeted delivery via sendToAgent (auto-evicts dead WS).
          if (message.toAgentId) {
            this.sendToAgent(message.toAgentId, {
              type: "channel.message",
              timestamp: new Date().toISOString(),
              data: message,
            });
          }
        }
      }

      res.status(created ? 201 : 200).json({
        ...message,
        ...(queuedOfflineAck ? { deliveryState: "queued-offline", ack: queuedOfflineAck } : {}),
        ...(heldReceipt ? { deliveryState: "held", held: heldReceipt } : {}),
        ...(wakeReceipt ? { wake: wakeReceipt } : {}),
        deduplicated: !created,
      });
    });

    this.app.post("/channel/messages/:conversationId/:messageId/deliver", (req, res) => {
      const {conversationId, messageId} = req.params;
      const body = req.body as {fromAgentId?: string; content?: string};
      if (typeof body?.fromAgentId !== "string" || !body.fromAgentId ||
          typeof body.content !== "string" || !body.content.trim() || body.content.length > 250_000) {
        res.status(400).json({error: "fromAgentId and a non-empty verified answer are required"});
        return;
      }
      const request = this.channelStore.getMessage(messageId);
      if (!request || request.conversationId !== conversationId || request.toAgentId !== body.fromAgentId ||
          request.expectsResponse !== true || !isDirectDeliveryBinding(request.meta?.directDelivery)) {
        res.status(403).json({error: "DIRECT_DELIVERY_REQUEST_NOT_AUTHORIZED"});
        return;
      }
      const previous = this.channelStore.getConversation(conversationId)?.acknowledgements
        .filter(a => a.messageId === messageId && typeof a.detail === "string" && a.detail.startsWith("direct-delivery:"))
        .at(-1);
      if (previous) {
        if (previous.state === "answered" && previous.detail?.startsWith("direct-delivery:delivered:")) {
          res.json({status: "delivered", toAgentId: previous.detail.slice("direct-delivery:delivered:".length)});
        } else {
          res.json({status: "failed", error: previous.detail?.slice("direct-delivery:failed:".length) ?? "DIRECT_DELIVERY_FAILED"});
        }
        return;
      }

      const binding = request.meta!.directDelivery as import("./direct-delivery.js").DirectDeliveryBinding;
      const worker = this.store.get(body.fromAgentId);
      const target = this.store.get(binding.targetAgentId);
      let failure: string | undefined;
      if ((request.identity ?? "global") !== binding.identity) {
        failure = "DIRECT_DELIVERY_IDENTITY_MISMATCH";
      } else if (!isChatGPTWorker(worker) || worker.agentId !== request.toAgentId || !this.agentWsMap.has(worker.agentId)) {
        failure = "CHATGPT_WORKER_REBOUND";
      } else if (!target || !target.healthy || !this.agentWsMap.has(binding.targetAgentId)) {
        failure = "DESTINATION_OFFLINE";
      } else if (!matchesDirectDeliveryBinding(target, worker, binding)) {
        failure = "DESTINATION_REBOUND";
      } else {
        try {
          if (directDeliveryResting(binding, companyRuntime())) failure = "TARGET_RESTING";
        } catch {
          failure = "COMPANY_STATE_UNAVAILABLE";
        }
      }

      const recordReceipt = (state: ChannelAck["state"], detail: string) => {
        const ack = this.channelStore.addAck({
          conversationId,
          messageId,
          state,
          actorId: "registry",
          actorType: "registry",
          timestamp: Date.now(),
          detail,
        });
        this.eventBus.broadcast({type: "channel.ack", timestamp: new Date().toISOString(), data: ack});
      };
      if (failure) {
        recordReceipt("failed", "direct-delivery:failed:" + failure);
        res.json({status: "failed", error: failure});
        return;
      }

      const ids = directDeliveryIds(body.fromAgentId, conversationId, messageId);
      const existing = this.channelStore.getMessage(ids.messageId);
      const existingCorrelation = existing?.meta?.directDelivery as
        {requestConversationId?: unknown; requestMessageId?: unknown} | undefined;
      let delivery = existing;
      if (existing && (existing.conversationId !== ids.conversationId ||
          existing.fromAgentId !== body.fromAgentId || existing.toAgentId !== binding.targetAgentId ||
          existing.content !== body.content ||
          existingCorrelation?.requestConversationId !== conversationId ||
          existingCorrelation?.requestMessageId !== messageId)) {
        recordReceipt("failed", "direct-delivery:failed:DELIVERY_IDEMPOTENCY_CONFLICT");
        res.json({status: "failed", error: "DELIVERY_IDEMPOTENCY_CONFLICT"});
        return;
      }
      if (!delivery) {
        delivery = this.channelStore.createMessage({
          conversationId: ids.conversationId,
          messageId: ids.messageId,
          fromAgentId: body.fromAgentId,
          fromAgentName: "ChatGPT",
          toAgentId: binding.targetAgentId,
          kind: "chat",
          content: body.content,
          expectsResponse: false,
          requiresAck: false,
          identity: binding.identity,
          meta: {directDelivery: {
            requestConversationId: conversationId,
            requestMessageId: messageId,
            requesterAgentId: request.fromAgentId,
          }},
        }).message;
      }
      const sent = this.sendToAgent(binding.targetAgentId, {
        type: "channel.message",
        timestamp: new Date().toISOString(),
        data: delivery,
      });
      if (!sent) {
        this.channelStore.suppressConversation(ids.conversationId);
        recordReceipt("failed", "direct-delivery:failed:DESTINATION_OFFLINE");
        res.json({status: "failed", error: "DESTINATION_OFFLINE"});
        return;
      }
      recordReceipt("answered", "direct-delivery:delivered:" + binding.targetAgentId);
      res.json({status: "delivered", toAgentId: binding.targetAgentId});
    });

    this.app.post("/channel/acks", (req, res) => {
      const body = req.body as ChannelAck;
      if (!body.conversationId || !body.messageId || !body.state || !body.actorId || !body.actorType) {
        res.status(400).json({ error: "conversationId, messageId, state, actorId and actorType are required" });
        return;
      }

      const normalizedState: ChannelDeliveryState =
        body.state === "queued" && this.directory.isQueuedOffline(body.messageId)
          ? ("queued-offline" as ChannelDeliveryState)
          : body.state;

      if ((normalizedState as string) === "queued-offline") {
        const existing = this.channelStore.getConversation(body.conversationId);
        const lastAck = existing?.acknowledgements.filter((a) => a.messageId === body.messageId).at(-1);
        if ((lastAck?.state as string | undefined) === "queued-offline") {
          res.status(201).json(lastAck);
          return;
        }
      }

      const ack = this.channelStore.addAck({
        ...body,
        state: normalizedState,
        timestamp: body.timestamp ?? Date.now(),
      });

      this.eventBus.broadcast({
        type: "channel.ack",
        timestamp: new Date().toISOString(),
        data: ack,
      });

      res.status(201).json(ack);
    });

    this.app.get("/channel/conversations/:id", (req, res) => {
      const snapshot = this.channelStore.getConversation(req.params.id);
      if (!snapshot) {
        res.status(404).json({ error: "Conversation not found" });
        return;
      }
      res.json(snapshot);
    });

    this.app.get("/channel/conversations", (req, res) => {
      const pendingOnly = req.query.pending === "true";
      res.json(this.channelStore.listConversations({ pendingOnly }));
    });

    this.app.post("/channel/conversations/:id/suppress", (req, res) => {
      const suppressed = this.channelStore.suppressConversation(req.params.id);
      if (!suppressed) {
        res.status(404).json({ error: "Conversation not found" });
        return;
      }

      this.eventBus.broadcast({
        type: "channel.conversation.suppressed",
        timestamp: new Date().toISOString(),
        data: { conversationId: req.params.id },
      });

      res.json({ suppressed: true });
    });

    this.app.delete("/channel/conversations/:id/suppress", (req, res) => {
      const revived = this.channelStore.reviveConversation(req.params.id);
      this.eventBus.broadcast({
        type: "channel.conversation.revived",
        timestamp: new Date().toISOString(),
        data: { conversationId: req.params.id },
      });
      res.json({ revived });
    });

    this.app.post("/channel/messages/:conversationId/:messageId/retry", (req, res) => {
      const retried = this.channelStore.retryMessage(req.params.conversationId, req.params.messageId);
      if (!retried) {
        res.status(404).json({ error: "Message not found" });
        return;
      }

      this.eventBus.broadcast({
        type: "channel.message",
        timestamp: new Date().toISOString(),
        data: retried,
      });

      this.eventBus.broadcast({
        type: "channel.ack",
        timestamp: new Date().toISOString(),
        data: this.channelStore.addAck({
          conversationId: retried.conversationId,
          messageId: retried.messageId,
          state: "queued",
          actorId: "registry",
          actorType: "registry",
          timestamp: Date.now(),
          detail: `Retry attempt ${retried.attemptCount ?? 1}`,
        }),
      });

      // Targeted delivery: if message has a specific recipient, send directly to their WS
      if (retried.toAgentId) {
        this.sendToAgent(retried.toAgentId, {
          type: "channel.message",
          timestamp: new Date().toISOString(),
          data: retried,
        });
      }

      res.json(retried);
    });

    // Send message to a specific agent via registry relay
    this.app.post("/agents/:id/message", (req, res) => {
      const targetId = req.params.id;
      const message = req.body as AgentMessage;

      // Try to find agent by ID or name
      const entry = this.store.get(targetId) ??
        this.store.list().find((a) => a.name.toLowerCase() === targetId.toLowerCase());

      if (!entry) {
        res.status(404).json({ error: "Agent not found" });
        return;
      }

      const resolvedId = entry.agentId;
      const sent = this.sendToAgent(resolvedId, {
        type: "agent.message",
        timestamp: new Date().toISOString(),
        data: message,
      });

      if (sent) {
        // Broadcast to dashboard subscribers too
        this.eventBus.broadcast({
          type: "agent.message",
          timestamp: new Date().toISOString(),
          data: message,
        });
        res.json({ ok: true, delivered: true, via: "websocket" });
      } else {
        // No WS — broadcast event, caller should fallback to HTTP direct
        this.eventBus.broadcast({
          type: "agent.message",
          timestamp: new Date().toISOString(),
          data: message,
        });
        res.json({ ok: true, delivered: false, via: "event-only" });
      }
    });
  }

  async start(): Promise<void> {
    this.httpServer = createServer(this.app);

    // WebSocket server on /ws path
    const wss = new WebSocketServer({ server: this.httpServer, path: "/ws",
      verifyClient: ({req}: {req: import("node:http").IncomingMessage}) => permitsRegistryRequest(req) });
    wss.on("error", () => {});

    const wsPingInterval = setInterval(() => {
      for (const client of wss.clients) {
        if ((client as any)._isAlive === false) {
          const agentId = (client as any)._identifiedAgentId as string | undefined;
          if (agentId && this.agentWsMap.get(agentId) === client) {
            this.agentWsMap.delete(agentId);
            console.error(`[Registry] WS keepalive: evicted ${agentId} from routing map (no pong)`);
          }
          client.terminate();
          continue;
        }
        (client as any)._isAlive = false;
        client.ping();
      }
    }, 15_000);

    wss.on("close", () => clearInterval(wsPingInterval));

    wss.on("connection", (ws) => {
      (ws as any)._isAlive = true;
      ws.on("pong", () => { (ws as any)._isAlive = true; });
      this.wsClients.add(ws);
      let identifiedAgentId: string | null = null;

      // Send snapshot of current agents
      ws.send(
        JSON.stringify({ type: "snapshot", agents: this.store.list() })
      );

      // Subscribe to EventBus and forward events
      const onEvent = (event: RegistryEvent) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(event));
        }
      };
      this.eventBus.on("event", onEvent);

      // Handle incoming messages from agents
      ws.on("message", (raw) => {
        try {
          const msg = JSON.parse(raw.toString());

          // Agent identification — agent sends { type: "identify", agentId: "..." }
          if (msg.type === "identify" && msg.agentId) {
            // Same agent re-identifying on the same socket — just ack, no re-mapping
            if (identifiedAgentId === msg.agentId && this.agentWsMap.get(msg.agentId) === ws) {
              ws.send(JSON.stringify({ type: "identified", agentId: msg.agentId }));
              return;
            }

            if (identifiedAgentId && identifiedAgentId !== msg.agentId) {
              const previousWs = this.agentWsMap.get(identifiedAgentId);
              if (previousWs === ws) {
                this.agentWsMap.delete(identifiedAgentId);
              }
            }

            const existingWs = this.agentWsMap.get(msg.agentId);
            if (existingWs && existingWs !== ws) {
              this.agentWsMap.delete(msg.agentId);
              try {
                existingWs.close(4001, "Superseded by a newer registry connection");
              } catch {
                existingWs.terminate();
              }
            }

            identifiedAgentId = msg.agentId;
            (ws as any)._identifiedAgentId = msg.agentId;
            this.agentWsMap.set(msg.agentId, ws);
            console.error(`[Registry WS] Agent identified: ${msg.agentId}`);

            ws.send(JSON.stringify({ type: "identified", agentId: msg.agentId }));

            const entry = this.store.get(msg.agentId);
            this.deliverOfflineQueueForSession({
              agentId: msg.agentId,
              provider: entry?.sessionContext?.provider,
              sessionId: entry?.sessionContext?.sessionId,
              codexTwin: entry?.sessionContext?.codexTwin,
              codexHome: entry?.sessionContext?.codexHome,
              cwd: entry?.projectPath,
              identity: entry?.identity,
              trigger: "ws.identify",
            });
            return;
          }

          // Agent-to-agent message relay
          if (msg.type === "agent.message" && msg.data?.toAgentId) {
            this.sendToAgent(msg.data.toAgentId, msg);
            // Broadcast to dashboard too
            this.eventBus.broadcast({
              type: "agent.message",
              timestamp: new Date().toISOString(),
              data: msg.data,
            });
          }
        } catch {
          // Ignore parse errors from non-JSON messages
        }
      });

      ws.on("close", () => {
        this.wsClients.delete(ws);
        this.eventBus.off("event", onEvent);
        if (identifiedAgentId) {
          const mappedWs = this.agentWsMap.get(identifiedAgentId);
          if (mappedWs === ws) {
            this.agentWsMap.delete(identifiedAgentId);
            const entry = this.store.get(identifiedAgentId);
            if (entry?.entryType === "client") {
              this.store.deregister(identifiedAgentId);
            } else {
              this.store.markUnhealthy(identifiedAgentId);
            }
            console.error(`[Registry WS] Disconnected: ${identifiedAgentId}`);
          }
        }
      });

      ws.on("error", (err) => {
        console.error(`[Registry WS] Error: ${err.message}`);
        this.wsClients.delete(ws);
        this.eventBus.off("event", onEvent);
        if (identifiedAgentId) {
          const mappedWs = this.agentWsMap.get(identifiedAgentId);
          if (mappedWs === ws) {
            this.agentWsMap.delete(identifiedAgentId);
            const entry = this.store.get(identifiedAgentId);
            if (entry?.entryType === "client") {
              this.store.deregister(identifiedAgentId);
            } else {
              this.store.markUnhealthy(identifiedAgentId);
            }
          }
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: NodeJS.ErrnoException) => {
        if (err.code === "EADDRINUSE") {
          reject(new Error(`Port ${this.port} is already in use — another registry (or process) is bound to it. Stop it, or start on a different port with --port.`));
        } else {
          reject(err);
        }
      };
      this.httpServer!.once("error", onError);
      this.httpServer!.listen(this.port, "localhost", () => {
        this.httpServer!.removeListener("error", onError);
        resolve();
      });
    });

    this.healthCheckTimer = setInterval(() => {
      this.store.healthCheck();
    }, HEALTH_CHECK_INTERVAL_MS);

    this.ackSweepTimer = setInterval(() => this.sweepExpiredAcks(), ACK_SWEEP_INTERVAL_MS);

    this.conversationCleanupTimer = setInterval(
      () => this.sweepStaleConversations(),
      CONVERSATION_CLEANUP_INTERVAL_MS,
    );

    this.terminalSweepTimer = setInterval(
      () => this.sweepTerminalConversations(),
      TERMINAL_SWEEP_INTERVAL_MS,
    );

    // Always on: batched progress notes are due even where the usage-limit resumer is off.
    const resumer = this.claudeResumer;
    this.claudeResumeTimer = setInterval(() => {
      (resumer ? resumer.tick() : Promise.resolve())
        .then(() => this.flushHeldClaude())
        .catch((err: unknown) => console.error("[Registry] Claude resume check failed:", err instanceof Error ? err.message : err));
    }, CLAUDE_RESUME_INTERVAL_MS);

    console.error(`[Registry] Listening on http://localhost:${this.port}`);
    console.error(`[Registry] Dashboard: http://localhost:${this.port}/dashboard`);
  }

  private sendToAgent(agentId: string, payload: unknown): boolean {
    const ws = this.agentWsMap.get(agentId);
    if (!ws) return false;
    if (ws.readyState !== WebSocket.OPEN) {
      this.agentWsMap.delete(agentId);
      return false;
    }
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch (err) {
      this.agentWsMap.delete(agentId);
      console.error(`[Registry] sendToAgent(${agentId}) failed, evicted: ${err instanceof Error ? err.message : err}`);
      return false;
    }
  }

  private sweepStaleConversations(): void {
    try {
      const cutoff = Date.now() - CONVERSATION_RETENTION_MS;
      // Prune the offline queue while channel_messages still proves which messages expired.
      const forgotten = this.directory.prune(cutoff, Date.now() - SESSIONLESS_CLIENT_RETENTION_MS);
      if (forgotten > 0) console.error(`[Registry] Cleanup forgot ${forgotten} chat(s) not seen for ${CONVERSATION_RETENTION_MS / (24 * 60 * 60_000)} day(s)`);
      const removed = this.channelStore.deleteConversationsOlderThan(cutoff);
      if (removed > 0) {
        console.error(`[Registry] Cleanup removed ${removed} stale conversation(s) older than ${CONVERSATION_RETENTION_MS / (24 * 60 * 60_000)} day(s)`);
      }
    } catch (err: unknown) {
      console.error("[Registry] Conversation cleanup failed:", err instanceof Error ? err.message : err);
    }
  }

  /** Flags only the registry sets, whatever the sender put there: `userRemoteCommand` when the
   *  user's tracker chat (codex-policy trackerThread) relays the user's own command, and
   *  `claudeQuotaResume` on this process's own continue-after-the-limit posts. */
  private registryMeta(body: Partial<ChannelMessage>, internal: boolean): Record<string, unknown> | undefined {
    const { userRemoteCommand: _claimed, claudeQuotaResume, ...meta } = body.meta ?? {};
    if (internal && claudeQuotaResume === true) meta.claudeQuotaResume = true;
    // `oab order`: only this process posts it, after the user clicked Gửi in the macOS dialog.
    if (internal && meta.userCommandSource === "console") meta.userRemoteCommand = true;
    else delete meta.userCommandSource;
    const session = body.fromAgentId ? this.store.get(body.fromAgentId)?.sessionContext : undefined;
    if (session?.provider === "codex" && REMOTE_COMMAND.test((body.content ?? "").normalize("NFC"))) {
      let tracker: string | null | undefined;
      try {
        tracker = loadCodexPolicy(this.options.codexPolicyPath).trackerThread;
      } catch {
        tracker = undefined;
      }
      if (tracker && session.sessionId.toLowerCase() === tracker) meta.userRemoteCommand = true;
    }
    return Object.keys(meta).length > 0 || body.meta ? meta : undefined;
  }

  /** "tiếp tục" to the exact chat the usage limit stopped: straight in when it is live, otherwise
   *  queued for it with a guarded wake (the same path as any message to an offline chat). */
  private async sendClaudeResume(stop: ClaudeLimitStop): Promise<boolean> {
    const live = this.store.findBySession("claude", stop.sessionId);
    const toAgentId = live?.agentId ?? buildDiscoveredClientAgentId("claude-code", stop.cwd, "global", stop.sessionId);
    const address = this.httpServer?.address();
    const port = address && typeof address === "object" ? address.port : this.port;
    const res = await fetch(`http://localhost:${port}/channel/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-oab-internal": this.internalKey },
      body: JSON.stringify({
        fromAgentId: "claude-quota-resume",
        fromAgentName: "Claude quota watcher",
        toAgentId,
        kind: "chat",
        content: CLAUDE_RESUME_TEXT,
        expectsResponse: false,
        requiresAck: false,
        meta: { claudeQuotaResume: true, targetProvider: "claude", targetSessionId: stop.sessionId, targetProject: stop.cwd, wakeIfOffline: true },
      }),
      signal: AbortSignal.timeout(30_000),
    });
    return res.ok;
  }

  private sweepTerminalConversations(): void {
    try {
      const cutoff = Date.now() - TERMINAL_RETENTION_MS;
      const expired = this.channelStore.listConversations()
        .filter((entry) =>
          (entry.status === "answered" || entry.status === "failed") &&
          (entry.lastMessage?.createdAt ?? 0) < cutoff,
        )
        .map((entry) => entry.conversationId);
      this.directory.pruneOfflineMessagesForConversations(expired);
      const removed = this.channelStore.deleteTerminalConversationsOlderThan(cutoff);
      if (removed > 0) {
        console.error(`[Registry] Terminal sweep removed ${removed} resolved conversation(s) older than ${TERMINAL_RETENTION_MS / 60_000} min`);
      }
    } catch (err: unknown) {
      console.error("[Registry] Terminal sweep failed:", err instanceof Error ? err.message : err);
    }
  }

  private sweepExpiredAcks(): void {
    try {
      const expired = this.channelStore.findExpiredAwaitingReply(Date.now());
      if (expired.length === 0) return;
      for (const message of expired) {
        const ack = this.channelStore.addAck({
          conversationId: message.conversationId,
          messageId: message.messageId,
          state: "failed",
          actorId: "registry",
          actorType: "registry",
          timestamp: Date.now(),
          detail: "Expired without reply (registry sweeper)",
        });
        this.eventBus.broadcast({
          type: "channel.ack",
          timestamp: new Date().toISOString(),
          data: ack,
        });
      }
      console.error(`[Registry] Ack sweeper marked ${expired.length} expired message(s) as failed`);
    } catch (err: unknown) {
      console.error("[Registry] Ack sweeper failed:", err instanceof Error ? err.message : err);
    }
  }

  async stop(): Promise<void> {
    if (this.healthCheckTimer) {
      clearInterval(this.healthCheckTimer);
    }
    if (this.ackSweepTimer) {
      clearInterval(this.ackSweepTimer);
    }
    if (this.conversationCleanupTimer) {
      clearInterval(this.conversationCleanupTimer);
    }
    if (this.terminalSweepTimer) {
      clearInterval(this.terminalSweepTimer);
    }
    if (this.claudeResumeTimer) {
      clearInterval(this.claudeResumeTimer);
    }

    for (const ws of this.wsClients) {
      ws.terminate();
    }
    this.wsClients.clear();

    this.directory.close();
    this.control?.close();
    this.control = null;

    if (this.httpServer?.listening) {
      await new Promise<void>((resolve, reject) => {
        this.httpServer?.close((err) => (err ? reject(err) : resolve()));
      });
    }
  }
}
