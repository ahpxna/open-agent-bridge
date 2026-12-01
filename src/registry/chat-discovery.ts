import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { worktreeOrigin as resolveWorktreeOrigin } from "../gemini-web/session-router.js";
import { canonicalCodexHome, codexTwinForHome, type CodexTwin } from "../gemini-web/codex-twins.js";
import { defaultCodexRoots } from "./chat-wake.js";
import type { OfflineClient } from "../types/messages.js";

export const DEFAULT_DISCOVERY_WINDOW_MS = 30 * 24 * 60 * 60_000;
const HEAD_TAIL_THRESHOLD_BYTES = 64 * 1024;
const CHUNK_BYTES = 32 * 1024;
const ROLLOUT_UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const FORBIDDEN_FILE_RE = /^(?:auth\.json|\.env(?:\..+)?|.*(?:credential|token|secret).*\.(?:json|env|pem|key|txt))$/i;

export interface DiscoveredChat {
  provider: "claude" | "codex";
  sessionId: string;
  cwd: string;
  originProject?: string;
  gitBranch?: string;
  title?: string;
  codexTwin?: CodexTwin;
  codexHome?: string;
  lastActivity: number;
  agentId: string;
}

export interface ChatDiscoveryOptions {
  claudeProjectsRoot?: string;
  claudeRoot?: string;
  codexRoot?: string;
  codexHome?: string;
  /** Several Codex homes at once (the app's ~/.codex and the CLI's ~/.codex-cli). */
  codexRoots?: string[];
  windowMs?: number;
  now?: number | (() => number);
  worktreeOrigin?: (cwd: string) => string | undefined;
}

interface CachedFileEntry<T> {
  mtimeMs: number;
  size: number;
  value: T;
}

interface RawSessionMeta {
  sessionId: string;
  cwd?: string;
  gitBranch?: string;
  title?: string;
  lastActivity?: number;
  hidden?: boolean;
}

/** The directory name Claude Code gives a project under ~/.claude/projects. */
function claudeProjectSlug(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

/** Codex threads nobody chats in: `codex exec` runs and subagent/guardian threads (an object source, stored as JSON in sqlite). */
function isBackgroundCodexSource(source: unknown): boolean {
  if (source && typeof source === "object") return true;
  const value = cleanString(source);
  return value === "exec" || value?.startsWith("{") === true;
}

export function buildDiscoveredClientAgentId(
  clientName: string,
  projectPath: string,
  identity = "global",
  sessionId?: string,
  codexTwin?: CodexTwin,
): string {
  const twinSuffix = codexTwin === "cli" ? "\ncli" : "";
  const digest = createHash("sha1")
    .update(`${clientName}\n${projectPath}\n${identity}${sessionId ? `\n${sessionId}` : ""}${twinSuffix}`)
    .digest("hex")
    .slice(0, 12);
  return `client-${clientName}-${digest}`;
}

function parseTimestamp(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value < 1e11 ? Math.floor(value * 1000) : Math.floor(value);
  }
  if (typeof value === "string" && value.trim()) {
    const trimmed = value.trim();
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num) && num > 0) return num < 1e11 ? Math.floor(num * 1000) : Math.floor(num);
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

function cleanString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readBoundedLines(filePath: string, size: number): string[] {
  if (size <= 0) return [];
  if (size <= HEAD_TAIL_THRESHOLD_BYTES) {
    return readFileSync(filePath, "utf8").split("\n");
  }
  const fd = openSync(filePath, "r");
  try {
    const headBuf = Buffer.allocUnsafe(CHUNK_BYTES);
    const headRead = readSync(fd, headBuf, 0, CHUNK_BYTES, 0);
    const headText = headBuf.subarray(0, headRead).toString("utf8");
    const lastNewline = headText.lastIndexOf("\n");
    const headLines = (lastNewline >= 0 ? headText.slice(0, lastNewline) : headText).split("\n");

    const tailOffset = Math.max(headRead, size - CHUNK_BYTES);
    const tailLength = size - tailOffset;
    if (tailLength <= 0) return headLines;

    const tailBuf = Buffer.allocUnsafe(tailLength);
    const tailRead = readSync(fd, tailBuf, 0, tailLength, tailOffset);
    const tailText = tailBuf.subarray(0, tailRead).toString("utf8");
    const firstNewline = tailText.indexOf("\n");
    const tailLines = (firstNewline >= 0 ? tailText.slice(firstNewline + 1) : tailText).split("\n");
    return [...headLines, ...tailLines];
  } finally {
    closeSync(fd);
  }
}

