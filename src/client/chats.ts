// The coding chats (bosses) a one-line command can name: by role, project, chat id or "chair".
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { existsSync } from "node:fs";
import type { AgentRegistration, RegistryEntry } from "../types/messages.js";
import { normalizeBossRole, type BossRole } from "../gemini-web/boss-roles.js";
import type { ChairAssignment, CompanyState } from "../gemini-web/company-router.js";
import { meetingRoom, projectRoot } from "../gemini-web/meeting-watch.js";
import { classifyRegistrationBossRole, sessionContext } from "../gemini-web/session-router.js";
import type { RegistryClient } from "./registry-client.js";

export interface Chat {
  role: BossRole;
  sessionId: string;
  project: string;
  title?: string;
  /** Connected to the bridge now; otherwise messages wait for it or wake it. */
  live: boolean;
  entry: RegistryEntry;
}

/** The project a folder belongs to: the folder of its gemini.md, else its repository. */
export function projectOf(folder: string): string {
  const room = meetingRoom(folder);
  return room ? dirname(room) : projectRoot(folder);
}

/** The chat and project a job comes from, for the employee's job record. */
export function asker(cwd = process.cwd(), env = process.env): { boss?: string; project: string } {
  const boss = env.CLAUDE_CODE_SESSION_ID || env.CODEX_THREAD_ID || env.OAB_CALLER;
  return { ...(boss ? { boss } : {}), project: projectOf(cwd) };
}

/** A project path, or a folder name under home. */
export function namedProject(name: string, known: string[] = [], home = homedir()): string | undefined {
  if (isAbsolute(name) || name.startsWith(".")) return existsSync(resolve(name)) ? projectOf(resolve(name)) : undefined;
  const same = (path: string) => basename(path).toLowerCase() === name.toLowerCase();
  const hits = [...new Set(known.filter(same))];
  if (hits.length === 1) return hits[0];
  return !hits.length && existsSync(join(home, name)) ? projectOf(join(home, name)) : undefined;
}

/** Some chats are titled with their whole first message. */
function shortTitle(title?: string): string | undefined {
  const line = title?.split("\n").find((l) => l.trim())?.trim();
  return line && line.length > 60 ? `${line.slice(0, 59)}…` : line;
}

/** Every known boss chat, one row per session: a live connection wins over a remembered one. */
export async function listChats(registry: RegistryClient): Promise<Chat[]> {
  const [live, offline] = await Promise.all([registry.listAgents(), registry.listOfflineClients()]);
  const chats = new Map<string, Chat>();
  const add = (entry: RegistryEntry, isLive: boolean) => {
    if (entry.entryType !== "client" || entry.agentId === "codex-progress-tracker" || !entry.projectPath) return;
    const is = classifyRegistrationBossRole(entry);
    if (!is.ok) return;
    const key = is.sessionId.toLowerCase();
    if (chats.has(key)) return;
    chats.set(key, { role: is.role, sessionId: is.sessionId, project: projectOf(entry.projectPath), title: shortTitle(entry.sessionContext?.title), live: isLive, entry });
  };
  const newest = (a: RegistryEntry, b: RegistryEntry) => Number(b.healthy !== false) - Number(a.healthy !== false) || (b.lastHeartbeat ?? 0) - (a.lastHeartbeat ?? 0);
  for (const e of [...live].sort(newest)) add(e, e.healthy !== false);
  for (const e of [...offline].sort(newest)) add(e, false);
  return [...chats.values()];
}

export function chatLabel(c: Pick<Chat, "role" | "sessionId" | "project" | "title">): string {
  return `${c.role} ${c.sessionId} · ${basename(c.project)}${c.title ? ` · ${c.title}` : ""}`;
}

/** The chat whose shell this is; undefined in a plain terminal. */
export function thisChat(chats: Chat[], env: NodeJS.ProcessEnv = process.env): Chat | undefined {
  const session = sessionContext(env);
  return session && chats.find((c) => c.sessionId.toLowerCase() === session.sessionId.toLowerCase());
}

