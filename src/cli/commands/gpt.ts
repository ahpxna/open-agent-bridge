import type { Command } from "commander";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { askChatGPT, buildPrompt, chatgptPeer, waitChatGPT } from "../../client/chatgpt-ask.js";
import { completeChatGPTWait, notifyChatGPTSent, parseChatGPTWaitId, readTaskWakeCaller, taskWakeCaller, writeTaskWakeRecord } from "../../gemini-web/chatgpt-task-wake.js";
import { resolveMeetingFile } from "./meeting.js";

/** `oab gpt "<prompt>" [-f file]...`: ask the ChatGPT peer and print only its answer (token-lean for agents).
 * With `--task <id>` it returns at once; the answer is logged to that TASK in gemini.md and wakes its chair. */
export function registerGptCommand(program: Command, companyAlias = false): void {
  const command = program.command("gpt [prompt...]");
  if (companyAlias) command.alias("chatgpt");
  command
    .description("Ask the ChatGPT peer; prints only its answer. Prompt '-' reads stdin")
    .option("-f, --file <path>", "append a file's text (repeatable; the agent need not read it)", (v: string, a: string[]) => [...a, v], [])
    .option("-t, --thread <name>", "shared thread/task-group name (default: current folder name so related tasks reuse one chat)")
    .option("--new", "explicitly start a brand-new ChatGPT chat instead of reusing the project/thread chat")
    .option("--chat <url-or-id>", "bind this thread to an existing ChatGPT chat URL or ID on first use")
    .option("--task <id>", "return at once; log the answer to this gemini.md TASK, which wakes its chair")
    .option("--meeting <path>", "gemini.md for --task (default: this folder's meeting room)")
    .option("-o, --out <path>", "write the answer to a file and print only its size")
    .option("--wait <minutes>", "how long to wait", "30")
    .option("--wait-id <conversation:message>", "keep waiting for an earlier ask that timed out")
    .option("--registry-url <url>", "registry", "http://localhost:4999")
    .action(async (words: string[], o) => {
      try {
        const raw = words.join(" ");
        const caller = (process.env.CLAUDE_CODE_SESSION_ID || process.env.CODEX_THREAD_ID || process.env.OAB_CALLER || "shell").slice(0, 64);
        const thread = o.new ? undefined : (o.thread || basename(process.cwd()) || "default");
        const meeting = o.task ? resolveMeetingFile(o.meeting) : undefined;
        const ask = o.waitId
          ? {...parseChatGPTWaitId(String(o.waitId)), peer: ""}
          : await askChatGPT(o.registryUrl, caller, buildPrompt(raw === "-" ? readFileSync(0, "utf8") : raw, o.file), thread, o.chat);
        // A resumed waiter always trusts only the sidecar from its original dispatch, never its own environment.
        const wakeCaller = o.waitId ? undefined : taskWakeCaller(process.env.AGENT_BRIDGE_IDENTITY ?? "global", process.env);
        if (meeting && !o.waitId) {
          // Persist the original caller before the detached waiter starts; the record survives timeouts.
          writeTaskWakeRecord(meeting, o.task, ask, wakeCaller);
          spawn(process.execPath, [process.argv[1], "gpt", "--wait-id", `${ask.conversationId}:${ask.messageId}`,
            "--task", o.task, "--meeting", meeting, "--wait", String(o.wait), "--registry-url", o.registryUrl],
          { detached: true, stdio: "ignore" }).unref();
          console.log(wakeCaller
            ? `sent; the answer will be logged to TASK ${o.task} and wake the dispatching session`
            : `sent; the answer will be logged to TASK ${o.task} and wake its chair`);
          await notifyChatGPTSent(o.task);
          return;
        }
        const r = await waitChatGPT(o.registryUrl, ask, Number(o.wait) * 60_000);
        if (meeting) {
          const peer = ask.peer || await chatgptPeer(o.registryUrl).catch(() => "client-chatgpt");
          const originalCaller = o.waitId ? readTaskWakeCaller(meeting, o.task, ask) : wakeCaller;
          await completeChatGPTWait(o.registryUrl, meeting, o.task, peer, ask, r, originalCaller);
          return;
        }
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
