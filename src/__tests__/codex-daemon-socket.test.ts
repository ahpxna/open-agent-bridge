import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { codexDaemonSocketPath, codexSupportsDaemon, deliverViaCodexDaemon, isCodexExecCommand } from "../client/codex-daemon-socket.js";
import { daemonRpc, localThreads } from "../gemini-web/session-router.js";
import { McpAgentBridge } from "../mcp/adapter.js";
import { CodexClientProfile } from "../client/profiles/codex-client-profile.js";

const daemonSocketTest = vi.hoisted(() => ({
  uid: 0,
  home: "",
  accountHome: "",
  socketPath: "",
}));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFileSync: ((file: string, args?: readonly string[]) => {
      if (file === "lsof") {
        return `p${process.pid}\nccodex\nf3\nn${daemonSocketTest.socketPath}\n`;
      }
      if (file === "ps" && args?.includes("ruid=")) {
        return `${daemonSocketTest.uid} ${daemonSocketTest.uid}`;
      }
      if (file === "ps" && args?.includes("eww")) {
        return `codex HOME=${daemonSocketTest.accountHome} CODEX_HOME=${daemonSocketTest.home}`;
      }
      return actual.execFileSync(file, args as string[] | undefined);
    }) as typeof actual.execFileSync,
  };
});
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: ((path: unknown, options?: unknown) => {
      if (String(path) === `/proc/${process.pid}/status`) {
        return `Name:\tcodex\nUid:\t${daemonSocketTest.uid}\t${daemonSocketTest.uid}\t${daemonSocketTest.uid}\t${daemonSocketTest.uid}\n`;
      }
      if (String(path) === `/proc/${process.pid}/environ`) {
        return `HOME=${daemonSocketTest.accountHome}\0CODEX_HOME=${daemonSocketTest.home}\0`;
      }
      return actual.readFileSync(path as string, options as never);
    }) as typeof actual.readFileSync,
  };
});

// A fake app-server daemon on a socket we own — never the user's real one.
const T0 = Date.UTC(2026, 9, 15, 21, 0, 0);
/** A UUIDv7-shaped thread id created at `ms`. */
const v7 = (ms: number) => `${ms.toString(16).padStart(12, "0").replace(/^(.{8})(.{4})$/, "$1-$2")}-7000-8000-000000000000`;
const MINE = v7(T0);
const OTHER = v7(T0 - 60_000);
function prepareCodexHomes(dir: string): string {
  const home = join(dir, "codex-desktop-profile");
  const cliHome = join(dir, "codex-cli-profile");
  mkdirSync(home, { mode: 0o755 });
  mkdirSync(join(home, "app-server-control"), { mode: 0o700 });
  mkdirSync(cliHome, { mode: 0o755 });
  vi.stubEnv("CODEX_HOME", home);
  vi.stubEnv("OAB_CODEX_CLI_HOME", cliHome);
  daemonSocketTest.uid = process.getuid?.() ?? userInfo().uid;
  daemonSocketTest.home = realpathSync(home);
  daemonSocketTest.accountHome = userInfo().homedir;
  daemonSocketTest.socketPath = "";
  return realpathSync(home);
}

interface FakeDaemon {
  socketPath: string;
  turnStarts: Array<Record<string, unknown>>;
  peer: () => WebSocket | null;
  close: () => Promise<void>;
}

function fakeDaemon(
  dir: string,
  threads: Array<{ id: string; cwd: string; status: string }>,
  { silent = false, idleDuringRead = false }: { silent?: boolean; idleDuringRead?: boolean } = {},
): Promise<FakeDaemon> {
  const socketPath = join(dir, "d.sock");
  const http: Server = createServer();
  const wss = new WebSocketServer({ server: http });
  const turnStarts: Array<Record<string, unknown>> = [];
  let peer: WebSocket | null = null;
  wss.on("connection", (ws) => {
    peer = ws;
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw)) as { id?: number; method: string; params: Record<string, unknown> };
      if (msg.id === undefined || silent) return;
      const reply = (result: unknown) => ws.send(JSON.stringify({ id: msg.id, result }));
      if (msg.method === "initialize") reply({ userAgent: "fake" });
      if (msg.method === "thread/loaded/list") reply({ data: threads.map((t) => t.id) });
      if (msg.method === "thread/read") {
        const t = threads.find((x) => x.id === msg.params.threadId);
        // The thread finishes its turn while the adapter is still discovering.
        if (idleDuringRead && t) {
          ws.send(JSON.stringify({ method: "thread/status/changed", params: { threadId: t.id, status: { type: "idle" } } }));
        }
        reply({ thread: t && { ...t, status: { type: t.status } } });
      }
      if (msg.method === "turn/start") {
        turnStarts.push(msg.params);
        reply({ turn: { id: "t-1", status: "inProgress" } });
      }
    });
  });
  return new Promise((resolve) =>
    http.listen(socketPath, () => {
      symlinkSync(socketPath, join(dir, "codex-desktop-profile", "app-server-control", "app-server-control.sock"));
      daemonSocketTest.socketPath = realpathSync(socketPath);
      resolve({
        socketPath,
        turnStarts,
        peer: () => peer,
        close: () => new Promise((r) => { wss.close(); http.close(() => r()); }),
      });
    }),
  );
}

