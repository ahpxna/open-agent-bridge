<template>
  <div class="company-page">
    <div v-if="error || notice" class="banner-stack">
      <div v-if="error" class="banner banner--error" role="alert">
        <span class="banner-icon" aria-hidden="true">⚠️</span>
        <span class="banner-text">{{ error }}</span>
        <button class="banner-close" type="button" aria-label="Đóng lỗi" @click="error = ''">×</button>
      </div>
      <div v-if="notice" class="banner banner--ok" aria-live="polite">
        <span class="banner-icon" aria-hidden="true">✅</span>
        <span class="banner-text">{{ notice }}</span>
        <button class="banner-close" type="button" aria-label="Đóng thông báo" @click="notice = ''">×</button>
      </div>
    </div>

    <header class="office-header">
      <div class="office-brand">
        <RouterLink to="/" aria-label="Về dashboard" title="Về dashboard">
          <svg viewBox="0 0 32 32" width="29" height="29" fill="none" aria-hidden="true">
            <path d="m2 10 14-7 14 7-14 7z" fill="#8bf5d2"/>
            <path d="m2 15 14 7 14-7M2 21l14 7 14-7" stroke="#5ec4fc" stroke-width="3" stroke-linejoin="round"/>
          </svg>
          Agent Bridge
        </RouterLink>
        <span class="office-slash">/</span>
        <h1>Văn phòng</h1>
      </div>
      <div class="owner-actions">
        <span class="sync" :class="{ delayed: stale || status !== 'Trực tiếp' }" role="status">
          <i/>{{ status }} <time v-if="lastSync">{{ new Date(lastSync).toLocaleTimeString('vi-VN') }}</time>
        </span>
        <button class="btn btn--sm reload" :disabled="loading" @click="load" title="Cập nhật ngay" aria-label="Tải lại">
          <svg width="16" height="16" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" fill="none" aria-hidden="true">
            <path d="M21 4v6h-6M20 10a8.5 8.5 0 1 0-.6 6"/>
          </svg>
        </button>
        <button class="btn btn--sm" @click="controls?.scrollIntoView({block:'start'})">Điều hành ↓</button>
      </div>
    </header>
    <div v-if="loadError" role="alert" class="banner banner--error">
      {{ loadError }} · Đang thử kết nối lại{{ lastSync ? ". Đang hiển thị bản cập nhật gần nhất." : "…" }}
    </div>
    <!-- LIVE 3D ISOMETRIC OFFICE (REAL MULTI-PROJECT BRIDGE MONITOR) -->
    <section v-if="showOffice2D" class="section">
      <CompanyOffice2D
        :live-agents="data?.liveAgents ?? []"
        :live-activity="activity"
        :active-projects="data?.activeProjects ?? []"
        :chat-sending="chatSending"
        :chat-feedback="chatFeedback"
        :chair-sending="busy"
        :chair-feedback="chairFeedback"
        @set-chair="onOfficeSetChair"
        @chat-agent="onOfficeChatAgent"
      />
    </section>

    <section class="section chair-section">
      <div class="section-head">
        <h2>Chair theo dự án</h2>
        <span class="form-hint">Mỗi dự án có chair riêng. Dự án chưa chọn sẽ dùng chair mặc định.</span>
      </div>
      <div class="chair-table-wrap" style="overflow-x:auto">
        <table class="chair-table">
          <thead>
            <tr><th>Dự án</th><th>Chair hiện tại</th><th>Đổi sang</th><th>Thao tác</th></tr>
          </thead>
          <tbody>
            <tr v-for="row in chairRows" :key="row.project">
              <td :title="row.project === 'all' ? 'Dự án chưa có chair riêng' : shortPath(row.project)"><strong>{{ row.label }}</strong></td>
              <td>
                <template v-if="row.chair">
                  <span>{{ roleName(row.chair.role) }} · {{ row.chair.id.slice(-8) }}</span>
                  <span v-if="chatName(chairAgent(row.chair.id))" class="chair-chat-title"> · {{ chatName(chairAgent(row.chair.id)) }}</span>
                  <span v-if="chairAgent(row.chair.id)?.busy" class="badge badge--ok">Đang làm</span>
                  <span v-if="data?.state.resting.includes(row.chair.role)" class="badge badge--rest">Đang nghỉ</span>
                </template>
                <span v-else class="muted">Theo mặc định ({{ roleName(data?.state.defaultChair.role ?? '') }})</span>
              </td>
              <td>
                <select v-if="row.candidates.length" :value="chairPick[row.project] ?? ''" @change="chairPick[row.project] = ($event.target as HTMLSelectElement).value" class="input input--sm" :disabled="formBusy">
                  <option value="" disabled>Chọn chat…</option>
                  <option v-for="a in row.candidates" :key="a.sessionId" :value="a.sessionId">
                    {{ roleName(a.bossRole ?? '') }} · {{ chairTitle(a) }}{{ a.busy ? ' (đang làm)' : a.online ? ' (online)' : '' }}
                  </option>
                </select>
                <span v-else class="form-hint">Chưa có chat nào của dự án này</span>
              </td>
              <td>
                <div class="chair-actions">
                  <button class="btn btn--primary btn--sm" :disabled="formBusy || !chairPick[row.project] || chairPick[row.project] === row.chair?.id" @click="applyChair(row.project)">Đặt làm chair</button>
                  <button v-if="row.project !== 'all' && row.chair" class="btn btn--sm" :disabled="formBusy" @click="clearProjectChair(row.project)">Về mặc định</button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- TIER 1 (TOP): 4 BOSSES (BAN GIÁM ĐỐC) -->
    <section class="section boss-section" ref="controls">
      <div class="section-head">
        <div class="top-head-left">
          <h2>Điều hành</h2>
          <div class="owner-stats">
            <span class="pill pill--gold">Chair riêng: <strong>{{ Object.keys(data?.state.projectChairs ?? {}).length }} dự án</strong></span>
            <span class="pill" :class="data?.chatgptOnline ? 'pill--ok' : 'pill--warn'">
              ChatGPT: <strong>{{ data?.chatgptOnline ? "Online" : "Offline" }}</strong>
            </span>
            <span class="pill">Staff: <strong>{{ data?.state.staff.length ?? 0 }} / {{ data?.state.poolSize ?? 100 }}</strong></span>
          </div>
        </div>
        <div class="owner-actions">
          <button class="btn btn--sm" :disabled="quotaRefreshing" @click="refreshQuotaNow">
            {{ quotaRefreshing ? "Đang đọc Quota…" : "Đọc lại quota" }}
          </button>
          <button class="btn btn--sm" @click="showOffice2D = !showOffice2D">{{ showOffice2D ? "Ẩn bản đồ" : "Hiện bản đồ" }}</button>
        </div>
      </div>
      <p v-if="busy" class="form-hint" role="status">Đang xử lý thao tác điều khiển…</p>
      <div class="boss-grid">
        <article
          v-for="boss in data?.bosses ?? []"
          :key="boss.role"
          class="boss-card"
          :class="{ 'boss-card--resting': boss.resting }"
        >
          <div class="boss-top">
            <div>
              <span class="boss-name">{{ boss.name }}</span>
              <span class="boss-title">{{ boss.title }}</span>
            </div>
            <div class="boss-badges">
              <span v-if="chairProjects(boss.role).length" class="badge badge--chair" :title="chairProjects(boss.role).map(projectLabel).join(', ')">CHAIR × {{ chairProjects(boss.role).length }}</span>
              <span v-if="boss.resting" class="badge badge--rest">ĐANG NGHỈ</span>
              <span v-else class="badge" :class="boss.online ? 'badge--ok' : 'badge--muted'">
                {{ boss.online ? "Online" : "Chờ lệnh" }}
              </span>
            </div>
          </div>
          <p class="boss-duties">{{ boss.duties }}</p>
          <div class="quota-box mono-sm" :class="{ 'quota-box--warn': boss.quotaInfo?.reached, 'quota-box--stale': boss.quotaInfo?.stale }">
            <div class="quota-row">
              <span class="quota-tag">{{ quotaBadge(boss.quotaInfo) }}</span>
              <span class="quota-text">{{ formatQuotaLine(boss) }}</span>
              <button
                class="quota-spin-btn"
                :class="{ 'quota-spin-btn--spinning': quotaRefreshing }"
                :disabled="quotaRefreshing"
                :title="`Tải lại usage realtime cho ${boss.name}`"
                @click="refreshQuotaNow"
              >
                ↻
              </button>
            </div>
            <div v-if="boss.codexHome || boss.quotaInfo?.at || boss.quotaInfo?.primaryResetsAt" class="quota-meta">
              <span v-if="boss.codexHome"><code>{{ shortPath(boss.codexHome) }}</code></span>
              <span v-if="boss.quotaInfo?.at"> · cập nhật {{ formatAge(boss.quotaInfo.at) }}</span>
              <span v-if="boss.quotaInfo?.primaryResetsAt"> · reset {{ formatReset(boss.quotaInfo.primaryResetsAt) }}</span>
            </div>
          </div>
          <div class="boss-controls" :aria-busy="busy">
            <button
              class="btn"
              :disabled="formBusy"
              @click="toggleRest(boss.role, !boss.resting)"
            >
              {{ boss.resting ? "Cho làm lại" : "Cho nghỉ" }}
            </button>
          </div>
          <form v-if="boss.role === 'gemini'" class="escalate-box" :aria-busy="busy" @submit.prevent="escalateToCodex">
            <span class="escalate-label">Escalate quyền Mac</span>
            <label class="field">
              <span>Sếp nhận</span>
              <select v-model="escalateTarget" class="input input--sm" :disabled="formBusy">
                <option value="codex">Codex Desktop</option>
                <option value="codex-cli">Codex CLI</option>
              </select>
            </label>
            <label class="field">
              <span>Việc cần hỗ trợ</span>
              <input v-model="escalateText" class="input input--sm"
                placeholder="vd: git push…" :disabled="formBusy" required />
            </label>
            <p class="form-hint">Dự án đang chọn: <strong>{{ form.project || "Chưa chọn" }}</strong></p>
            <button type="submit" class="btn btn--warn btn--sm" :disabled="!canEscalate">
              {{ formBusy ? "Đang xử lý…" : "Escalate" }}
            </button>
            <p v-if="!formBusy && !canEscalate" class="form-hint" role="status">
              Chọn dự án, Sếp nhận và nhập việc cần hỗ trợ.
            </p>
          </form>
        </article>
      </div>
    </section>

    <!-- TIER 2.5: DIRECT PRIVATE CHAT WITH ANY SPECIFIC BOSS OR STAFF -->
    <section class="section panel">
      <div class="section-head">
        <h2>Chat Riêng Với 1 Sếp / Nhân Viên Cụ Thể</h2>
        <span class="muted">Chọn trực tiếp đúng Sếp (Claude / Codex Desktop / Codex CLI / Gemini) hoặc Nhân viên (ChatGPT / Gemini Chat) theo Chat ID</span>
      </div>
      <form class="delegate-form" :aria-busy="chatSending" @submit.prevent="sendDirectChat">
        <div class="form-row">
          <label class="field">
            <span>Chọn Agent đích (Sếp hoặc Nhân viên)</span>
            <select v-model="directAgentId" class="input" :disabled="formBusy" required>
              <option value="" disabled>-- Chọn 1 Sếp hoặc Nhân viên --</option>
              <option v-for="a in chatableAgents" :key="a.id" :value="a.id">
                {{ a.kind === 'boss' ? '[SẾP]' : '[NV]' }} {{ a.name }} · {{ a.projectName }} · {{ a.chatId }}
              </option>
            </select>
          </label>
        </div>
        <span v-if="selectedDirectAgent?.provider === 'gemini'" class="muted">Gemini Task không hỗ trợ gửi riêng; hãy dùng TASK thông thường với đúng Gemini Chat ID.</span>
        <div class="direct-chat-row">
          <label class="field direct-chat-field">
            <span>Tin nhắn riêng</span>
            <input v-model="directPrompt" class="input"
              placeholder="Nhập tin nhắn…" :disabled="formBusy || !selectedDirectAgent" required />
          </label>
          <button type="submit" class="btn btn--primary" :disabled="!canSendDirectChat">
            {{ chatSending ? "Đang gửi…" : "Gửi riêng" }}
          </button>
        </div>
        <p v-if="!formBusy && !canSendDirectChat" class="form-hint" role="status">Chọn Agent và nhập tin nhắn.</p>
        <div
          v-if="chatFeedback"
          class="inline-feedback"
          :class="chatFeedback.startsWith('Lỗi') ? 'inline-feedback--err' : 'inline-feedback--ok'"
          role="status"
        >
          {{ chatFeedback.startsWith('Lỗi') ? '⚠️' : '✅' }} {{ chatFeedback }}
        </div>
      </form>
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
            <select v-model="form.project" class="input" :disabled="formBusy">
              <option v-for="p in projectOptions" :key="p" :value="p">{{ p }}</option>
            </select>
          </label>
          <label class="field">
            <span>Chủ đề / Nhóm việc (tùy chọn)</span>
            <input v-model="form.topic" class="input" :disabled="formBusy" placeholder="vd: relay-wake, chatgpt-bind, ui-dashboard" />
          </label>
          <label class="field">
            <span>Nhân viên ưu tiên</span>
            <select v-model="form.prefer" class="input" :disabled="formBusy">
              <option value="chatgpt">ChatGPT (mặc định, vô hạn)</option>
              <option value="gemini-chat">Gemini Chat</option>
            </select>
          </label>
        </div>
        <label class="field">
          <span>Yêu cầu giao việc (Sếp chỉ cần nói việc cần làm)</span>
          <textarea
            v-model="form.task"
            :disabled="formBusy"
            class="input textarea"
            rows="2"
            placeholder="vd: Review PR #6 và sửa lỗi TypeScript ở src/gemini-web/company-call.ts…"
          />
        </label>
        <div class="delegate-footer">
          <label class="checkbox">
            <input v-model="form.newChat" type="checkbox" :disabled="formBusy" />
            <span>Ép mở chat nhân viên mới (mặc định tái dùng đúng nhân viên đã có context)</span>
          </label>
          <div class="delegate-btns">
            <button class="btn" :disabled="!canDelegate" @click="previewDelegate">Xem trước định tuyến</button>
            <button class="btn btn--primary" :disabled="!canDelegate" @click="sendDelegate">
              {{ formBusy ? "Đang xử lý…" : "Giao việc ngay" }}
            </button>
          </div>
        </div>
        <p v-if="!formBusy && !canDelegate" class="form-hint" role="status">Chọn dự án, nhân viên ưu tiên và nhập yêu cầu giao việc.</p>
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
import { computed, reactive, ref, watch } from "vue";
import { useControlStore } from "@/stores/control";
import CompanyOffice2D from "@/components/company/CompanyOffice2D.vue";

