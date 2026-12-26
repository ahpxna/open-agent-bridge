<template>
  <div class="pa-office">
    <div class="pa-toolbar">
      <div class="pa-filter-group">
        <button v-for="f in FILTERS" :key="f.id" class="pa-pill-btn" :aria-pressed="activeFilter === f.id"
                @click="activeFilter = f.id">{{ f.label }}</button>
      </div>
      <div class="pa-controls">
        <select v-model="project" aria-label="Lọc dự án">
          <option value="">Tất cả dự án</option>
          <option v-for="p in props.activeProjects" :key="p" :value="p">{{ p }}</option>
        </select>
        <label><input type="checkbox" v-model="includeOffline" /> Hiện ngoại tuyến</label>
      </div>
    </div>
    <div class="office-grid">
      <div class="pa-stage">
        <canvas ref="canvasRef" class="pa-canvas" aria-label="Bản đồ văn phòng. Chọn nhân viên trong danh sách để xem chi tiết."
          :class="{ 'pa-canvas--dragging': !!dragChar || isPanning }"
          @pointerdown="onCanvasDown" @pointermove="onCanvasMove" @pointerup="onCanvasUp"
          @pointercancel="cancelPointer" @lostpointercapture="cancelPointer" @pointerleave="hoveredChar = null"
          @contextmenu.prevent @wheel.prevent="onCanvasWheel" />
        <div class="map-legend">
          <span><i/>{{ visibleChars.filter(c => c.kind !== 'owner').length }} nhân vật</span>
          <span v-if="groupedCount">{{ groupedCount }} phiên gộp</span>
        </div>
        <div class="map-tools">
          <button title="Thu nhỏ" aria-label="Thu nhỏ" @click="adjustZoom(-0.15)">−</button>
          <button title="Vừa màn hình" @click="resetCamera">{{ Math.round(camZoom / FIT_ZOOM * 100) }}%</button>
          <button title="Phóng to" aria-label="Phóng to" @click="adjustZoom(0.15)">+</button>
        </div>
        <div v-if="hoveredChar && !dragChar && !isPanning" class="pa-tooltip"
             :style="{ left: hoverPos.x + 'px', top: hoverPos.y + 'px' }">
          <strong>{{ agentName(hoveredChar) }}</strong> · {{ hoveredChar.projectName }}
          <div class="pa-tt-zone">{{ zoneLabel(zoneAt(hoveredChar)) }} · {{ presence(hoveredChar) }}</div>
          <div class="pa-tt-task">{{ hoveredChar.currentTask }}</div>
        </div>
        <div class="map-footer">
          <span aria-live="polite">{{ dragChar ? dragHint : 'Giữ và kéo để xếp chỗ · Kéo nền để di chuyển' }}</span>
          <button v-if="pinned.size" @click="resetSeats">Xếp lại chỗ</button>
          <button @click="roaming = !roaming" :aria-pressed="roaming">{{ roaming ? 'Dừng đi dạo' : 'Cho đi dạo' }}</button>
        </div>
      </div>
      <aside class="pa-rail">
        <div v-if="selectedChar" class="pa-inspector">
          <div class="pa-ins-head">
            <strong>{{ agentName(selectedChar) }}</strong>
            <span class="pa-proj-pill">{{ selectedChar.projectName }}</span>
            <span class="pa-role">{{ selectedChar.roleLabel }}</span>
            <span class="pa-state">{{ presence(selectedChar) }}</span>
            <button
              v-if="canSetChair(selectedChar) && selectedChar.roleLabel !== 'CHAIR'"
              class="pa-btn-sm pa-btn-gold"
              title="Đặt agent này làm Chair"
              @click="requestChair(selectedChar)"
              :disabled="props.chairSending"
            >
              👑 Đặt làm Chair
            </button>
            <button class="pa-btn-close" aria-label="Bỏ chọn" title="Bỏ chọn" @click="selectedId = ''; chatPrompt = ''">×</button>
          </div>
          <div class="pa-chatid-row">
            <span>Chat ID:</span>
            <code class="pa-chatid-code">{{ selectedChar.chatId }}</code>
            <button class="pa-btn-sm" @click="copyChatId(selectedChar.chatId)">
              {{ copiedId === selectedChar.chatId ? "Đã chép!" : "Chép ID" }}
            </button>
          </div>
          <div class="pa-ins-meta">{{ selectedChar.currentTask }}</div>
          <div v-if="selectedChar.kind !== 'owner' && !verifiedEndpoint(selectedChar)" class="pa-hint">Chưa xác minh được phiên nhận lệnh.</div>
          <div v-if="props.chairFeedback" class="pa-hint">{{ props.chairFeedback }}</div>


          <div v-if="selectedChar.kind !== 'owner' && selectedChar.provider !== 'gemini'" class="pa-chat-box">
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
          <div v-if="selectedChar.provider === 'gemini'" class="pa-hint">Gửi việc qua Gemini Task.</div>
          <button class="pa-btn-sm" v-if="pinned.has(selectedChar.id)" @click="releaseSeat(selectedChar)">Bỏ ghim vị trí</button>
        </div>
        <div v-else class="roster">
          <div class="rail-heading">
            <h3>Nhân sự</h3>
            <button v-if="groupedCount || showSessions" @click="showSessions = !showSessions">
              {{ showSessions ? 'Thu gọn' : 'Xem ' + sessions.filter(matchesFilter).length + ' phiên' }}
            </button>
          </div>
          <input v-if="showSessions" v-model="query" type="search" placeholder="Tìm tên, dự án, ID…" aria-label="Tìm phiên">
          <div class="people">
            <button v-for="person in rosterList" :key="person.id" class="person" @click="choose(person)">
              <span class="avatar" :style="{'--shirt': shirtFor(person)}"><i/></span>
              <span class="who"><b>{{ agentName(person) }}</b><small>{{ person.projectName }} · {{ person.chatId.slice(-8) }}</small></span>
              <span class="presence" :class="{ online: person.online && !person.resting, busy: person.busy }">{{ presence(person) }}</span>
            </button>
            <p v-if="!rosterList.length" class="pa-hint">{{ includeOffline || query ? 'Không tìm thấy phiên phù hợp.' : 'Chưa có phiên trực tuyến. Bật “Hiện ngoại tuyến” để xem các phiên đã lưu.' }}</p>
          </div>
        </div>
        <div class="pa-feed">
          <div class="rail-heading"><h3>Hoạt động</h3></div>
          <p v-if="!feed.length" class="pa-hint">Chưa có hoạt động trong dự án này.</p>
          <ul v-else class="pa-feed-list">
            <li v-for="ev in feed" :key="ev.id">
              <div><b>{{ shortActor(ev.from) }}<template v-if="ev.to !== 'unknown'"> → {{ shortActor(ev.to) }}</template></b>
                <time>{{ ev.ts }}</time></div>
              <p>{{ ev.projectName }} · {{ ev.text }}</p>
            </li>
          </ul>
        </div>
      </aside>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";

import {
  BOSS_SLOTS, CANTEEN_SLOTS, CANTEEN_TABLES, CHAIR_GRID, COLS, NAP_BEDS, PLANTS, ROWS, STAFF_SLOTS,
  nearestFloor, walkingPath, officeRoster, type BossRole, type CodexTwin, type LiveOfficeAgent, type LiveOfficeEvent, type TilePt,
} from "./office";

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
  codexHome?: string;
}

const emit = defineEmits<{
  (e: "set-chair", payload: ExactEndpoint & { role: BossRole; bossRole: BossRole; id: string; project: string }): void;
  (e: "chat-agent", payload: ExactEndpoint & { provider: string; chatId: string; prompt: string }): void;
}>();

// Ultra-Spacious 3D Isometric Campus Canvas + Perimeter Garden Promenade
const CANVAS_W = 1200;
const CANVAS_H = 720;
const ISO_W = 34;
const ISO_H = 17;
const FIT_ZOOM = 0.82;
const MIN_ZOOM = 0.6;
const MAX_ZOOM = 3.2;

const FILTERS = [
  { id: "all", label: "Tất cả" },
  { id: "gemini", label: "Gemini" },
  { id: "codex", label: "Codex" },
  { id: "claude", label: "Claude" },
  { id: "staff", label: "Nhân viên" },
] as const;
type FilterId = typeof FILTERS[number]["id"];

type CharState = "idle" | "walk" | "type" | "handoff" | "talk" | "rest" | "canteen" | "nap";
type OfficeZone = "office" | "canteen" | "nap";


interface OfficeChar extends LiveOfficeAgent {
  shirt: string;
  hair: string;
  skin: string;
  crown: boolean;
  fixed: boolean;
  zone: OfficeZone;
  home: TilePt;
  c: number;
  r: number;
  state: CharState;
  path: TilePt[];
  animFrame: number;
  carrying?: { color: string };
  bubble?: { text: string; ttl: number; tone?: "normal" | "handoff" | "reply" };
  pendingMode?: "handoff" | "talk" | "return" | "stroll";
  pendingMsg?: string;
  waitTicks: number;
  screenX: number;
  screenY: number;
  labelRect?: { x: number; y: number; w: number; h: number };
}

