<template>
  <div class="pa-office">
    <div class="pa-toolbar">
      <div class="pa-title-wrap">
        <span class="pa-title">🏢 3D Isometric Agents Office (Trực tiếp 100% từ Bridge)</span>
        <span class="pa-badge">{{ liveAgentCount }} agent · {{ activeBossCount }} sếp làm · {{ canteenBossCount }} căn tin · {{ napBossCount }} ngủ trưa</span>
      </div>
      <div class="pa-controls">
        <div class="pa-filter-group">
          <button
            v-for="f in FILTERS"
            :key="f.id"
            class="pa-pill-btn"
            :class="{ 'pa-pill-btn--on': activeFilter === f.id }"
            @click="activeFilter = f.id"
          >
            {{ f.label }}
          </button>
        </div>
        <div class="pa-zoom-group">
          <button
            v-if="hiddenCodexCount > 0"
            class="pa-pill-btn"
            :class="{ 'pa-pill-btn--on': showAllCodex }"
            title="Bật/tắt các phiên Codex offline/trùng lặp cũ"
            @click="toggleShowAllCodex"
          >
            {{ showAllCodex ? 'Gọn Codex' : `Hiện +${hiddenCodexCount} Codex cũ` }}
          </button>
          <button class="pa-btn-sm" title="Thu nhỏ" @click="adjustZoom(-0.15)">−</button>
          <span class="pa-zoom-val">{{ Math.round(camZoom * 100) }}%</span>
          <button class="pa-btn-sm" title="Phóng to" @click="adjustZoom(0.15)">+</button>
          <button class="pa-btn-sm" title="Về góc nhìn chuẩn" @click="resetCamera">Reset 3D</button>
        </div>
      </div>
    </div>

    <div class="pa-subbar">
      <div class="pa-proj-list">
        <span v-for="p in props.activeProjects" :key="p" class="pa-proj-pill">{{ p }}</span>
      </div>
      <div class="pa-live-dot">
        <i class="dot-pulse" /> Kéo nền để xoay/dịch góc 3D · Cuộn chuột để Zoom · Kéo agent vào bàn để đổi chỗ · Kéo Sếp vào 👑 CHAIR để đổi chủ trì
      </div>
    </div>

    <div class="pa-stage" @mouseleave="onStageLeave">
      <canvas
        ref="canvasRef"
        :width="CANVAS_W"
        :height="CANVAS_H"
        class="pa-canvas"
        :class="{ 'pa-canvas--dragging': !!dragChar, 'pa-canvas--panning': isPanning }"
        @pointerdown="onCanvasPointerDown"
        @pointermove="onCanvasPointerMove"
        @pointerup="onCanvasPointerUp"
        @pointercancel="onCanvasPointerCancel"
        @lostpointercapture="onCanvasLostPointerCapture"
        @wheel.prevent="onCanvasWheel"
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
        <div class="pa-tt-zone">{{ zoneLabel(hoveredChar.zone) }} · {{ stateLabel(hoveredChar.state) }}</div>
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
          Bấm vào bất kỳ agent 3D nào (ở <strong>Ban Lãnh Đạo</strong>, <strong>Sàn Nhân Viên</strong>, <strong>☕ Căn Tin</strong> hoặc <strong>💤 Phòng Ngủ Trưa</strong>) để ghim khung Details, chép Chat ID và nhắn riêng. Kéo Sếp thả lên bục <strong>👑 CHAIR</strong> để đổi chủ trì.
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

// Ultra-Spacious 3D Isometric Campus Canvas + Perimeter Garden Promenade
const CANVAS_W = 1200;
const CANVAS_H = 720;
const COLS = 42;
const ROWS = 34;
const ISO_W = 34;
const ISO_H = 17;
const MIN_ZOOM = 0.95;
const MAX_ZOOM = 3.2;

// Chair Throne Dais in grid coordinates (c=1.5..8, r=1.5..7.5)
const CHAIR_GRID = { c1: 1.5, r1: 1.5, c2: 8.0, r2: 7.5 };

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
interface TilePt { c: number; r: number; }
interface DeskSlot {
  id: string;
  home: TilePt;
  width: number;
  wing: "boss" | "staff";
}
interface StoredDisplacedHome {
  zone: OfficeZone;
  home: TilePt;
}
interface StoredDeskPlacementState {
  version: 1;
  desks: Record<string, string>;
  displaced: Record<string, StoredDisplacedHome>;
}

interface OfficeChar extends LiveOfficeAgent {
  shirt: string;
  hair: string;
  skin: string;
  crown: boolean;
  zone: OfficeZone;
  home: TilePt;
  c: number;
  r: number;
  state: CharState;
  path: TilePt[];
  animFrame: number;
  carrying?: { color: string };
  bubble?: { text: string; ttl: number; tone?: "normal" | "handoff" | "reply" };
  targetId?: string;
  pendingMode?: "handoff" | "talk" | "return";
  pendingMsg?: string;
  waitTicks: number;
  screenX: number;
  screenY: number;
  labelRect?: { x: number; y: number; w: number; h: number };
}

const canvasRef = ref<HTMLCanvasElement | null>(null);
const chars = ref<OfficeChar[]>([]);
const selectedId = ref<string>("");
const hoveredChar = ref<OfficeChar | null>(null);
const hoverPos = ref({ x: 0, y: 0 });
const copiedId = ref("");
const chatPrompt = ref("");
const activeFilter = ref<FilterId>("all");
const showAllCodex = ref(false);
const hiddenCodexCount = ref(0);

// Interactive 3D Camera (pan + zoom)
const camZoom = ref(1.0);
const camPan = ref({ x: 0, y: 0 });
const isPanning = ref(false);
const panStart = ref({ x: 0, y: 0, panX: 0, panY: 0 });

// Drag-and-drop state for dragging a Boss onto the 3D Chair Throne dais
const dragCandidate = ref<OfficeChar | null>(null);
const dragChar = ref<OfficeChar | null>(null);
const dragStart = ref({ x: 0, y: 0 });
const dragPos = ref({ x: 0, y: 0 });
const overChairZone = ref(false);
const overDeskId = ref<string | null>(null);
const deskPlacements = ref<Record<string, string>>({});
const displacedHomes = ref<Record<string, StoredDisplacedHome>>({});
let activePointerId: number | null = null;

const visibleChars = computed(() => {
  const f = activeFilter.value;
  if (f === "all") return chars.value;
  return chars.value.filter(c => {
    if (c.kind === "owner") return true;
    if (f === "staff") return c.kind === "staff";
    return c.provider === f;
  });
});

const liveAgentCount = computed(() => chars.value.filter(c => c.kind !== "owner").length);
const activeBossCount = computed(() => chars.value.filter(c => c.kind === "boss" && c.zone === "office").length);
const canteenBossCount = computed(() => chars.value.filter(c => c.kind === "boss" && c.zone === "canteen").length);
const napBossCount = computed(() => chars.value.filter(c => c.kind === "boss" && c.zone === "nap").length);
const selectedChar = computed(() => chars.value.find(c => c.id === selectedId.value));

