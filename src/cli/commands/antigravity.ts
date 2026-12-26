import { execFileSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Command } from "commander";
import chalk from "chalk";
import { appendOriginalRequest } from "../../client/antigravity-agents-file.js";
import {
  buildSessionStartHookOutput,
  buildStopHookOutput,
} from "../../client/antigravity-hooks.js";
import { collectPendingForClient } from "../../client/antigravity-pending.js";
import { AntigravityLsBridgeService } from "../../client/antigravity-ls-bridge-service.js";
import { lsTargetFromEnv, readAgyConversation, writeAgyConversation } from "../../client/antigravity-ls-client.js";
import { RegistryClient } from "../../client/registry-client.js";
import {
  AGY_GROUP_TITLE,
  AGY_HOOK_PROCEED,
  agyBlocked,
  agyStatePath,
  fetchAgyUsage,
  findAgyBinary,
  recordAgyEdit,
  runAntigravity,
} from "../../gemini-web/antigravity-run.js";
import { AGY_WORKER_ID, AntigravityWorker } from "../../gemini-web/antigravity-worker.js";
import { ChannelTransport } from "../../client/channel-transport.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

/** Read all of stdin (hook event payload). Resolves "" if nothing is piped. */
async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/** Emit the hook result as JSON on stdout (Antigravity parses stdout as JSON). */
function emitHookOutput(output: unknown): void {
  process.stdout.write(JSON.stringify(output));
}

interface HookPayload {
  conversationId?: string;
  workspacePaths?: string[];
}

function parseHookPayload(raw: string): HookPayload {
  try {
    return JSON.parse(raw) as HookPayload;
  } catch {
    return {};
  }
}

/** The agy process running this hook. agy runs hooks through `sh -c`, so skip shells. */
function agyPidOfHook(): number | undefined {
  let pid = process.ppid;
  for (let i = 0; i < 4 && pid > 1; i++) {
    const [ppid, comm = ""] = execFileSync("ps", ["-o", "ppid=,comm=", "-p", String(pid)], { encoding: "utf8" })
      .trim()
      .split(/\s+/, 2);
    if (!/^(sh|bash|dash|zsh|env)$/.test(basename(comm))) return pid;
    pid = Number(ppid);
  }
  return undefined;
}

/**
 * Hand this session's conversation to the MCP adapter, which then starts turns
 * in it while agy is idle. Only `attach` (run by agy's agent) sees the LS token;
 * hooks only see the conversation, so they refresh the one `attach` recorded —
 * that follows /new and resumes. Returns whether live delivery is on.
 */
function recordAgyConversation(payload: HookPayload): boolean {
  try {
    const agyPid = agyPidOfHook();
    const target = lsTargetFromEnv() ?? (agyPid ? readAgyConversation(agyPid) : undefined);
    const cascadeId = payload.conversationId ?? process.env.ANTIGRAVITY_CONVERSATION_ID;
    if (target?.csrf && cascadeId && agyPid) {
      writeAgyConversation(agyPid, { url: target.url, csrf: target.csrf, cascadeId });
      return true;
    }
    // agy logs hook stderr: say which piece is missing (names only, never values).
    const missing = [!target?.csrf && "LS address/token (run `open-agent-bridge antigravity attach` from agy)", !cascadeId && "conversation id", !agyPid && "agy pid"];
    console.error(`[antigravity] live delivery off — missing ${missing.filter(Boolean).join(", ")}`);
  } catch (err) {
    console.error("[antigravity] could not record the conversation:", err instanceof Error ? err.message : err);
  }
  return false;
}

async function resolveClientId(
  registry: RegistryClient,
  project: string,
  clientId?: string,
  identity?: string,
): Promise<string | undefined> {
  if (clientId) return clientId;
  // When an identity namespace is set, pick the project session whose identity
  // matches — otherwise distinct tickets in the same project would be confused.
  if (identity) {
    const agents = await registry.listAgents({ project });
    const wanted = identity;
    const match = agents.find(
      (a) => a.entryType === "client" && (a.identity ?? "global") === wanted,
    );
    if (match) return match.agentId;
  }
  // Another agent (a Claude chat, say) may share the project: only agy sessions are ours.
  const project_ = project.toLowerCase();
  const agy = (await registry.listAgents()).find(
    (a) =>
      a.entryType === "client" &&
      /antigravity|^agy$/i.test(a.clientInfo?.clientName ?? "") &&
      (a.projectPath.toLowerCase().includes(project_) || a.projectName.toLowerCase().includes(project_)),
  );
  return agy?.agentId;
}