const canvasRef = ref<HTMLCanvasElement | null>(null);
const chars = shallowRef<OfficeChar[]>([]);
const selectedId = ref<string>("");
const hoveredChar = shallowRef<OfficeChar | null>(null);
const hoverPos = ref({ x: 0, y: 0 });
const copiedId = ref("");
const chatPrompt = ref("");
const activeFilter = ref<FilterId>("all");
const includeOffline = ref(false);
const showSessions = ref(false);
const query = ref("");
const project = ref("");
const roaming = ref(!window.matchMedia("(prefers-reduced-motion: reduce)").matches);
const feed = computed(() => props.liveActivity.filter(e => !project.value || project.value === e.projectName).slice(0, 25));
const roster = computed(() => officeRoster(props.liveAgents, project.value, includeOffline.value, selectedId.value,
  feed.value.flatMap(e => [e.from, e.to])));
const sessions = computed(() => roster.value.sessions.filter(a => a.kind !== "owner"));

function matchesFilter(a: LiveOfficeAgent) {
  return a.kind === "owner" || activeFilter.value === "all" ||
    (activeFilter.value === "staff" ? a.kind === "staff" : a.provider === activeFilter.value);
}
const groupedCount = computed(() => sessions.value.filter(matchesFilter).length -
  visibleChars.value.filter(a => a.kind !== "owner").length);
const rosterList = computed(() => {
  const search = showSessions.value ? query.value.trim().toLowerCase() : "";
  return (showSessions.value ? sessions.value : visibleChars.value).filter(a => a.kind !== "owner" &&
    matchesFilter(a) && [agentName(a), a.projectName, a.chatId].some(t => t.toLowerCase().includes(search)));
});

function presence(a: LiveOfficeAgent) {
  if (a.busy) return "Đang làm";
  if (a.resting) return "Đang nghỉ";
  if (!a.online) return a.assigned ? "Đã phân công" : "Ngoại tuyến";
  return "Sẵn sàng";
}

function choose(a: LiveOfficeAgent) {
  if (selectedId.value !== a.id) chatPrompt.value = "";
  selectedId.value = a.id;
}

// Store only opaque office IDs and floor positions, never chat contents.
const seatKey = "oab.company.seats.v1";
const pinned = ref(new Map<string, TilePt>());
try {
  for (const [id, pos] of JSON.parse(localStorage.getItem(seatKey) ?? "[]")) {
    const spot = pos && nearestFloor(pos);
    if (spot && typeof id === "string") pinned.value.set(id, spot);
  }
} catch { /* Storage is optional. */ }
function saveSeats() {
  try { localStorage.setItem(seatKey, JSON.stringify([...pinned.value].slice(-500))); }
  catch { /* Keep the position for this tab. */ }
}
function releaseSeat(c: OfficeChar) {
  pinned.value.delete(c.id);
  saveSeats();
  syncRealAgents();
}
function resetSeats() {
  pinned.value.clear();
  saveSeats();
  syncRealAgents();
}

// Interactive 3D Camera (pan + zoom)
const camZoom = ref(FIT_ZOOM);
const camPan = ref({ x: 0, y: 0 });
const isPanning = ref(false);
const panStart = ref({ x: 0, y: 0, panX: 0, panY: 0 });

let pointerId: number | null = null;
let holdTimer: number | undefined;
const dropSpot = ref<TilePt>();
const dragHint = computed(() => !dropSpot.value ? "Thả trong sàn để xếp chỗ" :
  overChairZone.value ? "Thả để chọn ghế chủ trì" : "Thả để ghim vị trí");
const dragCandidate = shallowRef<OfficeChar | null>(null);
const dragChar = shallowRef<OfficeChar | null>(null);
const dragStart = ref({ x: 0, y: 0 });
const dragPos = ref({ x: 0, y: 0 });
const overChairZone = ref(false);

const visibleChars = computed(() => chars.value.filter(matchesFilter));
const selectedChar = computed(() => chars.value.find(c => c.id === selectedId.value));

// Projection helpers: Grid (c, r, z) <-> Canvas Screen (x, y)
function isoOrigin() {
  return {
    ox: CANVAS_W / 2 - (COLS - ROWS) * ISO_W / 4 * camZoom.value + camPan.value.x,
    oy: CANVAS_H / 2 - (COLS + ROWS) * ISO_H / 4 * camZoom.value + camPan.value.y,
  };
}

function clampPan(px: number, py: number, z = camZoom.value): { x: number; y: number } {
  const maxX = Math.round(520 * z);
  const maxY = Math.round(420 * z);
  return {
    x: Math.max(-maxX, Math.min(maxX, px)),
    y: Math.max(-maxY, Math.min(maxY, py)),
  };
}

function toIso(c: number, r: number, z = 0): { x: number; y: number } {
  const { ox, oy } = isoOrigin();
  const zScale = camZoom.value;
  return {
    x: ox + (c - r) * (ISO_W / 2) * zScale,
    y: oy + ((c + r) * (ISO_H / 2) - z) * zScale,
  };
}

function screenToGrid(mx: number, my: number): TilePt {
  const { ox, oy } = isoOrigin();
  const zScale = camZoom.value;
  const dx = (mx - ox) / ((ISO_W / 2) * zScale);
  const dy = (my - oy) / ((ISO_H / 2) * zScale);
  return { c: (dx + dy) / 2, r: (dy - dx) / 2 };
}

function adjustZoom(delta: number, x = CANVAS_W / 2, y = CANVAS_H / 2) {
  const tile = screenToGrid(x, y);
  camZoom.value = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Number((camZoom.value + delta).toFixed(2))));
  const point = toIso(tile.c, tile.r);
  camPan.value = clampPan(camPan.value.x + x - point.x, camPan.value.y + y - point.y);
}

