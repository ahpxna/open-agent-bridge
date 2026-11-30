<template>
  <div class="pa-office">
    <div class="pa-toolbar">
      <div class="pa-title-wrap">
        <span class="pa-title">Pixel Agents Office</span>
        <span class="pa-badge">Live BFS · Walking · Handoffs · Speech Bubbles</span>
      </div>
      <div class="pa-controls">
        <button class="pa-btn" @click="triggerRandomHandoff">Mô phỏng bàn giao</button>
        <button class="pa-btn" @click="triggerTeamChat">Cho nhân sự nói chuyện</button>
        <button class="pa-btn" :class="{ 'pa-btn--active': autoSim }" @click="autoSim = !autoSim">
          {{ autoSim ? "Tự sinh hoạt: BẬT" : "Tự sinh hoạt: TẮT" }}
        </button>
      </div>
    </div>

    <div class="pa-stage">
      <canvas
        ref="canvasRef"
        :width="COLS * TILE"
        :height="ROWS * TILE"
        class="pa-canvas"
        @click="onCanvasClick"
      />
    </div>

    <!-- Interactive Character Inspector + Direct Talk / Handoff Bar -->
    <div class="pa-bottom">
      <div class="pa-inspector">
        <template v-if="selectedChar">
          <div class="pa-ins-head">
            <strong>{{ selectedChar.name }}</strong>
            <span class="pa-role">{{ selectedChar.roleLabel }}</span>
            <span class="pa-state">{{ stateLabel(selectedChar.state) }}</span>
          </div>
          <div class="pa-ins-meta">
            <span>{{ selectedChar.subtitle }}</span>
          </div>
          <div class="pa-talk-row">
            <select v-model="talkTargetId" class="pa-input pa-select">
              <option v-for="c in otherChars" :key="c.id" :value="c.id">
                Tới {{ c.name }} ({{ c.roleLabel }})
              </option>
            </select>
            <input
              v-model="talkText"
              class="pa-input pa-text"
              placeholder="Nhắn / bàn giao việc (vd: Nộp PR #7, kiểm tra giúp mình)..."
              @keydown.enter="sendOfficeInteraction('handoff')"
            />
            <button class="pa-btn pa-btn--primary" :disabled="!talkTargetId" @click="sendOfficeInteraction('handoff')">
              Đi bàn giao
            </button>
            <button class="pa-btn" :disabled="!talkTargetId" @click="sendOfficeInteraction('talk')">
              Nói chuyện
            </button>
          </div>
        </template>
        <div v-else class="pa-hint">
          Bấm vào bất kỳ nhân vật nào trong văn phòng (Chủ tịch, Claude, Codex, Gemini, hoặc nhân viên ChatGPT/Gemini) để xem trạng thái, cho đi bàn giao việc hoặc nói chuyện qua lại.
        </div>
      </div>

      <div class="pa-feed">
        <div class="pa-feed-title">Nhật ký văn phòng (Đi lại &amp; Bàn giao)</div>
        <ul class="pa-feed-list">
          <li v-for="(ev, i) in feed" :key="i">
            <span class="pa-ts">{{ ev.ts }}</span>
            <span>{{ ev.text }}</span>
          </li>
        </ul>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";

interface BossView {
  role: string;
  name: string;
  isDefaultChair: boolean;
  resting: boolean;
  online: boolean;
}
interface StaffView {
  staffId: string;
  provider: string;
  thread?: string;
  project?: string;
  lastTask?: string;
  status: "idle" | "busy";
}
interface DebugEvent {
  ts: string;
  action: string;
  detail: string;
}

const props = defineProps<{
  bosses: BossView[];
  staff: StaffView[];
  poolSize: number;
  chatgptOnline: boolean;
  debugEvents?: DebugEvent[];
}>();

const TILE = 24;
const COLS = 38;
const ROWS = 18;

type Dir = "down" | "up" | "left" | "right";
type CharState = "idle" | "walk" | "type" | "read" | "handoff" | "talk" | "rest";

interface TilePt {
  c: number;
  r: number;
}

