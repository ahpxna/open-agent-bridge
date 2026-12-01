<template>
  <div class="pa-office">
    <div class="pa-toolbar">
      <div class="pa-title-wrap">
        <span class="pa-title">Pixel Agents Office (Trực tiếp 100% từ Bridge)</span>
        <span class="pa-badge">{{ liveAgentCount }} agent thật · {{ activeBossCount }} sếp làm · {{ loungeBossCount }} nghỉ trưa/căn tin</span>
        <span v-for="p in props.activeProjects" :key="p" class="pa-proj-pill">{{ p }}</span>
      </div>
      <div class="pa-live-dot">
        <i class="dot-pulse" /> Kéo Sếp thả vào vùng 👑 CHAIR để đổi chủ trì · Bấm nhân vật để giữ Details &amp; Chat riêng
      </div>
    </div>

    <div class="pa-stage" @mouseleave="onStageLeave">
      <canvas
        ref="canvasRef"
        :width="COLS * TILE"
        :height="ROWS * TILE"
        class="pa-canvas"
        :class="{ 'pa-canvas--dragging': !!dragChar }"
        @mousedown="onCanvasDown"
        @mousemove="onCanvasMove"
        @mouseup="onCanvasUp"
      />
      <!-- Hover tooltip showing exact Chat ID & /<project> (hidden while dragging) -->
      <div
        v-if="hoveredChar && !dragChar"
        class="pa-tooltip"
        :style="{ left: hoverPos.x + 'px', top: hoverPos.y + 'px' }"
      >
        <div class="pa-tt-head">
          <strong>{{ agentName(hoveredChar) }}</strong>
          <span class="pa-tt-proj">{{ hoveredChar.projectName }}</span>
        </div>
        <div class="pa-tt-id">Chat ID: <code>{{ hoveredChar.chatId }}</code></div>
        <div class="pa-tt-task">{{ hoveredChar.currentTask }}</div>
      </div>
    </div>

    <!-- Sticky Agent Details + Direct Private Chat + Real Bridge Activity Feed -->
    <div class="pa-bottom">
      <div class="pa-inspector" :class="{ 'pa-inspector--pinned': !!selectedChar }">
        <template v-if="selectedChar">
          <div class="pa-ins-head">
            <strong>{{ agentName(selectedChar) }}</strong>
            <span class="pa-proj-pill">{{ selectedChar.projectName }}</span>
            <span class="pa-role">{{ selectedChar.roleLabel }}</span>
            <span class="pa-state">{{ stateLabel(selectedChar.state) }}</span>
            <button
              v-if="canSetChair(selectedChar) && selectedChar.roleLabel !== 'CHAIR'"
              class="pa-btn-sm pa-btn-gold"
              title="Đặt agent này làm Chair"
              @click="requestChair(selectedChar)"
              :disabled="props.chairSending"
            >
              👑 Đặt làm Chair
            </button>
            <button class="pa-btn-close" title="Bỏ chọn" @click="selectedId = ''; chatPrompt = ''">×</button>
          </div>
          <div class="pa-chatid-row">
            <span>Chat ID:</span>
            <code class="pa-chatid-code">{{ selectedChar.chatId }}</code>
            <button class="pa-btn-sm" @click="copyChatId(selectedChar.chatId)">
              {{ copiedId === selectedChar.chatId ? "Đã chép!" : "Chép ID" }}
            </button>
          </div>
          <div class="pa-ins-meta">{{ selectedChar.currentTask }}</div>
          <div v-if="selectedChar.kind !== 'owner' && !verifiedEndpoint(selectedChar)" class="pa-hint">Chưa xác minh endpoint; không thể gửi lệnh.</div>
          <div v-if="props.chairFeedback" class="pa-hint">{{ props.chairFeedback }}</div>

          <!-- Direct private chat box with ANY selected agent (Boss or Staff) -->
          <div v-if="selectedChar.kind !== 'owner'" class="pa-chat-box">
            <div class="pa-chat-row">
              <input
                v-model="chatPrompt"
                class="pa-chat-input"
                :placeholder="`Nhắn riêng tới ${agentName(selectedChar)} (${selectedChar.projectName})…`"
                :disabled="props.chatSending || !verifiedEndpoint(selectedChar)"
                @keydown.enter.prevent="submitPrivateChat"
              />
              <button
                class="pa-btn-sm pa-btn-send"
                :disabled="props.chatSending || !verifiedEndpoint(selectedChar) || !chatPrompt.trim()"
                @click="submitPrivateChat"
              >
                {{ props.chatSending ? "Đang gửi…" : "Gửi" }}
              </button>
            </div>
            <div v-if="props.chatFeedback" class="pa-chat-feedback">{{ props.chatFeedback }}</div>
          </div>
        </template>
        <div v-else class="pa-hint">
          Bấm vào bất kỳ agent nào trên bản đồ để <strong>ghim khung Details</strong>, chép <strong>Chat ID</strong> và <strong>chat riêng</strong> với từng Sếp hoặc nhân viên. Kéo một Sếp thả vào vùng <strong>👑 CHAIR</strong> (góc trên bên trái) để đổi Chair.
        </div>
      </div>

      <div class="pa-feed">
        <div class="pa-feed-title">Hoạt động thật trên Bridge (mọi project trên máy)</div>
        <div v-if="props.liveActivity.length === 0" class="pa-hint">Chưa ghi nhận hoạt động nào.</div>
        <ul v-else class="pa-feed-list">
          <li v-for="ev in props.liveActivity.slice(0, 12)" :key="ev.id">
            <span class="pa-ts">{{ ev.ts }}</span>
            <span class="pa-ev-proj">{{ ev.projectName }}</span>
            <span><strong>{{ shortActor(ev.from) }}</strong> → <strong>{{ shortActor(ev.to) }}</strong>: {{ ev.text }}</span>
          </li>
        </ul>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";

type BossRole = "claude" | "codex" | "codex-cli" | "gemini";
type CodexTwin = "desktop" | "cli";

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
  currentTask: string;
}

export interface LiveOfficeEvent {
  id: string;
  ts: string;
  from: string;
  to: string;
  projectName: string;
  kind: "handoff" | "talk";
  text: string;
  source: "gemini.md" | "router" | "batch";
}

const props = defineProps<{
  liveAgents: LiveOfficeAgent[];
  liveActivity: LiveOfficeEvent[];
  activeProjects: string[];
  chatSending?: boolean;
  chatFeedback?: string;
  chairSending?: boolean;
  chairFeedback?: string;
}>();

interface ExactEndpoint {
  agentId?: string;
  sessionId: string;
  identity: string;
  projectPath: string;
  bossRole?: BossRole;
  codexTwin?: CodexTwin;
}

const emit = defineEmits<{
  (e: "set-chair", payload: ExactEndpoint & { role: BossRole; bossRole: BossRole; id: string; project: string }): void;
  (e: "chat-agent", payload: ExactEndpoint & { provider: string; chatId: string; prompt: string }): void;
}>();

