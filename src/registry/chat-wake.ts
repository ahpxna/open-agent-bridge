import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { codexAllowed, loadCodexPolicy, type CodexPolicy } from "../gemini-web/codex-policy.js";

export const DEFAULT_WAKE_MAX_TRANSCRIPT_BYTES = 2_000_000;
export const DEFAULT_WAKE_COOLDOWN_MS = 10 * 60_000;
export const DEFAULT_WAKE_DAILY_CAP = 20;
export const DEFAULT_WAKE_TIMEOUT_MS = 15 * 60_000;
export const TRANSCRIPT_QUIET_WINDOW_MS = 5 * 60_000;
const DAY_WINDOW_MS = 24 * 60 * 60_000;

export const WAKE_PROMPT =
  "You have pending Agent Bridge messages queued for this session. " +
  "Call channel_inbox(pendingOnly=true) to read them and answer each message that expects a response with reply.";

const FORBIDDEN_FLAGS = new Set([
  "--dangerously-skip-permissions",
  "--permission-mode",
  "bypassPermissions",
  "--yolo",
  "--full-auto",
  "--dangerously-bypass-approvals-and-sandbox",
  "danger-full-access",
]);

export const wakePolicySchema = z
  .object({
    enabled: z.boolean().optional(),
    maxTranscriptBytes: z.number().int().positive().max(100_000_000).optional(),
    cooldownMs: z.number().int().nonnegative().optional(),
    dailyCap: z.number().int().nonnegative().optional(),
    timeoutMs: z.number().int().positive().max(4 * 60 * 60_000).optional(),
    claudeBin: z.string().min(1).optional(),
    oabBin: z.string().min(1).optional(),
    wakeOnExpectsResponse: z.boolean().optional(),
  })
  .strict();

export interface WakePolicy {
  enabled: boolean;
  maxTranscriptBytes: number;
  cooldownMs: number;
  dailyCap: number;
  timeoutMs: number;
  claudeBin: string;
  oabBin: string;
  /** A message that waits for an answer asks for a guarded wake of an offline chat unless the
   *  sender passes wakeIfOffline=false. */
  wakeOnExpectsResponse: boolean;
}

export interface LoadedWakePolicy {
  valid: boolean;
  policy: WakePolicy;
  error?: string;
}

export type WakeRefusalReason =
  | "recursive-wake"
  | "policy-disabled"
  | "policy-invalid"
  | "unsupported-provider"
  | "live-in-registry"
  | "claude-identity-socket"
  | "process-active"
  | "transcript-missing"
  | "transcript-recently-modified"
  | "transcript-too-large"
  | "wake-lock-active"
  | "cooldown"
  | "daily-cap"
  | "provider-outage"
  | "codex-policy";

export type WakeOutcome = "running" | "succeeded" | "failed" | "timeout" | "refused";

export interface WakeUsage {
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_input_tokens: number | null;
  cache_creation_input_tokens: number | null;
  total_cost_usd: number | null;
}

export interface WakeRunRecord extends WakeUsage {
  id: number;
  session_key: string;
  provider: "claude" | "codex";
  trigger_message_ids: string[];
  started_at: number;
  finished_at: number | null;
  outcome: WakeOutcome;
  exit_code: number | null;
  refusal_reason: string | null;
}

export interface WakeDecision {
  started: boolean;
  sessionKey: string;
  provider: "claude" | "codex";
  sessionId: string;
  runId?: number;
  reason?: WakeRefusalReason | string;
  command?: { binary: string; args: string[]; cwd: string };
  completion?: Promise<WakeRunRecord>;
}

export interface ProcessProbe {
  listProcessArgs?: () => Promise<string[]> | string[];
  listOpenFileHolders?: (filePath: string) => Promise<string[]> | string[];
  isSocketLive?: (socketPath: string) => Promise<boolean> | boolean;
}

export interface WakeSpawnerInput {
  provider: "claude" | "codex";
  sessionId: string;
  binary: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdinPrompt: string;
  timeoutMs: number;
}

export interface WakeSpawnerResult {
  exitCode: number | null;
  timedOut?: boolean;
  stdout: string;
  stderr: string;
}

export type WakeSpawner = (input: WakeSpawnerInput) => Promise<WakeSpawnerResult>;

export interface ChatWakeOptions {
  home?: string;
  runtimeDir?: string;
  wakePolicyPath?: string;
  codexPolicyPath?: string;
  claudeProjectsRoot?: string;
  codexRoot?: string;
  claudeIdentitiesDir?: string;
  nativeDbPath?: string;
  now?: () => number;
  probe?: ProcessProbe;
  spawner?: WakeSpawner;
  notifyUser?: (title:string,body:string)=>void;
  codexPolicyLoader?: () => CodexPolicy;
  hasProviderOutage?: (provider: "claude" | "codex", identity?: string) => boolean | Promise<boolean>;
}

function expandHomePath(p: string, home: string): string {
  if (p === "~") return home;
  if (p.startsWith("~/")) return join(home, p.slice(2));
  return resolve(p);
}

