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
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";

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
  /** An optional assertion of the selected home\'s socket path, never an override. */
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

/** An owned, non-aliased directory that other users cannot replace entries in. */
function ownedDirectory(path: string, uid: number): boolean {
  const stat = lstatSync(path);
  return stat.isDirectory() && stat.uid === uid && (stat.mode & 0o022) === 0 &&
    realpathSync(path) === path;
}

/**
 * Obtain the PID from the OS's open Unix-socket inventory, not from a guessed
 * process name, pidfile, or whichever Codex process happens to be newest.
 * Require a unique Codex owner of this exact bound pathname and UID.
 */
function socketOwner(path: string, uid: number): number | null {
  const output = execFileSync("lsof", ["-nP", "-a", "-U", "-u", String(uid), "-Fpcufn"], {
    encoding: "utf8", timeout: INSPECTION_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
  });
  const owners = new Map<number, { uid: string; command: string }>();
  let pid = 0;
  let command = "";
  let owner = "";
  for (const line of output.split("\n")) {
    const value = line.slice(1);
    switch (line[0]) {
      case "p": pid = Number(value); command = ""; owner = ""; break;
      case "c": command = value; break;
      case "u": owner = value; break;
      case "n":
        // Linux lsof may append the Unix socket type/listening state.
        // Do not accept connected endpoints or paths with arbitrary suffixes.
        if (Number.isSafeInteger(pid) && pid > 0 &&
            (value === path || value === path + " type=STREAM" ||
             value === path + " type=STREAM (LISTEN)")) {
          owners.set(pid, { uid: owner, command });
        }
        break;
    }
  }
  if (owners.size !== 1) return null;
  const [entry] = owners;
  return entry[1].uid === String(uid) &&
    /^(codex|codex-app-server)$/.test(entry[1].command) ? entry[0] : null;
}

/** Cross-check the discovered process's home; unavailable evidence is not a match. */
function processMatchesHome(pid: number, selectedHome: string, accountHome: string): boolean {
  let entries: string[];
  if (process.platform === "linux") {
    entries = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
  } else if (process.platform === "darwin") {
    // BSD ps exposes argv + environment as text. Reject ambiguous values
    // rather than attempting to infer a home from a partial pathname.
    if (/\s/.test(selectedHome) || /\s/.test(accountHome)) return false;
    const output = execFileSync("ps", ["eww", "-p", String(pid), "-o", "command="], {
      encoding: "utf8", timeout: INSPECTION_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "ignore"],
    });
    entries = output.trim().split(/\s+/);
  } else {
    return false;
  }
  const codexHomes = entries.filter(entry => entry.startsWith("CODEX_HOME="));
  const homes = entries.filter(entry => entry.startsWith("HOME="));
  if (codexHomes.length > 1 || homes.length > 1) return false;
  if (codexHomes.length === 1) {
    const value = codexHomes[0].slice("CODEX_HOME=".length);
    return value === selectedHome || value === join(accountHome, selectedHome.endsWith("/.codex-cli") ? ".codex-cli" : ".codex");
  }
  // Only Desktop can use Codex's implicit default. HOME must be observable.
  return selectedHome === join(realpathSync(accountHome), ".codex") &&
    homes.length === 1 && (homes[0] === `HOME=${accountHome}` ||
      homes[0] === `HOME=${realpathSync(accountHome)}`);
}

/**
 * The daemon's verified control socket, or null for unavailable provenance.
 * No argument means Desktop for legacy management calls only. An old env
 * argument remains source-compatible but cannot select a daemon; use an
 * explicit home string (or the second argument for old env callers).
 */
export function codexDaemonSocketPath(
  envOrHome: NodeJS.ProcessEnv | string = process.env,
  selectedHome?: string,
): string | null {
  try {
    if (typeof envOrHome === "string" && selectedHome !== undefined && envOrHome !== selectedHome) return null;
    const account = userInfo();
    const uid = process.getuid?.();
    if (uid === undefined || uid < 0 || uid !== account.uid) return null;
    const parent = realpathSync(account.homedir);
    const requested = typeof envOrHome === "string" ? envOrHome : selectedHome;
    const desktop = join(parent, ".codex");
    const cli = join(parent, ".codex-cli");
    const home = requested === undefined || requested === desktop || requested === join(account.homedir, ".codex")
      ? desktop
      : requested === cli || requested === join(account.homedir, ".codex-cli") ? cli : null;
    if (!home || !ownedDirectory(home, uid)) return null;
    const runtime = join(home, CONTROL_DIRECTORY);
    if (!ownedDirectory(runtime, uid)) return null;
    const path = join(runtime, CONTROL_SOCKET);
    const before = lstatSync(path);
    if (!before.isSocket() || before.uid !== uid || realpathSync(path) !== path) return null;
    const pid = socketOwner(path, uid);
    if (pid === null || !processMatchesHome(pid, home, account.homedir)) return null;
    // Detect replacement during inspection. This is a pathname check, not
    // kernel peer authentication; never treat absent evidence as success.
    const after = lstatSync(path);
    if (!after.isSocket() || after.uid !== uid || before.dev !== after.dev || before.ino !== after.ino ||
        !ownedDirectory(home, uid) || !ownedDirectory(runtime, uid) || realpathSync(path) !== path) return null;
    return path;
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
