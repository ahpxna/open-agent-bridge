<template>
  <div class="company-page">
    <div v-if="error || loadError" class="banner banner--error" role="alert">{{ error || loadError }}</div>
    <div v-if="notice" class="banner banner--ok" role="status">{{ notice }}</div>

    <!-- TIER 1: OWNER (CHỦ TỊCH) -->
    <section class="owner-card">
      <div class="owner-avatar" aria-label="Ông chủ đang ngồi cười">
        <svg viewBox="0 0 120 120" width="96" height="96" role="img">
          <defs>
            <linearGradient id="chairGrad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="#475569" />
              <stop offset="100%" stop-color="#1e293b" />
            </linearGradient>
            <linearGradient id="suitGrad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="#334155" />
              <stop offset="100%" stop-color="#0f172a" />
            </linearGradient>
          </defs>
          <!-- Executive chair back -->
          <rect x="20" y="18" width="80" height="84" rx="18" fill="url(#chairGrad)" stroke="#f59e0b" stroke-width="2.5" />
          <!-- Chubby torso / suit -->
          <ellipse cx="60" cy="96" rx="38" ry="26" fill="url(#suitGrad)" />
          <!-- Shirt V & gold tie -->
          <polygon points="48,74 72,74 60,96" fill="#f8fafc" />
          <polygon points="57,76 63,76 65,94 60,101 55,94" fill="#f59e0b" />
          <!-- Round chubby head -->
          <circle cx="60" cy="52" r="24" fill="#fed7aa" />
          <!-- Hair -->
          <path d="M37,48 C37,30 83,30 83,48 C78,38 42,38 37,48 Z" fill="#1e293b" />
          <!-- Ears -->
          <circle cx="36" cy="54" r="4.5" fill="#fdba74" />
          <circle cx="84" cy="54" r="4.5" fill="#fdba74" />
          <!-- Happy squinting smiling eyes -->
          <path d="M47,50 Q51,45 55,50" fill="none" stroke="#1e293b" stroke-width="2.6" stroke-linecap="round" />
          <path d="M65,50 Q69,45 73,50" fill="none" stroke="#1e293b" stroke-width="2.6" stroke-linecap="round" />
          <!-- Rosy chubby cheeks -->
          <ellipse cx="44" cy="57" rx="4.5" ry="2.8" fill="#fb7185" opacity="0.55" />
          <ellipse cx="76" cy="57" rx="4.5" ry="2.8" fill="#fb7185" opacity="0.55" />
          <!-- Big happy laugh -->
          <path d="M49,59 Q60,71 71,59 Z" fill="#991b1b" />
          <path d="M51,60 Q60,64 69,60" fill="#ffffff" />
          <!-- Crown pin -->
          <polygon points="52,25 56,19 60,24 64,19 68,25" fill="#fbbf24" />
        </svg>
      </div>
      <div class="owner-info">
        <div class="owner-eyebrow">OWNER · CHỦ CÔNG TY</div>
        <h1>Chủ tịch (User)</h1>
        <p class="owner-sub">
          Ra quyết định tối cao · Các Sếp dùng bridge như <strong>hộp đen (black-box)</strong>, tự khớp đúng chat ID nhân viên &amp; tự gắn tool phù hợp.
        </p>
        <div class="owner-stats">
          <span class="pill pill--gold">Chair hiện tại: <strong>{{ data?.state?.defaultChair?.role?.toUpperCase() || "—" }}</strong></span>
          <span class="pill" :class="data?.chatgptOnline ? 'pill--ok' : 'pill--warn'">
            ChatGPT Peer: <strong>{{ data?.chatgptOnline === true ? "Online" : data?.chatgptOnline === false ? "Offline" : "Không rõ" }}</strong>
          </span>
          <span class="pill">Nhân viên có context: <strong>{{ data?.state.staff.length ?? 0 }} / {{ data?.state.poolSize ?? 100 }}</strong></span>
        </div>
      </div>
      <div class="owner-actions">
        <button class="btn" @click="showOffice2D = !showOffice2D">{{ showOffice2D ? "Ẩn Office 2D" : "Hiện Office 2D" }}</button>
        <button class="btn" :disabled="loading || busy || chatSending" @click="load">{{ loading ? "Đang tải…" : "Tải lại" }}</button>
      </div>
    </section>

    <!-- LIVE 2D PIXEL OFFICE (REAL MULTI-PROJECT BRIDGE MONITOR) -->
    <section v-if="showOffice2D" class="section panel">
      <CompanyOffice2D
        :live-agents="data?.liveAgents ?? []"
        :live-activity="data?.liveActivity ?? []"
        :active-projects="data?.activeProjects ?? []"
        :chat-sending="chatSending"
        :chat-feedback="chatFeedback"
        @set-chair="onOfficeSetChair"
        @chat-agent="onOfficeChatAgent"
      />
    </section>

    <!-- TIER 2: FOUR INDEPENDENT BOSS ROLES -->
    <section class="section" :aria-busy="loading || busy || chatSending">
      <div class="section-head">
        <h2>Ban Giám Đốc (4 Sếp) — Đổi Chair</h2>
        <span class="muted">Chọn đúng phiên, danh tính và dự án trước khi gửi lệnh.</span>
      </div>
      <p v-if="loading" class="muted" role="status">Đang tải trạng thái từ máy chủ…</p>
      <div class="boss-grid">
        <article
          v-for="boss in bossCards"
          :key="boss.role"
          class="boss-card"
          :class="{ 'boss-card--chair': boss.isDefaultChair, 'boss-card--resting': boss.resting === true }"
        >
          <div class="boss-top">
            <div>
              <span class="boss-name">{{ boss.name }}</span>
              <span class="boss-title">{{ boss.title }}</span>
            </div>
            <div class="boss-badges">
              <span v-if="boss.isDefaultChair" class="badge badge--chair">CHAIR</span>
              <span v-if="!snapshotReady || !boss.target" class="badge badge--muted">Không khả dụng</span>
              <span v-else-if="boss.resting === true" class="badge badge--rest">ĐANG NGHỈ</span>
              <span v-else class="badge" :class="boss.target.online === true ? 'badge--ok' : 'badge--muted'">
                {{ boss.target.online === true ? "Online" : boss.target.online === false ? "Offline" : "Không rõ" }}
              </span>
            </div>
          </div>
          <p class="boss-duties">{{ boss.duties }}</p>
          <label v-if="boss.targets.length > 1" class="field">
            <span>Đích chính xác</span>
            <select v-model="selectedTargets[boss.role]" class="input" :disabled="controlsLocked">
              <option value="">Chọn phiên / dự án</option>
              <option v-for="target in boss.targets" :key="targetKey(target)" :value="targetKey(target)">
                {{ target.identity }} · {{ target.projectPath }} · {{ target.agentId }} · {{ target.sessionId }}
              </option>
            </select>
          </label>
          <div v-if="boss.target" class="boss-endpoint muted">
            <div>Identity: <code>{{ boss.target.identity }}</code></div>
            <div>Project: <code>{{ boss.target.projectPath }}</code></div>
            <div>Agent: <code>{{ boss.target.agentId }}</code></div>
            <div>Session: <code>{{ boss.target.sessionId }}</code></div>
            <div v-if="boss.target.codexHome">Home: <code>{{ boss.target.codexHome }}</code></div>
          </div>
          <p v-else class="muted">Chưa có đích được xác nhận hoặc chưa chọn phiên. Không gửi lệnh.</p>
          <div class="boss-controls">
            <button
              class="btn btn--primary"
              :disabled="controlsLocked || !boss.target || boss.isSelectedChair"
              @click="setChair(boss.target)"
            >
              {{ boss.isSelectedChair ? "Đang làm Chair" : "Đặt làm Chair" }}
            </button>
            <button
              class="btn"
              :disabled="controlsLocked || !boss.target || boss.resting === undefined"
              @click="toggleRest(boss.target, boss.resting !== true)"
            >
              {{ boss.resting ? "Cho làm lại" : "Cho nghỉ" }}
            </button>
          </div>
          <div class="escalate-row">
            <input v-model="bossChatText[boss.role]" class="input input--sm" placeholder="Tin nhắn riêng…" />
            <button class="btn" :disabled="controlsLocked || !boss.target || !bossChatText[boss.role].trim()" @click="chatBoss(boss.role)">
              Chat
            </button>
          </div>
          <div v-if="boss.role === 'gemini'" class="escalate-row">
            <select v-model="escalateRole" class="input input--sm" aria-label="Sếp nhận escalation" :disabled="controlsLocked">
              <option value="">Chọn Codex</option>
              <option value="codex">Codex Desktop</option>
              <option value="codex-cli">Codex CLI</option>
            </select>
            <input v-model="escalateText" class="input input--sm" placeholder="Việc vướng quyền Mac…" />
            <button class="btn btn--warn" :disabled="controlsLocked || !canEscalate" @click="escalateToCodex">
              Escalate
            </button>
          </div>
        </article>
      </div>
    </section>

    <!-- TIER 3: BLACK-BOX DELEGATION BOX -->
    <section class="section panel">
      <div class="section-head">
        <h2>Bàn Giao Việc Black-Box (1 Nút Bấm)</h2>
        <span class="muted">Backend tự chọn đúng chat ID nhân viên có context sẵn + tự gắn <code>@github</code> / <code>@websearch</code> / <code>@browser</code></span>
      </div>
      <div class="delegate-form">
        <div class="form-row">
          <label class="field">
            <span>Dự án</span>
            <select v-model="form.project" class="input">
              <option v-for="p in projectOptions" :key="p" :value="p">{{ p }}</option>
            </select>
          </label>
          <label class="field">
            <span>Chủ đề / Nhóm việc (tùy chọn)</span>
            <input v-model="form.topic" class="input" placeholder="vd: relay-wake, chatgpt-bind, ui-dashboard" />
          </label>
          <label class="field">
            <span>Nhân viên ưu tiên</span>
            <select v-model="form.prefer" class="input">
              <option value="chatgpt">ChatGPT (mặc định, vô hạn)</option>
              <option value="gemini-chat">Gemini Chat</option>
            </select>
          </label>
        </div>
        <label class="field">
          <span>Yêu cầu giao việc (Sếp chỉ cần nói việc cần làm)</span>
          <textarea
            v-model="form.task"
            class="input textarea"
            rows="2"
            placeholder="vd: Review PR #6 và sửa lỗi TypeScript ở src/gemini-web/company-call.ts…"
          />
        </label>
        <div class="delegate-footer">
          <label class="checkbox">
            <input v-model="form.newChat" type="checkbox" />
            <span>Ép mở chat nhân viên mới (mặc định tái dùng đúng nhân viên đã có context)</span>
          </label>
          <div class="delegate-btns">
            <button class="btn" :disabled="controlsLocked || !form.task.trim()" @click="previewDelegate">Xem trước định tuyến</button>
            <button class="btn btn--primary" :disabled="controlsLocked || !form.task.trim()" @click="sendDelegate">
              Giao việc ngay
            </button>
          </div>
        </div>
        <div v-if="preview" class="preview-box">
          <strong>Định tuyến tự động:</strong>
          <span>{{ preview.reused ? "Tái dùng nhân viên cũ" : "Cấp bot mới từ pool 100" }}</span> ·
          <code>{{ preview.slot.staffId }}</code> ·
          thread <code>{{ preview.slot.thread }}</code> ·
          tools: <code>{{ preview.tools.length ? preview.tools.join(", ") : "chỉ văn bản" }}</code>
        </div>
      </div>
    </section>

    <!-- TIER 4: 100-BOT STAFF POOL -->
    <section class="section panel">
      <div class="section-head">
        <h2>Đội Nhân Viên ({{ data?.state.poolSize ?? 100 }} Bot Pool — ChatGPT &amp; Gemini Chat)</h2>
        <span class="muted">Xanh lá: đang giữ context dự án · Xám: slot dự phòng sẵn sàng cấp mới</span>
      </div>
      <div class="bot-grid" aria-label="100 bot staff pool">
        <div
          v-for="slotIndex in (data?.state.poolSize ?? 100)"
          :key="slotIndex"
          class="bot-cell"
          :class="botCellClass(slotIndex - 1)"
          :title="botCellTitle(slotIndex - 1)"
        >
          {{ slotIndex }}
        </div>
      </div>
      <div v-if="(data?.state.staff.length ?? 0) > 0" class="staff-table-wrap">
        <table class="staff-table">
          <thead>
            <tr>
              <th>Bot ID</th>
              <th>Loại</th>
              <th>Dự án</th>
              <th>Thread / Chat ID</th>
              <th>Context (Topics)</th>
              <th>Tool gần nhất</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="s in data?.state.staff ?? []" :key="s.staffId">
              <td><code>{{ s.staffId }}</code></td>
              <td>{{ s.provider }}</td>
              <td class="mono-sm">{{ shortPath(s.project) }}</td>
              <td><code>{{ s.thread }}</code></td>
              <td>{{ s.topics.slice(0, 5).join(", ") || "—" }}</td>
              <td><code>{{ s.lastTools.join(", ") || "—" }}</code></td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-else class="muted empty-hint">Chưa có nhân viên nào được cấp context. Bấm "Giao việc ngay" ở trên để backend tự cấp và nhớ chat ID.</p>
    </section>

    <!-- TIER 5: AI-FRIENDLY CHEAT-SHEET + 1-PLACE DEBUG LOG -->
    <section class="bottom-grid">
      <div class="panel">
        <div class="section-head">
          <h2>AI Quick-Card (&lt;60 token)</h2>
          <button class="btn btn--sm" @click="copyGuide">Chép</button>
        </div>
        <pre class="guide-box">{{ data?.guide }}</pre>
      </div>
      <div class="panel">
        <div class="section-head">
          <h2>Debug Tập Trung (1 chỗ duy nhất)</h2>
          <span class="muted"><code>runtime/logs/company-router.jsonl</code></span>
        </div>
        <div v-if="(data?.debug.length ?? 0) === 0" class="muted">Chưa có sự kiện nào.</div>
        <ul v-else class="debug-list">
          <li v-for="(d, idx) in data?.debug ?? []" :key="idx">
            <span class="debug-ts">{{ d.ts.slice(11, 19) }}</span>
            <span class="debug-act">{{ d.action }}</span>
            <span class="debug-detail">{{ d.detail }}</span>
          </li>
        </ul>
      </div>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref } from "vue";
