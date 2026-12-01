import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ChannelTransport } from "../client/channel-transport.js";
import { RegistryClient } from "../client/registry-client.js";
import { deliverableTarget, shellInbox, shellMessage, shellReply } from "../client/shell-reply.js";
import { RegistryServer } from "../registry/server.js";
import type { RegistryEntry } from "../types/messages.js";

const entry = (agentId: string, projectPath: string, extra: Partial<RegistryEntry> = {}): RegistryEntry => ({
  agentId,
  name: projectPath.split("/").pop() ?? "",
  url: "",
  wsUrl: "",
  port: 0,
  projectPath,
  projectName: projectPath.split("/").pop() ?? "",
  projectType: "node",
  card: { name: "x", description: "", url: "", version: "1", protocolVersion: "0.3.0", capabilities: {}, defaultInputModes: [], defaultOutputModes: [], skills: [] } as unknown as RegistryEntry["card"],
  registeredAt: 1,
  entryType: "client",
  clientInfo: { clientName: "claude-code", clientVersion: "2.1" },
  lastHeartbeat: 1,
  healthy: true,
  ...extra,
});

let dir: string, server: RegistryServer, base: string;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "oab-shell-reply-"));
  server = new RegistryServer(0, { dbPath: join(dir, "registry.sqlite") });
  await server.start();
  // biome-ignore lint/suspicious/noExplicitAny: read the port the OS picked
  base = `http://localhost:${((server as any).httpServer.address() as AddressInfo).port}`;
});
afterEach(async () => {
  await server.stop();
  rmSync(dir, { recursive: true, force: true });
});

const appos = entry("client-claude-appos", "/w/appos", { sessionContext: { provider: "claude", sessionId: "s-appos" } });
const codex = entry("client-codex-mcp-client-x", "/w/appos/.claude/worktrees/tab", {
  clientInfo: { clientName: "codex-mcp-client", clientVersion: "0.162" },
  sessionContext: { provider: "codex", sessionId: "t-codex" },
});
const register = (e: RegistryEntry) => fetch(`${base}/agents`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(e) });
const ask = (messageId: string, toAgentId: string, meta: Record<string, unknown> = {}) =>
  new ChannelTransport({ registryUrl: base }).postChannelMessage({
    conversationId: `conv-${messageId}`, messageId, fromAgentId: codex.agentId, fromAgentName: "tab", toAgentId,
    kind: "chat", content: `Question ${messageId}?`, expectsResponse: true, requiresAck: true, meta,
  });

it("answers a waiting question from the chat's shell with the reply and the answered ack the asker watches for", async () => {
  await register(appos);
  await register(codex);
  await ask("q-1", appos.agentId, { inlineReply: true, targetSessionId: "s-appos" });
  const registry = new RegistryClient(base);

  const inbox = await shellInbox(registry, [appos]);
  expect(inbox).toHaveLength(1);
  expect(inbox[0]).toMatchObject({ expectsResponse: true, message: "Question q-1?", replyWith: { agentId: codex.agentId, conversationId: "conv-q-1", replyTo: "q-1" } });

  const sent = await shellReply(registry, new ChannelTransport({ registryUrl: base }), [appos], { conversationId: "conv-q-1", replyTo: "q-1", message: "Use the cap from config." });
  expect(sent).toMatchObject({ toAgentId: codex.agentId, conversationId: "conv-q-1", replyTo: "q-1" });
  const snapshot = await registry.getChannelConversation("conv-q-1");
  expect(snapshot?.messages.find((m) => m.replyTo === "q-1")).toMatchObject({ fromAgentId: appos.agentId, toAgentId: codex.agentId, content: "Use the cap from config.", expectsResponse: false });
  expect(snapshot?.acknowledgements.some((a) => a.messageId === "q-1" && a.state === "answered" && a.actorId === appos.agentId)).toBe(true);
  expect(await shellInbox(registry, [appos])).toEqual([]);
});

it("refuses to answer a message sent to another chat and sends nothing", async () => {
  await register(appos);
  await register(codex);
  await ask("q-2", "client-claude-other", { targetSessionId: "s-other" });
  const registry = new RegistryClient(base);
  expect(await shellInbox(registry, [appos])).toEqual([]);
  await expect(shellReply(registry, new ChannelTransport({ registryUrl: base }), [appos], { conversationId: "conv-q-2", replyTo: "q-2", message: "no" })).rejects.toThrow("not to this chat");
  expect((await registry.getChannelConversation("conv-q-2"))?.messages).toHaveLength(1);
});

it("reaches a Codex inner client with no chat session through its project's bridge, and anything else directly", async () => {
  const inner = entry("client-codex-mcp-client-y", "/w/p", { clientInfo: { clientName: "codex-mcp-client", clientVersion: "0.1" } });
  const bridge = entry("client-codex-bridge-y", "/w/p", { clientInfo: { clientName: "codex", clientVersion: "app-server-bridge" } });
  const other = entry("client-codex-bridge-z", "/w/q", { clientInfo: { clientName: "codex", clientVersion: "app-server-bridge" } });
  const list = async () => [other, bridge, inner];
  expect((await deliverableTarget(inner, list)).agentId).toBe(bridge.agentId);
  expect((await deliverableTarget(codex, list)).agentId).toBe(codex.agentId);
  expect((await deliverableTarget(appos, list)).agentId).toBe(appos.agentId);
  expect((await deliverableTarget(inner, async () => { throw new Error("registry down"); })).agentId).toBe(inner.agentId);
});

it("starts a message to the one live chat of a project, and asks for an exact agentId when several match", async () => {
  const tracker = entry("codex-progress-tracker", dir, { clientInfo: { clientName: "codex", clientVersion: "tracker-stand-in" }, sessionContext: { provider: "codex", sessionId: "t-tracker" } });
  await register(appos);
  await register(tracker);
  const registry = new RegistryClient(base), transport = new ChannelTransport({ registryUrl: base });
  const sent = await shellMessage(registry, transport, [appos], { project: join(dir, "."), clientType: "codex", message: "Milestone done." });
  expect(sent).toMatchObject({ toAgentId: tracker.agentId });
  expect((await registry.getChannelConversation(sent.conversationId))?.messages[0]).toMatchObject({
    fromAgentId: appos.agentId, toAgentId: tracker.agentId, content: "Milestone done.", expectsResponse: false, meta: { targetSessionId: "t-tracker" },
  });
  await register(entry("client-claude-second", dir, { sessionContext: { provider: "claude", sessionId: "s-second" } }));
  await expect(shellMessage(registry, transport, [appos], { project: dir, message: "x" })).rejects.toThrow("pass \"to\"");
  await expect(shellMessage(registry, transport, [appos], { project: "/w/nowhere", message: "x" })).rejects.toThrow("No live chat");
  await expect(shellMessage(registry, transport, [appos], { to: "client-missing", message: "x" })).rejects.toThrow("oab list");
  await expect(shellMessage(registry, transport, [appos], { message: "x" })).rejects.toThrow('"to"');
});
