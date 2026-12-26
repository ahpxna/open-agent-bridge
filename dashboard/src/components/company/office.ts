export type BossRole = "claude" | "codex" | "codex-cli" | "gemini";
export type CodexTwin = "desktop" | "cli";

export interface LiveOfficeAgent {
  id: string;
  name: string;
  kind: "owner" | "boss" | "staff";
  provider: "owner" | "claude" | "codex" | "gemini" | "chatgpt" | "gemini-chat";
  roleLabel: string;
  projectName: string;
  projectPath: string;
  chatId: string;
  bossRole?: BossRole | "codex-desktop";
  codexTwin?: CodexTwin;
  codexHome?: string;
  identity?: string;
  agentId?: string;
  sessionId?: string;
  online: boolean;
  resting: boolean;
  busy: boolean;
  assigned?: boolean;
  currentTask: string;
  /** Employee at work: its job record, and the session id of the boss that gave it. */
  jobId?: string;
  boss?: string;
}

export interface LiveOfficeEvent {
  id: string;
  ts: string;
  from: string;
  to: string;
  projectName: string;
  kind: "handoff" | "talk";
  text: string;
  source: "gemini.md" | "router" | "batch" | "registry";
  at?: number;
}

export interface TilePt { c: number; r: number; }

export const COLS = 42;
export const ROWS = 34;
export const CHAIR_GRID = { c1: 1.5, r1: 1.5, c2: 8.0, r2: 7.5 };

export const BOSS_SLOTS: TilePt[] = [
  { c: 12, r: 5 }, { c: 22, r: 5 }, { c: 30, r: 5 }, { c: 38, r: 5 },
];
export const STAFF_SLOTS: TilePt[] = [
  ...[5, 11, 23, 29, 35, 40].map(c => ({ c, r: 14 })),
  ...[5, 11, 23, 29, 35, 40].map(c => ({ c, r: 18 })),
];
export const CANTEEN_TABLES: TilePt[] = [
  { c: 7, r: 25 }, { c: 13, r: 25 }, { c: 7, r: 30 }, { c: 13, r: 30 },
];
export const CANTEEN_SLOTS = CANTEEN_TABLES.map(({ c, r }) => ({ c, r: r + 1.5 }));
export const NAP_BEDS: TilePt[] = [
  { c: 26, r: 23 }, { c: 32, r: 23 }, { c: 38, r: 23 },
  { c: 26, r: 30 }, { c: 32, r: 30 }, { c: 38, r: 30 },
];
export const PLANTS: TilePt[] = [
  { c: 1.2, r: 1.2 }, { c: 40.5, r: 1.2 }, { c: 1.2, r: 19.2 }, { c: 40.5, r: 19.2 },
  { c: 8.8, r: 1.3 }, { c: 39.8, r: 9.2 }, { c: 14.1, r: 12 }, { c: 21, r: 12 },
  { c: 1.2, r: 32.8 }, { c: 20.5, r: 32.8 }, { c: 40.5, r: 32.8 },
  { c: -2.2, r: 4 }, { c: -2.2, r: 17 }, { c: -2.2, r: 30 },
  { c: 44.2, r: 10 }, { c: 44.2, r: 24 }, { c: 20, r: 36.2 },
];