function resetCamera() {
  camZoom.value = FIT_ZOOM;
  camPan.value = { x: 0, y: 0 };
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
  if (a.kind === "owner" || a.roleLabel === "Unresolved" || (a.kind === "boss" && !a.sessionId) || !validEndpointPart(a.id) ||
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
    ...(bossRole && a.provider === "codex" ? { codexTwin: a.codexTwin, codexHome: a.codexHome } : {}),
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
  return role === "codex-cli" ? "Codex CLI" : role === "codex" ? "Codex Desktop" : "Codex (chưa xác minh)";
}

function shirtFor(a: LiveOfficeAgent): string {
  if (a.provider === "codex") {
    const role = canonicalRole(a);
    return role === "codex-cli" ? "#ea580c" : role === "codex" ? "#7c3aed" : "#64748b";
  }
  if (a.provider === "owner") return "#0f172a";
  if (a.provider === "gemini") return "#2563eb";
  if (a.provider === "claude") return "#059669";
  if (a.provider === "chatgpt") return "#10b981";
  return "#0ea5e9";
}

function zoneAt(p: TilePt): OfficeZone {
  return p.r <= 20 ? "office" : p.c <= 21 ? "canteen" : "nap";
}
function homeState(a: LiveOfficeAgent, zone: OfficeZone): CharState {
  if (a.busy) return "type";
  if (a.resting || (!a.online && !a.assigned)) return zone === "nap" ? "nap" : "rest";
  return zone === "canteen" ? "canteen" : "idle";
}

function syncRealAgents() {
  const previous = new Map(chars.value.map(c => [c.id, c]));
  const next: OfficeChar[] = [];
  // Plan the floor separately from session selection. Every hidden session can
  // be brought onto the floor without mutating the registry or its bindings.
  const reps = roster.value.representatives;
  const people = [
    ...reps.filter(a => a.kind === "owner"),
    ...reps.filter(a => a.kind === "boss" && a.busy),
    ...reps.filter(a => a.kind === "boss" && !a.busy),
    ...[...reps.filter(a => a.kind === "staff" && a.busy), ...reps.filter(a => a.kind === "staff" && !a.busy)]
      .slice(0, STAFF_SLOTS.length),
  ];
  const taken: TilePt[] = [];
  const reserved = new Map<string, TilePt>();
  for (const a of people) {
    const saved = pinned.value.get(a.id);
    const fixed = saved && nearestFloor(saved, taken);
    if (fixed) {
      reserved.set(a.id, fixed);
      taken.push(fixed);
    }
  }
  const priority = (a: LiveOfficeAgent) => (reserved.has(a.id) ? 0 : a.busy ? 1 : previous.has(a.id) ? 2 : 3);
  const resting = (a: LiveOfficeAgent) => !a.busy && (a.resting || (!a.online && !a.assigned));
  for (const a of [...people].sort((a, b) => priority(a) - priority(b))) {
    const old = previous.get(a.id);
    const prev = old && sameBinding(old, a) ? old : undefined;
    const seats = a.kind === "owner" ? [{c: 4, r: 4}]
      : a.kind === "boss" ? BOSS_SLOTS : STAFF_SLOTS;
    let home = reserved.get(a.id);
    if (!home) {
      const options = a.busy ? [
        ...(prev && prev.busy && !prev.fixed && zoneAt(prev.home) === "office" ? [prev.home] : []),
        ...seats, ...STAFF_SLOTS, ...BOSS_SLOTS, ...CANTEEN_SLOTS,
      ] : [
        ...(prev && resting(prev) === resting(a) && !prev.fixed ? [prev.home] : []),
        ...(resting(a) ? NAP_BEDS : []), ...seats, ...CANTEEN_SLOTS, ...STAFF_SLOTS,
      ];
      home = options.find(p => !taken.some(q => Math.hypot(q.c - p.c, q.r - p.r) < 1.5));
      if (!home) home = nearestFloor({ c: 18, r: 16 }, taken);
      if (!home) continue;
      taken.push(home);
    }
    const zone = zoneAt(home);
    const fixed = reserved.has(a.id);
    const appearance = {shirt: shirtFor(a), crown: a.kind === "owner" || a.roleLabel === "CHAIR", zone, home, fixed};
    if (prev) {
      const moved = prev.home.c !== home.c || prev.home.r !== home.r;
      const interrupt = prev.pendingMode === "stroll" && (a.busy || resting(a));
      if (moved || interrupt) {
        prev.path = walkingPath(prev, home);
        prev.pendingMode = prev.path.length ? "return" : undefined;
        prev.carrying = undefined;
        prev.state = "walk";
        if (!prev.path.length) Object.assign(prev, home);
      }
      if (!prev.pendingMode) prev.state = homeState(a, zone);
      next.push({...prev, ...a, ...appearance});
    } else {
      const point = toIso(home.c, home.r);
      next.push({
        ...a, ...appearance, ...home, hair: a.kind === "staff" ? "#4f332b" : "#171a30",
        skin: a.kind === "owner" ? "#fed7aa" : "#ffcb95",
        state: homeState(a, zone), path: [], animFrame: next.length * 3, waitTicks: 0,
        screenX: point.x, screenY: point.y,
      });
    }
  }

  const current = (old: OfficeChar | null | undefined) => old && next.find(c => sameBinding(c, old));
  const selected = next.find(c => c.id === selectedId.value && matchesFilter(c));
  const before = previous.get(selectedId.value);
  if (selectedId.value && (!selected || (before && !sameBinding(selected, before)))) {
    selectedId.value = "";
    chatPrompt.value = "";
  }
  hoveredChar.value = current(hoveredChar.value) ?? null;
  if (dragCandidate.value) {
    const updated = current(dragCandidate.value);
    if (!updated || !matchesFilter(updated)) cancelPointer();
    else {
      dragCandidate.value = updated;
      if (dragChar.value) dragChar.value = updated;
    }
  }
  chars.value = next.sort((a,b) => a.id.localeCompare(b.id));
}

const seenLiveIds = new Set<string>();

function resolveChar(id: string): OfficeChar | undefined {
  const matches = chars.value.filter(c => c.id === id);
  if (matches.length !== 1) return undefined;
  const exact = matches[0]!;
  return exact.kind === "owner" || verifiedEndpoint(exact) ? exact : undefined;
}

function animateRealEvent(ev: LiveOfficeEvent) {
  const from = resolveChar(ev.from);
  const to = resolveChar(ev.to);
  if (!from || !to || !matchesFilter(from) || !matchesFilter(to) || from.id === to.id || from.resting || !(from.online || from.assigned || from.busy) ||
      dragCandidate.value?.id === from.id) return;
  from.bubble = { text: "→ " + agentName(to), ttl: 80, tone: "handoff" };
  if (from.fixed) return;
  const path = walkingPath(from, {c: to.c, r: Math.min(ROWS - 1, to.r + 1)});
  if (!path.length) return;
  from.path = path;
  from.state = ev.kind === "handoff" ? "handoff" : "walk";
  from.pendingMode = ev.kind;
  from.pendingMsg = `${ev.projectName} ${ev.text}`;
  from.carrying = ev.kind === "handoff" ? { color: "#fbbf24" } : undefined;
}

function shortActor(id: string): string {
  const found = props.liveAgents.find(a => a.id === id);
  return found ? agentName(found) : "Bridge";
}

function zoneLabel(z: OfficeZone): string {
  return z === "office" ? "Văn phòng" : z === "canteen" ? "Căn tin" : "Phòng nghỉ";
}

function canvasCoords(ev: MouseEvent): { mx: number; my: number } | null {
  const canvas = canvasRef.value;
  if (!canvas) return null;
  const rect = canvas.getBoundingClientRect();
  return {
    mx: ((ev.clientX - rect.left) / rect.width) * CANVAS_W,
    my: ((ev.clientY - rect.top) / rect.height) * CANVAS_H,
  };
}

function hitTestChar(ev: MouseEvent): OfficeChar | null {
  const pt = canvasCoords(ev);
  if (!pt) return null;
  // Labels are painted over the characters.
  const sortedByDepth = [...visibleChars.value].sort((a, b) => (b.c + b.r) - (a.c + a.r));
  for (const c of sortedByDepth) {
    const lr = c.labelRect;
    if (lr && pt.mx >= lr.x && pt.mx <= lr.x + lr.w && pt.my >= lr.y && pt.my <= lr.y + lr.h) {
      return c;
    }
  }
  // 2. Check character bodies in reverse render order (front-most wins)
  let best: OfficeChar | null = null;
  const scale = Math.max(1.36, camZoom.value * 1.48);
  let bestDist = 14 * scale;
  for (const c of sortedByDepth) {
    const d = Math.min(
      Math.hypot(pt.mx - c.screenX, pt.my - (c.screenY - 8 * scale)),
      Math.hypot(pt.mx - c.screenX, pt.my - (c.screenY - 21 * scale)),
    );
    if (d < bestDist) {
      bestDist = d;
      best = c;
    }
  }
  return best;
}

function isInChairZone(mx: number, my: number): boolean {
  const g = screenToGrid(mx, my);
  return g.c >= CHAIR_GRID.c1 - 0.5 && g.c <= CHAIR_GRID.c2 + 0.5 && g.r >= CHAIR_GRID.r1 - 0.5 && g.r <= CHAIR_GRID.r2 + 0.5;
}

function beginDrag() {
  if (!dragCandidate.value) return;
  hoveredChar.value = null;
  dragChar.value = dragCandidate.value;
}

function onCanvasDown(ev: PointerEvent) {
  const pt = canvasCoords(ev);
  if (pointerId !== null || ev.button !== 0 || !pt) return;
  pointerId = ev.pointerId;
  canvasRef.value?.setPointerCapture(pointerId);
  const found = hitTestChar(ev);
  hoveredChar.value = null;
  if (found) {
    choose(found);
    dragCandidate.value = found;
    dragStart.value = { x: pt.mx, y: pt.my };
    dragPos.value = { ...dragStart.value };
    holdTimer = window.setTimeout(beginDrag, 260);
    return;
  }
  isPanning.value = true;
  panStart.value = { x: pt.mx, y: pt.my, panX: camPan.value.x, panY: camPan.value.y };
}

function updateDrop(mx: number, my: number) {
  const c = dragChar.value;
  if (!c) return;
  dragPos.value = {x: mx, y: my};
  const occupied = chars.value.filter(a => a.id !== c.id).map(a => a.home);
  dropSpot.value = mx < 0 || mx > CANVAS_W || my < 0 || my > CANVAS_H ? undefined :
    nearestFloor(screenToGrid(mx, my), occupied);
  overChairZone.value = !!dropSpot.value && isInChairZone(mx, my) && canSetChair(c)
    && c.roleLabel !== "CHAIR" && !props.chairSending;
}

function onCanvasMove(ev: PointerEvent) {
  if (pointerId !== null && pointerId !== ev.pointerId) return;
  const pt = canvasCoords(ev);
  if (!pt) return;
  if (isPanning.value) {
    camPan.value = clampPan(panStart.value.panX + pt.mx - panStart.value.x,
      panStart.value.panY + pt.my - panStart.value.y);
    return;
  }
  if (dragCandidate.value) {
    if (Math.hypot(pt.mx - dragStart.value.x, pt.my - dragStart.value.y) >= 6) beginDrag();
    updateDrop(pt.mx, pt.my);
    return;
  }
  if (ev.pointerType === "touch") return;
  hoveredChar.value = hitTestChar(ev);
  if (hoveredChar.value && canvasRef.value) {
    const rect = canvasRef.value.getBoundingClientRect();
    hoverPos.value = {
      x: Math.max(6, Math.min(rect.width - 265, ev.clientX - rect.left + 18)),
      y: Math.max(6, Math.min(rect.height - 136, ev.clientY - rect.top - 94)),
    };
  }
}

function onCanvasUp(ev: PointerEvent) {
  if (pointerId !== ev.pointerId) return;
  const pt = canvasCoords(ev);
  const c = dragChar.value;
  if (c && pt && Math.hypot(pt.mx - dragStart.value.x, pt.my - dragStart.value.y) >= 6) {
    updateDrop(pt.mx, pt.my);
    const spot = dropSpot.value;
    if (spot) {
      if (overChairZone.value) {
        if (window.confirm("Đặt " + agentName(c) + " làm chủ trì cho " + c.projectName + "?")) requestChair(c);
      } else {
        pinned.value.set(c.id, spot);
        saveSeats();
        Object.assign(c, spot, {home: spot, zone: zoneAt(spot), fixed: true, path: [],
          state: homeState(c, zoneAt(spot)), pendingMode: undefined, bubble: undefined, carrying: undefined});
      }
    }
  }
  cancelPointer();
}

function cancelPointer(ev?: PointerEvent) {
  if (ev && ev.pointerId !== pointerId) return;
  clearTimeout(holdTimer);
  if (pointerId !== null && canvasRef.value?.hasPointerCapture(pointerId)) canvasRef.value.releasePointerCapture(pointerId);
  pointerId = null;
  dragCandidate.value = null;
  dragChar.value = null;
  dropSpot.value = undefined;
  overChairZone.value = false;
  isPanning.value = false;
}

function onCanvasWheel(ev: WheelEvent) {
  const pt = canvasCoords(ev);
  if (pt && pointerId === null) adjustZoom(ev.deltaY < 0 ? 0.12 : -0.12, pt.mx, pt.my);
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
}

async function copyChatId(id: string) {
  try {
    await navigator.clipboard.writeText(id);
    copiedId.value = id;
    window.setTimeout(() => { if (copiedId.value === id) copiedId.value = ""; }, 1800);
  } catch {}
}

let simTick = 0;
let walker = 0;
const destinations: TilePt[] = [
  {c: 17, r: 15}, {c: 4, r: 24}, {c: 27, r: 8}, {c: 19, r: 31},
  {c: 34, r: 26}, {c: 8, r: 17}, {c: 37, r: 9}, {c: 16, r: 23},
];

function startStroll() {
  const idle = visibleChars.value.filter(c => (c.online || c.assigned) && !c.resting &&
    !c.busy && !c.fixed && c !== dragCandidate.value && c !== hoveredChar.value);
  const workers = idle.filter(c => c.kind !== "owner");
  const pool = workers.length ? workers : idle;
  if (!pool.length || pool.filter(c => c.pendingMode).length >= Math.ceil(pool.length / 3)) return;
  const free = pool.filter(c => !c.pendingMode);
  const c = free[walker++ % free.length];
  const destination = destinations[(walker + Math.floor(simTick / 100)) % destinations.length];
  c.path = walkingPath(c, destination);
  if (!c.path.length) return;
  c.pendingMode = "stroll";
  c.state = "walk";
}

function stepAnimation() {
  simTick++;
  if (roaming.value && (simTick === 10 || simTick % 65 === 0)) startStroll();
  for (const c of chars.value) {
    if (c === dragCandidate.value || (c === hoveredChar.value && c.pendingMode === "stroll")) continue;
    c.animFrame++;
    if (c.bubble && --c.bubble.ttl <= 0) c.bubble = undefined;
    if (c.pendingMode === "stroll" && !roaming.value) {
      c.pendingMode = "return";
      c.path = walkingPath(c, c.home);
      c.waitTicks = 0;
    }
    if (!c.path.length && c.pendingMode === "return" && --c.waitTicks <= 0) {
      c.path = walkingPath(c, c.home);
      c.state = "walk";
      if (!c.path.length) {
        c.pendingMode = undefined;
        c.state = homeState(c, c.zone);
      }
    }
    if (!c.path.length) continue;
    const next = c.path[0];
    const dc = next.c - c.c, dr = next.r - c.r;
    const dist = Math.hypot(dc, dr);
    const speed = c.pendingMode === "stroll" ? 0.15 : 0.21;
    if (dist > speed) {
      c.c += dc * speed / dist;
      c.r += dr * speed / dist;
      continue;
    }
    c.c = next.c;
    c.r = next.r;
    c.path.shift();
    if (c.path.length) continue;
    if (c.pendingMode === "return") {
      c.pendingMode = undefined;
      c.state = homeState(c, c.zone);
      c.c = c.home.c;
      c.r = c.home.r;
    } else {
      if (c.pendingMode === "stroll") {
        c.state = zoneAt(c) === "canteen" ? "canteen" : "idle";
      } else {
        c.state = "talk";
        c.carrying = undefined;
        c.bubble = { text: c.pendingMsg ?? "Hoạt động Bridge", ttl: 80, tone: "handoff" };
      }
      c.pendingMode = "return";
      c.waitTicks = 45;
    }
  }
}

// ── 3D Isometric Primitives ───────────────────────────────────────────────────

function drawIsoQuad(
  ctx: CanvasRenderingContext2D,
  c1: number, r1: number, c2: number, r2: number, z: number,
  fill: string, stroke?: string, lineWidth = 1,
) {
  const p1 = toIso(c1, r1, z);
  const p2 = toIso(c2, r1, z);
  const p3 = toIso(c2, r2, z);
  const p4 = toIso(c1, r2, z);
  ctx.beginPath();
  ctx.moveTo(p1.x, p1.y);
  ctx.lineTo(p2.x, p2.y);
  ctx.lineTo(p3.x, p3.y);
  ctx.lineTo(p4.x, p4.y);
  ctx.closePath();
  ctx.fillStyle = fill;
  ctx.fill();
  if (stroke) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = lineWidth;
    ctx.stroke();
  }
}