const TILE = 24;
const COLS = 38;
const ROWS = 24;
// Golden Chair drop zone around Owner / Chair throne (tiles c=1..7, r=1..5)
const CHAIR_ZONE = { x1: 1 * TILE, y1: 1 * TILE, x2: 8 * TILE, y2: 6 * TILE };

type CharState = "idle" | "walk" | "type" | "handoff" | "talk" | "rest" | "canteen" | "nap";
type OfficeZone = "office" | "canteen" | "nap";
interface TilePt { c: number; r: number; }

interface OfficeChar extends LiveOfficeAgent {
  shirt: string;
  hair: string;
  skin: string;
  crown: boolean;
  zone: OfficeZone;
  home: TilePt;
  x: number;
  y: number;
  state: CharState;
  path: TilePt[];
  animFrame: number;
  carrying?: { color: string };
  bubble?: { text: string; ttl: number; tone?: "normal" | "handoff" | "reply" };
  targetId?: string;
  pendingMode?: "handoff" | "talk" | "return";
  pendingMsg?: string;
  waitTicks: number;
}

const canvasRef = ref<HTMLCanvasElement | null>(null);
const chars = ref<OfficeChar[]>([]);
const selectedId = ref<string>("");
const hoveredChar = ref<OfficeChar | null>(null);
const hoverPos = ref({ x: 0, y: 0 });
const copiedId = ref("");
const chatPrompt = ref("");

// Drag-and-drop state for dragging a Boss onto the Chair throne zone
const dragCandidate = ref<OfficeChar | null>(null);
const dragChar = ref<OfficeChar | null>(null);
const dragStart = ref({ x: 0, y: 0 });
const dragPos = ref({ x: 0, y: 0 });
const overChairZone = ref(false);

const liveAgentCount = computed(() => chars.value.filter(c => c.kind !== "owner").length);
const activeBossCount = computed(() => chars.value.filter(c => c.kind === "boss" && c.zone === "office").length);
const loungeBossCount = computed(() => chars.value.filter(c => c.kind === "boss" && c.zone !== "office").length);
const selectedChar = computed(() => chars.value.find(c => c.id === selectedId.value));

const blocked: boolean[][] = Array.from({ length: ROWS }, () => Array(COLS).fill(false));
const desks: Array<{ c: number; r: number; w: number; label?: string }> = [];
const canteenTables: Array<{ c: number; r: number; w: number }> = [
  { c: 6, r: 18, w: 3 }, { c: 10, r: 18, w: 3 }, { c: 14, r: 18, w: 3 },
  { c: 6, r: 21, w: 3 }, { c: 10, r: 21, w: 3 }, { c: 14, r: 21, w: 3 },
];
const napBeds: Array<{ c: number; r: number }> = [
  { c: 21, r: 18 }, { c: 25, r: 18 }, { c: 29, r: 18 }, { c: 33, r: 18 },
  { c: 21, r: 21 }, { c: 25, r: 21 }, { c: 29, r: 21 }, { c: 33, r: 21 },
];
const plants: TilePt[] = [
  { c: 1, r: 1 }, { c: 36, r: 1 }, { c: 1, r: 14 }, { c: 36, r: 14 }, { c: 1, r: 22 }, { c: 36, r: 22 },
];

const BOSS_SLOTS: TilePt[] = [
  { c: 10, r: 2 }, { c: 16, r: 2 }, { c: 22, r: 2 }, { c: 28, r: 2 }, { c: 34, r: 2 },
  { c: 10, r: 5 }, { c: 16, r: 5 }, { c: 22, r: 5 }, { c: 28, r: 5 }, { c: 34, r: 5 },
];
const STAFF_SLOTS: TilePt[] = [
  { c: 3, r: 10 }, { c: 8, r: 10 }, { c: 13, r: 10 }, { c: 18, r: 10 }, { c: 23, r: 10 }, { c: 28, r: 10 }, { c: 33, r: 10 },
  { c: 3, r: 13 }, { c: 8, r: 13 }, { c: 13, r: 13 }, { c: 18, r: 13 }, { c: 23, r: 13 }, { c: 28, r: 13 }, { c: 33, r: 13 },
];
const CANTEEN_SLOTS: TilePt[] = [
  { c: 7, r: 19 }, { c: 11, r: 19 }, { c: 15, r: 19 },
  { c: 7, r: 22 }, { c: 11, r: 22 }, { c: 15, r: 22 },
];
const NAP_SLOTS: TilePt[] = napBeds.map(b => ({ c: b.c, r: b.r }));

function buildOfficeMap() {
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      blocked[r]![c] = r === 0 || r === ROWS - 1 || c === 0 || c === COLS - 1;
    }
  }
  for (let c = 1; c < COLS - 1; c++) {
    const isDoor = (c >= 4 && c <= 6) || (c >= 17 && c <= 20) || (c >= 30 && c <= 32);
    if (!isDoor) blocked[6]![c] = true;
    if (!isDoor) blocked[15]![c] = true;
  }
  // Divider between Canteen (left) and Nap Room (right) with an inner doorway
  for (let r = 16; r < ROWS - 1; r++) {
    if (r < 18 || r > 20) blocked[r]![18] = true;
  }
  // Coffee bar counter in Canteen
  for (let c = 2; c <= 4; c++) blocked[17]![c] = true;

  desks.length = 0;
  desks.push({ c: 3, r: 2, w: 3, label: "OWNER" });
  for (let dx = 0; dx < 3; dx++) blocked[2]![3 + dx] = true;

  for (const s of BOSS_SLOTS) {
    desks.push({ c: s.c - 1, r: s.r - 1, w: 3 });
    for (let dx = 0; dx < 3; dx++) blocked[s.r - 1]![s.c - 1 + dx] = true;
  }
  for (const s of STAFF_SLOTS) {
    desks.push({ c: s.c, r: s.r - 1, w: 2 });
    blocked[s.r - 1]![s.c] = true;
    blocked[s.r - 1]![s.c + 1] = true;
  }
  for (const t of canteenTables) {
    for (let dx = 0; dx < t.w; dx++) blocked[t.r]![t.c + dx] = true;
  }
  for (const p of plants) blocked[p.r]![p.c] = true;
}

