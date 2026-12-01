/**
 * Codex native delivery through the app-server daemon (codex-cli ≥ 0.162).
 *
 * The interactive `codex` TUI no longer runs its own engine: it attaches to a
 * shared app-server daemon listening on a Unix socket (WebSocket over UDS) at
 * `$CODEX_HOME/app-server-control/app-server-control.sock`. The MCP adapter is
 * one of that daemon's MCP servers (one per thread), so it can open the same
 * socket, find its own thread and start a turn there. The message shows up
 * in the user's live TUI as a new turn and Codex answers it in place, calling
 * the `reply` tool like any other MCP tool — the Codex counterpart of the
 * Claude Code inbox socket (verified against codex-cli 0.162.1).
 *
 * A busy thread is not interrupted: we wait for its `thread/status/changed`
 * to `idle` and take the next turn, the same queueing Claude Code applies.
 */

import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join, parse, resolve } from "node:path";
import { WebSocket } from "ws";
import { canonicalCodexHome, configuredCodexHomes } from "../gemini-web/codex-twins.js";

interface RpcMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: unknown;
}

interface ThreadSummary {
  id: string;
  cwd?: string;
  status?: { type?: string };
}

export interface CodexDaemonOptions {
  /** Project directory; the target is a loaded thread whose cwd matches it. */
  cwd: string;
  /** Exact existing thread. With no binding, only an unambiguous single candidate is accepted. */
  threadId?: string;
  /** Explicit, server-selected canonical Codex home. Required for delivery. */
  codexHome?: string;
  /** An optional assertion of the selected home's socket path, never an override. */
  socketPath?: string | null;
  /** How long to wait for a busy thread to go idle before giving up. */
  idleWaitMs?: number;
  /** How long connecting + finding the thread may take. Default 10 s. */
  discoveryTimeoutMs?: number;
  /** When this adapter process started (ms epoch). Default: from process.uptime(). */
  startedAt?: number;
  /** Journaled callers must not retry when turn/start may already have been accepted. */
  rejectAmbiguous?: boolean;
}

/**
 * True when `codex --version` output names a release whose TUI runs on the
 * shared app-server daemon (≥ 0.162), i.e. one this module can deliver into.
 */
export function codexSupportsDaemon(versionOutput: string | null | undefined): boolean {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(versionOutput ?? "");
  // ponytail: unknown version → assume modern; `oab codex start` covers older ones.
  if (!m) return true;
  const [major, minor, patch] = m.slice(1).map(Number);
  return major * 1e6 + minor * 1e3 + patch >= 162_000;
}

const CODEX_VALUE_FLAGS = new Set(["-c", "--config", "-m", "--model", "-p", "--profile", "-C", "--cd", "-s", "--sandbox", "-a", "--ask-for-approval", "-i", "--image", "--enable", "--disable", "--add-dir", "--local-provider"]);

/** True for the command line of a headless `codex exec` run (`[path/]codex [flags] exec …`). */
export function isCodexExecCommand(command: string): boolean {
  // The binary path may contain spaces; its last segment is `codex`.
  const rest = /(?:^|\/)codex(?=\s|$)(.*)$/s.exec(command.trim())?.[1] ?? null;
  if (rest === null) return false;
  const words = rest.trim().split(/\s+/);
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w.startsWith("-")) {
      if (CODEX_VALUE_FLAGS.has(w)) i++;
      continue;
    }
    return w === "exec" || w === "e";
  }
  return false;
}

let headlessParent: boolean | undefined;
/**
 * True when this adapter runs under a headless `codex exec` (an `oab codex run` or a bridge
 * wakeup). Such a run has no live session to push a reply into: it must receive the reply
 * inside the tool call that asked, even while a Codex app daemon is running for other chats.
 */
export function codexHeadlessParent(ppid: number = process.ppid): boolean {
  if (headlessParent !== undefined && ppid === process.ppid) return headlessParent;
  let result = false;
  try {
    result = isCodexExecCommand(execFileSync("ps", ["-ww", "-o", "command=", "-p", String(ppid)], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }));
  } catch {
    // ps unavailable or the parent is gone: treat as interactive.
  }
  if (ppid === process.ppid) headlessParent = result;
  return result;
}

const CONTROL_DIRECTORY = "app-server-control";
const CONTROL_SOCKET = "app-server-control.sock";
const INSPECTION_TIMEOUT_MS = 2000;