import { useControlStore } from "@/stores/control";
import CompanyOffice2D from "@/components/company/CompanyOffice2D.vue";

const control = useControlStore();
const showOffice2D = ref(true);
const loading = ref(false);
const busy = ref(false);
const error = ref("");
const notice = ref("");
const data = ref<any>(null);
const preview = ref<any>(null);
const escalateText = ref("");
const loadError = ref("");
const snapshotReady = ref(false);

const bossRoles = ["claude", "codex", "codex-cli", "gemini"] as const;
type BossRole = typeof bossRoles[number];
type CodexTwin = "desktop" | "cli";
interface BossTarget {
  bossRole: BossRole;
  provider: "claude" | "codex" | "gemini";
  codexTwin?: CodexTwin;
  codexHome?: string;
  agentId: string;
  sessionId: string;
  identity: string;
  projectPath: string;
  online?: boolean;
}
interface BossMetadata {
  role?: unknown;
  bossRole?: unknown;
  provider?: unknown;
  codexTwin?: unknown;
  codexHome?: unknown;
  agentId?: unknown;
  sessionId?: unknown;
  identity?: unknown;
  projectPath?: unknown;
  online?: unknown;
  resting?: unknown;
  isDefaultChair?: unknown;
  title?: unknown;
  duties?: unknown;
  kind?: unknown;
  chatId?: unknown;
  target?: BossMetadata;
  targets?: BossMetadata[];
}
const bossNames: Record<BossRole, string> = {
  claude: "Claude", codex: "Codex Desktop", "codex-cli": "Codex CLI", gemini: "Gemini",
};
const selectedTargets = reactive<Record<BossRole, string>>({ claude: "", codex: "", "codex-cli": "", gemini: "" });
const bossChatText = reactive<Record<BossRole, string>>({ claude: "", codex: "", "codex-cli": "", gemini: "" });
const escalateRole = ref<"" | "codex" | "codex-cli">("");
const chatSending = ref(false);
const chatFeedback = ref("");
const controlsLocked = computed(() => loading.value || busy.value || chatSending.value || !snapshotReady.value);