import { useCompanyLive } from "@/components/company/useCompanyLive";

const control = useControlStore();
const controls = ref<HTMLElement>();
const { data, load, loading, loadError, status, activity, lastSync, stale, now } = useCompanyLive();
const showOffice2D = ref(true);

const quotaRefreshing = ref(false);
const busy = ref(false);
const error = ref("");
const notice = ref("");

const preview = ref<any>(null);
const escalateTarget = ref<"codex" | "codex-cli">("codex");
const escalateText = ref("");
const chatSending = ref(false);
const chatFeedback = ref("");
const chairFeedback = ref("");
const directAgentId = ref("");
const directPrompt = ref("");

const form = reactive({
  project: "",
  topic: "",
  prefer: "chatgpt",
  task: "",
  newChat: false,
});

type Chair = { role: string; id: string };
type ChairAgent = {
  kind: string;
  provider: string;
  bossRole?: string;
  sessionId?: string;
  projectPath?: string;
  projectName?: string;
  online: boolean;
  busy: boolean;
  currentTask?: string;
  codexTwin?: string;
  codexHome?: string;
};
type ChairRow = { project: string; label: string; chair?: Chair; candidates: ChairAgent[] };

const chairPick = reactive<Record<string, string>>({});
const roleNames: Record<string, string> = {
  claude: 'Claude',
  codex: 'Codex Desktop',
  'codex-cli': 'Codex CLI',
  gemini: 'Gemini',
};
function roleName(role: string): string {
  return roleNames[role] ?? role;
}
function projectLabel(path: string): string {
  return path === 'all' ? 'Mặc định' : path.split('/').filter(Boolean).pop() ?? path;
}
const chairAgents = computed<ChairAgent[]>(() => (data.value?.liveAgents ?? []) as ChairAgent[]);
function chairAgent(id: string): ChairAgent | undefined {
  return chairAgents.value.find(a => a.sessionId === id);
}
function chatName(a?: ChairAgent): string {
  const title = a?.currentTask?.trim() ?? '';
  return title.startsWith('Đang chờ lệnh') || title.startsWith('Gemini Task') ? '' : title.slice(0, 48);
}
function chairTitle(a: ChairAgent): string {
  return chatName(a) || (a.sessionId ?? '').slice(-8);
}
function chairCandidates(project: string): ChairAgent[] {
  const seen = new Set<string>();
  return chairAgents.value.filter(a => {
    if (a.kind !== 'boss' || !a.bossRole || !a.sessionId) return false;
    if (a.provider === 'gemini' && !/^c_[0-9a-f]{16}$/.test(a.sessionId)) return false;
    if (project === 'all' ? !a.online : a.projectPath !== project) return false;
    if (seen.has(a.sessionId)) return false;
    seen.add(a.sessionId);
    return true;
  }).sort((a, b) => Number(b.busy) - Number(a.busy) || Number(b.online) - Number(a.online) ||
    roleName(a.bossRole ?? '').localeCompare(roleName(b.bossRole ?? '')) ||
    (a.sessionId ?? '').localeCompare(b.sessionId ?? '')).slice(0, 25);
}
const chairRows = computed<ChairRow[]>(() => {
  const chairs = (data.value?.state.projectChairs ?? {}) as Record<string, Chair>;
  const paths = new Set<string>([...projectOptions.value, ...Object.keys(chairs)]);
  for (const a of chairAgents.value) {
    if (a.kind === 'boss' && a.projectPath && (a.online || a.busy)) paths.add(a.projectPath);
  }
  paths.delete('all');
  const projects = [...paths].sort((a, b) =>
    Number(Boolean(chairs[b])) - Number(Boolean(chairs[a])) ||
    projectLabel(a).localeCompare(projectLabel(b), 'vi') || a.localeCompare(b));
  return [
    { project: 'all', label: 'Mặc định', chair: data.value?.state.defaultChair as Chair | undefined, candidates: chairCandidates('all') },
    ...projects.map(project => ({ project, label: projectLabel(project), chair: chairs[project], candidates: chairCandidates(project) })),
  ];
});
function chairProjects(role: string): string[] {
  return Object.entries((data.value?.state.projectChairs ?? {}) as Record<string, Chair>)
    .filter(([, chair]) => chair.role === role).map(([project]) => project);
}