function drawIsoBox(
  ctx: CanvasRenderingContext2D,
  c: number, r: number, w: number, d: number, h: number, z: number,
  topCol: string, leftCol: string, rightCol: string,
) {
  const t1 = toIso(c, r, z + h);
  const t2 = toIso(c + w, r, z + h);
  const t3 = toIso(c + w, r + d, z + h);
  const t4 = toIso(c, r + d, z + h);
  const b2 = toIso(c + w, r, z);
  const b3 = toIso(c + w, r + d, z);
  const b4 = toIso(c, r + d, z);

  // Left-front face (r + d)
  ctx.beginPath();
  ctx.moveTo(t4.x, t4.y); ctx.lineTo(t3.x, t3.y); ctx.lineTo(b3.x, b3.y); ctx.lineTo(b4.x, b4.y);
  ctx.closePath();
  ctx.fillStyle = leftCol;
  ctx.fill();

  // Right-front face (c + w)
  ctx.beginPath();
  ctx.moveTo(t3.x, t3.y); ctx.lineTo(t2.x, t2.y); ctx.lineTo(b2.x, b2.y); ctx.lineTo(b3.x, b3.y);
  ctx.closePath();
  ctx.fillStyle = rightCol;
  ctx.fill();

  // Top face
  ctx.beginPath();
  ctx.moveTo(t1.x, t1.y); ctx.lineTo(t2.x, t2.y); ctx.lineTo(t3.x, t3.y); ctx.lineTo(t4.x, t4.y);
  ctx.closePath();
  ctx.fillStyle = topCol;
  ctx.fill();
}

function draw3DDesk(ctx: CanvasRenderingContext2D, c: number, r: number, w = 2.0, accent = "#38bdf8") {
  drawIsoQuad(ctx, c-w/2, r-1, c+w/2+.35, r+.28, 0, "#17213c50");
  for (const edge of [-1, 1]) {
    drawIsoBox(ctx, c + edge * (w/2 - .32), r - 1.25, .18, 1, 11, 0, "#495775", "#2c3754", "#1a263f");
  }
  drawIsoBox(ctx, c - w/2, r - 1.5, w, 1.26, 3, 11, "#f4bd88", "#b27957", "#98513f");
  drawIsoBox(ctx, c - .18, r - 1.1, .45, .35, 3, 14, "#465977", "#26324b", "#11192e");
  drawIsoBox(ctx, c - .62, r - 1.24, 1.24, .17, 14, 17, "#5f7493", "#182034", "#0c1630");
  drawIsoBox(ctx, c - .54, r - 1.06, 1.06, .02, 10, 19, accent, accent, "#134065");
  drawIsoBox(ctx, c - .38, r - .61, .85, .28, 1, 14, "#536783", "#28374d", "#11192e");
  drawIsoBox(ctx, c + .76, r - .91, .25, .29, 5, 14, "#85512d", "#f5f1ec", "#d4dde9");
}

