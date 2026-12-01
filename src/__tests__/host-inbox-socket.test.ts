import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deliverViaClaudeInboxSocket } from "../client/claude-inbox-socket.js";
import { DefaultClientProfileResolver } from "../client/client-profile-resolver.js";
import { hostInboxSocketPath, listenHostInbox, parentHostInboxSocket, pinHostInboxScope } from "../client/host-inbox-socket.js";

// Sockets live under a temp XDG_RUNTIME_DIR, never the real one.
let runtime: string;
let env: NodeJS.ProcessEnv;
let close: (() => void) | null = null;

beforeEach(() => {
  runtime = mkdtempSync(join(tmpdir(), "oab-rt-"));
  env = { XDG_RUNTIME_DIR: runtime };
});

afterEach(() => {
  close?.();
  close = null;
  rmSync(runtime, { recursive: true, force: true });
});

describe("host inbox socket", () => {
  it("turns a frame written by the adapter into one message for the host", async () => {
    const received: string[] = [];
    close = await listenHostInbox(4242, (c) => received.push(c), env);
    const ok = await deliverViaClaudeInboxSocket("hello pi", { socketPath: hostInboxSocketPath(4242, env) });
    expect(ok).toBe(true);
    await new Promise((r) => setTimeout(r, 50));
    expect(received).toEqual(["hello pi"]);
  });

  it("starts one turn when two adapters (or a sync replay) write the same message", async () => {
    const received: string[] = [];
    close = await listenHostInbox(4244, (c) => received.push(c), env);
    const socketPath = hostInboxSocketPath(4244, env);
    await deliverViaClaudeInboxSocket("same", { socketPath, id: "msg-1" });
    await deliverViaClaudeInboxSocket("same", { socketPath, id: "msg-1" });
    await deliverViaClaudeInboxSocket("other", { socketPath, id: "msg-2" });
    await new Promise((r) => setTimeout(r, 50));
    expect(received).toEqual(["same", "other"]);
  });

  it("never forwards an inherited Claude Code token to another agent's socket", async () => {
    const lines: string[] = [];
    const saved = process.env.CLAUDE_CODE_MESSAGING_TOKEN;
    process.env.CLAUDE_CODE_MESSAGING_TOKEN = "claude-secret";
    try {
      // A raw listener: record every frame, not just user ones.
      close = await listenHostInbox(4243, () => {}, env);
      close();
      const { createServer } = await import("node:net");
      const path = hostInboxSocketPath(4243, env);
      const server = createServer((c) => c.on("data", (d) => lines.push(String(d))));
      await new Promise<void>((r) => server.listen(path, () => r()));
      close = () => server.close();
      await deliverViaClaudeInboxSocket("x", { socketPath: path });
      await new Promise((r) => setTimeout(r, 50));
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_CODE_MESSAGING_TOKEN;
      else process.env.CLAUDE_CODE_MESSAGING_TOKEN = saved;
    }
    expect(lines.join("")).not.toContain("claude-secret");
    expect(lines.join("")).toContain('"type":"user"');
  });

  it("is private to the user and found from the adapter's parent pid", async () => {
    close = await listenHostInbox(process.ppid, () => {}, env);
    const path = hostInboxSocketPath(process.ppid, env);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(path, "..")).mode & 0o777).toBe(0o700);
    expect(parentHostInboxSocket(env)).toBe(path);
    const project = join(runtime, "project");
    const alias = join(runtime, "project-link");
    const other = join(runtime, "other-project");
    mkdirSync(project);
    mkdirSync(other);
    symlinkSync(project, alias, "dir");
    const pinned = pinHostInboxScope(alias);
    const otherScope = pinHostInboxScope(other);
    expect(pinned).not.toBeNull();
    expect(otherScope).not.toBeNull();
    expect(pinned).toBe(pinHostInboxScope(project));
    expect(otherScope).not.toBe(pinned);
    const scoped = hostInboxSocketPath(process.ppid, env, pinned!);
    const otherPath = hostInboxSocketPath(process.ppid, env, otherScope!);
    expect(scoped).not.toBe(path);
    expect(parentHostInboxSocket(env, pinned)).toBeNull(); // no unscoped fallback
    expect(parentHostInboxSocket(env, pinHostInboxScope(join(runtime, "missing")))).toBeNull();
    expect(pinHostInboxScope("relative")).toBeNull();
    expect(pinHostInboxScope(path)).toBeNull(); // not a directory
    const { createServer } = await import("node:net");
    const a = createServer();
    const b = createServer();
    try {
      await new Promise<void>((resolve, reject) => a.once("error", reject).listen(scoped, resolve));
      await new Promise<void>((resolve, reject) => b.once("error", reject).listen(otherPath, resolve));
      expect(parentHostInboxSocket(env, pinned)).toBe(scoped); // late listener discovered
      rmSync(alias);
      symlinkSync(other, alias, "dir");
      expect(pinHostInboxScope(alias)).toBe(otherScope);
      expect(parentHostInboxSocket(env, pinned)).toBe(scoped); // registration cannot switch to B
      await new Promise<void>((resolve) => a.close(() => resolve()));
      expect(parentHostInboxSocket(env, pinned)).toBeNull(); // B and pi remain listening
      expect(parentHostInboxSocket(env, otherScope)).toBe(otherPath);
      expect(parentHostInboxSocket(env)).toBe(path);
    } finally {
      if (a.listening) a.close();
      if (b.listening) b.close();
    }
    close();
    close = null;
    expect(parentHostInboxSocket(env)).toBeNull();
  });
});

describe("client profile for pi", () => {
  it("resolves pi's MCP client to its own profile, not Codex's", () => {
    expect(new DefaultClientProfileResolver().resolve({ clientName: "pi" }).id).toBe("pi");
  });
});
