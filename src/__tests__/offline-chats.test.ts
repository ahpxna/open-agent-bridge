import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { RegistryClient } from "../client/registry-client.js";
import { worktreeOrigin } from "../gemini-web/session-router.js";
import { buildStableClientAgentId, formatOfflineChats, matchProjectSelector, selectClientSession } from "../mcp/adapter.js";
import { ClientDirectory } from "../registry/client-directory.js";
import { RegistryServer } from "../registry/server.js";
import type { ChannelConversationSnapshot, ChannelMessage, OfflineClient, RegistryEntry } from "../types/messages.js";

const realFetch = globalThis.fetch;
let nextVirtualPort = 49100;

async function startRegistryWithSandboxFallback(server: RegistryServer): Promise<{ base: string; cleanup: () => void }> {
  try {
    await server.start();
    // biome-ignore lint/suspicious/noExplicitAny: read the port the OS picked
    const port = ((server as any).httpServer.address() as AddressInfo).port;
    return { base: `http://localhost:${port}`, cleanup: () => {} };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "EPERM") throw err;
    const port = ++nextVirtualPort;
    const base = `http://localhost:${port}`;
    // biome-ignore lint/suspicious/noExplicitAny: access express app for sandbox in-process dispatch
    const app = (server as any).app as (req: any, res: any) => void;
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (!urlStr.startsWith(base)) return prevFetch(input, init);
      const parsed = new URL(urlStr);
      const { Readable } = await import("node:stream");
      const bodyText = typeof init?.body === "string" ? init.body : undefined;
      const bodyBuf = bodyText !== undefined ? Buffer.from(bodyText, "utf8") : undefined;
      const rawHeaders: Record<string, string> = { host: `localhost:${port}` };
      if (init?.headers) {
        const h = new Headers(init.headers);
        h.forEach((v, k) => {
          rawHeaders[k.toLowerCase()] = v;
        });
      }
      if (bodyBuf !== undefined) {
        rawHeaders["content-length"] = String(bodyBuf.byteLength);
      }
      const req = Object.assign(Readable.from(bodyBuf ? [bodyBuf] : []), {
        method: (init?.method ?? "GET").toUpperCase(),
        url: `${parsed.pathname}${parsed.search}`,
        originalUrl: `${parsed.pathname}${parsed.search}`,
        headers: rawHeaders,
        socket: { remoteAddress: "127.0.0.1", localPort: port },
        connection: { remoteAddress: "127.0.0.1", localPort: port },
        get(name: string) {
          return rawHeaders[name.toLowerCase()];
        },
        header(name: string) {
          return rawHeaders[name.toLowerCase()];
        },
      });
      return await new Promise<Response>((resolve) => {
        const resHeaders: Record<string, string> = {};
        const chunks: Buffer[] = [];
        const res = {
          statusCode: 200,
          writable: true,
          headersSent: false,
          setHeader(k: string, v: string | number | readonly string[]) {
            resHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v);
            return this;
          },
          getHeader(k: string) {
            return resHeaders[k.toLowerCase()];
          },
          getHeaders() {
            return { ...resHeaders };
          },
          removeHeader(k: string) {
            delete resHeaders[k.toLowerCase()];
          },
          status(code: number) {
            this.statusCode = code;
            return this;
          },
          write(chunk: unknown) {
            if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
            return true;
          },
          end(chunk?: unknown) {
            if (chunk && typeof chunk !== "function") {
              chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
            }
            this.headersSent = true;
            resolve(
              new Response(Buffer.concat(chunks), {
                status: this.statusCode,
                headers: resHeaders,
              }),
            );
            return this;
          },
          json(payload: unknown) {
            this.setHeader("content-type", "application/json; charset=utf-8");
            return this.end(JSON.stringify(payload));
          },
          send(payload: unknown) {
            if (typeof payload === "object" && payload !== null && !Buffer.isBuffer(payload)) {
              return this.json(payload);
            }
            return this.end(payload !== undefined ? String(payload) : undefined);
          },
        };
        app(req, res);
      });
    }) as typeof fetch;
    return {
      base,
      cleanup: () => {
        globalThis.fetch = realFetch;
      },
    };
  }
}