function draw3DCanteenTable(ctx: CanvasRenderingContext2D, c: number, r: number) {
  for (const dc of [-2, 1.2]) {
    drawIsoBox(ctx, c + dc, r - .34, .82, .88, 8, 0, "#e88a4d", "#af4c33", "#ce683a");
    drawIsoBox(ctx, c + dc, r - .34, .82, .15, 10, 8, "#ffbd71", "#d95932", "#af4c33");
  }
  drawIsoBox(ctx, c - .32, r - .28, .64, .56, 10, 0, "#ffd184", "#914d3b", "#79362c");
  drawIsoBox(ctx, c - 1.2, r - .78, 2.4, 1.52, 4, 10, "#ffdb96", "#bc7654", "#9c5037");
  drawIsoBox(ctx, c - .65, r - .35, .7, .6, 1, 14, "#ffffff","#f6f4e9","#cbd5e1");
  drawIsoBox(ctx, c - .45, r - .26, .42, .4, 3, 15, "#e88547","#ba5834","#ac3941");
  drawIsoBox(ctx, c + .45, r - .25, .32, .32, 5, 14, "#70382d", "#fff8f5", "#b8dce3");
}

function draw3DNapBed(ctx: CanvasRenderingContext2D, c: number, r: number) {
  drawIsoQuad(ctx, c-1.5, r-.6, c+2, r+1.35, 0, "#252b4e65");
  drawIsoBox(ctx, c - 1.65, r - .96, 3.3, 1.92, 8, 0, "#9e9be6", "#5655a0", "#343e82");
  drawIsoBox(ctx, c - 1.65, r - .96, .25, 1.92, 17, 0, "#c2b2fb", "#7773c8", "#525292");
  drawIsoBox(ctx, c - 1.38, r - .89, 2.95, 1.78, 4, 8, "#efedff", "#bbbae7", "#a59edc");
  drawIsoBox(ctx, c - .33, r - .93, 1.97, 1.86, 5, 9, "#8289f9", "#5557c1", "#4546a1");
  drawIsoBox(ctx, c - .32, r - .94, .28, 1.88, 5, 10, "#b6baff", "#a5aef8", "#4546a1");
  drawIsoBox(ctx, c - 1.26, r - .64, .68, 1.28, 4, 12, "#fffefa", "#dbdaf7", "#c0bde4");
}

function draw3DCoffeeBar(ctx: CanvasRenderingContext2D) {
  // Espresso counter in Canteen (c=1.8..4.8, r=21.2..22.3)
  drawIsoBox(ctx, 1.8, 21.2, 3.0, 1.1, 12, 0, "#b45309", "#78350f", "#5c2708");
  // Espresso machine
  drawIsoBox(ctx, 2.2, 21.35, 0.9, 0.7, 8, 12, "#475569", "#1e293b", "#334155");
  // Steam puffs
  const st = (simTick >> 3) % 3;
  const sp = toIso(2.65, 21.65, 22 + st * 3);
  ctx.fillStyle = "rgba(226, 232, 240, 0.6)";
  ctx.beginPath();
  ctx.arc(sp.x, sp.y, 2.5 * camZoom.value, 0, Math.PI * 2);
  ctx.fill();
  // Water cooler
  drawIsoBox(ctx, 3.8, 21.4, 0.6, 0.6, 9, 12, "#38bdf8", "#0284c7", "#0369a1");
}

function draw3DPlant(ctx: CanvasRenderingContext2D, p: TilePt) {
  const outside = p.c < 0 || p.c > COLS || p.r > ROWS;
  const z = outside ? -8 : 0;
  const size = outside ? 1.15 : .76;
  drawIsoQuad(ctx, p.c - .4, p.r - .4, p.c + size, p.r + size, z, "#14294755");
  drawIsoBox(ctx, p.c-.42, p.r-.42, .84, .84, 10, z, "#78463c", "#da7954", "#ac5743");
  drawIsoBox(ctx, p.c-.47, p.r-.47, .94, .94, 3, z+8, "#ffe7bc", "#ffb176", "#e78d5d");
  drawIsoBox(ctx, p.c-.12, p.r-.12, .24, .24, 12, z+10, "#916543", "#82412a", "#643829");
  drawIsoBox(ctx, p.c-size, p.r-size, size*2, size*2, size*13, z+16, "#55d99a", "#129679", "#0c6a63");
  drawIsoBox(ctx, p.c-size*.65, p.r-size*.65, size*1.3, size*1.3, size*10, z+16+size*12, "#9ee778", "#40bd79", "#299868");
}

function draw3DCharacter(ctx: CanvasRenderingContext2D, c: OfficeChar, overrideScreen?: { x: number; y: number }) {
  const s = Math.max(1.36, camZoom.value * 1.48);
  const pt = overrideScreen ?? toIso(c.c, c.r, c.state === "nap" ? 14 : 0);
  if (!overrideScreen) {
    c.screenX = pt.x;
    c.screenY = pt.y;
  }
  const walking = c.path.length > 0 && !overrideScreen;
  const typing = c.state === "type" && !overrideScreen;
  const sleeping = !walking && (c.resting || c.state === "nap");
  const bob = typing ? Math.sin(c.animFrame * 0.4) * 1.4 * s : walking ? Math.abs(Math.sin(c.animFrame * 0.35)) * -3 * s : 0;

  // Selection / hover ring
  if (!overrideScreen && (c.id === selectedId.value || hoveredChar.value?.id === c.id)) {
    ctx.strokeStyle = c.id === selectedId.value ? "#fbbf24" : "#38bdf8";
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.ellipse(pt.x, pt.y + 2 * s, 13 * s, 6.5 * s, 0, 0, Math.PI * 2);
    ctx.stroke();
  }

  // Ground shadow
  ctx.fillStyle = "rgba(0,0,0,0.38)";
  ctx.beginPath();
  ctx.ellipse(pt.x, pt.y + 2 * s, 8.5 * s, 4.2 * s, 0, 0, Math.PI * 2);
  ctx.fill();

  const px = pt.x;
  const py = pt.y + bob;

  // 3D voxel-style torso + legs
  ctx.fillStyle = "#0f172a";
  const stride = walking ? Math.sin(c.animFrame * 0.65) * 2.2 * s : 0;
  for (const side of [-1, 1]) {
    const foot = px + (side * 3 - 2) * s + side * stride;
    const lift = Math.min(0, side * stride);
    ctx.fillStyle = "#22273b";
    ctx.fillRect(foot, py - 6 * s + lift, 4 * s, 7 * s);
    ctx.fillStyle = "#fff9ed";
    ctx.fillRect(foot, py - s + lift, 4 * s, 2 * s);
    ctx.fillStyle = c.skin;
    ctx.fillRect(px + (side * 7 - 1.5) * s, py - 10 * s + side * stride, 3 * s, 5 * s);
  }

  // Shirt body (left/right 3D shading)
  ctx.fillStyle = c.shirt;
  ctx.fillRect(px - 6.5 * s, py - 15 * s, 13 * s, 10 * s);
  ctx.fillStyle = "rgba(0,0,0,0.22)";
  ctx.fillRect(px, py - 15 * s, 6.5 * s, 10 * s);

  // Head
  ctx.fillStyle = c.skin;
  ctx.fillRect(px - 5.5 * s, py - 24 * s, 11 * s, 9 * s);
  ctx.fillStyle = c.hair;
  ctx.fillRect(px - 6.5 * s, py - 26 * s, 13 * s, 4 * s);
  ctx.fillRect(px - 6.5 * s, py - 23 * s, 2 * s, 4 * s);
  ctx.fillRect(px - 4 * s, py - 27.5 * s, 8 * s, 2 * s);
  ctx.fillStyle = "#fff";
  ctx.fillRect(px - 2 * s, py - 15 * s, 4 * s, 2 * s);
  if (c.carrying) {
    ctx.fillStyle = c.carrying.color;
    ctx.fillRect(px + 3 * s, py - 10 * s, 7 * s, 5 * s);
  }

  // Eyes (closed when sleeping/resting)
  ctx.fillStyle = "#0f172a";
  if (sleeping) {
    ctx.fillRect(px - 3.5 * s, py - 19.5 * s, 2.5 * s, 1 * s);
    ctx.fillRect(px + 1 * s, py - 19.5 * s, 2.5 * s, 1 * s);
  } else {
    ctx.fillRect(px - 3.5 * s, py - 20.5 * s, 2 * s, 2 * s);
    ctx.fillRect(px + 1.5 * s, py - 20.5 * s, 2 * s, 2 * s);
  }

  // Chair / Owner crown
  if (c.crown) {
    ctx.fillStyle = "#fbbf24";
    ctx.fillRect(px - 4.5 * s, py - 29 * s, 9 * s, 3 * s);
    ctx.fillRect(px - 4.5 * s, py - 31.5 * s, 2 * s, 2.5 * s);
    ctx.fillRect(px - 1 * s, py - 31.5 * s, 2 * s, 2.5 * s);
    ctx.fillRect(px + 2.5 * s, py - 31.5 * s, 2 * s, 2.5 * s);
  }

  // Coffee mug in Canteen
  if (c.state === "canteen" && !overrideScreen) {
    ctx.fillStyle = "#f8fafc";
    ctx.fillRect(px + 6.5 * s, py - 13 * s, 4.5 * s, 5 * s);
    ctx.fillStyle = "#92400e";
    ctx.fillRect(px + 7.5 * s, py - 12 * s, 2.5 * s, 2 * s);
  }

  // Floating Zzz in Nap Room
  if (sleeping && !overrideScreen) {
    const drift = ((simTick + c.animFrame) % 40) / 40;
    ctx.fillStyle = `rgba(147, 197, 253, ${(1 - drift * 0.65).toFixed(2)})`;
    ctx.font = `bold ${Math.max(8, Math.round(9 * s))}px monospace`;
    ctx.fillText("Zzz", px + 8 * s, py - (20 + drift * 14) * s);
  }

}

