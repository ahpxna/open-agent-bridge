import type { Command } from "commander";
import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { askChatGPT, buildPrompt, waitChatGPT } from "../../client/chatgpt-ask.js";

/** `oab gpt "<prompt>" [-f file]...`: ask the ChatGPT peer and print only its answer (token-lean for agents). */
export function registerGptCommand(program: Command): void {
  program
    .command("gpt [prompt...]")
    .description("Ask the ChatGPT peer; prints only its answer. Prompt '-' reads stdin")
    .option("-f, --file <path>", "append a file's text (repeatable; the agent need not read it)", (v: string, a: string[]) => [...a, v], [])
    .option("-t, --thread <name>", "shared thread/task-group name (default: current folder name so related tasks reuse one chat)")
    .option("--new", "explicitly start a brand-new ChatGPT chat instead of reusing the project/thread chat")
    .option("--chat <url-or-id>", "bind this thread to an existing ChatGPT chat URL or ID on first use")
    .option("-o, --out <path>", "write the answer to a file and print only its size")
    .option("--wait <minutes>", "how long to wait", "30")
    .option("--wait-id <conversation:message>", "keep waiting for an earlier ask that timed out")
    .option("--registry-url <url>", "registry", "http://localhost:4999")
    .action(async (words: string[], o) => {
      try {
        const raw = words.join(" ");
        const caller = (process.env.CLAUDE_CODE_SESSION_ID || process.env.CODEX_THREAD_ID || process.env.OAB_CALLER || "shell").slice(0, 64);
        const thread = o.new ? undefined : (o.thread || basename(process.cwd()) || "default");
        const ask = o.waitId
          ? { conversationId: String(o.waitId).split(":")[0], messageId: String(o.waitId).split(":")[1] }
          : await askChatGPT(o.registryUrl, caller, buildPrompt(raw === "-" ? readFileSync(0, "utf8") : raw, o.file), thread, o.chat);
        const r = await waitChatGPT(o.registryUrl, ask, Number(o.wait) * 60_000);
        if (r.state === "pending") {
          console.error(`still running; later: oab gpt --wait-id ${ask.conversationId}:${ask.messageId}`);
          process.exitCode = 3;
        } else if (r.state === "failed") {
          console.error(`ChatGPT ${r.error}`);
          process.exitCode = 2;
        } else if (o.out) {
          writeFileSync(o.out, r.reply);
          console.log(`saved ${o.out} (${r.reply.length} chars)`);
        } else {
          console.log(r.reply);
        }
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
      }
    });
}
