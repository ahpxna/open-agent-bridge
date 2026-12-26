import { EventEmitter } from "node:events";
import { WebSocket } from "ws";
import { ChannelTransport } from "./channel-transport.js";
import { ConversationSessionStore, type ConversationSessionState, type ListedConversationSession, type ResolvedReplyContext } from "./conversation-session-store.js";
import type { AgentMessage, AgentRegistration, ChannelAck, ChannelDeliveryState, ChannelMessage } from "../types/messages.js";

export const TRACKER_THREAD='01a15485-e8fb-79f2-944e-ff9d49d36b13';
export const TRACKER_BATCH_MS=60*60_000;
export { quietNotice, hookNotesDir, noteForSession } from "../shared/quiet-notes.js";
import { quietNotice, noteForSession } from "../shared/quiet-notes.js";
/** Only what the user or a waiting agent must see now bypasses batching: replies, remote user
 * commands, errors and reports that need the user. Every tracker wakeup is a whole Codex turn over
 * its long chat, so progress, quota changes (the status line shows them) and blockers that do not
 * need the user wait for the next batch. */
export function trackerImmediate(m:ChannelMessage):boolean{
  if(quietNotice(m))return false;
  if(m.replyTo||m.expectsResponse||m.kind==='error'||m.meta?.requiresUserAction)return true;
  const text=m.content.replace(/\b(?:no|without|none|không(?: có)?)\s+(?:current\s+)?(?:user action|user input)(?:\s*[:=]\s*(?:none|no))?\b/gi,'')
    .replace(/\b(?:user action|needs? user)\s*[:=]\s*(?:none|no|false|không)\b/gi,'');
  return /LỆNH USER|(?:need|require|await|waiting for)[^\n]{0,35}(?:user|approval|permission|login)|(?:user|human) (?:must|action|approval)|cần (?:user|người dùng)/i.test(text);
}

export interface ChannelClientRuntimeOptions {
  transport: ChannelTransport;
  reconnectDelayMs?: number;
  maxReconnectAttempts?: number;
  recentMessageTtlMs?: number;
}

export interface ChannelReplyInput {
  agentId?: string;
  conversationId?: string;
  replyTo?: string;
  taskId?: string;
  kind?: ChannelMessage["kind"];
  message: string;
  meta?: Record<string, unknown>;
  requiresAck?: boolean;
  expectsResponse?: boolean;
  expiresAt?: number;
}

export interface ChannelReplyResult {
  message: ChannelMessage;
  resolvedContext?: ResolvedReplyContext;
}

export interface ChannelDeliveryAckInput {
  messageId: string;
  state: ChannelDeliveryState;
  conversationId?: string;
  actorId?: string;
  actorType?: ChannelAck["actorType"];
  detail?: string;
}

interface LegacyNotifyPayload {
  agentId?: string;
  agentName?: string;
  content: string;
  meta?: Record<string, unknown>;
  conversationId?: string;
  messageId?: string;
}

interface RuntimeEvents {
  "ws.open": () => void;
  "ws.close": () => void;
  "registry.event": (event: unknown) => void;
  "channel.message": (message: ChannelMessage) => void;
  "channel.ack": (ack: ChannelAck) => void;
  "conversation.updated": (state: ConversationSessionState) => void;
  "agent.message": (message: AgentMessage) => void;
  "legacy.notify": (payload: LegacyNotifyPayload) => void;
}

export class ChannelClientRuntime {
  private readonly transport: ChannelTransport;
  private readonly reconnectDelayMs: number;
  private readonly maxReconnectAttempts: number;
  private readonly emitter = new EventEmitter();
  private readonly conversationStore: ConversationSessionStore;

  private readonly emittedMessageIds = new Set<string>();
  private readonly emittedMessageTtlMs: number;

  private ws: WebSocket | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempts = 0;
  /** Another process took over this agent ID; connecting again would only push it out. */
  private superseded = false;
  private destroyed = false;
  private currentAgentId: string | null = null;
  private activeRegistration: AgentRegistration | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;

  constructor(options: ChannelClientRuntimeOptions) {
    this.transport = options.transport;
    this.reconnectDelayMs = options.reconnectDelayMs ?? 5_000;
    this.maxReconnectAttempts = options.maxReconnectAttempts ?? 10;
    this.emittedMessageTtlMs = options.recentMessageTtlMs ?? 3_600_000;
    this.conversationStore = new ConversationSessionStore({
      recentMessageTtlMs: options.recentMessageTtlMs,
    });
  }

