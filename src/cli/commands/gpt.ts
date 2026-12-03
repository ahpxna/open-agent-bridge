import type { Command } from "commander";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { askChatGPT, buildPrompt, chatgptPeer, waitChatGPT } from "../../client/chatgpt-ask.js";
import { logChatGPTAnswer, notifyChatGPTSent } from "../../gemini-web/chatgpt-task-wake.js";
import { resolveMeetingFile } from "./meeting.js";

/** `oab gpt "<prompt>" [-f file]...`: ask the ChatGPT peer and print only its answer (token-lean for agents).
 * With `--task <id>` it returns at once; the answer is logged to that TASK in gemini.md and wakes its chair. */
export function registerGptCommand(program: Command, companyAlias = false): void {
  const command = program.command("gpt [prompt...]");
  if (companyAlias) command.alias("chatgpt");
  command
    .description("Ask the ChatGPT peer; prints its answer or a direct-delivery receipt. Prompt '-' reads stdin")
    .option("-f, --file <path>", "append a file's text (repeatable; the agent need not read it)", (v: string, a: string[]) => [...a, v], [])
    .option("-t, --thread <name>", "shared thread/task-group name (default: current folder name so related tasks reuse one chat)")
    .option("--new", "explicitly start a brand-new ChatGPT chat instead of reusing the project/thread chat")
    .option("--chat <url-or-id>", "bind this thread to an existing ChatGPT chat URL or ID on first use")
    .option("--task <id>", "return at once; log the answer to this gemini.md TASK, which wakes its chair")
    .option("--deliver-to <agent-id>", "deliver the verified answer directly to this exact registered chat agent ID (no TASK wake or answer returned here)")
    .option("--meeting <path>", "gemini.md for --task (default: this folder's meeting room)")
    .option("-o, --out <path>", "write the answer to a file and print only its size")
    .option("--wait <minutes>", "how long to wait", "30")
    .option("--wait-id <conversation:message>", "keep waiting for an earlier ask that timed out")
    .option("--registry-url <url>", "registry", "http://localhost:4999")
    .action(async (words: string[], o) => {
      try {
        const hasDeliverTo = o.deliverTo !== undefined;
        if (hasDeliverTo && (typeof o.deliverTo !== "string" || !o.deliverTo || o.deliverTo.trim() !== o.deliverTo)) {
          throw new Error("--deliver-to requires one exact registered agent ID");
        }
        if (hasDeliverTo && o.task) throw new Error("--deliver-to cannot be combined with --task; direct delivery does not wake a TASK chair");
        if (hasDeliverTo && o.waitId) throw new Error("--deliver-to cannot be combined with --wait-id; the original ask already owns its destination");
        if (hasDeliverTo && o.out) throw new Error("--deliver-to cannot be combined with --out; the answer is delivered only to the target chat");
        const raw = words.join(" ");
        const caller = (process.env.CLAUDE_CODE_SESSION_ID || process.env.CODEX_THREAD_ID || process.env.OAB_CALLER || "shell").slice(0, 64);
        const thread = o.new ? undefined : (o.thread || basename(process.cwd()) || "default");
        const meeting = o.task ? resolveMeetingFile(o.meeting) : undefined;
        const ask = o.waitId
          ? { conversationId: String(o.waitId).split(":")[0], messageId: String(o.waitId).split(":")[1], peer: "" }
          : await askChatGPT(
            o.registryUrl,
            caller,
            buildPrompt(raw === "-" ? readFileSync(0, "utf8") : raw, o.file),
            thread,
            o.chat,
            hasDeliverTo ? {deliverTo: o.deliverTo, projectPath: process.cwd(), identity: process.env.AGENT_BRIDGE_IDENTITY ?? "global"} : undefined,
          );
        if (meeting && !o.waitId) {
          // The asking chat spends nothing on waiting: a detached waiter logs the answer.
          spawn(process.execPath, [process.argv[1], "gpt", "--wait-id", `${ask.conversationId}:${ask.messageId}`,
            "--task", o.task, "--meeting", meeting, "--wait", String(o.wait), "--registry-url", o.registryUrl],
          { detached: true, stdio: "ignore" }).unref();
          console.log(`sent; the answer will be logged to TASK ${o.task} and wake its chair`);
          await notifyChatGPTSent(o.task);
          return;
        }
        const r = await waitChatGPT(o.registryUrl, ask, Number(o.wait) * 60_000);
        if (meeting) {
          logChatGPTAnswer(meeting, o.task, ask.peer || await chatgptPeer(o.registryUrl).catch(() => "client-chatgpt"), ask, r);
          return;
        }
        if (r.state === "pending") {
          console.error(`${r.directToAgentId ? "direct delivery pending to " + r.directToAgentId + "; " : "still running; "}later: oab gpt --wait-id ${ask.conversationId}:${ask.messageId}`);
          process.exitCode = 3;
        } else if (r.state === "delivered") {
          console.log(`delivered directly to ${r.toAgentId}`);
        } else if (r.state === "failed") {
          console.error(r.directToAgentId ? `direct delivery to ${r.directToAgentId} failed: ${r.error}` : `ChatGPT ${r.error}`);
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
