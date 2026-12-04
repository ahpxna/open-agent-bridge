import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ChannelStore } from "../registry/channel-store.js";

it("projects exact ChatGPT calls across terminal inbox retention and expires history", () => {
  const dir = mkdtempSync(join(tmpdir(), "chatgpt-staff-"));
  const store = new ChannelStore(join(dir, "test.sqlite"));
  const t = Date.now();
  const hour = 60 * 60_000;
  const peer = "client-chatgpt-test";
  const caller = "cli-gpt-test";
  const conversationId = "gpt-AgentBridge-p09";
  const request = (messageId: string, createdAt: number, taskId?: string, identity = "global", conv = conversationId) =>
    store.createMessage({
      messageId, conversationId: conv, createdAt, fromAgentId: caller, toAgentId: peer,
      kind: "chat", content: "private prompt", expectsResponse: true, identity, taskId,
      meta: { chatgptThread: conv === conversationId ? "AgentBridge p09" : conv },
    });
  const reply = (messageId: string, replyTo: string, createdAt: number, fromAgentId = peer, identity = "global") =>
    store.createMessage({
      messageId, conversationId, createdAt, fromAgentId, toAgentId: caller,
      kind: "chat", content: "private reply", replyTo, identity, expectsResponse: false,
    });
  const ack = (messageId: string, state: "answered" | "failed", timestamp: number) =>
    store.addAck({ conversationId, messageId, state, actorId: peer, actorType: "bridge", timestamp });

  try {
    request("first", t, "old-task");
    expect(store.recentChatGPTStaff("global", t)).toMatchObject([{ thread: "AgentBridge p09", status: "pending" }]);
    reply("wrong-peer", "first", t + 1, "client-chatgpt-other");
    reply("wrong-identity", "first", t + 2, peer, "other");
    reply("wrong-request", "unrelated", t + 3);
    expect(store.recentChatGPTStaff("global", t + 3)[0]?.status).toBe("pending");
    reply("exact", "first", t + 4);
    expect(store.recentChatGPTStaff("global", t + 4)[0]?.status).toBe("done");
    ack("first", "answered", t + 5);
    request("second", t + 6, "new-task");
    expect(store.recentChatGPTStaff("global", t + 6)).toMatchObject([{ messageId: "second", taskId: "new-task", status: "pending" }]);
    ack("second", "failed", t + 7);
    ack("first", "answered", t + 8);
    expect(store.recentChatGPTStaff("global", t + 8)).toMatchObject([{ messageId: "second", status: "failed", taskId: "new-task", lastActivity: t + 8 }]);
    request("other", t + 9, undefined, "other", "gpt-other");
    request("hidden", t + 10, undefined, "global", "gpt-hidden");
    store.suppressConversation("gpt-hidden");
    expect(store.recentChatGPTStaff("global", t + 10)).toHaveLength(1);
    expect(store.recentChatGPTStaff("other", t + 10)).toMatchObject([{ thread: "gpt-other" }]);

    expect(store.deleteTerminalConversationsOlderThan(t + 9, t + hour + 9)).toBe(1);
    expect(store.getConversation(conversationId)).toBeUndefined();
    expect(store.recentChatGPTStaff("global", t + hour + 9)).toMatchObject([{ messageId: "second", status: "failed", lastActivity: t + 8 }]);
    expect(JSON.stringify(store.recentChatGPTStaff("global", t + hour + 9))).not.toContain("private");
    expect(store.recentChatGPTStaff("global", t + 24 * hour + 9)).toEqual([]);
    store.deleteTerminalConversationsOlderThan(t + 23 * hour + 9, t + 24 * hour + 9);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
