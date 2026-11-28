import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { acceptsChatGPT, normalizeChatGPTOptions, profileKey, replyId } from "../client/chatgpt-bridge-service.js";
import type { ChannelMessage } from "../types/messages.js";
const m: ChannelMessage = { conversationId: "c", messageId: "m", fromAgentId: "codex",
  toAgentId: "chatgpt", identity: "private", kind: "chat", content: "review",
  createdAt: 1, expectsResponse: true };
describe("ChatGPT background provider", () => {
  it("accepts only explicitly targeted, same-identity requests", () => {
    expect(acceptsChatGPT(m, "chatgpt", "private")).toBe(true);
    for (const bad of [{toAgentId: undefined}, {identity: "other"}, {fromAgentId: "chatgpt"},
      {expectsResponse: false}, {expiresAt: 1}, {kind: "task_result" as const}]) {
      expect(acceptsChatGPT({...m,...bad}, "chatgpt", "private", 2)).toBe(false);
    }
  });
  it("keeps retry reply ID stable and isolates different conversations", () => {
    expect(replyId("chatgpt",m)).toBe(replyId("chatgpt", {...m}));
    expect(replyId("chatgpt",m)).not.toBe(replyId("chatgpt", {...m,conversationId:"other"}));
  });
  it("rejects remote or credentialed registry endpoints", () => {
    const o = {projectPath:process.cwd(), identity:"private", registryUrl:"http://localhost:4999"};
    expect(normalizeChatGPTOptions(o).registryUrl).toBe("http://localhost:4999");
    expect(profileKey(o)).not.toBe(profileKey({...o, identity:"other"}));
    expect(() => normalizeChatGPTOptions({...o,registryUrl:"http://example.com"})).toThrow();
    expect(() => normalizeChatGPTOptions({...o,registryUrl:"http://a:b@localhost:4999"})).toThrow();
  });
});

// Runs the actual shipped Python worker contract suite without opening a browser.
it("passes the Python worker contracts", () => {
  const p = spawnSync("python3", ["-m", "unittest", "discover", "-s", "drivers/chatgpt", "-p", "test_*.py"], { encoding: "utf8" });
  expect(p.error).toBeUndefined();
  expect(p.status, p.stdout + p.stderr).toBe(0);
});
