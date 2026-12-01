import { describe, expect, it } from "vitest";
import { ConversationSessionStore } from "../client/conversation-session-store.js";
import type { ChannelAck, ChannelMessage } from "../types/messages.js";

const message = (messageId: string, extra: Partial<ChannelMessage> = {}): ChannelMessage => ({
  conversationId: "conv", messageId, fromAgentId: "codex", toAgentId: "claude", kind: "chat", content: "q", createdAt: 1, ...extra,
});
const ack = (messageId: string, state: ChannelAck["state"], timestamp: number): ChannelAck => ({
  conversationId: "conv", messageId, state, actorId: "x", actorType: "client", timestamp,
});

describe("per-message delivery state", () => {
  it("is not overwritten by the receipt of the reply, which became the conversation's last ack", () => {
    const store = new ConversationSessionStore({ recentMessageTtlMs: 60_000 });
    store.trackMessage(message("question", { expectsResponse: true }));
    store.trackAck(ack("question", "displayed_to_client", 2));
    store.trackAck(ack("question", "answered", 3));
    store.trackAck(ack("reply", "delivered_to_bridge", 4));
    expect(store.getConversation("conv")?.lastAckState).toBe("delivered_to_bridge");
    expect(store.getMessageAckState("conv", "question")).toBe("answered");
    // A late receipt never moves a message backwards.
    store.trackAck(ack("question", "delivered_to_bridge", 5));
    expect(store.getMessageAckState("conv", "question")).toBe("answered");
  });

  it("counts a reply that arrived before its ack as answered, and knows nothing of unseen messages", () => {
    const store = new ConversationSessionStore({ recentMessageTtlMs: 60_000 });
    store.trackMessage(message("question", { expectsResponse: true }));
    store.trackAck(ack("question", "delivered_to_bridge", 2));
    expect(store.getMessageAckState("conv", "question")).toBe("delivered_to_bridge");
    store.trackMessage(message("reply", { fromAgentId: "claude", toAgentId: "codex", replyTo: "question", expectsResponse: false }));
    expect(store.getMessageAckState("conv", "question")).toBe("answered");
    expect(store.getMessageAckState("conv", "other")).toBeUndefined();
  });
});
