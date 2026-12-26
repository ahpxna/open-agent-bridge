// One job for an employee (ChatGPT web, Gemini web, Gemini app); resolves with its answer.
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { askChatGPT, buildPrompt, waitChatGPT } from "./chatgpt-ask.js";
import { appTaskFolder, askGeminiApp } from "./gemini-app-ask.js";
import { askGeminiChat, waitGeminiChat } from "./gemini-chat-ask.js";

export const EMPLOYEES: Record<string, { is: "chatgpt" | "gemini-chat" | "gemini-app"; minutes: number }> = {
  gpt: { is: "chatgpt", minutes: 30 }, chatgpt: { is: "chatgpt", minutes: 30 },
  gem: { is: "gemini-chat", minutes: 15 }, "gemini-chat": { is: "gemini-chat", minutes: 15 }, "gemini-web": { is: "gemini-chat", minutes: 15 },
  "gem-app": { is: "gemini-app", minutes: 30 }, "gemini-app": { is: "gemini-app", minutes: 30 },
};
const TOOLS = new Set(["github", "websearch", "browser"]);

export interface Job {
  prompt: string;
  files?: string[];
  /** Chat to continue; without one the job gets a chat of its own. */
  thread?: string;
  /** ChatGPT only: github, websearch or browser. */
  tool?: string;
  /** Gemini app only: the repo to work in, and whether it may change files. */
  folder?: string;
  edit?: boolean;
}

/** The worker selects (and proves) the tool named on the prompt's first line. */
export function withTool(prompt: string, tool?: string): string {
  if (!tool) return prompt;
  const name = tool.replace(/^@/, "").toLowerCase();
  if (!TOOLS.has(name)) throw new Error(`--tool must be one of: ${[...TOOLS].join(", ")}`);
  return `@${name}\n${prompt}`;
}

export async function runJob(who: string, job: Job, o: { registryUrl: string; caller: string; cwd: string; project?: string; waitMs?: number }): Promise<string> {
  const employee = EMPLOYEES[who], waitMs = o.waitMs ?? employee.minutes * 60_000;
  if (employee.is === "gemini-app") {
    const prompt = buildPrompt(job.prompt, job.files);
    const folder = appTaskFolder({ folder: job.folder ?? o.project, cwd: o.cwd, prompt: job.prompt });
    return (await askGeminiApp({ folder, prompt, edit: job.edit, model: "Helium", timeoutMs: waitMs })).reply;
  }
  const chatgpt = employee.is === "chatgpt", prompt = buildPrompt(withTool(job.prompt, chatgpt ? job.tool : undefined), job.files);
  const ask = chatgpt
    ? await askChatGPT(o.registryUrl, o.caller, prompt, job.thread, undefined, o.project)
    : await askGeminiChat({ prompt, thread: job.thread ?? `${basename(o.project ?? o.cwd)} ${randomUUID().slice(0, 8)}`, ...(o.project ? { project: o.project } : {}) });
  const got = chatgpt ? await waitChatGPT(o.registryUrl, ask, waitMs) : await waitGeminiChat(ask, waitMs);
  if (got.state === "answered") return got.reply;
  if (got.state === "failed") throw new Error(got.error);
  throw new Error(`still running after ${Math.round(waitMs / 60_000)} min; keep waiting with: oab ${chatgpt ? "gpt" : "gem"} --wait-id ${ask.conversationId}:${ask.messageId}`);
}