interface OfficeChar {
  id: string;
  name: string;
  roleLabel: string;
  subtitle: string;
  kind: "owner" | "boss" | "staff";
  shirt: string;
  hair: string;
  skin: string;
  crown?: boolean;
  home: TilePt;
  x: number;
  y: number;
  dir: Dir;
  state: CharState;
  path: TilePt[];
  animFrame: number;
  carrying?: { color: string; label: string };
  bubble?: { text: string; ttl: number; tone?: "normal" | "handoff" | "reply" };
  targetId?: string;
  pendingMode?: "handoff" | "talk" | "return";
  pendingMsg?: string;
  idleTimer: number;
}

const canvasRef = ref<HTMLCanvasElement | null>(null);
const autoSim = ref(true);
const selectedId = ref<string>("gemini");
const talkTargetId = ref<string>("codex");
const talkText = ref("");
const feed = ref<Array<{ ts: string; text: string }>>([]);

// Walkability grid (true = blocked)
const blocked: boolean[][] = Array.from({ length: ROWS }, () => Array(COLS).fill(false));
const desks: Array<{ c: number; r: number; w: number; label?: string; screenOn?: boolean }> = [];
const plants: TilePt[] = [
  { c: 1, r: 1 }, { c: 36, r: 1 }, { c: 1, r: 16 }, { c: 36, r: 16 },
  { c: 9, r: 6 }, { c: 28, r: 6 }, { c: 28, r: 12 },
];