interface SocketSnapshot {
  link: { dev: number; ino: number; uid: number; mode: number };
  linkTarget: string | null;
  targetPath: string;
  target: { dev: number; ino: number; uid: number; mode: number };
}

/**
 * Every directory component must be a real directory owned by this user or
 * root. Writable ancestors are accepted only for root-owned sticky temp dirs;
 * the final directory must always be user-owned and non-writable by others.
 */
function protectedDirectoryChain(path: string, uid: number): boolean {
  const absolute = resolve(path);
  if (realpathSync(absolute) !== absolute) return false;
  const root = parse(absolute).root;
  if (absolute === root) {
    const stat = lstatSync(root);
    return stat.isDirectory() && stat.uid === uid && (stat.mode & 0o022) === 0;
  }
  let current = root;
  for (const part of absolute.slice(root.length).split(/[\\/]/).filter(Boolean)) {
    current = join(current, part);
    const stat = lstatSync(current);
    if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(current) !== current) return false;
    const final = current === absolute;
    if (final ? stat.uid !== uid : stat.uid !== 0 && stat.uid !== uid) return false;
    const writable = (stat.mode & 0o022) !== 0;
    if (writable && !(stat.uid === 0 && (stat.mode & 0o1000) !== 0)) return false;
  }
  return true;
}

/** An owned directory with a protected path from the filesystem root. */
function ownedDirectory(path: string, uid: number): boolean {
  return protectedDirectoryChain(path, uid);
}

/** Snapshot either the direct socket or the daemon's supported symlink to it. */
function inspectSocket(path: string, uid: number): SocketSnapshot | null {
  const link = lstatSync(path);
  if (link.uid !== uid) return null;
  let linkTarget: string | null = null;
  if (link.isSymbolicLink()) {
    linkTarget = readlinkSync(path);
    if (!linkTarget) return null;
  } else if (!link.isSocket()) {
    return null;
  }

  const targetPath = realpathSync(path);
  const target = lstatSync(targetPath);
  if (!target.isSocket() || target.uid !== uid || realpathSync(targetPath) !== targetPath) return null;
  if (!protectedDirectoryChain(dirname(targetPath), uid)) return null;

  return {
    link: { dev: link.dev, ino: link.ino, uid: link.uid, mode: link.mode },
    linkTarget,
    targetPath,
    target: { dev: target.dev, ino: target.ino, uid: target.uid, mode: target.mode },
  };
}

function sameIdentity(
  actual: { dev: number; ino: number; uid: number; mode: number },
  expected: { dev: number; ino: number; uid: number; mode: number },
): boolean {
  return actual.dev === expected.dev && actual.ino === expected.ino &&
    actual.uid === expected.uid && actual.mode === expected.mode;
}

/** Re-resolve and compare both the link inode and the actual socket inode. */
function socketSnapshotUnchanged(path: string, uid: number, before: SocketSnapshot): boolean {
  const link = lstatSync(path);
  if (!sameIdentity(link, before.link)) return false;
  const linkTarget = link.isSymbolicLink() ? readlinkSync(path) : null;
  if (linkTarget !== before.linkTarget) return false;
  const targetPath = realpathSync(path);
  if (targetPath !== before.targetPath) return false;
  const target = lstatSync(targetPath);
  return target.isSocket() && target.uid === uid && sameIdentity(target, before.target) &&
    protectedDirectoryChain(dirname(targetPath), uid);
}

/**
 * Find the unique Codex process that has this exact Unix socket open.
 * lsof's -u filter scopes discovery to the selected OS user; processUidMatches
 * independently verifies the PID's real/effective filesystem credentials.
 */
function socketOwner(path: string, uid: number): number | null {
  const output = execFileSync("lsof", ["-nP", "-a", "-U", "-u", String(uid), "-Fpcfn"], {
    encoding: "utf8", timeout: INSPECTION_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
  });
  const owners = new Map<number, string>();
  let pid = 0;
  let command = "";
  for (const line of output.split("\n")) {
    const value = line.slice(1);
    switch (line[0]) {
      case "p": pid = Number(value); command = ""; break;
      case "c": command = value; break;
      case "n": {
        const name = value.replace(/ type=STREAM(?: \(LISTEN\))?$/, "");
        if (name === path && Number.isSafeInteger(pid) && pid > 0) owners.set(pid, command);
        break;
      }
    }
  }
  if (owners.size !== 1) return null;
  const [entry] = owners;
  return /^(codex|codex-app-server)$/i.test(entry[1]) ? entry[0] : null;
}

