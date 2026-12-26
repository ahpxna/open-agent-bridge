// A chat's bridge inbox and reply from its own shell, for when its bridge MCP tools are hidden
// (Claude Desktop's shared connection). Same messages and acks as the MCP `reply` tool.
import { canonicalize } from "../gemini-web/codex-policy.js";
import type { AgentRegistration, ChannelMessage, RegistryEntry } from "../types/messages.js";
import type { ChannelTransport } from "./channel-transport.js";
import type { RegistryClient } from "./registry-client.js";

const BRIDGE_VERSIONS = new Set(["app-server-bridge", "acp-bridge", "opencode-plugin-bridge"]);

/** A Codex or OpenCode inner MCP client with no chat session is reached through its project's bridge
 *  daemon, which injects the message as a turn. Anything else is reached directly. */
export async function deliverableTarget(target: RegistryEntry, listAgents: () => Promise<RegistryEntry[]>): Promise<RegistryEntry> {
  const version = target.clientInfo?.clientVersion ?? "";
  const name = (target.clientInfo?.clientName ?? "").toLowerCase();
  if (!(name.includes("codex") || name.includes("opencode")) || version === "app-server-bridge" || version === "opencode-plugin-bridge" || target.sessionContext) return target;
  try {
    const all = await listAgents();
    return all.find((e) => e.entryType === "client" && e.projectPath === target.projectPath && BRIDGE_VERSIONS.has(e.clientInfo?.clientVersion ?? "")) ?? target;
  } catch {
    return target;
  }
}

/** A message is this chat's when it was sent to one of its registrations or to its session. */
function addressedTo(own: AgentRegistration[]): (m: ChannelMessage) => boolean {
  const ids = new Set(own.map((a) => a.agentId));
  const sessions = new Set(own.map((a) => a.sessionContext?.sessionId).filter(Boolean));
  return (m) => (!!m.toAgentId && ids.has(m.toAgentId)) || sessions.has(m.meta?.targetSessionId as string);
}

/** Pending messages to this chat, each with the fields `oab argon reply` takes. */
export async function shellInbox(registry: RegistryClient, own: AgentRegistration[]) {
  const mine = addressedTo(own);
  const pending = (await registry.listChannelConversations({ pendingOnly: true })).filter(
    (c) => mine(c.lastMessage) || (c.pendingMessageIds ?? []).some((id) => id !== c.lastMessage.messageId),
  );
  const out = [];
  for (const c of pending) {
    const ids = new Set(c.pendingMessageIds?.length ? c.pendingMessageIds : [c.lastMessage.messageId]);
    const messages = ids.size === 1 && ids.has(c.lastMessage.messageId)
      ? [c.lastMessage]
      : ((await registry.getChannelConversation(c.conversationId))?.messages ?? []).filter((m) => ids.has(m.messageId));
    for (const m of messages.filter(mine)) {
      out.push({
        from: m.fromAgentName ? `${m.fromAgentName} (${m.fromAgentId})` : m.fromAgentId,
        sentAt: new Date(m.createdAt).toISOString(),
        expectsResponse: m.expectsResponse ?? false,
        message: m.content.slice(0, 4000),
        replyWith: { agentId: m.fromAgentId, conversationId: m.conversationId, replyTo: m.messageId },
      });
    }
  }
  return out;
}

export interface ShellMessageInput {
  message: string;
  /** Exact agentId of the chat, from `oab list`. */
  to?: string;
  /** Otherwise the chat's project folder; clientType (claude, codex, …) narrows it to one chat. */
  project?: string;
  clientType?: string;
  expectsResponse?: boolean;
}

/** Starts a message to another chat, as `message_client_session` does for a chat whose MCP tools are hidden.
 *  Reaching a Codex chat this way is what a Claude Desktop chat on the shared connection cannot otherwise do. */
