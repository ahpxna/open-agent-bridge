// open-agent-bridge chair — see or change who chairs a project, in one command
import { basename } from "node:path";
import type { Command } from "commander";
import { ChannelTransport } from "../../client/channel-transport.js";
import { chairOf, chatLabel, findChat, listChats, namedProject, projectOf, thisChat, type Chat } from "../../client/chats.js";
import { RegistryClient } from "../../client/registry-client.js";
import { postToChat } from "../../client/shell-reply.js";
import { shellError } from "../../client/shell-error.js";
import { normalizeBossRole, type BossRoleAlias } from "../../gemini-web/boss-roles.js";
import { companyBoss, companyRuntime, readCompany } from "../../gemini-web/company-roster.js";
import { CompanyRouter, type ChairAssignment, type CompanyState } from "../../gemini-web/company-router.js";

const same = (a: ChairAssignment, b: ChairAssignment) => a.role === b.role && a.id.toLowerCase() === b.id.toLowerCase();

function printChairs(state: CompanyState, chats: Chat[]): void {
  const name = (at: ChairAssignment) => {
    const chat = chats.find((c) => c.sessionId.toLowerCase() === at.id.toLowerCase());
    return `${at.role} ${at.id}${chat?.title ? ` · ${chat.title}` : ""}${at.role === "gemini" || chat ? "" : " (chat not found)"}`;
  };
  console.log(`default: ${name(state.defaultChair)}`);
  for (const [project, at] of Object.entries(state.projectChairs)) console.log(`${project}: ${name(at)}`);
}

/** Who the arguments name: this chat, an exact role and id, or a chat found by role, id or project. */
function wanted(who: string, id: string | undefined, o: { chats: Chat[]; state: CompanyState; project: string }): ChairAssignment {
  if (who.toLowerCase() === "me") {
    const me = thisChat(o.chats);
    if (!me) throw new Error("This shell belongs to no chat the bridge knows; name one: oab chair <role|chat id>.");
    return { role: me.role, id: me.sessionId };
  }
  const role = normalizeBossRole(who);
  if (id) {
    if (!role) throw new Error("With an id, the first word is its role: claude, codex, codex-cli or gemini.");
    return { role, id };
  }
  if (role === "gemini") {
    const known = companyBoss(readCompany(companyRuntime()), o.project, "gemini");
    if (!known) throw new Error("No Gemini chat is set for this project; use: oab chair gemini <web chat id>");
    return { role, id: known };
  }
  const found = findChat(who, o);
  return "chat" in found ? { role: found.chat.role, id: found.chat.sessionId } : { role: "gemini", id: found.gemini };
}

export function registerChairCommand(program: Command): void {
  program
    .command("chair [who] [id]")
    .description("Show every project's chair, or change this project's in one command")
    .option("-p, --project <name>", 'Project path or name under home; "all" changes the default chair (default: this folder)')
    .option("--chats", "List the chats that can be named")
    .option("--registry-url <url>", "Registry URL", "http://localhost:4999")
    .addHelpText("after", `
Examples:
  oab chair                        every project's chair
  oab chair me                     this chat chairs this project
  oab chair codex                  the project's Codex chat (several: they are listed, name one by id)
  oab chair 3b0d99fd -p job-apply-os
  oab chair default                back to the default chair
Change a chair only when the user asks for it.`)
    .action(async (who: string | undefined, id: string | undefined, o: { project?: string; chats?: boolean; registryUrl: string }) => {
      try {
        const router = new CompanyRouter(companyRuntime());
        const state = router.readState();
        const registry = new RegistryClient(o.registryUrl);
        const chats = await listChats(registry);
        if (o.chats) {
          for (const c of chats.filter((c) => c.live)) console.log(chatLabel(c));
          for (const c of chats.filter((c) => !c.live)) console.log(`${chatLabel(c)} (not connected)`);
          return;
        }
        if (!who) return printChairs(state, chats);
        const all = o.project?.toLowerCase() === "all";
        const project = !o.project || all ? projectOf(process.cwd()) : namedProject(o.project, [...chats.map((c) => c.project), ...Object.keys(state.projectChairs)]);
        if (!project) throw new Error(`No project "${o.project}".`);
        const where = all ? "the default" : basename(project);
        const before = all ? state.defaultChair : chairOf(state, project);
        if (who.toLowerCase() === "default") {
          if (all) throw new Error("Name the new default chair: oab chair <who> -p all");
          router.clearChair(project);
        } else {
          const next = wanted(who, id, { chats, state, project });
          router.setChair(next.role as BossRoleAlias, next.id, all ? undefined : project);
        }
        const now = router.readState(), after = all ? now.defaultChair : chairOf(now, project);
        if (same(before, after)) return console.log(`${where}: chair stays ${after.role} ${after.id}`);
        console.log(`${where}: chair ${before.role} ${before.id} -> ${after.role} ${after.id}`);
        const me = thisChat(chats);
        if (!me) return;
        // Both chats read it with their next prompt; a change of chair starts no turn.
        const transport = new ChannelTransport({ registryUrl: o.registryUrl });
        const tell = async (at: ChairAssignment, message: string) => {
          const chat = chats.find((c) => c.sessionId.toLowerCase() === at.id.toLowerCase());
          if (chat && chat.sessionId !== me.sessionId) await postToChat(registry, transport, me.entry, chat.entry, { message, offline: !chat.live, quiet: true }).catch(() => undefined);
        };
        await tell(after, `You now chair ${where}.`);
        await tell(before, `${after.role} ${after.id} now chairs ${where}, not you.`);
      } catch (error) {
        console.error(shellError(error));
        process.exitCode = 1;
      }
    });
}