function findPath(start: TilePt, goal: TilePt): TilePt[] {
  const sc = Math.max(1, Math.min(COLS - 2, Math.round(start.c)));
  const sr = Math.max(1, Math.min(ROWS - 2, Math.round(start.r)));
  const gc = Math.max(1, Math.min(COLS - 2, Math.round(goal.c)));
  const gr = Math.max(1, Math.min(ROWS - 2, Math.round(goal.r)));
  if (sc === gc && sr === gr) return [];

  const q: TilePt[] = [{ c: sc, r: sr }];
  const prev = new Map<string, TilePt | null>();
  const key = (c: number, r: number) => `${c},${r}`;
  prev.set(key(sc, sr), null);
  const dirs = [{ c: 1, r: 0 }, { c: -1, r: 0 }, { c: 0, r: 1 }, { c: 0, r: -1 }];
  let found: TilePt | null = null;
  let head = 0;
  while (head < q.length) {
    const cur = q[head++]!;
    if (cur.c === gc && cur.r === gr) { found = cur; break; }
    for (const d of dirs) {
      const nc = cur.c + d.c, nr = cur.r + d.r;
      if (nc <= 0 || nc >= COLS - 1 || nr <= 0 || nr >= ROWS - 1) continue;
      if (blocked[nr]?.[nc] && !(nc === gc && nr === gr)) continue;
      const k = key(nc, nr);
      if (prev.has(k)) continue;
      prev.set(k, cur);
      q.push({ c: nc, r: nr });
    }
  }
  if (!found) return [];
  const path: TilePt[] = [];
  let cur: TilePt | null = found;
  while (cur && !(cur.c === sc && cur.r === sr)) {
    path.push(cur);
    cur = prev.get(key(cur.c, cur.r)) ?? null;
  }
  return path.reverse();
}

function nearestWalkableBeside(target: TilePt): TilePt {
  for (const pt of [
    { c: target.c, r: target.r + 1 },
    { c: target.c + 1, r: target.r },
    { c: target.c - 1, r: target.r },
    { c: target.c, r: target.r - 1 },
  ]) {
    if (pt.c > 0 && pt.c < COLS - 1 && pt.r > 0 && pt.r < ROWS - 1 && !blocked[pt.r]?.[pt.c]) return pt;
  }
  return { c: target.c, r: Math.min(ROWS - 2, target.r + 1) };
}

function canonicalRole(a: LiveOfficeAgent): BossRole | undefined {
  if (a.kind !== "boss") return undefined;
  const role = a.bossRole === "codex-desktop" ? "codex" : a.bossRole;
  if (a.provider === "codex") {
    if (role === "codex" && a.codexTwin === "desktop") return role;
    if (role === "codex-cli" && a.codexTwin === "cli") return role;
    return undefined;
  }
  if ((role === "claude" || role === "gemini") && a.provider === role && !a.codexTwin) return role;
  return undefined;
}

function validEndpointPart(value: string | undefined): value is string {
  return !!value && value === value.trim() && !/^(?:[-—?]+|unknown|pending|placeholder|null|undefined|n\/a)$/i.test(value);
}

function verifiedEndpoint(a: LiveOfficeAgent): ExactEndpoint | undefined {
  if (a.kind === "owner" || !validEndpointPart(a.id) ||
      !validEndpointPart(a.chatId) || !validEndpointPart(a.identity) ||
      !validEndpointPart(a.projectPath)) return undefined;
  if (a.sessionId !== undefined && a.sessionId !== a.chatId) return undefined;
  if (a.agentId !== undefined && !validEndpointPart(a.agentId)) return undefined;
  const bossRole = canonicalRole(a);
  if (a.kind === "boss" && !bossRole) return undefined;
  if (a.kind === "staff" && (a.provider !== "chatgpt" && a.provider !== "gemini-chat")) return undefined;
  return {
    sessionId: a.chatId,
    identity: a.identity,
    projectPath: a.projectPath,
    ...(a.agentId ? { agentId: a.agentId } : {}),
    ...(bossRole ? { bossRole } : {}),
    ...(bossRole && a.provider === "codex" ? { codexTwin: a.codexTwin } : {}),
  };
}

function sameBinding(a: LiveOfficeAgent, b: LiveOfficeAgent): boolean {
  return a.id === b.id && a.kind === b.kind && a.provider === b.provider &&
    a.chatId === b.chatId && a.sessionId === b.sessionId && a.agentId === b.agentId &&
    a.projectPath === b.projectPath && a.identity === b.identity &&
    canonicalRole(a) === canonicalRole(b) && a.codexTwin === b.codexTwin && a.codexHome === b.codexHome;
}

function agentName(a: LiveOfficeAgent): string {
  if (a.provider !== "codex") return a.name;
  const role = canonicalRole(a);
  return role === "codex-cli" ? "Codex CLI" : role === "codex" ? "Codex Desktop" : "Codex (unverified)";
}

function shirtFor(a: LiveOfficeAgent): string {
  if (a.provider === "codex") {
    const role = canonicalRole(a);
    return role === "codex-cli" ? "#ea580c" : role === "codex" ? "#7c3aed" : "#64748b";
  }
  if (a.resting) return "#64748b";
  if (a.provider === "owner") return "#1e293b";
  if (a.provider === "gemini") return "#2563eb";
  if (a.provider === "claude") return "#059669";
  if (a.provider === "chatgpt") return "#10b981";
  return "#0ea5e9";
}

function bossPlacementPriority(a: LiveOfficeAgent, projectRecency: Map<string, number>): number {
  // Lowest score gets Executive Desks first — Gemini & active projects ALWAYS win desks.
  const recency = projectRecency.get(a.projectName) ?? 999;
  const isRecent = recency < 999;
  if (a.resting) return 3000 + recency;
  if (!a.online && !a.busy) return 2000 + recency;
  if (a.provider === "gemini") return 10 + (isRecent ? recency : 50);
  if (a.busy) return 20 + recency;
  if (a.roleLabel === "CHAIR" && isRecent) return 30 + recency;
  if (isRecent) return 100 + recency;
  return 1000;
}

