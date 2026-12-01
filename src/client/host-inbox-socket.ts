/**
 * Host inbox sockets — native delivery for agents whose "start a turn" API only
 * exists inside their own process: an OpenCode plugin, a pi extension, an
 * Antigravity sidecar.
 *
 * That in-host component listens on a Unix socket named after the agent's pid.
 * The MCP adapter is a child of the same agent, so it finds the socket from
 * `process.ppid` and writes the same NDJSON frames it writes to Claude Code's
 * inbox socket (`{"type":"user","message":{"role":"user","content":...}}`).
 * The adapter keeps routing, the identity wall and acks; the host component
 * only turns a frame into a turn.
 *
 * The directory is 0700 and the socket 0600, so only the same user can write.
 *
 * Standalone copies of `listenHostInbox` live in the OpenCode plugin and the pi
 * extension (both are installed as single files) — keep them in sync.
 */

import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

// Keep this scope calculation identical in the standalone OpenCode plugin and adapter.
// Resolve once at registration/listen time, never again during delivery.
export function pinHostInboxScope(directory: string | undefined): string | null {
  if (!directory || !isAbsolute(directory)) return null;
  try {
    const canonical = realpathSync(directory);
    if (!statSync(canonical).isDirectory()) return null;
    return createHash("sha256").update(canonical).digest("hex").slice(0, 12);
  } catch {
    return null;
  }
}

/**
 * `inbox-<pid>.sock`, or `inbox-<pid>-<dirhash>.sock` when one host process
 * serves several projects (OpenCode 2's server runs a plugin instance per
 * directory). Scoped callers must pass the digest pinned at registration.
 */
export function hostInboxSocketPath(
  hostPid: number,
  env: NodeJS.ProcessEnv = process.env,
  scope?: string,
): string {
  return join(env.XDG_RUNTIME_DIR || tmpdir(), "open-agent-bridge", `inbox-${hostPid}${scope === undefined ? "" : `-${scope}`}.sock`);
}

/** A pinned scope selects only its own socket; null is invalid, undefined is unscoped pi.
 *  Check existence on every lookup so a late listener can become available. */
export function parentHostInboxSocket(env: NodeJS.ProcessEnv = process.env, scope?: string | null): string | null {
  if (scope === null) return null;
  const path = hostInboxSocketPath(process.ppid, env, scope);
  return existsSync(path) ? path : null;
}

/**
 * Listen on the inbox socket of `hostPid` and call `onMessage` with the content
 * of every `user` frame. Returns a close function that also removes the socket.
 */
export function listenHostInbox(
  hostPid: number,
  onMessage: (content: string) => void,
  env: NodeJS.ProcessEnv = process.env,
): Promise<() => void> {
  const path = hostInboxSocketPath(hostPid, env);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  rmSync(path, { force: true }); // a previous run of the same pid cannot still be listening
  const seen = new Set<string>();
  const server: Server = createServer((conn) => {
    let buf = "";
    conn.setEncoding("utf8");
    conn.on("data", (chunk) => {
      buf += chunk;
    });
    conn.on("end", () => {
      for (const line of buf.split("\n")) {
        if (!line.trim()) continue;
        try {
          const frame = JSON.parse(line) as { type?: string; id?: string; message?: { content?: unknown } };
          if (frame.type !== "user" || typeof frame.message?.content !== "string") continue;
          // Two adapters in one agent (an old MCP entry next to the plugin's) or a
          // registry replay write the same message twice; start its turn once.
          if (frame.id) {
            if (seen.has(frame.id)) continue;
            seen.add(frame.id);
            if (seen.size > 500) seen.delete(seen.values().next().value as string);
          }
          onMessage(frame.message.content);
        } catch {
          // not a frame — ignore
        }
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => {
      chmodSync(path, 0o600);
      resolve(() => {
        server.close();
        rmSync(path, { force: true });
      });
    });
  });
}
