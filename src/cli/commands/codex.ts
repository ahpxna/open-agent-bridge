import { spawn } from "node:child_process";
import { createWriteStream, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir, homedir } from "node:os";
import {SessionRouter,localThreads} from '../../gemini-web/session-router.js';
import { createServer } from "node:net";
import { type Command, Option } from "commander";
import chalk from "chalk";
import { CodexTmuxBridgeService } from "../../client/codex-tmux-bridge-service.js";
import { detectCurrentTmuxBinding } from "../../client/codex-tmux.js";
import { readCurrentCodexSession, writeCurrentCodexSession } from "../../client/codex-session-files.js";
import { CodexAppServerBridge } from "../../client/codex-app-server-bridge.js";
import { RegistryServer } from "../../registry/server.js";
import { RegistryClient } from "../../client/registry-client.js";
import { buildMcpServerEntry, writeCodexProjectConfig } from "../lib/mcp-config.js";
import { CodexLaneStore, CodexResumeQueue, runCodex, type CodexResume } from "../../gemini-web/codex-run.js";
import { defaultCodexBinary } from "../../gemini-web/codex-app-server.js";
import {
  addCodexAccount, codexAccountQuotas, openSignIn, promptCodexSwitch, saveActiveCodexAccount, switchCodexAccount,
  type CodexAccount, type CodexSwitchResult,
} from "../../gemini-web/codex-accounts.js";
import { switchAndContinue } from "../../gemini-web/codex-continue.js";
import { codexLiveRateLimits, type CodexLiveReading } from "../../gemini-web/codex-quota.js";
import { codexTwinLinks, defaultCodexTwin, linkCodexTwin, twinHome, twinTitle } from "../../gemini-web/codex-twins.js";

function isPortAvailable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.once("listening", () => { server.close(); resolve(true); });
    server.listen(port, "127.0.0.1");
  });
}

async function findAvailablePort(startPort: number, maxAttempts = 20): Promise<number> {
  for (let port = startPort; port < startPort + maxAttempts; port++) {
    if (await isPortAvailable(port)) return port;
  }
  throw new Error(`No available port found in range ${startPort}–${startPort + maxAttempts - 1}`);
}

