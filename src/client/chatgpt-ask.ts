import { projectOf } from "./chats.js";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ChannelMessage } from "../types/messages.js";
import { withBrief } from "./project-brief.js";

/** Ask the background ChatGPT peer one question over the local registry and read only its answer.
 * The sender is a pseudo agent (never a chat), so the reply is not injected into any chat. */
export const CHATGPT_MAX_PROMPT = 88_000;
const SECRET_PATH = /(^|\/)(\.env[^/]*|\.ssh|\.aws|\.gnupg|secrets?|credentials?[^/]*|auth\.json|oauth_creds\.json|[^/]*\.(pem|key|p12))(\/|$)/i;

export interface ChatGPTAsk { conversationId: string; messageId: string; peer: string }
export type ChatGPTPoll = { state: "answered"; reply: string } | { state: "failed"; error: string } | { state: "pending" };

export async function chatgptPeer(registryUrl: string): Promise<string> {
  const res = await fetch(`${registryUrl}/agents`);
  if (!res.ok) throw new Error(`registry error ${res.status}`);
  const agents = (await res.json()) as Array<{ agentId: string }>;
  const peer = agents.find(a => a.agentId.startsWith("client-chatgpt-"));
  if (!peer) throw new Error("ChatGPT peer is offline (launchctl kickstart gui/$UID/io.ahpxna.agent-bridge.chatgpt)");
  return peer.agentId;
}

/** Prompt plus the given files, each under a `=== path ===` header. Refuses secrets and oversize prompts. */
export function buildPrompt(prompt: string, files: string[] = []): string {
  let text = prompt.trim();
  for (const f of files) {
    const path = resolve(f);
    if (SECRET_PATH.test(path)) throw new Error(`refusing to send a secret-looking file: ${f}`);
    text += `\n\n=== ${f} ===\n${readFileSync(path, "utf8")}`;
  }
  if (!text) throw new Error("empty prompt");
  if (text.length > CHATGPT_MAX_PROMPT) throw new Error(`prompt is ${text.length} chars; max ${CHATGPT_MAX_PROMPT}: split it`);
  return text;
}

export async function askChatGPT(registryUrl: string, caller: string, content: string, thread?: string, chatUrl?: string,
  project?: string): Promise<ChatGPTAsk> {
  const peer = await chatgptPeer(registryUrl);
  const from = `cli-gpt-${caller}`.slice(0, 120);
  const slug = thread?.trim().replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  const conversationId = slug ? `gpt-${slug}`.slice(0, 200) : `gpt-${randomUUID()}`;
  const messageId = randomUUID();
  const res = await fetch(`${registryUrl}/channel/messages`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ conversationId, messageId, fromAgentId: from, fromAgentName: from, toAgentId: peer,
      kind: "chat", content: withBrief(conversationId, content, project ?? process.cwd()), expectsResponse: true, identity: process.env.AGENT_BRIDGE_IDENTITY ?? "global",
      meta: { project: project ?? projectOf(process.cwd()), ...(chatUrl ? { chatUrl } : {}) } }),
  });
  if (!res.ok) throw new Error(`registry refused the message (${res.status})`);
  return { conversationId, messageId, peer };
}

export async function pollChatGPT(registryUrl: string, ask: Pick<ChatGPTAsk, "conversationId" | "messageId">): Promise<ChatGPTPoll> {
  const res = await fetch(`${registryUrl}/channel/conversations/${encodeURIComponent(ask.conversationId)}`);
  if (!res.ok) return { state: "pending" };
  const snap = (await res.json()) as { messages: ChannelMessage[]; acknowledgements: Array<{ messageId: string; state: string; detail?: string }> };
  const reply = snap.messages.find(m => m.replyTo === ask.messageId && m.fromAgentId.startsWith("client-chatgpt-"));
  if (reply) return { state: "answered", reply: reply.content };
  const failed = snap.acknowledgements.find(a => a.messageId === ask.messageId && a.state === "failed");
  return failed ? { state: "failed", error: failed.detail ?? "failed" } : { state: "pending" };
}

export async function waitChatGPT(registryUrl: string, ask: Pick<ChatGPTAsk, "conversationId" | "messageId">, timeoutMs: number): Promise<ChatGPTPoll> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const r = await pollChatGPT(registryUrl, ask);
    if (r.state !== "pending" || Date.now() >= end) return r;
    await new Promise(ok => setTimeout(ok, Math.min(1000, Math.max(0, end - Date.now()))));
  }
}