function syncRealAgents(list: LiveOfficeAgent[]) {
  const prevById = new Map(chars.value.map(c => [c.id, c]));
  const next: OfficeChar[] = [];

  const projectRecency = new Map<string, number>();
  props.liveActivity.forEach((ev, idx) => {
    if (ev.projectName && !projectRecency.has(ev.projectName)) projectRecency.set(ev.projectName, idx);
  });
  const hasRecentActivity = projectRecency.size > 0;

  const counts = new Map<string, number>();
  for (const a of list) counts.set(a.id, (counts.get(a.id) ?? 0) + 1);
  const uniqueList = list.filter(a => validEndpointPart(a.id) && counts.get(a.id) === 1);

  const owners = uniqueList.filter(a => a.kind === "owner");
  const bosses = uniqueList
    .filter(a => a.kind === "boss")
    .sort((a, b) => {
      const diff = bossPlacementPriority(a, projectRecency) - bossPlacementPriority(b, projectRecency);
      return diff !== 0 ? diff : a.id.localeCompare(b.id);
    });
  const staff = uniqueList.filter(a => a.kind === "staff").sort((a, b) => a.id.localeCompare(b.id));

  let bossIdx = 0;
  let canteenIdx = 0;
  let napIdx = 0;
  let staffIdx = 0;

  const place = (a: LiveOfficeAgent, home: TilePt, zone: OfficeZone, seed: number) => {
    const old = prevById.get(a.id);
    const prev = old && sameBinding(old, a) ? old : undefined;
    const baseState: CharState = zone === "nap" ? "nap"
      : zone === "canteen" ? "canteen"
      : a.resting ? "rest"
      : a.busy ? "type"
      : "idle";
    if (prev) {
      const movedHome = prev.home.c !== home.c || prev.home.r !== home.r;
      const changedZone = prev.zone !== zone;
      next.push({
        ...prev,
        ...a,
        shirt: shirtFor(a),
        crown: a.kind === "owner" || a.roleLabel === "CHAIR",
        zone,
        home,
        path: changedZone ? [] : prev.path,
        x: (movedHome && (changedZone || prev.path.length === 0)) ? home.c * TILE : prev.x,
        y: (movedHome && (changedZone || prev.path.length === 0)) ? home.r * TILE : prev.y,
        state: (changedZone || prev.path.length === 0) ? baseState : prev.state,
      });
    } else {
      next.push({
        ...a,
        shirt: shirtFor(a),
        hair: a.kind === "staff" ? "#334155" : "#0f172a",
        skin: a.kind === "owner" ? "#fed7aa" : "#fde68a",
        crown: a.kind === "owner" || a.roleLabel === "CHAIR",
        zone,
        home,
        x: home.c * TILE,
        y: home.r * TILE,
        state: baseState,
        path: [],
        animFrame: seed * 3,
        waitTicks: 0,
      });
    }
  };

  const napSpot = (idx: number): TilePt => {
    const base = NAP_SLOTS[idx % NAP_SLOTS.length]!;
    const layer = Math.floor(idx / NAP_SLOTS.length);
    return layer === 0 ? base : { c: Math.min(COLS - 2, base.c + layer), r: base.r };
  };

  for (const a of owners) place(a, { c: 4, r: 3 }, "office", 0);

  for (const a of bosses) {
    const isRecent = projectRecency.has(a.projectName);
    const shouldNap = a.resting || (!a.online && !a.busy);
    const shouldCanteen = !shouldNap && (
      (hasRecentActivity && !isRecent && a.provider !== "gemini" && !a.busy) ||
      bossIdx >= BOSS_SLOTS.length
    );
    if (shouldNap) {
      place(a, napSpot(napIdx), "nap", napIdx + 10);
      napIdx += 1;
    } else if (shouldCanteen) {
      if (canteenIdx < CANTEEN_SLOTS.length) {
        place(a, CANTEEN_SLOTS[canteenIdx]!, "canteen", canteenIdx + 20);
        canteenIdx += 1;
      } else {
        place(a, napSpot(napIdx), "nap", napIdx + 10);
        napIdx += 1;
      }
    } else {
      place(a, BOSS_SLOTS[bossIdx]!, "office", bossIdx + 1);
      bossIdx += 1;
    }
  }

  for (const a of staff) {
    place(a, STAFF_SLOTS[staffIdx % STAFF_SLOTS.length]!, "office", staffIdx + 30);
    staffIdx += 1;
  }
  const current = (old: OfficeChar | null | undefined) =>
    old ? next.find(c => sameBinding(c, old)) : undefined;
  if (selectedId.value && !current(prevById.get(selectedId.value))) {
    selectedId.value = "";
    chatPrompt.value = "";
  }
  hoveredChar.value = current(hoveredChar.value) ?? null;
  if (dragCandidate.value && !current(dragCandidate.value)) {
    dragCandidate.value = null;
    dragChar.value = null;
    overChairZone.value = false;
  }
  // Never animate a queued handoff to a recycled/rebound character ID.
  for (const c of next) {
    if (c.targetId && !current(prevById.get(c.targetId))) {
      c.targetId = undefined;
      c.pendingMode = undefined;
      c.pendingMsg = undefined;
      c.path = [];
      c.carrying = undefined;
      c.bubble = undefined;
      c.state = c.resting ? "rest" : c.busy ? "type" : "idle";
    }
  }
  chars.value = next;
}

const seenLiveIds = new Set<string>();

function resolveChar(id: string): OfficeChar | undefined {
  // The activity producer must supply the stable, scoped LiveOfficeAgent.id.
  // Bare provider, basename and unscoped session IDs are not destinations.
  const matches = chars.value.filter(c => c.id === id);
  if (matches.length !== 1) return undefined;
  const exact = matches[0]!;
  return exact.kind === "owner" || verifiedEndpoint(exact) ? exact : undefined;
}

function animateRealEvent(ev: LiveOfficeEvent) {
  const from = resolveChar(ev.from);
  const to = resolveChar(ev.to);
  if (!from || !to || from.id === to.id || from.resting) return;
  const start = { c: Math.round(from.x / TILE), r: Math.round(from.y / TILE) };
  const dest = nearestWalkableBeside({ c: Math.round(to.x / TILE), r: Math.round(to.y / TILE) });
  from.path = findPath(start, dest);
  if (from.path.length === 0) {
    from.bubble = { text: `${ev.projectName} → ${agentName(to)}`, ttl: 100, tone: "handoff" };
    return;
  }
  from.state = ev.kind === "handoff" ? "handoff" : "walk";
  from.targetId = to.id;
  from.pendingMode = ev.kind;
  from.pendingMsg = `${ev.projectName} ${ev.text}`;
  from.carrying = ev.kind === "handoff" ? { color: "#fbbf24" } : undefined;
  from.bubble = { text: `${ev.projectName} → ${agentName(to)}`, ttl: 100, tone: "handoff" };
}

function shortActor(id: string): string {
  const found = resolveChar(id);
  return found ? agentName(found) : id;
}

function stateLabel(st: CharState): string {
  const map: Record<CharState, string> = {
    idle: "Đang chờ",
    walk: "Đang di chuyển",
    type: "Đang xử lý",
    handoff: "Đang bàn giao",
    talk: "Đang trao đổi",
    rest: "Đang nghỉ",
    canteen: "Nghỉ căn tin ☕",
    nap: "Ngủ trưa 💤",
  };
  return map[st];
}

function canvasCoords(ev: MouseEvent): { mx: number; my: number } | null {
  const canvas = canvasRef.value;
  if (!canvas) return null;
  const rect = canvas.getBoundingClientRect();
  return {
    mx: ((ev.clientX - rect.left) / rect.width) * canvas.width,
    my: ((ev.clientY - rect.top) / rect.height) * canvas.height,
  };
}

function hitTestChar(ev: MouseEvent): OfficeChar | null {
  const pt = canvasCoords(ev);
  if (!pt) return null;
  let best: OfficeChar | null = null;
  let bestDist = 34;
  for (const c of chars.value) {
    const cx = c.x + TILE / 2;
    const cy = c.y + TILE / 2;
    const d = Math.min(Math.hypot(pt.mx - cx, pt.my - cy), Math.hypot(pt.mx - cx, pt.my - (cy - 18)));
    if (d < bestDist) {
      bestDist = d;
      best = c;
    }
  }
  return best;
}