function processUidMatches(pid: number, uid: number): boolean {
  if (process.platform === "linux") {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const match = /^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)$/m.exec(status);
    return !!match && match.slice(1).every(value => Number(value) === uid);
  }
  if (process.platform === "darwin") {
    const output = execFileSync("ps", ["-o", "ruid=", "-o", "uid=", "-p", String(pid)], {
      encoding: "utf8", timeout: INSPECTION_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const ids = output.trim().split(/\s+/).map(Number);
    return ids.length === 2 && ids.every(value => value === uid);
  }
  return false;
}

/** Read only the process environment entries needed to bind the socket to a home. */
function processEnvironment(pid: number, selectedHome: string): string[] | null {
  if (process.platform === "linux") {
    return readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
  }
  if (process.platform === "darwin") {
    // ps renders environment as whitespace-separated KEY=value entries.
    // Paths containing whitespace cannot be verified with this interface.
    if (/\s/.test(selectedHome)) return null;
    return execFileSync("ps", ["eww", "-p", String(pid), "-o", "command="], {
      encoding: "utf8", timeout: INSPECTION_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim().split(/\s+/);
  }
  return null;
}

/** Cross-check the OS owner and exact configured Codex home for the socket PID. */
function processMatchesHome(
  pid: number,
  selectedHome: string,
  desktopHome: string,
  accountHome: string,
  uid: number,
): boolean {
  if (!processUidMatches(pid, uid)) return false;
  const entries = processEnvironment(pid, selectedHome);
  if (!entries) return false;
  const codexHomes = entries.filter(entry => entry.startsWith("CODEX_HOME="));
  const homes = entries.filter(entry => entry.startsWith("HOME="));
  if (codexHomes.length > 1 || homes.length > 1) return false;
  if (codexHomes.length === 1) {
    const value = codexHomes[0].slice("CODEX_HOME=".length);
    return canonicalCodexHome(value) === selectedHome;
  }
  // Without CODEX_HOME, Codex uses HOME/.codex; this is valid only for the
  // configured Desktop twin, never for an arbitrary or CLI home.
  return selectedHome === desktopHome && homes.length === 1 &&
    canonicalCodexHome(homes[0].slice("HOME=".length)) === accountHome &&
    selectedHome === join(accountHome, ".codex");
}

/**
 * The daemon's verified control socket, or null when provenance is unavailable.
 * No argument defaults to the configured Desktop home for legacy management only.
 * A string selects a server-provided home; an env object remains supported for
 * existing management callers, with an optional explicit home as its second arg.
 */
export function codexDaemonSocketPath(
  envOrHome: NodeJS.ProcessEnv | string = process.env,
  selectedHome?: string,
): string | null {
  try {
    if (typeof envOrHome === "string" && selectedHome !== undefined &&
        canonicalCodexHome(envOrHome) !== canonicalCodexHome(selectedHome)) return null;
    const env = typeof envOrHome === "string" ? process.env : envOrHome;
    const requested = typeof envOrHome === "string" ? envOrHome : selectedHome;
    if (requested !== undefined && !requested.trim()) return null;
    const homes = configuredCodexHomes(env);
    const home = requested === undefined ? homes.desktop : canonicalCodexHome(requested);
    if (home !== homes.desktop && home !== homes.cli) return null;

    const account = userInfo();
    const uid = process.getuid?.();
    if (uid === undefined || uid < 0 || uid !== account.uid) return null;
    const accountHome = realpathSync(account.homedir);
    if (!ownedDirectory(home, uid)) return null;

    const runtime = join(home, CONTROL_DIRECTORY);
    if (!ownedDirectory(runtime, uid)) return null;
    const path = join(runtime, CONTROL_SOCKET);
    const before = inspectSocket(path, uid);
    if (!before) return null;

    const pid = socketOwner(before.targetPath, uid);
    if (pid === null || !processMatchesHome(pid, home, homes.desktop, accountHome, uid)) return null;

    // Recheck link, target, owner and home after process inspection to detect
    // symlink replacement, target replacement, PID reuse, or a changed owner.
    if (socketOwner(before.targetPath, uid) !== pid ||
        !processMatchesHome(pid, home, homes.desktop, accountHome, uid)) return null;
    return ownedDirectory(home, uid) && ownedDirectory(runtime, uid) &&
      socketSnapshotUnchanged(path, uid, before) ? path : null;
  } catch {
    return null;
  }
}
/**
 * Start a turn with `content` on the live Codex thread for `cwd`. Resolves
 * `true` once the daemon accepted the turn; `false` when there is no daemon,
 * no loaded thread for the project, a newer session owns the project, the
 * thread stayed busy past `idleWaitMs`, or anything failed — so the caller can
 * leave the message pending and retry later. With rejectAmbiguous, a lost
 * turn/start acknowledgement rejects instead, so journaled callers retain it.
 */
export function deliverViaCodexDaemon(content: string, options: CodexDaemonOptions): Promise<boolean> {
  // A management default or caller-supplied socket path is not delivery authority.
  if (!options.codexHome) return Promise.resolve(false);
  const socketPath = codexDaemonSocketPath(options.codexHome);
  if (!socketPath || (options.socketPath !== undefined && options.socketPath !== socketPath)) {
    return Promise.resolve(false);
  }

  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws+unix://${socketPath}:/`);
    const pending = new Map<number, (msg: RpcMessage) => void>();
    /** Latest status per thread, including changes that land mid-discovery. */
    const statusOf = new Map<string, string>();
    let nextId = 0;
    let threadId: string | null = null;
    let started = false;
    let settled = false;

    const done = (ok: boolean, refused = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(discoveryTimer);
      ws.close();
      if (!ok && started && !refused && options.rejectAmbiguous) reject(Error('Codex daemon turn/start acceptance is uncertain; retained for inspection, do not resend'));
      else resolve(ok);
    };
    // ponytail: one flat budget covers connect + waiting for idle; a thread busy
    // longer than this stays pending for the next registry sync instead of
    // holding a socket open.
    const timer = setTimeout(() => done(false), options.idleWaitMs ?? 5 * 60_000);
    // A daemon that accepts the connection but never answers must not hold the
    // message for the whole idle budget.
    const discoveryTimer = setTimeout(() => threadId || done(false), options.discoveryTimeoutMs ?? 10_000);

    const call = (method: string, params: Record<string, unknown>) =>
      new Promise<RpcMessage>((res) => {
        const id = ++nextId;
        pending.set(id, res);
        ws.send(JSON.stringify({ id, method, params }));
      });

    const startTurn = async () => {
      if (started || !threadId) return;
      started = true;
      const res = await call("turn/start", { threadId, input: [{ type: "text", text: content }] });
      done(!res.error, !!res.error);
    };

    ws.on("message", (raw) => {
      let msg: RpcMessage;
      try {
        msg = JSON.parse(String(raw)) as RpcMessage;
      } catch {
        return;
      }
      if (msg.id !== undefined) {
        pending.get(msg.id)?.(msg);
        pending.delete(msg.id);
        return;
      }
      const status = msg.params?.status as { type?: string } | undefined;
      const changed = msg.params?.threadId;
      if (msg.method === "thread/status/changed" && typeof changed === "string" && status?.type) {
        statusOf.set(changed, status.type);
        if (changed === threadId && status.type === "idle") void startTurn();
      }
    });
    ws.on("error", () => done(false));
    ws.on("close", () => done(false));
    ws.on("open", async () => {
      try {
        await call("initialize", { clientInfo: { name: "open-agent-bridge", version: "0.1.0" } });
        ws.send(JSON.stringify({ method: "initialized" }));
        // thread/read, not thread/list: a thread with no turns yet is not listed.
        const loaded = ((await call("thread/loaded/list", {})).result?.data as string[]) ?? [];
        const candidates: ThreadSummary[] = [];
        for (const id of loaded) {
          const read = (await call("thread/read", { threadId: id })).result;
          const thread = (read?.thread ?? read) as ThreadSummary | undefined;
          if (thread?.cwd === options.cwd && thread.id === id) candidates.push({ ...thread, id });
        }
        // Creation-time guessing can send a resumed chat's work to a different chat.
        // Never substitute another target when an explicit thread isn't loaded.
        const thread = options.threadId
          ? candidates.find(candidate => candidate.id === options.threadId)
          : candidates.length === 1 ? candidates[0] : undefined;
        if (!thread) return done(false);
        threadId = thread.id;
        if ((statusOf.get(thread.id) ?? thread.status?.type) === "idle") await startTurn();
      } catch {
        done(false);
      }
    });
  });
}