function compactTagText(c: OfficeChar): string {
  if (c.kind === "owner") return c.name;
  if (c.kind === "boss" && c.busy) {
    const tag = agentName(c) + " · " + c.projectName.replace(/^\//, "");
    return (c.fixed ? "• " : "") + tag.slice(0, 30);
  }
  return (c.fixed ? "• " : "") + agentName(c).slice(0, 19);
}

function drawDeconflictedLabels(ctx: CanvasRenderingContext2D, list: OfficeChar[]) {
  const s = camZoom.value;
  const fontSize = Math.max(14, Math.min(19, Math.round(14 * Math.sqrt(s))));
  ctx.font = `600 ${fontSize}px sans-serif`;
  const pad = 4;
  const placed: Array<{ x: number; y: number; w: number; h: number }> = [];
  const overlaps = (a: { x: number; y: number; w: number; h: number }) =>
    placed.some(b => !(a.x + a.w + pad < b.x || b.x + b.w + pad < a.x || a.y + a.h + pad < b.y || b.y + b.h + pad < a.y));

  // Stable priority (selected first, then zone & fixed ID — never reshuffle on hover to prevent jitter)
  const priority = (c: OfficeChar) =>
    c.id === selectedId.value ? 0
    : c.kind === "owner" ? 1
    : c.zone === "office" ? 2
    : c.zone === "canteen" ? 3 : 4;

  const ordered = [...list].sort((a, b) => priority(a) - priority(b) || a.id.localeCompare(b.id));
  const drawQueue: Array<{ c: OfficeChar; text: string; rect: { x: number; y: number; w: number; h: number }; nudged: boolean; ax: number; ay: number }> = [];

  for (const c of ordered) {
    const text = compactTagText(c);
    const tw = Math.max(36, ctx.measureText(text).width + 18);
    const th = fontSize + 10;
    const anchorX = c.screenX;
    const anchorY = c.screenY - (c.crown ? 48 : 40) * Math.max(1.36, 1.48 * s);
    c.labelRect = undefined;
    if (anchorX < 0 || anchorX > CANVAS_W || c.screenY < 0 || c.screenY > CANVAS_H + 30) continue;
    const clampX = (v: number) => Math.max(6, Math.min(CANVAS_W - tw - 6, v));
    const clampY = (v: number) => Math.max(6, Math.min(CANVAS_H - th - 6, v));
    let bx = clampX(anchorX - tw / 2);
    let by = clampY(anchorY - th / 2);
    let nudged = false;

    if (overlaps({ x: bx, y: by, w: tw, h: th })) {
      const offsets = [
        [0, -(th + 5)], [0, -(th + 5) * 2], [tw * 0.6, -(th + 4)], [-tw * 0.6, -(th + 4)],
        [0, -(th + 5) * 3], [tw * 0.8, 0], [-tw * 0.8, 0], [0, th + 18],
      ];
      for (const [ox, oy] of offsets) {
        const cand = { x: clampX(bx + ox!), y: clampY(by + oy!), w: tw, h: th };
        if (!overlaps(cand)) { bx = cand.x; by = cand.y; nudged = true; break; }
      }
    }
    const rect = { x: bx, y: by, w: tw, h: th };
    c.labelRect = rect;
    placed.push(rect);
    drawQueue.push({ c, text, rect, nudged, ax: anchorX, ay: anchorY });
  }

  // Draw hovered/selected last so focus tags always sit visually on top
  drawQueue.sort((a, b) => {
    const fa = (a.c.id === selectedId.value ? 2 : 0) + (a.c.id === hoveredChar.value?.id ? 1 : 0);
    const fb = (b.c.id === selectedId.value ? 2 : 0) + (b.c.id === hoveredChar.value?.id ? 1 : 0);
    return fa - fb;
  });

  for (const { c, text, rect, nudged, ax, ay } of drawQueue) {
    if (nudged) {
      ctx.strokeStyle = "rgba(148, 163, 184, 0.45)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(rect.x + rect.w / 2, rect.y + rect.h);
      ctx.lineTo(ax, ay + 6 * s);
      ctx.stroke();
    }
    const isFocus = c.id === selectedId.value || hoveredChar.value?.id === c.id;
    ctx.fillStyle = isFocus ? "rgba(15, 23, 42, 0.96)" : "rgba(15, 23, 42, 0.85)";
    ctx.beginPath(); ctx.roundRect(rect.x, rect.y, rect.w, rect.h, 6); ctx.fill();
    ctx.strokeStyle = isFocus ? "#fbbf24"
      : c.provider === "gemini" ? "rgba(59,130,246,0.75)"
      : c.provider === "claude" ? "rgba(16,185,129,0.75)"
      : c.crown ? "rgba(251,191,36,0.8)" : "rgba(148,163,184,0.35)";
    ctx.lineWidth = isFocus ? 1.5 : 1;
    ctx.stroke();
    ctx.fillStyle = c.crown ? "#fde68a" : c.zone === "canteen" ? "#fcd34d" : c.zone === "nap" ? "#93c5fd" : "#f1f5f9";
    ctx.textAlign = "center";
    ctx.fillText(text, rect.x + rect.w / 2, rect.y + rect.h - 7);
    ctx.textAlign = "left";
  }
}

function drawBubble(ctx: CanvasRenderingContext2D, c: OfficeChar) {
  if (!c.bubble) return;
  const text = c.bubble.text.slice(0, 34);
  ctx.font = "bold 14px sans-serif";
  const tw = Math.max(52, ctx.measureText(text).width + 12);
  const bx = Math.max(8, Math.min(CANVAS_W - tw - 8, Math.round(c.screenX - tw / 2)));
  const by = Math.max(8, Math.round(c.screenY - 104 * Math.max(1, camZoom.value)));
  ctx.fillStyle = c.bubble.tone === "handoff" ? "#fef3c7" : "#f8fafc";
  ctx.strokeStyle = c.bubble.tone === "handoff" ? "#d97706" : "#334155";
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.roundRect(bx, by, tw, 22, 5);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = "#0f172a";
  ctx.fillText(text, bx + 6, by + 16);
}

// Cache the architecture at the current camera transform. Moving avatars and
// desks are painted in depth order over it, without re-tiling on every frame.
let backdrop: HTMLCanvasElement | undefined;
let backdropKey = "";
function drawBuilding(target: CanvasRenderingContext2D) {
  const key = [target.canvas.width, camZoom.value, camPan.value.x, camPan.value.y].join("/");
  if (!backdrop || backdropKey !== key) {
    backdrop ??= document.createElement("canvas");
    backdrop.width = target.canvas.width;
    backdrop.height = target.canvas.height;
    const background = backdrop.getContext("2d")!;
    background.setTransform(target.getTransform());
    paintBuilding(background);
    backdropKey = key;
  }
  target.drawImage(backdrop, 0, 0, CANVAS_W, CANVAS_H);
}

function paintBuilding(ctx: CanvasRenderingContext2D) {
  const sky = ctx.createRadialGradient(600, 300, 80, 600, 300, 690);
  sky.addColorStop(0, "#274562");
  sky.addColorStop(1, "#0c1526");
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, CANVAS_W, CANVAS_H);
  ctx.fillStyle = "#8eb1df20";
  for (let y = 0; y < CANVAS_H; y += 16) {
    for (let x = (y % 32) / 2; x < CANVAS_W; x += 32) ctx.fillRect(x, y, 2, 2);
  }
  drawIsoBox(ctx, -2.6, -2.6, COLS+5.2, ROWS+5.2, 20, -29, "#25635e", "#103b42", "#0b2a37");
  drawIsoBox(ctx, -1.3, -1.3, COLS+2.6, ROWS+2.6, 5, -13, "#50777d", "#295268", "#1e4157");
  drawIsoBox(ctx, 0, 0, COLS, ROWS, 16, -16, "#617998", "#485878", "#344567");
  drawIsoQuad(ctx, 0, 0, COLS, 10.45, 0, "#728fa4");
  drawIsoQuad(ctx, 0, 10.45, COLS, 20, 0, "#668699");
  drawIsoQuad(ctx, 0, 20, 21, ROWS, 0, "#bb8166");
  drawIsoQuad(ctx, 21, 20, COLS, ROWS, 0, "#797baf");
  for (let r = 0; r < ROWS; r += 2) {
    for (let c = 0; c < COLS; c += 2) {
      drawIsoQuad(ctx, c, r, c+2, r+2, 0, (c+r)%4 ? "#fff1cc0c" : "#0e244211", "#24395828");
    }
  }
  // Runner through both doorways and rugs in the two lounges.
  drawIsoQuad(ctx, 15.6, 1, 19.8, 33, 0, "#426779", "#c1f6ec80");
  drawIsoQuad(ctx, 16, 1, 19.4, 33, 0, "#477386", "#bdffed66");
  drawIsoQuad(ctx, 2, 23, 14.9, 32.3, 0, "#a95b49", "#fcd19b");
  drawIsoQuad(ctx, 2.25, 23.25, 14.65, 32.05, 0, "#bd7054", "#ffcf9077");
  drawIsoQuad(ctx, 22.3, 25.5, 40.5, 28.2, 0, "#62649c", "#cdc5ff88");
  drawIsoQuad(ctx, 1.4, 1.4, 8.1, 7.6, 0, "#815540", "#ffe3a4");
  // Corner windows with a deep sill, midnight panes and warm transoms.
  for (const edge of ["left", "right"]) {
    const left = edge === "left";
    const length = left ? ROWS : COLS;
    function wall(x: number, offset: number, width: number, depth: number, z: number, height: number, top: string, face: string) {
      drawIsoBox(ctx, left ? offset : x, left ? x : offset, left ? depth : width, left ? width : depth,
        height, z, top, face, face);
    }
    wall(0, 0, length, .62, 0, 56, "#aec1d4", left ? "#36536f" : "#405576");
    for (let i = 1; i < length-2; i += 4) {
      wall(i, .63, 3.3, .05, 13, 36, "#0f233f", "#142c48");
      for (const dx of [.10, 1.72]) {
        wall(i+dx, .7, 1.48, .02, 16, 31, "#6fc6de", left ? "#589fc8" : "#679ac4");
        wall(i+dx, .74, 1.48, .02, 16, 10, "#a1edee", "#93cfe2");
        wall(i+dx, .78, 1.48, .02, 37, 2, "#c3f5ff", "#c3f5ff");
      }
      wall(i-.12, .6, 3.56, .38, 10, 4, "#eaf5ff", "#8ba7bf");
      wall(i+3.55, .65, .18, .12, 23, 20, "#fff4bb", "#ffc780");
    }
    wall(0, 0, length, .75, 55, 3, "#d3e5f1", "#99adce");
  }
  for (const r of [10.3, 19.7]) {
    for (const [c, width] of [[.5,15], [20,21.7]]) {
      drawIsoBox(ctx, c,r,width,.34,12,0,"#a1b8cd","#344e69","#2d435b");
      drawIsoBox(ctx, c,r,width,.34,3,12,"#cde4ea","#95bcd0","#80a6ba");
      for (const x of [c, c+width-.42]) {
        drawIsoBox(ctx,x,r-.06,.46,.46,21,0,"#93e9d9","#46738a","#335367");
      }
    }
  }
  for (const [r, depth] of [[20.2,4.5],[28,5.5]]) {
    drawIsoBox(ctx,20.9,r,.35,depth,14,0,"#d3e2ff","#496486","#425377");
  }
  for (let i = 2; i < COLS; i+=4) {
    drawIsoBox(ctx, i, ROWS, 1.5, .1, 3, -10, "#d4fff5","#8fe4e7","#3a8c9e");
  }
  for (let j = 1; j < ROWS; j+=4) {
    drawIsoBox(ctx, COLS, j, .1, 1.5, 3, -10, "#e3e8ff","#957fe1","#acb9ff");
  }
  function stencil(c: number, r: number, text: string, col: string) {
    const p = toIso(c, r);
    ctx.save();
    ctx.translate(p.x,p.y);
    ctx.transform(camZoom.value, .5*camZoom.value, -camZoom.value, .5*camZoom.value, 0,0);
    ctx.fillStyle = col;
    ctx.font = "bold 17px sans-serif";
    ctx.fillText(text, 0, 0);
    ctx.restore();
  }
  stencil(3.2, 6.4, "CHAIR", "#fff0bd");
  stencil(24, 8.7, "ĐIỀU HÀNH", "#223854");
  stencil(4, 18.95, "NHÂN VIÊN", "#223854");
  stencil(7, 28.2, "CĂN TIN", "#ffefc7");
  stencil(28, 27.2, "PHÒNG NGHỈ", "#e9e9ff");
}