function isInChairZone(mx: number, my: number): boolean {
  return mx >= CHAIR_ZONE.x1 && mx <= CHAIR_ZONE.x2 && my >= CHAIR_ZONE.y1 && my <= CHAIR_ZONE.y2;
}

function onCanvasDown(ev: MouseEvent) {
  const pt = canvasCoords(ev);
  const found = hitTestChar(ev);
  if (!found || !pt) return;
  // Always pin sticky details immediately on click
  if (selectedId.value !== found.id) chatPrompt.value = "";
  selectedId.value = found.id;
  if (canSetChair(found) && !props.chairSending) {
    dragCandidate.value = found;
    dragStart.value = { x: pt.mx, y: pt.my };
    dragPos.value = { x: pt.mx, y: pt.my };
  }
}

function onCanvasMove(ev: MouseEvent) {
  const pt = canvasCoords(ev);
  if (!pt) return;
  if (dragCandidate.value) {
    const dist = Math.hypot(pt.mx - dragStart.value.x, pt.my - dragStart.value.y);
    if (dist >= 6) {
      dragChar.value = dragCandidate.value;
      hoveredChar.value = null;
    }
    if (dragChar.value) {
      dragPos.value = { x: pt.mx, y: pt.my };
      overChairZone.value = isInChairZone(pt.mx, pt.my);
      return;
    }
  }
  const found = hitTestChar(ev);
  hoveredChar.value = found;
  if (found && canvasRef.value) {
    const rect = canvasRef.value.getBoundingClientRect();
    hoverPos.value = {
      x: Math.min(rect.width - 230, Math.max(8, ev.clientX - rect.left + 12)),
      y: Math.max(8, ev.clientY - rect.top - 72),
    };
  }
}

function onCanvasUp(ev: MouseEvent) {
  const pt = canvasCoords(ev);
  if (dragChar.value && pt && isInChairZone(pt.mx, pt.my)) {
    requestChair(dragChar.value);
  }
  dragCandidate.value = null;
  dragChar.value = null;
  overChairZone.value = false;
}

function onStageLeave() {
  hoveredChar.value = null;
  dragCandidate.value = null;
  dragChar.value = null;
  overChairZone.value = false;
}

function canSetChair(a: LiveOfficeAgent): boolean {
  return !!verifiedEndpoint(a)?.bossRole;
}

function requestChair(candidate: OfficeChar) {
  if (props.chairSending) return;
  const target = resolveChar(candidate.id);
  if (!target || !sameBinding(candidate, target) || target.roleLabel === "CHAIR") return;
  const endpoint = verifiedEndpoint(target);
  if (!endpoint?.bossRole) return;
  emit("set-chair", {
    ...endpoint,
    role: endpoint.bossRole,
    bossRole: endpoint.bossRole,
    id: endpoint.sessionId,
    project: endpoint.projectPath,
  });
  // The crown is derived only from refreshed liveAgents, never from a local click.
}

function submitPrivateChat() {
  const target = selectedChar.value;
  const prompt = chatPrompt.value.trim();
  if (!target || props.chatSending || !prompt) return;
  const current = resolveChar(target.id);
  if (!current || !sameBinding(target, current)) return;
  const endpoint = verifiedEndpoint(current);
  if (!endpoint) return;
  emit("chat-agent", {
    ...endpoint,
    provider: current.provider,
    chatId: endpoint.sessionId,
    prompt,
  });
  // Preserve the draft for a failed request; parent owns delivery feedback.
}

async function copyChatId(id: string) {
  try {
    await navigator.clipboard.writeText(id);
    copiedId.value = id;
    window.setTimeout(() => { if (copiedId.value === id) copiedId.value = ""; }, 1800);
  } catch {}
}

let simTick = 0;

function stepAnimation() {
  simTick += 1;
  const speed = 2.6;
  for (const c of chars.value) {
    c.animFrame += 1;
    if (c.bubble) {
      c.bubble.ttl -= 1;
      if (c.bubble.ttl <= 0) c.bubble = undefined;
    }
    if (c.path.length > 0) {
      const next = c.path[0]!;
      const tx = next.c * TILE, ty = next.r * TILE;
      const dx = tx - c.x, dy = ty - c.y;
      const dist = Math.hypot(dx, dy);
      if (dist <= speed) {
        c.x = tx; c.y = ty; c.path.shift();
      } else {
        c.x += (dx / dist) * speed;
        c.y += (dy / dist) * speed;
      }
      if (c.path.length === 0) {
        if (c.pendingMode === "handoff" || c.pendingMode === "talk") {
          c.state = "talk";
          c.carrying = undefined;
          c.bubble = { text: c.pendingMsg ?? "Hoạt động Bridge", ttl: 130, tone: "handoff" };
          c.pendingMode = "return";
          c.waitTicks = 75;
        } else if (c.pendingMode === "return") {
          c.pendingMode = undefined;
          c.targetId = undefined;
          c.state = c.zone === "nap" ? "nap" : c.zone === "canteen" ? "canteen" : c.resting ? "rest" : c.busy ? "type" : "idle";
        }
      }
      continue;
    }
    if (c.pendingMode === "return") {
      c.waitTicks -= 1;
      if (c.waitTicks <= 0) {
        c.path = findPath({ c: Math.round(c.x / TILE), r: Math.round(c.y / TILE) }, c.home);
        c.state = "walk";
        if (c.path.length === 0) {
          c.pendingMode = undefined;
          c.state = c.zone === "nap" ? "nap" : c.zone === "canteen" ? "canteen" : c.resting ? "rest" : c.busy ? "type" : "idle";
        }
      }
    }
  }
}

function drawDesk(ctx: CanvasRenderingContext2D, d: { c: number; r: number; w: number; label?: string }) {
  const x = d.c * TILE, y = d.r * TILE, w = d.w * TILE;
  ctx.fillStyle = "#92400e";
  ctx.fillRect(x + 1, y + 4, w - 2, TILE - 6);
  ctx.fillStyle = "#b45309";
  ctx.fillRect(x + 2, y + 4, w - 4, 4);
  const mx = x + Math.floor(w / 2) - 7;
  ctx.fillStyle = "#0f172a";
  ctx.fillRect(mx, y + 1, 14, 10);
  ctx.fillStyle = (simTick >> 3) % 2 === 0 ? "#38bdf8" : "#22d3ee";
  ctx.fillRect(mx + 2, y + 3, 10, 6);
}