/** A headless `oab antigravity run` is one bounded job: no attach, no channel turns. */
const headlessRun = () => process.env.OAB_AGY_RUN === "1";

export function registerAntigravityCommand(program: Command): void {
  const antigravity = program
    .command("antigravity")
    .description("Antigravity CLI (`agy`) integration: native channels via MCP + hooks");

  // ── antigravity install-plugin ───────────────────────────────────────────────
  // The shared plugin (the one Claude Code and Codex install) also carries agy's
  // pieces: mcp_config.json, hooks.json (the hooks that hand the adapter agy's
  // live conversation) and the skill.
  antigravity
    .command("install-plugin")
    .description("Install the open-agent-bridge plugin into agy: MCP server, hooks for live delivery, and the skill")
    .action(() => {
      const pluginDir = resolve(__dirname, "../../../plugins/open-agent-bridge");
      if (!existsSync(join(pluginDir, "plugin.json"))) {
        console.error(chalk.red("✗") + ` plugin not found at ${pluginDir}`);
        process.exit(1);
      }
      const agy = findAgyBinary();
      try {
        if (!agy) throw new Error("agy not found");
        execFileSync(agy, ["plugin", "install", pluginDir], { stdio: "inherit" });
      } catch {
        console.error(chalk.red("✗") + " `agy plugin install` failed — is agy ≥ 1.3 installed (PATH, OAB_AGY_BINARY, or the Gemini app)?");
        process.exit(1);
      }
      // Where the sidecar lived before plugins carried it; agy no longer loads it.
      rmSync(join(homedir(), ".gemini", "config", "sidecars", "open-agent-bridge"), { recursive: true, force: true });
      console.log(chalk.green("✓") + " open-agent-bridge plugin installed in agy — restart agy to load it.");
    });

  // ── antigravity attach ───────────────────────────────────────────────────────
  // agy gives its LS address and token to the commands its agent runs, not to
  // hooks or MCP servers — so the agent runs this once per conversation.
  antigravity
    .command("attach")
    .description("Run from inside agy (by its agent): let open-agent-bridge start turns in this conversation")
    .action(() => {
      if (recordAgyConversation({})) console.log("open-agent-bridge: live delivery on for this agy session.");
      else process.exitCode = 1;
    });

  // ── antigravity hook-stop ────────────────────────────────────────────────────
  antigravity
    .command("hook-stop")
    .description("Stop hook: deliver pending channel messages and force agy to continue")
    .option("--project <path>", "Workspace path (default: the hook's workspace)")
    .option("--registry-url <url>", "Registry URL", "http://localhost:4999")
    .option("--client-id <id>", "Explicit Antigravity client session ID")
    .option("--identity <id>", "Channel namespace to resolve the session for (default: global)")
    .action(async (options) => {
      const payload = parseHookPayload(await readStdin());
      if (headlessRun()) {
        emitHookOutput({});
        return;
      }
      recordAgyConversation(payload);
      // Plugin hooks run in the plugin's directory, not the workspace.
      const project: string = options.project ?? payload.workspacePaths?.[0] ?? process.cwd();
      try {
        const registry = new RegistryClient(options.registryUrl);
        const clientId = await resolveClientId(registry, project, options.clientId, options.identity);
        if (!clientId) {
          emitHookOutput({});
          return;
        }

        const pending = await collectPendingForClient(registry, clientId);
        for (const msg of pending) {
          appendOriginalRequest(project, {
            messageId: msg.messageId,
            fromAgentId: msg.fromAgentId,
            fromAgentName: msg.fromAgentName,
            conversationId: msg.conversationId,
            content: msg.content,
            timestampIso: new Date().toISOString(),
          });
        }

        emitHookOutput(buildStopHookOutput(pending));
      } catch (err) {
        console.error("[antigravity hook-stop]", err instanceof Error ? err.message : err);
        emitHookOutput({}); // never block the agent on a bridge error
      }
    });

  // ── antigravity hook-session-start ───────────────────────────────────────────
  antigravity
    .command("hook-session-start")
    .description("SessionStart hook: attach live delivery and surface pending channel messages")
    .option("--project <path>", "Workspace path (default: the hook's workspace)")
    .option("--registry-url <url>", "Registry URL", "http://localhost:4999")
    .option("--client-id <id>", "Explicit Antigravity client session ID")
    .option("--identity <id>", "Channel namespace to resolve the session for (default: global)")
    .action(async (options) => {
      const payload = parseHookPayload(await readStdin());
      if (headlessRun()) {
        emitHookOutput({});
        return;
      }
      const attached = recordAgyConversation(payload);
      const project: string = options.project ?? payload.workspacePaths?.[0] ?? process.cwd();
      let pending = 0;
      try {
        const registry = new RegistryClient(options.registryUrl);
        const clientId = await resolveClientId(registry, project, options.clientId, options.identity);
        if (clientId) pending = (await collectPendingForClient(registry, clientId)).length;
      } catch (err) {
        console.error("[antigravity hook-session-start]", err instanceof Error ? err.message : err);
      }
      emitHookOutput(buildSessionStartHookOutput(pending, { attached }));
    });

  // ── antigravity run — one bounded headless agy job, like `oab codex run` ───────
  antigravity
    .command("run")
    .description(
      "Run one headless Antigravity job (no app window): [--model M|flash|flash-low|helium|sonnet|opus|gpt] [--effort E] " +
        "[--mode plan|accept-edits] [--conversation ID] [--timeout S] [--skip-permissions] [--oab-force] -- <prompt>. " +
        "Plan mode, the default, is read-only. " +
        "Refuses when the model group's quota is low, gives agy its Claude contact (and a progress file when it edits), " +
        "ledgers its edits, and on an early stop prints a takeover note (a quota stop is recorded account-wide)",
    )
    .argument("[args...]", "options and prompt")
    .allowUnknownOption(true)
    .helpOption(false)
    .action(async (args: string[]) => {
      process.exit(await runAntigravity(args ?? []));
    });

  // ── antigravity usage — quota per model group (local command: no model turn) ──
  antigravity
    .command("usage")
    .description("Show Antigravity's quota per model group (no model turn) and refresh the cache the live worker status reads")
    .option("--json", "Print the raw reading")
    .action(async (options) => {
      const agy = findAgyBinary();
      if (!agy) {
        console.error(chalk.red("✗") + " agy not found (set OAB_AGY_BINARY, or install the Gemini or Antigravity app)");
        process.exit(127);
      }
      const usage = await fetchAgyUsage(agy, dirname(agyStatePath()));
      if (!usage) {
        console.error(chalk.red("✗") + " could not read `agy -p /usage`");
        process.exit(1);
      }
      if (options.json) {
        console.log(JSON.stringify(usage, null, 2));
        return;
      }
      for (const g of usage.groups) {
        const buckets = g.buckets
          .map((b) => `${b.window === "5h" ? "5-hour" : "weekly"} ${Math.round(b.remaining * 100)}% left (resets ${new Date(b.resetAt).toLocaleString()})`)
          .join(" · ");
        const blocked = agyBlocked(usage, g.group);
        console.log(`${AGY_GROUP_TITLE[g.group]}: ${buckets} — ${blocked ? chalk.yellow(`runs refused: ${blocked.reason}`) : chalk.green("OK to start")}`);
      }
    });

  // ── antigravity hook-pre-tool — edit ledger for agy's file edits ─────────────
  antigravity
    .command("hook-pre-tool")
    .description("PreToolUse hook: snapshot the files an agy edit tool changes into the edit ledger (never blocks the tool)")
    .action(async () => {
      try {
        const id = recordAgyEdit(await readStdin());
        if (id) console.error(`[antigravity] edit ledger ${id}`);
      } catch (err) {
        console.error("[antigravity hook-pre-tool]", err instanceof Error ? err.message : err);
      }
      emitHookOutput(AGY_HOOK_PROCEED); // `{}` would deny the tool
    });

  // ── antigravity serve — Antigravity as a peer that takes tasks ───────────────
  antigravity
    .command("serve")
    .description(
      "Register the Antigravity worker: any local agent (Claude, Codex, the Gemini relay) can hand it a task with " +
        "message_client_session; each task runs in headless agy (read-only unless the task says mode: accept-edits) and the answer comes back as the reply",
    )
    .option("--registry-url <url>", "Registry URL", "http://localhost:4999")
    .option("--identity <id>", "Channel namespace", "global")
    .option("--project <path>", "Folder the worker registers under (tasks run in the sender's folder)", join(homedir(), "AgentBridge"))
    .option("--agent-id <id>", "Registry id of the worker", AGY_WORKER_ID)
    .option("--poll-interval-ms <n>", "Polling interval in ms", "1500")
    .option("--timeout <s>", "Longest run per task in seconds", "1800")
    .option("--once", "Run one poll, wait for the queued tasks, and exit")
    .action(async (options) => {
      const worker = new AntigravityWorker({
        registryUrl: options.registryUrl,
        identity: options.identity,
        projectPath: resolve(options.project),
        agentId: options.agentId,
        timeoutS: Number(options.timeout),
      });
      const transport = new ChannelTransport({ registryUrl: options.registryUrl });
      const stop = () => {
        void transport.deregisterClient(worker.agentId).catch(() => {}).finally(() => process.exit(0));
      };
      process.on("SIGTERM", stop);
      process.on("SIGINT", stop);
      if (options.once) {
        await worker.tick();
        await worker.idle();
        return;
      }
      console.error(chalk.green("✓") + ` Antigravity worker ${worker.agentId} running (identity ${options.identity}). Ctrl-C to stop.`);
      let usageAt = 0;
      for (;;) {
        // The quota reading is a local agy command (no model turn); the live worker status shows it.
        const agy = Date.now() - usageAt >= 600_000 ? findAgyBinary() : null;
        if (agy) {
          usageAt = Date.now();
          void fetchAgyUsage(agy, dirname(agyStatePath())).catch(() => null);
        }
        try {
          await worker.tick();
        } catch (err) {
          console.error("[antigravity serve]", err instanceof Error ? err.message : err);
        }
        await new Promise((r) => setTimeout(r, Number(options.pollIntervalMs)));
      }
    });

  // ── antigravity ls-push ──────────────────────────────────────────────────────
  antigravity
    .command("ls-push")
    .description(
      "Legacy (agy < 1.3): poll the registry and deliver into a live agy TUI via its " +
        "language server. agy ≥ 1.3 refuses these calls without its CSRF token; use " +
        "`install-plugin` + `attach` instead.",
    )
    .option("--project <path>", "Workspace path", process.cwd())
    .option("--registry-url <url>", "Registry URL", "http://localhost:4999")
    .option("--identity <id>", "Channel namespace of the agy session (default: global)")
    .option("--client-id <id>", "Explicit Antigravity client session ID")
    .option("--poll-interval-ms <n>", "Polling interval in ms", "2000")
    .option("--retry-interval-ms <n>", "Re-injection blackout per message in ms", "30000")
    .option("--once", "Run a single poll cycle and exit")
    .option("--verbose", "Verbose logs")
    .action(async (options) => {
      const service = new AntigravityLsBridgeService({
        projectPath: options.project,
        registryUrl: options.registryUrl,
        identity: options.identity,
        clientId: options.clientId,
        pollIntervalMs: Number(options.pollIntervalMs),
        retryIntervalMs: Number(options.retryIntervalMs),
        verbose: options.verbose ?? true,
      });
      if (options.once) {
        const n = await service.runOnce();
        console.error(`[antigravity ls-push] injected ${n} message(s)`);
        return;
      }
      console.error(
        chalk.green("✓") +
          ` Antigravity ls-push running (project: ${options.project}, identity: ${options.identity ?? "global"}). Ctrl-C to stop.`,
      );
      await service.start();
    });
}
