// One message to a coding chat (boss) from a shell command, optionally staying until it answers.
import type { ChannelMessage } from "../types/messages.js";
import type { ChannelTransport } from "./channel-transport.js";
import { chatLabel, type Chat } from "./chats.js";
import type { RegistryClient } from "./registry-client.js";
import { postToChat } from "./shell-reply.js";

const DAY_MS = 24 * 60 * 60_000;

export interface SayResult { conversationId: string; messageId: string; delivery: string }

/** What happened to the message, in one line the sender can act on. */
function delivery(sent: ChannelMessage, to: Chat, fyi: boolean): string {
  const name = chatLabel(to);
  if (sent.deliveryState === "held") {
    return sent.held?.kind === "limit" ? `held: ${name} is at its usage limit until ${new Date(sent.held.until).toLocaleTimeString("vi-VN")}` : `held for ${name}'s next prompt`;
  }
  if (sent.deliveryState === "queued-offline") {
    if (sent.wake?.started) return `waking ${name}`;
    return `queued: ${name} is not connected${fyi ? "" : ` and was not woken${sent.wake?.reason ? ` (${sent.wake.reason})` : ""}`}; it gets this at its next prompt`;
  }
  return `sent to ${name}`;
}

export async function sayToChat(registry: RegistryClient, transport: ChannelTransport, me: Chat, to: Chat, message: string,
  o: { fyi?: boolean; waitMs?: number } = {}): Promise<SayResult> {
  if (to.sessionId.toLowerCase() === me.sessionId.toLowerCase()) throw new Error("That is this chat.");
  const sent = await postToChat(registry, transport, me.entry, to.entry, {
    message, offline: !to.live, wake: !o.fyi, expectsResponse: !o.fyi, commandWaits: !!o.waitMs,
    ...(o.fyi ? {} : { expiresAt: Date.now() + (o.waitMs ?? DAY_MS) }),
  });
  return { conversationId: sent.conversationId, messageId: sent.messageId, delivery: delivery(sent, to, !!o.fyi) };
}

/** Waits for the answer to a message and marks it read, so it is not shown to the chat again. */
export async function waitForReply(registry: RegistryClient, transport: ChannelTransport, me: string,
  ask: Pick<SayResult, "conversationId" | "messageId">, waitMs: number): Promise<string | undefined> {
  const end = Date.now() + waitMs;
  for (;;) {
    const got = await registry.getChannelConversation(ask.conversationId).catch(() => undefined);
    const reply = got?.messages.find((m) => m.replyTo === ask.messageId);
    if (reply) {
      await transport.postChannelAck({
        conversationId: reply.conversationId, messageId: reply.messageId, state: "displayed_to_client",
        actorId: me, actorType: "client", detail: "Read by the waiting command (oab say --wait)",
      }).catch(() => undefined);
      return reply.content;
    }
    const failed = got?.acknowledgements.find((a) => a.messageId === ask.messageId && a.state === "failed");
    if (failed) throw new Error(failed.detail ?? "the message failed");
    if (Date.now() >= end) return undefined;
    await new Promise((r) => setTimeout(r, Math.min(1500, Math.max(0, end - Date.now()))));
  }
}