function canonicalRole(value: unknown): BossRole | undefined {
  if (value === "codex-desktop") return "codex";
  return bossRoles.find(role => role === value);
}

function metadataRole(row: BossMetadata): BossRole | undefined {
  const role = canonicalRole(row.role);
  const explicit = canonicalRole(row.bossRole);
  if ((row.role !== undefined && !role) || (row.bossRole !== undefined && !explicit) || (role && explicit && role !== explicit)) return undefined;
  const resolved = explicit ?? role;
  if (!resolved) return undefined;
  const twin = resolved === "codex" ? "desktop" : resolved === "codex-cli" ? "cli" : undefined;
  if (row.codexTwin !== twin) return undefined;
  const provider = twin ? "codex" : resolved;
  if (row.provider !== undefined && row.provider !== provider) return undefined;
  return resolved;
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value !== "—";
}

function exactTarget(row: BossMetadata): BossTarget | undefined {
  const bossRole = metadataRole(row);
  if (!bossRole || !nonempty(row.agentId) || !nonempty(row.sessionId) ||
      !nonempty(row.identity) || !nonempty(row.projectPath)) return undefined;
  const codexTwin = bossRole === "codex" ? "desktop" : bossRole === "codex-cli" ? "cli" : undefined;
  if (row.chatId !== undefined && row.chatId !== row.sessionId) return undefined;
  if (codexTwin) {
    if (!nonempty(row.codexHome)) return undefined;
    const suffix = codexTwin === "desktop" ? "/.codex" : "/.codex-cli";
    if (!(row.codexHome.startsWith("/") || row.codexHome.startsWith("~/")) ||
        !row.codexHome.endsWith(suffix)) return undefined;
  }
  return {
    bossRole, provider: bossRole === "codex-cli" ? "codex" : bossRole,
    codexTwin, codexHome: codexTwin && nonempty(row.codexHome) ? row.codexHome : undefined,
    agentId: row.agentId, sessionId: row.sessionId, identity: row.identity,
    projectPath: row.projectPath, online: typeof row.online === "boolean" ? row.online : undefined,
  };
}