// Spacious 4-Zone Floor Plan Slots (wide gaps so characters & labels never clump)
// 1. Top Executive Wing (12 prime desks for Gemini & active projects)
const BOSS_SLOTS: TilePt[] = [
  { c: 11.5, r: 3.2 }, { c: 16.5, r: 3.2 }, { c: 21.5, r: 3.2 }, { c: 26.5, r: 3.2 }, { c: 31.5, r: 3.2 }, { c: 36.5, r: 3.2 },
  { c: 11.5, r: 7.8 }, { c: 16.5, r: 7.8 }, { c: 21.5, r: 7.8 }, { c: 26.5, r: 7.8 }, { c: 31.5, r: 7.8 }, { c: 36.5, r: 7.8 },
];
// 2. Middle Staff & Batch Wing (14 workstations)
const STAFF_SLOTS: TilePt[] = [
  { c: 4.5, r: 13.0 }, { c: 10.0, r: 13.0 }, { c: 15.5, r: 13.0 }, { c: 21.0, r: 13.0 }, { c: 26.5, r: 13.0 }, { c: 32.0, r: 13.0 }, { c: 37.5, r: 13.0 },
  { c: 4.5, r: 17.5 }, { c: 10.0, r: 17.5 }, { c: 15.5, r: 17.5 }, { c: 21.0, r: 17.5 }, { c: 26.5, r: 17.5 }, { c: 32.0, r: 17.5 }, { c: 37.5, r: 17.5 },
];
// 3. Bottom-Left Canteen & Coffee Lounge (12 spacious dining seats)
const CANTEEN_TABLES: Array<{ c: number; r: number }> = [
  { c: 7.0, r: 22.8 }, { c: 12.0, r: 22.8 }, { c: 17.0, r: 22.8 },
  { c: 7.0, r: 26.8 }, { c: 12.0, r: 26.8 }, { c: 17.0, r: 26.8 },
  { c: 7.0, r: 30.8 }, { c: 12.0, r: 30.8 }, { c: 17.0, r: 30.8 },
];
const CANTEEN_SLOTS: TilePt[] = [
  { c: 7.0, r: 24.0 }, { c: 12.0, r: 24.0 }, { c: 17.0, r: 24.0 },
  { c: 7.0, r: 28.0 }, { c: 12.0, r: 28.0 }, { c: 17.0, r: 28.0 },
  { c: 7.0, r: 32.0 }, { c: 12.0, r: 32.0 }, { c: 17.0, r: 32.0 },
  { c: 3.5, r: 24.5 }, { c: 3.5, r: 28.2 }, { c: 3.5, r: 31.8 },
];
// 4. Bottom-Right Nap Room (16 wide 3D beds — generous spacing between every sleeper)
const NAP_BEDS: TilePt[] = [
  { c: 24.0, r: 22.4 }, { c: 28.6, r: 22.4 }, { c: 33.2, r: 22.4 }, { c: 37.8, r: 22.4 },
  { c: 24.0, r: 25.6 }, { c: 28.6, r: 25.6 }, { c: 33.2, r: 25.6 }, { c: 37.8, r: 25.6 },
  { c: 24.0, r: 28.8 }, { c: 28.6, r: 28.8 }, { c: 33.2, r: 28.8 }, { c: 37.8, r: 28.8 },
  { c: 24.0, r: 31.8 }, { c: 28.6, r: 31.8 }, { c: 33.2, r: 31.8 }, { c: 37.8, r: 31.8 },
];

// Stable IDs identify physical desk locations, not occupants, array order, or rendered labels.
const DESK_SLOTS: DeskSlot[] = [
  ...BOSS_SLOTS.map(home => ({
    id: `executive-${home.c}-${home.r}`, home, width: 2.2, wing: "boss" as const,
  })),
  ...STAFF_SLOTS.map(home => ({
    id: `staff-${home.c}-${home.r}`, home, width: 1.8, wing: "staff" as const,
  })),
];
const DESK_STORAGE_KEY = "open-agent-bridge:company-office:desk-placements:v1";
// Outer courtyard garden stroll waypoints for resting/canteen bosses
const GARDEN_WALK_POINTS: TilePt[] = [
  { c: -1.8, r: 10 }, { c: -1.8, r: 22 }, { c: -1.8, r: 32 },
  { c: 10, r: 35.8 }, { c: 24, r: 35.8 }, { c: 38, r: 35.8 },
  { c: 43.8, r: 28 }, { c: 43.8, r: 16 }, { c: 43.8, r: 5 },
];
const PLANTS: TilePt[] = [
  { c: 1.2, r: 1.2 }, { c: 40.5, r: 1.2 }, { c: 1.2, r: 19.2 }, { c: 40.5, r: 19.2 },
  { c: 1.2, r: 32.8 }, { c: 20.5, r: 32.8 }, { c: 40.5, r: 32.8 },
  { c: -2.2, r: 4 }, { c: -2.2, r: 17 }, { c: -2.2, r: 30 },
  { c: 44.2, r: 10 }, { c: 44.2, r: 24 }, { c: 20, r: 36.2 },
];

