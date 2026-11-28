import { Command } from "commander";
import { ChatGPTBridgeService, normalizeChatGPTOptions, runChatGPTWorker } from "../../client/chatgpt-bridge-service.js";

export function registerChatGPTCommand(program: Command): void {
  const chat = program.command("chatgpt").description("ChatGPT provider using a dedicated background browser");
  for (const mode of ["login", "doctor", "start"] as const) {
    chat.command(mode)
      .description(mode === "login" ? "Explicitly open a dedicated browser for manual login" :
        mode === "doctor" ? "Check signed-in headless browser without sending a prompt" :
        "Register ChatGPT as a background peer; never opens a visible browser")
      .option("--project <path>", "Project path", process.cwd())
      .option("--registry-url <url>", "Trusted local registry", "http://localhost:4999")
      .option("--identity <name>", "Channel namespace", process.env.AGENT_BRIDGE_IDENTITY ?? "global")
      .option("--python <path>", "Python with Playwright installed")
      .option("--model <name>", "Required ChatGPT model", "gpt-6.2")
      .option("--effort <level>", "Required reasoning effort", "high")
      .action(async (options) => {
        const o = normalizeChatGPTOptions({ projectPath: options.project, registryUrl: options.registryUrl,
          identity: options.identity, python: options.python, model: options.model, effort: options.effort });
        try {
          if (mode !== "start") {
            const result = await runChatGPTWorker(o, mode);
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
          process.once("SIGINT", stop);
          process.once("SIGTERM", stop);
        } catch (err) {
          console.error(err instanceof Error ? err.message : "ChatGPT bridge failed");
          process.exitCode = 1;
        }
      });
  }
}
