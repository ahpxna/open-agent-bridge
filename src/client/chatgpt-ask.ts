import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ChannelMessage } from "../types/messages.js";
import { canonicalPathHash } from "../registry/direct-delivery.js";

/** Ask the background ChatGPT peer over the local registry. Ordinary asks return their answer;
 * opt-in direct delivery returns a receipt while the registry sends the answer to the bound chat. */
export const CHATGPT_MAX_PROMPT = 89_000;
const SECRET_PATH = /(^|\/)(\.env[^/]*|\.ssh|\.aws|\.gnupg|secrets?|credentials?[^/]*|auth\.json|oauth_creds\.json|[^/]*\.(pem|key|p12))(\/|$)/i;

export interface ChatGPTAsk { conversationId: string; messageId: string; peer: string }
export type ChatGPTPoll =
  | { state: "answered"; reply: string }
  | { state: "delivered"; toAgentId: string }
  | { state: "failed"; error: string; directToAgentId?: string }
  | { state: "pending"; directToAgentId?: string };

export async function chatgptPeer(
  registryUrl: string,
  scope?: { projectPath: string; identity: string },
): Promise<string> {
  const res = await fetch(`${registryUrl}/agents`);
  if (!res.ok) throw new Error(`registry error ${res.status}`);
  const agents = (await res.json()) as Array<{
    agentId: string;
    entryType?: string;
    healthy?: boolean;
    identity?: string;
    projectPath?: string;
    clientInfo?: { clientName?: string; clientVersion?: string };
  }>;
  const peers = agents.filter(a => a.agentId.startsWith("client-chatgpt-"));
  if (scope) {
    const matches = peers.filter(a => a.entryType === "client" && a.healthy === true &&
      a.clientInfo?.clientName === "chatgpt" && a.clientInfo.clientVersion === "background-web" &&
      (a.identity ?? "global") === scope.identity && typeof a.projectPath === "string" &&
      canonicalPathHash(a.projectPath) === canonicalPathHash(scope.projectPath));
    if (matches.length !== 1) {
      throw new Error(matches.length
        ? "Multiple ChatGPT workers match this exact project and identity"
        : "No live ChatGPT worker matches this exact project and identity");
    }
    return matches[0]!.agentId;
  }
  const peer = peers[0];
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

export async function askChatGPT(
  registryUrl: string,
  caller: string,
  content: string,
  thread?: string,
  chatUrl?: string,
  direct?: { deliverTo: string; projectPath: string; identity: string },
): Promise<ChatGPTAsk> {
  if (direct && (!direct.deliverTo || direct.deliverTo.trim() !== direct.deliverTo ||
      !direct.projectPath || !direct.identity)) {
    throw new Error("deliverTo needs an exact agent ID, project and identity");
  }
  const peer = await chatgptPeer(registryUrl,
    direct ? { projectPath: direct.projectPath, identity: direct.identity } : undefined);
  const from = `cli-gpt-${caller}`.slice(0, 120);
  const slug = thread?.trim().replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  const conversationId = slug ? `gpt-${slug}`.slice(0, 200) : `gpt-${randomUUID()}`;
  const messageId = randomUUID();
  const res = await fetch(`${registryUrl}/channel/messages`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      conversationId, messageId, fromAgentId: from, fromAgentName: from, toAgentId: peer,
      kind: "chat", content, expectsResponse: true,
      identity: direct?.identity ?? process.env.AGENT_BRIDGE_IDENTITY ?? "global",
      ...((chatUrl || direct) ? { meta: {
        ...(chatUrl ? { chatUrl } : {}),
        ...(direct ? { deliverTo: direct.deliverTo } : {}),
      } } : {}),
    }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({})) as { error?: unknown };
    throw new Error(typeof body.error === "string" ? body.error : `registry refused the message (${res.status})`);
  }
  return { conversationId, messageId, peer };
}

export async function pollChatGPT(registryUrl: string, ask: Pick<ChatGPTAsk, "conversationId" | "messageId">): Promise<ChatGPTPoll> {
  const res = await fetch(`${registryUrl}/channel/conversations/${encodeURIComponent(ask.conversationId)}`);
  if (!res.ok) return { state: "pending" };
  const snap = (await res.json()) as {
    messages: ChannelMessage[];
    acknowledgements: Array<{ messageId: string; state: string; detail?: string }>;
  };
  const request = snap.messages.find(m => m.messageId === ask.messageId);
  const directMeta = request?.meta?.directDelivery as {targetAgentId?: unknown} | undefined;
  const directToAgentId = typeof directMeta?.targetAgentId === "string"
    ? directMeta.targetAgentId
    : typeof request?.meta?.deliverTo === "string" ? request.meta.deliverTo : undefined;
  const reply = snap.messages.find(m => m.replyTo === ask.messageId && m.fromAgentId.startsWith("client-chatgpt-"));
  if (reply) return { state: "answered", reply: reply.content };
  const direct = snap.acknowledgements.filter(a => a.messageId === ask.messageId &&
    typeof a.detail === "string" && a.detail.startsWith("direct-delivery:")).at(-1);
  if (direct?.state === "answered" && direct.detail?.startsWith("direct-delivery:delivered:")) {
    return { state: "delivered", toAgentId: direct.detail.slice("direct-delivery:delivered:".length) };
  }
  const failed = direct?.state === "failed"
    ? direct
    : snap.acknowledgements.find(a => a.messageId === ask.messageId && a.state === "failed");
  const detail = failed?.detail ?? "failed";
  return failed ? {
    state: "failed",
    error: detail.startsWith("direct-delivery:failed:")
      ? detail.slice("direct-delivery:failed:".length)
      : detail,
    ...(directToAgentId ? {directToAgentId} : {}),
  } : { state: "pending", ...(directToAgentId ? {directToAgentId} : {}) };
}

export async function waitChatGPT(registryUrl: string, ask: Pick<ChatGPTAsk, "conversationId" | "messageId">, timeoutMs: number): Promise<ChatGPTPoll> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const r = await pollChatGPT(registryUrl, ask);
    if (r.state !== "pending" || Date.now() >= end) return r;
    await new Promise(ok => setTimeout(ok, Math.min(1000, Math.max(0, end - Date.now()))));
  }
}