// Reasoning efforts codex-cli 0.146 knows; the model must also advertise the
// one picked, or turn/start is rejected (and the message is acked `failed`).
const effortOption = () =>
  new Option("--effort <level>", "Reasoning effort for channel turns; `ultra` = proactive sub-agent delegation")
    .choices(["minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);

export function registerCodexCommand(program: Command): void {
  const codex = program.command("codex").description("Codex-specific utilities");

  const queue=codex.command('queue').description('Inspect or cancel durable Codex tasks waiting for quota reset (FIFO per account)');
  const queueState=()=>new Option('--state <path>','Relay state path').default(process.env.OAB_GEMINI_STATE??join(homedir(),'AgentBridge/runtime/gemini-web.sqlite'));
  queue.command('list').addOption(queueState()).action(o=>{
    const q=new CodexResumeQueue(o.state);
    try{console.log(JSON.stringify(q.list().map(row=>{const r=JSON.parse(row.body) as CodexResume;return {id:row.id,state:row.state,account:r.home,thread:r.thread,cwd:r.cwd,due:new Date(row.due).toISOString()};}),null,2));}finally{q.close();}
  });
  queue.command('cancel').argument('<id>','Exact queue entry ID').addOption(queueState()).action((id,o)=>{
    const q=new CodexResumeQueue(o.state);
    try{console.log(JSON.stringify({id,cancelled:q.cancel(id)}));}finally{q.close();}
  });

  const lane = codex.command('lane').description('Manage persistent Codex chat lanes (one fixed thread ID reused across tasks and retries)');
  const laneIdentity = () => new Option('--identity <id>', 'Channel namespace').default(process.env.AGENT_BRIDGE_IDENTITY ?? 'global');
  const laneProject = () => new Option('--project <path>', 'Project path').default(process.cwd());
  lane.command('list').addOption(queueState()).action(o => {
    const ls = new CodexLaneStore(o.state);
    try {
      console.log(JSON.stringify(ls.list().map(r => ({
        lane: r.lane_name, state: r.state, threadId: r.thread_id, home: r.home, cwd: r.cwd,
        turns: r.turn_count, lastTask: r.last_task_id, activePid: r.active_pid,
        updatedAt: new Date(r.updated_at).toISOString(), reason: r.reason,
      })), null, 2));
    } finally { ls.close(); }
  });
  lane.command('bind').description('Bind an existing Codex thread ID to a persistent lane')
    .argument('<name>', 'Lane name (e.g. A)')
    .requiredOption('--thread <uuid>', 'Existing Codex thread UUID')
    .option('--desktop', 'Bind under the desktop Codex home (~/.codex)')
    .option('--cli', 'Bind under the CLI Codex home (~/.codex-cli)')
    .option('--reason <text>', 'Reason for binding', 'manual bind')
    .addOption(laneProject()).addOption(laneIdentity()).addOption(queueState())
    .action((name, o) => {
      const home = twinHome(o.desktop ? 'desktop' : o.cli ? 'cli' : defaultCodexTwin());
      const ls = new CodexLaneStore(o.state);
      try {
        const bound = ls.bindExplicit({ laneName: name, cwd: o.project, home, identity: o.identity, threadId: o.thread, reason: o.reason });
        console.log(JSON.stringify({ lane: bound.lane_name, state: bound.state, threadId: bound.thread_id, home: bound.home, cwd: bound.cwd }));
      } finally { ls.close(); }
    });
  lane.command('reset').description('Retire the current thread of a lane so the next run starts a fresh Codex chat')
    .argument('<name>', 'Lane name (e.g. A)')
    .option('--reason <text>', 'Reason for retiring the current lane thread', 'manual lane reset')
    .addOption(laneProject()).addOption(laneIdentity()).addOption(queueState())
    .action((name, o) => {
      const ls = new CodexLaneStore(o.state);
      try { console.log(JSON.stringify({ lane: name, retired: ls.reset({ laneName: name, cwd: o.project, identity: o.identity, reason: o.reason }) })); }
      finally { ls.close(); }
    });
  lane.command('open').description('Open an interactive Codex TUI attached to the fixed thread of a lane')
    .argument('<name>', 'Lane name (e.g. A)')
    .option('--desktop', 'Force desktop Codex home')
    .option('--cli', 'Force CLI Codex home')
    .addOption(laneProject()).addOption(laneIdentity()).addOption(queueState()).addOption(new Option('--codex-binary <path>', 'Codex executable').default(defaultCodexBinary()))
    .action((name, o) => {
      const ls = new CodexLaneStore(o.state);
      let row;
      try {
        row = o.desktop || o.cli
          ? ls.inspect(name, o.project, twinHome(o.desktop ? 'desktop' : 'cli'), o.identity)
          : ls.findActive(name, o.project, o.identity);
      } finally { ls.close(); }
      if (!row?.thread_id) { console.error(chalk.red(`Lane "${name}" has no bound thread yet.`)); process.exit(1); }
      const child = spawn(o.codexBinary, ['resume', row.thread_id], { stdio: 'inherit', cwd: row.cwd, env: { ...process.env, CODEX_HOME: row.home } });
      child.on('exit', code => process.exit(code ?? 0));
    });

  codex.command('pair').description('Bind the exact Claude chat to a same-folder Codex desktop partner; old chats remain untouched')
    .requiredOption('--claude-client <id>','Exact registered or offline Claude client ID')
    .option('--thread <id>','Existing Codex desktop thread UUID')
    .option('--fresh','Create a fresh partner because the old chat is missing, broken or stale')
    .requiredOption('--reason <text>','Why this binding is being repaired')
    .option('--state <path>','Relay state path',process.env.OAB_GEMINI_STATE??join(homedir(),'AgentBridge/runtime/gemini-web.sqlite'))
    .option('--registry <url>','Loopback registry URL',process.env.AGENT_BRIDGE_REGISTRY??'http://localhost:4999')
    .option('--codex-binary <path>','Codex executable',defaultCodexBinary())
    .action(async(o)=>{
      if(process.env.CODEX_HOME&&process.env.CODEX_HOME!==twinHome('desktop'))throw Error('Pairing uses the desktop account: run with CODEX_HOME='+twinHome('desktop'));
      const registry=new RegistryClient(o.registry),live=await registry.listAgents();
      const offline=await registry.listOfflineClients();
      const matches=[...live,...offline].filter(a=>a.agentId===o.claudeClient);
      const sender=matches[0];
      if(!sender||sender.sessionContext?.provider!=='claude')throw Error('Exact Claude client not found; reconnect that chat MCP, then retry');
      const router=new SessionRouter(o.state+'.routes.sqlite',localThreads(o.codexBinary));
      try{const row=await router.pair(sender,{thread:o.thread,fresh:o.fresh,reason:o.reason});console.log(JSON.stringify({sourceClient:sender.agentId,sourceSession:sender.sessionContext.sessionId,threadId:row.thread_id,cwd:row.cwd,state:row.state,origin:row.origin,sourcePath:row.source_path}));}finally{router.close();}
    });

  // ── codex run — headless codex exec that announces a usage limit at once ──
  codex
    .command("run")
    .description("Run headless `codex exec` (arguments after --) on the CLI twin (--oab-desktop: desktop account). Refuses near quota (--oab-force overrides), keeps a progress file and resumes the same session automatically after a short usage reset. Weekly/long outages leave a Claude takeover note")
    .argument("[args...]", "arguments for codex exec")
    .allowUnknownOption(true)
    .action(async (args: string[]) => {
      process.exit(await runCodex(args ?? []));
    });

  // ── codex twins — Codex desktop and Codex CLI: two accounts, one shared context ──
  codex
    .command("twins")
    .description("Codex desktop (~/.codex) and Codex CLI (~/.codex-cli) are twins: each has its own login and quota, and they share instructions, settings, hooks, skills, plugins and memories. Shows both; --link links the CLI home's shared entries to the desktop's")
    .option("--link", "Link the shared entries now, SQLite files included (only while no Codex CLI runs)")
    .addOption(new Option("--codex-binary <path>", "Codex executable").default(defaultCodexBinary()))
    .action(async (o: { link?: boolean; codexBinary: string }) => {
      if (o.link) for (const e of linkCodexTwin({ moveSqlite: true })) console.log(`${e.name}: ${e.state}${e.note ? ` (${e.note})` : ""}`);
      for (const twin of ["desktop", "cli"] as const) {
        const home = twinHome(twin), login = existsSync(join(home, "auth.json"));
        const reading = login ? await codexLiveRateLimits(o.codexBinary, 20_000, { home }) : null;
        const r = reading ? `5-hour ${reading.primary ?? "?"}%, weekly ${reading.secondary ?? "?"}%${reading.allowed === false ? ", out of quota" : ""}` : login ? "quota unknown" : "no login";
        console.log(`${twinTitle(twin)} (${home}): ${r}`);
      }
      const links = codexTwinLinks(), unlinked = links.filter((l) => !l.linked).map((l) => l.name);
      console.log(`Shared context: ${unlinked.length ? chalk.yellow(`not linked: ${unlinked.join(", ")} (run with --link)`) : `linked (${links.map((l) => l.name).join(", ")})`}`);
      console.log(`\`oab codex run\` uses ${twinTitle(defaultCodexTwin())} by default.`);
    });

  // ── codex account — saved ChatGPT logins and the one-step switch ──────────
  const account = codex
    .command("account")
    .description("Saved Codex (ChatGPT) logins: switch to one with quota in one step");
  const binaryOption = () => new Option("--codex-binary <path>", "Codex executable").default(defaultCodexBinary());
  // Codex desktop and Codex CLI keep separate logins; without a flag the desktop one is meant.
  type LoginOptions = { codexBinary: string; cli?: boolean; desktop?: boolean };
  const loginOptions = (c: Command) => c.addOption(binaryOption())
    .addOption(new Option("--cli", "the Codex CLI login (used by `oab codex run`)").conflicts("desktop"))
    .addOption(new Option("--desktop", "the Codex app login (default)"));
  const loginTwin = (o: LoginOptions) => (o.cli ? "cli" as const : o.desktop ? "desktop" as const : undefined);
  const loginHome = (o: LoginOptions) => { const twin = loginTwin(o); return twin ? twinHome(twin) : undefined; };
  const label = (a: Pick<CodexAccount, "email" | "plan"> | null) => (a ? `${a.email ?? "unknown email"}${a.plan ? ` (${a.plan})` : ""}` : "not logged in");
  const quota = (r: CodexLiveReading | null) =>
    r ? `5-hour ${r.primary ?? "?"}%, weekly ${r.secondary ?? "?"}%${r.allowed === false ? ", out of quota" : r.allowed === null ? ", Codex did not say" : ""}` : "quota unknown (login may need `oab codex account add`)";
  const report = (r: CodexSwitchResult, app = true) => {
    if (!r.switched) {
      console.log(chalk.yellow(`Not switched: ${r.reason}.`));
      for (const c of r.candidates) console.log(`  ${label(c.account)}: ${quota(c.reading)}`);
      return 1;
    }
    console.log(chalk.green("✓") + ` Codex now uses ${label(r.to)}: ${quota(r.reading)}.`);
    if (app) console.log("  New Codex runs use it now; restart the Codex app if it is open (it keeps the old account until then).");
    return 0;
  };

  loginOptions(account.command("list"))
    .description("Show the active login and every saved one with its quota (asks Codex; no model turn)")
    .action(async (o) => {
      const active = await saveActiveCodexAccount(o.codexBinary, loginHome(o));
      const quotas = await codexAccountQuotas(o.codexBinary, loginHome(o));
      for (const q of quotas) console.log(`${q.account.id === active?.id ? chalk.green("* ") : "  "}${label(q.account)}: ${quota(q.reading)}`);
      if (!active) console.log(chalk.yellow("Codex is not logged in with a ChatGPT account."));
      if (quotas.length < 2) console.log(`Add another account with \`oab codex account add${o.cli ? " --cli" : ""}\`.`);
    });

  loginOptions(account.command("save"))
    .description("Save the login Codex uses now, so you can switch back to it later")
    .action(async (o) => {
      const active = await saveActiveCodexAccount(o.codexBinary, loginHome(o));
      if (!active) { console.error(chalk.red("Codex is not logged in with a ChatGPT account.")); process.exit(1); }
      console.log(chalk.green("✓") + ` Saved ${label(active)}.`);
    });

  loginOptions(account.command("add"))
    .description("Print a link to sign in with another browser profile and save the account (current login stays active)")
    .option("--use", "Switch Codex to it right away")
    .option("--default-browser", "Open the sign-in page in the default browser instead of printing the link")
    .action(async (o) => {
      const added = await addCodexAccount(o.codexBinary, async (url) => {
        if (o.defaultBrowser) {
          console.log("Complete sign-in in the default browser within 10 minutes.");
          return openSignIn(url, false);
        }
        console.log("Copy this private link into the browser profile you want to use on this computer.");
        console.log("Keep this terminal open and finish signing in within 10 minutes. Do not share the link.");
        console.log(url);
      }, loginHome(o));
      console.log(chalk.green("✓") + ` Saved ${label(added)}.`);
      if (o.use) process.exit(report(await switchCodexAccount(o.codexBinary, added.id, loginHome(o)), !o.cli));
    });

  const switchAction = async (who: string | undefined, o: LoginOptions & { continue?: string | true; state: string }) => {
    if (!o.continue) process.exit(report(await switchCodexAccount(o.codexBinary, who, loginHome(o)), !o.cli));
    const chat = o.continue === true ? undefined : o.continue;
    const r = await switchAndContinue({
      binary: o.codexBinary, statePath: o.state, email: who, chat, twin: loginTwin(o),
      terminal: !!process.stdin.isTTY && !!process.stdout.isTTY,
    }).catch((e: Error) => { console.error(e.message); process.exit(1); });
    if (r.stayed) console.log(`No other saved ${twinTitle(r.twin)} account has quota; the current one has room again: ${quota(r.stayed)}.`);
    else if (report(r.account, false)) {
      if (r.twin === "cli") console.log("  This job uses the Codex CLI login: add an account for it with `oab codex account add --cli`.");
      process.exit(1);
    }
    for (const c of r.background) console.log(`Continuing Codex chat ${c.thread} in ${c.cwd} (starts within a minute; watch it with \`oab codex queue list\`).`);
    if (r.opened === "app") console.log(`Opened Codex chat ${chat} in the restarted Codex app; press Enter there to continue.`);
    if (r.command) console.log(`Continue the same chat with:\n${r.command}`);
    process.exit(r.code);
  };
  const switchCommand = (c: Command, description: string) => loginOptions(c)
    .description(description)
    .argument("[email]", "part of the saved account's email")
    .option("--continue [chat id]", "then continue the same chat: the one named, else the Codex jobs waiting for quota")
    .addOption(queueState())
    .action(switchAction);
  switchCommand(account.command("switch"), "Switch Codex to a saved login: the one named (part of its email), else the one with the most quota left");
  switchCommand(codex.command("switch"), "Shortcut for `codex account switch`; `--continue` also resumes the chat that ran out");

  account
    .command("prompt")
    .description("Ask (macOS dialog) whether to switch Codex to a saved account with quota; the relay runs this when Codex runs out")
    .addOption(binaryOption())
    .addOption(queueState())
    .action(async (o) => {
      const outcome = await promptCodexSwitch(o.codexBinary);
      if (outcome === "switched") {
        const q = new CodexResumeQueue(o.state);
        try { q.continueNow(twinHome("desktop")); } finally { q.close(); }
      }
      console.log(outcome);
    });

  // ── codex start — one-command startup ─────────────────────────────────────
  codex
    .command("start")
    .description(
      "Headless Codex bridge: a bridge that owns its own Codex thread answers channel " +
      "messages even with no TUI open (also the path for codex < 0.162). Starts the " +
      "registry if needed, spawns the app-server bridge, then a Codex TUI attached to it. " +
      "On codex ≥ 0.162, plain `codex` already gets messages in the live TUI."
    )
    .option("--project <path>", "Project path", process.cwd())
    .option("--app-server-port <number>", "Starting port for the codex app-server (auto-increments if busy)", "4500")
    .option("--registry-url <url>", "Registry URL", "http://localhost:4999")
    .option("--identity <id>", "Channel namespace — only sessions sharing it see each other (default: global)")
    .addOption(effortOption())
    .action(async (options) => {
      const projectPath = options.project ?? process.cwd();
      const registryUrl: string = options.registryUrl;
      const requestedPort = Number(options.appServerPort);
      const appServerPort = await findAvailablePort(requestedPort);
      if (appServerPort !== requestedPort) {
        console.log(chalk.yellow(`  Port ${requestedPort} busy → using ${appServerPort}`));
      }
      const appServerWsUrl = `ws://127.0.0.1:${appServerPort}`;

      console.log(chalk.bold("\n[open-agent-bridge] codex start\n"));
      console.log(`  Project:    ${projectPath}`);
      console.log(`  Registry:   ${registryUrl}`);
      console.log(`  App-server: ${appServerWsUrl}`);
      console.log();

      // 1. Ensure registry is running — embed one if not reachable
      let embeddedRegistry: RegistryServer | null = null;
      const registryClient = new RegistryClient(registryUrl);
      try {
        await registryClient.health();
        console.log(chalk.green("✓") + " Registry already running at " + registryUrl);
      } catch {
        console.log(chalk.yellow("→") + " Registry not found — starting embedded registry…");
        const registryPort = Number(new URL(registryUrl).port) || 4999;
        embeddedRegistry = new RegistryServer(registryPort);
        await embeddedRegistry.start();
        console.log(chalk.green("✓") + " Embedded registry started on :" + registryPort);
      }

      // 1b. Give the MCP client inside Codex the same identity as the bridge.
      //     A Codex session registers two entries; `--identity` alone only
      //     reached the bridge, leaving the inner client in `global` and the
      //     pair split across the identity wall.
      if (options.identity && options.identity !== "global") {
        const entry = buildMcpServerEntry({ projectPath, identity: options.identity });
        const { path, written } = writeCodexProjectConfig(projectPath, entry);
        console.log(
          written
            ? chalk.green("✓") + ` Identity ${options.identity} declared for Codex in ${path}`
            : chalk.dim(`  Codex MCP already declared in ${path} — leaving it as is`),
        );
      }

      // 2. Start the bridge (spawns app-server, bridge connects directly as second WS client)
      const bridge = new CodexAppServerBridge({
        registryUrl,
        projectPath,
        appServerPort,
        identity: options.identity,
        effort: options.effort,
      });

      try {
        await bridge.start();
      } catch (err) {
        console.error(chalk.red("Failed to start bridge:"), err instanceof Error ? err.message : err);
        if (embeddedRegistry) await embeddedRegistry.stop();
        process.exit(1);
      }

      console.log(chalk.green("✓") + " Bridge ready. Launching Codex TUI…\n");

      // 3. Redirect bridge/registry stderr to a log file so it doesn't pollute the TUI
      const logFile = join(tmpdir(), `open-agent-bridge-codex-${process.pid}.log`);
      const logStream = createWriteStream(logFile, { flags: "a" });
      const originalStderrWrite = process.stderr.write.bind(process.stderr);
      process.stderr.write = ((chunk: string | Uint8Array, ...args: unknown[]) => {
        return logStream.write(chunk, args[0] as BufferEncoding);
      }) as typeof process.stderr.write;
      console.log(chalk.dim(`  Logs: ${logFile}\n`));

      // 4. Spawn codex TUI directly to the app-server (no proxy).
      //    Identity rides in the environment exactly as `oab claude` does: a
      //    Codex session registers TWO entries — this bridge and the MCP client
      //    running inside Codex — and `--identity` only reached the bridge.
      //    Leaving the inner client in `global` split the pair across two
      //    namespaces, and identity is a hard wall, so the pairing that lets a
      //    message addressed to the inner client reach the bridge broke.
      const tuiEnv: NodeJS.ProcessEnv = { ...process.env, AGENT_BRIDGE_PROJECT: projectPath };
      if (options.identity) tuiEnv.AGENT_BRIDGE_IDENTITY = options.identity;

      const tui = spawn("codex", ["--remote", appServerWsUrl], {
        stdio: "inherit",
        cwd: projectPath,
        env: tuiEnv,
      });

      const cleanup = async () => {
        process.stderr.write = originalStderrWrite;
        tui.kill("SIGTERM");
        await bridge.stop();
        if (embeddedRegistry) await embeddedRegistry.stop();
        logStream.end();
      };

      tui.on("exit", (code) => {
        process.stderr.write = originalStderrWrite;
        void bridge.stop()
          .then(() => embeddedRegistry?.stop())
          .then(() => { logStream.end(); process.exit(code ?? 0); });
      });

      process.on("SIGINT", () => void cleanup().then(() => process.exit(0)));
      process.on("SIGTERM", () => void cleanup().then(() => process.exit(0)));
      process.on("SIGHUP", () => void cleanup().then(() => process.exit(0)));
    });

  // ── codex app-bridge ───────────────────────────────────────────────────────
  codex
    .command("app-bridge")
    .description(
      "Start a Codex app-server bridge daemon. Spawns codex app-server and connects " +
      "the bridge as a direct WS client. Channel messages are injected via turn/start. " +
      "After starting, launch Codex with: codex --remote ws://127.0.0.1:<app-server-port>"
    )
    .option("--registry-url <url>", "Registry URL", "http://localhost:4999")
    .option("--project <path>", "Project path for client registration (default: cwd)")
    .option("--app-server-port <number>", "Starting port for the codex app-server (auto-increments if busy)", "4500")
    .option("--identity <id>", "Channel namespace — only sessions sharing it see each other (default: global)")
    .addOption(effortOption())
    .action(async (options) => {
      const projectPath = options.project ?? process.cwd();
      const requestedPort = Number(options.appServerPort);
      const appServerPort = await findAvailablePort(requestedPort);
      if (appServerPort !== requestedPort) {
        console.log(chalk.yellow(`  Port ${requestedPort} busy → using ${appServerPort}`));
      }

      const bridge = new CodexAppServerBridge({
        registryUrl: options.registryUrl,
        projectPath,
        appServerPort,
        identity: options.identity,
        effort: options.effort,
      });

      console.log(chalk.bold("\n[open-agent-bridge] Codex app-server bridge\n"));
      console.log(`  Project:    ${projectPath}`);
      console.log(`  Registry:   ${options.registryUrl}`);
      console.log(`  App-server: ws://127.0.0.1:${appServerPort}`);
      console.log();

      try {
        await bridge.start();
      } catch (err) {
        console.error(chalk.red("Failed to start bridge:"), err instanceof Error ? err.message : err);
        process.exit(1);
      }

      console.log(chalk.green("✓") + " Bridge running. Start Codex with:");
      console.log(chalk.cyan(`  codex --remote ws://127.0.0.1:${appServerPort}\n`));

      const shutdown = async () => {
        console.log("\n[open-agent-bridge] Shutting down...");
        await bridge.stop();
        process.exit(0);
      };

      process.on("SIGINT", () => void shutdown());
      process.on("SIGTERM", () => void shutdown());
      process.on("SIGHUP", () => void shutdown());

      // Keep process alive
      await new Promise<never>(() => undefined);
    });

  codex
    .command("tmux-bind")
    .description("Bind the current Codex client session to a tmux pane so open-agent-bridge can inject follow-up prompts")
    .option("--project <path>", "Project path override", process.cwd())
    .option("--client-id <id>", "Exact Codex client session ID to bind")
    .option("--pane <pane>", "Explicit tmux pane target, for example %12")
    .action(async (options) => {
      const binding = await detectCurrentTmuxBinding(options.pane);
      if (!binding?.pane) {
        console.error(chalk.red("No tmux pane detected. Run this inside tmux or pass --pane explicitly."));
        process.exit(1);
      }

      const current = readCurrentCodexSession(options.project);
      const clientAgentId = options.clientId ?? current?.clientAgentId;
      if (!clientAgentId) {
        console.error(chalk.red("No Codex client session marker found. Start Codex first or pass --client-id."));
        process.exit(1);
      }

      writeCurrentCodexSession(options.project, {
        clientAgentId,
        clientName: current?.clientName ?? "codex",
        projectPath: options.project,
        registeredAt: current?.registeredAt ?? Date.now(),
        sidecarPid: current?.sidecarPid,
        tmuxPane: binding.pane,
        tmuxSessionName: binding.sessionName,
        tmuxWindowName: binding.windowName,
        tmuxCurrentCommand: binding.currentCommand,
      });

      console.log(chalk.green("✓") + " Codex tmux binding updated");
      console.log(`  Client: ${clientAgentId}`);
      console.log(`  Pane: ${binding.pane}`);
      if (binding.sessionName) console.log(`  Session: ${binding.sessionName}`);
      if (binding.windowName) console.log(`  Window: ${binding.windowName}`);
      if (binding.currentCommand) console.log(`  Command: ${binding.currentCommand}`);
    });

  codex
    .command("tmux-sidecar")
    .description("Run a per-session tmux sidecar that injects pending channel follow-ups into the active Codex pane")
    .option("--registry-url <url>", "Registry URL", "http://localhost:4999")
    .option("--project <path>", "Project path override", process.cwd())
    .option("--client-id <id>", "Exact Codex client session ID to control")
    .option("--tmux-pane <pane>", "Explicit tmux pane target, for example %12")
    .option("--poll-interval-ms <number>", "Polling interval in milliseconds", "2000")
    .option("--retry-interval-ms <number>", "Retry interval for the same pending message", "30000")
    .option("--verbose", "Enable verbose sidecar logs")
    .option("--once", "Run one poll cycle and exit")
    .action(async (options) => {
      const service = new CodexTmuxBridgeService({
        projectPath: options.project,
        registryUrl: options.registryUrl,
        clientId: options.clientId,
        tmuxPane: options.tmuxPane,
        pollIntervalMs: Number(options.pollIntervalMs),
        retryIntervalMs: Number(options.retryIntervalMs),
        verbose: options.verbose === true,
      });

      if (options.once) {
        const pending = await service.runOnce();
        console.log(chalk.cyan(`[Codex Tmux Sidecar] scanned ${pending.length} pending conversation(s)`));
        return;
      }

      console.log(chalk.green("✓") + " Codex tmux sidecar running");
      console.log(`  Project: ${options.project}`);
      console.log(`  Client: ${options.clientId ?? "(auto)"}`);
      console.log(`  Pane: ${options.tmuxPane ?? "(marker/auto)"}`);
      console.log(`  Registry: ${options.registryUrl}`);
      console.log(`  Poll: ${options.pollIntervalMs}ms`);
      console.log(`  Retry: ${options.retryIntervalMs}ms`);

      await service.start();

      process.on("SIGINT", () => { service.stop(); process.exit(0); });
      process.on("SIGTERM", () => { service.stop(); process.exit(0); });
      process.on("SIGHUP", () => { service.stop(); process.exit(0); });
    });
}
