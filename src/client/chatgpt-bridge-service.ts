import { startJob } from "../shared/job-log.js";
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
  /** Require this model / effort before each send; unset keeps what ChatGPT has selected. */
  model?: string;
  effort?: string;
  maxParallel?: number;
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
/** Each ChatGPT tab costs ~400-600 MB of RAM; more asks wait in FIFO. Override: --max-parallel / OAB_CHATGPT_MAX_PARALLEL. */
export const DEFAULT_CHATGPT_PARALLEL = 3;
/** A worker that dies after it was ready is restarted at most this many times per hour. */
const MAX_WORKER_RESTARTS_PER_HOUR = 5;
export const BACKOFF_SCHEDULE_MS = [60_000, 120_000, 240_000, 480_000, 900_000] as const;
export const GIVE_UP_MS = 45 * 60_000;
const RETRY_DELAYS_MS = BACKOFF_SCHEDULE_MS;
const RETRY_LIMIT_MS = GIVE_UP_MS;

export interface RetryState {
  firstAt: number;
  attempts: number;
  nextAt: number;
}

export function nextBackoffMs(attempt: number): number {
  const idx = Math.max(0, Math.min(attempt, BACKOFF_SCHEDULE_MS.length - 1));
  return BACKOFF_SCHEDULE_MS[idx];
}

export function recordPendingRetry(
  prev: RetryState | undefined,
  now = Date.now(),
): { giveUp: boolean; state: RetryState } {
  const firstAt = prev?.firstAt ?? now;
  const attempts = (prev?.attempts ?? 0) + 1;
  if (now - firstAt >= GIVE_UP_MS) {
    return { giveUp: true, state: { firstAt, attempts, nextAt: Infinity } };
  }
  const delay = nextBackoffMs(attempts - 1);
  return { giveUp: false, state: { firstAt, attempts, nextAt: now + delay } };
}

export function chatGPTRetryAt(started: number, attempts: number, now: number): number {
  return Math.min(started + RETRY_LIMIT_MS, now + RETRY_DELAYS_MS[Math.min(attempts, RETRY_DELAYS_MS.length - 1)]!);
}
export const isChatGPTAuthFailure = (kind?: string): boolean => kind === "login_required" || kind === "challenge";
/** Exit code of a worker whose Chrome was closed; BROWSER_CLOSED in worker.py. */
const BROWSER_CLOSED = 75;
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const workerPath = fileURLToPath(new URL("../../drivers/chatgpt/worker.py", import.meta.url));