describe("deliverViaCodexDaemon", () => {
  let dir: string;
  let codexHome: string;
  let daemon: FakeDaemon | null = null;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "oab-codex-"));
    codexHome = prepareCodexHomes(dir);
  });

  afterEach(async () => {
    await daemon?.close();
    daemon = null;
    rmSync(dir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it("starts a turn on the idle loaded thread for the project", async () => {
    daemon = await fakeDaemon(dir, [
      { id: OTHER, cwd: "/elsewhere", status: "idle" },
      { id: MINE, cwd: "/proj", status: "idle" },
    ]);
    const ok = await deliverViaCodexDaemon("hello codex", { cwd: "/proj", codexHome });
    expect(ok).toBe(true);
    expect(daemon.turnStarts).toEqual([{ threadId: MINE, input: [{ type: "text", text: "hello codex" }] }]);
  });

  it("rejects a caller-supplied socket outside the selected home", async () => {
    daemon = await fakeDaemon(dir, [{ id: MINE, cwd: "/proj", status: "idle" }]);
    const ok = await deliverViaCodexDaemon("x", { cwd: "/proj", codexHome, socketPath: daemon.socketPath });
    expect(ok).toBe(false);
    expect(daemon.turnStarts).toHaveLength(0);
  });

  it("uses an explicit thread when several sessions share the project", async () => {
    // The daemon keeps threads loaded after their TUI exits; the adapter was
    // spawned for the thread created right before it started.
    daemon = await fakeDaemon(dir, [
      { id: OTHER, cwd: "/proj", status: "idle" },
      { id: MINE, cwd: "/proj", status: "idle" },
    ]);
    const ok = await deliverViaCodexDaemon("x", { cwd: "/proj", codexHome, threadId: MINE });
    expect(ok).toBe(true);
    expect(daemon.turnStarts.map((t) => t.threadId)).toEqual([MINE]);
  });

  it("refuses an ambiguous project instead of guessing from creation time", async () => {
    // A closed TUI's adapter keeps running with the same agentId; it must not
    // inject into its dead thread and answer a second time.
    daemon = await fakeDaemon(dir, [
      { id: OTHER, cwd: "/proj", status: "idle" },
      { id: MINE, cwd: "/proj", status: "idle" },
    ]);
    const ok = await deliverViaCodexDaemon("x", { cwd: "/proj", codexHome, startedAt: T0 - 60_500 });
    expect(ok).toBe(false);
    expect(daemon.turnStarts).toHaveLength(0);
  });

  it("delivers to a resumed older thread even when a newer one is loaded", async () => {
    daemon = await fakeDaemon(dir, [
      {id: OTHER, cwd: "/proj", status: "idle"}, {id: MINE, cwd: "/proj", status: "idle"},
    ]);
    expect(await deliverViaCodexDaemon("x", {cwd:"/proj",codexHome,threadId:OTHER})).toBe(true);
    expect(daemon.turnStarts.map(t=>t.threadId)).toEqual([OTHER]);
  });
  it("never substitutes a missing explicit thread", async () => {
    daemon = await fakeDaemon(dir, [{id:MINE,cwd:"/proj",status:"idle"}]);
    expect(await deliverViaCodexDaemon("x", {cwd:"/proj",codexHome,threadId:OTHER})).toBe(false);
    expect(daemon.turnStarts).toHaveLength(0);
  });

  it("waits for a busy thread to go idle instead of interrupting it", async () => {
    daemon = await fakeDaemon(dir, [{ id: MINE, cwd: "/proj", status: "active" }]);
    const result = deliverViaCodexDaemon("queued", { cwd: "/proj", codexHome });

    await new Promise((r) => setTimeout(r, 100));
    expect(daemon.turnStarts).toHaveLength(0);

    daemon.peer()?.send(
      JSON.stringify({ method: "thread/status/changed", params: { threadId: MINE, status: { type: "idle" } } }),
    );
    await expect(result).resolves.toBe(true);
    expect(daemon.turnStarts).toHaveLength(1);
  });

  it("gives up when the project has no live Codex thread", async () => {
    daemon = await fakeDaemon(dir, [{ id: OTHER, cwd: "/elsewhere", status: "idle" }]);
    await expect(deliverViaCodexDaemon("x", { cwd: "/proj", codexHome })).resolves.toBe(false);
    expect(daemon.turnStarts).toHaveLength(0);
  });

  it("gives up when the busy thread never goes idle in time", async () => {
    daemon = await fakeDaemon(dir, [{ id: MINE, cwd: "/proj", status: "active" }]);
    const ok = await deliverViaCodexDaemon("x", { cwd: "/proj", codexHome, idleWaitMs: 150 });
    expect(ok).toBe(false);
    expect(daemon.turnStarts).toHaveLength(0);
  });

  it("does not miss a thread that goes idle while it is still being discovered", async () => {
    daemon = await fakeDaemon(dir, [{ id: MINE, cwd: "/proj", status: "active" }], { idleDuringRead: true });
    const ok = await deliverViaCodexDaemon("x", { cwd: "/proj", codexHome, idleWaitMs: 2_000 });
    expect(ok).toBe(true);
    expect(daemon.turnStarts).toHaveLength(1);
  });

  it("gives up quickly on a daemon that accepts the connection but never answers", async () => {
    daemon = await fakeDaemon(dir, [{ id: MINE, cwd: "/proj", status: "idle" }], { silent: true });
    const started = Date.now();
    const ok = await deliverViaCodexDaemon("x", { cwd: "/proj", codexHome, discoveryTimeoutMs: 150 });
    expect(ok).toBe(false);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("resolves false without a daemon socket", async () => {
    await expect(deliverViaCodexDaemon("x", { cwd: "/proj", codexHome, socketPath: null })).resolves.toBe(false);
  });
});

describe("codexSupportsDaemon", () => {
  it("gates on codex-cli 0.162 and assumes modern when unparseable", () => {
    expect(codexSupportsDaemon("codex-cli 0.162.1")).toBe(true);
    expect(codexSupportsDaemon("codex-cli 0.162.0")).toBe(true);
    expect(codexSupportsDaemon("codex-cli 0.146.0")).toBe(false);
    expect(codexSupportsDaemon("codex-cli 1.0.0")).toBe(true);
    expect(codexSupportsDaemon(undefined)).toBe(true);
  });
});

describe("codexDaemonSocketPath", () => {
  let dir: string;
  let home: string;
  let daemon: FakeDaemon | null = null;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "oab-codex-home-"));
    home = prepareCodexHomes(dir);
  });

  afterEach(async () => {
    await daemon?.close();
    daemon = null;
    rmSync(dir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it("accepts the daemon's symlinked socket under configured custom twin homes", async () => {
    const cliHome = join(dir, "codex-cli-profile");
    const env = { CODEX_HOME: home, OAB_CODEX_CLI_HOME: cliHome };
    expect(codexDaemonSocketPath(env, home)).toBeNull();
    expect(codexDaemonSocketPath(env, cliHome)).toBeNull();

    daemon = await fakeDaemon(dir, [{ id: MINE, cwd: "/proj", status: "idle" }]);
    expect(codexDaemonSocketPath(env, home)).toBe(
      join(home, "app-server-control", "app-server-control.sock"),
    );

    const cliRuntime = join(cliHome, "app-server-control");
    mkdirSync(cliRuntime, { mode: 0o700 });
    symlinkSync(daemon.socketPath, join(cliRuntime, "app-server-control.sock"));
    expect(codexDaemonSocketPath(env, cliHome)).toBeNull();
    await expect(localThreads().read(MINE, { codexTwin: "desktop", codexHome: home }))
      .resolves.toMatchObject({ id: MINE, cwd: "/proj" });
    await expect(daemonRpc("thread/read", { threadId: MINE }, { codexTwin: "cli", codexHome: cliHome }))
      .rejects.toThrow("not running for the resolved home");

    // The adapter must use the registered home, even when Desktop's socket
    // exists and the ambient CODEX_HOME points there.
    const now = new Date(Date.now() - 90 * 86_400_000);
    const rollout = join(cliHome, "sessions", String(now.getFullYear()),
      String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0"));
    mkdirSync(rollout, { recursive: true });
    writeFileSync(join(rollout, `rollout-fixture-${MINE}.jsonl`),
      JSON.stringify({ type: "session_meta", payload: { id: MINE, cwd: "/proj" } }) + "\n");
    vi.stubEnv("OAB_SESSION_ROUTER", "0");
    vi.stubEnv("OAB_WAKE_RUN", "0");
    const adapter = new McpAgentBridge({ auto: false, projectPath: "/proj" }) as any;
    adapter.clientProfile = new CodexClientProfile();
    adapter.clientAgentId = "cli-agent";
    adapter.resolvedProjectPath = "/proj";
    adapter.clientRegistration = {
      agentId: "cli-agent", projectPath: "/proj", clientInfo: { clientName: "codex-mcp-client" },
      sessionContext: { provider: "codex", sessionId: MINE },
    };
    adapter.channelRuntime.deactivateClient = vi.fn().mockResolvedValue(undefined);
    adapter.channelRuntime.activateClient = vi.fn().mockResolvedValue(undefined);
    adapter.syncRegistryToLocalStore = vi.fn().mockResolvedValue(undefined);
    await adapter.bindRequestSession({ threadId: MINE });
    expect(adapter.clientRegistration.sessionContext).toMatchObject({ codexTwin: "cli", codexHome: realpathSync(cliHome) });
    expect(adapter.channelRuntime.activateClient).toHaveBeenCalledWith(adapter.clientRegistration);
    expect(adapter.syncRegistryToLocalStore).toHaveBeenCalledOnce();
    adapter.postChannelAck = vi.fn().mockResolvedValue(undefined);
    adapter.pushNotificationAndAck = vi.fn();
    const message = { messageId: "native-test", conversationId: "native-conv", fromAgentId: "peer",
      fromAgentName: "peer", toAgentId: adapter.clientAgentId, kind: "chat", content: "hello", createdAt: Date.now() };
    expect(adapter.hasVerifiedCodexDaemon()).toBe(false);
    adapter.deliverChannelMessage(message);
    expect(adapter.pushNotificationAndAck).not.toHaveBeenCalled();
    expect(adapter.postChannelAck.mock.calls.map(([ack]: [{ state: string }]) => ack.state)).toEqual(["delivered_to_bridge"]);
    expect(adapter.surfacedInboxMessageIds.has(message.messageId)).toBe(false);

    daemonSocketTest.home = realpathSync(cliHome);
    expect(adapter.hasVerifiedCodexDaemon()).toBe(true);
    adapter.deliverChannelMessage(message);
    await adapter.codexDeliveries;
    expect(daemon.turnStarts).toHaveLength(1);
    expect(daemon.turnStarts[0].threadId).toBe(MINE);
    expect(adapter.postChannelAck).toHaveBeenCalledWith(expect.objectContaining({ state: "displayed_to_client" }));
    adapter.clientRegistration.sessionContext.codexTwin = "desktop";
    expect(adapter.hasVerifiedCodexDaemon()).toBe(false);
    adapter.deliverChannelMessage({ ...message, messageId: "mismatch" });
    expect(adapter.surfacedInboxMessageIds.has("mismatch")).toBe(false);
    expect(adapter.pushNotificationAndAck).not.toHaveBeenCalled();
    adapter.siblingBridgeAgentIds.add("sibling");
    adapter.deliverChannelMessage({ ...message, messageId: "broadcast", toAgentId: undefined });
    expect(adapter.surfacedInboxMessageIds.has("broadcast")).toBe(false);
    expect(adapter.pushNotificationAndAck).not.toHaveBeenCalled();
    expect(adapter.postChannelAck).not.toHaveBeenCalledWith(expect.objectContaining({ messageId: "broadcast", state: "displayed_to_client" }));
  });
});

describe("isCodexExecCommand", () => {
  it("recognizes headless codex exec runs, including flags before exec and paths with spaces", () => {
    expect(isCodexExecCommand("codex exec -m gpt-6-astra -c model_reasoning_effort=high -s workspace-write do it")).toBe(true);
    expect(isCodexExecCommand("/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex -c x=1 exec resume abc go")).toBe(true);
    expect(isCodexExecCommand("/Users/me/Library/Application Support/bin/codex e --json go")).toBe(true);
  });
  it("leaves interactive Codex, its app server and other programs alone", () => {
    expect(isCodexExecCommand("codex")).toBe(false);
    expect(isCodexExecCommand("codex app-server --listen unix")).toBe(false);
    expect(isCodexExecCommand("codex -m o3 explain exec")).toBe(false);
    expect(isCodexExecCommand("/opt/homebrew/bin/node /x/codex-cli/index.js exec")).toBe(false);
  });
});
