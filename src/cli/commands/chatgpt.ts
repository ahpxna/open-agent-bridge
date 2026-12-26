import { Command } from "commander";
import { ChatGPTBridgeService, normalizeChatGPTOptions, runChatGPTWorker } from "../../client/chatgpt-bridge-service.js";

export function registerChatGPTCommand(program: Command): void {
  const chat = program.command("chatgpt").description("ChatGPT provider using a dedicated background browser");
  for (const mode of ["login", "doctor", "start", "recover", "bind", "abandon"] as const) {
    chat.command(mode)
      .description(mode === "login" ? "Explicitly open a dedicated browser for manual login" :
        mode === "doctor" ? "Check signed-in headless browser without sending a prompt" :
        mode === "recover" ? "Verify a pending turn against a saved chat URL" :
        mode === "bind" ? "Bind a bridge conversation ID to an existing ChatGPT chat URL or ID" :
        mode === "abandon" ? "Clear stuck pending turn(s) in SQLite so subsequent turns are not blocked by prior_turn_unresolved" :
        "Register ChatGPT as a background peer; never opens a visible browser")
      .option("--project <path>", "Project path", process.cwd())
      .option("--registry-url <url>", "Trusted local registry", "http://localhost:4999")
      .option("--identity <name>", "Channel namespace", process.env.AGENT_BRIDGE_IDENTITY ?? "global")
      .option("--python <path>", "Python with Playwright installed")
      .option("--model <name>", "Require this ChatGPT model (default: keep the one selected in ChatGPT)")
      .option("--effort <level>", "Require this reasoning effort (default: keep the one selected in ChatGPT)")
      .option("--max-parallel <count>", "Maximum simultaneous asks (start only)", process.env.OAB_CHATGPT_MAX_PARALLEL)
      .option("--message-id <id>", "Pending message ID (recover/abandon)")
      .option("--conversation <id>", "Bridge conversation ID (bind/abandon)")
      .option("--url <url>", "Saved ChatGPT URL or chat ID (recover/bind)")
      .action(async (options) => {
        try {
          const o = normalizeChatGPTOptions({ projectPath: options.project, registryUrl: options.registryUrl,
            identity: options.identity, python: options.python, model: options.model, effort: options.effort,
            maxParallel: options.maxParallel === undefined ? undefined : Number(options.maxParallel) });
          if (mode !== "start") {
            if (mode === "recover" && (!options.messageId || !options.url)) throw new Error("recover needs --message-id and --url");
            if (mode === "bind" && (!options.conversation || !options.url)) throw new Error("bind needs --conversation and --url");
            if (mode === "abandon" && !options.messageId && !options.conversation) throw new Error("abandon needs --message-id or --conversation");
            const payload = mode === "recover" ? {messageId: options.messageId, url: options.url}
              : mode === "bind" ? {conversation: options.conversation, url: options.url}
              : mode === "abandon" ? {messageId: options.messageId, conversation: options.conversation} : undefined;
            const result = await runChatGPTWorker(o, mode, payload);
            console.log(result.ok ? "ChatGPT " + mode + " OK" : "ChatGPT " + mode + " failed: " + result.kind);
            if (!result.ok) process.exitCode = 1;
            return;
          }
          const service = new ChatGPTBridgeService(o);
          await service.start();
          console.log("Background ChatGPT peer: " + service.agentId);
          let stopping = false;
          const stop = () => {
            if (stopping) return;
            stopping = true;
            void service.stop().catch(() => { process.exitCode = 1; });
          };
          // Gemini web shares this Chrome and asks for it with this signal.
          process.on("SIGUSR2", () => { void service.open().catch(() => undefined); });
          process.once("SIGINT", stop);
          process.once("SIGTERM", stop);
        } catch (err) {
          console.error(err instanceof Error ? err.message : "ChatGPT bridge failed");
          process.exitCode = 1;
        }
      });
  }
}
