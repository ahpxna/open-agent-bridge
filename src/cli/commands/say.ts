// open-agent-bridge say / reply / inbox — one command per message, for any chat with a shell
import { readFileSync } from "node:fs";
import type { Command } from "commander";
import { ChannelTransport } from "../../client/channel-transport.js";
import { findChat, listChats, namedProject, ownEntries, projectOf, thisChat } from "../../client/chats.js";
import { EMPLOYEES, runJob } from "../../client/employees.js";
import { RegistryClient } from "../../client/registry-client.js";
import { sayToChat, waitForReply } from "../../client/say.js";
import { shellInbox, shellReply } from "../../client/shell-reply.js";
import { shellError } from "../../client/shell-error.js";
import { cliCaller, dispatchCall } from "../../gemini-web/company-call.js";
import { companyRuntime } from "../../gemini-web/company-roster.js";
import { CompanyRouter } from "../../gemini-web/company-router.js";

interface SayOptions {
  wait?: string | boolean;
  fyi?: boolean;
  project?: string;
  each?: boolean;
  thread?: string;
  file: string[];
  tool?: string;
  folder?: string;
  edit?: boolean;
  task?: string;
  registryUrl: string;
}

function fail(error: unknown): void {
  console.error(shellError(error));
  process.exitCode = 1;
}

function minutes(value: string | boolean | undefined, fallback: number): number {
  const n = typeof value === "string" ? Number(value) : fallback;
  if (!Number.isFinite(n) || n <= 0) throw new Error("--wait takes a number of minutes");
  return n * 60_000;
}

/** Each job prints as soon as it ends; the command ends with the last one. */
async function giveJobs(who: string, jobs: string[], o: SayOptions): Promise<void> {
  const caller = process.env.CLAUDE_CODE_SESSION_ID || process.env.CODEX_THREAD_ID || "shell";
  if (o.thread && jobs.length > 1) throw new Error("--thread continues one chat; with --each every job gets its own.");
  const project = o.project ? namedProject(o.project) : undefined;
  if (o.project && !project) throw new Error(`No project "${o.project}".`);
  await Promise.all(jobs.map(async (prompt, i) => {
    const head = jobs.length > 1 ? `### ${i + 1}/${jobs.length}\n` : "";
    try {
      const answer = await runJob(who, { prompt, files: o.file, thread: o.thread, tool: o.tool, folder: o.folder, edit: o.edit },
        { registryUrl: o.registryUrl, caller: caller.slice(0, 64), cwd: process.cwd(), project, ...(o.wait ? { waitMs: minutes(o.wait, EMPLOYEES[who].minutes) } : {}) });
      console.log(head + answer);
    } catch (error) {
      console.error(`${head}${who}: ${shellError(error)}`);
      process.exitCode = 2;
    }
  }));
}

async function sayToBoss(who: string, message: string, o: SayOptions): Promise<void> {
  if (o.fyi && o.wait) throw new Error("--fyi asks for no answer, so there is nothing to --wait for.");
  if (o.file.length) throw new Error("A coding chat reads files itself: name the paths in the message.");
  const registry = new RegistryClient(o.registryUrl), transport = new ChannelTransport({ registryUrl: o.registryUrl });
  const chats = await listChats(registry), me = thisChat(chats);
  if (!me) throw new Error("This shell belongs to no chat the bridge knows, so no one could answer it.");
  const state = new CompanyRouter(companyRuntime()).readState();
  const project = o.project ? namedProject(o.project, [...chats.map((c) => c.project), ...Object.keys(state.projectChairs)]) : projectOf(process.cwd());
  if (!project) throw new Error(`No project "${o.project}".`);
  const to = findChat(who, { chats, state, project, self: me.sessionId });
  if ("gemini" in to) {
    // Gemini reads its messages in the project's gemini.md; its answer there wakes the chair.
    const sent = await dispatchCall("gemini", { prompt: message, task: o.task }, { ...cliCaller(), project, identity: process.env.AGENT_BRIDGE_IDENTITY ?? "global", registryUrl: o.registryUrl });
    if (sent.isError) throw new Error(sent.text);
    return console.log(`${sent.text}; Gemini answers in ${project}/gemini.md`);
  }
  const waitMs = o.wait ? minutes(o.wait, 30) : undefined;
  const sent = await sayToChat(registry, transport, me, to.chat, message, { fyi: o.fyi, waitMs });
  if (!waitMs) return console.log(sent.delivery);
  console.error(sent.delivery);
  const reply = await waitForReply(registry, transport, me.entry.agentId, sent, waitMs);
  if (reply !== undefined) return console.log(reply);
  console.error(`No answer after ${Math.round(waitMs / 60_000)} min; it arrives in this chat when it comes.`);
  process.exitCode = 3;
}