function buildOfficeMap() {
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      blocked[r]![c] = r === 0 || r === ROWS - 1 || c === 0 || c === COLS - 1;
    }
  }
  // Divider wall between Executive Suite (top rows 1..5) and Staff Bullpen (rows 7..16) with 3 wide doorways
  for (let c = 1; c < COLS - 1; c++) {
    const isDoor = (c >= 4 && c <= 6) || (c >= 17 && c <= 20) || (c >= 31 && c <= 33);
    if (!isDoor) blocked[6]![c] = true;
  }
  // Executive desks (Owner + 3 Bosses)
  desks.length = 0;
  const execDesks = [
    { c: 3, r: 2, w: 3, label: "OWNER" },
    { c: 11, r: 2, w: 3, label: "CLAUDE" },
    { c: 19, r: 2, w: 3, label: "CODEX" },
    { c: 27, r: 2, w: 3, label: "GEMINI" },
  ];
  for (const d of execDesks) {
    desks.push(d);
    for (let dx = 0; dx < d.w; dx++) blocked[d.r]![d.c + dx] = true;
  }
  // Staff Bullpen desks (2 clusters x 4 desks = 8 visible active workstations with wide aisles for BFS walking)
  const staffDeskCoords = [
    { c: 3, r: 9 }, { c: 8, r: 9 }, { c: 13, r: 9 }, { c: 18, r: 9 },
    { c: 3, r: 13 }, { c: 8, r: 13 }, { c: 13, r: 13 }, { c: 18, r: 13 },
  ];
  for (const d of staffDeskCoords) {
    desks.push({ c: d.c, r: d.r, w: 2 });
    blocked[d.r]![d.c] = true;
    blocked[d.r]![d.c + 1] = true;
  }
  // Meeting / Coffee Lounge table on right side (cols 29..34, rows 10..12)
  for (let c = 30; c <= 33; c++) {
    blocked[11]![c] = true;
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

  const dirs = [
    { c: 1, r: 0 }, { c: -1, r: 0 }, { c: 0, r: 1 }, { c: 0, r: -1 },
  ];
  let found: TilePt | null = null;
  while (q.length > 0) {
    const cur = q.shift()!;
    if (cur.c === gc && cur.r === gr) {
      found = cur;
      break;
    }
    for (const d of dirs) {
      const nc = cur.c + d.c;
      const nr = cur.r + d.r;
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
  const candidates = [
    { c: target.c, r: target.r + 1 },
    { c: target.c + 1, r: target.r },
    { c: target.c - 1, r: target.r },
    { c: target.c, r: target.r - 1 },
  ];
  for (const pt of candidates) {
    if (pt.c > 0 && pt.c < COLS - 1 && pt.r > 0 && pt.r < ROWS - 1 && !blocked[pt.r]?.[pt.c]) {
      return pt;
    }
  }
  return { c: target.c, r: Math.min(ROWS - 2, target.r + 1) };
}

const chars = ref<OfficeChar[]>([]);

function pushFeed(text: string) {
  const now = new Date();
  const ts = now.toTimeString().slice(0, 8);
  feed.value = [{ ts, text }, ...feed.value].slice(0, 14);
}

function initCharacters() {
  const bossList = props.bosses.length
    ? props.bosses
    : [
        { role: "claude", name: "Claude", isDefaultChair: false, resting: true, online: false },
        { role: "codex", name: "Codex", isDefaultChair: false, resting: false, online: true },
        { role: "gemini", name: "Gemini", isDefaultChair: true, resting: false, online: true },
      ];

  const list: OfficeChar[] = [
    {
      id: "owner",
      name: "Chủ tịch",
      roleLabel: "Owner",
      subtitle: "Chủ công ty · Ra quyết định tối cao",
      kind: "owner",
      shirt: "#1e293b",
      hair: "#0f172a",
      skin: "#fed7aa",
      crown: true,
      home: { c: 4, r: 3 },
      x: 4 * TILE,
      y: 3 * TILE,
      dir: "down",
      state: "idle",
      path: [],
      animFrame: 0,
      idleTimer: 120,
    },
  ];

  const bossHomes: Record<string, { home: TilePt; shirt: string; hair: string }> = {
    claude: { home: { c: 12, r: 3 }, shirt: "#059669", hair: "#78350f" },
    codex: { home: { c: 20, r: 3 }, shirt: "#7c3aed", hair: "#1e1b4b" },
    gemini: { home: { c: 28, r: 3 }, shirt: "#2563eb", hair: "#0f172a" },
  };

  for (const b of bossList) {
    const cfg = bossHomes[b.role] ?? { home: { c: 20, r: 3 }, shirt: "#3b82f6", hair: "#111827" };
    list.push({
      id: b.role,
      name: b.name,
      roleLabel: b.isDefaultChair ? "CHAIR" : b.resting ? "Nghỉ" : "Boss",
      subtitle: b.isDefaultChair ? "Đang chủ trì điều phối công ty" : b.resting ? "Đang nghỉ ngơi" : "Sẵn sàng nhận escalate & review",
      kind: "boss",
      shirt: b.resting ? "#64748b" : cfg.shirt,
      hair: cfg.hair,
      skin: "#fde68a",
      crown: b.isDefaultChair,
      home: cfg.home,
      x: cfg.home.c * TILE,
      y: cfg.home.r * TILE,
      dir: "up",
      state: b.resting ? "rest" : "type",
      path: [],
      animFrame: 0,
      idleTimer: 90 + Math.floor(Math.random() * 80),
    });
  }

  const staffHomes: TilePt[] = [
    { c: 3, r: 10 }, { c: 8, r: 10 }, { c: 13, r: 10 }, { c: 18, r: 10 },
    { c: 3, r: 14 }, { c: 8, r: 14 }, { c: 13, r: 14 }, { c: 18, r: 14 },
  ];
  const staffPalette = ["#10b981", "#0ea5e9", "#f59e0b", "#ec4899", "#14b8a6", "#6366f1", "#22c55e", "#38bdf8"];
  const realStaff = props.staff.slice(0, 8);
  const count = Math.max(realStaff.length, 6);

  for (let i = 0; i < count; i++) {
    const s = realStaff[i];
    const home = staffHomes[i]!;
    const id = s?.staffId ?? `bot-gpt-00${i + 1}`;
    const name = s ? s.staffId : i < 4 ? `GPT-${i + 1}` : `Gem-${i - 3}`;
    const provider = s?.provider ?? (i < 4 ? "chatgpt" : "gemini-chat");
    list.push({
      id,
      name,
      roleLabel: provider === "chatgpt" ? "ChatGPT Staff" : "Gemini Staff",
      subtitle: s ? `${s.thread ?? "thread"} · ${s.lastTask ?? "sẵn sàng"}` : "Nhân viên trong pool 100 bot",
      kind: "staff",
      shirt: staffPalette[i % staffPalette.length]!,
      hair: i % 2 === 0 ? "#1e293b" : "#713f12",
      skin: i % 3 === 0 ? "#fed7aa" : "#fde68a",
      home,
      x: home.c * TILE,
      y: home.r * TILE,
      dir: "up",
      state: s?.status === "busy" || i % 2 === 0 ? "type" : "read",
      path: [],
      animFrame: i * 5,
      idleTimer: 60 + Math.floor(Math.random() * 140),
    });
  }

  chars.value = list;
  pushFeed("Văn phòng Pixel Agents đã sẵn sàng — nhân sự đang làm việc tại bàn.");
}

const selectedChar = computed(() => chars.value.find(c => c.id === selectedId.value));
const otherChars = computed(() => chars.value.filter(c => c.id !== selectedId.value));

function stateLabel(st: CharState): string {
  const map: Record<CharState, string> = {
    idle: "Rảnh / Đứng nghỉ",
    walk: "Đang đi lại",
    type: "Đang code / gõ máy",
    read: "Đang đọc tài liệu",
    handoff: "Đang đi bàn giao",
    talk: "Đang trao đổi",
    rest: "Đang nghỉ phép",
  };
  return map[st];
}

function dispatchWalkInteraction(fromId: string, toId: string, mode: "handoff" | "talk", message: string) {
  const from = chars.value.find(c => c.id === fromId);
  const to = chars.value.find(c => c.id === toId);
  if (!from || !to || from.id === to.id || from.state === "rest") return;

  const startTile = { c: Math.round(from.x / TILE), r: Math.round(from.y / TILE) };
  const destTile = nearestWalkableBeside({ c: Math.round(to.x / TILE), r: Math.round(to.y / TILE) });
  const path = findPath(startTile, destTile);
  from.path = path;
  from.state = mode === "handoff" ? "handoff" : "walk";
  from.targetId = to.id;
  from.pendingMode = mode;
  from.pendingMsg = message;
  from.carrying = mode === "handoff" ? { color: "#fbbf24", label: "PR" } : undefined;
  from.bubble = {
    text: mode === "handoff" ? `Đem sang ${to.name}...` : `Qua hỏi ${to.name} xíu`,
    ttl: 110,
    tone: mode === "handoff" ? "handoff" : "normal",
  };
  pushFeed(mode === "handoff" ? `${from.name} đang đi bàn giao cho ${to.name}: "${message}"` : `${from.name} đi sang nói chuyện với ${to.name}`);
}

function sendOfficeInteraction(mode: "handoff" | "talk") {
  if (!selectedChar.value || !talkTargetId.value) return;
  const msg = talkText.value.trim() || (mode === "handoff" ? "Nộp kết quả đã chạy test xanh!" : "Trao đổi nhanh về task này nhé!");
  dispatchWalkInteraction(selectedChar.value.id, talkTargetId.value, mode, msg);
  talkText.value = "";
}

function triggerRandomHandoff() {
  const active = chars.value.filter(c => c.state !== "rest" && c.kind === "staff");
  const bosses = chars.value.filter(c => c.state !== "rest" && (c.kind === "boss" || c.kind === "owner"));
  if (!active.length || !bosses.length) return;
  const staff = active[Math.floor(Math.random() * active.length)]!;
  const boss = bosses[Math.floor(Math.random() * bosses.length)]!;
  const samples = [
    "Nộp báo cáo @github xong!",
    "Fix TS + Vitest xanh hết rồi!",
    "Gửi kết quả audit 10 luồng!",
    "Xong bản vá worker.py rồi sếp!",
  ];
  dispatchWalkInteraction(staff.id, boss.id, "handoff", samples[Math.floor(Math.random() * samples.length)]!);
}

function triggerTeamChat() {
  const active = chars.value.filter(c => c.state !== "rest");
  if (active.length < 2) return;
  const a = active[Math.floor(Math.random() * active.length)]!;
  const others = active.filter(c => c.id !== a.id);
  const b = others[Math.floor(Math.random() * others.length)]!;
  const lines = [
    "Chỗ này cắt bớt token được nè!",
    "Kiểm tra giúp mình đoạn bridge_batch!",
    "Codex vừa đề xuất gộp file này!",
    "Đang mở @github check repo chung nhé!",
  ];
  dispatchWalkInteraction(a.id, b.id, "talk", lines[Math.floor(Math.random() * lines.length)]!);
}

function onCanvasClick(ev: MouseEvent) {
  const canvas = canvasRef.value;
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  const mx = ((ev.clientX - rect.left) / rect.width) * canvas.width;
  const my = ((ev.clientY - rect.top) / rect.height) * canvas.height;
  let closest: OfficeChar | undefined;
  let minD = 32;
  for (const c of chars.value) {
    const cx = c.x + TILE / 2;
    const cy = c.y + TILE / 2;
    const d = Math.hypot(mx - cx, my - cy);
    if (d < minD) {
      minD = d;
      closest = c;
    }
  }
  if (closest) {
    selectedId.value = closest.id;
    const nextOther = chars.value.find(c => c.id !== closest!.id && c.state !== "rest");
    if (nextOther) talkTargetId.value = nextOther.id;
  }
}

let simTick = 0;

function stepSimulation() {
  simTick += 1;
  const speed = 2.4;

  for (const c of chars.value) {
    c.animFrame += 1;
    if (c.bubble) {
      c.bubble.ttl -= 1;
      if (c.bubble.ttl <= 0) c.bubble = undefined;
    }
    if (c.state === "rest") continue;

    // Move along BFS path
    if (c.path.length > 0) {
      const next = c.path[0]!;
      const tx = next.c * TILE;
      const ty = next.r * TILE;
      const dx = tx - c.x;
      const dy = ty - c.y;
      if (Math.abs(dx) > Math.abs(dy)) c.dir = dx > 0 ? "right" : "left";
      else if (Math.abs(dy) > 0.1) c.dir = dy > 0 ? "down" : "up";

      const dist = Math.hypot(dx, dy);
      if (dist <= speed) {
        c.x = tx;
        c.y = ty;
        c.path.shift();
      } else {
        c.x += (dx / dist) * speed;
        c.y += (dy / dist) * speed;
      }

      // Arrived at destination!
      if (c.path.length === 0) {
        if (c.pendingMode === "handoff" || c.pendingMode === "talk") {
          const target = chars.value.find(o => o.id === c.targetId);
          const msg = c.pendingMsg ?? "Xong việc rồi!";
          c.state = "talk";
          c.carrying = undefined;
          c.bubble = { text: msg, ttl: 120, tone: c.pendingMode === "handoff" ? "handoff" : "normal" };
          if (target && target.state !== "rest") {
            const reply = c.pendingMode === "handoff" ? "Nhận rồi, để mình duyệt!" : "OK, hợp lý đó!";
            target.bubble = { text: reply, ttl: 120, tone: "reply" };
            pushFeed(`${c.name} → ${target.name}: "${msg}" | ${target.name}: "${reply}"`);
          }
          c.pendingMode = "return";
          c.idleTimer = 75;
        } else if (c.pendingMode === "return") {
          c.pendingMode = undefined;
          c.targetId = undefined;
          c.dir = c.kind === "owner" ? "down" : "up";
          c.state = c.kind === "owner" ? "idle" : "type";
          c.idleTimer = 140 + Math.floor(Math.random() * 140);
        } else {
          c.state = "idle";
          c.idleTimer = 90;
        }
      }
      continue;
    }

    // Idle / return timer
    c.idleTimer -= 1;
    if (c.idleTimer <= 0) {
      if (c.pendingMode === "return") {
        const cur = { c: Math.round(c.x / TILE), r: Math.round(c.y / TILE) };
        c.path = findPath(cur, c.home);
        c.state = "walk";
        if (c.path.length === 0) {
          c.pendingMode = undefined;
          c.state = c.kind === "owner" ? "idle" : "type";
          c.idleTimer = 150;
        }
      } else if (autoSim.value && Math.random() < 0.28) {
        if (c.kind === "staff" && Math.random() < 0.55) {
          // Walk to coffee lounge or hand off to Gemini/Codex
          if (Math.random() < 0.5) {
            const bosses = chars.value.filter(b => b.kind === "boss" && b.state !== "rest");
            const boss = bosses[Math.floor(Math.random() * bosses.length)];
            if (boss) {
              dispatchWalkInteraction(c.id, boss.id, "handoff", "Báo cáo tiến độ task!");
              continue;
            }
          }
          const lounge = { c: 29 + Math.floor(Math.random() * 5), r: 9 + Math.floor(Math.random() * 4) };
          if (!blocked[lounge.r]?.[lounge.c]) {
            c.path = findPath({ c: Math.round(c.x / TILE), r: Math.round(c.y / TILE) }, lounge);
            c.state = "walk";
            c.pendingMode = "return";
            c.bubble = { text: "Ra pha cà phê xíu", ttl: 80 };
            continue;
          }
        }
        c.state = c.state === "type" ? "read" : "type";
        c.idleTimer = 120 + Math.floor(Math.random() * 140);
      } else {
        c.idleTimer = 100 + Math.floor(Math.random() * 100);
      }
    }
  }
}

function drawDesk(ctx: CanvasRenderingContext2D, d: { c: number; r: number; w: number; label?: string }) {
  const x = d.c * TILE;
  const y = d.r * TILE;
  const w = d.w * TILE;
  // Wood desk top
  ctx.fillStyle = "#92400e";
  ctx.fillRect(x + 1, y + 4, w - 2, TILE - 6);
  ctx.fillStyle = "#b45309";
  ctx.fillRect(x + 2, y + 4, w - 4, 4);
  // Pixel monitor
  const mx = x + Math.floor(w / 2) - 7;
  ctx.fillStyle = "#0f172a";
  ctx.fillRect(mx, y + 1, 14, 10);
  ctx.fillStyle = (simTick >> 3) % 2 === 0 ? "#38bdf8" : "#22d3ee";
  ctx.fillRect(mx + 2, y + 3, 10, 6);
  if (d.label) {
    ctx.fillStyle = "rgba(248,250,252,0.85)";
    ctx.font = "bold 9px monospace";
    ctx.fillText(d.label, x + 4, y - 3);
  }
}

function drawCharacter(ctx: CanvasRenderingContext2D, c: OfficeChar) {
  const cx = Math.round(c.x + TILE / 2);
  const cy = Math.round(c.y + TILE / 2);
  const walking = c.path.length > 0;
  const typing = c.state === "type";
  const step = walking ? Math.sin(c.animFrame * 0.35) * 2.5 : 0;
  const bob = typing ? Math.sin(c.animFrame * 0.4) * 0.9 : walking ? Math.abs(Math.sin(c.animFrame * 0.35)) * -1.8 : 0;

  // Selection ring
  if (c.id === selectedId.value) {
    ctx.strokeStyle = "#fbbf24";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.ellipse(cx, cy + 9, 10, 4.5, 0, 0, Math.PI * 2);
    ctx.stroke();
  }

  // Shadow
  ctx.fillStyle = "rgba(0,0,0,0.35)";
  ctx.fillRect(cx - 6, cy + 7, 12, 3);

  // Legs (animated walk)
  ctx.fillStyle = "#1e293b";
  ctx.fillRect(cx - 4, Math.round(cy + 3 + step * 0.5), 3, 5);
  ctx.fillRect(cx + 1, Math.round(cy + 3 - step * 0.5), 3, 5);

  // Torso
  const py = Math.round(cy + bob);
  ctx.fillStyle = c.shirt;
  ctx.fillRect(cx - 6, py - 4, 12, 8);

  // Arms (typing or carrying parcel)
  ctx.fillStyle = c.skin;
  if (typing) {
    const armOff = (c.animFrame >> 2) % 2 === 0 ? -1 : 1;
    ctx.fillRect(cx - 8, py - 2 + armOff, 2, 4);
    ctx.fillRect(cx + 6, py - 2 - armOff, 2, 4);
  } else {
    ctx.fillRect(cx - 8, py - 2, 2, 5);
    ctx.fillRect(cx + 6, py - 2, 2, 5);
  }

  // Head + Hair
  ctx.fillStyle = c.skin;
  ctx.fillRect(cx - 5, py - 12, 10, 8);
  ctx.fillStyle = c.hair;
  ctx.fillRect(cx - 5, py - 13, 10, 3);

  // Eyes
  ctx.fillStyle = "#0f172a";
  if (c.state === "rest") {
    ctx.fillRect(cx - 3, py - 8, 2, 1);
    ctx.fillRect(cx + 1, py - 8, 2, 1);
  } else {
    ctx.fillRect(cx - 3, py - 9, 2, 2);
    ctx.fillRect(cx + 1, py - 9, 2, 2);
  }

  // Crown for Owner / Chair
  if (c.crown) {
    ctx.fillStyle = "#fbbf24";
    ctx.fillRect(cx - 4, py - 16, 8, 3);
    ctx.fillRect(cx - 4, py - 18, 2, 2);
    ctx.fillRect(cx - 1, py - 18, 2, 2);
    ctx.fillRect(cx + 2, py - 18, 2, 2);
  }

  // Carrying handoff document parcel
  if (c.carrying) {
    ctx.fillStyle = c.carrying.color;
    ctx.fillRect(cx + 5, py - 6, 8, 7);
    ctx.fillStyle = "#0f172a";
    ctx.fillRect(cx + 6, py - 4, 6, 1);
    ctx.fillRect(cx + 6, py - 2, 4, 1);
  }

  // Name tag
  ctx.fillStyle = "rgba(15,23,42,0.78)";
  ctx.fillRect(cx - 22, cy + 11, 44, 10);
  ctx.fillStyle = c.crown ? "#fde68a" : "#e2e8f0";
  ctx.font = "bold 8px monospace";
  ctx.textAlign = "center";
  ctx.fillText(c.name.slice(0, 8), cx, cy + 19);
  ctx.textAlign = "left";
}

function drawBubble(ctx: CanvasRenderingContext2D, c: OfficeChar) {
  if (!c.bubble) return;
  const text = c.bubble.text.slice(0, 30);
  ctx.font = "bold 9px sans-serif";
  const tw = Math.max(44, ctx.measureText(text).width + 12);
  const bx = Math.max(6, Math.min(COLS * TILE - tw - 6, Math.round(c.x + TILE / 2 - tw / 2)));
  const by = Math.max(4, Math.round(c.y - 30));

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

function renderOffice() {
  const canvas = canvasRef.value;
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  const w = canvas.width;
  const h = canvas.height;

  // Floor: Executive carpet (top) + warm wooden tiles (bullpen) + lounge rug
  ctx.fillStyle = "#1e293b";
  ctx.fillRect(0, 0, w, 6 * TILE);
  ctx.fillStyle = "#172033";
  ctx.fillRect(0, 6 * TILE, w, h - 6 * TILE);
  // Lounge carpet
  ctx.fillStyle = "rgba(16, 185, 129, 0.12)";
  ctx.fillRect(28 * TILE, 8 * TILE, 8 * TILE, 7 * TILE);

  // Subtle tile grid
  ctx.strokeStyle = "rgba(148,163,184,0.07)";
  ctx.lineWidth = 1;
  for (let c = 0; c <= COLS; c++) {
    ctx.beginPath(); ctx.moveTo(c * TILE, 0); ctx.lineTo(c * TILE, h); ctx.stroke();
  }
  for (let r = 0; r <= ROWS; r++) {
    ctx.beginPath(); ctx.moveTo(0, r * TILE); ctx.lineTo(w, r * TILE); ctx.stroke();
  }

  // Walls
  ctx.fillStyle = "#334155";
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      if (r === 0 || r === ROWS - 1 || c === 0 || c === COLS - 1 || (r === 6 && blocked[r]?.[c])) {
        ctx.fillRect(c * TILE, r * TILE, TILE, TILE);
        ctx.fillStyle = "#475569";
        ctx.fillRect(c * TILE, r * TILE, TILE, 4);
        ctx.fillStyle = "#334155";
      }
    }
  }

  // Zone labels
  ctx.fillStyle = "rgba(251, 191, 36, 0.7)";
  ctx.font = "bold 10px monospace";
  ctx.fillText("PHONG LANH DAO (OWNER & 3 BOSSES)", 2 * TILE, TILE - 6);
  ctx.fillStyle = "rgba(148, 163, 184, 0.75)";
  ctx.fillText("KHU NHAN VIEN (CHATGPT / GEMINI STAFF)", 2 * TILE, 8 * TILE - 6);
  ctx.fillStyle = "rgba(110, 231, 183, 0.75)";
  ctx.fillText("LOUNGE / HOP NHANH", 29 * TILE, 8 * TILE - 6);

  // Coffee lounge table
  ctx.fillStyle = "#78350f";
  ctx.fillRect(30 * TILE, 11 * TILE + 2, 4 * TILE, TILE - 4);
  ctx.fillStyle = "#fbbf24";
  ctx.fillRect(31 * TILE + 4, 11 * TILE + 6, 5, 6); // coffee mug

  // Plants
  for (const p of plants) {
    const px = p.c * TILE + 12;
    const py = p.r * TILE + 12;
    ctx.fillStyle = "#9a3412";
    ctx.fillRect(px - 5, py + 2, 10, 7);
    ctx.fillStyle = "#16a34a";
    ctx.beginPath();
    ctx.arc(px, py - 2, 8, 0, Math.PI * 2);
    ctx.fill();
  }

  // Desks
  for (const d of desks) drawDesk(ctx, d);

  // Y-sorted characters for proper depth overlap
  const sorted = [...chars.value].sort((a, b) => a.y - b.y);
  for (const c of sorted) drawCharacter(ctx, c);
  // Speech bubbles always on top
  for (const c of sorted) drawBubble(ctx, c);
}

let timer: number | undefined;
let rafId = 0;

onMounted(() => {
  buildOfficeMap();
  initCharacters();
  renderOffice();
  timer = window.setInterval(() => {
    if (document.hidden) return;
    stepSimulation();
    rafId = requestAnimationFrame(renderOffice);
  }, 50); // 20 FPS smooth pixel animation
});

watch(() => props.debugEvents?.[0]?.ts, (ts) => {
  if (!ts || !props.debugEvents?.length) return;
  const ev = props.debugEvents[0]!;
  if (ev.action === "delegate") {
    dispatchWalkInteraction("gemini", chars.value.find(c => c.kind === "staff")?.id ?? "bot-gpt-001", "handoff", "Giao việc mới!");
  } else if (ev.action === "escalate") {
    dispatchWalkInteraction("gemini", "codex", "handoff", "Escalate việc cần quyền Mac!");
  }
});

onBeforeUnmount(() => {
  if (timer !== undefined) clearInterval(timer);
  if (rafId) cancelAnimationFrame(rafId);
});
</script>

<style scoped>
.pa-office { display: flex; flex-direction: column; gap: 10px; }
.pa-toolbar { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px; }
.pa-title-wrap { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.pa-title { font-weight: 800; font-size: 0.98rem; color: #f8fafc; }
.pa-badge { font-size: 0.72rem; padding: 2px 8px; border-radius: 999px; background: rgba(59,130,246,0.2); color: #93c5fd; border: 1px solid rgba(59,130,246,0.35); }
.pa-controls { display: flex; gap: 6px; flex-wrap: wrap; }
.pa-stage { overflow-x: auto; border-radius: 10px; border: 1px solid rgba(148,163,184,0.28); background: #0f172a; }
.pa-canvas { display: block; width: 100%; max-width: 912px; height: auto; margin: 0 auto; cursor: pointer; image-rendering: pixelated; }
.pa-bottom { display: grid; grid-template-columns: 1.4fr 1fr; gap: 10px; }
@media (max-width: 820px) { .pa-bottom { grid-template-columns: 1fr; } }
.pa-inspector, .pa-feed { padding: 10px 12px; border-radius: 10px; background: rgba(15,23,42,0.65); border: 1px solid rgba(148,163,184,0.22); }
.pa-ins-head { display: flex; align-items: center; gap: 8px; margin-bottom: 4px; }
.pa-role { font-size: 0.72rem; padding: 1px 7px; border-radius: 999px; background: rgba(245,158,11,0.2); color: #fde68a; font-weight: 700; }
.pa-state { font-size: 0.72rem; padding: 1px 7px; border-radius: 999px; background: rgba(16,185,129,0.2); color: #6ee7b7; }
.pa-ins-meta { font-size: 0.8rem; opacity: 0.8; margin-bottom: 8px; }
.pa-talk-row { display: flex; gap: 6px; flex-wrap: wrap; }
.pa-input { padding: 6px 8px; border-radius: 7px; border: 1px solid rgba(148,163,184,0.3); background: rgba(30,41,59,0.85); color: #f8fafc; font-size: 0.8rem; }
.pa-select { min-width: 145px; }
.pa-text { flex: 1; min-width: 160px; }
.pa-btn { padding: 6px 10px; border-radius: 7px; border: 1px solid rgba(148,163,184,0.35); background: rgba(51,65,85,0.65); color: #f8fafc; font-size: 0.78rem; font-weight: 600; cursor: pointer; }
.pa-btn--primary { background: #2563eb; border-color: #3b82f6; }
.pa-btn--active { background: rgba(16,185,129,0.25); border-color: rgba(16,185,129,0.55); color: #a7f3d0; }
.pa-hint { font-size: 0.8rem; opacity: 0.78; line-height: 1.45; }
.pa-feed-title { font-size: 0.76rem; font-weight: 700; opacity: 0.85; margin-bottom: 6px; }
.pa-feed-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; max-height: 92px; overflow-y: auto; font-size: 0.75rem; }
.pa-feed-list li { display: flex; gap: 6px; }
.pa-ts { font-family: monospace; opacity: 0.55; flex-shrink: 0; }
</style>
