import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ChatDiscovery, buildDiscoveredClientAgentId } from "../registry/chat-discovery.js";
import { ClientDirectory } from "../registry/client-directory.js";
import { defaultCodexRoots } from "../registry/chat-wake.js";

describe("ChatDiscovery", () => {
  let root: string;
  let claudeProjectsRoot: string;
  let codexRoot: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "oab-chat-discovery-")));
    claudeProjectsRoot = join(root, ".claude", "projects");
    codexRoot = join(root, ".codex");
    mkdirSync(claudeProjectsRoot, { recursive: true });
    mkdirSync(codexRoot, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("discovers Codex threads in every Codex home (app and CLI), each thread once", () => {
    const cliRoot = join(root, ".codex-cli");
    const rollout = (home: string, id: string) => {
      const dir = join(home, "sessions", "2026", "10", "23");
      mkdirSync(dir, { recursive: true });
      const ts = new Date(Date.now() - 60_000).toISOString();
      writeFileSync(join(dir, `rollout-2026-10-23T07-00-00-${id}.jsonl`),
        JSON.stringify({ timestamp: ts, type: "session_meta", payload: { id, cwd: root } }) + "\n");
    };
    rollout(codexRoot, "33333333-3333-4333-8333-333333333333");
    rollout(cliRoot, "44444444-4444-4444-8444-444444444444");
    rollout(cliRoot, "33333333-3333-4333-8333-333333333333");
    const ids = new ChatDiscovery({ claudeProjectsRoot, codexRoots: [codexRoot, cliRoot], worktreeOrigin: () => undefined })
      .discover().map((c) => c.sessionId).sort();
    expect(ids).toEqual(["33333333-3333-4333-8333-333333333333", "44444444-4444-4444-8444-444444444444"]);
    expect(defaultCodexRoots("/h", {})).toEqual(["/h/.codex", "/h/.codex-cli"]);
    expect(defaultCodexRoots("/h", { CODEX_HOME: "/h/.codex-cli", OAB_EXTRA_CODEX_ROOTS: "/x:/y" }))
      .toEqual(["/h/.codex-cli", "/h/.codex", "/x", "/y"]);
  });

  it("discovers Claude Code transcripts and Codex threads from disk with titles, timestamps and worktree origins", () => {
    const repo = join(root, "repo");
    const tree = join(root, "tree");
    mkdirSync(repo, { recursive: true });
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", repo, "-c", "user.email=t@example.com", "-c", "user.name=t", ...args], {
        stdio: "ignore",
      });
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "init");
    git("worktree", "add", "-q", tree);

    const claudeId = "11111111-1111-4111-8111-111111111111";
    const claudeSlugDir = join(claudeProjectsRoot, "-w-tree");
    mkdirSync(claudeSlugDir, { recursive: true });
    const claudeTs = new Date(Date.now() - 120_000).toISOString();
    writeFileSync(
      join(claudeSlugDir, `${claudeId}.jsonl`),
      [
        JSON.stringify({ sessionId: claudeId, cwd: tree, gitBranch: "feat/discovery", timestamp: claudeTs }),
        JSON.stringify({ type: "custom-title", customTitle: "Claude Worktree Chat", sessionId: claudeId }),
        JSON.stringify({ type: "user", message: { role: "user", content: "SECRET_CLAUDE_MESSAGE_DO_NOT_LEAK" } }),
      ].join("\n") + "\n",
    );

    const codexId = "22222222-2222-4222-8222-222222222222";
    const codexTs = new Date(Date.now() - 60_000).toISOString();
    writeFileSync(
      join(codexRoot, "session_index.jsonl"),
      JSON.stringify({ id: codexId, thread_name: "Codex Audit Thread", updated_at: codexTs }) + "\n",
    );
    const rolloutDir = join(codexRoot, "sessions", "2026", "10", "23");
    mkdirSync(rolloutDir, { recursive: true });
    writeFileSync(
      join(rolloutDir, `rollout-2026-10-23T07-00-00-${codexId}.jsonl`),
      [
        JSON.stringify({
          timestamp: codexTs,
          type: "session_meta",
          payload: { id: codexId, cwd: repo, git: { branch: "main" } },
        }),
        JSON.stringify({
          timestamp: codexTs,
          type: "event_msg",
          payload: { type: "user_message", message: "SECRET_CODEX_MESSAGE_DO_NOT_LEAK" },
        }),
      ].join("\n") + "\n",
    );

    const discovery = new ChatDiscovery({ claudeProjectsRoot, codexRoot });
    const found = discovery.discover();
    expect(found).toHaveLength(2);

    const codexChat = found.find((c) => c.provider === "codex");
    expect(codexChat).toMatchObject({
      provider: "codex",
      sessionId: codexId,
      cwd: repo,
      gitBranch: "main",
      title: "Codex Audit Thread",
      lastActivity: Date.parse(codexTs),
      agentId: buildDiscoveredClientAgentId("codex-mcp-client", repo, "global", codexId),
    });
    expect(codexChat?.originProject).toBeUndefined();

    const claudeChat = found.find((c) => c.provider === "claude");
    expect(claudeChat).toMatchObject({
      provider: "claude",
      sessionId: claudeId,
      cwd: tree,
      originProject: repo,
      gitBranch: "feat/discovery",
      title: "Claude Worktree Chat",
      lastActivity: Date.parse(claudeTs),
      agentId: buildDiscoveredClientAgentId("claude-code", tree, "global", claudeId),
    });
  });

  it("reads Codex state_5.sqlite read-only when present", () => {
    const sqlitePath = join(codexRoot, "state_5.sqlite");
    const db = new DatabaseSync(sqlitePath);
    db.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        cwd TEXT NOT NULL,
        title TEXT,
        git_branch TEXT,
        updated_at INTEGER NOT NULL
      );
    `);
    const codexId = "33333333-3333-4333-8333-333333333333";
    const updatedAtSec = Math.floor(Date.now() / 1000) - 30;
    db.prepare("INSERT INTO threads (id, cwd, title, git_branch, updated_at) VALUES (?, ?, ?, ?, ?)").run(
      codexId,
      "/w/sqlite-proj",
      "SQLite Thread Title",
      "dev",
      updatedAtSec,
    );
    db.close();

    const discovery = new ChatDiscovery({ claudeProjectsRoot, codexRoot, worktreeOrigin: () => undefined });
    const chats = discovery.discover();
    expect(chats).toEqual([
      {
        provider: "codex",
        sessionId: codexId,
        cwd: "/w/sqlite-proj",
        gitBranch: "dev",
        title: "SQLite Thread Title",
        lastActivity: updatedAtSec * 1000,
        agentId: buildDiscoveredClientAgentId("codex-mcp-client", "/w/sqlite-proj", "global", codexId),
      },
    ]);
  });

  it("gives a Claude session the folder its transcript directory is named after, not folders it moved through", () => {
    const ts = new Date(Date.now() - 10_000).toISOString();
    const transcript = (slug: string, claudeId: string, cwds: string[]) => {
      mkdirSync(join(claudeProjectsRoot, slug), { recursive: true });
      writeFileSync(
        join(claudeProjectsRoot, slug, `${claudeId}.jsonl`),
        cwds.map((cwd) => JSON.stringify({ sessionId: claudeId, cwd, timestamp: ts })).join("\n") + "\n",
      );
    };
    const movedId = "66666666-6666-4666-8666-666666666666";
    const continuedId = "77777777-7777-4777-8777-777777777777";
    const unknownSlugId = "88888888-8888-4888-8888-888888888888";
    transcript("-w-start", movedId, ["/w/start", "/w/start/sub", "/w/start", "/w/start/sub"]);
    transcript("-w-app--claude-worktrees-new", continuedId, ["/w/app/.claude/worktrees/old", "/w/app/.claude/worktrees/new"]);
    transcript("renamed", unknownSlugId, ["/w/first", "/w/second"]);

    const found = new ChatDiscovery({ claudeProjectsRoot, codexRoot, worktreeOrigin: () => undefined }).discover();
    const cwdOf = (id: string) => found.find((c) => c.sessionId === id)?.cwd;
    expect(cwdOf(movedId)).toBe("/w/start");
    expect(cwdOf(continuedId)).toBe("/w/app/.claude/worktrees/new");
    expect(cwdOf(unknownSlugId)).toBe("/w/first");
    expect(found.find((c) => c.sessionId === continuedId)?.agentId).toBe(
      buildDiscoveredClientAgentId("claude-code", "/w/app/.claude/worktrees/new", "global", continuedId),
    );
  });

  it("leaves out archived Codex threads, exec runs and subagent threads", () => {
    const db = new DatabaseSync(join(codexRoot, "state_5.sqlite"));
    db.exec(
      "CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT NOT NULL, title TEXT, updated_at INTEGER NOT NULL, source TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0);",
    );
    const updatedAtSec = Math.floor(Date.now() / 1000) - 30;
    const insert = db.prepare("INSERT INTO threads (id, cwd, title, updated_at, source, archived) VALUES (?, ?, ?, ?, ?, ?)");
    insert.run("aaaaaaaa-0000-4000-8000-000000000001", "/w/app", "App chat", updatedAtSec, "vscode", 0);
    insert.run("aaaaaaaa-0000-4000-8000-000000000002", "/w/app", "Archived chat", updatedAtSec, "vscode", 1);
    insert.run("aaaaaaaa-0000-4000-8000-000000000003", "/w/app", "Exec run", updatedAtSec, "exec", 0);
    insert.run("aaaaaaaa-0000-4000-8000-000000000004", "/w/app", "Guardian", updatedAtSec, '{"subagent":{"other":"guardian"}}', 0);
    db.close();

    const nowIso = new Date().toISOString();
    const rolloutDir = join(codexRoot, "sessions", "2026", "10", "23");
    mkdirSync(rolloutDir, { recursive: true });
    const rollout = (id: string, source: unknown) =>
      writeFileSync(
        join(rolloutDir, `rollout-2026-10-23T08-00-00-${id}.jsonl`),
        JSON.stringify({ timestamp: nowIso, type: "session_meta", payload: { id, cwd: "/w/cli", source } }) + "\n",
      );
    rollout("bbbbbbbb-0000-4000-8000-000000000001", "cli");
    rollout("bbbbbbbb-0000-4000-8000-000000000002", { subagent: { thread_spawn: { parent_thread_id: "x" } } });
    rollout("aaaaaaaa-0000-4000-8000-000000000003", "exec");

    const ids = new ChatDiscovery({ claudeProjectsRoot, codexRoot, worktreeOrigin: () => undefined })
      .discover()
      .map((c) => c.sessionId)
      .sort();
    expect(ids).toEqual(["aaaaaaaa-0000-4000-8000-000000000001", "bbbbbbbb-0000-4000-8000-000000000001"]);
  });

  it("never stores or returns transcript message bodies in discovery output or the registry DB", () => {
    const claudeSecret = "TOP_SECRET_CLAUDE_BODY_9918273";
    const codexSecret = "TOP_SECRET_CODEX_BODY_4455667";
    const claudeId = "44444444-4444-4444-8444-444444444444";
    const codexId = "55555555-5555-4555-8555-555555555555";
    const nowIso = new Date().toISOString();

    const slugDir = join(claudeProjectsRoot, "secret-proj");
    mkdirSync(slugDir, { recursive: true });
    writeFileSync(
      join(slugDir, `${claudeId}.jsonl`),
      [
        JSON.stringify({ sessionId: claudeId, cwd: "/w/secret", timestamp: nowIso }),
        JSON.stringify({ type: "user", message: { role: "user", content: claudeSecret } }),
        JSON.stringify({ type: "assistant", content: [{ type: "text", text: claudeSecret }] }),
      ].join("\n") + "\n",
    );

    const rolloutDir = join(codexRoot, "sessions", "2026", "10", "23");
    mkdirSync(rolloutDir, { recursive: true });
    writeFileSync(
      join(rolloutDir, `rollout-2026-10-23-${codexId}.jsonl`),
      [
        JSON.stringify({ timestamp: nowIso, type: "session_meta", payload: { id: codexId, cwd: "/w/secret" } }),
        JSON.stringify({ timestamp: nowIso, payload: { type: "user_message", message: codexSecret } }),
        JSON.stringify({ timestamp: nowIso, payload: { type: "task_complete", last_agent_message: codexSecret } }),
      ].join("\n") + "\n",
    );

    const dbPath = join(root, "registry.sqlite");
    const directory = new ClientDirectory(dbPath, {
      claudeProjectsRoot,
      codexRoot,
      worktreeOrigin: () => undefined,
    });
    try {
      const offline = directory.offline(new Set());
      expect(offline).toHaveLength(2);
      const serialized = JSON.stringify(offline);
      expect(serialized).not.toContain(claudeSecret);
      expect(serialized).not.toContain(codexSecret);

      const rawDbBytes = readFileSync(dbPath, "utf8");
      expect(rawDbBytes).not.toContain(claudeSecret);
      expect(rawDbBytes).not.toContain(codexSecret);
    } finally {
      directory.close();
    }
  });

  it("enforces the 30-day default window, caches by mtime, and scans 1000 fake transcripts well under 1 s", () => {
    const slugDir = join(claudeProjectsRoot, "perf-slug");
    mkdirSync(slugDir, { recursive: true });
    const now = Date.now();
    const recentIso = new Date(now - 2 * 86_400_000).toISOString();
    const staleMs = now - 35 * 86_400_000;
    const staleIso = new Date(staleMs).toISOString();

    const staleFile = join(slugDir, "stale-session.jsonl");
    writeFileSync(
      staleFile,
      JSON.stringify({ sessionId: "stale-session", cwd: "/w/stale", timestamp: staleIso }) + "\n",
    );
    utimesSync(staleFile, staleMs / 1000, staleMs / 1000);

    for (let i = 0; i < 1000; i++) {
      const id = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
      writeFileSync(
        join(slugDir, `${id}.jsonl`),
        [
          JSON.stringify({ sessionId: id, cwd: `/w/proj-${i % 10}`, gitBranch: "main", timestamp: recentIso }),
          JSON.stringify({ type: "summary", summary: `Chat #${i}` }),
        ].join("\n") + "\n",
      );
    }

    const discovery = new ChatDiscovery({
      claudeProjectsRoot,
      codexRoot,
      now: () => now,
      worktreeOrigin: () => undefined,
    });

    const t0 = performance.now();
    const firstPass = discovery.discover();
    const firstElapsedMs = performance.now() - t0;

    expect(firstPass).toHaveLength(1000);
    expect(firstPass.some((c) => c.sessionId === "stale-session")).toBe(false);
    expect(firstElapsedMs).toBeLessThan(1000);

    const t1 = performance.now();
    const cachedPass = discovery.discover();
    const cachedElapsedMs = performance.now() - t1;
    expect(cachedPass).toHaveLength(1000);
    expect(cachedElapsedMs).toBeLessThan(firstElapsedMs + 200);
    expect(cachedElapsedMs).toBeLessThan(500);
  });
});