function drawCharacter(ctx: CanvasRenderingContext2D, c: OfficeChar, overrideX?: number, overrideY?: number) {
  const cx = Math.round((overrideX ?? c.x) + TILE / 2);
  const cy = Math.round((overrideY ?? c.y) + TILE / 2);
  const walking = c.path.length > 0 && overrideX === undefined;
  const typing = c.state === "type" && overrideX === undefined;
  const step = walking ? Math.sin(c.animFrame * 0.35) * 2.5 : 0;
  const bob = typing ? Math.sin(c.animFrame * 0.4) * 0.9 : walking ? Math.abs(Math.sin(c.animFrame * 0.35)) * -1.8 : 0;

  if (overrideX === undefined && (c.id === selectedId.value || hoveredChar.value?.id === c.id)) {
    ctx.strokeStyle = c.id === selectedId.value ? "#fbbf24" : "#38bdf8";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.ellipse(cx, cy + 9, 11, 5, 0, 0, Math.PI * 2);
    ctx.stroke();
  }

  ctx.fillStyle = "rgba(0,0,0,0.35)";
  ctx.fillRect(cx - 6, cy + 7, 12, 3);
  ctx.fillStyle = "#1e293b";
  ctx.fillRect(cx - 4, Math.round(cy + 3 + step * 0.5), 3, 5);
  ctx.fillRect(cx + 1, Math.round(cy + 3 - step * 0.5), 3, 5);

  const py = Math.round(cy + bob);
  ctx.fillStyle = c.shirt;
  ctx.fillRect(cx - 6, py - 4, 12, 8);
  ctx.fillStyle = c.skin;
  if (typing) {
    const off = (c.animFrame >> 2) % 2 === 0 ? -1 : 1;
    ctx.fillRect(cx - 8, py - 2 + off, 2, 4);
    ctx.fillRect(cx + 6, py - 2 - off, 2, 4);
  } else {
    ctx.fillRect(cx - 8, py - 2, 2, 5);
    ctx.fillRect(cx + 6, py - 2, 2, 5);
  }
  ctx.fillRect(cx - 5, py - 12, 10, 8);
  ctx.fillStyle = c.hair;
  ctx.fillRect(cx - 5, py - 13, 10, 3);
  const sleeping = c.resting || c.state === "nap";
  ctx.fillStyle = "#0f172a";
  if (sleeping) {
    ctx.fillRect(cx - 3, py - 8, 2, 1);
    ctx.fillRect(cx + 1, py - 8, 2, 1);
  } else {
    ctx.fillRect(cx - 3, py - 9, 2, 2);
    ctx.fillRect(cx + 1, py - 9, 2, 2);
  }
  if (c.crown) {
    ctx.fillStyle = "#fbbf24";
    ctx.fillRect(cx - 4, py - 16, 8, 3);
    ctx.fillRect(cx - 4, py - 18, 2, 2);
    ctx.fillRect(cx - 1, py - 18, 2, 2);
    ctx.fillRect(cx + 2, py - 18, 2, 2);
  }
  if (c.carrying) {
    ctx.fillStyle = c.carrying.color;
    ctx.fillRect(cx + 5, py - 6, 8, 7);
    ctx.fillStyle = "#0f172a";
    ctx.fillRect(cx + 6, py - 4, 6, 1);
  } else if (c.state === "canteen" && overrideX === undefined) {
    // Tiny coffee mug in hand while relaxing in Canteen
    ctx.fillStyle = "#f8fafc";
    ctx.fillRect(cx + 6, py - 3, 5, 5);
    ctx.fillStyle = "#92400e";
    ctx.fillRect(cx + 7, py - 2, 3, 2);
  }
  if (sleeping && overrideX === undefined) {
    // Floating Zzz animation for napping / resting bosses
    const drift = ((simTick + c.animFrame) % 36) / 36;
    ctx.fillStyle = `rgba(147, 197, 253, ${(1 - drift * 0.65).toFixed(2)})`;
    ctx.font = "bold 8px monospace";
    ctx.fillText("Zzz", cx + 8, Math.round(py - 10 - drift * 10));
  }

  const label = c.kind === "owner" ? c.name : `${agentName(c)} ${c.projectName}`;
  ctx.font = "bold 8px monospace";
  const lw = Math.max(42, ctx.measureText(label.slice(0, 22)).width + 8);
  ctx.fillStyle = "rgba(15,23,42,0.85)";
  ctx.fillRect(cx - lw / 2, py - 28, lw, 11);
  ctx.fillStyle = c.crown ? "#fde68a" : c.zone === "canteen" ? "#fcd34d" : c.zone === "nap" ? "#93c5fd" : c.online ? "#e2e8f0" : "#94a3b8";
  ctx.textAlign = "center";
  ctx.fillText(label.slice(0, 22), cx, py - 20);
  ctx.textAlign = "left";
}

function drawBubble(ctx: CanvasRenderingContext2D, c: OfficeChar) {
  if (!c.bubble) return;
  const text = c.bubble.text.slice(0, 34);
  ctx.font = "bold 9px sans-serif";
  const tw = Math.max(48, ctx.measureText(text).width + 12);
  const bx = Math.max(6, Math.min(COLS * TILE - tw - 6, Math.round(c.x + TILE / 2 - tw / 2)));
  const by = Math.max(4, Math.round(c.y - 44));
  ctx.fillStyle = c.bubble.tone === "handoff" ? "#fef3c7" : c.bubble.tone === "reply" ? "#d1fae5" : "#f8fafc";
  ctx.strokeStyle = c.bubble.tone === "handoff" ? "#d97706" : c.bubble.tone === "reply" ? "#059669" : "#334155";
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.roundRect(bx, by, tw, 18, 5);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = "#0f172a";
  ctx.fillText(text, bx + 6, by + 12);
}

