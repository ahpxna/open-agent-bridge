// Custom extension types for local agent registry and communication
import type { AgentCard } from "./a2a.js";

export interface AgentRegistration {
  /** Exact owning chat, supplied by its child process; never guessed from project name. */
  sessionContext?: import('../gemini-web/session-router.js').SessionContext;
  agentId: string;
  name: string;
  url: string;
  wsUrl: string;
  port: number;
  projectPath: string;
  projectName: string;
  projectType: string;
  card: AgentCard;
  registeredAt: number;
  entryType?: "agent" | "client";
  /** Channel namespace this session belongs to. Sessions only see messages and
   *  peers sharing the same identity. Defaults to "global" when omitted. */
  identity?: string;
  clientInfo?: {
    clientName: string;
    clientVersion: string;
  };
  /** OS process id of the registering client/agent. Stamped automatically at
   *  registration. Lets `oab prune` verify the owning process is still alive
   *  (same host) and reap zombie entries left by leaked/orphaned sessions. */
  pid?: number;
  /** Hostname of the machine the registering process runs on. `oab prune` only
   *  acts on processes it can verify locally, i.e. entries whose host matches. */
  host?: string;
  /** The matching folder in the main checkout when `projectPath` lies in a linked git
   *  worktree, so a selector naming the project still finds the session. */
  originPath?: string;
}

export interface AgentHeartbeat {
  agentId: string;
  timestamp: number;
  status: "alive" | "shutting-down";
}

export interface RegistryEntry extends AgentRegistration {
  lastHeartbeat: number;
  healthy: boolean;
}

/** A chat that registered before and is not connected now. `lastHeartbeat` is when it was
 *  last seen; a message to it waits in the registry until it reconnects. */
export interface OfflineClient extends RegistryEntry {
  offline: true;
}

export interface AgentListFilter {
  skill?: string;
  project?: string;
  healthy?: boolean;
  entryType?: "agent" | "client";
  /** Restrict results to peers in this channel namespace. */
  identity?: string;
}

export interface AgentMessage {
  fromAgentId: string;
  toAgentId: string;
  taskId?: string;
  type: "task.request" | "task.response" | "notification";
  payload: unknown;
  timestamp: number;
}

export type ChannelMessageKind =
  | "chat"
  | "task_request"
  | "task_result"
  | "ack"
  | "error"
  | "presence";

export type ChannelDeliveryState =
  | "queued"
  | "delivered_to_bridge"
  | "displayed_to_client"
  | "answered"
  | "failed";

export interface WakeAttemptReceipt {
  started: boolean;
  sessionKey: string;
  provider: "claude" | "codex";
  sessionId: string;
  runId?: number;
  reason?: string;
}

export interface ChannelMessage {
  conversationId: string;
  messageId: string;
  replyTo?: string;
  fromAgentId: string;
  fromAgentName?: string;
  toAgentId?: string;
  taskId?: string;
  kind: ChannelMessageKind;
  content: string;
  meta?: Record<string, unknown>;
  createdAt: number;
  expiresAt?: number;
  attemptCount?: number;
  requiresAck?: boolean;
  expectsResponse?: boolean;
  /** Channel namespace. Only sessions with a matching identity see this message.
   *  Defaults to "global" when omitted. */
  identity?: string;
  /** Present on POST /channel/messages responses when an offline message was queued or woke a chat. */
  deliveryState?: ChannelDeliveryState | "queued-offline" | "held";
  wake?: WakeAttemptReceipt;
  /** Present on POST /channel/messages responses when the message waits for a Claude chat:
   *  "limit" (it cannot take turns until its usage limit resets) or "batch" (a worker's progress
   *  note, read with the chat's next prompt or next urgent message, or in one batch by `until`). */
  held?: { kind?: "limit" | "batch"; until: number; reason: string; pendingFromSender: number };
}

export interface ChannelAck {
  conversationId: string;
  messageId: string;
  state: ChannelDeliveryState;
  actorId: string;
  actorType: "registry" | "bridge" | "client" | "agent";
  timestamp: number;
  detail?: string;
}

export interface ChannelConversationSnapshot {
  conversationId: string;
  messages: ChannelMessage[];
  acknowledgements: ChannelAck[];
}

export interface ChannelConversationListEntry {
  conversationId: string;
  lastMessage: ChannelMessage;
  pendingReply: boolean;
  expired: boolean;
  lastAckState?: ChannelDeliveryState;
  pendingCount?: number;
  pendingMessageIds?: string[];
  status?: "pending" | "expired" | "answered" | "failed" | "active";
}