const projectOptions = computed(() => {
  const list = data.value?.projects ?? [];
  return list as string[];
});

const chatableAgents = computed(() => {
  const list = (data.value?.liveAgents ?? []) as Array<any>;
  return list.filter(a => a.kind !== "owner" && a.chatId && a.chatId !== "—" && a.roleLabel !== "Unresolved");
});

const selectedDirectAgent = computed(() => chatableAgents.value.find(a => a.id === directAgentId.value));

// UI validation only: routing and request contracts are unchanged.
const formBusy = computed(() => busy.value || chatSending.value);
const validProject = computed(() => !!form.project.trim() && projectOptions.value.includes(form.project));
const canEscalate = computed(() => !formBusy.value && validProject.value &&
  (escalateTarget.value === "codex" || escalateTarget.value === "codex-cli") && !!escalateText.value.trim());
const canSendDirectChat = computed(() => !formBusy.value && !!selectedDirectAgent.value && !!directPrompt.value.trim());
const canDelegate = computed(() => !formBusy.value && validProject.value &&
  (form.prefer === "chatgpt" || form.prefer === "gemini-chat") && !!form.task.trim());

function shortPath(p: string) {
  return p.replace(/^\/Users\/[^/]+\//, "~/");
}

function quotaBadge(q: any): string {
  if (!q) return "QUOTA";
  if (q.reached) return "HẾT QUOTA";
  if (q.source === "live" || q.source === "agy") return q.stale ? "CŨ" : "LIVE";
  if (q.source === "rollout") return q.stale ? "STALE" : "RECENT";
  return "STATUS";
}

function formatQuotaLine(boss: any): string {
  const q = boss.quotaInfo;
  if (!q) return "Chưa có dữ liệu quota";
  if (typeof q.primaryUsed === "number" || typeof q.secondaryUsed === "number") {
    const p = typeof q.primaryUsed === "number" ? `${Math.max(0, Math.round(100 - q.primaryUsed))}% còn` : "—";
    const s = typeof q.secondaryUsed === "number" ? `${Math.max(0, Math.round(100 - q.secondaryUsed))}% còn` : "—";
    return `5h: ${p} · 7d: ${s}`;
  }
  if (typeof q.primaryRemaining === "number" || typeof q.secondaryRemaining === "number") {
    const p = typeof q.primaryRemaining === "number" ? `${q.primaryRemaining}% còn` : "—";
    const s = typeof q.secondaryRemaining === "number" ? `${q.secondaryRemaining}% còn` : "—";
    return `5h: ${p} · 7d: ${s}`;
  }
  return q.statusText || "Sẵn sàng";
}

function formatAge(ts: number): string {
  const sec = Math.max(0, Math.floor((now.value - ts) / 1000));
  if (sec < 60) return `${sec}s trước`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}p trước`;
  const hr = Math.floor(min / 60);
  return `${hr}g trước`;
}

function formatReset(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

async function refreshQuotaNow() {
  quotaRefreshing.value = true;
  error.value = "";
  try {
    await control.request("/workers/quota", {});
    await load();
    if (!loadError.value) notice.value = "Đã yêu cầu đọc lại quota. Xem thời gian cập nhật trên từng thẻ.";
  } catch (e: any) {
    error.value = e?.message ?? String(e);
  } finally {
    quotaRefreshing.value = false;
  }
}

async function sendDirectChat() {
  if (!canSendDirectChat.value) return;
  const a = selectedDirectAgent.value;
  if (!a) return;
  await onOfficeChatAgent({
    provider: a.provider,
    bossRole: a.bossRole,
    codexTwin: a.codexTwin,
    codexHome: a.codexHome,
    agentId: a.agentId,
    sessionId: a.sessionId ?? a.chatId,
    identity: a.identity ?? "global",
    chatId: a.chatId,
    projectPath: a.projectPath,
    prompt: directPrompt.value.trim(),
  });
  if (!error.value) directPrompt.value = "";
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

watch(projectOptions, projects => {
  if (!projects.includes(form.project)) form.project = projects[0] ?? "";
});

async function applyChair(project: string) {
  if (formBusy.value) return;
  const row = chairRows.value.find(r => r.project === project);
  const id = chairPick[project];
  const agent = row?.candidates.find(a => a.sessionId === id);
  if (!agent || !agent.bossRole || !id || row?.chair?.id === id) return;
  busy.value = true;
  error.value = '';
  notice.value = '';
  try {
    await control.request('/company/chair', {
      action: 'set', role: agent.bossRole, bossRole: agent.bossRole,
      id, sessionId: id, project,
      ...(agent.codexTwin ? { codexTwin: agent.codexTwin } : {}),
      ...(agent.codexHome ? { codexHome: agent.codexHome } : {}),
    });
    await load();
    notice.value = `Chair của ${projectLabel(project)}: ${roleName(agent.bossRole)} (…${id.slice(-8)}).`;
    chairPick[project] = '';
  } catch (e: any) {
    error.value = e?.message ?? String(e);
  } finally {
    busy.value = false;
  }
}

async function clearProjectChair(project: string) {
  if (formBusy.value || project === 'all' || !data.value?.state.projectChairs?.[project]) return;
  const chair = data.value.state.projectChairs[project];
  busy.value = true;
  error.value = '';
  notice.value = '';
  try {
    await control.request('/company/chair', { action: 'clear', role: chair.role, project });
    await load();
    notice.value = `Chair của ${projectLabel(project)} đã trở về mặc định.`;
    chairPick[project] = '';
  } catch (e: any) {
    error.value = e?.message ?? String(e);
  } finally {
    busy.value = false;
  }
}

async function onOfficeSetChair(payload: { role: string; bossRole?: string; codexTwin?: string; codexHome?: string; agentId?: string; sessionId?: string; identity?: string; id: string; project: string; projectPath?: string }) {
  busy.value = true;
  error.value = "";
  notice.value = "";
  chairFeedback.value = "";
  try {
    await control.request("/company/chair", {
      action: "set",
      role: payload.bossRole ?? payload.role,
      bossRole: payload.bossRole ?? payload.role,
      ...(payload.codexTwin ? { codexTwin: payload.codexTwin } : {}),
      ...(payload.codexHome ? { codexHome: payload.codexHome } : {}),
      ...(payload.agentId ? { agentId: payload.agentId } : {}),
      ...(payload.identity ? { identity: payload.identity } : {}),
      sessionId: payload.sessionId ?? (payload.id && payload.id !== "—" ? payload.id : undefined),
      id: payload.id && payload.id !== "—" ? payload.id : undefined,
      project: payload.project || payload.projectPath || "all",
      ...(payload.projectPath ? { projectPath: payload.projectPath } : {}),
    });
    chairFeedback.value = `Đã đổi Chair sang ${(payload.bossRole ?? payload.role).toUpperCase()} (${shortPath(payload.project || payload.projectPath || "all")}).`;
    notice.value = chairFeedback.value;
    await load();
  } catch (e: any) {
    chairFeedback.value = `Lỗi đổi Chair: ${e?.message ?? String(e)}`;
    error.value = e?.message ?? String(e);
  } finally {
    busy.value = false;
  }
}

async function onOfficeChatAgent(payload: { provider: string; bossRole?: string; codexTwin?: string; codexHome?: string; agentId?: string; sessionId?: string; identity?: string; chatId: string; projectPath: string; prompt: string }) {
  chatSending.value = true;
  chatFeedback.value = "";
  error.value = "";
  try {
    const res = await control.request("/company/chat-agent", payload);
    if (res?.ok) {
      chatFeedback.value = res.detail || `Đã gửi tới ${(payload.bossRole ?? payload.provider).toUpperCase()} (${payload.chatId}).`;
      notice.value = chatFeedback.value;
      await load();
    } else {
      chatFeedback.value = `Lỗi: ${res?.error ?? "Không gửi được"}`;
      error.value = res?.error ?? "Không gửi được tin nhắn riêng";
    }
  } catch (e: any) {
    chatFeedback.value = `Lỗi: ${e?.message ?? String(e)}`;
    error.value = e?.message ?? String(e);
  } finally {
    chatSending.value = false;
  }
}

async function toggleRest(role: string, rest: boolean) {
  if (formBusy.value) return;
  busy.value = true;
  error.value = "";
  notice.value = "";
  try {
    await control.request("/company/chair", { action: rest ? "rest" : "unrest", role, bossRole: role });
    notice.value = rest ? `Đã cho ${role.toUpperCase()} nghỉ (tự bỏ qua khi wake).` : `Đã bật lại ${role.toUpperCase()}.`;
    await load();
  } catch (e: any) {
    error.value = e?.message ?? String(e);
  } finally {
    busy.value = false;
  }
}

async function previewDelegate() {
  if (!canDelegate.value) return;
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
  if (!canDelegate.value) return;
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
  if (!canEscalate.value) return;
  busy.value = true;
  error.value = "";
  notice.value = "";
  try {
    const res = await control.request("/company/escalate", {
      from: "gemini",
      to: escalateTarget.value,
      project: form.project,
      task: escalateText.value.trim(),
    });
    if (res.ok) {
      notice.value = `Đã escalate sang ${escalateTarget.value.toUpperCase()} (${res.toAgentId}).`;
      escalateText.value = "";
    } else {
      error.value = res.error ?? "Escalate thất bại";
    }
    await load();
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

</script>

<style scoped>
.company-page {
  --company-input-bg: #24242c;
  --company-input-border: #81818d;
  --company-input-text: #f4f4f5;
  --company-placeholder: #b4b4bf;
  --company-focus: #a5b4fc;
  width: 100%; max-width: 1540px; min-width: 0; box-sizing: border-box;
  margin: 0 auto; padding: 18px 20px; display: flex; flex-direction: column;
  gap: 16px; color: #f4f4f5;
}
.company-page > * { min-width: 0; }
.banner-stack { position: sticky; top: 8px; z-index: 50; display: flex; flex-direction: column; gap: 8px; }
.banner { display: flex; align-items: center; gap: 10px; padding: 10px 14px; border-radius: 10px; font-size: 0.88rem; font-weight: 600; background: #18181b; box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45); }
.banner--error { border: 1px solid rgba(248, 113, 113, 0.45); border-left: 4px solid #f87171; color: #fecaca; }
.banner--ok { border: 1px solid rgba(74, 222, 128, 0.45); border-left: 4px solid #4ade80; color: #bbf7d0; }
.banner-icon { flex-shrink: 0; font-size: 0.95rem; }
.banner-text { flex: 1; min-width: 0; word-break: break-word; }
.banner-close { flex-shrink: 0; width: 24px; height: 24px; border-radius: 6px; border: 1px solid rgba(255, 255, 255, 0.16); background: rgba(255, 255, 255, 0.06); color: inherit; font-size: 1rem; line-height: 1; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; }
.banner-close:hover { background: rgba(255, 255, 255, 0.16); }
.top-head-left { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.owner-actions { display: flex; gap: 6px; flex-wrap: wrap; }
.owner-stats { display: flex; flex-wrap: wrap; gap: 6px; }
.pill { padding: 3px 9px; border-radius: 999px; font-size: 0.74rem; background: rgba(148, 163, 184, 0.15); border: 1px solid rgba(148, 163, 184, 0.28); }
.pill--gold { background: rgba(245, 158, 11, 0.18); border-color: rgba(245, 158, 11, 0.45); color: #fde68a; }
.pill--ok { background: rgba(16, 185, 129, 0.16); border-color: rgba(16, 185, 129, 0.4); color: #6ee7b7; }
.pill--warn { background: rgba(239, 68, 68, 0.16); border-color: rgba(239, 68, 68, 0.4); color: #fca5a5; }
.quota-box { padding: 7px 9px; border-radius: 8px; background: #18181f; border: 1px solid rgba(99, 102, 241, 0.35); display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.quota-box--warn { border-color: rgba(248, 113, 113, 0.65); background: rgba(127, 29, 29, 0.3); }
.quota-box--stale { border-color: rgba(251, 191, 36, 0.55); }
.quota-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.quota-text { flex: 1; min-width: 0; color: #e4e4e7; overflow-wrap: anywhere; }
.quota-spin-btn { margin-left: auto; width: 22px; height: 22px; border-radius: 999px; border: 1px solid #52525b; background: #27272a; color: #93c5fd; font-size: 0.85rem; line-height: 1; display: inline-flex; align-items: center; justify-content: center; cursor: pointer; padding: 0; flex-shrink: 0; }
.quota-spin-btn:hover:not(:disabled) { border-color: #818cf8; color: #fff; }
.quota-spin-btn:disabled { opacity: 0.6; cursor: wait; }
.quota-spin-btn--spinning { animation: pa-spin 0.8s linear infinite; color: #fbbf24; border-color: #fbbf24; }
@keyframes pa-spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
.quota-tag { font-size: 0.64rem; font-weight: 800; padding: 1px 5px; border-radius: 4px; background: rgba(96, 165, 250, 0.22); color: #93c5fd; }
.quota-box--warn .quota-tag { background: rgba(248, 113, 113, 0.28); color: #fecaca; }
.quota-box--stale .quota-tag { background: rgba(251, 191, 36, 0.25); color: #fde68a; }
.quota-meta { font-size: 0.69rem; color: #a1a1aa; overflow-wrap: anywhere; }
.section { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.boss-section { container: boss-board / inline-size; }
.section-head { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; flex-wrap: wrap; }
.section-head h2 { margin: 0; min-width: 0; font-size: 1.04rem; color: #f4f4f5; overflow-wrap: anywhere; }
.section-head > *, .top-head-left > *, .owner-actions > * { min-width: 0; max-width: 100%; }
.muted { font-size: 0.8rem; color: #a1a1aa; }
.panel { padding: 16px; border-radius: 12px; background: #141417; border: 1px solid #303038; }
.boss-grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; align-items: stretch; }
@container boss-board (min-width: 520px) { .boss-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
@container boss-board (min-width: 1000px) { .boss-grid { grid-template-columns: repeat(4, minmax(0, 1fr)); } }
.boss-card { min-width: 0; box-sizing: border-box; padding: 13px; border-radius: 11px; background: #141417; border: 1px solid #303038; display: flex; flex-direction: column; gap: 9px; }
.boss-card--resting { border-color: #52525b; }
.boss-card > * { min-width: 0; }
.boss-top { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 6px; align-items: flex-start; min-width: 0; }
.boss-top > div:first-child { min-width: 0; max-width: 100%; overflow-wrap: anywhere; flex: 1 1 110px; }
.boss-name { display: block; font-size: 1.02rem; font-weight: 700; color: #f4f4f5; }
.boss-title { display: block; font-size: 0.78rem; color: #93c5fd; }
.boss-badges { display: flex; gap: 4px; flex-wrap: wrap; min-width: 0; max-width: 100%; }
.badge { padding: 2px 7px; border-radius: 999px; font-size: 0.66rem; font-weight: 700; }
.badge--chair { background: #f59e0b; color: #111827; }
.chair-section { padding: 16px; border-radius: 12px; background: #121b2a; border: 1px solid #293446; }
.chair-table-wrap { width: 100%; max-width: 100%; overflow-x: auto; }
.chair-table { width: 100%; min-width: 720px; border-collapse: collapse; font-size: 0.82rem; }
.chair-table th, .chair-table td { padding: 9px 10px; text-align: left; border-bottom: 1px solid rgba(148, 163, 184, 0.16); vertical-align: middle; }
.chair-table th { color: #a2b2c9; font-weight: 700; white-space: nowrap; }
.chair-table td:first-child { max-width: 220px; overflow-wrap: anywhere; }
.chair-table td:nth-child(2) { min-width: 180px; max-width: 340px; overflow-wrap: anywhere; }
.chair-table td:nth-child(3) { min-width: 200px; }
.chair-table .input { min-width: 180px; }
.chair-table .badge { display: inline-block; margin-left: 5px; white-space: nowrap; }
.chair-chat-title { color: #a1a1aa; font-size: 0.76rem; }
.chair-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.chair-actions .btn { white-space: nowrap; }
.badge--rest { background: #475569; color: #fff; }
.badge--ok { background: rgba(74, 222, 128, 0.2); color: #86efac; }
.badge--muted { background: rgba(161, 161, 170, 0.2); color: #d4d4d8; }
.boss-duties { margin: 0; font-size: 0.8rem; line-height: 1.42; color: #d4d4d8; flex: 1; overflow-wrap: anywhere; }
.boss-controls { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; }
.boss-controls .btn { padding: 6px 8px; font-size: 0.8rem; white-space: normal; overflow-wrap: anywhere; }
.escalate-box { margin-top: 2px; padding: 8px; border-radius: 8px; background: #1c1c21; border: 1px solid #3f3f4a; display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.escalate-label { font-size: 0.78rem; font-weight: 700; color: #fbbf24; overflow-wrap: anywhere; }
.escalate-box > *, .escalate-box .field { min-width: 0; max-width: 100%; }
.escalate-box .btn { width: 100%; }
.form-hint { margin: 0; color: #b4b4bf; font-size: 0.75rem; line-height: 1.45; overflow-wrap: anywhere; }
.direct-chat-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: flex-end; }
.direct-chat-field { flex: 1 1 240px; }
.direct-chat-row .btn { flex: 0 1 auto; }
.inline-feedback { padding: 8px 11px; border-radius: 8px; font-size: 0.82rem; font-weight: 600; }
.inline-feedback--ok { background: rgba(74, 222, 128, 0.12); border: 1px solid rgba(74, 222, 128, 0.4); color: #86efac; }
.inline-feedback--err { background: rgba(248, 113, 113, 0.14); border: 1px solid rgba(248, 113, 113, 0.45); color: #fecaca; }
.delegate-form { display: flex; flex-direction: column; gap: 10px; }
.form-row { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 220px), 1fr)); gap: 10px; }
.field { display: flex; flex-direction: column; gap: 5px; font-size: 0.8rem; min-width: 0; }
.field > span { color: #d4d4d8; font-weight: 600; font-size: 0.78rem; }
.input {
  width: 100%; max-width: 100%; min-width: 0; min-height: 36px; box-sizing: border-box;
  padding: 8px 10px; border-radius: 7px; border: 1px solid var(--company-input-border);
  background: var(--company-input-bg); color: var(--company-input-text);
  font: inherit; font-size: 0.875rem; color-scheme: dark;
  transition: border-color 0.15s ease, background 0.15s ease;
}
select.input option { background: var(--company-input-bg); color: var(--company-input-text); }
.input::placeholder { color: var(--company-placeholder); opacity: 1; }
.input:hover:not(:disabled) { border-color: #8b8b99; }
.input:focus { border-color: var(--company-focus); outline: 2px solid var(--company-focus); outline-offset: 2px; }
.btn:focus-visible, .quota-spin-btn:focus-visible, .banner-close:focus-visible, .checkbox input:focus-visible { outline: 2px solid var(--company-focus); outline-offset: 2px; }
.input:disabled { background: #1c1c21; color: #a1a1aa; border-color: #62626d; cursor: not-allowed; opacity: 1; }
.input--sm { padding: 6px 8px; font-size: 0.84rem; }
.textarea { resize: vertical; font-family: inherit; }
.delegate-footer { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; }
.checkbox { display: flex; align-items: center; gap: 6px; font-size: 0.82rem; color: #d4d4d8; }
.delegate-btns { display: flex; flex-wrap: wrap; gap: 8px; min-width: 0; }
.preview-box { padding: 8px 12px; border-radius: 8px; background: rgba(99, 102, 241, 0.14); border: 1px solid rgba(129, 140, 248, 0.4); font-size: 0.84rem; color: #e4e4e7; }
.btn { min-height: 32px; min-width: 0; max-width: 100%; box-sizing: border-box; overflow-wrap: anywhere; padding: 7px 12px; border-radius: 8px; border: 1px solid #4b5563; background: #27272f; color: #f4f4f5; cursor: pointer; font-size: 0.82rem; font-weight: 600; transition: border-color 0.15s ease, background 0.15s ease; }
.btn:hover:not(:disabled) { border-color: #818cf8; background: #31313c; }

.btn--primary { background: #2563eb; border-color: #3b82f6; color: #fff; }
.btn--primary:hover:not(:disabled) { background: #1d4ed8; border-color: #60a5fa; }
.btn--warn { background: #92400e; border-color: #f59e0b; color: #fff; }
.btn--warn:hover:not(:disabled) { background: #a34b0e; border-color: #fbbf24; }
.btn--sm { padding: 5px 10px; font-size: 0.8rem; }
.btn:disabled { background: #27272f; color: #a1a1aa; border-color: #52525b; cursor: not-allowed; }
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
.bottom-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 320px), 1fr)); gap: 14px; }
.guide-box { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; font-family: var(--font-mono); font-size: 0.78rem; padding: 10px; border-radius: 8px; background: #18181f; border: 1px solid #2e2e36; line-height: 1.5; }
.debug-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; max-height: 180px; overflow-y: auto; font-size: 0.78rem; }
.debug-list li { display: flex; gap: 8px; align-items: baseline; }
.debug-ts { font-family: var(--font-mono); color: #a1a1aa; }
.debug-act { font-family: var(--font-mono); font-weight: 700; color: #93c5fd; }
.debug-detail { color: #e4e4e7; min-width: 0; overflow-wrap: anywhere; }

:global(body:has(.company-page)) { background: #0b101a; animation: none; }
.company-page { --line: #293446; --dim: #a2b2c9; padding: 0 clamp(12px, 2.5vw, 40px) 42px; gap: 18px; }
.office-header, .office-brand, .office-brand a, .sync { display: flex; align-items: center; gap: 12px; }
.office-header { justify-content: space-between; flex-wrap: wrap; border-bottom: 1px solid var(--line); padding: 16px 0; }
.office-brand a { font-weight: 650; letter-spacing: -.45px; font-size: 1.15rem; gap: 9px; }
.office-slash { color: #53637a; }
.office-brand h1 { font-size: 1.06rem; font-weight: 500; color: #c5d2e4; }
.sync { font-size: .82rem; color: #6ee7bd; gap: 8px; margin-right: 10px; }
.sync i { width: 7px; height: 7px; background: currentColor; border-radius: 50%; box-shadow: 0 0 8px currentColor; }
.sync.delayed { color: #ffd080; }
.sync time { font: .75rem var(--font-mono); color: var(--dim); }
.reload { display: grid; place-items: center; }
.section-head { align-items: center; }
.boss-section { scroll-margin-top: 14px; }
.company-page .panel, .boss-card { background: #121b2a; border-color: var(--line); box-shadow: none; }
.quota-box, .guide-box, .company-page .input { background: #0c1421; border-color: #344358; }
.company-page .btn:not(.btn--primary,.btn--warn) { background: #172233; border-color: #35445a; }
.company-page .btn:not(:disabled):hover { border-color: #85b8ec; }
.debug-list li,.owner-actions { flex-wrap: wrap; }
@media(max-width: 620px) {
 .company-page { gap: 12px; }
 .office-header { padding: 12px 0; }
 .office-header .owner-actions { width: 100%; }
 .sync { margin-right: auto; }
 .bot-grid { grid-template-columns: repeat(10, minmax(0, 1fr)); }
}
</style>