function drawLoungeFurniture(ctx: CanvasRenderingContext2D) {
  // Coffee bar counter + espresso machine with animated steam (c=2..4, r=17)
  const bx = 2 * TILE, by = 17 * TILE;
  ctx.fillStyle = "#78350f";
  ctx.fillRect(bx + 1, by + 3, 3 * TILE - 2, TILE - 4);
  ctx.fillStyle = "#b45309";
  ctx.fillRect(bx + 2, by + 3, 3 * TILE - 4, 4);
  // Espresso machine
  ctx.fillStyle = "#334155";
  ctx.fillRect(bx + 8, by - 4, 14, 12);
  ctx.fillStyle = "#ef4444";
  ctx.fillRect(bx + 10, by - 2, 4, 3);
  // Animated steam
  const steam = (simTick >> 3) % 3;
  ctx.fillStyle = "rgba(226, 232, 240, 0.55)";
  ctx.fillRect(bx + 13, by - 8 - steam * 2, 2, 3);
  ctx.fillRect(bx + 17, by - 7 - ((steam + 1) % 3) * 2, 2, 3);
  // Water dispenser
  ctx.fillStyle = "#38bdf8";
  ctx.fillRect(bx + 44, by - 4, 10, 9);
  ctx.fillStyle = "#e2e8f0";
  ctx.fillRect(bx + 44, by + 5, 10, 8);

  // Canteen dining tables with lunch trays & coffee mugs
  for (const t of canteenTables) {
    const tx = t.c * TILE, ty = t.r * TILE, tw = t.w * TILE;
    ctx.fillStyle = "#9a3412";
    ctx.fillRect(tx + 2, ty + 4, tw - 4, TILE - 6);
    ctx.fillStyle = "#d97706";
    ctx.fillRect(tx + 3, ty + 4, tw - 6, 4);
    // Lunch tray & cup
    ctx.fillStyle = "#e2e8f0";
    ctx.fillRect(tx + 12, ty + 8, 12, 7);
    ctx.fillStyle = "#22c55e";
    ctx.fillRect(tx + 14, ty + 10, 4, 3);
    ctx.fillStyle = "#f59e0b";
    ctx.fillRect(tx + 19, ty + 10, 3, 3);
    ctx.fillStyle = "#f8fafc";
    ctx.fillRect(tx + tw - 18, ty + 9, 5, 5);
  }

  // Nap beds / recliners with pillows & cozy blankets
  for (const b of napBeds) {
    const nx = b.c * TILE - 6, ny = b.r * TILE - 4;
    ctx.fillStyle = "#312e81";
    ctx.fillRect(nx, ny, TILE + 12, TILE + 8);
    ctx.fillStyle = "#4338ca";
    ctx.fillRect(nx + 2, ny + 8, TILE + 8, TILE - 4);
    // Pillow
    ctx.fillStyle = "#e2e8f0";
    ctx.fillRect(nx + 4, ny + 2, TILE + 4, 6);
  }
}

function renderOffice() {
  const canvas = canvasRef.value;
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const w = canvas.width, h = canvas.height;

  // Top: Executive Floor
  ctx.fillStyle = "#1e293b";
  ctx.fillRect(0, 0, w, 6 * TILE);
  // Middle: Staff & Parallel Batch Floor
  ctx.fillStyle = "#172033";
  ctx.fillRect(0, 6 * TILE, w, 9 * TILE);
  // Bottom Left: Canteen & Coffee Lounge (warm dark tone)
  ctx.fillStyle = "#231f2e";
  ctx.fillRect(0, 15 * TILE, 18 * TILE, h - 15 * TILE);
  // Bottom Right: Nap Room (cozy deep indigo)
  ctx.fillStyle = "#1a1b34";
  ctx.fillRect(18 * TILE, 15 * TILE, w - 18 * TILE, h - 15 * TILE);

  ctx.strokeStyle = "rgba(148,163,184,0.06)";
  ctx.lineWidth = 1;
  for (let c = 0; c <= COLS; c++) { ctx.beginPath(); ctx.moveTo(c * TILE, 0); ctx.lineTo(c * TILE, h); ctx.stroke(); }
  for (let r = 0; r <= ROWS; r++) { ctx.beginPath(); ctx.moveTo(0, r * TILE); ctx.lineTo(w, r * TILE); ctx.stroke(); }

  ctx.fillStyle = "#334155";
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      const isWall = r === 0 || r === ROWS - 1 || c === 0 || c === COLS - 1
        || ((r === 6 || r === 15) && blocked[r]?.[c])
        || (c === 18 && r >= 16 && r < ROWS - 1 && blocked[r]?.[c]);
      if (isWall) {
        ctx.fillRect(c * TILE, r * TILE, TILE, TILE);
        ctx.fillStyle = "#475569";
        ctx.fillRect(c * TILE, r * TILE, TILE, 4);
        ctx.fillStyle = "#334155";
      }
    }
  }

  // Chair throne drop zone highlight (always subtle border, glows gold when dragging a Boss)
  ctx.save();
  ctx.fillStyle = dragChar.value
    ? (overChairZone.value ? "rgba(251, 191, 36, 0.30)" : "rgba(251, 191, 36, 0.14)")
    : "rgba(251, 191, 36, 0.05)";
  ctx.strokeStyle = dragChar.value
    ? (overChairZone.value ? "#fbbf24" : "rgba(251, 191, 36, 0.7)")
    : "rgba(251, 191, 36, 0.28)";
  ctx.lineWidth = dragChar.value ? 2.5 : 1;
  ctx.setLineDash(dragChar.value ? [5, 3] : [3, 3]);
  ctx.strokeRect(CHAIR_ZONE.x1, CHAIR_ZONE.y1, CHAIR_ZONE.x2 - CHAIR_ZONE.x1, CHAIR_ZONE.y2 - CHAIR_ZONE.y1);
  ctx.fillRect(CHAIR_ZONE.x1, CHAIR_ZONE.y1, CHAIR_ZONE.x2 - CHAIR_ZONE.x1, CHAIR_ZONE.y2 - CHAIR_ZONE.y1);
  ctx.restore();

  ctx.fillStyle = "rgba(251, 191, 36, 0.85)";
  ctx.font = "bold 9px monospace";
  ctx.fillText(dragChar.value ? "👑 THA VAO DAY = CHAIR" : "👑 CHAIR ZONE", CHAIR_ZONE.x1 + 6, CHAIR_ZONE.y2 - 6);

  ctx.fillStyle = "rgba(251, 191, 36, 0.8)";
  ctx.font = "bold 10px monospace";
  ctx.fillText("BAN LANH DAO ACTIVE (GEMINI / CHAIR / DU AN DANG CHAY)", 9 * TILE, TILE - 6);
  ctx.fillStyle = "rgba(148, 163, 184, 0.8)";
  ctx.fillText("NHAN VIEN & LO CHAY SONG SONG (CHATGPT / GEMINI CHAT)", 2 * TILE, 8 * TILE - 6);
  ctx.fillStyle = "rgba(252, 211, 77, 0.85)";
  ctx.fillText("☕ CAN TIN & CA PHE (SEP DU AN IT DUNG)", 2 * TILE, 17 * TILE - 8);
  ctx.fillStyle = "rgba(147, 197, 253, 0.85)";
  ctx.fillText("💤 PHONG NGU TRUA (CHAIR / SEP NGHI & OFFLINE)", 20 * TILE, 17 * TILE - 8);

  for (const p of plants) {
    const px = p.c * TILE + 12, py = p.r * TILE + 12;
    ctx.fillStyle = "#9a3412";
    ctx.fillRect(px - 5, py + 2, 10, 7);
    ctx.fillStyle = "#16a34a";
    ctx.beginPath(); ctx.arc(px, py - 2, 8, 0, Math.PI * 2); ctx.fill();
  }
  for (const d of desks) drawDesk(ctx, d);
  drawLoungeFurniture(ctx);

  const sorted = [...chars.value].sort((a, b) => a.y - b.y);
  for (const c of sorted) {
    if (dragChar.value?.id === c.id) {
      ctx.save();
      ctx.globalAlpha = 0.35;
      drawCharacter(ctx, c);
      ctx.restore();
    } else {
      drawCharacter(ctx, c);
    }
  }
  for (const c of sorted) drawBubble(ctx, c);

  // Draw dragged Boss sprite floating under cursor
  if (dragChar.value) {
    drawCharacter(ctx, dragChar.value, dragPos.value.x - TILE / 2, dragPos.value.y - TILE / 2);
  }
}