export function chairOf(state: CompanyState, project: string): ChairAssignment {
  return Object.hasOwn(state.projectChairs, project) ? state.projectChairs[project]! : state.defaultChair;
}

export type Named = { chat: Chat } | { gemini: string; project: string };

/** Resolves "chair", a role, a chat id (or its first 6+ characters) or a project name.
 *  Several matches are an error that lists them: a chat is never picked by recency. */
export function findChat(who: string, o: { chats: Chat[]; state: CompanyState; project: string; self?: string }): Named {
  const name = who.trim(), low = name.toLowerCase();
  const others = o.chats.filter((c) => c.sessionId.toLowerCase() !== o.self?.toLowerCase());
  const chair = (project: string): Named => {
    const at = chairOf(o.state, project);
    if (at.role === "gemini") return { gemini: at.id, project };
    if (at.id.toLowerCase() === o.self?.toLowerCase()) throw new Error(`This chat is the chair of ${basename(project)}.`);
    const chat = o.chats.find((c) => c.sessionId.toLowerCase() === at.id.toLowerCase());
    if (!chat) throw new Error(`The chair of ${basename(project)} (${at.role} ${at.id}) is not a chat the bridge knows; set one with: oab chair <chat> --project ${basename(project)}`);
    return { chat };
  };
  if (low === "chair") return chair(o.project);
  if (/^[0-9a-f][0-9a-f-]{5,}$/.test(low) || low.startsWith("client-")) {
    const hits = o.chats.filter((c) => c.sessionId.toLowerCase().startsWith(low) || c.entry.agentId === name);
    if (hits.length === 1) return { chat: hits[0] };
    if (hits.length) throw new Error(`"${name}" fits several chats:\n${hits.map((c) => `  ${chatLabel(c)}`).join("\n")}`);
    throw new Error(`No chat ${name}. See them with: oab chair --chats`);
  }
  const role = normalizeBossRole(low);
  if (role === "gemini") {
    const at = chairOf(o.state, o.project);
    return { gemini: at.role === "gemini" ? at.id : "", project: o.project };
  }
  if (role) {
    const at = chairOf(o.state, o.project);
    const mine = others.filter((c) => c.role === role && c.project === o.project);
    const chairChat = at.role === role ? mine.find((c) => c.sessionId.toLowerCase() === at.id.toLowerCase()) : undefined;
    const live = mine.filter((c) => c.live), pick = chairChat ? [chairChat] : live.length ? live : mine;
    if (pick.length === 1) return { chat: pick[0] };
    throw new Error(pick.length
      ? `${pick.length} ${role} chats in ${basename(o.project)}; name one by id:\n${pick.map((c) => `  ${chatLabel(c)}`).join("\n")}`
      : `No ${role} chat in ${basename(o.project)}. See them with: oab chair --chats`);
  }
  const project = namedProject(name, [...o.chats.map((c) => c.project), ...Object.keys(o.state.projectChairs)]);
  if (!project) throw new Error(`"${name}" is not a role, chat id or project.`);
  if (Object.hasOwn(o.state.projectChairs, project)) return chair(project);
  const there = others.filter((c) => c.project === project), live = there.filter((c) => c.live), pick = live.length ? live : there;
  if (pick.length === 1) return { chat: pick[0] };
  throw new Error(pick.length
    ? `${pick.length} chats in ${basename(project)}; name one by id:\n${pick.map((c) => `  ${chatLabel(c)}`).join("\n")}`
    : `No chat in ${basename(project)}.`);
}

/** The registrations a chat may answer from: its live ones, else the one the bridge remembers. */
export function ownEntries(chats: Chat[], env: NodeJS.ProcessEnv = process.env): AgentRegistration[] {
  const me = thisChat(chats, env);
  return me ? [me.entry] : [];
}