export function defaultWakePolicy(home = homedir()): WakePolicy {
  return {
    enabled: true,
    maxTranscriptBytes: DEFAULT_WAKE_MAX_TRANSCRIPT_BYTES,
    cooldownMs: DEFAULT_WAKE_COOLDOWN_MS,
    dailyCap: DEFAULT_WAKE_DAILY_CAP,
    timeoutMs: DEFAULT_WAKE_TIMEOUT_MS,
    claudeBin: join(home, ".local", "bin", "claude"),
    oabBin: join(home, ".local", "bin", "oab"),
    wakeOnExpectsResponse: true,
  };
}

/** Every Codex home whose threads are chats: CODEX_HOME (or ~/.codex), ~/.codex, the Codex CLI's
 *  own ~/.codex-cli and any OAB_EXTRA_CODEX_ROOTS (colon-separated). */
export function defaultCodexRoots(home = homedir(), env: NodeJS.ProcessEnv = process.env): string[] {
  const extra = (env.OAB_EXTRA_CODEX_ROOTS ?? "").split(":").filter(Boolean);
  return [...new Set([env.CODEX_HOME || join(home, ".codex"), join(home, ".codex"), join(home, ".codex-cli"), ...extra])];
}

export function loadWakePolicy(policyPath?: string, home = homedir()): LoadedWakePolicy {
  const defaults = defaultWakePolicy(home);
  const resolvedPath = policyPath ?? join(home, "AgentBridge", "runtime", "wake-policy.json");
  if (!existsSync(resolvedPath)) return { valid: true, policy: defaults };
  try {
    const st = lstatSync(resolvedPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > 2_000_000) {
      return { valid: false, policy: { ...defaults, enabled: false }, error: "Invalid wake-policy file" };
    }
    const raw = JSON.parse(readFileSync(resolvedPath, "utf8")) as unknown;
    const parsed = wakePolicySchema.safeParse(raw);
    if (!parsed.success) {
      return { valid: false, policy: { ...defaults, enabled: false }, error: parsed.error.message };
    }
    const data = parsed.data;
    return {
      valid: true,
      policy: {
        enabled: data.enabled ?? defaults.enabled,
        maxTranscriptBytes: data.maxTranscriptBytes ?? defaults.maxTranscriptBytes,
        cooldownMs: data.cooldownMs ?? defaults.cooldownMs,
        dailyCap: data.dailyCap ?? defaults.dailyCap,
        timeoutMs: data.timeoutMs ?? defaults.timeoutMs,
        claudeBin: data.claudeBin ? expandHomePath(data.claudeBin, home) : defaults.claudeBin,
        oabBin: data.oabBin ? expandHomePath(data.oabBin, home) : defaults.oabBin,
        wakeOnExpectsResponse: data.wakeOnExpectsResponse ?? defaults.wakeOnExpectsResponse,
      },
    };
  } catch (err) {
    return {
      valid: false,
      policy: { ...defaults, enabled: false },
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function assertNoForbiddenFlags(args: string[]): void {
  for (const arg of args) {
    if (FORBIDDEN_FLAGS.has(arg)) {
      throw new Error(`Forbidden permission or sandbox flag in wake command: ${arg}`);
    }
  }
}

export function buildClaudeWakeCommand(claudeBin: string, sessionId: string): { binary: string; args: string[] } {
  const args = ["--resume", sessionId, "-p", "--output-format", "json"];
  assertNoForbiddenFlags(args);
  return { binary: claudeBin, args };
}

export function buildCodexWakeCommand(oabBin: string, threadId: string): { binary: string; args: string[] } {
  const args = ["codex", "run", "--", "exec", "resume", threadId, "-"];
  assertNoForbiddenFlags(args);
  return { binary: oabBin, args };
}

function numOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function parseWakeUsage(stdout: string): WakeUsage {
  const result: WakeUsage = {
    input_tokens: null,
    output_tokens: null,
    cache_read_input_tokens: null,
    cache_creation_input_tokens: null,
    total_cost_usd: null,
  };
  if (!stdout || !stdout.trim()) return result;

  const candidates: Array<Record<string, unknown>> = [];
  const trimmed = stdout.trim();
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      candidates.push(parsed as Record<string, unknown>);
    } else if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (item && typeof item === "object" && !Array.isArray(item)) candidates.push(item as Record<string, unknown>);
      }
    }
  } catch {
    for (const line of trimmed.split("\n")) {
      const l = line.trim();
      if (!l.startsWith("{")) continue;
      try {
        const obj = JSON.parse(l) as unknown;
        if (obj && typeof obj === "object" && !Array.isArray(obj)) candidates.push(obj as Record<string, unknown>);
      } catch {
        // Ignore non-JSON lines
      }
    }
  }

  for (const obj of candidates) {
    const usage =
      obj.usage && typeof obj.usage === "object" && !Array.isArray(obj.usage)
        ? (obj.usage as Record<string, unknown>)
        : undefined;
    const inTok = numOrNull(usage?.input_tokens) ?? numOrNull(obj.input_tokens);
    const outTok = numOrNull(usage?.output_tokens) ?? numOrNull(obj.output_tokens);
    const cacheRead = numOrNull(usage?.cache_read_input_tokens) ?? numOrNull(obj.cache_read_input_tokens);
    const cacheCreate = numOrNull(usage?.cache_creation_input_tokens) ?? numOrNull(obj.cache_creation_input_tokens);
    const cost = numOrNull(obj.total_cost_usd) ?? numOrNull(obj.cost_usd) ?? numOrNull(usage?.total_cost_usd);
    if (inTok !== null) result.input_tokens = inTok;
    if (outTok !== null) result.output_tokens = outTok;
    if (cacheRead !== null) result.cache_read_input_tokens = cacheRead;
    if (cacheCreate !== null) result.cache_creation_input_tokens = cacheCreate;
    if (cost !== null) result.total_cost_usd = cost;
  }
  return result;
}

