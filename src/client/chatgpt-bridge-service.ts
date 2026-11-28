import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ChannelMessage } from "../types/messages.js";
import { ChannelClientRuntime } from "./channel-client-runtime.js";
import { ChannelTransport } from "./channel-transport.js";
import { RegistryClient } from "./registry-client.js";

export interface ChatGPTOptions {
  projectPath: string;
  registryUrl: string;
  identity: string;
  python?: string;
  model?: string;
  effort?: string;
}
export interface WorkerResult {
  ok: boolean;
  kind?: string;
  reply?: string;
  url?: string;
  uncertain?: boolean;
  recoverable?: boolean;
}
const FULL_SCAN_MS = 5 * 60_000;
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const workerPath = fileURLToPath(new URL("../../drivers/chatgpt/worker.py", import.meta.url));

export function normalizeChatGPTOptions(o: ChatGPTOptions): ChatGPTOptions {
  const url = new URL(o.registryUrl);
  if (url.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new Error("ChatGPT provider requires a trusted loopback HTTP registry (use an SSH tunnel for remote access)");
  }
  if (!o.identity.trim() || !(o.model ?? "gpt-6.2").trim() || !(o.effort ?? "high").trim()) throw new Error("identity, model and effort cannot be empty");
  return { ...o, projectPath: realpathSync(resolve(o.projectPath)), registryUrl: url.origin };
}
export function profileKey(o: ChatGPTOptions): string {
  return hash(["chatgpt", o.registryUrl, o.identity, o.projectPath]);
}
export function acceptsChatGPT(message: ChannelMessage, agentId: string, identity: string, now = Date.now()): boolean {
  return message.toAgentId === agentId && message.fromAgentId !== agentId &&
    (message.identity ?? "global") === identity &&
    message.expectsResponse === true && (message.kind === "chat" || message.kind === "task_request") &&
    (!message.expiresAt || message.expiresAt > now);
}
export function replyId(agentId: string, message: ChannelMessage): string {
  return "chatgpt-reply-" + hash([agentId, message.conversationId, message.messageId]);
}

function pythonPath(o: ChatGPTOptions): string {
  return o.python ?? resolve(homedir(), ".open-agent-bridge", "chatgpt-venv", "bin", "python");
}

export function runChatGPTWorker(o: ChatGPTOptions, mode: "login" | "doctor" | "turn" | "recover" | "bind",
                                 request?: object): Promise<WorkerResult> {
  return new Promise((resolveResult, reject) => {
    const args = [workerPath, mode, "--profile", profileKey(o)];
    if (mode === "recover") {
      const r = request as { messageId: string; url: string };
      args.push("--message-id", r.messageId, "--url", r.url);
    } else if (mode === "bind") {
      const r = request as { conversation: string; url: string };
      args.push("--conversation", r.conversation, "--url", r.url);
    }
    const child = spawn(pythonPath(o), args, {
      shell: false,
      stdio: [mode === "login" ? "inherit" : "pipe", "pipe", "inherit"],
      env: { ...process.env, PYTHONUNBUFFERED: "1",
        JOBOS_CHATGPT_MODEL: o.model ?? "gpt-6.2",
        JOBOS_CHATGPT_EFFORT: o.effort ?? "high",
        JOBOS_CHATGPT_ENFORCE_MODEL_EFFORT: "true" },
    });
    let output = "";
    let overflow = false;
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (output.length + chunk.length > 2_000_000) { overflow = true; return; }
      if (!overflow) output += chunk;
    });
    child.on("error", reject);
    child.on("close", () => {
      try {
        if (overflow) throw new Error("worker result too large");
        const result: unknown = JSON.parse(output);
        if (!result || typeof result !== "object" || typeof (result as WorkerResult).ok !== "boolean")
          throw new Error("invalid worker response");
        resolveResult(result as WorkerResult);
      } catch { reject(new Error("ChatGPT worker exited without a valid result; do not blindly resend")); }
    });
    if (mode !== "login") {
      child.stdin?.on("error", () => { /* close handler reports failure */ });
      child.stdin?.end(mode === "turn" ? JSON.stringify(request) : "");
    }
  });
}

