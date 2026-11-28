import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ChannelTransport } from "../client/channel-transport.js";
import { McpAgentBridge } from "../mcp/adapter.js";
import { RegistryServer } from "../registry/server.js";
import type { AgentRegistration, ChannelMessage } from "../types/messages.js";

let dir: string, server: RegistryServer, base: string, bridge: McpAgentBridge;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "oab-inbox-scope-"));
  server = new RegistryServer(0, { dbPath: join(dir, "registry.sqlite") });
  await server.start();
  // biome-ignore lint/suspicious/noExplicitAny: read the port the OS picked
  base = `http://localhost:${((server as any).httpServer.address() as AddressInfo).port}`;
});
afterEach(async () => {
  // biome-ignore lint/suspicious/noExplicitAny: stop the runtime's heartbeat and socket
  await (bridge as any)?.channelRuntime.deactivateClient().catch(() => {});
  await server.stop();
  rmSync(dir, { recursive: true, force: true });
});

const me = "client-claude-code-me";
const post = (conversationId: string, fromAgentId: string, toAgentId: string) =>
  new ChannelTransport({ registryUrl: base }).postChannelMessage({
    conversationId, messageId: `${conversationId}-m1`, fromAgentId, fromAgentName: fromAgentId, toAgentId,
    kind: "chat", content: `Question in ${conversationId}?`, expectsResponse: true, requiresAck: true,
  });

it("shows only this chat's own threads in channel_inbox, not other chats' threads the registry also holds", async () => {
  await post("conv-to-me", "client-claude-code-other", me);
  await post("conv-from-me", me, "client-claude-code-other");
  await post("conv-foreign", "client-claude-code-other", "gemini-web-argon");

  bridge = new McpAgentBridge({ registryUrl: base, auto: false, projectPath: dir, identity: "global" });
  const registration: AgentRegistration = {
    agentId: me, name: "me", url: "", wsUrl: "", port: 0, projectPath: dir, projectName: "me", projectType: "node",
    registeredAt: Date.now(), entryType: "client", identity: "global",
    clientInfo: { clientName: "claude-code", clientVersion: "2.1" }, sessionContext: { provider: "claude", sessionId: "s-me" },
    card: { name: "me", description: "", url: "", version: "1", protocolVersion: "0.3.0", capabilities: {}, defaultInputModes: [], defaultOutputModes: [], skills: [] } as unknown as AgentRegistration["card"],
  };
  // biome-ignore lint/suspicious/noExplicitAny: prime the adapter's registration as the chat-wake test does
  const b = bridge as any;
  b.clientAgentId = me;
  b.resolvedProjectPath = dir;
  b.clientRegistration = registration;
  b.channelRuntime.currentAgentId = me;
  b.channelRuntime.activeRegistration = registration;
  await b.channelTransport.registerClient(registration);

  await b.syncRegistryToLocalStore();
  const synced = b.conversationService.listPendingSnapshots().map((s: { conversation: { conversationId: string } }) => s.conversation.conversationId);
  expect(synced.sort()).toEqual(["conv-from-me", "conv-to-me"]);

  // A foreign thread that reached the local store some other way still stays out of the inbox.
  const stray: ChannelMessage = {
    conversationId: "conv-stray", messageId: "conv-stray-m1", fromAgentId: "client-claude-code-other", toAgentId: "gemini-web-argon",
    kind: "chat", content: "Not for me", expectsResponse: true, createdAt: Date.now(),
  };
  b.channelRuntime.seedFromSnapshot([stray]);
  b.registerConversationManagementTools();
  const result = await b.server._registeredTools.channel_inbox.handler({ pendingOnly: true }, { _meta: {} });
  const text = result.content[0].text as string;
  expect(text).toContain("conv-to-me");
  expect(text).toContain("conv-from-me");
  expect(text).not.toContain("conv-foreign");
  expect(text).not.toContain("conv-stray");
});