export async function shellMessage(registry: RegistryClient, transport: ChannelTransport, own: AgentRegistration[], input: ShellMessageInput) {
  if (!input.to && !input.project) throw new Error('message needs "to" (an agentId from oab list) or "project".');
  let target: RegistryEntry;
  if (input.to) {
    target = await registry.getAgent(input.to).catch(() => {
      throw new Error(`No chat ${input.to} in the registry; find its agentId with oab list.`);
    });
  } else {
    const project = canonicalize(input.project ?? "");
    const type = input.clientType?.toLowerCase();
    const ownIds = new Set(own.map((a) => a.agentId));
    const all = await registry.listAgents();
    const found = all.filter((e) => e.entryType === "client" && e.healthy && !ownIds.has(e.agentId) && canonicalize(e.projectPath) === project &&
      (!type || e.sessionContext?.provider === type || (e.clientInfo?.clientName ?? "").toLowerCase().includes(type)));
    const chats = [...new Map((await Promise.all(found.map((e) => deliverableTarget(e, async () => all)))).map((e) => [e.agentId, e])).values()];
    if (chats.length !== 1) {
      throw new Error(chats.length === 0
        ? `No live chat in ${input.project}${type ? ` of type ${type}` : ""}.`
        : `${chats.length} chats in ${input.project}; pass "to" with one of: ${chats.map((e) => `${e.agentId} (${e.name})`).join(", ")}.`);
    }
    target = chats[0];
  }
  const sent = await postToChat(registry, transport, own[0], target, { message: input.message, expectsResponse: input.expectsResponse });
  return { toAgentId: sent.toAgentId ?? target.agentId, chat: target.name, conversationId: sent.conversationId, messageId: sent.messageId, deliveryState: sent.deliveryState ?? "sent" };
}

export interface PostInput {
  message: string;
  expectsResponse?: boolean;
  expiresAt?: number;
  /** The target has no live connection: keep the message for it, and wake it when `wake` is set. */
  offline?: boolean;
  wake?: boolean;
  /** The sending command waits for the reply and prints it, so it is not also pushed as a new turn. */
  commandWaits?: boolean;
  /** A note for a Claude chat's next prompt; it starts no turn. */
  quiet?: boolean;
}

/** Posts one message from this chat to another; the registry delivers, queues or holds it. */
export async function postToChat(registry: RegistryClient, transport: ChannelTransport, me: AgentRegistration, to: RegistryEntry, input: PostInput) {
  const target = input.offline ? to : await deliverableTarget(to, () => registry.listAgents());
  return transport.postChannelMessage({
    fromAgentId: me.agentId,
    fromAgentName: me.projectName,
    toAgentId: target.agentId,
    kind: "chat",
    content: input.message,
    requiresAck: true,
    expectsResponse: input.expectsResponse ?? false,
    ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
    identity: me.identity,
    meta: {
      targetClientId: target.agentId,
      targetProject: target.projectPath,
      targetClientName: target.clientInfo?.clientName,
      ...(target.sessionContext ? { targetProvider: target.sessionContext.provider, targetSessionId: target.sessionContext.sessionId } : {}),
      ...(target.sessionContext?.codexTwin ? { targetCodexTwin: target.sessionContext.codexTwin } : {}),
      ...(input.offline ? { queuedOffline: true } : {}),
      ...(input.offline && input.wake ? { wakeIfOffline: true } : {}),
      ...(input.commandWaits ? { commandWaits: true } : {}),
      ...(input.quiet ? { quiet: true } : {}),
    },
  });
}

export interface ShellReplyInput {
  conversationId: string;
  replyTo: string;
  message: string;
  agentId?: string;
  taskId?: string;
}

/** Answers a message sent to this chat as the MCP `reply` tool does: the reply, then an "answered" ack
 *  on the question, which a sender waiting inside its tool call (headless Codex) watches for. */
export async function shellReply(registry: RegistryClient, transport: ChannelTransport, own: AgentRegistration[], input: ShellReplyInput) {
  const question = (await registry.getChannelConversation(input.conversationId))?.messages.find((m) => m.messageId === input.replyTo);
  if (!question) throw new Error(`No message ${input.replyTo} in conversation ${input.conversationId}.`);
  if (!addressedTo(own)(question)) throw new Error(`Message ${input.replyTo} was sent to ${question.toAgentId ?? "no chat"}, not to this chat.`);
  const me = own.find((a) => a.agentId === question.toAgentId) ?? own[0];
  const asker = input.agentId ?? question.fromAgentId;
  const entry = await registry.getAgent(asker).catch(() => undefined);
  const toAgentId = entry ? (await deliverableTarget(entry, () => registry.listAgents())).agentId : asker;
  const reply = await transport.postChannelMessage({
    conversationId: input.conversationId,
    replyTo: input.replyTo,
    fromAgentId: me.agentId,
    fromAgentName: me.projectName,
    toAgentId,
    taskId: input.taskId ?? question.taskId,
    kind: "chat",
    content: input.message,
    requiresAck: true,
    expectsResponse: false,
    identity: me.identity,
  });
  await transport.postChannelAck({
    conversationId: input.conversationId,
    messageId: input.replyTo,
    state: "answered",
    actorId: me.agentId,
    actorType: "client",
    detail: "Reply sent from this chat's shell (oab argon reply)",
  });
  return { toAgentId, conversationId: reply.conversationId, messageId: reply.messageId, replyTo: input.replyTo };
}
