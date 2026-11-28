import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RegistryClient } from "../client/registry-client.js";
import { NativeWorkflow } from "../gemini-web/native-workflow.js";
import { McpAgentBridge, buildStableClientAgentId } from "../mcp/adapter.js";
import {
  ChatWakeManager,
  WAKE_PROMPT,
  buildClaudeWakeCommand,
  buildCodexWakeCommand,
  codexRolloutThread,
  loadWakePolicy,
  type WakeSpawnerInput,
} from "../registry/chat-wake.js";
import { RegistryServer } from "../registry/server.js";
import type { AgentRegistration, ChannelConversationSnapshot } from "../types/messages.js";

const realFetch = globalThis.fetch;
let nextVirtualPort = 49300;

async function startRegistryInProcessOrSocket(
  server: RegistryServer,
): Promise<{ base: string; cleanup: () => void }> {
  try {
    await server.start();
    // biome-ignore lint/suspicious/noExplicitAny: read ephemeral port
    const port = ((server as any).httpServer.address() as AddressInfo).port;
    return { base: `http://localhost:${port}`, cleanup: () => {} };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "EPERM") throw err;
    const port = ++nextVirtualPort;
    const base = `http://localhost:${port}`;
    // biome-ignore lint/suspicious/noExplicitAny: dispatch express app in-process in sandbox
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
      if (bodyBuf !== undefined) rawHeaders["content-length"] = String(bodyBuf.byteLength);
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
            resolve(new Response(Buffer.concat(chunks), { status: this.statusCode, headers: resHeaders }));
            return this;
          },
          json(payload: unknown) {
            this.setHeader("content-type", "application/json; charset=utf-8");
            return this.end(JSON.stringify(payload));
          },
          send(payload: unknown) {
            if (typeof payload === "object" && payload !== null && !Buffer.isBuffer(payload)) return this.json(payload);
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

describe("ChatWakeManager single-writer guards, commands, and audit trail", () => {
  let root: string;
  let runtimeDir: string;
  let claudeProjectsRoot: string;
  let codexRoot: string;
  let claudeIdentitiesDir: string;
  let projectDir: string;
  let dbPath: string;
  let now: number;
  let spawned: WakeSpawnerInput[];

  const claudeSessionId = "11111111-1111-4111-8111-111111111111";
  const codexSessionId = "22222222-2222-4222-8222-222222222222";

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "oab-chat-wake-")));
    runtimeDir = join(root, "AgentBridge", "runtime");
    claudeProjectsRoot = join(root, ".claude", "projects");
    codexRoot = join(root, ".codex");
    claudeIdentitiesDir = join(runtimeDir, "claude-identities");
    projectDir = join(root, "project");
    dbPath = join(runtimeDir, "registry.sqlite");
    now = Date.UTC(2026, 9, 25, 12, 0, 0);
    spawned = [];

    mkdirSync(runtimeDir, { recursive: true });
    mkdirSync(claudeProjectsRoot, { recursive: true });
    mkdirSync(codexRoot, { recursive: true });
    mkdirSync(claudeIdentitiesDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });
  });

  afterEach(() => {
    delete process.env.OAB_WAKE_RUN;
    rmSync(root, { recursive: true, force: true });
  });

  function writeClaudeTranscript(
    sessionId = claudeSessionId,
    cwd = projectDir,
    opts: { mtimeMs?: number; sizeBytes?: number } = {},
  ): string {
    const slug = cwd.replace(/[^a-zA-Z0-9]/g, "-");
    const dir = join(claudeProjectsRoot, slug);
    mkdirSync(dir, { recursive: true });
    const filePath = join(dir, `${sessionId}.jsonl`);
    const mtimeMs = opts.mtimeMs ?? now - 10 * 60_000;
    const baseLine = JSON.stringify({ sessionId, cwd, timestamp: new Date(mtimeMs).toISOString() });
    const padLen = Math.max(0, (opts.sizeBytes ?? 0) - Buffer.byteLength(baseLine) - 1);
    writeFileSync(filePath, padLen > 0 ? `${baseLine}\n${"x".repeat(padLen)}` : `${baseLine}\n`);
    const mtimeDate = new Date(mtimeMs);
    utimesSync(filePath, mtimeDate, mtimeDate);
    return filePath;
  }

  function writeCodexRollout(
    sessionId = codexSessionId,
    cwd = projectDir,
    opts: { mtimeMs?: number; sizeBytes?: number } = {},
  ): string {
    const dir = join(codexRoot, "sessions", "2026", "10", "25");
    mkdirSync(dir, { recursive: true });
    const filePath = join(dir, `rollout-2026-10-25-${sessionId}.jsonl`);
    const mtimeMs = opts.mtimeMs ?? now - 10 * 60_000;
    const baseLine = JSON.stringify({
      timestamp: new Date(mtimeMs).toISOString(),
      type: "session_meta",
      payload: { id: sessionId, cwd },
    });
    const padLen = Math.max(0, (opts.sizeBytes ?? 0) - Buffer.byteLength(baseLine) - 1);
    writeFileSync(filePath, padLen > 0 ? `${baseLine}\n${"x".repeat(padLen)}` : `${baseLine}\n`);
    const mtimeDate = new Date(mtimeMs);
    utimesSync(filePath, mtimeDate, mtimeDate);
    return filePath;
  }

  function createManager(overrides: Partial<ConstructorParameters<typeof ChatWakeManager>[1]> = {}) {
    return new ChatWakeManager(dbPath, {
      home: root,
      runtimeDir,
      claudeProjectsRoot,
      codexRoot,
      claudeIdentitiesDir,
      now: () => now,
      notifyUser:()=>{},
      probe: {
        listProcessArgs: () => [],
        listOpenFileHolders: () => [],
        isSocketLive: () => false,
      },
      spawner: async (input) => {
        spawned.push(input);
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            type: "result",
            result: "Private model answer that must never be stored in wake_runs",
            usage: {
              input_tokens: 320,
              output_tokens: 95,
              cache_read_input_tokens: 1024,
              cache_creation_input_tokens: 128,
            },
            total_cost_usd: 0.0145,
          }),
          stderr: "",
        };
      },
      ...overrides,
    });
  }

  it("loads default wake policy when missing and disables wake when unreadable or invalid", () => {
    const policyPath = join(runtimeDir, "wake-policy.json");
    const missing = loadWakePolicy(policyPath, root);
    expect(missing.valid).toBe(true);
    expect(missing.policy).toEqual({
      enabled: true,
      maxTranscriptBytes: 2_000_000,
      cooldownMs: 10 * 60_000,
      dailyCap: 20,
      timeoutMs: 15 * 60_000,
      claudeBin: join(root, ".local", "bin", "claude"),
      oabBin: join(root, ".local", "bin", "oab"),
      wakeOnExpectsResponse: true,
    });

    writeFileSync(policyPath, "{broken json");
    expect(loadWakePolicy(policyPath, root)).toMatchObject({ valid: false, policy: { enabled: false } });

    writeFileSync(policyPath, JSON.stringify({ enabled: true, extraUnknownKey: 123 }));
    expect(loadWakePolicy(policyPath, root)).toMatchObject({ valid: false, policy: { enabled: false } });
  });

  it("refuses wake when the session is live in the registry", async () => {
    writeClaudeTranscript();
    const mgr = createManager();
    const res = await mgr.maybeWake({
      provider: "claude",
      sessionId: claudeSessionId,
      cwd: projectDir,
      triggerMessageIds: ["msg-live-1"],
      isLiveInRegistry: true,
    });
    expect(res).toMatchObject({ started: false, reason: "live-in-registry" });
    expect(spawned).toHaveLength(0);
    expect(mgr.listWakeRuns()[0]).toMatchObject({
      session_key: `claude:${claudeSessionId}`,
      outcome: "refused",
      refusal_reason: "live-in-registry",
      trigger_message_ids: ["msg-live-1"],
    });
  });

  it("refuses wake when a live inbox socket in claude-identities maps to the session", async () => {
    writeClaudeTranscript();
    const fakeSock = join(root, "claude-live.sock");
    writeFileSync(fakeSock, "");
    const hash = createHash("sha256").update(fakeSock).digest("hex");
    writeFileSync(
      join(claudeIdentitiesDir, `${hash}.json`),
      JSON.stringify({ provider: "claude", sessionId: claudeSessionId }),
    );

    const mgr = createManager({
      probe: {
        listProcessArgs: () => [],
        listOpenFileHolders: () => [],
        isSocketLive: (sock) => sock === fakeSock,
      },
    });
    const res = await mgr.maybeWake({
      provider: "claude",
      sessionId: claudeSessionId,
      cwd: projectDir,
      triggerMessageIds: ["msg-sock-1"],
      isLiveInRegistry: false,
    });
    expect(res).toMatchObject({ started: false, reason: "claude-identity-socket" });
    expect(spawned).toHaveLength(0);
  });

  it("refuses wake when ps shows the sessionId in process args or lsof shows the transcript open", async () => {
    const transcript = writeClaudeTranscript();
    const mgrPs = createManager({
      probe: {
        listProcessArgs: () => [`/usr/local/bin/claude --resume ${claudeSessionId}`],
        listOpenFileHolders: () => [],
        isSocketLive: () => false,
      },
    });
    expect(
      await mgrPs.maybeWake({
        provider: "claude",
        sessionId: claudeSessionId,
        cwd: projectDir,
        triggerMessageIds: ["msg-ps-1"],
        isLiveInRegistry: false,
      }),
    ).toMatchObject({ started: false, reason: "process-active" });

    const mgrLsof = createManager({
      probe: {
        listProcessArgs: () => [],
        listOpenFileHolders: (file) => (file === transcript ? ["p4321"] : []),
        isSocketLive: () => false,
      },
    });
    expect(
      await mgrLsof.maybeWake({
        provider: "claude",
        sessionId: claudeSessionId,
        cwd: projectDir,
        triggerMessageIds: ["msg-lsof-1"],
        isLiveInRegistry: false,
      }),
    ).toMatchObject({ started: false, reason: "process-active" });
    expect(spawned).toHaveLength(0);
  });

  it("refuses wake when transcript was modified within 5 minutes or exceeds maxTranscriptBytes", async () => {
    writeClaudeTranscript(claudeSessionId, projectDir, { mtimeMs: now - 2 * 60_000 });
    const notify=vi.fn(),mgr = createManager({notifyUser:notify});
    expect(
      await mgr.maybeWake({
        provider: "claude",
        sessionId: claudeSessionId,
        cwd: projectDir,
        triggerMessageIds: ["msg-recent"],
        isLiveInRegistry: false,
      }),
    ).toMatchObject({ started: false, reason: "transcript-recently-modified" });

    writeClaudeTranscript(claudeSessionId, projectDir, { mtimeMs: now - 10 * 60_000, sizeBytes: 2_000_500 });
    expect(
      await mgr.maybeWake({
        provider: "claude",
        sessionId: claudeSessionId,
        cwd: projectDir,
        triggerMessageIds: ["msg-large"],
        isLiveInRegistry: false,
      }),
    ).toMatchObject({ started: false, reason: "transcript-too-large" });
    await mgr.maybeWake({provider:'claude',sessionId:claudeSessionId,cwd:projectDir,triggerMessageIds:['msg-large'],isLiveInRegistry:false});
    expect(notify).toHaveBeenCalledTimes(1);
    expect(readFileSync(join(runtimeDir,'progress-inbox.md'),'utf8')).toContain(`chat ${claudeSessionId} in ${projectDir}`);
    expect(readFileSync(join(runtimeDir,'progress-inbox.md'),'utf8')).toContain('channel_inbox(pendingOnly=true)');
    expect(spawned).toHaveLength(0);
  });

  it("refuses wake when the provider has a recorded outage in NativeWorkflow", async () => {
    writeClaudeTranscript();
    const statePath = join(runtimeDir, "gemini-web.sqlite");
    const native = new NativeWorkflow(`${statePath}.native.sqlite`, () => now, join(runtimeDir, "codex-policy.json"), codexRoot);
    const reporter: AgentRegistration = {
      agentId: "claude-rep",
      name: "Claude",
      url: "",
      wsUrl: "",
      port: 0,
      projectPath: projectDir,
      projectName: "project",
      projectType: "node",
      registeredAt: now,
      entryType: "client",
      identity: "global",
      sessionContext: { provider: "claude", sessionId: claudeSessionId },
      card: {
        name: "Claude",
        description: "",
        url: "",
        version: "1",
        protocolVersion: "0.3.0",
        capabilities: {},
        defaultInputModes: [],
        defaultOutputModes: [],
        skills: [],
      } as unknown as AgentRegistration["card"],
    };
    native.reportUnavailable(reporter, "claude", "quota", "Observed Claude rate limit", now + 600_000);
    native.close();

    const mgr = createManager({ nativeDbPath: `${statePath}.native.sqlite` });
    expect(
      await mgr.maybeWake({
        provider: "claude",
        sessionId: claudeSessionId,
        cwd: projectDir,
        triggerMessageIds: ["msg-outage"],
        isLiveInRegistry: false,
      }),
    ).toMatchObject({ started: false, reason: "provider-outage" });
    expect(spawned).toHaveLength(0);
  });

  it("refuses wake when wake-policy disables wake or is invalid", async () => {
    writeClaudeTranscript();
    const policyPath = join(runtimeDir, "wake-policy.json");
    writeFileSync(policyPath, JSON.stringify({ enabled: false }));
    const mgr = createManager();

    expect(
      await mgr.maybeWake({
        provider: "claude",
        sessionId: claudeSessionId,
        cwd: projectDir,
        triggerMessageIds: ["msg-pol-off"],
        isLiveInRegistry: false,
      }),
    ).toMatchObject({ started: false, reason: "policy-disabled" });

    writeFileSync(policyPath, "{not-valid-json");
    expect(
      await mgr.maybeWake({
        provider: "claude",
        sessionId: claudeSessionId,
        cwd: projectDir,
        triggerMessageIds: ["msg-pol-bad"],
        isLiveInRegistry: false,
      }),
    ).toMatchObject({ started: false, reason: "policy-invalid" });
    expect(spawned).toHaveLength(0);
  });

  it("enforces Codex allowlist policy and refuses non-allowlisted projects with codex-policy", async () => {
    const rolloutPath = writeCodexRollout();
    const codexPolicyPath = join(runtimeDir, "codex-policy.json");
    writeFileSync(codexPolicyPath, JSON.stringify({ allowProjects: [join(root, "other-allowed-project")] }));
    const mgr = createManager({ codexPolicyPath });

    expect(
      await mgr.maybeWake({
        provider: "codex",
        sessionId: codexSessionId,
        cwd: projectDir,
        triggerMessageIds: ["msg-codex-blocked"],
        isLiveInRegistry: false,
      }),
    ).toMatchObject({ started: false, reason: "codex-policy" });
    expect(spawned).toHaveLength(0);

    writeFileSync(codexPolicyPath, JSON.stringify({ allowProjects: [projectDir] }));
    const allowed = await mgr.maybeWake({
      provider: "codex",
      sessionId: codexSessionId,
      cwd: join(root, "worktree-dir"),
      originPath: projectDir,
      transcriptPath: rolloutPath,
      triggerMessageIds: ["msg-codex-ok"],
      isLiveInRegistry: false,
    });
    expect(allowed.started).toBe(true);
    await allowed.completion;
    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.binary).toBe(join(root, ".local", "bin", "oab"));
    expect(spawned[0]?.args).toEqual(["codex", "run", "--", "exec", "resume", codexSessionId, "-"]);
    expect(spawned[0]?.env.OAB_WAKE_RUN).toBe("1");
    expect(spawned[0]?.env.CODEX_THREAD_ID).toBe(codexSessionId);
    expect(spawned[0]?.stdinPrompt).toBe(WAKE_PROMPT);
  });

  it("finds a Codex CLI thread under ~/.codex-cli and wakes it on that Codex home", async () => {
    codexRoot = join(root, ".codex-cli");
    writeCodexRollout();
    const codexPolicyPath = join(runtimeDir, "codex-policy.json");
    writeFileSync(codexPolicyPath, JSON.stringify({ allowProjects: [projectDir] }));
    const woke = await createManager({ codexRoot: undefined, codexPolicyPath }).maybeWake({
      provider: "codex",
      sessionId: codexSessionId,
      cwd: projectDir,
      triggerMessageIds: ["msg-codex-cli"],
      isLiveInRegistry: false,
    });
    expect(woke.started).toBe(true);
    await woke.completion;
    expect(spawned[0]?.env.CODEX_HOME).toBe(codexRoot);
  });

  it("reads a Codex thread's folder from its rollout in whichever Codex home holds it", () => {
    codexRoot = join(root, ".codex-cli");
    writeCodexRollout();
    const roots = [join(root, ".codex"), codexRoot];
    expect(codexRolloutThread(codexSessionId, roots)).toEqual({ id: codexSessionId, cwd: projectDir });
    expect(codexRolloutThread("44444444-4444-4444-8444-444444444444", roots)).toBeUndefined();
  });

  it("enforces global single-wake lock, per-session cooldown, daily cap, and records usage without message or model text", async () => {
    writeClaudeTranscript();
    const secondClaudeId = "33333333-3333-4333-8333-333333333333";
    writeClaudeTranscript(secondClaudeId, projectDir);

    let releaseFirstSpawn!: () => void;
    const firstSpawnGate = new Promise<void>((resolve) => {
      releaseFirstSpawn = resolve;
    });

    const mgr = createManager({
      spawner: async (input) => {
        spawned.push(input);
        await firstSpawnGate;
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            type: "result",
            result: "DO_NOT_PERSIST_MODEL_OUTPUT_TEXT",
            usage: {
              input_tokens: 500,
              output_tokens: 150,
              cache_read_input_tokens: 2000,
              cache_creation_input_tokens: 300,
            },
            total_cost_usd: 0.025,
          }),
          stderr: "",
        };
      },
    });

    const first = await mgr.maybeWake({
      provider: "claude",
      sessionId: claudeSessionId,
      cwd: projectDir,
      triggerMessageIds: ["msg-secret-trigger-1"],
      isLiveInRegistry: false,
    });
    expect(first.started).toBe(true);
    expect(mgr.activeLocks()).toHaveLength(1);

    const concurrent = await mgr.maybeWake({
      provider: "claude",
      sessionId: secondClaudeId,
      cwd: projectDir,
      triggerMessageIds: ["msg-concurrent"],
      isLiveInRegistry: false,
    });
    expect(concurrent).toMatchObject({ started: false, reason: "wake-lock-active" });

    releaseFirstSpawn();
    const completedRun = await first.completion!;
    expect(mgr.activeLocks()).toHaveLength(0);
    expect(completedRun).toMatchObject({
      session_key: `claude:${claudeSessionId}`,
      provider: "claude",
      trigger_message_ids: ["msg-secret-trigger-1"],
      outcome: "succeeded",
      exit_code: 0,
      refusal_reason: null,
      input_tokens: 500,
      output_tokens: 150,
      cache_read_input_tokens: 2000,
      cache_creation_input_tokens: 300,
      total_cost_usd: 0.025,
    });

    expect(spawned[0]?.binary).toBe(join(root, ".local", "bin", "claude"));
    expect(spawned[0]?.args).toEqual(["--resume", claudeSessionId, "-p", "--output-format", "json"]);
    expect(spawned[0]?.env.OAB_WAKE_RUN).toBe("1");
    expect(spawned[0]?.env.CLAUDE_CODE_SESSION_ID).toBe(claudeSessionId);
    expect(JSON.stringify(mgr.listWakeRuns())).not.toContain("DO_NOT_PERSIST_MODEL_OUTPUT_TEXT");

    now += 2 * 60_000;
    expect(
      await mgr.maybeWake({
        provider: "claude",
        sessionId: claudeSessionId,
        cwd: projectDir,
        triggerMessageIds: ["msg-cooldown"],
        isLiveInRegistry: false,
      }),
    ).toMatchObject({ started: false, reason: "cooldown" });

    now += 15 * 60_000;
    writeFileSync(join(runtimeDir, "wake-policy.json"), JSON.stringify({ dailyCap: 1 }));
    expect(
      await mgr.maybeWake({
        provider: "claude",
        sessionId: claudeSessionId,
        cwd: projectDir,
        triggerMessageIds: ["msg-cap"],
        isLiveInRegistry: false,
      }),
    ).toMatchObject({ started: false, reason: "daily-cap" });
  });

  it("reaps stale wake_locks after timeout and never passes permission-bypass flags", async () => {
    writeClaudeTranscript();
    const mgr = createManager();

    const rawDb = new DatabaseSync(dbPath);
    rawDb
      .prepare(
        "INSERT INTO wake_locks (lock_key, session_key, provider, pid, acquired_at, expires_at) VALUES ('global', 'claude:old', 'claude', 99999, ?, ?)",
      )
      .run(now - 20 * 60_000, now - 1_000);
    rawDb.close();

    const decision = await mgr.maybeWake({
      provider: "claude",
      sessionId: claudeSessionId,
      cwd: projectDir,
      triggerMessageIds: ["msg-after-stale-lock"],
      isLiveInRegistry: false,
    });
    expect(decision.started).toBe(true);
    await decision.completion;

    const claudeCmd = buildClaudeWakeCommand("/bin/claude", claudeSessionId);
    const codexCmd = buildCodexWakeCommand("/bin/oab", codexSessionId);
    for (const args of [claudeCmd.args, codexCmd.args]) {
      expect(args).not.toContain("--dangerously-skip-permissions");
      expect(args).not.toContain("bypassPermissions");
      expect(args).not.toContain("--yolo");
      expect(args).not.toContain("--full-auto");
      expect(args).not.toContain("danger-full-access");
    }
  });
});