export function registerSayCommand(program: Command): void {
  program
    .command("say <who> [message...]")
    .description("Send a message to another coding chat, or give a job to an employee and get its answer")
    .option("--wait [minutes]", "Stay until the answer is here and print it (coding chats: 30; employees always wait)")
    .option("--fyi", "Coding chat: no answer needed")
    .option("-p, --project <name>", "The project <who> belongs to, or the job is about (default: this folder)")
    .option("--each", "Employee: every quoted argument is a job of its own, all run at once")
    .option("-t, --thread <name>", "Employee: continue this chat (default: a new one per job)")
    .option("-f, --file <path>", "Employee: add a file's text (repeatable)", (v: string, a: string[]) => [...a, v], [])
    .option("--tool <name>", "ChatGPT: github, websearch or browser")
    .option("--folder <path>", "Gemini app: the repo to work in (default: this one)")
    .option("--edit", "Gemini app: let it change files")
    .option("--task <id>", "Gemini boss: the gemini.md TASK")
    .option("--registry-url <url>", "Registry URL", "http://localhost:4999")
    .addHelpText("after", `
<who> for a coding chat: chair, claude, codex, codex-cli, gemini, a project name, or a chat id (its start is enough).
<who> for an employee: gpt (ChatGPT), gem (Gemini web), gem-app (Gemini app, works in a folder).
An employee is told the project, its GitHub repo and branch by itself: write only the job.
Message "-" reads stdin.

Examples:
  oab say chair "PR 12 is ready to merge"          the answer arrives in this chat as a new message
  oab say codex "Which port does the relay use?" --wait
  oab say gpt "Write a regex for ..."              ends when the answer is here: run it in the background
  oab say gpt --each "job one" "job two"           two chats at once
  oab say gem-app "Fix the typo in README" --folder pki-sentinel --edit`)
    .action(async (who: string, words: string[], o: SayOptions) => {
      try {
        const parts = (words.length === 1 && words[0] === "-" ? [readFileSync(0, "utf8")] : words).map((w) => w.trim()).filter(Boolean);
        if (!parts.length) throw new Error("Nothing to say: oab say <who> \"<message>\"");
        const name = who.toLowerCase();
        if (Object.hasOwn(EMPLOYEES, name)) await giveJobs(name, o.each ? parts : [parts.join(" ")], o);
        else await sayToBoss(who, parts.join(" "), o);
      } catch (error) {
        fail(error);
      }
    });

  const pending = async (registryUrl: string) => {
    const registry = new RegistryClient(registryUrl);
    const own = ownEntries(await listChats(registry));
    if (!own.length) throw new Error("This shell belongs to no chat the bridge knows.");
    return { registry, own, messages: await shellInbox(registry, own) };
  };

  program
    .command("inbox")
    .description("Messages that wait for this chat")
    .option("--registry-url <url>", "Registry URL", "http://localhost:4999")
    .action(async (o: { registryUrl: string }) => {
      try {
        const { messages } = await pending(o.registryUrl);
        if (!messages.length) return console.log("Nothing waits for this chat.");
        for (const m of messages) console.log(`${m.replyWith.replyTo.slice(0, 8)} · ${m.from} · ${new Date(m.sentAt).toLocaleString("vi-VN")}${m.expectsResponse ? " · wants an answer" : ""}\n${m.message}\n`);
      } catch (error) {
        fail(error);
      }
    });

  program
    .command("reply [message...]")
    .description('Answer the message that waits for this chat ("-" reads stdin)')
    .option("--to <id>", "Which one, when several wait (the first characters of its id, from oab inbox)")
    .option("--registry-url <url>", "Registry URL", "http://localhost:4999")
    .action(async (words: string[], o: { to?: string; registryUrl: string }) => {
      try {
        const message = (words.length === 1 && words[0] === "-" ? readFileSync(0, "utf8") : words.join(" ")).trim();
        if (!message) throw new Error("Nothing to say: oab reply \"<message>\"");
        const { registry, own, messages } = await pending(o.registryUrl);
        const open = messages.filter((m) => (o.to ? m.replyWith.replyTo.startsWith(o.to) : m.expectsResponse));
        if (open.length !== 1) {
          throw new Error(open.length
            ? `${open.length} messages wait; pick one with --to:\n${open.map((m) => `  ${m.replyWith.replyTo.slice(0, 8)} · ${m.from}: ${m.message.slice(0, 80)}`).join("\n")}`
            : `No message ${o.to ?? "waits for an answer"}.`);
        }
        const { conversationId, replyTo } = open[0].replyWith;
        await shellReply(registry, new ChannelTransport({ registryUrl: o.registryUrl }), own, { conversationId, replyTo, message });
        console.log(`answered ${open[0].from}`);
      } catch (error) {
        fail(error);
      }
    });
}