  on<K extends keyof RuntimeEvents>(event: K, listener: RuntimeEvents[K]): () => void {
    this.emitter.on(event, listener);
    return () => this.emitter.off(event, listener);
  }

  connect(): void {
    if (this.destroyed) return;
    if (this.ws && (this.ws.readyState === WebSocket.CONNECTING || this.ws.readyState === WebSocket.OPEN)) {
      return;
    }
    // Close any lingering socket (CLOSING state) to prevent phantom connections
    if (this.ws) {
      try { this.ws.close(); } catch { /* ignore */ }
      this.ws = null;
    }
    try {
      const ws = this.transport.connectWebSocket({
        agentId: this.currentAgentId ?? undefined,
        onOpen: () => {
          if (this.ws !== ws) return;
          this.emitter.emit("ws.open");
        },
        onMessage: (raw) => {
          if (this.ws !== ws) return;
          this.handleRawMessage(raw);
        },
        onClose: (code) => {
          if (this.ws !== ws) return;
          this.ws = null;
          this.emitter.emit("ws.close");
          if (code === 4001) {
            this.superseded = true;
            console.error(`[ChannelRuntime] WS superseded (4001), stopping reconnect for ${this.currentAgentId}`);
            return;
          }
          this.scheduleReconnect();
        },
        // A close event always follows an error; onClose alone drops the socket and reconnects.
      });
      this.ws = ws;
    } catch {
      this.scheduleReconnect();
    }
  }

  getWebSocket(): WebSocket | null {
    return this.ws;
  }

  getCurrentAgentId(): string | null {
    return this.currentAgentId;
  }

  getRecentMessage(messageId: string): ChannelMessage | undefined {
    return this.conversationStore.getMessage(messageId);
  }

  getConversation(conversationId: string): ConversationSessionState | undefined {
    return this.conversationStore.getConversation(conversationId);
  }

  getMessageAckState(conversationId: string, messageId: string): ChannelDeliveryState | undefined {
    return this.conversationStore.getMessageAckState(conversationId, messageId);
  }

  listPendingConversations(): ListedConversationSession[] {
    return this.conversationStore.listPendingConversations();
  }

  listConversations(limit?: number): ListedConversationSession[] {
    return this.conversationStore.listConversations(limit);
  }

  listConversationMessages(conversationId: string): ChannelMessage[] {
    return this.conversationStore.listMessages(conversationId);
  }

  listPendingConversationMessages(conversationId: string): ChannelMessage[] {
    return this.conversationStore.listPendingMessages(conversationId);
  }

  deleteConversation(conversationId: string): boolean {
    return this.conversationStore.deleteConversation(conversationId);
  }

  /** Seed the local conversation store with messages and acknowledgements from the registry
   *  HTTP snapshot. Call this once after client activation to surface pre-existing
   *  conversations. Replaying acks here is what reconstructs `lastAckState` so that
   *  already-answered conversations are not re-surfaced as if they were new. */
  seedFromSnapshot(
    messages: import("../types/messages.js").ChannelMessage[],
    acks?: import("../types/messages.js").ChannelAck[],
  ): void {
    for (const message of messages) {
      this.conversationStore.trackMessage(message);
    }
    if (acks) {
      const sorted = [...acks].sort((a, b) => a.timestamp - b.timestamp);
      for (const ack of sorted) {
        this.conversationStore.trackAck(ack);
      }
    }
  }

  resolveReplyContext(input: {
    replyTo?: string;
    conversationId?: string;
    toAgentId?: string;
    taskId?: string;
  }): ResolvedReplyContext | undefined {
    return this.conversationStore.resolveReplyContext(input);
  }

  async activateClient(registration: AgentRegistration, heartbeatMs = 30_000): Promise<void> {
    if (this.currentAgentId === registration.agentId && this.activeRegistration) {
      return;
    }
    this.activeRegistration = registration;
    this.currentAgentId = registration.agentId;
    this.superseded = false;
    try {
      await this.transport.registerClient(registration);
    } catch (err) {
      // Not registered: a later call must try again instead of returning early above.
      this.activeRegistration = null;
      this.currentAgentId = null;
      throw err;
    }
    // Connect WS now that currentAgentId is set — connectWebSocket will send identify on open.
    this.connect();
    // Wait for the WS to be open (and identify sent) before returning.
    // This prevents the startup race where the agent is HTTP-registered but unreachable via WS.
    await this.waitForConnection(5_000);
    // If the WS was already OPEN before connect() was called (e.g. MCP adapter opens WS in
    // start() before agentId is known), onOpen won't fire again, so identify explicitly here.
    this.identify();
    this.startHeartbeat(heartbeatMs);
  }