// Projection helpers: Grid (c, r, z) <-> Canvas Screen (x, y)
function isoOrigin() {
  return {
    ox: CANVAS_W * 0.45 + camPan.value.x,
    oy: 42 + camPan.value.y,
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

function screenToGrid(mx: number, my: number, z = 0): TilePt {
  const { ox, oy } = isoOrigin();
  const zScale = camZoom.value;
  const dx = (mx - ox) / ((ISO_W / 2) * zScale);
  const dy = (my - oy) / ((ISO_H / 2) * zScale) + z / (ISO_H / 2);
  return { c: (dx + dy) / 2, r: (dy - dx) / 2 };
}

function homeKey(home: TilePt): string {
  return `${home.c.toFixed(4)},${home.r.toFixed(4)}`;
}

function sameHome(a: TilePt, b: TilePt): boolean {
  return Math.abs(a.c - b.c) < 0.001 && Math.abs(a.r - b.r) < 0.001;
}

function loadDeskPlacements() {
  try {
    const raw = window.localStorage.getItem(DESK_STORAGE_KEY);
    if (!raw) return;
    const stored = JSON.parse(raw) as Partial<StoredDeskPlacementState>;
    if (stored.version !== 1 || !stored.desks || typeof stored.desks !== "object") return;

    const desks: Record<string, string> = {};
    const displaced: Record<string, StoredDisplacedHome> = {};
    const assigned = new Set<string>();
    for (const slot of DESK_SLOTS) {
      const agentId = stored.desks[slot.id];
      if (typeof agentId !== "string" || !agentId || assigned.has(agentId)) continue;
      desks[slot.id] = agentId;
      assigned.add(agentId);
    }
    if (stored.displaced && typeof stored.displaced === "object") {
      for (const [agentId, entry] of Object.entries(stored.displaced)) {
        if (assigned.has(agentId) || !entry || !["office", "canteen", "nap"].includes(entry.zone) ||
            !Number.isFinite(entry.home?.c) || !Number.isFinite(entry.home?.r)) continue;
        displaced[agentId] = {
          zone: entry.zone,
          home: { c: entry.home.c, r: entry.home.r },
        };
        assigned.add(agentId);
      }
    }
    deskPlacements.value = desks;
    displacedHomes.value = displaced;
    if (raw !== JSON.stringify({ version: 1, desks, displaced })) saveDeskPlacements();
  } catch {
    deskPlacements.value = {};
    displacedHomes.value = {};
  }
}

function saveDeskPlacements() {
  const state: StoredDeskPlacementState = {
    version: 1,
    desks: deskPlacements.value,
    displaced: displacedHomes.value,
  };
  try {
    window.localStorage.setItem(DESK_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Storage can be unavailable in private or quota-restricted browser contexts.
  }
}

function reconcileDeskPlacements(agentIds: Set<string>) {
  const desks: Record<string, string> = {};
  const displaced: Record<string, StoredDisplacedHome> = {};
  const assigned = new Set<string>();
  const occupiedHomes = new Set<string>();

  for (const slot of DESK_SLOTS) {
    const agentId = deskPlacements.value[slot.id];
    const key = homeKey(slot.home);
    if (!agentId || !agentIds.has(agentId) || assigned.has(agentId) || occupiedHomes.has(key)) continue;
    desks[slot.id] = agentId;
    assigned.add(agentId);
    occupiedHomes.add(key);
  }
  for (const [agentId, entry] of Object.entries(displacedHomes.value)) {
    if (!agentIds.has(agentId) || assigned.has(agentId) ||
        !["office", "canteen", "nap"].includes(entry.zone) ||
        !Number.isFinite(entry.home?.c) || !Number.isFinite(entry.home?.r)) continue;
    const key = homeKey(entry.home);
    if (occupiedHomes.has(key)) continue;
    displaced[agentId] = { zone: entry.zone, home: { ...entry.home } };
    assigned.add(agentId);
    occupiedHomes.add(key);
  }

  const changed = JSON.stringify({ desks, displaced }) !==
    JSON.stringify({ desks: deskPlacements.value, displaced: displacedHomes.value });
  deskPlacements.value = desks;
  displacedHomes.value = displaced;
  if (changed) saveDeskPlacements();
}

function deskSlotForAgent(agentId: string): DeskSlot | undefined {
  const mapped = DESK_SLOTS.find(slot => deskPlacements.value[slot.id] === agentId);
  if (mapped) return mapped;
  const agent = chars.value.find(char => char.id === agentId);
  if (!agent || agent.zone !== "office") return undefined;
  return DESK_SLOTS.find(slot => sameHome(slot.home, agent.home));
}

function deskAtScreenPoint(mx: number, my: number): DeskSlot | undefined {
  // Desk tops sit at z=10; invert the same camera projection used to draw them.
  const grid = screenToGrid(mx, my, 10);
  let best: DeskSlot | undefined;
  let bestScore = Number.POSITIVE_INFINITY;
  for (const slot of DESK_SLOTS) {
    const left = slot.home.c - slot.width / 2 - 0.35;
    const right = slot.home.c + slot.width / 2 + 0.35;
    const back = slot.home.r - 1.5;
    const front = slot.home.r - 0.05;
    if (grid.c < left || grid.c > right || grid.r < back || grid.r > front) continue;
    const score = Math.hypot(
      (grid.c - slot.home.c) / (slot.width / 2 + 0.35),
      (grid.r - (slot.home.r - 0.775)) / 0.725,
    );
    if (score < bestScore) {
      best = slot;
      bestScore = score;
    }
  }
  return best;
}

function adjustZoom(delta: number) {
  camZoom.value = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Number((camZoom.value + delta).toFixed(2))));
  camPan.value = clampPan(camPan.value.x, camPan.value.y, camZoom.value);
}

function resetCamera() {
  camZoom.value = 1.0;
  camPan.value = { x: 0, y: 0 };
}

function toggleShowAllCodex() {
  showAllCodex.value = !showAllCodex.value;
  syncRealAgents(props.liveAgents);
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
  if (a.provider === "owner") return "#0f172a";
  if (a.provider === "gemini") return "#2563eb";
  if (a.provider === "claude") return "#059669";
  if (a.provider === "chatgpt") return "#10b981";
  return "#0ea5e9";
}

function bossPlacementPriority(a: LiveOfficeAgent, projectRecency: Map<string, number>): number {
  const recency = projectRecency.get(a.projectName) ?? 999;
  const isRecent = recency < 999;
  if (a.resting) return 3000 + recency;
  if (!a.online && !a.busy) return 2000 + recency;
  if (a.provider === "gemini" && isRecent) return 10 + recency;
  if (a.busy) return 20 + recency;
  if (a.roleLabel === "CHAIR" && isRecent) return 30 + recency;
  if (isRecent) return 80 + recency;
  // Online Gemini / Codex / Claude of projects not recently touched -> chill in Canteen (while top 2 Gemini stay on Executive floor if room)
  if (a.provider === "gemini") return 500;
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
  const allBosses = uniqueList
    .filter(a => a.kind === "boss")
    .sort((a, b) => {
      const diff = bossPlacementPriority(a, projectRecency) - bossPlacementPriority(b, projectRecency);
      return diff !== 0 ? diff : a.id.localeCompare(b.id);
    });

  // Exact 3-bosses-per-project rule (1 Codex + 1 Gemini + 1 Claude per project = max 3 * projects):
  // Always pick the single highest-context / most-active representative per (projectPath, provider),
  // even if the only Codex for a project is unresolved, unless "Hiện +N bản phụ" is toggled on.
  const contextScore = (a: LiveOfficeAgent): number => {
    let score = 0;
    if (a.busy) score += 10_000;
    if (a.roleLabel === "CHAIR") score += 5_000;
    if (a.online) score += 2_000;
    if (canonicalRole(a)) score += 1_000;
    if (!a.resting) score += 200;
    score += Math.min(180, (a.currentTask?.length ?? 0));
    return score;
  };
  const bestPerProjectProvider = new Map<string, LiveOfficeAgent>();
  for (const a of allBosses) {
    const key = `${a.projectPath}::${a.provider}`;
    const cur = bestPerProjectProvider.get(key);
    if (!cur || contextScore(a) > contextScore(cur)) {
      bestPerProjectProvider.set(key, a);
    }
  }
  const winners = new Set([...bestPerProjectProvider.values()].map(a => a.id));
  let skippedExtra = 0;
  const bosses = allBosses.filter(a => {
    if (winners.has(a.id)) return true;
    if (showAllCodex.value) return true;
    skippedExtra += 1;
    return false;
  });
  hiddenCodexCount.value = skippedExtra;

  const staff = uniqueList.filter(a => a.kind === "staff").sort((a, b) => a.id.localeCompare(b.id));

  const placementAgentIds = new Set(uniqueList.filter(a => a.kind !== "owner").map(a => a.id));
  if (placementAgentIds.size > 0) reconcileDeskPlacements(placementAgentIds);
  const deskByAgent = new Map<string, DeskSlot>();
  for (const slot of DESK_SLOTS) {
    const agentId = deskPlacements.value[slot.id];
    if (agentId) deskByAgent.set(agentId, slot);
  }
  const reservedDeskIds = new Set(Object.keys(deskPlacements.value));
  const reservedHomes = new Set(Object.values(displacedHomes.value).map(entry => homeKey(entry.home)));
  const availableBossSlots = DESK_SLOTS.filter(slot =>
    slot.wing === "boss" && !reservedDeskIds.has(slot.id) && !reservedHomes.has(homeKey(slot.home)),
  );
  const availableStaffSlots = DESK_SLOTS.filter(slot =>
    slot.wing === "staff" && !reservedDeskIds.has(slot.id) && !reservedHomes.has(homeKey(slot.home)),
  );
  const availableCanteenSlots = CANTEEN_SLOTS.filter(home => !reservedHomes.has(homeKey(home)));
  const availableNapBeds = NAP_BEDS.filter(home => !reservedHomes.has(homeKey(home)));

  let bossIdx = 0;
  let activeGeminiCount = 0;
  let canteenIdx = 0;
  let napIdx = 0;
  let staffIdx = 0;
  let extraStaffDeskIdx = 0;
  let staffOverflowIdx = 0;
  let staffSeed = 30;

  const place = (a: LiveOfficeAgent, requestedHome: TilePt, requestedZone: OfficeZone, seed: number) => {
    const manualDesk = deskByAgent.get(a.id);
    const displaced = displacedHomes.value[a.id];
    const home = manualDesk?.home ?? displaced?.home ?? requestedHome;
    const zone = manualDesk ? "office" : displaced?.zone ?? requestedZone;
    reservedHomes.add(homeKey(home));
    const old = prevById.get(a.id);
    const prev = old && sameBinding(old, a) ? old : undefined;
    const baseState: CharState = zone === "nap" ? "nap"
      : zone === "canteen" ? "canteen"
      : a.resting ? "rest"
      : a.busy ? "type"
      : "idle";
    const pt = toIso(home.c, home.r, 0);
    if (prev) {
      const movedHome = !sameHome(prev.home, home);
      const changedZone = prev.zone !== zone;
      next.push({
        ...prev,
        ...a,
        shirt: shirtFor(a),
        crown: a.kind === "owner" || a.roleLabel === "CHAIR",
        zone,
        home,
        path: changedZone ? [] : prev.path,
        c: (movedHome && (changedZone || prev.path.length === 0)) ? home.c : prev.c,
        r: (movedHome && (changedZone || prev.path.length === 0)) ? home.r : prev.r,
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
        c: home.c,
        r: home.r,
        state: baseState,
        path: [],
        animFrame: seed * 3,
        waitTicks: 0,
        screenX: pt.x,
        screenY: pt.y,
      });
    }
  };

  const napSpot = (startIdx: number): TilePt => {
    let idx = startIdx;
    while (true) {
      let candidate: TilePt;
      if (availableNapBeds.length === 0) {
        candidate = { c: 24 + (idx % 4) * 4.6, r: 22.4 + Math.floor(idx / 4) * 3.2 + 0.4 };
      } else {
        const base = availableNapBeds[idx % availableNapBeds.length]!;
        const layer = Math.floor(idx / availableNapBeds.length);
        candidate = layer === 0 ? base : { c: base.c + layer * 0.9, r: base.r + layer * 0.35 };
      }
      if (!reservedHomes.has(homeKey(candidate))) return candidate;
      idx += 1;
    }
  };

  for (const a of owners) place(a, { c: 4, r: 3.8 }, "office", 0);

  for (const a of bosses) {
    const manualDesk = deskByAgent.get(a.id);
    const displaced = displacedHomes.value[a.id];
    if (manualDesk) {
      place(a, manualDesk.home, "office", bossIdx + 1);
      if (a.provider === "gemini") activeGeminiCount += 1;
      continue;
    }
    if (displaced) {
      place(a, displaced.home, displaced.zone, bossIdx + 10);
      if (displaced.zone === "office" && a.provider === "gemini") activeGeminiCount += 1;
      continue;
    }

    const isRecent = projectRecency.has(a.projectName);
    const shouldNap = a.resting || (!a.online && !a.busy);
    // Keep recently active bosses + at least 1 Gemini on the Executive Floor;
    // send bosses of untouched projects to Canteen (if online) or Nap Room (if resting/offline).
    const keepGeminiOnFloor = a.provider === "gemini" && (isRecent || activeGeminiCount < 2);
    const shouldCanteen = !shouldNap && (
      (hasRecentActivity && !isRecent && !keepGeminiOnFloor && !a.busy) ||
      bossIdx >= availableBossSlots.length
    );

    if (shouldNap) {
      place(a, napSpot(napIdx), "nap", napIdx + 10);
      napIdx += 1;
    } else if (shouldCanteen && canteenIdx < availableCanteenSlots.length) {
      place(a, availableCanteenSlots[canteenIdx]!, "canteen", canteenIdx + 20);
      canteenIdx += 1;
    } else if (!shouldCanteen && bossIdx < availableBossSlots.length) {
      place(a, availableBossSlots[bossIdx]!.home, "office", bossIdx + 1);
      bossIdx += 1;
      if (a.provider === "gemini") activeGeminiCount += 1;
    } else if (canteenIdx < availableCanteenSlots.length) {
      place(a, availableCanteenSlots[canteenIdx]!, "canteen", canteenIdx + 20);
      canteenIdx += 1;
    } else {
      place(a, napSpot(napIdx), "nap", napIdx + 10);
      napIdx += 1;
    }
  }

  const usedBossDeskIds = new Set(availableBossSlots.slice(0, bossIdx).map(slot => slot.id));
  const extraStaffDesks = availableBossSlots.filter(slot => !usedBossDeskIds.has(slot.id));
  for (const a of staff) {
    const manualDesk = deskByAgent.get(a.id);
    const displaced = displacedHomes.value[a.id];
    if (manualDesk) {
      place(a, manualDesk.home, "office", staffSeed++);
      continue;
    }
    if (displaced) {
      place(a, displaced.home, displaced.zone, staffSeed++);
      continue;
    }

    let home: TilePt;
    if (staffIdx < availableStaffSlots.length) {
      home = availableStaffSlots[staffIdx++]!.home;
    } else if (extraStaffDeskIdx < extraStaffDesks.length) {
      home = extraStaffDesks[extraStaffDeskIdx++]!.home;
    } else {
      let overflow = staffOverflowIdx++;
      home = { c: 4.5 + (overflow % 7) * 5.5, r: 18.8 + Math.floor(overflow / 7) * 1.5 };
      while (reservedHomes.has(homeKey(home))) {
        overflow = staffOverflowIdx++;
        home = { c: 4.5 + (overflow % 7) * 5.5, r: 18.8 + Math.floor(overflow / 7) * 1.5 };
      }
    }
    place(a, home, "office", staffSeed++);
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
  chars.value = next;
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
  if (!from || !to || from.id === to.id || from.resting) return;
  from.path = [{ c: to.c, r: Math.min(ROWS - 1.5, to.r + 1.1) }];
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

function zoneLabel(z: OfficeZone): string {
  return z === "office" ? "🏢 Ban Lãnh Đạo" : z === "canteen" ? "☕ Căn Tin & Cà Phê" : "💤 Phòng Ngủ Trưa";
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
  // 1. Check clickable deconflicted name tags first (front-most / selected priority)
  const sortedByDepth = [...visibleChars.value].sort((a, b) => (b.c + b.r) - (a.c + a.r));
  for (const c of sortedByDepth) {
    const lr = c.labelRect;
    if (lr && pt.mx >= lr.x && pt.mx <= lr.x + lr.w && pt.my >= lr.y && pt.my <= lr.y + lr.h) {
      return c;
    }
  }
  // 2. Check character bodies in reverse render order (front-most wins)
  let best: OfficeChar | null = null;
  let bestDist = 26 * Math.max(0.85, Math.sqrt(camZoom.value));
  for (const c of sortedByDepth) {
    const d = Math.min(
      Math.hypot(pt.mx - c.screenX, pt.my - (c.screenY - 12 * camZoom.value)),
      Math.hypot(pt.mx - c.screenX, pt.my - (c.screenY - 24 * camZoom.value)),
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

function settleAgentAtHome(agentId: string) {
  const agent = chars.value.find(char => char.id === agentId);
  if (!agent) return;
  agent.c = agent.home.c;
  agent.r = agent.home.r;
  agent.path = [];
  agent.state = agent.zone === "nap" ? "nap"
    : agent.zone === "canteen" ? "canteen"
    : agent.resting ? "rest"
    : agent.busy ? "type"
    : "idle";
  agent.pendingMode = undefined;
  agent.pendingMsg = undefined;
  agent.targetId = undefined;
  agent.carrying = undefined;
  agent.waitTicks = 0;
}

function moveAgentToDesk(candidate: OfficeChar, target: DeskSlot) {
  const matches = chars.value.filter(char => char.id === candidate.id);
  if (matches.length !== 1) return;
  const source = matches[0]!;
  if (source.kind === "owner" || !sameBinding(candidate, source)) return;

  const sourceDesk = deskSlotForAgent(source.id);
  if (sourceDesk?.id === target.id) return;

  const mappedOccupant = deskPlacements.value[target.id];
  const visibleOccupant = chars.value.find(char =>
    char.id !== source.id && char.zone === "office" && sameHome(char.home, target.home),
  );
  const targetOccupantId = mappedOccupant ?? visibleOccupant?.id;
  if (targetOccupantId === source.id) return;

  const nextDesks = { ...deskPlacements.value };
  const nextDisplaced = { ...displacedHomes.value };
  for (const [deskId, agentId] of Object.entries(nextDesks)) {
    if (agentId === source.id && deskId !== target.id) delete nextDesks[deskId];
  }

  if (targetOccupantId) {
    if (sourceDesk) {
      nextDesks[sourceDesk.id] = targetOccupantId;
      delete nextDisplaced[targetOccupantId];
    } else {
      nextDisplaced[targetOccupantId] = {
        zone: source.zone,
        home: { ...source.home },
      };
    }
  } else if (sourceDesk) {
    delete nextDesks[sourceDesk.id];
  }

  nextDesks[target.id] = source.id;
  delete nextDisplaced[source.id];

  deskPlacements.value = nextDesks;
  displacedHomes.value = nextDisplaced;
  saveDeskPlacements();
  syncRealAgents(props.liveAgents);
  settleAgentAtHome(source.id);
  if (targetOccupantId) settleAgentAtHome(targetOccupantId);
  rafId = requestAnimationFrame(renderOffice);
}

function onCanvasPointerDown(ev: PointerEvent) {
  if (ev.button !== 0 || !ev.isPrimary) return;
  const pt = canvasCoords(ev);
  if (!pt) return;
  const found = hitTestChar(ev);
  if (found) {
    if (selectedId.value !== found.id) chatPrompt.value = "";
    selectedId.value = found.id;
    if (found.kind !== "owner") {
      dragCandidate.value = found;
      dragStart.value = { x: pt.mx, y: pt.my };
      dragPos.value = { x: pt.mx, y: pt.my };
      activePointerId = ev.pointerId;
      try {
        canvasRef.value?.setPointerCapture(ev.pointerId);
      } catch {
        activePointerId = null;
      }
    }
    return;
  }

  // Dragging empty canvas pans the 3D camera (clamped to campus bounds).
  isPanning.value = true;
  panStart.value = { x: pt.mx, y: pt.my, panX: camPan.value.x, panY: camPan.value.y };
  activePointerId = ev.pointerId;
  try {
    canvasRef.value?.setPointerCapture(ev.pointerId);
  } catch {
    activePointerId = null;
  }
}

function onCanvasPointerMove(ev: PointerEvent) {
  if (!ev.isPrimary || (activePointerId !== null && ev.pointerId !== activePointerId)) return;
  const pt = canvasCoords(ev);
  if (!pt) return;
  if (isPanning.value) {
    camPan.value = clampPan(
      panStart.value.panX + (pt.mx - panStart.value.x),
      panStart.value.panY + (pt.my - panStart.value.y),
    );
    return;
  }
  if (dragCandidate.value) {
    const dist = Math.hypot(pt.mx - dragStart.value.x, pt.my - dragStart.value.y);
    if (dist >= 6) {
      dragChar.value = dragCandidate.value;
      hoveredChar.value = null;
    }
    if (dragChar.value) {
      dragPos.value = { x: pt.mx, y: pt.my };
      overChairZone.value = canSetChair(dragChar.value) && isInChairZone(pt.mx, pt.my);
      overDeskId.value = deskAtScreenPoint(pt.mx, pt.my)?.id ?? null;
      return;
    }
  }
  const found = hitTestChar(ev);
  hoveredChar.value = found;
  if (found && canvasRef.value) {
    const rect = canvasRef.value.getBoundingClientRect();
    hoverPos.value = {
      x: Math.min(rect.width - 240, Math.max(8, ev.clientX - rect.left + 14)),
      y: Math.max(8, ev.clientY - rect.top - 84),
    };
  }
}

function clearPointerInteraction(ev: PointerEvent, releaseCapture: boolean) {
  if (activePointerId !== null && ev.pointerId !== activePointerId) return;
  const capturedPointerId = activePointerId;
  activePointerId = null;
  dragCandidate.value = null;
  dragChar.value = null;
  overChairZone.value = false;
  overDeskId.value = null;
  isPanning.value = false;
  const canvas = canvasRef.value;
  if (releaseCapture && capturedPointerId !== null && canvas?.hasPointerCapture(capturedPointerId)) {
    try {
      canvas.releasePointerCapture(capturedPointerId);
    } catch {
      // The browser may already have released capture during cancellation.
    }
  }
}

function onCanvasPointerUp(ev: PointerEvent) {
  if (!ev.isPrimary || (activePointerId !== null && ev.pointerId !== activePointerId)) return;
  const pt = canvasCoords(ev);
  const dragged = dragChar.value;
  if (dragged && pt) {
    if (canSetChair(dragged) && isInChairZone(pt.mx, pt.my)) {
      requestChair(dragged);
    } else if (!isInChairZone(pt.mx, pt.my)) {
      const target = deskAtScreenPoint(pt.mx, pt.my);
      if (target) moveAgentToDesk(dragged, target);
    }
  }
  clearPointerInteraction(ev, true);
}

function onCanvasPointerCancel(ev: PointerEvent) {
  if (ev.isPrimary) clearPointerInteraction(ev, true);
}

function onCanvasLostPointerCapture(ev: PointerEvent) {
  if (ev.isPrimary) clearPointerInteraction(ev, false);
}

function onCanvasWheel(ev: WheelEvent) {
  adjustZoom(ev.deltaY < 0 ? 0.14 : -0.14);
}

function onStageLeave() {
  if (activePointerId !== null) return;
  hoveredChar.value = null;
  dragCandidate.value = null;
  dragChar.value = null;
  overChairZone.value = false;
  overDeskId.value = null;
  isPanning.value = false;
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

function stepAnimation() {
  simTick += 1;
  const speed = 0.14;
  for (const c of chars.value) {
    c.animFrame += 1;
    if (c.bubble) {
      c.bubble.ttl -= 1;
      if (c.bubble.ttl <= 0) c.bubble = undefined;
    }
    if (c.path.length > 0) {
      const next = c.path[0]!;
      const dc = next.c - c.c, dr = next.r - c.r;
      const dist = Math.hypot(dc, dr);
      if (dist <= speed) {
        c.c = next.c; c.r = next.r; c.path.shift();
      } else {
        c.c += (dc / dist) * speed;
        c.r += (dr / dist) * speed;
      }
      if (c.path.length === 0) {
        if (c.pendingMode === "handoff" || c.pendingMode === "talk") {
          c.state = "talk";
          c.carrying = undefined;
          c.bubble = { text: c.pendingMsg ?? "Hoạt động Bridge", ttl: 120, tone: "handoff" };
          c.pendingMode = "return";
          c.waitTicks = 60;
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
        c.path = [{ c: c.home.c, r: c.home.r }];
        c.state = "walk";
      }
    } else if (c.kind === "boss" && (c.zone === "canteen" || c.zone === "nap") && !c.resting && simTick % 160 === (c.animFrame % 160) && Math.random() < 0.18) {
      // Occasional peaceful stroll around the outer garden promenade & back
      const wp = GARDEN_WALK_POINTS[(simTick + c.animFrame) % GARDEN_WALK_POINTS.length]!;
      c.path = [wp];
      c.state = "walk";
      c.pendingMode = "return";
      c.waitTicks = 90;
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
  // Desk legs/base + wood top
  drawIsoBox(ctx, c - w / 2, r - 1.15, w, 0.85, 10, 0, "#b45309", "#78350f", "#92400e");
  // Glowing monitor
  drawIsoBox(ctx, c - 0.35, r - 0.95, 0.7, 0.2, 8, 10, "#1e293b", "#0f172a", (simTick >> 3) % 2 === 0 ? accent : "#22d3ee");
}

function draw3DCanteenTable(ctx: CanvasRenderingContext2D, c: number, r: number) {
  drawIsoBox(ctx, c - 1.0, r - 0.65, 2.0, 1.1, 9, 0, "#d97706", "#9a3412", "#7c2d12");
  // Lunch tray & coffee cup
  drawIsoBox(ctx, c - 0.55, r - 0.35, 0.55, 0.45, 2, 9, "#f8fafc", "#cbd5e1", "#94a3b8");
  drawIsoBox(ctx, c + 0.25, r - 0.25, 0.25, 0.25, 3, 9, "#fef3c7", "#f59e0b", "#b45309");
}

function draw3DNapBed(ctx: CanvasRenderingContext2D, c: number, r: number) {
  // Bed frame
  drawIsoBox(ctx, c - 0.85, r - 0.65, 1.7, 1.15, 5, 0, "#312e81", "#1e1b4b", "#272463");
  // Cozy blanket
  drawIsoBox(ctx, c - 0.2, r - 0.55, 0.95, 0.95, 2, 5, "#4f46e5", "#3730a3", "#4338ca");
  // White pillow
  drawIsoBox(ctx, c - 0.78, r - 0.52, 0.48, 0.88, 3, 5, "#f8fafc", "#cbd5e1", "#e2e8f0");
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
  drawIsoBox(ctx, p.c - 0.35, p.r - 0.35, 0.7, 0.7, 6, 0, "#b45309", "#7c2d12", "#9a3412");
  drawIsoBox(ctx, p.c - 0.5, p.r - 0.5, 1.0, 1.0, 11, 6, "#22c55e", "#15803d", "#16a34a");
}

function draw3DCharacter(ctx: CanvasRenderingContext2D, c: OfficeChar, overrideScreen?: { x: number; y: number }) {
  const s = camZoom.value;
  const pt = overrideScreen ?? toIso(c.c, c.r, c.state === "nap" ? 6 : 0);
  if (!overrideScreen) {
    c.screenX = pt.x;
    c.screenY = pt.y;
  }
  const walking = c.path.length > 0 && !overrideScreen;
  const typing = c.state === "type" && !overrideScreen;
  const sleeping = c.resting || c.state === "nap";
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
  ctx.fillRect(px - 4.5 * s, py - 6 * s, 3.5 * s, 7 * s);
  ctx.fillRect(px + 1 * s, py - 6 * s, 3.5 * s, 7 * s);

  // Shirt body (left/right 3D shading)
  ctx.fillStyle = c.shirt;
  ctx.fillRect(px - 6.5 * s, py - 15 * s, 13 * s, 10 * s);
  ctx.fillStyle = "rgba(0,0,0,0.22)";
  ctx.fillRect(px, py - 15 * s, 6.5 * s, 10 * s);

  // Head
  ctx.fillStyle = c.skin;
  ctx.fillRect(px - 5.5 * s, py - 24 * s, 11 * s, 9 * s);
  ctx.fillStyle = c.hair;
  ctx.fillRect(px - 5.5 * s, py - 25.5 * s, 11 * s, 3.5 * s);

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
  const proj = c.projectName.replace(/^\//, "");
  if (camZoom.value >= 1.5 || c.id === selectedId.value || hoveredChar.value?.id === c.id) {
    return `${agentName(c)} · ${proj}`.slice(0, 26);
  }
  const roleShort = c.provider === "gemini" ? "Gem"
    : c.provider === "claude" ? "Cla"
    : c.provider === "codex" ? (canonicalRole(c) === "codex-cli" ? "CLI" : "Cdx")
    : "GPT";
  return `${roleShort}·${proj.slice(0, 11)}`;
}

function drawDeconflictedLabels(ctx: CanvasRenderingContext2D, list: OfficeChar[]) {
  const s = camZoom.value;
  const fontSize = Math.max(8, Math.min(12, Math.round(8.5 * Math.sqrt(s))));
  ctx.font = `bold ${fontSize}px monospace`;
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
    const tw = Math.max(36, ctx.measureText(text).width + 8);
    const th = fontSize + 5;
    const anchorX = c.screenX;
    const anchorY = c.screenY - 34 * s;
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
    ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
    ctx.strokeStyle = isFocus ? "#fbbf24"
      : c.provider === "gemini" ? "rgba(59,130,246,0.75)"
      : c.provider === "claude" ? "rgba(16,185,129,0.75)"
      : c.crown ? "rgba(251,191,36,0.8)" : "rgba(148,163,184,0.35)";
    ctx.lineWidth = isFocus ? 1.5 : 1;
    ctx.strokeRect(rect.x, rect.y, rect.w, rect.h);
    ctx.fillStyle = c.crown ? "#fde68a" : c.zone === "canteen" ? "#fcd34d" : c.zone === "nap" ? "#93c5fd" : "#f1f5f9";
    ctx.textAlign = "center";
    ctx.fillText(text, rect.x + rect.w / 2, rect.y + rect.h - 3.5);
    ctx.textAlign = "left";
  }
}

function drawBubble(ctx: CanvasRenderingContext2D, c: OfficeChar) {
  if (!c.bubble) return;
  const text = c.bubble.text.slice(0, 34);
  ctx.font = "bold 9px sans-serif";
  const tw = Math.max(52, ctx.measureText(text).width + 12);
  const bx = Math.max(8, Math.min(CANVAS_W - tw - 8, Math.round(c.screenX - tw / 2)));
  const by = Math.max(8, Math.round(c.screenY - 62 * camZoom.value));
  ctx.fillStyle = c.bubble.tone === "handoff" ? "#fef3c7" : "#f8fafc";
  ctx.strokeStyle = c.bubble.tone === "handoff" ? "#d97706" : "#334155";
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.roundRect(bx, by, tw, 18, 5);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = "#0f172a";
  ctx.fillText(text, bx + 6, by + 12);
}

function renderOffice() {
  const canvas = canvasRef.value;
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  // Deep studio backdrop
  const grad = ctx.createLinearGradient(0, 0, 0, CANVAS_H);
  grad.addColorStop(0, "#0b1220");
  grad.addColorStop(1, "#0f1b2d");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, CANVAS_W, CANVAS_H);

  // Outer Courtyard Garden Promenade (walking path around the campus for resting bosses)
  drawIsoBox(ctx, -3.5, -2.5, COLS + 8.5, ROWS + 7.0, 6, -14, "#132a24", "#0a1a16", "#0e221d");
  drawIsoQuad(ctx, -2.6, -1.6, COLS + 4.0, ROWS + 3.6, -7.8, "#1c2e2c", "rgba(52,211,153,0.18)");

  // Main Building 3D Base Slab
  drawIsoBox(ctx, 0, 0, COLS, ROWS, 8, -8, "#1e293b", "#0f172a", "#172033");

  // 4 Distinct Spacious Zone Floors
  // 1. Executive Active Wing
  drawIsoQuad(ctx, 0.4, 0.4, COLS - 0.4, 10.2, 0, "#1e293b", "rgba(148,163,184,0.18)");
  // 2. Staff & Parallel Batch Wing
  drawIsoQuad(ctx, 0.4, 10.8, COLS - 0.4, 19.6, 0, "#162033", "rgba(56,189,248,0.16)");
  // 3. Canteen & Coffee Lounge (Bottom-Left)
  drawIsoQuad(ctx, 0.4, 20.2, 20.8, ROWS - 0.4, 0, "#261f2f", "rgba(251,191,36,0.22)");
  // 4. Nap Room (Bottom-Right)
  drawIsoQuad(ctx, 21.4, 20.2, COLS - 0.4, ROWS - 0.4, 0, "#1a1b38", "rgba(147,197,253,0.22)");

  // Subtle isometric floor grid lines
  ctx.strokeStyle = "rgba(148,163,184,0.055)";
  ctx.lineWidth = 1;
  for (let c = 2; c < COLS; c += 2) {
    const a = toIso(c, 0, 0), b = toIso(c, ROWS, 0);
    ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
  }
  for (let r = 2; r < ROWS; r += 2) {
    const a = toIso(0, r, 0), b = toIso(COLS, r, 0);
    ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
  }

  // Back 3D Architectural Walls
  drawIsoBox(ctx, 0, 0, COLS, 0.45, 22, 0, "#475569", "#334155", "#1e293b");
  drawIsoBox(ctx, 0, 0, 0.45, ROWS, 22, 0, "#475569", "#334155", "#1e293b");

  // Low glass/slate interior 3D room dividers with wide doorways
  drawIsoBox(ctx, 0.5, 10.3, 15, 0.35, 10, 0, "#475569", "#334155", "#1e293b");
  drawIsoBox(ctx, 20.0, 10.3, 21.5, 0.35, 10, 0, "#475569", "#334155", "#1e293b");
  drawIsoBox(ctx, 0.5, 19.7, 15, 0.35, 10, 0, "#475569", "#334155", "#1e293b");
  drawIsoBox(ctx, 20.0, 19.7, 21.5, 0.35, 10, 0, "#475569", "#334155", "#1e293b");
  // Divider between Canteen and Nap Room
  drawIsoBox(ctx, 20.9, 20.2, 0.35, 4.5, 10, 0, "#475569", "#334155", "#1e293b");
  drawIsoBox(ctx, 20.9, 28.0, 0.35, 5.5, 10, 0, "#475569", "#334155", "#1e293b");

  // 👑 Golden 3D Chair Throne Dais (drag-and-drop target)
  const chairDrag = !!dragChar.value && canSetChair(dragChar.value);
  const glowFill = chairDrag
    ? (overChairZone.value ? "rgba(251, 191, 36, 0.42)" : "rgba(251, 191, 36, 0.20)")
    : "rgba(251, 191, 36, 0.09)";
  const glowStroke = chairDrag
    ? (overChairZone.value ? "#fbbf24" : "rgba(251, 191, 36, 0.85)")
    : "rgba(251, 191, 36, 0.4)";
  drawIsoQuad(ctx, CHAIR_GRID.c1, CHAIR_GRID.r1, CHAIR_GRID.c2, CHAIR_GRID.r2, 1, glowFill, glowStroke, chairDrag ? 2.5 : 1.2);
  draw3DDesk(ctx, 4.6, 3.3, 2.6, "#fbbf24");

  // Zone 3D Floor Labels
  const labelAt = (c: number, r: number, text: string, color: string) => {
    const p = toIso(c, r, 2);
    ctx.font = `bold ${Math.max(9, Math.round(10 * Math.sqrt(camZoom.value)))}px monospace`;
    ctx.fillStyle = color;
    ctx.fillText(text, p.x, p.y);
  };
  labelAt(1.8, 7.1, chairDrag ? "👑 THA VAO DAY = CHAIR" : "👑 CHAIR THRONE", "#fbbf24");
  labelAt(11.5, 1.3, "🏢 BAN LANH DAO ACTIVE (GEMINI / CHAIR / ACTIVE)", "rgba(251, 191, 36, 0.88)");
  labelAt(2.2, 11.7, "⚡ SAN NHAN VIEN & BATCH (CHATGPT / GEMINI CHAT)", "rgba(125, 211, 252, 0.85)");
  labelAt(1.8, 21.0, "☕ CAN TIN & CA PHE (DU AN IT DUNG)", "rgba(252, 211, 77, 0.9)");
  labelAt(22.5, 21.0, "💤 PHONG NGU TRUA (CLAUDE / CODEX / SEP NGHI)", "rgba(147, 197, 253, 0.9)");

  const targetDesk = overDeskId.value
    ? DESK_SLOTS.find(slot => slot.id === overDeskId.value)
    : undefined;
  if (dragChar.value && targetDesk) {
    drawIsoQuad(
      ctx,
      targetDesk.home.c - targetDesk.width / 2 - 0.35,
      targetDesk.home.r - 1.5,
      targetDesk.home.c + targetDesk.width / 2 + 0.35,
      targetDesk.home.r - 0.05,
      10.2,
      "rgba(52, 211, 153, 0.24)",
      "#34d399",
      2.2,
    );
  }

  // Draw 3D Furniture sorted by isometric depth (c + r)
  type Drawable = { depth: number; draw: () => void };
  const scene: Drawable[] = [];

  for (const s of BOSS_SLOTS) {
    scene.push({ depth: s.c + s.r - 0.6, draw: () => draw3DDesk(ctx, s.c, s.r, 2.2, "#60a5fa") });
  }
  for (const s of STAFF_SLOTS) {
    scene.push({ depth: s.c + s.r - 0.6, draw: () => draw3DDesk(ctx, s.c, s.r, 1.8, "#34d399") });
  }
  scene.push({ depth: 2.9 + 17.9, draw: () => draw3DCoffeeBar(ctx) });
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

  // Floating dragged agent under cursor
  if (dragChar.value) {
    draw3DCharacter(ctx, dragChar.value, { x: dragPos.value.x, y: dragPos.value.y + 12 * camZoom.value });
  }
}

let timer: number | undefined;
let rafId = 0;

onMounted(() => {
  loadDeskPlacements();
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
  if (activePointerId !== null && canvasRef.value?.hasPointerCapture(activePointerId)) {
    try {
      canvasRef.value.releasePointerCapture(activePointerId);
    } catch {
      // The canvas may already have lost capture.
    }
  }
  activePointerId = null;
  if (timer !== undefined) clearInterval(timer);
  if (rafId) cancelAnimationFrame(rafId);
});
</script>

<style scoped>
.pa-office { display: flex; flex-direction: column; gap: 10px; }
.pa-toolbar { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px; }
.pa-title-wrap { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.pa-title { font-weight: 800; font-size: 0.98rem; color: #f8fafc; }
.pa-badge { font-size: 0.72rem; padding: 2px 9px; border-radius: 999px; background: rgba(59,130,246,0.2); color: #93c5fd; border: 1px solid rgba(59,130,246,0.35); }
.pa-controls { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.pa-filter-group, .pa-zoom-group { display: flex; align-items: center; gap: 4px; }
.pa-pill-btn { padding: 3px 9px; border-radius: 999px; border: 1px solid rgba(148,163,184,0.3); background: rgba(30,41,59,0.75); color: #cbd5e1; font-size: 0.72rem; cursor: pointer; }
.pa-pill-btn--on { background: rgba(59,130,246,0.32); border-color: #60a5fa; color: #f8fafc; font-weight: 700; }
.pa-zoom-val { font-family: monospace; font-size: 0.72rem; min-width: 38px; text-align: center; color: #cbd5e1; }
.pa-subbar { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px; }
.pa-proj-list { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
.pa-proj-pill { font-family: monospace; font-size: 0.71rem; padding: 2px 7px; border-radius: 999px; background: rgba(16,185,129,0.18); color: #6ee7b7; border: 1px solid rgba(16,185,129,0.4); font-weight: 700; }
.pa-live-dot { display: flex; align-items: center; gap: 6px; font-size: 0.73rem; color: #6ee7b7; }
.dot-pulse { width: 8px; height: 8px; border-radius: 999px; background: #10b981; display: inline-block; box-shadow: 0 0 8px #10b981; }
.pa-stage { position: relative; overflow: hidden; border-radius: 12px; border: 1px solid rgba(148,163,184,0.28); background: #0b1120; user-select: none; }
.pa-canvas { display: block; width: 100%; height: auto; margin: 0 auto; cursor: grab; touch-action: none; }
.pa-canvas--dragging, .pa-canvas--panning { cursor: grabbing; }
.pa-tooltip { position: absolute; pointer-events: none; z-index: 10; min-width: 210px; max-width: 290px; padding: 8px 10px; border-radius: 8px; background: rgba(15,23,42,0.96); border: 1px solid rgba(56,189,248,0.6); box-shadow: 0 8px 24px rgba(0,0,0,0.45); font-size: 0.76rem; color: #f8fafc; }
.pa-tt-head { display: flex; justify-content: space-between; align-items: center; gap: 6px; margin-bottom: 3px; }
.pa-tt-proj { font-family: monospace; font-size: 0.7rem; color: #6ee7b7; font-weight: 700; }
.pa-tt-zone { font-size: 0.7rem; color: #fde68a; margin-bottom: 3px; }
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