export function defaultProcessProbe(): ProcessProbe {
  return {
    listProcessArgs(): string[] {
      const out = execFileSync("ps", ["-ax", "-o", "pid=,command="], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 5_000,
      });
      const selfPid = String(process.pid);
      return out
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => {
          if (!line) return false;
          const m = /^(\d+)\s+/.exec(line);
          return !(m && m[1] === selfPid);
        });
    },
    listOpenFileHolders(filePath: string): string[] {
      try {
        const out = execFileSync("lsof", ["-F", "p", "--", filePath], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          timeout: 5_000,
        });
        return out
          .split("\n")
          .map((l) => l.trim())
          .filter((l) => l.startsWith("p") && l.length > 1);
      } catch (err) {
        const e = err as { status?: number; stdout?: string | Buffer };
        const out = typeof e.stdout === "string" ? e.stdout : Buffer.isBuffer(e.stdout) ? e.stdout.toString("utf8") : "";
        if (e.status === 1 && !out.trim()) return [];
        throw err;
      }
    },
    isSocketLive(socketPath: string): Promise<boolean> {
      if (!existsSync(socketPath)) return Promise.resolve(false);
      return new Promise((resolvePromise) => {
        let settled = false;
        const finish = (ok: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          sock.destroy();
          resolvePromise(ok);
        };
        const timer = setTimeout(() => finish(false), 1_000);
        const sock = createConnection(socketPath, () => finish(true));
        sock.on("error", () => finish(false));
      });
    },
  };
}

export function defaultWakeSpawner(input: WakeSpawnerInput): Promise<WakeSpawnerResult> {
  assertNoForbiddenFlags(input.args);
  return new Promise((resolvePromise, rejectPromise) => {
    let child: ChildProcess;
    try {
      child = spawn(input.binary, input.args, {
        cwd: input.cwd,
        env: input.env,
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      rejectPromise(err);
      return;
    }

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const killGroup = () => {
      if (child.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
          return;
        } catch {
          // Fall back to direct kill
        }
      }
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, input.timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = (stdout + chunk.toString("utf8")).slice(-256_000);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-64_000);
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(err);
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({ exitCode: code, timedOut, stdout, stderr });
    });

    if (child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(input.stdinPrompt);
    }
  });
}

function claudeProjectSlug(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

/** A Codex thread's id and start folder from its rollout's session_meta, in any Codex home. A
 *  headless `codex exec` on another home (~/.codex-cli) has no daemon this process can ask. */
export function codexRolloutThread(threadId: string, roots = defaultCodexRoots()): { id: string; cwd: string } | undefined {
  for (const file of roots.flatMap((root) => collectRollouts(join(root, "sessions"), threadId))) {
    let fd: number | undefined;
    try {
      fd = openSync(file, "r");
      const buf = Buffer.alloc(256 * 1024);
      const first = buf.toString("utf8", 0, readSync(fd, buf, 0, buf.length, 0)).split("\n", 1)[0];
      const rec = JSON.parse(first) as { type?: string; payload?: { id?: unknown; cwd?: unknown } };
      if (rec.type === "session_meta" && rec.payload?.id === threadId && typeof rec.payload.cwd === "string") {
        return { id: threadId, cwd: rec.payload.cwd };
      }
    } catch {
      // Unreadable or still being written: try the next home.
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
  return undefined;
}

function collectRollouts(dir: string, sessionId: string, depth = 0): string[] {
  if (depth > 5 || !existsSync(dir)) return [];
  const matches: string[] = [];
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        matches.push(...collectRollouts(full, sessionId, depth + 1));
      } else if (
        entry.isFile() &&
        entry.name.endsWith(".jsonl") &&
        (entry.name === `${sessionId}.jsonl` || entry.name.endsWith(`-${sessionId}.jsonl`))
      ) {
        matches.push(full);
      }
    }
  } catch {
    // Ignore unreadable directories
  }
  return matches;
}

export class ChatWakeManager {
  private readonly db: DatabaseSync;
  private readonly options: ChatWakeOptions;
  private readonly probe: Required<ProcessProbe>;
  private readonly spawner: WakeSpawner;

