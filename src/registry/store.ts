// In-memory agent store for the registry
import type { AgentRegistration, AgentListFilter, RegistryEntry } from "../types/messages.js";
import type { RegistryEventBus } from "./events.js";
import { validateCodexTwinHome } from "../gemini-web/codex-twins.js";

const UNHEALTHY_THRESHOLD_MS = 90_000;   // 90 seconds
const REMOVE_THRESHOLD_MS = 120_000;      // 2 minutes

function normalizeRegistration(registration: AgentRegistration): AgentRegistration {
  const ctx = registration.sessionContext;
  if (!ctx || ctx.provider !== "codex" || (ctx.codexTwin === undefined && ctx.codexHome === undefined)) {
    return registration;
  }
  const checked = validateCodexTwinHome(ctx.codexTwin, ctx.codexHome);
  if (!checked.ok) {
    throw new Error(`Invalid Codex registration metadata (${checked.reason}): ${checked.detail}`);
  }
  return {
    ...registration,
    sessionContext: {
      ...ctx,
      ...(checked.twin ? { codexTwin: checked.twin } : {}),
      ...(checked.home ? { codexHome: checked.home } : {}),
    },
  };
}

export class AgentStore {
  private agents = new Map<string, RegistryEntry>();

  constructor(private readonly eventBus?: RegistryEventBus) {}

  register(rawRegistration: AgentRegistration): RegistryEntry {
    const registration = normalizeRegistration(rawRegistration);
    // R1: Reject conflicting re-use of an existing agentId BEFORE any deletion/mutation,
    // including legacy-versus-explicit conflicts that cannot be proved the same runtime.
    const existingSameId = this.agents.get(registration.agentId);
    if (existingSameId && existingSameId.entryType === "client" && registration.entryType === "client") {
      const prevCtx = existingSameId.sessionContext;
      const nextCtx = registration.sessionContext;
      const sameIdentity = (existingSameId.identity ?? "global") === (registration.identity ?? "global");
      const conflictingIdentity = !sameIdentity;
      const conflictingProvider = Boolean(prevCtx?.provider && nextCtx?.provider && prevCtx.provider !== nextCtx.provider);
      const conflictingSession = Boolean(prevCtx?.sessionId && nextCtx?.sessionId && prevCtx.sessionId !== nextCtx.sessionId);
      const conflictingCodexTwin =
        prevCtx?.provider === "codex" &&
        nextCtx?.provider === "codex" &&
        ((prevCtx.codexTwin ?? "") !== (nextCtx.codexTwin ?? "") ||
          (prevCtx.codexHome ?? "") !== (nextCtx.codexHome ?? ""));
      if (conflictingIdentity || conflictingProvider || conflictingSession || conflictingCodexTwin) {
        throw new Error(`Conflicting registration for existing agentId "${registration.agentId}"`);
      }
    }
    // Replace stale entries for the same logical runtime.
    // This keeps the dashboard stable when Claude reconnects for the same project.
    // A session of a different Codex twin/home must never overwrite or delete an existing registration on UUID collision.
    // Collect IDs first, then delete — avoids mutating the map during iteration.
    const toRemove: string[] = [];
    for (const [existingId, existing] of this.agents.entries()) {
      if (existingId === registration.agentId) continue;

      const sameProjectAgent =
        (registration.entryType ?? "agent") === "agent" &&
        (existing.entryType ?? "agent") === "agent" &&
        existing.projectPath === registration.projectPath;

      const sameCodexTwin =
        registration.sessionContext?.provider !== "codex" ||
        ((registration.sessionContext.codexTwin ?? "") === (existing.sessionContext?.codexTwin ?? "") &&
          (registration.sessionContext.codexHome ?? "") === (existing.sessionContext?.codexHome ?? ""));

      const sameClientSession =
        registration.entryType === "client" &&
        existing.entryType === "client" &&
        (registration.identity ?? "global") === (existing.identity ?? "global") &&
        Boolean(
          registration.sessionContext?.sessionId &&
            existing.sessionContext?.sessionId &&
            registration.sessionContext.provider === existing.sessionContext.provider &&
            registration.sessionContext.sessionId === existing.sessionContext.sessionId &&
            sameCodexTwin &&
            (registration.clientInfo?.clientVersion ?? "") === (existing.clientInfo?.clientVersion ?? ""),
        );

      if (sameProjectAgent || sameClientSession) {
        toRemove.push(existingId);
      }
    }
    for (const id of toRemove) {
      this.agents.delete(id);
      this.eventBus?.broadcast({
        type: "agent.deregistered",
        timestamp: new Date().toISOString(),
        data: { agentId: id },
      });
    }

    const entry: RegistryEntry = {
      ...registration,
      lastHeartbeat: Date.now(),
      healthy: true,
    };
    this.agents.set(registration.agentId, entry);
    this.eventBus?.broadcast({
      type: "agent.registered",
      timestamp: new Date().toISOString(),
      data: entry,
    });
    return entry;
  }

