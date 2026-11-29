import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { acceptsChatGPT, normalizeChatGPTOptions, profileKey, replyId, readyChatGPTMessages, isChatGPTAuthFailure, chatGPTRetryAt } from "../client/chatgpt-bridge-service.js";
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
    expect(normalizeChatGPTOptions(o).maxParallel).toBeUndefined();
    expect(normalizeChatGPTOptions({...o, maxParallel: 2}).maxParallel).toBe(2);
    expect(profileKey(o)).toBe(profileKey({...o, maxParallel: 2}));
    for (const maxParallel of [0, -1, 1.5, NaN, Infinity]) {
      expect(() => normalizeChatGPTOptions({...o, maxParallel})).toThrow(/positive integer/);
    }
    expect(profileKey(o)).not.toBe(profileKey({...o, identity:"other"}));
    expect(() => normalizeChatGPTOptions({...o,registryUrl:"http://example.com"})).toThrow();
    expect(() => normalizeChatGPTOptions({...o,registryUrl:"http://a:b@localhost:4999"})).toThrow();
  });
});

describe("parallel ask admission", () => {
  const ask = (conversationId: string, messageId: string, createdAt: number): ChannelMessage =>
    ({...m, conversationId, messageId, createdAt});
  const a = ask("a", "a1", 1), a2 = ask("a", "a2", 2);
  const b = ask("b", "b1", 3), c = ask("c", "c1", 4), d = ask("d", "d1", 5);
  const queue = [d, a2, c, b, a];

  it("admits three independent threads in FIFO order regardless of registry order", () => {
    expect(readyChatGPTMessages(queue, new Set(), Infinity, new Map())).toEqual([a, b, c, d]);
    expect(readyChatGPTMessages(queue, new Set(), 3, new Map())).toEqual([a, b, c]);
    expect(readyChatGPTMessages(queue, new Set(["a", "b", "c"]), 0, new Map())).toEqual([]);
    expect(readyChatGPTMessages(queue, new Set(["a", "c"]), 1, new Map())).toEqual([b]);
    expect(readyChatGPTMessages([d, a2], new Set(["a"]), 1, new Map())).toEqual([d]);
    expect(readyChatGPTMessages([d, a2], new Set(), 1, new Map())).toEqual([a2]);
  });
  it("backs off 1/2/4/8/15 minutes and clamps retries to 45 minutes", () => {
    const start = 1000;
    let now = start;
    for (const [attempt, minutes] of [1, 2, 4, 8, 15, 15].entries()) {
      const next = chatGPTRetryAt(start, attempt, now);
      expect(next).toBe(Math.min(start + 45 * 60_000, now + minutes * 60_000));
      now = next;
    }
    expect(now).toBe(start + 45 * 60_000);
  });
  it("never skips an unresolved head of a thread to send a later turn", () => {
    expect(readyChatGPTMessages(queue, new Set(), 3, new Map([["a1", 100]]), 50)).toEqual([b, c, d]);
    expect(readyChatGPTMessages(queue, new Set(), 3, new Map([["a1", 100]]), 100)).toEqual([a, b, c]);
  });
  it("stops on auth failures, not on a standalone profile ownership conflict", () => {
    for (const kind of ["login_required", "challenge"]) expect(isChatGPTAuthFailure(kind)).toBe(true);
    for (const kind of ["profile_busy", "worker_error", "conversation_full", undefined]) {
      expect(isChatGPTAuthFailure(kind)).toBe(false);
    }
  });
});

// Runs the actual shipped Python worker contract suite without opening a browser.
it("passes the Python worker contracts", () => {
  const p = spawnSync("python3", ["-m", "unittest", "discover", "-s", "drivers/chatgpt", "-p", "test_*.py"], { encoding: "utf8" });
  expect(p.error).toBeUndefined();
  expect(p.status, p.stdout + p.stderr).toBe(0);
});