/** Metadata-only scanner for local Claude Code transcripts and Codex thread files. */
export class ChatDiscovery {
  private readonly claudeFileCache = new Map<string, CachedFileEntry<RawSessionMeta | null>>();
  private readonly codexRolloutCache = new Map<string, CachedFileEntry<RawSessionMeta | null>>();
  private readonly codexIndexCache = new Map<string, CachedFileEntry<Map<string, RawSessionMeta>>>();
  private readonly codexSqliteCache = new Map<string, CachedFileEntry<Map<string, RawSessionMeta>>>();
  private readonly originCache = new Map<string, string | undefined>();
  private readonly gitMarkerCache = new Map<string, boolean>();

  constructor(private readonly defaults: ChatDiscoveryOptions = {}) {}

  discover(overrides: ChatDiscoveryOptions = {}): DiscoveredChat[] {
    const opts = { ...this.defaults, ...overrides };
    const nowValue = typeof opts.now === "function" ? opts.now() : (opts.now ?? Date.now());
    const windowMs = opts.windowMs ?? DEFAULT_DISCOVERY_WINDOW_MS;
    const cutoff = nowValue - windowMs;

    const claudeRoot =
      opts.claudeProjectsRoot ??
      (opts.claudeRoot ? join(opts.claudeRoot, "projects") : undefined) ??
      process.env.OAB_CLAUDE_PROJECTS_ROOT ??
      join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "projects");

    const explicitCodexRoot = opts.codexRoot ?? opts.codexHome ?? process.env.OAB_CODEX_ROOT;
    const codexRoots = opts.codexRoots ?? (explicitCodexRoot ? [explicitCodexRoot] : defaultCodexRoots());

    const customOrigin = opts.worktreeOrigin;
    const resolveOrigin = (cwd: string): string | undefined => {
      if (customOrigin) return customOrigin(cwd);
      if (this.originCache.has(cwd)) return this.originCache.get(cwd);
      if (!this.hasGitMarkerInHierarchy(cwd)) {
        this.originCache.set(cwd, undefined);
        return undefined;
      }
      const resolved = resolveWorktreeOrigin(cwd);
      this.originCache.set(cwd, resolved);
      return resolved;
    };

    const claudeChats = this.scanClaudeTranscripts(claudeRoot, cutoff, resolveOrigin);
    // Detect cross-home UUID collisions instead of silently preferring Desktop.
    const byThread = new Map<string, DiscoveredChat>();
    for (const root of codexRoots) {
      for (const chat of this.scanCodexThreads(root, cutoff, resolveOrigin)) {
        const prev = byThread.get(chat.sessionId);
        if (!prev) {
          byThread.set(chat.sessionId, chat);
        } else if (prev.codexHome !== chat.codexHome) {
          // Collision across two Codex homes: clear twin/home metadata so classifier fails closed.
          const { codexTwin: _t, codexHome: _h, ...rest } = prev;
          byThread.set(chat.sessionId, rest);
        }
      }
    }
    const codexChats = [...byThread.values()];