function targetKey(target: BossTarget): string {
  return JSON.stringify([target.bossRole, target.codexTwin, target.codexHome, target.identity,
    target.projectPath, target.agentId, target.sessionId]);
}

function records(value: unknown): BossMetadata[] {
  return Array.isArray(value) ? value.filter(row => row && typeof row === "object") : [];
}

const bossCards = computed(() => {
  const rows = records(data.value?.bosses);
  const live = records(data.value?.liveAgents).filter(row => row.kind === "boss");
  return bossRoles.map(role => {
    const roleRows = rows.filter(row => metadataRole(row) === role);
    const row = roleRows.length === 1 ? roleRows[0] : undefined;
    const targets = new Map<string, BossTarget>();
    for (const candidate of [...roleRows.flatMap(item => [item, ...records(item.targets), ...(item.target ? [item.target] : [])]), ...live]) {
      const target = exactTarget(candidate);
      if (!target || target.bossRole !== role) continue;
      const key = targetKey(target);
      const prior = targets.get(key);
      // Conflicting status is unknown rather than arbitrarily choosing a row.
      if (prior) {
        targets.set(key, { ...prior, online: prior.online === target.online ? prior.online : undefined });
      } else {
        targets.set(key, target);
      }
    }
    const options = [...targets.values()];
    const selected = selectedTargets[role];
    const target = selected ? targets.get(selected) : options.length === 1 ? options[0] : undefined;
    const chair = data.value?.state?.defaultChair;
    // A role badge is distinct from the exact selected session. Never disable
    // selecting another session merely because its role already holds Chair.
    const isSelectedChair = !!target && snapshotReady.value &&
      canonicalRole(chair?.bossRole ?? chair?.role) === role &&
      (chair?.sessionId ?? chair?.id) === target.sessionId &&
      chair?.agentId === target.agentId && chair?.identity === target.identity &&
      (chair?.projectPath ?? chair?.project) === target.projectPath &&
      chair?.codexTwin === target.codexTwin && chair?.codexHome === target.codexHome;
    return {
      role, name: bossNames[role], title: typeof row?.title === "string" ? row.title : "",
      duties: typeof row?.duties === "string" ? row.duties : "",
      isDefaultChair: snapshotReady.value && row?.isDefaultChair === true,
      isSelectedChair,
      resting: typeof row?.resting === "boolean" ? row.resting : undefined,
      targets: options, target,
    };
  });
});