const chat = (agentId: string, projectPath: string, extra: Partial<RegistryEntry> = {}): RegistryEntry => ({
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
const offline = (entry: RegistryEntry, lastSeen = 1): OfflineClient => ({ ...entry, lastHeartbeat: lastSeen, healthy: false, offline: true });

describe("ClientDirectory", () => {
  let dir: string;
  let directory: ClientDirectory;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "oab-directory-"));
    directory = new ClientDirectory(join(dir, "registry.sqlite"));
  });
  afterEach(() => {
    directory.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("lists recorded chats that are not live, most recently seen first", () => {
    directory.record(chat("client-claude-code-a", "/w/appos"), 100);
    directory.record(chat("client-claude-code-b", "/w/bridge"), 200);
    expect(directory.offline(new Set()).map((c) => c.agentId)).toEqual(["client-claude-code-b", "client-claude-code-a"]);
    const [only] = directory.offline(new Set(["client-claude-code-b"]));
    expect(only).toMatchObject({ agentId: "client-claude-code-a", offline: true, healthy: false, lastHeartbeat: 100 });
  });

  it("keeps out the dashboard, bridge daemons and skilled agents", () => {
    directory.record(chat("client-dashboard-ui", "/w/x"));
    directory.record(chat("client-codex-bridge-1", "/w/x", { clientInfo: { clientName: "codex", clientVersion: "app-server-bridge" } }));
    directory.record(chat("agent-1", "/w/x", { entryType: "agent" }));
    directory.record(chat("client-codex-mcp-client-1", "/w/x", { clientInfo: { clientName: "codex-mcp-client", clientVersion: "0.170" } }));
    expect(directory.offline(new Set()).map((c) => c.agentId)).toEqual(["client-codex-mcp-client-1"]);
  });

  it("filters by identity and lists a chat that moved folders once", () => {
    const session = { provider: "claude" as const, sessionId: "11111111-1111-4111-8111-111111111111", title: "AppOS" };
    directory.record(chat("client-claude-code-old", "/w/appos", { sessionContext: session }), 100);
    directory.record(chat("client-claude-code-new", "/w/appos/.claude/worktrees/x", { sessionContext: session }), 200);
    directory.record(chat("client-claude-code-team", "/w/other", { identity: "team" }), 300);
    expect(directory.offline(new Set(), "global").map((c) => c.agentId)).toEqual(["client-claude-code-new"]);
    expect(directory.offline(new Set(), "team").map((c) => c.agentId)).toEqual(["client-claude-code-team"]);
  });

  it("delivers verified Claude reconnects once without claiming an unknown explicit target", () => {
    const session = { provider: "claude" as const, sessionId: "11111111-1111-4111-8111-111111111111" };
    const sessionKey = `claude:${session.sessionId}`;
    const oldId = "client-claude-code-old";
    const newId = "client-claude-code-new";
    directory.record(chat(oldId, "/w/appos", { sessionContext: session }), 100);
    directory.enqueueOfflineMessage({ messageId: "known", conversationId: "conv", toAgentId: oldId, sessionKey, createdAt: 101 });
    directory.enqueueOfflineMessage({ messageId: "unknown", conversationId: "conv", toAgentId: "unknown-target", sessionKey, createdAt: 102 });
    directory.record(chat(newId, "/w/appos/moved", { sessionContext: session }), 200);
    expect(directory.offline(new Set(), "global").map(c => c.agentId)).toEqual([newId]);
    const claim = { agentId: newId, ...session, identity: "global" };
    expect(directory.claimOfflineMessages(claim).map(r => r.messageId)).toEqual(["known"]);
    expect(directory.claimOfflineMessages(claim)).toEqual([]);
    expect(directory.isQueuedOffline("unknown")).toBe(true);
  });

  it("notes the last time a chat was seen, at most every ten minutes unless forced, and forgets old chats", () => {
    directory.record(chat("client-claude-code-a", "/w/a"), 0);
    directory.touch("client-claude-code-a", 60_000);
    expect(directory.offline(new Set())[0]?.lastHeartbeat).toBe(0);
    directory.touch("client-claude-code-a", 61_000, true);
    expect(directory.offline(new Set())[0]?.lastHeartbeat).toBe(61_000);
    directory.touch("client-claude-code-a", 61_000 + 10 * 60_000);
    expect(directory.offline(new Set())[0]?.lastHeartbeat).toBe(661_000);
    expect(directory.prune(700_000)).toBe(1);
    expect(directory.offline(new Set())).toEqual([]);
  });

  it("preserves pending bindings and only prunes queue rows with expired channel evidence", () => {
    const db = new DatabaseSync(join(dir, "registry.sqlite"));
    try {
      db.exec(`
        CREATE TABLE channel_messages (
          message_id TEXT PRIMARY KEY,
          conversation_id TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          payload_json TEXT NOT NULL
        )
      `);
      const insertMessage = db.prepare(
        "INSERT INTO channel_messages (message_id, conversation_id, created_at, payload_json) VALUES (?, ?, ?, ?)",
      );
      const now = Date.now();
      const retentionCutoff = now - 30 * 24 * 60 * 60_000;
      const session = {
        provider: "codex" as const,
        sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        codexTwin: "desktop" as const,
        codexHome: "/tmp/codex-desktop",
      };
      const valid = chat("client-codex-valid", "/w/valid", {
        clientInfo: {clientName: "codex-mcp-client", clientVersion: "1"},
        sessionContext: session,
      });
      const expired = chat("client-codex-expired", "/w/expired", {
        clientInfo: {clientName: "codex-mcp-client", clientVersion: "1"},
        sessionContext: {...session, sessionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"},
      });
      const stale = chat("client-codex-stale", "/w/stale", {
        clientInfo: {clientName: "codex-mcp-client", clientVersion: "1"},
        sessionContext: {...session, sessionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc"},
      });
      const orphan = chat("client-codex-orphan", "/w/orphan", {
        clientInfo: {clientName: "codex-mcp-client", clientVersion: "1"},
        sessionContext: {...session, sessionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd"},
      });
      const agedOrphan = chat("client-codex-aged-orphan", "/w/aged-orphan", {
        clientInfo: {clientName: "codex-mcp-client", clientVersion: "1"},
        sessionContext: {...session, sessionId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"},
      });
      const insert = (messageId: string, conversationId: string, createdAt: number, expiresAt?: number) => {
        const payload = {messageId, conversationId, createdAt, expiresAt};
        insertMessage.run(messageId, conversationId, createdAt, JSON.stringify(payload));
      };

      directory.record(valid, 0);
      insert("msg-valid", "conv-valid", now - 1_000, now + 60_000);
      directory.enqueueOfflineMessage({messageId: "msg-valid", conversationId: "conv-valid", toAgentId: valid.agentId, createdAt: now - 1_000});

      directory.record(expired, 0);
      insert("msg-expired", "conv-expired", now - 1_000, now - 1);
      directory.enqueueOfflineMessage({messageId: "msg-expired", conversationId: "conv-expired", toAgentId: expired.agentId, createdAt: now - 1_000});

      directory.record(stale, 0);
      insert("msg-stale", "conv-stale", retentionCutoff - 1_000);
      directory.enqueueOfflineMessage({messageId: "msg-stale", conversationId: "conv-stale", toAgentId: stale.agentId, createdAt: retentionCutoff - 1_000});

      directory.record(orphan, 0);
      directory.enqueueOfflineMessage({messageId: "msg-orphan", conversationId: "conv-orphan", toAgentId: orphan.agentId, createdAt: now - 1_000});
      directory.record(agedOrphan, 0);
      insert("msg-aged-orphan-conversation-activity", "conv-aged-orphan", now - 1_000);
      directory.enqueueOfflineMessage({messageId: "msg-aged-orphan", conversationId: "conv-aged-orphan", toAgentId: agedOrphan.agentId, createdAt: retentionCutoff - 1_000});

      insert("msg-terminal", "conv-terminal", now - 2_000);
      directory.enqueueOfflineMessage({messageId: "msg-terminal", conversationId: "conv-terminal", toAgentId: orphan.agentId, createdAt: now - 2_000});
      directory.enqueueOfflineMessage({messageId: "msg-terminal-orphan", conversationId: "conv-terminal", toAgentId: orphan.agentId, createdAt: now - 2_000});
      expect(directory.pruneOfflineMessagesForConversations(["conv-terminal"])).toBe(1);
      expect(directory.isQueuedOffline("msg-terminal")).toBe(false);
      expect(directory.isQueuedOffline("msg-terminal-orphan")).toBe(true);

      expect(directory.prune(retentionCutoff, retentionCutoff)).toBe(3);
      expect(directory.isQueuedOffline("msg-valid")).toBe(true);
      expect(directory.isQueuedOffline("msg-expired")).toBe(false);
      expect(directory.isQueuedOffline("msg-stale")).toBe(false);
      // Recent missing channel rows remain held; aged missing messages expire even in active conversations.
      expect(directory.isQueuedOffline("msg-orphan")).toBe(true);
      expect(directory.isQueuedOffline("msg-aged-orphan")).toBe(false);
      expect(directory.findOfflineById(valid.agentId)).toBeDefined();
      expect(directory.findOfflineById(expired.agentId)).toBeUndefined();
      expect(directory.findOfflineById(stale.agentId)).toBeUndefined();
      expect(directory.findOfflineById(orphan.agentId)).toBeDefined();
      expect(directory.findOfflineById(agedOrphan.agentId)).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it("merges discovered never-registered chats with known_clients without duplicating known or live sessions", () => {
    const claudeRoot = join(dir, ".claude", "projects", "slug");
    const codexRoot = join(dir, ".codex");
    const rolloutDir = join(codexRoot, "sessions", "2026", "10", "23");
    mkdirSync(claudeRoot, { recursive: true });
    mkdirSync(rolloutDir, { recursive: true });

    const sClaudeKnown = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const sClaudeDiscovered = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const sCodexLive = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const sCodexDiscovered = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const nowIso = new Date().toISOString();

    for (const [id, cwd, title] of [
      [sClaudeKnown, "/w/known", "Known Claude Title"],
      [sClaudeDiscovered, "/w/disc-claude", "Never Registered Claude"],
    ] as const) {
      writeFileSync(
        join(claudeRoot, `${id}.jsonl`),
        [
          JSON.stringify({ sessionId: id, cwd, timestamp: nowIso }),
          JSON.stringify({ type: "custom-title", customTitle: title }),
        ].join("\n") + "\n",
      );
    }

    writeFileSync(
      join(codexRoot, "session_index.jsonl"),
      [
        JSON.stringify({ id: sCodexLive, thread_name: "Live Codex", updated_at: nowIso }),
        JSON.stringify({ id: sCodexDiscovered, thread_name: "Never Registered Codex", updated_at: nowIso }),
      ].join("\n") + "\n",
    );
    for (const [id, cwd] of [
      [sCodexLive, "/w/live-codex"],
      [sCodexDiscovered, "/w/disc-codex"],
    ] as const) {
      writeFileSync(
        join(rolloutDir, `rollout-2026-10-23-${id}.jsonl`),
        JSON.stringify({ timestamp: nowIso, type: "session_meta", payload: { id, cwd } }) + "\n",
      );
    }

    const knownAgentId = buildStableClientAgentId("claude-code", "/w/known", "global", sClaudeKnown);
    directory.record(
      chat(knownAgentId, "/w/known", {
        sessionContext: { provider: "claude", sessionId: sClaudeKnown },
      }),
      Date.now(),
    );

    const list = directory.offline(new Set(), "global", new Set([`codex:${sCodexLive}`]));
    const sessionIds = list.map((c) => c.sessionContext?.sessionId);
    expect(sessionIds).toContain(sClaudeKnown);
    expect(sessionIds).toContain(sClaudeDiscovered);
    expect(sessionIds).toContain(sCodexDiscovered);
    expect(sessionIds).not.toContain(sCodexLive);
    expect(sessionIds.filter((id) => id === sClaudeKnown)).toHaveLength(1);
  });
});

describe("registry /clients/offline and durable offline delivery", () => {
  let dir: string;
  let server: RegistryServer;
  let base: string;
  let cleanupFetch = () => {};
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "oab-registry-"));
    server = new RegistryServer(0, { dbPath: join(dir, "registry.sqlite") });
    const started = await startRegistryWithSandboxFallback(server);
    base = started.base;
    cleanupFetch = started.cleanup;
  });
  afterEach(async () => {
    cleanupFetch();
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  it("lists a chat after it disconnects and drops it when it registers again", async () => {
    const entry = chat("client-claude-code-a", "/w/appos");
    const offlineIds = async () => ((await (await fetch(`${base}/clients/offline?identity=global`)).json()) as OfflineClient[]).map((c) => c.agentId);
    await fetch(`${base}/agents`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(entry) });
    expect(await offlineIds()).toEqual([]);
    await fetch(`${base}/agents/${entry.agentId}`, { method: "DELETE" });
    expect(await offlineIds()).toEqual(["client-claude-code-a"]);
    await fetch(`${base}/agents`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(entry) });
    expect(await offlineIds()).toEqual([]);
  });

  it("queues messages with queued-offline ACK across registry restarts and delivers them once in order on registration or hook report", async () => {
    const claudeDir = join(dir, ".claude", "projects", "slug");
    mkdirSync(claudeDir, { recursive: true });
    const sessionId = "99999999-9999-4999-8999-999999999999";
    const nowIso = new Date().toISOString();
    writeFileSync(
      join(claudeDir, `${sessionId}.jsonl`),
      [
        JSON.stringify({ sessionId, cwd: "/w/appos", gitBranch: "main", timestamp: nowIso }),
        JSON.stringify({ type: "custom-title", customTitle: "Offline Target Chat" }),
      ].join("\n") + "\n",
    );

    const client = new RegistryClient(base);
    const offlineList = await client.listOfflineClients("global");
    const discovered = offlineList.find((c) => c.sessionContext?.sessionId === sessionId);
    expect(discovered).toBeDefined();
    expect(discovered?.offline).toBe(true);

    const convId = "conv-offline-durable-1";
    const postMsg = async (messageId: string, content: string, createdAt: number) => {
      const res = await fetch(`${base}/channel/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          conversationId: convId,
          messageId,
          fromAgentId: "client-sender-1",
          toAgentId: discovered!.agentId,
          kind: "chat",
          content,
          createdAt,
          expectsResponse: true,
          requiresAck: true,
        }),
      });
      return (await res.json()) as ChannelMessage & { deliveryState?: string };
    };

    const m1 = await postMsg("msg-1", "First queued message", 1000);
    const m2 = await postMsg("msg-2", "Second queued message", 2000);
    expect(m1.deliveryState).toBe("queued-offline");
    expect(m2.deliveryState).toBe("queued-offline");

    // Restart registry on the same SQLite DB and verify messages remain queued-offline
    cleanupFetch();
    await server.stop();
    server = new RegistryServer(0, { dbPath: join(dir, "registry.sqlite") });
    let restarted = await startRegistryWithSandboxFallback(server);
    base = restarted.base;
    cleanupFetch = restarted.cleanup;
    const restartedClient = new RegistryClient(base);

    const snapBefore = (await restartedClient.getChannelConversation(convId)) as ChannelConversationSnapshot;
    expect(snapBefore.messages.map((m) => m.messageId)).toEqual(["msg-1", "msg-2"]);
    expect(snapBefore.acknowledgements.map((a) => a.state)).toEqual(["queued-offline", "queued-offline"]);

    // SessionStart hook reports in -> msg-1 and msg-2 arrive once, in order, inside ONE digest turn;
    // the newer question from the same sender supersedes the older one.
    const hookRes = await restartedClient.reportSessionHook({
      provider: "claude",
      sessionId,
      hookEventName: "SessionStart",
    });
    expect(hookRes.delivered).toHaveLength(1);
    const digest = hookRes.delivered[0]!.content;
    expect(digest.indexOf("First queued message")).toBeGreaterThan(-1);
    expect(digest.indexOf("First queued message")).toBeLessThan(digest.indexOf("Second queued message"));
    expect(digest).toContain('replyTo="msg-2"');

    const snapAfter = (await restartedClient.getChannelConversation(convId)) as ChannelConversationSnapshot;
    const latestAcks = ["msg-1", "msg-2"].map(
      (id) => snapAfter.acknowledgements.filter((a) => a.messageId === id).at(-1)?.state,
    );
    expect(latestAcks).toEqual(["failed", "displayed_to_client"]);

    // Restart registry a second time and verify neither hook nor agent.registered delivers a second time
    cleanupFetch();
    await server.stop();
    server = new RegistryServer(0, { dbPath: join(dir, "registry.sqlite") });
    restarted = await startRegistryWithSandboxFallback(server);
    base = restarted.base;
    cleanupFetch = restarted.cleanup;
    const finalClient = new RegistryClient(base);

    const secondHook = await finalClient.reportSessionHook({
      provider: "claude",
      sessionId,
      hookEventName: "UserPromptSubmit",
    });
    expect(secondHook.delivered).toEqual([]);

    const regEntry = chat(discovered!.agentId, "/w/appos", {
      sessionContext: { provider: "claude", sessionId, title: "Offline Target Chat" },
    });
    await fetch(`${base}/agents`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(regEntry),
    });

    const snapFinal = (await finalClient.getChannelConversation(convId)) as ChannelConversationSnapshot;
    expect(snapFinal.acknowledgements.map((a) => a.state).filter((s) => s === "failed" || s === "displayed_to_client")).toEqual(["failed", "displayed_to_client"]);
  });

  it("keeps the queue when a chat registers and delivers it once when the chat's socket identifies", async (ctx) => {
    // biome-ignore lint/suspicious/noExplicitAny: a sandbox without sockets runs the registry in-process only
    if (!(server as any).httpServer?.listening) ctx.skip();
    const claudeDir = join(dir, ".claude", "projects", "slug");
    mkdirSync(claudeDir, { recursive: true });
    const sessionId = "88888888-8888-4888-8888-888888888888";
    writeFileSync(join(claudeDir, `${sessionId}.jsonl`), `${JSON.stringify({ sessionId, cwd: "/w/appos", timestamp: new Date().toISOString() })}\n`);
    const client = new RegistryClient(base);
    const target = (await client.listOfflineClients("global")).find((c) => c.sessionContext?.sessionId === sessionId);
    expect(target).toBeDefined();

    const convId = "conv-offline-ws-1";
    await fetch(`${base}/channel/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ conversationId: convId, messageId: "msg-ws-1", fromAgentId: "client-sender-1", toAgentId: target!.agentId, kind: "chat", content: "Queued for the socket", createdAt: 1000, expectsResponse: false, requiresAck: true }),
    });
    const ackStates = async () => ((await client.getChannelConversation(convId)) as ChannelConversationSnapshot).acknowledgements.map((a) => a.state);

    await fetch(`${base}/agents`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(chat(target!.agentId, "/w/appos", { sessionContext: { provider: "claude", sessionId } })),
    });
    expect(await ackStates()).toEqual(["queued-offline"]);

    const received = new Set<string>();
    const identify = async () => {
      const ws = new WebSocket(`${base.replace("http://", "ws://")}/ws`);
      let identified: () => void = () => {};
      const isIdentified = new Promise<void>((resolve) => { identified = resolve; });
      ws.on("message", (raw) => {
        const event = JSON.parse(String(raw)) as { type?: string; data?: ChannelMessage };
        if (event.type === "identified") identified();
        if (event.type === "channel.message" && event.data?.toAgentId === target!.agentId) received.add(event.data.messageId);
      });
      await new Promise((resolve) => ws.once("open", resolve));
      ws.send(JSON.stringify({ type: "identify", agentId: target!.agentId }));
      await isIdentified;
      return ws;
    };
    const first = await identify();
    await vi.waitFor(() => expect([...received]).toEqual(["msg-ws-1"]));
    expect(await ackStates()).toEqual(["queued-offline", "delivered_to_bridge"]);
    first.close();

    const second = await identify();
    await fetch(`${base}/agents`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(chat(target!.agentId, "/w/appos", { sessionContext: { provider: "claude", sessionId } })),
    });
    expect(await ackStates()).toEqual(["queued-offline", "delivered_to_bridge"]);
    second.close();
  });

  it("does not trigger a wake unless wakeIfOffline=true is explicitly passed", async () => {
    const claudeDir = join(dir, ".claude", "projects", "slug");
    mkdirSync(claudeDir, { recursive: true });
    const sessionId = "77777777-7777-4777-8777-777777777777";
    const oldTime = Date.now() - 10 * 60_000;
    writeFileSync(
      join(claudeDir, `${sessionId}.jsonl`),
      `${JSON.stringify({ sessionId, cwd: "/w/appos", timestamp: new Date(oldTime).toISOString() })}\n`,
    );

    const client = new RegistryClient(base);
    const target = (await client.listOfflineClients("global")).find((c) => c.sessionContext?.sessionId === sessionId);
    expect(target).toBeDefined();

    const res = await fetch(`${base}/channel/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        conversationId: "conv-no-wake-default",
        messageId: "msg-no-wake-1",
        fromAgentId: "client-sender-1",
        toAgentId: target!.agentId,
        kind: "chat",
        content: "Stay queued without waking",
        createdAt: Date.now(),
        expectsResponse: true,
        requiresAck: true,
      }),
    });
    const body = (await res.json()) as ChannelMessage;
    expect(body.deliveryState).toBe("queued-offline");
    expect(body.wake).toBeUndefined();
    expect(await client.listWakeRuns()).toEqual([]);
  });
});

describe("selectClientSession", () => {
  const live = chat("client-claude-code-live", "/w/bridge");
  const codex = chat("client-codex-mcp-client-1", "/w/appos", { clientInfo: { clientName: "codex-mcp-client", clientVersion: "0.170" } });
  const appos1 = offline(chat("client-claude-code-appos1", "/w/appos", { sessionContext: { provider: "claude", sessionId: "s1", title: "Fix docgen" } }), Date.UTC(2026, 9, 22));
  const appos2 = offline(chat("client-claude-code-appos2", "/w/appos"), Date.UTC(2026, 9, 21));

  it("prefers a connected session and requires an explicit clientId for an offline chat", () => {
    expect(selectClientSession([live], [appos1], { project: "bridge" })).toBe(live);
    expect(() => selectClientSession([live], [appos1], { project: "/w/appos" })).toThrow(
      /1 offline chat does\. Choose one by clientId/,
    );
    expect(selectClientSession([live], [appos1], { clientId: appos1.agentId })).toBe(appos1);
  });

  it("prefers a connected session of the requested project and requires clientId when only an offline chat matches the requested type", () => {
    expect(() => selectClientSession([codex], [appos1], { project: "appos", clientType: "claude-code" })).toThrow(
      /1 offline chat does\. Choose one by clientId/,
    );
    expect(selectClientSession([codex], [appos1], { clientId: appos1.agentId })).toBe(appos1);
    expect(selectClientSession([codex], [appos1], { project: "appos" })).toBe(codex);
  });

  it("never guesses between offline chats and lists them instead", () => {
    expect(() => selectClientSession([], [appos1, appos2], { project: "appos" })).toThrow(
      /2 offline chats do\. Choose one by clientId[\s\S]*client-claude-code-appos1 {2}\[Claude Code\] "Fix docgen" — \/w\/appos, last seen 2026-10-22T00:00:00\.000Z\n {2}client-claude-code-appos2/,
    );
  });

  it("keeps the earlier errors when nothing matches", () => {
    expect(() => selectClientSession([live], [], { project: "nowhere" })).toThrow('No client session found for project "nowhere"');
    expect(() => selectClientSession([live], [], { project: "bridge", clientType: "codex" })).toThrow("Project selector matched 0 sessions");
    expect(() => selectClientSession([live], [], { clientId: "client-x" })).toThrow('Exact client session "client-x" is unavailable');
    expect(() => selectClientSession([live, chat("client-claude-code-2", "/w/bridge")], [], { project: "bridge" })).toThrow("matched 2 sessions");
  });

  it("formats the offline list with titles, sessions, worktrees and a cap", () => {
    const tree = offline(chat("client-claude-code-tree", "/w/appos/.claude/worktrees/x", { originPath: "/w/appos" }), 0);
    const text = formatOfflineChats([appos1, tree], 1);
    expect(text).toContain("Session: claude:s1");
    expect(text).toContain('Chat:    "Fix docgen" — /w/appos, last seen 2026-10-22T00:00:00.000Z');
    expect(text).toContain("…and 1 older offline chat(s)");
    expect(formatOfflineChats([tree])).toContain("Worktree of: /w/appos");
    expect(formatOfflineChats([])).toBe("Offline chats:\n  (none known)");
  });
});

describe("worktree sessions", () => {
  it("match a project selector only when no session sits in the project itself", () => {
    const tree = { projectPath: "/w/appos/.claude/worktrees/x", projectName: "x", originPath: "/w/appos" };
    const main = { projectPath: "/w/appos", projectName: "appos" };
    expect(matchProjectSelector([tree], "/w/appos")).toEqual([tree]);
    expect(matchProjectSelector([tree], "appos")).toEqual([tree]);
    expect(matchProjectSelector([tree, main], "/w/appos")).toEqual([main]);
    expect(matchProjectSelector([tree], "x")).toEqual([tree]);
  });

  it("map a linked worktree folder to the same folder in the main checkout", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "oab-worktree-")));
    try {
      const repo = join(dir, "repo"), tree = join(dir, "tree");
      mkdirSync(join(repo, "app"), { recursive: true });
      const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { stdio: "ignore" });
      git("init", "-q");
      git("commit", "-q", "--allow-empty", "-m", "init");
      git("worktree", "add", "-q", tree);
      mkdirSync(join(tree, "app"));
      expect(worktreeOrigin(tree)).toBe(repo);
      expect(worktreeOrigin(join(tree, "app"))).toBe(join(repo, "app"));
      expect(worktreeOrigin(repo)).toBeUndefined();
      expect(worktreeOrigin(join(repo, "app"))).toBeUndefined();
      expect(worktreeOrigin(dir)).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