describe("End-to-end offline wake flow, recursion suppression, and GET /clients/wakes", () => {
  let dir: string;
  let server: RegistryServer;
  let base: string;
  let cleanupFetch = () => {};
  let spawned: WakeSpawnerInput[] = [];
  let now = Date.UTC(2026, 9, 25, 14, 0, 0);

  beforeEach(async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "oab-wake-e2e-")));
    spawned = [];
    now = Date.UTC(2026, 9, 25, 14, 0, 0);
  });

  afterEach(async () => {
    delete process.env.OAB_WAKE_RUN;
    delete process.env.CLAUDE_CODE_SESSION_ID;
    cleanupFetch();
    if (server) await server.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  it("wakes an offline Claude chat on wakeIfOffline=true, delivers queued message via channel_inbox in headless -p mode, answers with reply, and suppresses recursive wakes", async () => {
    const projectPath = join(dir, "appos");
    const claudeDir = join(dir, ".claude", "projects", projectPath.replace(/[^a-zA-Z0-9]/g, "-"));
    mkdirSync(projectPath, { recursive: true });
    mkdirSync(claudeDir, { recursive: true });

    const sessionId = "44444444-4444-4444-8444-444444444444";
    const transcriptPath = join(claudeDir, `${sessionId}.jsonl`);
    const oldMtime = now - 10 * 60_000;
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({ sessionId, cwd: projectPath, timestamp: new Date(oldMtime).toISOString() })}\n`,
    );
    utimesSync(transcriptPath, new Date(oldMtime), new Date(oldMtime));

    let wakeAdapterReplyText = "";
    let recursiveSendText = "";

    server = new RegistryServer(0, {
      dbPath: join(dir, "registry.sqlite"),
      claudeProjectsRoot: join(dir, ".claude", "projects"),
      codexRoot: join(dir, ".codex"),
      now: () => now,
      wake: {
        home: dir,
        runtimeDir: join(dir, "runtime"),
        claudeProjectsRoot: join(dir, ".claude", "projects"),
        codexRoot: join(dir, ".codex"),
        now: () => now,
        probe: {
          listProcessArgs: () => [],
          listOpenFileHolders: () => [],
          isSocketLive: () => false,
        },
        spawner: async (input) => {
          spawned.push(input);
          const prevWake = process.env.OAB_WAKE_RUN;
          const prevSession = process.env.CLAUDE_CODE_SESSION_ID;
          process.env.OAB_WAKE_RUN = input.env.OAB_WAKE_RUN;
          process.env.CLAUDE_CODE_SESSION_ID = input.env.CLAUDE_CODE_SESSION_ID;
          try {
            const wokenBridge = new McpAgentBridge({
              registryUrl: base,
              auto: false,
              projectPath: input.cwd,
              identity: "global",
            });
            const wokenAgentId = buildStableClientAgentId("claude-code", input.cwd, "global", sessionId);
            const registration: AgentRegistration = {
              agentId: wokenAgentId,
              name: "appos",
              url: "",
              wsUrl: "",
              port: 0,
              projectPath: input.cwd,
              projectName: "appos",
              projectType: "node",
              registeredAt: now,
              entryType: "client",
              identity: "global",
              clientInfo: { clientName: "claude-code", clientVersion: "2.1" },
              sessionContext: { provider: "claude", sessionId },
              card: {
                name: "appos",
                description: "",
                url: "",
                version: "1",
                protocolVersion: "0.3.0",
                capabilities: {},
                defaultInputModes: [],
                defaultOutputModes: [],
                skills: [],
              } as unknown as AgentRegistration["card"],
            };
            // biome-ignore lint/suspicious/noExplicitAny: prime headless adapter registration for test
            (wokenBridge as any).clientAgentId = wokenAgentId;
            // biome-ignore lint/suspicious/noExplicitAny: prime headless adapter registration for test
            (wokenBridge as any).resolvedProjectPath = input.cwd;
            // biome-ignore lint/suspicious/noExplicitAny: prime headless adapter registration for test
            (wokenBridge as any).clientRegistration = registration;
            // biome-ignore lint/suspicious/noExplicitAny: register over HTTP without 5s WS wait in sandbox
            (wokenBridge as any).channelRuntime.currentAgentId = wokenAgentId;
            // biome-ignore lint/suspicious/noExplicitAny: register over HTTP without 5s WS wait in sandbox
            (wokenBridge as any).channelRuntime.activeRegistration = registration;
            // biome-ignore lint/suspicious/noExplicitAny: register over HTTP without 5s WS wait in sandbox
            await (wokenBridge as any).channelTransport.registerClient(registration);
            // biome-ignore lint/suspicious/noExplicitAny: sync inbox as channel_inbox tool does
            await (wokenBridge as any).syncRegistryToLocalStore();

            // biome-ignore lint/suspicious/noExplicitAny: read pending snapshots as channel_inbox does
            const pending = (wokenBridge as any).conversationService.listPendingSnapshots();
            if (pending.length === 1) {
              const conv = pending[0];
              const inbound = conv.pendingMessages[0];
              // biome-ignore lint/suspicious/noExplicitAny: reply via conversationService
              const replyRes = await (wokenBridge as any).conversationService.replyAndAcknowledge({
                agentId: inbound.fromAgentId,
                conversationId: conv.conversation.conversationId,
                replyTo: inbound.messageId,
                kind: "chat",
                message: "Answered from headless woken session",
                requiresAck: true,
                expectsResponse: false,
                acknowledgementState: "answered",
                acknowledgementDetail: "Answered in wake run",
              });
              wakeAdapterReplyText = replyRes.reply.message.content;
            }

            const otherOfflineId = "55555555-5555-4555-8555-555555555555";
            const otherFile = join(claudeDir, `${otherOfflineId}.jsonl`);
            writeFileSync(
              otherFile,
              `${JSON.stringify({ sessionId: otherOfflineId, cwd: projectPath, timestamp: new Date(oldMtime).toISOString() })}\n`,
            );
            utimesSync(otherFile, new Date(oldMtime), new Date(oldMtime));
            const offlinePeers = await new RegistryClient(base).listOfflineClients("global");
            const otherPeer = offlinePeers.find((c) => c.sessionContext?.sessionId === otherOfflineId);
            if (otherPeer) {
              // biome-ignore lint/suspicious/noExplicitAny: invoke handleMessageClientSession with wakeIfOffline=true
              const sendRes = await (wokenBridge as any).handleMessageClientSession({
                clientId: otherPeer.agentId,
                message: "Follow-up from inside wake run",
                expectsResponse: false,
                wakeIfOffline: true,
              });
              recursiveSendText = sendRes.content[0]?.text ?? "";
            }

            // biome-ignore lint/suspicious/noExplicitAny: clean up runtime
            await (wokenBridge as any).channelRuntime.destroyRuntime();
          } finally {
            if (prevWake === undefined) delete process.env.OAB_WAKE_RUN;
            else process.env.OAB_WAKE_RUN = prevWake;
            if (prevSession === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
            else process.env.CLAUDE_CODE_SESSION_ID = prevSession;
          }
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              type: "result",
              usage: { input_tokens: 210, output_tokens: 65, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
              total_cost_usd: 0.008,
            }),
            stderr: "",
          };
        },
      },
    });

    const started = await startRegistryInProcessOrSocket(server);
    base = started.base;
    cleanupFetch = started.cleanup;

    const client = new RegistryClient(base);
    const offlineList = await client.listOfflineClients("global");
    const target = offlineList.find((c) => c.sessionContext?.sessionId === sessionId);
    expect(target).toBeDefined();

    const senderBridge = new McpAgentBridge({
      registryUrl: base,
      auto: false,
      projectPath: join(dir, "sender"),
      identity: "global",
    });
    const senderId = "client-claude-code-sender";
    const senderReg: AgentRegistration = {
      agentId: senderId,
      name: "sender",
      url: "",
      wsUrl: "",
      port: 0,
      projectPath: join(dir, "sender"),
      projectName: "sender",
      projectType: "node",
      registeredAt: now,
      entryType: "client",
      identity: "global",
      clientInfo: { clientName: "claude-code", clientVersion: "2.1" },
      card: {
        name: "sender",
        description: "",
        url: "",
        version: "1",
        protocolVersion: "0.3.0",
        capabilities: {},
        defaultInputModes: [],
        defaultOutputModes: [],
        skills: [],
      } as unknown as AgentRegistration["card"],
    };
    // biome-ignore lint/suspicious/noExplicitAny: activate sender runtime over HTTP without 5s WS wait
    (senderBridge as any).clientAgentId = senderId;
    // biome-ignore lint/suspicious/noExplicitAny: activate sender runtime over HTTP without 5s WS wait
    (senderBridge as any).clientRegistration = senderReg;
    // biome-ignore lint/suspicious/noExplicitAny: activate sender runtime over HTTP without 5s WS wait
    (senderBridge as any).channelRuntime.currentAgentId = senderId;
    // biome-ignore lint/suspicious/noExplicitAny: activate sender runtime over HTTP without 5s WS wait
    (senderBridge as any).channelRuntime.activeRegistration = senderReg;
    // biome-ignore lint/suspicious/noExplicitAny: activate sender runtime over HTTP without 5s WS wait
    await (senderBridge as any).channelTransport.registerClient(senderReg);

    // A question (expectsResponse) asks for the wake without wakeIfOffline (wakeOnExpectsResponse).
    // biome-ignore lint/suspicious/noExplicitAny: call handleMessageClientSession as the tool does
    const sendOut = await (senderBridge as any).handleMessageClientSession({
      clientId: target!.agentId,
      message: "Confidential question body for offline chat",
      expectsResponse: true,
    });
    const sendText = sendOut.content[0]?.text ?? "";
    expect(sendText).toContain("deliveryState:  queued-offline (chat offline)");
    expect(sendText).toContain(`wake:           started (claude:${sessionId}`);

    await vi.waitFor(
      async () => expect((await client.listWakeRuns())[0]?.outcome).toBe("succeeded"),
      { timeout: 10_000, interval: 20 },
    );

    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.stdinPrompt).toBe(WAKE_PROMPT);
    expect(spawned[0]?.stdinPrompt).not.toContain("Confidential question body");
    expect(wakeAdapterReplyText).toBe("Answered from headless woken session");
    expect(recursiveSendText).toContain("wake:           ignored (sender is running with OAB_WAKE_RUN=1");

    const conversations = await client.listChannelConversations();
    const convEntry = conversations.find((c) => c.lastMessage.content === "Answered from headless woken session");
    expect(convEntry).toBeDefined();
    const snap = (await client.getChannelConversation(convEntry!.conversationId)) as ChannelConversationSnapshot;
    expect(snap.acknowledgements.some((a) => a.state === "answered")).toBe(true);

    const laterHook = await client.reportSessionHook({
      provider: "claude",
      sessionId,
      hookEventName: "SessionStart",
    });
    expect(laterHook.delivered).toEqual([]);

    const wakeRuns = await client.listWakeRuns();
    expect(wakeRuns).toHaveLength(1);
    expect(wakeRuns[0]).toMatchObject({
      session_key: `claude:${sessionId}`,
      provider: "claude",
      outcome: "succeeded",
      exit_code: 0,
      input_tokens: 210,
      output_tokens: 65,
      total_cost_usd: 0.008,
    });
    expect(JSON.stringify(wakeRuns)).not.toContain("Confidential question body");
    expect(JSON.stringify(wakeRuns)).not.toContain("Answered from headless woken session");

    // biome-ignore lint/suspicious/noExplicitAny: clean up sender runtime
    await (senderBridge as any).channelRuntime.destroyRuntime();
  });
});
