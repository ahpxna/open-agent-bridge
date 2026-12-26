#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "commander";

const __dirname = dirname(fileURLToPath(import.meta.url));

function readVersion(): string {
  try {
    // dist/cli/index.js → ../../package.json (package root)
    const pkg = JSON.parse(readFileSync(resolve(__dirname, "../../package.json"), "utf-8")) as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

type Register = (program: Command) => void;
type Loader = () => Promise<Register>;

// Every command module, in help order, with the top-level commands it registers.
// Each bridge process (registry, relay, gateway, every chat's `mcp start`) loads only its own
// module; loading all of them costs every process about 50 MB more.
const MODULES: Array<[string[], Loader]> = [
  // Setup & lifecycle (the low-friction surface)
  [["init"], async () => (await import("./commands/init.js")).registerInitCommand],
  [["up", "down", "status"], async () => (await import("./commands/up.js")).registerUpCommand],
  [["claude"], async () => (await import("./commands/launch.js")).registerLaunchCommand],
  [["doctor"], async () => (await import("./commands/doctor.js")).registerDoctorCommand],
  // Core
  [["start"], async () => (await import("./commands/start.js")).registerStartCommand],
  [["registry"], async () => (await import("./commands/registry.js")).registerRegistryCommand],
  [["list"], async () => (await import("./commands/list.js")).registerListCommand],
  [["prune"], async () => (await import("./commands/prune.js")).registerPruneCommand],
  [["health"], async () => (await import("./commands/health.js")).registerHealthCommand],
  [["say", "inbox", "reply"], async () => (await import("./commands/say.js")).registerSayCommand],
  [["chair"], async () => (await import("./commands/chair.js")).registerChairCommand],
  [["rules"], async () => (await import("./commands/rules.js")).registerRulesCommand],
  [["ask"], async () => (await import("./commands/ask.js")).registerAskCommand],
  [["gpt"], async () => (await import("./commands/gpt.js")).registerGptCommand],
  [["gem"], async () => (await import("./commands/gem.js")).registerGemCommand],
  [["gem-app"], async () => (await import("./commands/gem-app.js")).registerGemAppCommand],
  [["call"], async () => (await import("./commands/call.js")).registerCallCommand],
  [["company"], async () => (await import("./commands/company.js")).registerCompanyCommand],
  [["verify"], async () => (await import("./commands/verify.js")).registerVerifyCommand],
  [["instincts"], async () => (await import("./commands/instincts.js")).registerInstinctsCommand],
  [["context"], async () => (await import("./commands/context.js")).registerContextCommand],
  [["find"], async () => (await import("./commands/find.js")).registerFindCommand],
  [["delegate"], async () => (await import("./commands/delegate.js")).registerDelegateCommand],
  [["broadcast"], async () => (await import("./commands/broadcast.js")).registerBroadcastCommand],
  [["mcp"], async () => (await import("./commands/mcp.js")).registerMcpCommand],
  [["argon"], async () => (await import("./commands/argon.js")).registerArgonCommand],
  [["top-chats"], async () => (await import("./commands/top-chats.js")).registerTopChatsCommand],
  [["order"], async () => (await import("./commands/order.js")).registerOrderCommand],
  [["dashboard"], async () => (await import("./commands/dashboard.js")).registerDashboardCommand],
  [["codex"], async () => (await import("./commands/codex.js")).registerCodexCommand],
  [["chatgpt"], async () => (await import("./commands/chatgpt.js")).registerChatGPTCommand],
  [["antigravity"], async () => (await import("./commands/antigravity.js")).registerAntigravityCommand],
  [["model-worker"], async () => (await import("./commands/model-worker.js")).registerModelWorkerCommand],
  [["opencode"], async () => (await import("./commands/opencode.js")).registerOpenCodeCommand],
  [["pi"], async () => (await import("./commands/pi.js")).registerPiCommand],
  [["prompt"], async () => (await import("./commands/prompt.js")).registerPromptCommand],
  [["gemini-web"], async () => (await import("./commands/gemini-web.js")).registerGeminiWebCommand],
  [["meeting"], async () => (await import("./commands/meeting.js")).registerMeetingCommand],
  [["agent-gateway", "chatgpt-inspect"], async () => (await import("./commands/agent-gateway.js")).registerAgentGatewayCommand],
];

const program = new Command();

program
  .name("open-agent-bridge")
  .description("Local agent communication protocol — A2A + MCP + WebSocket")
  .version(readVersion());

// A known command loads just its module; help, no command, or an unknown name loads them all.
const asked = process.argv[2];
// Activity Monitor and `ps` show "AgentBridge registry" and so on, together, instead of many "node".
if (asked && !asked.startsWith("-")) process.title = `AgentBridge ${asked}`;
const own = asked && !asked.startsWith("-") ? MODULES.find(([names]) => names.includes(asked)) : undefined;
for (const [, load] of own ? [own] : MODULES) (await load())(program);

if (asked && asked !== "mcp" && process.env.CODEX_THREAD_ID) {
  const note = (await import("../shared/bridge-rules.js")).rulesNoteForCodex(process.env.CODEX_THREAD_ID);
  if (note) process.stderr.write(`${note}\n`);
}

program.parse(process.argv);
