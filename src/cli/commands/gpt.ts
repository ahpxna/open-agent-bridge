import type { Command } from "commander";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { askChatGPT, buildPrompt, chatgptPeer, waitChatGPT, type ChatGPTPoll } from "../../client/chatgpt-ask.js";
import { appendLog } from "../../gemini-web/meeting-file.js";
import { resolveMeetingFile } from "./meeting.js";

const ANSWERS_DIR = join(homedir(), "AgentBridge/runtime/chatgpt-answers");

/** Logs a TASK answer as a tagged ChatGPT line, so the bridge wakes that TASK's chair with it.
 * The full answer goes to a file; the line carries its head and the path. */
function logAnswer(file: string, task: string, peer: string, ids: { conversationId: string; messageId: string }, r: ChatGPTPoll): void {
  let text: string;
  if (r.state === "answered") {
    mkdirSync(ANSWERS_DIR, { recursive: true, mode: 0o700 });
    const path = join(ANSWERS_DIR, `${task}-${ids.messageId}.md`);
    writeFileSync(path, r.reply, { mode: 0o600 });
    const head = r.reply.replace(/\s+/g, " ").trim();
    text = `@chair answer (${r.reply.length} chars, full: ${path}): ${head.length > 300 ? `${head.slice(0, 300)}…` : head}`;
  } else if (r.state === "failed") {
    text = `@chair failed: ${r.error}`;
  } else {
    text = `@chair still running; later: oab gpt --wait-id ${ids.conversationId}:${ids.messageId} --task ${task}`;
  }
  appendLog(file, task, `ChatGPT (${peer})`, text);
}

/** `oab gpt "<prompt>" [-f file]...`: ask the ChatGPT peer and print only its answer (token-lean for agents).
 * With `--task <id>` it returns at once; the answer is logged to that TASK in gemini.md and wakes its chair. */
export function registerGptCommand(program: Command): void {
  program
    .command("gpt [prompt...]")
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
          ? { conversationId: String(o.waitId).split(":")[0], messageId: String(o.waitId).split(":")[1], peer: "" }
          : await askChatGPT(o.registryUrl, caller, buildPrompt(raw === "-" ? readFileSync(0, "utf8") : raw, o.file), thread, o.chat);
        if (meeting && !o.waitId) {
          // The asking chat spends nothing on waiting: a detached waiter logs the answer.
          spawn(process.execPath, [process.argv[1], "gpt", "--wait-id", `${ask.conversationId}:${ask.messageId}`,
            "--task", o.task, "--meeting", meeting, "--wait", String(o.wait), "--registry-url", o.registryUrl],
          { detached: true, stdio: "ignore" }).unref();
          console.log(`sent; the answer will be logged to TASK ${o.task} and wake its chair`);
          return;
        }
        const r = await waitChatGPT(o.registryUrl, ask, Number(o.wait) * 60_000);
        if (meeting) {
          logAnswer(meeting, o.task, ask.peer || await chatgptPeer(o.registryUrl).catch(() => "client-chatgpt"), ask, r);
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