function renderOffice() {
  const canvas = canvasRef.value;
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  drawBuilding(ctx);

  // 👑 Golden 3D Chair Throne Dais (drag-and-drop target)
  const glowFill = dragChar.value && canSetChair(dragChar.value)
    ? (overChairZone.value ? "rgba(251, 191, 36, 0.42)" : "rgba(251, 191, 36, 0.20)")
    : "rgba(251, 191, 36, 0.09)";
  const glowStroke = dragChar.value && canSetChair(dragChar.value)
    ? (overChairZone.value ? "#fbbf24" : "rgba(251, 191, 36, 0.85)")
    : "rgba(251, 191, 36, 0.4)";
  drawIsoQuad(ctx, CHAIR_GRID.c1, CHAIR_GRID.r1, CHAIR_GRID.c2, CHAIR_GRID.r2, 1, glowFill, glowStroke, dragChar.value ? 2.5 : 1.2);
  draw3DDesk(ctx, 4.6, 3.3, 2.6, "#fbbf24");

  // Draw 3D Furniture sorted by isometric depth (c + r)
  type Drawable = { depth: number; draw: () => void };
  const scene: Drawable[] = [];

  for (const s of BOSS_SLOTS) {
    scene.push({ depth: s.c + s.r - 0.6, draw: () => draw3DDesk(ctx, s.c, s.r, 3.2, "#7bd9ff") });
  }
  for (const s of STAFF_SLOTS) {
    scene.push({ depth: s.c + s.r - 0.6, draw: () => draw3DDesk(ctx, s.c, s.r, 2.55, "#58edcb") });
  }
  scene.push({ depth: 2.9 + 22.3, draw: () => draw3DCoffeeBar(ctx) });
  for (const t of CANTEEN_TABLES) {
    scene.push({ depth: t.c + t.r, draw: () => draw3DCanteenTable(ctx, t.c, t.r) });
  }
  for (const b of NAP_BEDS) {
    scene.push({ depth: b.c + b.r - 0.15, draw: () => draw3DNapBed(ctx, b.c, b.r) });
  }
  for (const p of PLANTS) {
    scene.push({ depth: p.c + p.r, draw: () => draw3DPlant(ctx, p) });
  }

  for (const ch of visibleChars.value) {
    scene.push({
      depth: ch.c + ch.r + 0.1,
      draw: () => {
        if (dragChar.value?.id === ch.id) {
          ctx.save();
          ctx.globalAlpha = 0.35;
          draw3DCharacter(ctx, ch);
          ctx.restore();
        } else {
          draw3DCharacter(ctx, ch);
        }
      },
    });
  }

  scene.sort((a, b) => a.depth - b.depth);
  for (const item of scene) item.draw();
  drawDeconflictedLabels(ctx, visibleChars.value);
  for (const ch of visibleChars.value) drawBubble(ctx, ch);

  if (dragChar.value && dropSpot.value) {
    const p = toIso(dropSpot.value.c, dropSpot.value.r);
    ctx.fillStyle = "rgba(20, 240, 175, .4)";
    ctx.strokeStyle = "#bbffeb";
    ctx.lineWidth = 2;
    ctx.beginPath(); ctx.ellipse(p.x, p.y, 22, 11, 0, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
  }
  if (dragChar.value) {
    draw3DCharacter(ctx, dragChar.value, { x: dragPos.value.x, y: dragPos.value.y + 12 * camZoom.value });
  }
}

let rafId = 0;
let previousTime = 0;
let onScreen = true;
let visibilityObserver: IntersectionObserver | undefined;
let lastDraw = 0;
let sizeObserver: ResizeObserver | undefined;
function frame(time: number) {
  rafId = requestAnimationFrame(frame);
  if (!onScreen || document.hidden || time - lastDraw < 30) return;
  lastDraw = time;
  // A throttled window draws rarely; catch up so people still move in real time.
  if (time - previousTime > 2000) previousTime = time - 2000;
  while (time - previousTime >= 50) {
    stepAnimation();
    previousTime += 50;
  }
  renderOffice();
}

function resizeCanvas() {
  const canvas = canvasRef.value;
  if (!canvas) return;
  const scale = Math.min(2, Math.max(1, canvas.clientWidth * window.devicePixelRatio / CANVAS_W));
  canvas.width = Math.round(CANVAS_W * scale);
  canvas.height = Math.round(CANVAS_H * scale);
  canvas.getContext("2d")?.setTransform(scale, 0, 0, scale, 0, 0);
  renderOffice();
}

watch(() => props.activeProjects, projects => {
  if (project.value && !projects.includes(project.value)) project.value = "";
});
watch([roster, activeFilter], syncRealAgents, {immediate: true});
let initial = true;
watch(() => props.liveActivity, list => {
  if (!list.length) return;
  for (const ev of [...list].reverse()) {
    if (seenLiveIds.has(ev.id)) continue;
    seenLiveIds.add(ev.id);
    if ((!initial || ev.source === "registry") && (!ev.at || Date.now() - ev.at < 90_000)) animateRealEvent(ev);
  }
  initial = false;
  while (seenLiveIds.size > 300) seenLiveIds.delete(seenLiveIds.values().next().value!);
}, {immediate: true, flush: "post"});

onMounted(() => {
  resizeCanvas();
  sizeObserver = new ResizeObserver(resizeCanvas);
  if (canvasRef.value) {
    sizeObserver.observe(canvasRef.value);
    visibilityObserver = new IntersectionObserver(([entry]) => { onScreen = entry.isIntersecting; });
    visibilityObserver.observe(canvasRef.value);
  }
  rafId = requestAnimationFrame(frame);
});
onBeforeUnmount(() => {
  cancelPointer();
  cancelAnimationFrame(rafId);
  sizeObserver?.disconnect();
  visibilityObserver?.disconnect();
});
</script>

<style scoped>
.pa-office { display: grid; gap: 14px; font-size: .875rem; min-width: 0; }
.pa-office button { transition: color .16s, background .16s; }
.pa-office button:focus-visible { outline: 2px solid #82efce; outline-offset: -2px; }
.pa-toolbar, .pa-controls, .pa-filter-group, .rail-heading, .map-footer, .map-legend, .map-tools { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.pa-toolbar, .rail-heading { justify-content: space-between; }
.pa-filter-group { background: #131d2c; border: 1px solid var(--line); padding: 4px; border-radius: 11px; gap: 3px; }
.pa-pill-btn { color: #b9c7da; padding: 5px 14px; border-radius: 7px; font-weight: 500; }
.pa-pill-btn:hover, .map-tools button:hover, .person:hover { background: #223046; color: #fff; }
.pa-pill-btn[aria-pressed=true] { color: #0b2826; background: #83eacb; font-weight: 650; }
.pa-controls { font-size: .82rem; color: #c4d2e4; gap: 18px; }
.pa-controls label { display: flex; align-items: center; gap: 7px; cursor: pointer; }
.pa-controls input { accent-color: #86edcf; width: 15px; height: 15px; }
.pa-controls select, .roster input { border-radius: 8px; background: #151f30; border: 1px solid #35445a; padding: 8px 12px; color: #e4eefa; max-width: 240px; }
.office-grid { display: grid; grid-template-columns: minmax(0, 1fr) clamp(300px, 24vw, 354px); gap: 16px; }
.pa-stage, .pa-rail { position: relative; overflow: hidden; background: #111a29; border: 1px solid var(--line); border-radius: 16px; min-width: 0; }
.pa-stage { align-self: start; user-select: none; }
.pa-canvas { display: block; width: 100%; aspect-ratio: 5/3; cursor: grab; touch-action: none; }
.pa-canvas--dragging { cursor: grabbing; }
.map-legend, .map-tools { position: absolute; top: 14px; color: #d1dff0; font-size: .8rem; }
.map-legend { left: 17px; pointer-events: none; gap: 6px; align-items: flex-start; flex-direction: column; }
.map-legend span + span { color: var(--dim); }
.map-legend i { display: inline-block; width: 8px; height: 8px; margin-right: 8px; background: #86edcf; border-radius: 2px; }
.map-tools { right: 14px; background: #121e30ed; border: 1px solid #39485c; border-radius: 9px; gap: 0; overflow: hidden; }
.map-tools button { min-width: 34px; height: 34px; font-size: 1.15rem; }
.map-tools button:nth-child(2) { min-width: 52px; font: .78rem var(--font-mono); border-inline: 1px solid var(--line); }
.map-footer { padding: 12px 16px; color: var(--dim); gap: 12px; border-top: 1px solid var(--line); font-size: .8rem; }
.map-footer span { margin-right: auto; }
.map-footer button, .rail-heading button { color: #83eacb; font-size: .8rem; }
.map-footer button:hover, .rail-heading button:hover { text-decoration: underline; }
.pa-tooltip { position: absolute; pointer-events: none; z-index: 2; width: min(255px, 92%); padding: 10px 12px; border-radius: 10px; background: #0c1424f5; border: 1px solid #456177; box-shadow: 0 6px 24px #0004; font-size: .8rem; overflow-wrap: anywhere; }
.pa-tt-zone { color: #84ebd2; }
.pa-tt-task { color: #d3dfed; max-height: 4.5em; overflow: hidden; }
.pa-rail { display: grid; grid-template-rows: minmax(0, 57fr) minmax(0,43fr); height: 100%; contain: size; }
.roster, .pa-feed, .pa-inspector { display: flex; flex-direction: column; min-height: 0; min-width: 0; padding: 15px 16px; gap: 10px; }
.pa-inspector { overflow: auto; overflow-wrap: anywhere; }
.rail-heading h3 { font-size: 1rem; font-weight: 650; }
.roster input { width: 100%; max-width: 100%; min-width: 0; }
.people, .pa-feed-list { overflow: auto; min-height: 0; scrollbar-width: thin; scrollbar-color: #3c5068 transparent; }
.people { margin: 0 -7px; }
.person { width: 100%; border-radius: 8px; display: flex; align-items: center; text-align: left; gap: 10px; padding: 8px 7px; }
.avatar { width: 33px; height: 33px; flex: none; border-radius: 9px; background: color-mix(in srgb, var(--shirt), #162238 75%); display: grid; place-items: center; }
.avatar i { display: block; width: 12px; height: 12px; background: #ffc595; box-shadow: inset 0 4px #191832, 0 9px 0 var(--shirt); transform: translateY(-4px); }
.avatar i::after { content: ""; display: block; background: #221c35; width: 2px; height: 2px; transform: translate(2px,6px); box-shadow: 6px 0 #221c35; }
.who { flex: 1; display: grid; min-width: 0; }
.who > * { text-overflow: ellipsis; white-space: nowrap; overflow: hidden; }
.who b, .pa-feed-list b { font-weight: 550; }
.who small, .pa-feed-list time { color: #9cacc1; font-size: .72rem; font-variant-numeric: tabular-nums; }
.presence { font-size: .72rem; color: #a2b2c9; flex: none; }
.presence.online { color: #75dfbb; }
.presence.busy { color: #ffca82; }
.pa-feed { border-top: 1px solid var(--line); }
.pa-feed-list { margin: 0; font-size: .8rem; }
.pa-feed-list li { position: relative; padding-left: 15px; padding-bottom: 14px; overflow-wrap: anywhere; }
.pa-feed-list li::before { content: ""; position: absolute; width: 6px; height: 6px; border-radius: 50%; top: 6px; left: 0; background: #7e8fb1; }
.pa-feed-list li:first-child::before { background: #81ebcb; }
.pa-feed-list li > div { display: flex; align-items: baseline; justify-content: space-between; gap: 6px; }
.pa-feed-list time { flex: none; }
.pa-feed-list p { margin-top: 3px; color: #acbcd1; }
.pa-proj-pill { font-size: .8rem; color: #7ae2c1; }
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

.pa-chat-input { min-width: 0; }
.pa-inspector > button { align-self: flex-start; }
@media (max-width: 1000px) {
 .office-grid { grid-template-columns: minmax(0,1fr); }
 .pa-rail { grid-template-columns: repeat(2, minmax(0, 1fr)); grid-template-rows: 295px; contain: none; }
 .pa-feed { border-top: 0; border-left: 1px solid var(--line); }
}
@media (max-width: 620px) {
 .pa-office { gap: 10px; }
 .pa-controls, .pa-filter-group { width: 100%; justify-content: space-between; gap: 2px; font-size: .78rem; }
 .pa-controls select { max-width: 48%; }
 .pa-pill-btn { padding: 6px 5px; flex: 1 1 auto; }
 .map-legend { left: 9px; gap: 0; }
 .map-legend, .map-tools { top: 7px; font-size: .68rem; }
 .map-tools { right: 7px; }
 .map-tools button { min-width: 28px; height: 28px; }
 .map-tools button:nth-child(2) { min-width: 40px; font-size: .67rem; }
 .map-footer { gap: 6px 14px; padding: 9px 11px; font-size: .73rem; }
 .pa-rail { display: flex; height: auto; flex-direction: column; }
 .pa-feed { border: 0; border-top: 1px solid var(--line); }
 .roster, .pa-feed { max-height: 295px; }
}
</style>
