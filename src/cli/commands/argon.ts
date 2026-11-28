// open-agent-bridge argon — a chat's argon_* tools from its own shell, for when its bridge MCP tools are down
import type { Command } from "commander";
import { ChannelTransport } from "../../client/channel-transport.js";
import { RegistryClient } from "../../client/registry-client.js";
import { shellInbox, shellMessage, shellReply, type ShellMessageInput, type ShellReplyInput } from "../../client/shell-reply.js";
import { sessionContext } from "../../gemini-web/session-router.js";
import { runArgonCall } from "../../mcp/argon-tools.js";

const TOOLS = ["project", "plan", "submit", "jobs", "job", "change", "availability", "hold"];
/** Not argon tools: this chat's bridge inbox and the MCP `reply` and `message_client_session` tools. */
const CHAT_ACTIONS = ["inbox", "reply", "message"];
const RESULT_MARK = "OAB-ARGON-RESULT ";

function fail(text: string): never {
  console.error(text);
  process.exit(1);
}

export function registerArgonCommand(program: Command): void {
  program
    .command("argon <tool> [input]")
    .description(
      `Run one of this chat's argon tools (${TOOLS.join(", ")}) from its shell, as this chat, when its bridge MCP tools ` +
      `are unavailable. <input> is the tool's JSON input ("-" reads it from stdin). "inbox" lists bridge messages waiting ` +
      `for this chat; "reply" answers one with {conversationId, replyTo, message} from its replyWith; "message" starts ` +
      `one to another chat with {to | project [, clientType], message [, expectsResponse]}.`,
    )
    .option("--registry-url <url>", "Registry URL", "http://localhost:4999")
    .action(async (tool: string, input: string | undefined, options: { registryUrl: string }) => {
      const chat = CHAT_ACTIONS.includes(tool) ? tool : undefined;
      const name = tool.startsWith("argon_") ? tool : `argon_${tool}`;
      if (!chat && !TOOLS.includes(name.slice("argon_".length))) fail(`Unknown argon tool ${tool}; use one of ${[...TOOLS, ...CHAT_ACTIONS].join(", ")}`);
      // The caller is the chat whose shell this is, never one picked by folder or recency.
      const session = sessionContext(process.env);
      if (!session) fail("No chat session in this shell's environment: run it from the Claude Code or Codex chat that owns the work.");
      let raw = input ?? "{}";
      if (raw === "-") {
        raw = "";
        for await (const chunk of process.stdin) raw += chunk;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        fail("<input> must be JSON");
      }
      const registry = new RegistryClient(options.registryUrl);
      const own = (await registry.listAgents())
        .filter((e) => e.entryType === "client" && e.sessionContext?.provider === session.provider && e.sessionContext.sessionId === session.sessionId)
        .sort((a, b) => (b.lastHeartbeat ?? 0) - (a.lastHeartbeat ?? 0));
      if (own.length === 0) fail(`This chat (${session.provider} ${session.sessionId}) has no bridge registration; its bridge process is not running.`);
      if (chat) {
        try {
          const transport = new ChannelTransport({ registryUrl: options.registryUrl });
          if (chat === "inbox") {
            process.stdout.write(`${JSON.stringify(await shellInbox(registry, own), null, 2)}\n`);
          } else if (chat === "message") {
            const message = parsed as Partial<ShellMessageInput>;
            if (typeof message.message !== "string" || !message.message) fail('message needs {to | project, message}: "to" is an agentId from oab list.');
            process.stdout.write(`${JSON.stringify(await shellMessage(registry, transport, own, message as ShellMessageInput))}\n`);
          } else {
            const reply = parsed as Partial<ShellReplyInput>;
            if (typeof reply.conversationId !== "string" || typeof reply.replyTo !== "string" || typeof reply.message !== "string" || !reply.message)
              fail("reply needs {conversationId, replyTo, message}: copy conversationId and replyTo from `oab argon inbox` replyWith.");
            process.stdout.write(`${JSON.stringify(await shellReply(registry, transport, own, reply as ShellReplyInput))}\n`);
          }
        } catch (error) {
          fail(error instanceof Error ? error.message : String(error));
        }
        process.exit(0);
      }
      const { lastHeartbeat: _seen, healthy: _healthy, ...agent } = own[0];
      const out = await runArgonCall(JSON.stringify({ name, input: parsed, agent, registryUrl: options.registryUrl }));
      const result = JSON.parse(out.slice(out.indexOf(RESULT_MARK) + RESULT_MARK.length)) as { isError?: boolean; content: Array<{ text: string }> };
      for (const c of result.content) process.stdout.write(`${c.text}\n`);
      process.exit(result.isError ? 1 : 0);
    });
}