  deregister(agentId: string): boolean {
    const removed = this.agents.delete(agentId);
    if (removed) {
      this.eventBus?.broadcast({
        type: "agent.deregistered",
        timestamp: new Date().toISOString(),
        data: { agentId },
      });
    }
    return removed;
  }

  heartbeat(agentId: string): boolean {
    const entry = this.agents.get(agentId);
    if (!entry) return false;
    const timestamp = new Date().toISOString();
    this.agents.set(agentId, { ...entry, lastHeartbeat: Date.now(), healthy: true });
    this.eventBus?.broadcast({
      type: "agent.heartbeat",
      timestamp,
      data: { agentId, timestamp },
    });
    return true;
  }

  get(agentId: string): RegistryEntry | undefined {
    return this.agents.get(agentId);
  }

  findBySession(
    provider: "claude" | "codex",
    sessionId: string,
    identity = "global",
    scope?: { codexTwin?: "desktop" | "cli"; codexHome?: string },
  ): RegistryEntry | undefined {
    const matches: RegistryEntry[] = [];
    for (const entry of this.agents.values()) {
      if (
        entry.entryType === "client" &&
        (entry.identity ?? "global") === identity &&
        entry.sessionContext?.provider === provider &&
        entry.sessionContext?.sessionId === sessionId
      ) {
        if (scope?.codexTwin && entry.sessionContext.codexTwin !== scope.codexTwin) continue;
        if (scope?.codexHome && entry.sessionContext.codexHome !== scope.codexHome) continue;
        matches.push(entry);
      }
    }
    // Fail closed on ambiguity when both Desktop and CLI share a UUID without explicit twin/home scope.
    return matches.length === 1 ? matches[0] : undefined;
  }

  list(filter?: AgentListFilter): RegistryEntry[] {
    let entries = Array.from(this.agents.values());

    if (filter?.healthy !== undefined) {
      entries = entries.filter((e) => e.healthy === filter.healthy);
    }
    if (filter?.skill) {
      const tag = filter.skill;
      entries = entries.filter((e) =>
        e.card.skills.some((s) => s.tags.includes(tag) || s.id === tag)
      );
    }
    if (filter?.project) {
      const project = filter.project.toLowerCase();
      entries = entries.filter(
        (e) =>
          e.projectPath.toLowerCase().includes(project) ||
          e.projectName.toLowerCase().includes(project)
      );
    }
    if (filter?.entryType) {
      entries = entries.filter((e) => e.entryType === filter.entryType);
    }

    return entries;
  }

  findBySkill(tag: string): RegistryEntry[] {
    return this.list({ skill: tag });
  }

  findByProject(projectPath: string): RegistryEntry | undefined {
    return this.agents.get(
      [...this.agents.values()].find((e) => e.projectPath === projectPath)?.agentId ?? ""
    );
  }

  healthCheck(): void {
    const now = Date.now();
    for (const [id, entry] of this.agents) {
      const age = now - entry.lastHeartbeat;
      if (age > REMOVE_THRESHOLD_MS) {
        this.agents.delete(id);
        this.eventBus?.broadcast({
          type: "agent.removed",
          timestamp: new Date().toISOString(),
          data: { agentId: id },
        });
      } else if (age > UNHEALTHY_THRESHOLD_MS && entry.healthy) {
        this.agents.set(id, { ...entry, healthy: false });
        this.eventBus?.broadcast({
          type: "agent.unhealthy",
          timestamp: new Date().toISOString(),
          data: { agentId: id },
        });
      }
    }
  }

  markUnhealthy(agentId: string): void {
    const entry = this.agents.get(agentId);
    if (!entry || !entry.healthy) return;
    this.agents.set(agentId, { ...entry, healthy: false });
    this.eventBus?.broadcast({
      type: "agent.unhealthy",
      timestamp: new Date().toISOString(),
      data: { agentId },
    });
  }

  count(): number {
    return this.agents.size;
  }
}