export function normalizeChatGPTOptions(o: ChatGPTOptions): ChatGPTOptions {
  const url = new URL(o.registryUrl);
  if (url.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new Error("ChatGPT provider requires a trusted loopback HTTP registry (use an SSH tunnel for remote access)");
  }
  if (!o.identity.trim()) throw new Error("identity cannot be empty");
  const maxParallel = o.maxParallel;
  if (maxParallel !== undefined && (!Number.isSafeInteger(maxParallel) || maxParallel < 1)) throw new Error("ChatGPT maxParallel must be a positive integer");
  return { ...o, maxParallel, projectPath: realpathSync(resolve(o.projectPath)), registryUrl: url.origin };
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

/** FIFO among eligible threads; an older ask on a busy thread does not
 * prevent an independent thread from using a free slot. */
export function readyChatGPTMessages(messages: readonly ChannelMessage[], activeThreads: ReadonlySet<string>,
                                     slots: number, blockedUntil: ReadonlyMap<string, number>, now = Date.now()): ChannelMessage[] {
  const seen = new Set(activeThreads);
  const ready: ChannelMessage[] = [];
  for (const m of [...messages].sort((a, b) => a.createdAt - b.createdAt || a.messageId.localeCompare(b.messageId))) {
    if (ready.length >= slots) break;
    if (seen.has(m.conversationId)) continue;
    seen.add(m.conversationId);
    if ((blockedUntil.get(m.messageId) ?? 0) <= now) ready.push(m);
  }
  return ready;
}

function workerEnv(o: ChatGPTOptions): NodeJS.ProcessEnv {
  // Playwright runs on this node, so its own 110 MB copy is not needed.
  return { PLAYWRIGHT_NODEJS_PATH: process.execPath, ...process.env, PYTHONUNBUFFERED: "1",
    JOBOS_CHATGPT_MODEL: o.model ?? "",
    JOBOS_CHATGPT_EFFORT: o.effort ?? "",
    JOBOS_CHATGPT_ENFORCE_MODEL_EFFORT: "true" };
}

function pythonPath(o: ChatGPTOptions): string {
  return o.python ?? resolve(homedir(), ".open-agent-bridge", "chatgpt-venv", "bin", "python");
}

export function runChatGPTWorker(o: ChatGPTOptions, mode: "login" | "doctor" | "turn" | "recover" | "bind" | "abandon",
                                 request?: object): Promise<WorkerResult> {
  return new Promise((resolveResult, reject) => {
    const args = [workerPath, mode, "--profile", profileKey(o)];
    if (mode === "recover") {
      const r = request as { messageId: string; url: string };
      args.push("--message-id", r.messageId, "--url", r.url);
    } else if (mode === "bind") {
      const r = request as { conversation: string; url: string };
      args.push("--conversation", r.conversation, "--url", r.url);
    } else if (mode === "abandon") {
      const r = request as { messageId?: string; conversation?: string };
      if (r.messageId) args.push("--message-id", r.messageId);
      if (r.conversation) args.push("--conversation", r.conversation);
    }
    const child = spawn(pythonPath(o), args, {
      shell: false,
      stdio: [mode === "login" ? "inherit" : "pipe", "pipe", "inherit"],
      env: workerEnv(o),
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
  private stopping?: Promise<void>;
  private worker?: ChildProcess;
  /** Set while Chrome is closed: it opens again only for a job. */
  private closed = false;
  private opening?: Promise<void>;
  private restarts: number[] = [];
  private rescan = false;
  private pauseKind?: string;
  private readonly pending = new Map<string, { resolve: (result: WorkerResult) => void; reject: (error: Error) => void; onText?: (text: string) => void }>();
  private readonly active = new Map<string, Promise<void>>();
  private readonly blockedUntil = new Map<string, number>();
  private readonly retryState = new Map<string, { started: number; attempts: number }>();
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
  private async startWorker(): Promise<void> {
    const child = spawn(pythonPath(this.o), [workerPath, "serve", "--profile", profileKey(this.o),
      ...(this.o.maxParallel === undefined ? [] : ["--max-parallel", String(this.o.maxParallel)])], {
      shell: false, stdio: ["pipe", "pipe", "inherit"], env: workerEnv(this.o),
    });
    this.worker = child;
    await new Promise<void>((resolveReady, rejectReady) => {
      let buffer = "";
      let ready = false;
      let ended = false;
      const timer = setTimeout(() => fail(new Error("ChatGPT worker startup timeout")), 180_000);
      const fail = (error: Error) => {
        if (ended) return;
        ended = true;
        clearTimeout(timer);
        rejectReady(error);
        for (const p of this.pending.values()) p.reject(error);
        this.pending.clear();
        child.stdin?.end();
        if (ready && !this.stopped) {
          if (child.exitCode === BROWSER_CLOSED) this.closeWorker(child);
          else this.restartWorker(child);
        }
      };
      child.on("error", fail);
      child.stdin?.on("error", fail);
      child.on("close", () => fail(new Error("ChatGPT worker exited; do not blindly resend")));
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        if (ended) return;
        buffer += chunk;
        for (;;) {
          const newline = buffer.indexOf("\n");
          if (newline < 0) {
            if (buffer.length > 2_000_000) fail(new Error("ChatGPT worker result too large"));
            return;
          }
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          try {
            if (line.length > 2_000_000) throw new Error("ChatGPT worker result too large");
            const value = JSON.parse(line);
            if (!ready) {
              if (value?.ok !== true) throw new Error("ChatGPT not ready: " + (value?.kind ?? "unknown_error") + ". Run chatgpt login explicitly if needed.");
              ready = true;
              if (isChatGPTAuthFailure(value.paused)) {
                this.pauseKind = value.paused;
                console.error("[chatgpt] provider paused: " + this.pauseKind + "; run chatgpt login explicitly");
              }
              clearTimeout(timer);
              resolveReady();
            } else {
              const p = this.pending.get(value?.id);
              if (p && typeof value.text === "string") { p.onText?.(value.text); continue; }
              if (!p || typeof value?.result?.ok !== "boolean") throw new Error("Invalid ChatGPT worker response");
              this.pending.delete(value.id);
              p.resolve(value.result as WorkerResult);
            }
          } catch (error) {
            fail(error instanceof Error ? error : new Error("Invalid ChatGPT worker response"));
            return;
          }
        }
      });
    });
  }

  /** The user quit Chrome (or it crashed): leave it closed until there is work. */
  private closeWorker(dead: ChildProcess): void {
    if (this.worker === dead) this.worker = undefined;
    this.closed = true;
    console.error("[chatgpt] Chrome was closed; it opens again for the next job");
  }

  /** Opens Chrome again if it was closed. */
  async open(): Promise<void> {
    if (!this.closed || this.stopped) return;
    await (this.opening ??= this.startWorker().then(() => { this.closed = false; }, async (err: unknown) => {
      console.error("[chatgpt] Chrome could not open:", err instanceof Error ? err.message : String(err));
      void this.stop().finally(() => { process.exitCode = 1; });
      throw err;
    }).finally(() => { this.opening = undefined; }));
  }

  /** The worker (and its Chrome) died after it was ready: start a fresh one instead of leaving the
   * peer registered but dead. In-flight asks were already failed as uncertain (never resent). A
   * worker that cannot start again, or crashes too often, stops the service as before. */
  private restartWorker(dead: ChildProcess): void {
    if (this.worker === dead) this.worker = undefined;
    const now = Date.now();
    this.restarts = this.restarts.filter(t => now - t < 3_600_000);
    if (this.restarts.length >= MAX_WORKER_RESTARTS_PER_HOUR) {
      console.error("[chatgpt] worker keeps dying; stopping");
      void this.stop().finally(() => { process.exitCode = 1; });
      return;
    }
    this.restarts.push(now);
    console.error("[chatgpt] worker exited; starting a fresh worker and browser in 5 s");
    setTimeout(() => {
      if (this.stopped) return;
      this.startWorker().then(() => this.kick(), (err: unknown) => {
        console.error("[chatgpt] worker restart failed:", err instanceof Error ? err.message : String(err));
        void this.stop().finally(() => { process.exitCode = 1; });
      });
    }, 5_000);
  }

  private async workerTurn(request: { messageId: string } & Record<string, unknown>, onText?: (text: string) => void): Promise<WorkerResult> {
    await this.open();
    return new Promise((resolveResult, reject) => {
      const input = this.worker?.stdin;
      if (!input?.writable || this.pending.has(request.messageId)) {
        reject(new Error("ChatGPT worker unavailable"));
        return;
      }
      this.pending.set(request.messageId, { resolve: resolveResult, reject, onText });
      input.write(JSON.stringify(request) + "\n", error => {
        if (error && this.pending.delete(request.messageId)) reject(error);
      });
    });
  }

  async start(): Promise<void> {
    try {
      await this.startWorker();
      if (this.stopped) throw new Error("ChatGPT worker stopped during startup");
      await this.startRegistered();
    } catch (err) {
      await this.stop();
      throw err;
    }
  }

  private async startRegistered(): Promise<void> {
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
    if (this.stopped) throw new Error("ChatGPT worker stopped during registration");
    this.timer = setInterval(() => this.kick(), 5_000);
    this.kick();
  }
  private kick(): void {
    if (this.stopped || !(this.worker || this.closed)) return;
    if (this.running) { this.rescan = true; return; }
    this.running = this.scan().catch((err: unknown) => {
      console.error("[chatgpt] registry scan failed:", err instanceof Error ? err.name : "error");
    }).finally(() => {
      this.running = undefined;
      if (this.rescan) { this.rescan = false; this.kick(); }
    });
  }
  private async scan(): Promise<void> {
    const full = Date.now() - this.fullScanAt >= FULL_SCAN_MS;
    const ids = full ? (await this.registry.listChannelConversations()).map(e => e.conversationId) : [...this.watched];
    if (full) this.fullScanAt = Date.now();
    const candidates: ChannelMessage[] = [];
    for (const conversationId of ids) {
      if (this.stopped) return;
      const snap = await this.registry.getChannelConversation(conversationId);
      if (!snap) { this.watched.delete(conversationId); continue; }
      const terminal = new Set(snap.acknowledgements.filter(a => a.actorId === this.agentId &&
        (a.state === "answered" || a.state === "failed")).map(a => a.messageId));
      for (const messageId of terminal) this.clearRetry(messageId);
      const open = snap.messages.some(m => acceptsChatGPT(m, this.agentId, this.o.identity) && !terminal.has(m.messageId));
      if (!open) { this.watched.delete(conversationId); continue; }
      this.watched.add(conversationId);
      if (this.active.has(conversationId)) continue;
      for (const message of [...snap.messages].sort((a,b) => a.createdAt-b.createdAt || a.messageId.localeCompare(b.messageId))) {
        if (this.stopped) return;
        if (!acceptsChatGPT(message, this.agentId, this.o.identity) || terminal.has(message.messageId)) continue;
        const existingReply = snap.messages.find(m => m.messageId === replyId(this.agentId, message) &&
          m.fromAgentId === this.agentId && m.toAgentId === message.fromAgentId && m.replyTo === message.messageId);
        if (existingReply) {
          await this.ack(message, "answered", "Recovered persisted reply");
          this.clearRetry(message.messageId);
          continue;
        }
        if (this.pauseKind) {
          await this.failPaused(message, this.pauseKind);
          continue;
        }
        const retry = this.retryState.get(message.messageId);
        if (retry && Date.now() - retry.started >= RETRY_LIMIT_MS) {
          await this.workerTurn({ action: "abandon", messageId: message.messageId, conversationId: message.conversationId });
          await this.ack(message, "failed", "ChatGPT: reconciliation timed out after 45m; not resent");
          this.clearRetry(message.messageId);
          continue;
        }
        // The earliest unanswered turn owns this thread's next slot, even
        // during a reconciliation cooldown.
        candidates.push(message);
        break;
      }
    }
    if (this.stopped) return;
    if (this.pauseKind) {
      for (const m of candidates) await this.failPaused(m, this.pauseKind);
      // A pause may have arrived after a thread was scanned; sweep its tail too.
      if (candidates.length) this.rescan = true;
      return;
    }
    const slots = (this.o.maxParallel ?? DEFAULT_CHATGPT_PARALLEL) - this.active.size;
    for (const m of readyChatGPTMessages(candidates, new Set(this.active.keys()), slots, this.blockedUntil)) {
      if (this.stopped) return;
      if (!this.pauseKind) await this.ack(m, "delivered_to_bridge", "Queued for dedicated ChatGPT Web session");
      if (this.stopped) return;
      const task = this.handle(m).catch((err: unknown) => {
        console.error("[chatgpt] turn failed:", err instanceof Error ? err.name : "error");
        this.deferRetry(m.messageId);
      }).finally(() => {
        this.active.delete(m.conversationId);
        this.kick();
      });
      this.active.set(m.conversationId, task);
    }
  }
  private clearRetry(messageId: string): void {
    this.blockedUntil.delete(messageId);
    this.retryState.delete(messageId);
  }
  private deferRetry(messageId: string): void {
    const now = Date.now();
    const retry = this.retryState.get(messageId) ?? { started: now, attempts: 0 };
    this.blockedUntil.set(messageId, chatGPTRetryAt(retry.started, retry.attempts, now));
    retry.attempts++;
    this.retryState.set(messageId, retry);
  }
  private async failPaused(m: ChannelMessage, kind: string, uncertain = false): Promise<void> {
    await this.ack(m, "failed", "ChatGPT: " + kind + "; provider paused; run chatgpt login explicitly" +
      (uncertain ? "; manual reconciliation required; not resent" : ""));
    this.clearRetry(m.messageId);
  }
  private async ack(m: ChannelMessage, state: "delivered_to_bridge" | "answered" | "failed", detail: string): Promise<void> {
    await this.transport.postChannelAck({ conversationId: m.conversationId, messageId: m.messageId,
      actorId: this.agentId, actorType: "bridge", state, detail });
  }
  private async handle(m: ChannelMessage): Promise<void> {
    if (this.pauseKind) { await this.failPaused(m, this.pauseKind); return; }
    let result: WorkerResult;
    const log = startJob({ id: m.messageId, who: "chatgpt", boss: m.fromAgentId.replace(/^cli-gpt-/, ""), chat: m.conversationId, prompt: m.content,
      ...(typeof m.meta?.project === "string" ? { project: m.meta.project } : {}) });
    try {
      result = await this.workerTurn({
        conversationId: m.conversationId, messageId: m.messageId, sender: m.fromAgentId,
        prompt: m.content, requiredTool: m.meta?.requiredTool ?? null,
        chatUrl: typeof m.meta?.chatUrl === "string" ? m.meta.chatUrl : null,
      }, answer => log({ answer }));
    } catch {
      // A crash can occur after dispatch. Worker journal decides recovery next scan.
      this.deferRetry(m.messageId);
      return;
    }
    log(result.ok ? { state: "answered", answer: result.reply ?? "" } : result.recoverable ? {} : { state: "failed", answer: result.kind ?? "unknown_error" });
    if (!result.ok) {
      if (isChatGPTAuthFailure(result.kind)) {
        if (!this.pauseKind) {
          this.pauseKind = result.kind!;
          console.error("[chatgpt] provider paused: " + this.pauseKind + "; run chatgpt login explicitly");
          this.kick();
        }
        await this.failPaused(m, this.pauseKind, result.uncertain);
        return;
      }
      if (this.pauseKind) {
        await this.failPaused(m, this.pauseKind, result.uncertain);
        return;
      }
      if (result.recoverable) {
        console.error("[chatgpt] pending " + m.messageId + ": " + result.kind + "; no resend");
        this.deferRetry(m.messageId);
        return;
      }
      await this.ack(m, "failed", "ChatGPT: " + (result.kind ?? "unknown_error") +
        (result.uncertain ? "; manual reconciliation required; not resent" : ""));
      this.clearRetry(m.messageId);
      return;
    }
    if (typeof result.reply !== "string" || !result.reply.trim()) {
      await this.ack(m, "failed", "ChatGPT returned no verified response");
      this.clearRetry(m.messageId);
      return;
    }
    // Stable message ID uses registry's existing idempotent create contract.
    await this.transport.postChannelMessage({
      messageId: replyId(this.agentId, m), conversationId: m.conversationId,
      fromAgentId: this.agentId, toAgentId: m.fromAgentId, replyTo: m.messageId,
      taskId: m.taskId, kind: "chat", content: result.reply, expectsResponse: false,
      identity: this.o.identity,
    });
    await this.ack(m, "answered", "Verified ChatGPT response");
    this.clearRetry(m.messageId);
    return;
  }
  stop(): Promise<void> {
    this.stopped = true;
    return this.stopping ??= this.shutdown();
  }
  private async shutdown(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    // Drain admitted asks, then close stdin so the worker tears down Chrome.
    await this.running;
    await Promise.all(this.active.values());
    const child = this.worker;
    try { await this.runtime.destroyRuntime(); }
    finally {
      if (child && child.exitCode === null && child.signalCode === null) {
        const closed = new Promise<void>(resolveClosed => child.once("close", () => resolveClosed()));
        child.stdin?.end();
        await closed;
      }
    }
  }
}