  constructor(dbOrPath: DatabaseSync | string, options: ChatWakeOptions = {}) {
    if (typeof dbOrPath === "string") {
      mkdirSync(dirname(dbOrPath), { recursive: true });
      this.db = new DatabaseSync(dbOrPath);
      this.db.exec("PRAGMA journal_mode = WAL");
      this.db.exec("PRAGMA busy_timeout = 5000");
    } else {
      this.db = dbOrPath;
    }
    this.options = options;
    const defaults = defaultProcessProbe();
    this.probe = {
      listProcessArgs: options.probe?.listProcessArgs ?? defaults.listProcessArgs!,
      listOpenFileHolders: options.probe?.listOpenFileHolders ?? defaults.listOpenFileHolders!,
      isSocketLive: options.probe?.isSocketLive ?? defaults.isSocketLive!,
    };
    this.spawner = options.spawner ?? defaultWakeSpawner;
    this.initSchema();
    this.db.exec('CREATE TABLE IF NOT EXISTS wake_notices(session_key TEXT PRIMARY KEY,notified_at INTEGER NOT NULL)');
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS wake_locks (
        lock_key TEXT PRIMARY KEY,
        session_key TEXT NOT NULL,
        provider TEXT NOT NULL,
        pid INTEGER,
        acquired_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS wake_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_key TEXT NOT NULL,
        provider TEXT NOT NULL,
        trigger_message_ids TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        outcome TEXT NOT NULL,
        exit_code INTEGER,
        refusal_reason TEXT,
        input_tokens INTEGER,
        output_tokens INTEGER,
        cache_read_input_tokens INTEGER,
        cache_creation_input_tokens INTEGER,
        total_cost_usd REAL
      );
      CREATE INDEX IF NOT EXISTS idx_wake_runs_session
        ON wake_runs (session_key, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_wake_runs_started
        ON wake_runs (started_at DESC);
    `);
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private home(): string {
    return this.options.home ?? homedir();
  }

  private runtimeDir(): string {
    return this.options.runtimeDir ?? join(this.home(), "AgentBridge", "runtime");
  }

  private wakePolicyPath(): string {
    return this.options.wakePolicyPath ?? join(this.runtimeDir(), "wake-policy.json");
  }

  private codexPolicyPath(): string {
    return this.options.codexPolicyPath ?? join(this.runtimeDir(), "codex-policy.json");
  }

  private claudeProjectsRoot(): string {
    return (
      this.options.claudeProjectsRoot ??
      process.env.OAB_CLAUDE_PROJECTS_ROOT ??
      join(process.env.CLAUDE_CONFIG_DIR ?? join(this.home(), ".claude"), "projects")
    );
  }

  private codexRoots(): string[] {
    const explicit = this.options.codexRoot ?? process.env.OAB_CODEX_ROOT;
    return explicit ? [explicit] : defaultCodexRoots(this.home());
  }

  /** The Codex home a thread's rollout lives in, so its wake runs on that home's login. */
  private codexHomeOf(transcript: string): string | undefined {
    return this.codexRoots().find((root) => transcript.startsWith(join(root, "sessions") + sep));
  }

  private claudeIdentitiesDir(): string {
    return this.options.claudeIdentitiesDir ?? join(this.runtimeDir(), "claude-identities");
  }

  private nativeDbPath(): string {
    return (
      this.options.nativeDbPath ??
      `${process.env.OAB_GEMINI_STATE ?? join(this.runtimeDir(), "gemini-web.sqlite")}.native.sqlite`
    );
  }

  findTranscriptPath(params: {
    provider: "claude" | "codex";
    sessionId: string;
    cwd: string;
    transcriptPath?: string;
  }): string | null {
    if (params.transcriptPath && existsSync(params.transcriptPath)) return params.transcriptPath;
    if (params.provider === "claude") {
      const root = this.claudeProjectsRoot();
      if (!existsSync(root)) return null;
      const slugPath = join(root, claudeProjectSlug(params.cwd), `${params.sessionId}.jsonl`);
      if (existsSync(slugPath)) return slugPath;
      const directPath = join(root, `${params.sessionId}.jsonl`);
      if (existsSync(directPath)) return directPath;
      try {
        for (const entry of readdirSync(root, { withFileTypes: true })) {
          if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
          const candidate = join(root, entry.name, `${params.sessionId}.jsonl`);
          if (existsSync(candidate)) return candidate;
        }
      } catch {
        return null;
      }
      return null;
    }

    const matches = this.codexRoots().flatMap((root) => collectRollouts(join(root, "sessions"), params.sessionId));
    if (matches.length === 0) return null;
    matches.sort((a, b) => {
      try {
        return statSync(b).mtimeMs - statSync(a).mtimeMs;
      } catch {
        return 0;
      }
    });
    return matches[0] ?? null;
  }

  private async hasLiveClaudeIdentitySocket(sessionId: string): Promise<boolean> {
    const dir = this.claudeIdentitiesDir();
    if (!existsSync(dir)) return false;

    let entries: string[];
    try {
      entries = readdirSync(dir).filter((f) => f.endsWith(".json") && !f.startsWith("."));
    } catch {
      return true;
    }

    const matchingStems: string[] = [];
    const explicitSocketPaths: string[] = [];

    for (const name of entries) {
      const fullPath = join(dir, name);
      try {
        const rec = JSON.parse(readFileSync(fullPath, "utf8")) as Record<string, unknown>;
        const recSession = typeof rec.sessionId === "string" ? rec.sessionId.replace(/^local_/, "") : "";
        if (recSession !== sessionId) continue;
        if (rec.live === true) return true;
        const explicitSocket =
          typeof rec.socketPath === "string"
            ? rec.socketPath
            : typeof rec.socket === "string"
              ? rec.socket
              : undefined;
        if (explicitSocket) explicitSocketPaths.push(explicitSocket);
        else matchingStems.push(basename(name, ".json"));
      } catch {
        return true;
      }
    }

    for (const sockPath of explicitSocketPaths) {
      try {
        if (await this.probe.isSocketLive(sockPath)) return true;
      } catch {
        return true;
      }
    }

    if (matchingStems.length === 0) return false;

    const stemSet = new Set(matchingStems);
    const searchRoots = new Set<string>([dir, dirname(dir), dirname(dirname(dir)), tmpdir(), "/tmp"]);
    try {
      searchRoots.add(realpathSync(tmpdir()));
    } catch {
      // Ignore
    }

    const candidateSockets = new Set<string>();
    const scanDir = (d: string, depth: number) => {
      if (depth > 1 || !existsSync(d)) return;
      try {
        for (const entry of readdirSync(d, { withFileTypes: true })) {
          if (entry.name.startsWith(".")) continue;
          const p = join(d, entry.name);
          const h1 = createHash("sha256").update(p).digest("hex");
          if (stemSet.has(h1)) candidateSockets.add(p);
          if (entry.isDirectory() && depth < 1 && /^(?:claude|oab|cc-socks)/i.test(entry.name)) {
            scanDir(p, depth + 1);
          }
        }
      } catch {
        // Ignore unreadable tmp subdirectories
      }
    };

    for (const root of searchRoots) scanDir(root, 0);

    for (const sockPath of candidateSockets) {
      try {
        if (await this.probe.isSocketLive(sockPath)) return true;
      } catch {
        return true;
      }
    }
    return false;
  }

  private async checkProviderOutage(provider: "claude" | "codex", identity = "global"): Promise<boolean> {
    if (this.options.hasProviderOutage) {
      try {
        return await this.options.hasProviderOutage(provider, identity);
      } catch {
        return true;
      }
    }
    const now = this.now();
    const nativePath = this.nativeDbPath();
    if (existsSync(nativePath)) {
      let db: DatabaseSync | null = null;
      try {
        db = new DatabaseSync(nativePath, { readOnly: true });
        const table = db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'native_availability'")
          .get() as { name?: string } | undefined;
        if (table?.name === "native_availability") {
          const rows = db.prepare("SELECT body FROM native_availability").all() as Array<{ body: string }>;
          for (const row of rows) {
            const state = JSON.parse(String(row.body)) as { provider?: string; expiresAt?: number; identity?: string };
            if (
              state.provider === provider &&
              typeof state.expiresAt === "number" &&
              state.expiresAt > now &&
              (state.identity === undefined || state.identity === identity)
            ) {
              return true;
            }
          }
        }
      } catch {
        return true;
      } finally {
        try {
          db?.close();
        } catch {
          // Ignore
        }
      }
    }

    const workerStatusPath = join(this.runtimeDir(), "worker-status.json");
    if (existsSync(workerStatusPath)) {
      try {
        const raw = JSON.parse(readFileSync(workerStatusPath, "utf8")) as Record<string, unknown>;
        const out = raw.out && typeof raw.out === "object" ? (raw.out as Record<string, unknown>) : undefined;
        const entry = out?.[provider] as { expiresAt?: number; state?: string } | undefined;
        if (entry && entry.state === "out" && typeof entry.expiresAt === "number" && entry.expiresAt > now) {
          return true;
        }
      } catch {
        return true;
      }
    }
    return false;
  }

  private recordRefusal(params: {
    sessionKey: string;
    provider: "claude" | "codex";
    triggerMessageIds: string[];
    now: number;
    reason: WakeRefusalReason;
  }): WakeDecision {
    const res = this.db
      .prepare(`
        INSERT INTO wake_runs (
          session_key, provider, trigger_message_ids, started_at, finished_at, outcome, exit_code, refusal_reason
        ) VALUES (?, ?, ?, ?, ?, 'refused', NULL, ?)
      `)
      .run(params.sessionKey, params.provider, JSON.stringify(params.triggerMessageIds), params.now, params.now, params.reason);
    const [provider, sessionId] = params.sessionKey.split(":") as ["claude" | "codex", string];
    return {
      started: false,
      sessionKey: params.sessionKey,
      provider,
      sessionId,
      runId: Number(res.lastInsertRowid),
      reason: params.reason,
    };
  }

  async maybeWake(params: {
    provider: "claude" | "codex";
    sessionId: string;
    cwd: string;
    originPath?: string;
    transcriptPath?: string;
    identity?: string;
    triggerMessageIds: string[];
    isLiveInRegistry: boolean;
    senderWakeRun?: boolean;
    /** What the woken chat is told instead of "read your inbox". */
    prompt?: string;
  }): Promise<WakeDecision> {
    const now = this.now();
    const sessionKey = `${params.provider}:${params.sessionId}`;

    if (params.senderWakeRun || process.env.OAB_WAKE_RUN === "1") {
      return this.recordRefusal({ sessionKey, provider: params.provider, triggerMessageIds: params.triggerMessageIds, now, reason: "recursive-wake" });
    }

    const loadedPolicy = loadWakePolicy(this.wakePolicyPath(), this.home());
    if (!loadedPolicy.valid) {
      return this.recordRefusal({ sessionKey, provider: params.provider, triggerMessageIds: params.triggerMessageIds, now, reason: "policy-invalid" });
    }
    const { policy } = loadedPolicy;
    if (!policy.enabled) {
      return this.recordRefusal({ sessionKey, provider: params.provider, triggerMessageIds: params.triggerMessageIds, now, reason: "policy-disabled" });
    }

    if (params.provider !== "claude" && params.provider !== "codex") {
      return this.recordRefusal({ sessionKey, provider: params.provider, triggerMessageIds: params.triggerMessageIds, now, reason: "unsupported-provider" });
    }

    if (params.isLiveInRegistry) {
      return this.recordRefusal({ sessionKey, provider: params.provider, triggerMessageIds: params.triggerMessageIds, now, reason: "live-in-registry" });
    }

    if (params.provider === "codex") {
      let codexPol: CodexPolicy;
      try {
        codexPol = this.options.codexPolicyLoader ? this.options.codexPolicyLoader() : loadCodexPolicy(this.codexPolicyPath());
      } catch {
        codexPol = { allowProjects: [], effort: { confirm: "medium", audit: "high", default: "high" } };
      }
      const allowedCwd = codexAllowed(codexPol, params.cwd);
      const allowedOrigin = params.originPath ? codexAllowed(codexPol, params.originPath) : false;
      if (!allowedCwd && !allowedOrigin) {
        return this.recordRefusal({ sessionKey, provider: params.provider, triggerMessageIds: params.triggerMessageIds, now, reason: "codex-policy" });
      }
    }

    if (await this.checkProviderOutage(params.provider, params.identity ?? "global")) {
      return this.recordRefusal({ sessionKey, provider: params.provider, triggerMessageIds: params.triggerMessageIds, now, reason: "provider-outage" });
    }

    if (params.provider === "claude" && (await this.hasLiveClaudeIdentitySocket(params.sessionId))) {
      return this.recordRefusal({ sessionKey, provider: params.provider, triggerMessageIds: params.triggerMessageIds, now, reason: "claude-identity-socket" });
    }

    const transcript = this.findTranscriptPath({
      provider: params.provider,
      sessionId: params.sessionId,
      cwd: params.cwd,
      transcriptPath: params.transcriptPath,
    });
    if (!transcript) {
      return this.recordRefusal({ sessionKey, provider: params.provider, triggerMessageIds: params.triggerMessageIds, now, reason: "transcript-missing" });
    }

    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(transcript);
    } catch {
      return this.recordRefusal({ sessionKey, provider: params.provider, triggerMessageIds: params.triggerMessageIds, now, reason: "transcript-missing" });
    }

    if (stat.size > policy.maxTranscriptBytes) {
      // Preserve the original inbox and session. Oversized transcripts need a human
      // to reopen that exact chat; a silent refusal must not hide its pending work.
      const prior=this.db.prepare('SELECT notified_at FROM wake_notices WHERE session_key=?').get(sessionKey) as {notified_at:number}|undefined;
      if(!prior||now-prior.notified_at>=DAY_WINDOW_MS){
        const notice=`Agent Bridge blocker: ${params.provider} chat ${params.sessionId} in ${params.cwd} has pending messages (${params.triggerMessageIds.join(', ')}), but automatic wake was refused: transcript-too-large (${stat.size} bytes). Open this exact chat and read channel_inbox(pendingOnly=true); answer with each original reply route. Queued messages remain intact. No chat was forked, renamed or deleted.`;
        try{
          mkdirSync(this.runtimeDir(),{recursive:true,mode:0o700});
          appendFileSync(join(this.runtimeDir(),'progress-inbox.md'),`\n## ${new Date(now).toISOString()}\n${notice}\n`,{mode:0o600});
          this.db.prepare('INSERT OR REPLACE INTO wake_notices VALUES(?,?)').run(sessionKey,now);
        }catch(e){console.error(`[Chat wake] ${notice}; notice persistence failed: ${String(e)}`);}
        if(this.options.notifyUser)this.options.notifyUser('Agent Bridge: messages need attention',notice);
        else if(process.platform==='darwin'){
          const child=spawn('/usr/bin/osascript',['-e','on run argv\ndisplay notification (item 2 of argv) with title (item 1 of argv)\nend run','Agent Bridge: messages need attention',`${params.provider} chat ${params.sessionId.slice(0,8)} in ${basename(params.cwd)} cannot wake (transcript too large). Reopen the exact chat and read its bridge inbox. See AgentBridge/runtime/progress-inbox.md.`],{stdio:'ignore',detached:true});
          child.on('error',e=>console.error('[Chat wake] user notification failed: '+String(e)));child.unref();
        }
      }
      return this.recordRefusal({ sessionKey, provider: params.provider, triggerMessageIds: params.triggerMessageIds, now, reason: "transcript-too-large" });
    }

    if (now - stat.mtimeMs < TRANSCRIPT_QUIET_WINDOW_MS) {
      return this.recordRefusal({ sessionKey, provider: params.provider, triggerMessageIds: params.triggerMessageIds, now, reason: "transcript-recently-modified" });
    }

    try {
      const argsList = await this.probe.listProcessArgs();
      const needle = params.sessionId.toLowerCase();
      if (argsList.some((line) => line.toLowerCase().includes(needle))) {
        return this.recordRefusal({ sessionKey, provider: params.provider, triggerMessageIds: params.triggerMessageIds, now, reason: "process-active" });
      }
      const holders = await this.probe.listOpenFileHolders(transcript);
      if (holders.length > 0) {
        return this.recordRefusal({ sessionKey, provider: params.provider, triggerMessageIds: params.triggerMessageIds, now, reason: "process-active" });
      }
    } catch {
      return this.recordRefusal({ sessionKey, provider: params.provider, triggerMessageIds: params.triggerMessageIds, now, reason: "process-active" });
    }

    let runId = 0;
    let refusalReason: WakeRefusalReason | null = null;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM wake_locks WHERE expires_at <= ?").run(now);
      const existingLock = this.db.prepare("SELECT session_key FROM wake_locks LIMIT 1").get() as { session_key: string } | undefined;
      if (existingLock) refusalReason = "wake-lock-active";

      if (!refusalReason && policy.cooldownMs > 0) {
        const recentSessionRun = this.db
          .prepare(`
            SELECT id FROM wake_runs
            WHERE session_key = ? AND outcome != 'refused' AND COALESCE(finished_at, started_at) > ?
            LIMIT 1
          `)
          .get(sessionKey, now - policy.cooldownMs) as { id: number } | undefined;
        if (recentSessionRun) refusalReason = "cooldown";
      }

      if (!refusalReason) {
        const countRow = this.db
          .prepare("SELECT COUNT(*) AS cnt FROM wake_runs WHERE outcome != 'refused' AND started_at > ?")
          .get(now - DAY_WINDOW_MS) as { cnt: number };
        if (Number(countRow.cnt) >= policy.dailyCap) refusalReason = "daily-cap";
      }

      if (refusalReason) {
        const res = this.db
          .prepare(`
            INSERT INTO wake_runs (
              session_key, provider, trigger_message_ids, started_at, finished_at, outcome, exit_code, refusal_reason
            ) VALUES (?, ?, ?, ?, ?, 'refused', NULL, ?)
          `)
          .run(sessionKey, params.provider, JSON.stringify(params.triggerMessageIds), now, now, refusalReason);
        runId = Number(res.lastInsertRowid);
        this.db.exec("COMMIT");
        return {
          started: false,
          sessionKey,
          provider: params.provider,
          sessionId: params.sessionId,
          runId,
          reason: refusalReason,
        };
      }

      this.db
        .prepare("INSERT INTO wake_locks (lock_key, session_key, provider, pid, acquired_at, expires_at) VALUES ('global', ?, ?, ?, ?, ?)")
        .run(sessionKey, params.provider, process.pid, now, now + policy.timeoutMs);

      const ins = this.db
        .prepare(`
          INSERT INTO wake_runs (
            session_key, provider, trigger_message_ids, started_at, finished_at, outcome, exit_code, refusal_reason
          ) VALUES (?, ?, ?, ?, NULL, 'running', NULL, NULL)
        `)
        .run(sessionKey, params.provider, JSON.stringify(params.triggerMessageIds), now);
      runId = Number(ins.lastInsertRowid);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    const cmd =
      params.provider === "claude"
        ? buildClaudeWakeCommand(policy.claudeBin, params.sessionId)
        : buildCodexWakeCommand(policy.oabBin, params.sessionId);

    const codexHome = params.provider === "codex" ? this.codexHomeOf(transcript) : undefined;
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      OAB_WAKE_RUN: "1",
      ...(params.provider === "claude"
        ? { CLAUDE_CODE_SESSION_ID: params.sessionId }
        : { CODEX_THREAD_ID: params.sessionId, AGENT_BRIDGE_CODEX_THREAD_ID: params.sessionId }),
      ...(codexHome ? { CODEX_HOME: codexHome } : {}),
    };

    const completion = (async (): Promise<WakeRunRecord> => {
      let exitCode: number | null = null;
      let outcome: WakeOutcome = "failed";
      let usage: WakeUsage = {
        input_tokens: null,
        output_tokens: null,
        cache_read_input_tokens: null,
        cache_creation_input_tokens: null,
        total_cost_usd: null,
      };
      try {
        const result = await this.spawner({
          provider: params.provider,
          sessionId: params.sessionId,
          binary: cmd.binary,
          args: cmd.args,
          cwd: params.cwd,
          env: childEnv,
          stdinPrompt: params.prompt ?? WAKE_PROMPT,
          timeoutMs: policy.timeoutMs,
        });
        exitCode = result.exitCode;
        usage = parseWakeUsage(result.stdout);
        outcome = result.timedOut ? "timeout" : result.exitCode === 0 ? "succeeded" : "failed";
      } catch {
        outcome = "failed";
      } finally {
        const finishedAt = this.now();
        try {
          this.db.prepare("DELETE FROM wake_locks WHERE session_key = ?").run(sessionKey);
          this.db
            .prepare(`
              UPDATE wake_runs
              SET finished_at = ?, outcome = ?, exit_code = ?,
                  input_tokens = ?, output_tokens = ?, cache_read_input_tokens = ?,
                  cache_creation_input_tokens = ?, total_cost_usd = ?
              WHERE id = ?
            `)
            .run(
              finishedAt,
              outcome,
              exitCode,
              usage.input_tokens,
              usage.output_tokens,
              usage.cache_read_input_tokens,
              usage.cache_creation_input_tokens,
              usage.total_cost_usd,
              runId,
            );
        } catch {
          // Database may be closed during shutdown
        }
      }
      // Nothing awaits this promise in the registry, so it must never reject.
      const record: WakeRunRecord = {
        id: runId,
        session_key: sessionKey,
        provider: params.provider,
        trigger_message_ids: params.triggerMessageIds,
        started_at: now,
        finished_at: this.now(),
        outcome,
        exit_code: exitCode,
        refusal_reason: null,
        ...usage,
      };
      try {
        return this.getWakeRun(runId) ?? record;
      } catch {
        return record;
      }
    })();

    return {
      started: true,
      sessionKey,
      provider: params.provider,
      sessionId: params.sessionId,
      runId,
      command: { binary: cmd.binary, args: cmd.args, cwd: params.cwd },
      completion,
    };
  }

  getWakeRun(id: number): WakeRunRecord | undefined {
    const row = this.db
      .prepare(`
        SELECT id, session_key, provider, trigger_message_ids, started_at, finished_at,
               outcome, exit_code, refusal_reason,
               input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens, total_cost_usd
        FROM wake_runs WHERE id = ?
      `)
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapWakeRunRow(row) : undefined;
  }

  listWakeRuns(limit = 50): WakeRunRecord[] {
    const capped = Math.max(1, Math.min(limit, 500));
    const rows = this.db
      .prepare(`
        SELECT id, session_key, provider, trigger_message_ids, started_at, finished_at,
               outcome, exit_code, refusal_reason,
               input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens, total_cost_usd
        FROM wake_runs
        ORDER BY started_at DESC, id DESC
        LIMIT ?
      `)
      .all(capped) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapWakeRunRow(r));
  }

  activeLocks(now = this.now()): Array<{
    lock_key: string;
    session_key: string;
    provider: string;
    pid: number | null;
    acquired_at: number;
    expires_at: number;
  }> {
    this.db.prepare("DELETE FROM wake_locks WHERE expires_at <= ?").run(now);
    return this.db.prepare("SELECT lock_key, session_key, provider, pid, acquired_at, expires_at FROM wake_locks").all() as Array<{
      lock_key: string;
      session_key: string;
      provider: string;
      pid: number | null;
      acquired_at: number;
      expires_at: number;
    }>;
  }

  private mapWakeRunRow(row: Record<string, unknown>): WakeRunRecord {
    let triggerIds: string[] = [];
    try {
      const parsed = JSON.parse(String(row.trigger_message_ids ?? "[]")) as unknown;
      if (Array.isArray(parsed)) triggerIds = parsed.map((x) => String(x));
    } catch {
      triggerIds = [];
    }
    return {
      id: Number(row.id),
      session_key: String(row.session_key),
      provider: String(row.provider) as "claude" | "codex",
      trigger_message_ids: triggerIds,
      started_at: Number(row.started_at),
      finished_at: row.finished_at === null || row.finished_at === undefined ? null : Number(row.finished_at),
      outcome: String(row.outcome) as WakeOutcome,
      exit_code: row.exit_code === null || row.exit_code === undefined ? null : Number(row.exit_code),
      refusal_reason: row.refusal_reason === null || row.refusal_reason === undefined ? null : String(row.refusal_reason),
      input_tokens: numOrNull(row.input_tokens),
      output_tokens: numOrNull(row.output_tokens),
      cache_read_input_tokens: numOrNull(row.cache_read_input_tokens),
      cache_creation_input_tokens: numOrNull(row.cache_creation_input_tokens),
      total_cost_usd: numOrNull(row.total_cost_usd),
    };
  }
}