let timer: number | undefined;
let rafId = 0;

onMounted(() => {
  buildOfficeMap();
  syncRealAgents(props.liveAgents);
  renderOffice();
  timer = window.setInterval(() => {
    if (document.hidden) return;
    stepAnimation();
    rafId = requestAnimationFrame(renderOffice);
  }, 50);
});

watch(() => props.liveAgents, (list) => { syncRealAgents(list); }, { deep: true });

watch(() => props.liveActivity, (list) => {
  syncRealAgents(props.liveAgents);
  if (!list || list.length === 0) return;
  const fresh = list.filter(ev => !seenLiveIds.has(ev.id));
  if (seenLiveIds.size === 0) {
    for (const ev of list) seenLiveIds.add(ev.id);
    if (list[0]) animateRealEvent(list[0]);
    return;
  }
  for (const ev of fresh.reverse()) {
    seenLiveIds.add(ev.id);
    animateRealEvent(ev);
  }
}, { deep: true });

onBeforeUnmount(() => {
  if (timer !== undefined) clearInterval(timer);
  if (rafId) cancelAnimationFrame(rafId);
});
</script>

<style scoped>
.pa-office { display: flex; flex-direction: column; gap: 10px; }
.pa-toolbar { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px; }
.pa-title-wrap { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.pa-title { font-weight: 800; font-size: 0.96rem; color: #f8fafc; }
.pa-badge { font-size: 0.72rem; padding: 2px 8px; border-radius: 999px; background: rgba(59,130,246,0.2); color: #93c5fd; border: 1px solid rgba(59,130,246,0.35); }
.pa-proj-pill { font-family: monospace; font-size: 0.72rem; padding: 2px 7px; border-radius: 999px; background: rgba(16,185,129,0.18); color: #6ee7b7; border: 1px solid rgba(16,185,129,0.4); font-weight: 700; }
.pa-live-dot { display: flex; align-items: center; gap: 6px; font-size: 0.74rem; color: #6ee7b7; }
.dot-pulse { width: 8px; height: 8px; border-radius: 999px; background: #10b981; display: inline-block; box-shadow: 0 0 8px #10b981; }
.pa-stage { position: relative; overflow-x: auto; border-radius: 10px; border: 1px solid rgba(148,163,184,0.28); background: #0f172a; user-select: none; }
.pa-canvas { display: block; width: 100%; max-width: 912px; height: auto; margin: 0 auto; cursor: pointer; image-rendering: pixelated; }
.pa-canvas--dragging { cursor: grabbing; }
.pa-tooltip { position: absolute; pointer-events: none; z-index: 10; min-width: 200px; max-width: 280px; padding: 8px 10px; border-radius: 8px; background: rgba(15,23,42,0.96); border: 1px solid rgba(56,189,248,0.6); box-shadow: 0 8px 24px rgba(0,0,0,0.45); font-size: 0.76rem; color: #f8fafc; }
.pa-tt-head { display: flex; justify-content: space-between; align-items: center; gap: 6px; margin-bottom: 4px; }
.pa-tt-proj { font-family: monospace; font-size: 0.7rem; color: #6ee7b7; font-weight: 700; }
.pa-tt-id { margin-bottom: 3px; word-break: break-all; }
.pa-tt-id code { color: #fde68a; font-size: 0.72rem; }
.pa-tt-task { opacity: 0.8; font-size: 0.72rem; }
.pa-bottom { display: grid; grid-template-columns: 1.25fr 1.15fr; gap: 10px; }
@media (max-width: 820px) { .pa-bottom { grid-template-columns: 1fr; } }
.pa-inspector, .pa-feed { padding: 10px 12px; border-radius: 10px; background: rgba(15,23,42,0.65); border: 1px solid rgba(148,163,184,0.22); }
.pa-inspector--pinned { border-color: rgba(251,191,36,0.5); }
.pa-ins-head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-bottom: 6px; }
.pa-role { font-size: 0.72rem; padding: 1px 7px; border-radius: 999px; background: rgba(245,158,11,0.2); color: #fde68a; font-weight: 700; }
.pa-state { font-size: 0.72rem; padding: 1px 7px; border-radius: 999px; background: rgba(59,130,246,0.2); color: #93c5fd; }
.pa-chatid-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-bottom: 6px; font-size: 0.78rem; }
.pa-chatid-code { padding: 2px 6px; border-radius: 5px; background: rgba(30,41,59,0.9); color: #fde68a; font-size: 0.75rem; word-break: break-all; user-select: all; }
.pa-btn-sm { padding: 3px 8px; border-radius: 6px; border: 1px solid rgba(148,163,184,0.35); background: rgba(51,65,85,0.75); color: #f8fafc; font-size: 0.72rem; cursor: pointer; }
.pa-btn-gold { background: rgba(245,158,11,0.25); border-color: rgba(245,158,11,0.6); color: #fde68a; font-weight: 700; }
.pa-btn-send { background: #2563eb; border-color: #3b82f6; color: #fff; font-weight: 600; padding: 5px 12px; }
.pa-btn-close { margin-left: auto; border: none; background: transparent; color: #94a3b8; font-size: 1rem; line-height: 1; cursor: pointer; padding: 0 4px; }
.pa-btn-close:hover { color: #f8fafc; }
.pa-ins-meta { font-size: 0.78rem; opacity: 0.85; margin-bottom: 8px; }
.pa-chat-box { display: flex; flex-direction: column; gap: 5px; padding-top: 8px; border-top: 1px solid rgba(148,163,184,0.18); }
.pa-chat-row { display: flex; gap: 6px; }
.pa-chat-input { flex: 1; padding: 6px 9px; border-radius: 6px; border: 1px solid rgba(148,163,184,0.35); background: rgba(15,23,42,0.9); color: #f8fafc; font-size: 0.78rem; }
.pa-chat-feedback { font-size: 0.74rem; color: #6ee7b7; }
.pa-hint { font-size: 0.78rem; opacity: 0.78; line-height: 1.45; }
.pa-feed-title { font-size: 0.76rem; font-weight: 700; opacity: 0.85; margin-bottom: 6px; }
.pa-feed-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 5px; max-height: 140px; overflow-y: auto; font-size: 0.75rem; }
.pa-feed-list li { display: flex; gap: 6px; align-items: baseline; }
.pa-ts { font-family: monospace; opacity: 0.55; flex-shrink: 0; }
.pa-ev-proj { font-family: monospace; color: #6ee7b7; font-size: 0.72rem; flex-shrink: 0; }
</style>