  private waitForConnection(timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      if (this.ws?.readyState === WebSocket.OPEN) {
        resolve();
        return;
      }
      let settled = false;
      const timeout = setTimeout(() => {
        if (!settled) { settled = true; resolve(); }
      }, timeoutMs);
      const off = this.on("ws.open", () => {
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          off();
          resolve();
        }
      });
    });
  }

  async deactivateClient(): Promise<void> {
    this.stopHeartbeat();
    const agentId = this.currentAgentId;
    this.activeRegistration = null;
    this.currentAgentId = null;
    if (agentId) {
      try {
        await this.transport.deregisterClient(agentId);
      } catch {
        // Ignore cleanup errors.
      }
    }
  }

  identify(): void {
    if (!this.ws || !this.currentAgentId) return;
    this.transport.identifyWebSocket(this.ws, this.currentAgentId);
  }

  async sendMessage(message: {
    conversationId?: string;
    messageId?: string;
    replyTo?: string;
    fromAgentName?: string;
    toAgentId?: string;
    taskId?: string;
    kind?: ChannelMessage["kind"];
    content: string;
    meta?: Record<string, unknown>;
    expectsResponse?: boolean;
    requiresAck?: boolean;
    expiresAt?: number;
  }): Promise<ChannelMessage> {
    if (!this.currentAgentId) {
      throw new Error("Channel client is not activated");
    }

    if (message.conversationId) {
      this.conversationStore.reviveConversation(message.conversationId);
    }

    const created = await this.transport.postChannelMessage({
      conversationId: message.conversationId,
      messageId: message.messageId,
      replyTo: message.replyTo,
      fromAgentId: this.currentAgentId,
      fromAgentName: message.fromAgentName ?? this.activeRegistration?.projectName,
      toAgentId: message.toAgentId,
      taskId: message.taskId,
      kind: message.kind ?? "chat",
      content: message.content,
      meta: message.meta,
      expectsResponse: message.expectsResponse,
      requiresAck: message.requiresAck,
      expiresAt: message.expiresAt,
      // Stamp the session's channel namespace on every outgoing message so the
      // receiver-side identity hard wall can scope it. Defaults to "global".
      identity: this.activeRegistration?.identity,
    });

    const updatedState = this.conversationStore.trackMessage(created);
    if (updatedState) {
      this.emitConversationUpdate(updatedState);
    }
    return created;
  }

  async reply(input: ChannelReplyInput): Promise<ChannelReplyResult> {
    const resolvedContext = this.resolveReplyContext({
      replyTo: input.replyTo,
      conversationId: input.conversationId,
      toAgentId: input.agentId,
      taskId: input.taskId,
    });

    const toAgentId = input.agentId ?? resolvedContext?.toAgentId;
    if (!toAgentId) {
      throw new Error("Reply requires either agentId or a known conversation/replyTo context");
    }

    const message = await this.sendMessage({
      conversationId: input.conversationId ?? resolvedContext?.conversationId,
      replyTo: input.replyTo ?? resolvedContext?.replyTo,
      fromAgentName: this.activeRegistration?.projectName,
      toAgentId,
      taskId: input.taskId ?? resolvedContext?.taskId,
      kind: input.kind ?? "chat",
      content: input.message,
      meta: input.meta,
      requiresAck: input.requiresAck,
      expectsResponse: input.expectsResponse,
      expiresAt: input.expiresAt,
    });

    return { message, resolvedContext };
  }

  async sendAck(ack: Omit<ChannelAck, "timestamp" | "actorId"> & { actorId?: string; timestamp?: number }): Promise<void> {
    if (!this.currentAgentId && !ack.actorId) {
      throw new Error("Channel client is not activated");
    }

    await this.transport.postChannelAck({
      ...ack,
      actorId: ack.actorId ?? this.currentAgentId ?? "unknown-client",
      timestamp: ack.timestamp,
    });
  }

  async acknowledgeMessage(input: ChannelDeliveryAckInput): Promise<void> {
    const knownMessage = this.conversationStore.getMessage(input.messageId);
    const conversationId = input.conversationId ?? knownMessage?.conversationId;
    if (!conversationId) {
      throw new Error("Acknowledge requires conversationId or a known messageId");
    }

    const ack: ChannelAck = {
      conversationId,
      messageId: input.messageId,
      state: input.state,
      actorId: input.actorId ?? this.currentAgentId ?? "unknown-client",
      actorType: input.actorType ?? "client",
      timestamp: Date.now(),
      detail: input.detail,
    };

    await this.transport.postChannelAck(ack);
    const updatedState = this.conversationStore.trackAck(ack);
    if (updatedState) {
      this.emitConversationUpdate(updatedState);
    }
    this.emitter.emit("channel.ack", ack);
  }

  async destroyRuntime(): Promise<void> {
    this.destroyed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    await this.deactivateClient();
    this.ws?.close();
    this.ws = null;
    this.conversationStore.clear();
  }

  private startHeartbeat(heartbeatMs: number): void {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(async () => {
      if (!this.currentAgentId) return;
      try {
        await this.transport.sendHeartbeat(this.currentAgentId);
      } catch {
        if (this.activeRegistration) {
          try {
            await this.transport.registerClient(this.activeRegistration);
            // The registry restarted: identify again, or reconnect if the socket was given up on.
            this.identify();
            if (!this.superseded) {
              this.reconnectAttempts = 0;
              this.connect();
            }
          } catch {
            // Ignore; next heartbeat/reconnect will try again.
          }
        }
      }
    }, heartbeatMs);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.destroyed || this.reconnectTimer) return;
    if (this.reconnectAttempts >= this.maxReconnectAttempts) return;
    this.reconnectAttempts++;
    const baseDelay = this.reconnectDelayMs * Math.pow(1.5, this.reconnectAttempts - 1);
    const jitter = Math.random() * 1_000;
    const delay = Math.min(baseDelay + jitter, 30_000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private handleRawMessage(raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }

    this.emitter.emit("registry.event", parsed);
    if (!parsed || typeof parsed !== "object") return;

    const event = parsed as { type?: string; data?: unknown };
    if (event.type === "identified") {
      this.reconnectAttempts = 0;
      return;
    }

    if (event.type === "channel.message" && event.data) {
      const message = event.data as ChannelMessage;
      if (this.emittedMessageIds.has(message.messageId)) return;
      const updatedState = this.conversationStore.trackMessage(message);
      if (!updatedState) return;
      this.emittedMessageIds.add(message.messageId);
      setTimeout(() => this.emittedMessageIds.delete(message.messageId), this.emittedMessageTtlMs);
      this.emitConversationUpdate(updatedState);
      // The relay owns durable tracker batches, including messages arriving over a live
      // MCP socket. Keep the inbox current without waking a turn for every report.
      if(this.activeRegistration?.sessionContext?.sessionId===TRACKER_THREAD&&!trackerImmediate(message))return;
      if(quietNotice(message)){
        const session=this.activeRegistration?.sessionContext?.sessionId;
        if(session&&this.activeRegistration?.sessionContext?.provider!=='codex')noteForSession(session,message);
        return;
      }
      this.emitter.emit("channel.message", message);
      return;
    }

    if (event.type === "channel.ack" && event.data) {
      const ack = event.data as ChannelAck;
      const updatedState = this.conversationStore.trackAck(ack);
      if (!updatedState) return;
      this.emitConversationUpdate(updatedState);
      this.emitter.emit("channel.ack", ack);
      return;
    }

    if (event.type === "channel.conversation.suppressed" && event.data) {
      const conversationId = (event.data as { conversationId?: string }).conversationId;
      if (conversationId) {
        this.conversationStore.deleteConversation(conversationId);
      }
      return;
    }

    if (event.type === "channel.conversation.revived" && event.data) {
      const conversationId = (event.data as { conversationId?: string }).conversationId;
      if (conversationId) {
        this.conversationStore.reviveConversation(conversationId);
      }
      return;
    }

    if (event.type === "agent.message" && event.data) {
      this.emitter.emit("agent.message", event.data as AgentMessage);
      return;
    }

    if (event.type === "claude.notify" && event.data) {
      this.emitter.emit("legacy.notify", event.data as LegacyNotifyPayload);
    }
  }

  private emitConversationUpdate(state: ConversationSessionState): void {
    this.emitter.emit("conversation.updated", state);
  }
}