export class ChatGPTBridgeService {
  readonly agentId: string;
  private readonly o: ChatGPTOptions;
  private readonly transport: ChannelTransport;
  private readonly runtime: ChannelClientRuntime;
  private readonly registry: RegistryClient;
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private stopped = false;
  private lease?: ChildProcess;
  private readonly active = new Map<string, ChannelMessage>();
  private readonly blockedUntil = new Map<string, number>();
  // Conversations with an unfinished ChatGPT request; a full registry sweep runs only at start,
  // on reconnect and every FULL_SCAN_MS, so idle polling does not read every conversation.
  private readonly watched = new Set<string>();
  private fullScanAt = 0;

  constructor(options: ChatGPTOptions) {
    this.o = normalizeChatGPTOptions(options);
    this.agentId = "client-chatgpt-" + profileKey(this.o).slice(0, 24);
    this.transport = new ChannelTransport({ registryUrl: this.o.registryUrl });
    this.runtime = new ChannelClientRuntime({ transport: this.transport });
    this.registry = new RegistryClient(this.o.registryUrl);
  }
  private async acquireLease(): Promise<void> {
    const child = spawn(pythonPath(this.o), [workerPath, "lease", "--profile", profileKey(this.o)],
      { shell: false, stdio: ["pipe", "pipe", "inherit"] });
    this.lease = child;
    await new Promise<void>((resolveLease, reject) => {
      let output = "";
      let granted = false;
      const timer = setTimeout(() => { child.stdin?.end(); reject(new Error("Provider lock timeout")); }, 10_000);
      child.stdin?.on("error", () => {});
      child.on("error", err => { clearTimeout(timer); reject(err); });
      child.on("close", () => {
        clearTimeout(timer);
        if (!granted) reject(new Error("ChatGPT provider lock refused or another instance is running"));
        else if (!this.stopped) void this.stop().catch(() => { process.exitCode = 1; });
      });
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        if (granted) return;
        output += chunk;
        if (!output.includes("\n")) return;
        clearTimeout(timer);
        try {
          if (JSON.parse(output.split("\n")[0]).ok !== true) throw new Error("lease refused");
          granted = true;
          resolveLease();
        } catch { child.stdin?.end(); reject(new Error("ChatGPT provider lock refused")); }
      });
    });
  }

  async start(): Promise<void> {
    await this.acquireLease();
    try {
      await this.startRegistered();
    } catch (err) {
      await this.stop();
      throw err;
    }
  }

  private async startRegistered(): Promise<void> {
    const ready = await runChatGPTWorker(this.o, "doctor");
    if (!ready.ok) throw new Error("ChatGPT not ready: " + ready.kind + ". Run chatgpt login explicitly if needed.");
    const projectName = basename(this.o.projectPath);
    this.runtime.on("channel.message", (message) => {
      if (!acceptsChatGPT(message, this.agentId, this.o.identity)) return;
      this.watched.add(message.conversationId);
      this.kick();
    });
    this.runtime.on("ws.open", () => { this.fullScanAt = 0; this.kick(); });
    await this.runtime.activateClient({
      agentId: this.agentId, name: "ChatGPT " + projectName, url: "", wsUrl: "", port: 0,
      projectPath: this.o.projectPath, projectName, projectType: "unknown",
      registeredAt: Date.now(), entryType: "client", identity: this.o.identity,
      clientInfo: { clientName: "chatgpt", clientVersion: "background-web" },
      card: { name: "ChatGPT " + projectName, description: "Dedicated headless ChatGPT Web reviewer",
        url: "", version: "0.1.0", protocolVersion: "0.3.0",
        capabilities: { streaming: false, pushNotifications: false, stateTransitionHistory: false },
        defaultInputModes: ["text"], defaultOutputModes: ["text"], skills: [] },
    });
    this.timer = setInterval(() => this.kick(), 15_000);
    this.kick();
  }
  private kick(): void {
    if (this.stopped || this.running) return;
    this.running = this.scan().catch((err: unknown) => {
      console.error("[chatgpt] registry scan failed:", err instanceof Error ? err.name : "error");
    }).finally(() => { this.running = undefined; });
  }
  private async scan(): Promise<void> {
    const full = Date.now() - this.fullScanAt >= FULL_SCAN_MS;
    const ids = full ? (await this.registry.listChannelConversations()).map(e => e.conversationId) : [...this.watched];
    if (full) this.fullScanAt = Date.now();
    for (const conversationId of ids) {
      if (this.stopped) return;
      const snap = await this.registry.getChannelConversation(conversationId);
      if (!snap) { this.watched.delete(conversationId); continue; }
      const terminal = new Set(snap.acknowledgements.filter(a => a.actorId === this.agentId &&
        (a.state === "answered" || a.state === "failed")).map(a => a.messageId));
      const open = snap.messages.some(m => acceptsChatGPT(m, this.agentId, this.o.identity) && !terminal.has(m.messageId));
      if (!open) { this.watched.delete(conversationId); continue; }
      this.watched.add(conversationId);
      for (const message of [...snap.messages].sort((a,b) => a.createdAt-b.createdAt)) {
        if (this.stopped) return;
        if (!acceptsChatGPT(message, this.agentId, this.o.identity) || terminal.has(message.messageId) ||
            this.active.has(message.messageId)) continue;
        if ((this.blockedUntil.get(message.messageId) ?? 0) > Date.now()) break;
        const existingReply = snap.messages.find(m => m.messageId === replyId(this.agentId, message) &&
          m.fromAgentId === this.agentId && m.toAgentId === message.fromAgentId && m.replyTo === message.messageId);
        if (existingReply) { await this.ack(message, "answered", "Recovered persisted reply"); continue; }
        this.active.set(message.messageId, message);
        try { if (!(await this.handle(message))) break; }
        finally { this.active.delete(message.messageId); }
      }
    }
  }
  private async ack(m: ChannelMessage, state: "delivered_to_bridge" | "answered" | "failed", detail: string): Promise<void> {
    await this.transport.postChannelAck({ conversationId: m.conversationId, messageId: m.messageId,
      actorId: this.agentId, actorType: "bridge", state, detail });
  }
  private async handle(m: ChannelMessage): Promise<boolean> {
    await this.ack(m, "delivered_to_bridge", "Queued for dedicated ChatGPT Web session");
    let result: WorkerResult;
    try {
      result = await runChatGPTWorker(this.o, "turn", {
        conversationId: m.conversationId, messageId: m.messageId, sender: m.fromAgentId,
        prompt: m.content, requiredTool: m.meta?.requiredTool ?? null,
        chatUrl: typeof m.meta?.chatUrl === "string" ? m.meta.chatUrl : null,
      });
    } catch {
      // A crash can occur after dispatch. Worker journal decides recovery next scan.
      this.blockedUntil.set(m.messageId, Date.now() + 60_000);
      return false;
    }
    if (!result.ok) {
      if (result.uncertain || result.recoverable || result.kind === "profile_busy") {
        console.error("[chatgpt] pending " + m.messageId + ": " + result.kind + "; no resend");
        this.blockedUntil.set(m.messageId, Date.now() + 60_000);
        return false;
      }
      await this.ack(m, "failed", "ChatGPT: " + (result.kind ?? "unknown_error") +
        (result.uncertain ? "; manual reconciliation required; not resent" : ""));
      this.blockedUntil.delete(m.messageId);
      return true;
    }
    if (typeof result.reply !== "string" || !result.reply.trim()) {
      await this.ack(m, "failed", "ChatGPT returned no verified response");
      return true;
    }
    // Stable message ID uses registry's existing idempotent create contract.
    await this.transport.postChannelMessage({
      messageId: replyId(this.agentId, m), conversationId: m.conversationId,
      fromAgentId: this.agentId, toAgentId: m.fromAgentId, replyTo: m.messageId,
      taskId: m.taskId, kind: "chat", content: result.reply, expectsResponse: false,
      identity: this.o.identity,
    });
    await this.ack(m, "answered", "Verified ChatGPT response");
    this.blockedUntil.delete(m.messageId);
    return true;
  }
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    // A graceful shutdown does not interrupt a streaming turn.
    await this.running;
    try { await this.runtime.destroyRuntime(); }
    finally { this.lease?.stdin?.end(); }
  }
}