// Each avatar represents one exact session. Switching projects or selecting a
// session changes the representatives, never their chat endpoints.
export function officeRoster(agents: LiveOfficeAgent[], project: string, includeOffline: boolean,
                             selectedId: string, recent: string[]) {
  const counts = new Map<string, number>();
  for (const a of agents) counts.set(a.id, (counts.get(a.id) ?? 0) + 1);
  const sessions = agents.filter(a => a.id && counts.get(a.id) === 1 &&
    (a.kind === "owner" || ((!project || project === a.projectName) && (includeOffline || a.online || a.busy || a.assigned))));
  const score = (a: LiveOfficeAgent) => {
    const index = recent.indexOf(a.id);
    return (selectedId === a.id ? 10000 : 0) + (a.busy ? 2000 : 0) + (a.online ? 1000 : 0)
      + (a.roleLabel === "CHAIR" ? 300 : 0) + (a.roleLabel === "Unresolved" ? -500 : 0)
      + (index >= 0 ? 200 - index : 0);
  };
  sessions.sort((a, b) => score(b) - score(a) || a.id.localeCompare(b.id));
  // Every working chat stands on its own; idle chats share one avatar per role.
  const representatives: LiveOfficeAgent[] = [];
  const shown = new Set<string>();
  for (const a of sessions) {
    const role = a.provider === "codex" ? "codex-" + (a.codexTwin ?? "unknown") : a.provider;
    const individual = a.kind === "staff" || a.busy || a.id === selectedId;
    if (!individual && shown.has(role)) continue;
    if (a.kind !== "staff") shown.add(role);
    representatives.push(a);
  }
  return { sessions, representatives };
}

// Mark actual furniture and walls once. Paths use four neighbours so walkers
// turn corners at doorways instead of crossing walls or clipping desk corners.
const floor = new Set<number>();
const cell = (c: number, r: number) => r * COLS + c;
const desks = [...BOSS_SLOTS, ...STAFF_SLOTS, {c: 4.6, r: 3.3}];
function blocked(c: number, r: number) {
  if ((r === 10 || r === 20) && (c <= 15 || c >= 20)) return true;
  if (c === 21 && r > 20 && (r < 25 || r >= 28)) return true;
  if (c <= 5 && r >= 21 && r <= 22) return true;
  if (CANTEEN_TABLES.some(p => p.r === r && Math.abs(p.c - c) <= 2)) return true;
  if (NAP_BEDS.some(p => Math.abs(p.c - c) <= 1.75 && Math.abs(p.r - r) < 1)) return true;
  if (desks.some(p => Math.abs(p.c - c) <= 1.3 && p.r - r >= 0.25 && p.r - r <= 1.4)) return true;
  return PLANTS.some(p => Math.abs(p.c - c) <= 1.1 && Math.abs(p.r - r) < 0.85);
}
for (let c = 1; c < COLS; c++) {
  for (let r = 1; r < ROWS; r++) if (!blocked(c, r)) floor.add(cell(c, r));
}

export function nearestFloor(p: TilePt, occupied: TilePt[] = []): TilePt | undefined {
  if (!(p.c >= 0 && p.c <= COLS && p.r >= 0 && p.r <= ROWS)) return;
  let found: TilePt | undefined;
  let best = 3.5;
  for (let r = Math.max(1, Math.round(p.r) - 3); r <= Math.min(ROWS - 1, Math.round(p.r) + 3); r++) {
    for (let c = Math.max(1, Math.round(p.c) - 3); c <= Math.min(COLS - 1, Math.round(p.c) + 3); c++) {
      const distance = Math.hypot(c - p.c, r - p.r);
      if (distance >= best || !floor.has(cell(c, r))) continue;
      if (occupied.some(q => Math.hypot(c - q.c, r - q.r) < 1.5)) continue;
      found = {c, r};
      best = distance;
    }
  }
  return found;
}

export function walkingPath(start: TilePt, end: TilePt): TilePt[] {
  const a = nearestFloor(start), b = nearestFloor(end);
  if (!a || !b) return [];
  const first = cell(a.c, a.r), last = cell(b.c, b.r);
  const queue = [first];
  const parent = new Map([[first, first]]);
  for (let i = 0; i < queue.length && !parent.has(last); i++) {
    const here = queue[i];
    for (const next of [here + 1, here - 1, here + COLS, here - COLS]) {
      if (!floor.has(next) || parent.has(next)) continue;
      parent.set(next, here);
      queue.push(next);
    }
  }
  if (!parent.has(last)) return [];
  const path: TilePt[] = [];
  for (let at = last; at !== first; at = parent.get(at)!) {
    path.push({c: at % COLS, r: Math.floor(at / COLS)});
  }
  if (start.c !== a.c || start.r !== a.r) path.push(a);
  return path.reverse();
}