function selectedBoss(role: BossRole): BossTarget | undefined {
  return bossCards.value.find(card => card.role === role)?.target;
}

const canEscalate = computed(() => {
  const from = selectedBoss("gemini");
  const to = escalateRole.value ? selectedBoss(escalateRole.value) : undefined;
  return !!from && !!to && from.projectPath === to.projectPath && !!escalateText.value.trim();
});

// Never turn a stale or unresolved selection into a provider-only request.
function requireTarget(target: BossTarget | undefined): BossTarget {
  if (controlsLocked.value || !target || !bossCards.value.some(card =>
    card.targets.some(item => targetKey(item) === targetKey(target)))) {
    throw new Error("Đích chưa được xác nhận; hãy tải lại và chọn đúng phiên.");
  }
  return target;
}

function destination(target: BossTarget) {
  const { online: _online, ...endpoint } = target;
  return endpoint;
}

function assertAccepted(result: any) {
  if (!result || result.ok === false || result.error) {
    throw new Error(result?.error ?? "Máy chủ chưa xác nhận thao tác.");
  }
}

const form = reactive({
  project: "/Users/phanan/AgentBridge",
  topic: "",
  prefer: "chatgpt",
  task: "",
  newChat: false,
});

const projectOptions = computed(() => {
  const list = data.value?.projects ?? [];
  return list.length ? list : ["/Users/phanan/AgentBridge", "/Users/phanan/job-apply-os", "/Users/phanan/HackPrinceton"];
});