    const combined = [...claudeChats, ...codexChats];
    combined.sort((a, b) => b.lastActivity - a.lastActivity);
    return combined;
  }

  discoverOfflineClients(identity = "global", overrides: ChatDiscoveryOptions = {}): OfflineClient[] {
    return this.discover(overrides).map((chat) => ChatDiscovery.toOfflineClient(chat, identity));
  }

  static toOfflineClient(chat: DiscoveredChat, identity = "global"): OfflineClient {
    const clientName = chat.provider === "claude" ? "claude-code" : "codex-mcp-client";
    const agentId =
      identity === "global"
        ? chat.agentId
        : buildDiscoveredClientAgentId(clientName, chat.cwd, identity, chat.sessionId, chat.codexTwin);
    const projectName = basename(chat.cwd) || chat.cwd;
    return {
      agentId,
      name: projectName,
      url: "",
      wsUrl: "",
      port: 0,
      projectPath: chat.cwd,
      projectName,
      projectType: "node",
      ...(chat.originProject ? { originPath: chat.originProject } : {}),
      card: {
        name: projectName,
        description: `AI client: ${clientName} — ${projectName}`,
        url: "",
        version: "0.1.0",
        protocolVersion: "0.3.0",
        capabilities: { streaming: false, pushNotifications: false, stateTransitionHistory: false },
        defaultInputModes: ["text"],
        defaultOutputModes: ["text"],
        skills: [],
      },
      registeredAt: chat.lastActivity,
      entryType: "client",
      identity,
      clientInfo: { clientName, clientVersion: "discovered" },
      sessionContext: {
        provider: chat.provider,
        sessionId: chat.sessionId,
        ...(chat.title ? { title: chat.title } : {}),
        ...(chat.codexTwin ? { codexTwin: chat.codexTwin } : {}),
        ...(chat.codexHome ? { codexHome: chat.codexHome } : {}),
      },
      lastHeartbeat: chat.lastActivity,
      healthy: false,
      offline: true,
    };
  }

  private hasGitMarkerInHierarchy(dir: string): boolean {
    if (!existsSync(dir)) return false;
    let current = dir;
    const visited: string[] = [];
    while (true) {
      const cached = this.gitMarkerCache.get(current);
      if (cached !== undefined) {
        for (const v of visited) this.gitMarkerCache.set(v, cached);
        return cached;
      }
      visited.push(current);
      if (existsSync(join(current, ".git"))) {
        for (const v of visited) this.gitMarkerCache.set(v, true);
        return true;
      }
      const parent = dirname(current);
      if (parent === current) {
        for (const v of visited) this.gitMarkerCache.set(v, false);
        return false;
      }
      current = parent;
    }
  }

  private scanClaudeTranscripts(
    claudeRoot: string,
    cutoff: number,
    resolveOrigin: (cwd: string) => string | undefined,
  ): DiscoveredChat[] {
    if (!claudeRoot || !existsSync(claudeRoot)) return [];
    const files: string[] = [];
    try {
      const entries = readdirSync(claudeRoot, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue;
        const fullPath = join(claudeRoot, entry.name);
        if (entry.isDirectory()) {
          try {
            const subEntries = readdirSync(fullPath, { withFileTypes: true });
            for (const sub of subEntries) {
              if (!sub.isFile() || sub.name.startsWith(".") || !sub.name.endsWith(".jsonl")) continue;
              files.push(join(fullPath, sub.name));
            }
          } catch {
            // Unreadable project slug directory
          }
        } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
          files.push(fullPath);
        }
      }
    } catch {
      return [];
    }

    const bySession = new Map<string, DiscoveredChat>();
    for (const filePath of files) {
      if (FORBIDDEN_FILE_RE.test(basename(filePath))) continue;
      let stat: ReturnType<typeof statSync>;
      try {
        stat = statSync(filePath);
      } catch {
        continue;
      }
      if (stat.mtimeMs < cutoff) continue;

      const meta = this.readClaudeTranscriptMeta(filePath, stat.mtimeMs, stat.size);
      if (!meta || !meta.cwd || !meta.sessionId) continue;
      const lastActivity = meta.lastActivity ?? Math.floor(stat.mtimeMs);
      if (lastActivity < cutoff) continue;

      const existing = bySession.get(meta.sessionId);
      if (existing && existing.lastActivity >= lastActivity) continue;

      const originProject = resolveOrigin(meta.cwd);
      bySession.set(meta.sessionId, {
        provider: "claude",
        sessionId: meta.sessionId,
        cwd: meta.cwd,
        ...(originProject ? { originProject } : {}),
        ...(meta.gitBranch ? { gitBranch: meta.gitBranch } : {}),
        ...(meta.title ? { title: meta.title } : {}),
        lastActivity,
        agentId: buildDiscoveredClientAgentId("claude-code", meta.cwd, "global", meta.sessionId),
      });
    }
    return [...bySession.values()];
  }

  private readClaudeTranscriptMeta(filePath: string, mtimeMs: number, size: number): RawSessionMeta | null {
    const cached = this.claudeFileCache.get(filePath);
    if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
      return cached.value;
    }

    const stem = basename(filePath, ".jsonl");
    const slug = basename(dirname(filePath));
    let sessionId = stem;
    let cwd: string | undefined;
    // The session's own folder names the transcript directory. Records copied from the chat it was
    // continued from, and later `cd`s, carry other folders.
    let slugCwd: string | undefined;
    let gitBranch: string | undefined;
    let title: string | undefined;
    let lastActivity: number | undefined;

    try {
      const lines = readBoundedLines(filePath, size);
      for (const line of lines) {
        if (!line) continue;
        if (
          !line.includes('"cwd"') &&
          !line.includes('"projectPath"') &&
          !line.includes('"sessionId"') &&
          !line.includes('"gitBranch"') &&
          !line.includes('"timestamp"') &&
          !line.includes('"customTitle"') &&
          !line.includes('"sessionTitle"') &&
          !line.includes('"title"') &&
          !line.includes('"summary"') &&
          !line.includes('"updated_at"')
        ) {
          continue;
        }
        let rec: Record<string, unknown>;
        try {
          rec = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (!rec || typeof rec !== "object") continue;

        const recSessionId = cleanString(rec.sessionId);
        if (recSessionId) sessionId = recSessionId;

        const recCwd = cleanString(rec.cwd) ?? cleanString(rec.projectPath);
        if (recCwd) {
          cwd ??= recCwd;
          if (!slugCwd && claudeProjectSlug(recCwd) === slug) slugCwd = recCwd;
        }

        const recBranch = cleanString(rec.gitBranch) ?? cleanString(rec.branch);
        if (recBranch) gitBranch = recBranch;

        const ts =
          parseTimestamp(rec.timestamp) ??
          parseTimestamp(rec.updatedAt) ??
          parseTimestamp(rec.updated_at) ??
          parseTimestamp(rec.createdAt) ??
          parseTimestamp(rec.created_at);
        if (ts !== undefined && (lastActivity === undefined || ts > lastActivity)) {
          lastActivity = ts;
        }

        const customTitle = cleanString(rec.customTitle) ?? cleanString(rec.sessionTitle);
        if (customTitle) {
          title = customTitle;
        } else if (
          (rec.type === "summary" || rec.type === "custom-title" || rec.type === "title" || rec.type === "session_meta") &&
          cleanString(rec.summary)
        ) {
          title = cleanString(rec.summary);
        } else if (
          rec.type !== "user" &&
          rec.type !== "assistant" &&
          rec.type !== "message" &&
          !("message" in rec) &&
          !("content" in rec) &&
          cleanString(rec.title)
        ) {
          title = cleanString(rec.title);
        }
      }
    } catch {
      this.claudeFileCache.set(filePath, { mtimeMs, size, value: null });
      return null;
    }

    cwd = slugCwd ?? cwd;
    const value: RawSessionMeta | null = cwd
      ? {
          sessionId,
          cwd,
          ...(gitBranch ? { gitBranch } : {}),
          ...(title ? { title } : {}),
          ...(lastActivity !== undefined ? { lastActivity } : {}),
        }
      : null;
    this.claudeFileCache.set(filePath, { mtimeMs, size, value });
    return value;
  }

  private scanCodexThreads(
    codexRoot: string,
    cutoff: number,
    resolveOrigin: (cwd: string) => string | undefined,
  ): DiscoveredChat[] {
    if (!codexRoot || !existsSync(codexRoot)) return [];

    const merged = new Map<string, RawSessionMeta>();
    const mergeInto = (meta: RawSessionMeta) => {
      if (!meta.sessionId) return;
      const prev = merged.get(meta.sessionId);
      if (!prev) {
        merged.set(meta.sessionId, { ...meta });
        return;
      }
      if (meta.cwd) prev.cwd = meta.cwd;
      if (meta.gitBranch) prev.gitBranch = meta.gitBranch;
      if (meta.title) prev.title = meta.title;
      if (meta.hidden) prev.hidden = true;
      if (meta.lastActivity !== undefined) {
        prev.lastActivity = prev.lastActivity !== undefined ? Math.max(prev.lastActivity, meta.lastActivity) : meta.lastActivity;
      }
    };

    const indexPath = join(codexRoot, "session_index.jsonl");
    for (const meta of this.readCodexSessionIndex(indexPath).values()) {
      mergeInto(meta);
    }

    const sqlitePath = join(codexRoot, "state_5.sqlite");
    for (const meta of this.readCodexStateSqlite(sqlitePath).values()) {
      mergeInto(meta);
    }

    const sessionsDir = join(codexRoot, "sessions");
    for (const rolloutPath of this.collectRolloutFiles(sessionsDir)) {
      if (FORBIDDEN_FILE_RE.test(basename(rolloutPath))) continue;
      let stat: ReturnType<typeof statSync>;
      try {
        stat = statSync(rolloutPath);
      } catch {
        continue;
      }
      const meta = this.readCodexRolloutMeta(rolloutPath, stat.mtimeMs, stat.size);
      if (!meta) continue;
      if (meta.lastActivity === undefined) meta.lastActivity = Math.floor(stat.mtimeMs);
      mergeInto(meta);
    }

    let twin: CodexTwin | undefined;
    let home: string | undefined;
    try {
      const matched = codexTwinForHome(codexRoot);
      if (matched) {
        twin = matched;
        home = canonicalCodexHome(codexRoot);
      }
    } catch {
      // Keep undefined when configured homes collide.
    }
    const result: DiscoveredChat[] = [];
    for (const meta of merged.values()) {
      if (!meta.sessionId || !meta.cwd || meta.hidden) continue;
      const lastActivity = meta.lastActivity ?? 0;
      if (lastActivity < cutoff) continue;
      const originProject = resolveOrigin(meta.cwd);
      result.push({
        provider: "codex",
        sessionId: meta.sessionId,
        cwd: meta.cwd,
        ...(originProject ? { originProject } : {}),
        ...(meta.gitBranch ? { gitBranch: meta.gitBranch } : {}),
        ...(meta.title ? { title: meta.title } : {}),
        ...(twin ? { codexTwin: twin } : {}),
        ...(home ? { codexHome: home } : {}),
        lastActivity,
        agentId: buildDiscoveredClientAgentId("codex-mcp-client", meta.cwd, "global", meta.sessionId, twin),
      });
    }
    return result;
  }

  private readCodexSessionIndex(indexPath: string): Map<string, RawSessionMeta> {
    if (!existsSync(indexPath) || FORBIDDEN_FILE_RE.test(basename(indexPath))) return new Map();
    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(indexPath);
    } catch {
      return new Map();
    }
    const cached = this.codexIndexCache.get(indexPath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.value;
    }

    const map = new Map<string, RawSessionMeta>();
    try {
      const content = readFileSync(indexPath, "utf8");
      for (const line of content.split("\n")) {
        if (!line) continue;
        let rec: Record<string, unknown>;
        try {
          rec = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (!rec || typeof rec !== "object") continue;
        const sessionId = cleanString(rec.id) ?? cleanString(rec.session_id) ?? cleanString(rec.threadId);
        if (!sessionId) continue;
        const title = cleanString(rec.thread_name) ?? cleanString(rec.title) ?? cleanString(rec.name);
        const cwd = cleanString(rec.cwd);
        const gitBranch = cleanString(rec.gitBranch) ?? cleanString(rec.git_branch);
        const lastActivity =
          parseTimestamp(rec.updated_at) ??
          parseTimestamp(rec.updatedAt) ??
          parseTimestamp(rec.timestamp) ??
          parseTimestamp(rec.created_at) ??
          Math.floor(stat.mtimeMs);
        const prev = map.get(sessionId);
        map.set(sessionId, {
          sessionId,
          cwd: cwd ?? prev?.cwd,
          gitBranch: gitBranch ?? prev?.gitBranch,
          title: title ?? prev?.title,
          lastActivity: prev?.lastActivity !== undefined ? Math.max(prev.lastActivity, lastActivity) : lastActivity,
        });
      }
    } catch {
      return new Map();
    }

    this.codexIndexCache.set(indexPath, { mtimeMs: stat.mtimeMs, size: stat.size, value: map });
    return map;
  }

  private readCodexStateSqlite(sqlitePath: string): Map<string, RawSessionMeta> {
    if (!existsSync(sqlitePath) || FORBIDDEN_FILE_RE.test(basename(sqlitePath))) return new Map();
    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(sqlitePath);
    } catch {
      return new Map();
    }
    const cached = this.codexSqliteCache.get(sqlitePath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.value;
    }

    const map = new Map<string, RawSessionMeta>();
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(sqlitePath, { readOnly: true });
      const table = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'threads'")
        .get() as { name?: string } | undefined;
      if (table?.name === "threads") {
        const cols = new Set(
          (db.prepare("PRAGMA table_info(threads)").all() as Array<{ name: string }>).map((c) => c.name),
        );
        if (cols.has("id")) {
          const selectCols = ["id", "cwd", "title", "thread_name", "git_branch", "gitBranch", "updated_at", "created_at", "source", "archived"].filter(
            (c) => cols.has(c),
          );
          const rows = db.prepare(`SELECT ${selectCols.join(", ")} FROM threads`).all() as Array<Record<string, unknown>>;
          for (const row of rows) {
            const sessionId = cleanString(row.id);
            if (!sessionId) continue;
            const cwd = cleanString(row.cwd);
            const title = cleanString(row.title) ?? cleanString(row.thread_name);
            const gitBranch = cleanString(row.git_branch) ?? cleanString(row.gitBranch);
            const lastActivity =
              parseTimestamp(row.updated_at) ??
              parseTimestamp(row.created_at) ??
              Math.floor(stat.mtimeMs);
            const hidden = Boolean(row.archived) || isBackgroundCodexSource(row.source);
            map.set(sessionId, {
              sessionId,
              ...(cwd ? { cwd } : {}),
              ...(gitBranch ? { gitBranch } : {}),
              ...(title ? { title } : {}),
              lastActivity,
              ...(hidden ? { hidden } : {}),
            });
          }
        }
      }
    } catch {
      // Unreadable or locked sqlite DB; rollout files and session_index still work
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close error
      }
    }

    this.codexSqliteCache.set(sqlitePath, { mtimeMs: stat.mtimeMs, size: stat.size, value: map });
    return map;
  }

  private collectRolloutFiles(dir: string, depth = 0): string[] {
    if (depth > 5 || !existsSync(dir)) return [];
    const results: string[] = [];
    try {
      const entries = readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          results.push(...this.collectRolloutFiles(full, depth + 1));
        } else if (entry.isFile() && entry.name.endsWith(".jsonl") && entry.name.startsWith("rollout-")) {
          results.push(full);
        }
      }
    } catch {
      // Ignore unreadable directory
    }
    return results;
  }

  private readCodexRolloutMeta(filePath: string, mtimeMs: number, size: number): RawSessionMeta | null {
    const cached = this.codexRolloutCache.get(filePath);
    if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
      return cached.value;
    }

    let sessionId: string | undefined;
    const match = ROLLOUT_UUID_RE.exec(filePath);
    if (match?.[1]) sessionId = match[1];
    else {
      const base = basename(filePath, ".jsonl");
      const parts = base.split("-");
      if (parts.length > 1) sessionId = parts.slice(-1)[0];
    }

    let cwd: string | undefined;
    let gitBranch: string | undefined;
    let title: string | undefined;
    let lastActivity: number | undefined;
    let hidden = false;

    try {
      const lines = readBoundedLines(filePath, size);
      for (const line of lines) {
        if (!line) continue;
        if (
          !line.includes('"session_meta"') &&
          !line.includes('"cwd"') &&
          !line.includes('"timestamp"') &&
          !line.includes('"gitBranch"') &&
          !line.includes('"git_branch"') &&
          !line.includes('"branch"')
        ) {
          continue;
        }
        let rec: Record<string, unknown>;
        try {
          rec = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (!rec || typeof rec !== "object") continue;

        const ts = parseTimestamp(rec.timestamp) ?? parseTimestamp(rec.updated_at) ?? parseTimestamp(rec.created_at);
        if (ts !== undefined && (lastActivity === undefined || ts > lastActivity)) {
          lastActivity = ts;
        }

        if (rec.type === "session_meta" || ("session_meta" in rec) || (rec.type === undefined && "cwd" in rec)) {
          const payload =
            (rec.payload && typeof rec.payload === "object" ? (rec.payload as Record<string, unknown>) : undefined) ??
            (rec.session_meta && typeof rec.session_meta === "object"
              ? (rec.session_meta as Record<string, unknown>)
              : rec);
          const id = cleanString(payload.id) ?? cleanString(payload.session_id) ?? cleanString(rec.id);
          if (id) sessionId = id;
          const metaCwd = cleanString(payload.cwd) ?? cleanString(rec.cwd);
          if (metaCwd) cwd = metaCwd;
          const gitObj = payload.git && typeof payload.git === "object" ? (payload.git as Record<string, unknown>) : undefined;
          const branch =
            cleanString(gitObj?.branch) ??
            cleanString(payload.gitBranch) ??
            cleanString(payload.git_branch) ??
            cleanString(rec.gitBranch);
          if (branch) gitBranch = branch;
          const metaTitle = cleanString(payload.title) ?? cleanString(payload.thread_name);
          if (metaTitle) title = metaTitle;
          if (isBackgroundCodexSource(payload.source)) hidden = true;
          const metaTs = parseTimestamp(payload.timestamp) ?? parseTimestamp(payload.created_at);
          if (metaTs !== undefined && (lastActivity === undefined || metaTs > lastActivity)) {
            lastActivity = metaTs;
          }
        }
      }
    } catch {
      this.codexRolloutCache.set(filePath, { mtimeMs, size, value: null });
      return null;
    }

    const value: RawSessionMeta | null = sessionId
      ? {
          sessionId,
          ...(cwd ? { cwd } : {}),
          ...(gitBranch ? { gitBranch } : {}),
          ...(title ? { title } : {}),
          ...(lastActivity !== undefined ? { lastActivity } : {}),
          ...(hidden ? { hidden } : {}),
        }
      : null;
    this.codexRolloutCache.set(filePath, { mtimeMs, size, value });
    return value;
  }
}