function shortPath(p: string) {
  return p.replace(/^\/Users\/[^/]+\//, "~/");
}

function botCellClass(idx: number) {
  const s = data.value?.state?.staff?.[idx];
  if (!s) return "bot-cell--empty";
  return s.status === "busy" ? "bot-cell--busy" : "bot-cell--active";
}

function botCellTitle(idx: number) {
  const s = data.value?.state?.staff?.[idx];
  if (!s) return `Bot #${idx + 1}: sẵn sàng`;
  return `${s.staffId} (${s.provider}) · ${shortPath(s.project)} · thread=${s.thread} · topics: ${s.topics.join(", ")}`;
}

async function load() {
  if (loading.value) return false;
  loading.value = true;
  try {
    const snapshot = await control.request("/company");
    if (!snapshot || !snapshot.state || !Array.isArray(snapshot.bosses)) {
      throw new Error("Máy chủ chưa trả trạng thái công ty hợp lệ.");
    }
    data.value = snapshot;
    snapshotReady.value = true;
    loadError.value = "";
    if (snapshot.projects?.length && !snapshot.projects.includes(form.project)) {
      form.project = snapshot.projects[0];
    }
    return true;
  } catch (e: any) {
    snapshotReady.value = false;
    loadError.value = e?.message ?? String(e);
    return false;
  } finally {
    loading.value = false;
  }
}

async function mutateChair(target: BossTarget | undefined, action: "set" | "rest" | "unrest") {
  if (controlsLocked.value) return;
  error.value = "";
  notice.value = "";
  try {
    const exact = requireTarget(target);
    busy.value = true;
    const res = await control.request("/company/chair", {
      ...destination(exact), action, role: exact.bossRole,
      id: exact.sessionId, project: exact.projectPath,
    });
    assertAccepted(res);
    if (await load()) {
      notice.value = typeof res.detail === "string" ? res.detail : "Đã tải trạng thái Chair từ máy chủ.";
    }
  } catch (e: any) {
    error.value = e?.message ?? String(e);
  } finally {
    busy.value = false;
  }
}

function setChair(target: BossTarget | undefined) {
  return mutateChair(target, "set");
}

function toggleRest(target: BossTarget | undefined, rest: boolean) {
  return mutateChair(target, rest ? "rest" : "unrest");
}

// The legacy office component emits only provider/session/project. Resolve
// against the complete snapshot and refuse collisions, never pick by provider.
type OfficeEndpoint = {
  provider: string; chatId: string; projectPath: string;
  bossRole?: string; codexTwin?: CodexTwin; codexHome?: string;
  identity?: string; agentId?: string; sessionId?: string;
};

function resolveOfficeAgent(payload: OfficeEndpoint): BossMetadata {
  if (controlsLocked.value || !nonempty(payload.chatId) || !nonempty(payload.projectPath)) {
    throw new Error("Đích Office chưa được xác nhận.");
  }
  if (payload.bossRole !== undefined && !canonicalRole(payload.bossRole)) {
    throw new Error("Vai trò Office không hợp lệ.");
  }
  const matches = records(data.value?.liveAgents).filter(row =>
    row.provider === payload.provider && row.projectPath === payload.projectPath &&
    (row.chatId ?? row.sessionId) === payload.chatId &&
    (payload.bossRole === undefined || metadataRole(row) === canonicalRole(payload.bossRole)) &&
    (payload.codexTwin === undefined || row.codexTwin === payload.codexTwin) &&
    (payload.codexHome === undefined || row.codexHome === payload.codexHome) &&
    (payload.identity === undefined || row.identity === payload.identity) &&
    (payload.agentId === undefined || row.agentId === payload.agentId) &&
    (payload.sessionId === undefined || row.sessionId === payload.sessionId));
  if (matches.length !== 1) throw new Error("Đích Office không duy nhất; chọn phiên chính xác trên thẻ Sếp.");
  return matches[0]!;
}

async function onOfficeSetChair(payload: { role: string; id: string; project: string } & Partial<OfficeEndpoint>) {
  if (controlsLocked.value) return;
  error.value = "";
  notice.value = "";
  try {
    const provider = payload.role === "codex-cli" || payload.role === "codex-desktop" ? "codex" : payload.role;
    const row = resolveOfficeAgent({
      ...payload, provider, chatId: payload.id, projectPath: payload.project,
      bossRole: payload.bossRole ?? (payload.role === "codex-cli" || payload.role === "codex-desktop" ? payload.role : undefined),
    });
    if (row.kind !== "boss") throw new Error("Đích Office không phải Sếp.");
    const target = exactTarget(row);
    if (!target) throw new Error("Máy chủ chưa cung cấp định danh Sếp chính xác.");
    await setChair(target);
  } catch (e: any) {
    error.value = e?.message ?? String(e);
  }
}

async function sendChat(payload: OfficeEndpoint & { prompt: string }) {
  if (controlsLocked.value) return false;
  chatSending.value = true;
  chatFeedback.value = "";
  error.value = "";
  notice.value = "";
  try {
    const res = await control.request("/company/chat-agent", payload);
    if (res?.ok !== true) throw new Error(res?.error ?? "Không gửi được tin nhắn riêng");
    chatFeedback.value = res.detail || "Máy chủ đã xác nhận gửi tin nhắn.";
    notice.value = chatFeedback.value;
    await load();
    return true;
  } catch (e: any) {
    chatFeedback.value = `Lỗi: ${e?.message ?? String(e)}`;
    error.value = e?.message ?? String(e);
    return false;
  } finally {
    chatSending.value = false;
  }
}

async function chatBoss(role: BossRole) {
  if (controlsLocked.value) return;
  try {
    const target = requireTarget(selectedBoss(role));
    const prompt = bossChatText[role].trim();
    if (prompt && await sendChat({ ...destination(target), chatId: target.sessionId, prompt })) {
      if (bossChatText[role].trim() === prompt) bossChatText[role] = "";
    }
  } catch (e: any) {
    error.value = e?.message ?? String(e);
  }
}

async function onOfficeChatAgent(payload: OfficeEndpoint & { prompt: string }) {
  if (controlsLocked.value) return;
  try {
    const row = resolveOfficeAgent(payload);
    if (row.kind === "boss") {
      const target = requireTarget(exactTarget(row));
      await sendChat({ ...destination(target), chatId: target.sessionId, prompt: payload.prompt });
    } else if (row.kind === "staff") {
      // Keep existing staff chat transport; it is not a boss role.
      await sendChat(payload);
    } else {
      throw new Error("Đích Office không hỗ trợ chat.");
    }
  } catch (e: any) {
    chatFeedback.value = `Lỗi: ${e?.message ?? String(e)}`;
    error.value = e?.message ?? String(e);
  }
}

async function previewDelegate() {
  if (controlsLocked.value) return;
  busy.value = true;
  error.value = "";
  try {
    const res = await control.request("/company/delegate", { ...form, dryRun: true });
    preview.value = res.preview;
  } catch (e: any) {
    error.value = e?.message ?? String(e);
  } finally {
    busy.value = false;
  }
}

async function sendDelegate() {
  if (controlsLocked.value) return;
  busy.value = true;
  error.value = "";
  notice.value = "";
  try {
    const res = await control.request("/company/delegate", { ...form, dryRun: false });
    preview.value = res.match;
    notice.value = res.ok
      ? `Đã giao việc cho ${res.match.slot.staffId} (thread: ${res.match.slot.thread}, tools: ${res.match.tools.join(", ") || "none"}).`
      : `Đã ghi nhận định tuyến ${res.match.slot.staffId}, nhưng peer báo: ${res.dispatchError}`;
    form.task = "";
    await load();
  } catch (e: any) {
    error.value = e?.message ?? String(e);
  } finally {
    busy.value = false;
  }
}

async function escalateToCodex() {
  if (controlsLocked.value || !canEscalate.value || !escalateRole.value) return;
  error.value = "";
  notice.value = "";
  try {
    const from = requireTarget(selectedBoss("gemini"));
    const to = requireTarget(selectedBoss(escalateRole.value));
    if (from.projectPath !== to.projectPath) throw new Error("Hai đích phải cùng dự án.");
    const task = escalateText.value.trim();
    busy.value = true;
    const res = await control.request("/company/escalate", {
      from: from.bossRole, to: to.bossRole, project: to.projectPath, task,
      fromTarget: destination(from), toTarget: destination(to),
    });
    if (res?.ok !== true) throw new Error(res?.error ?? "Escalate thất bại");
    if (escalateText.value.trim() === task) escalateText.value = "";
    if (await load()) notice.value = typeof res.detail === "string" ? res.detail : "Máy chủ đã xác nhận escalation.";
  } catch (e: any) {
    error.value = e?.message ?? String(e);
  } finally {
    busy.value = false;
  }
}

async function copyGuide() {
  if (!data.value?.guide) return;
  try {
    await navigator.clipboard.writeText(data.value.guide);
    notice.value = "Đã chép AI Quick-Card (<60 token).";
  } catch {}
}

let pollTimer: number | undefined;
onMounted(() => {
  void load();
  pollTimer = window.setInterval(() => {
    if (!document.hidden && !busy.value && !chatSending.value && !loading.value) void load();
  }, 5000);
});
onBeforeUnmount(() => {
  if (pollTimer !== undefined) clearInterval(pollTimer);
});
</script>

<style scoped>
.company-page { max-width: 1220px; margin: 0 auto; padding: 20px; display: flex; flex-direction: column; gap: 18px; }
.banner { padding: 10px 14px; border-radius: 8px; font-size: 0.9rem; font-weight: 600; }
.banner--error { background: rgba(239, 68, 68, 0.14); border: 1px solid rgba(239, 68, 68, 0.4); color: #fca5a5; }
.banner--ok { background: rgba(16, 185, 129, 0.14); border: 1px solid rgba(16, 185, 129, 0.4); color: #6ee7b7; }
.owner-card { display: flex; align-items: center; gap: 18px; padding: 18px 22px; border-radius: 14px; background: linear-gradient(135deg, rgba(245, 158, 11, 0.14), rgba(30, 41, 59, 0.7)); border: 1px solid rgba(245, 158, 11, 0.4); }
.owner-avatar { flex-shrink: 0; border-radius: 14px; overflow: hidden; background: rgba(15, 23, 42, 0.6); padding: 4px; }
.owner-info { flex: 1; }
.owner-eyebrow { font-size: 0.72rem; letter-spacing: 0.08em; color: #fbbf24; font-weight: 700; }
.owner-info h1 { margin: 2px 0 4px; font-size: 1.45rem; }
.owner-sub { margin: 0 0 10px; font-size: 0.9rem; opacity: 0.88; }
.owner-stats { display: flex; flex-wrap: wrap; gap: 8px; }
.pill { padding: 4px 10px; border-radius: 999px; font-size: 0.78rem; background: rgba(148, 163, 184, 0.15); border: 1px solid rgba(148, 163, 184, 0.28); }
.pill--gold { background: rgba(245, 158, 11, 0.18); border-color: rgba(245, 158, 11, 0.45); color: #fde68a; }
.pill--ok { background: rgba(16, 185, 129, 0.16); border-color: rgba(16, 185, 129, 0.4); color: #6ee7b7; }
.pill--warn { background: rgba(239, 68, 68, 0.16); border-color: rgba(239, 68, 68, 0.4); color: #fca5a5; }
.section { display: flex; flex-direction: column; gap: 10px; }
.section-head { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; flex-wrap: wrap; }
.section-head h2 { margin: 0; font-size: 1.05rem; }
.muted { font-size: 0.8rem; opacity: 0.72; }
.panel { padding: 16px; border-radius: 12px; background: rgba(30, 41, 59, 0.45); border: 1px solid rgba(148, 163, 184, 0.22); }
.boss-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 14px; }
.boss-card { padding: 16px; border-radius: 12px; background: rgba(30, 41, 59, 0.55); border: 1px solid rgba(148, 163, 184, 0.25); display: flex; flex-direction: column; gap: 10px; }
.boss-card--chair { border-color: rgba(245, 158, 11, 0.7); box-shadow: 0 0 0 1px rgba(245, 158, 11, 0.25); }
.boss-card--resting { opacity: 0.68; }
.boss-top { display: flex; justify-content: space-between; gap: 8px; align-items: flex-start; }
.boss-name { display: block; font-size: 1.1rem; font-weight: 700; }
.boss-title { display: block; font-size: 0.82rem; color: #93c5fd; }
.boss-badges { display: flex; gap: 6px; flex-wrap: wrap; }
.badge { padding: 2px 8px; border-radius: 999px; font-size: 0.68rem; font-weight: 700; }
.badge--chair { background: #f59e0b; color: #111827; }
.badge--rest { background: #64748b; color: #fff; }
.badge--ok { background: rgba(16, 185, 129, 0.22); color: #6ee7b7; }
.badge--muted { background: rgba(148, 163, 184, 0.2); color: #cbd5e1; }
.boss-duties { margin: 0; font-size: 0.85rem; line-height: 1.45; opacity: 0.88; flex: 1; }
.boss-controls { display: flex; gap: 8px; flex-wrap: wrap; }
.boss-endpoint { overflow-wrap: anywhere; }
.escalate-row .input { min-width: 0; }
.escalate-row { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 4px; }
.delegate-form { display: flex; flex-direction: column; gap: 10px; }
.form-row { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 10px; }
.field { display: flex; flex-direction: column; gap: 4px; font-size: 0.8rem; }
.input { padding: 8px 10px; border-radius: 8px; border: 1px solid rgba(148, 163, 184, 0.3); background: rgba(15, 23, 42, 0.75); color: inherit; font-size: 0.86rem; }
.input--sm { padding: 6px 8px; font-size: 0.8rem; flex: 1; }
.textarea { resize: vertical; font-family: inherit; }
.delegate-footer { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; }
.checkbox { display: flex; align-items: center; gap: 6px; font-size: 0.82rem; }
.delegate-btns { display: flex; gap: 8px; }
.preview-box { padding: 8px 12px; border-radius: 8px; background: rgba(59, 130, 246, 0.14); border: 1px solid rgba(59, 130, 246, 0.35); font-size: 0.84rem; }
.btn { padding: 7px 12px; border-radius: 8px; border: 1px solid rgba(148, 163, 184, 0.35); background: rgba(51, 65, 85, 0.6); color: inherit; cursor: pointer; font-size: 0.82rem; font-weight: 600; }
.btn:disabled { opacity: 0.45; cursor: not-allowed; }
.btn--primary { background: #2563eb; border-color: #3b82f6; color: #fff; }
.btn--warn { background: #d97706; border-color: #f59e0b; color: #fff; }
.btn--sm { padding: 4px 9px; font-size: 0.75rem; }
.bot-grid { display: grid; grid-template-columns: repeat(20, minmax(0, 1fr)); gap: 4px; }
.bot-cell { height: 24px; border-radius: 5px; display: flex; align-items: center; justify-content: center; font-size: 0.64rem; font-family: var(--font-mono); }
.bot-cell--empty { background: rgba(148, 163, 184, 0.1); color: rgba(148, 163, 184, 0.55); }
.bot-cell--active { background: rgba(16, 185, 129, 0.28); border: 1px solid rgba(16, 185, 129, 0.6); color: #a7f3d0; font-weight: 700; }
.bot-cell--busy { background: rgba(245, 158, 11, 0.3); border: 1px solid rgba(245, 158, 11, 0.7); color: #fde68a; font-weight: 700; }
.staff-table-wrap { overflow-x: auto; margin-top: 8px; }
.staff-table { width: 100%; border-collapse: collapse; font-size: 0.82rem; }
.staff-table th, .staff-table td { text-align: left; padding: 7px 8px; border-bottom: 1px solid rgba(148, 163, 184, 0.16); }
.mono-sm { font-family: var(--font-mono); font-size: 0.76rem; }
.empty-hint { margin: 6px 0 0; }
.bottom-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 14px; }
.guide-box { margin: 0; white-space: pre-wrap; font-family: var(--font-mono); font-size: 0.78rem; padding: 10px; border-radius: 8px; background: rgba(15, 23, 42, 0.7); line-height: 1.5; }
.debug-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; max-height: 180px; overflow-y: auto; font-size: 0.78rem; }
.debug-list li { display: flex; gap: 8px; align-items: baseline; }
.debug-ts { font-family: var(--font-mono); opacity: 0.6; }
.debug-act { font-family: var(--font-mono); font-weight: 700; color: #93c5fd; }
.debug-detail { opacity: 0.9; }
</style>
