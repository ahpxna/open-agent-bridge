<template>
  <div class="company-page">
    <div v-if="error" class="banner banner--error">{{ error }}</div>
    <div v-if="notice" class="banner banner--ok">{{ notice }}</div>

    <!-- TIER 1 (TOP): 4 BOSSES (BAN GIÁM ĐỐC) -->
    <section class="section">
      <div class="section-head">
        <div class="top-head-left">
          <h2>Ban Giám Đốc ({{ data?.bosses?.length ?? 4 }} Sếp) — Đổi Chair trong 1 giây</h2>
          <div class="owner-stats">
            <span class="pill pill--gold">Chair: <strong>{{ data?.state.defaultChair.role?.toUpperCase() || "—" }}</strong></span>
            <span class="pill" :class="data?.chatgptOnline ? 'pill--ok' : 'pill--warn'">
              ChatGPT: <strong>{{ data?.chatgptOnline ? "Online" : "Offline" }}</strong>
            </span>
            <span class="pill">Staff: <strong>{{ data?.state.staff.length ?? 0 }} / {{ data?.state.poolSize ?? 100 }}</strong></span>
          </div>
        </div>
        <div class="owner-actions">
          <button class="btn btn--sm" :disabled="quotaRefreshing" @click="refreshQuotaNow">
            {{ quotaRefreshing ? "Đang đọc Quota…" : "🔄 Quota Realtime" }}
          </button>
          <button class="btn btn--sm" @click="showOffice2D = !showOffice2D">{{ showOffice2D ? "Ẩn Office 3D" : "Hiện Office 3D" }}</button>
          <button class="btn btn--sm" :disabled="loading" @click="load">{{ loading ? "Đang tải…" : "Tải lại" }}</button>
        </div>
      </div>
      <div class="boss-grid">
        <article
          v-for="boss in data?.bosses ?? []"
          :key="boss.role"
          class="boss-card"
          :class="{ 'boss-card--chair': boss.isDefaultChair, 'boss-card--resting': boss.resting }"
        >
          <div class="boss-top">
            <div>
              <span class="boss-name">{{ boss.name }}</span>
              <span class="boss-title">{{ boss.title }}</span>
            </div>
            <div class="boss-badges">
              <span v-if="boss.isDefaultChair" class="badge badge--chair">CHAIR</span>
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
          <div class="boss-controls">
            <button
              class="btn btn--primary"
              :disabled="busy || boss.isDefaultChair"
              :title="`Đặt ${boss.name} làm Chair`"
              @click="setChair(boss.role)"
            >
              {{ boss.isDefaultChair ? "Đang làm Chair" : "Đặt làm Chair" }}
            </button>
            <button
              class="btn"
              :disabled="busy"
              @click="toggleRest(boss.role, !boss.resting)"
            >
              {{ boss.resting ? "Cho làm lại" : "Cho nghỉ" }}
            </button>
          </div>
          <div v-if="boss.role === 'gemini'" class="escalate-row">
            <select v-model="escalateTarget" class="input input--sm" style="max-width: 130px">
              <option value="codex">Codex Desktop</option>
              <option value="codex-cli">Codex CLI</option>
            </select>
            <input
              v-model="escalateText"
              class="input input--sm"
              placeholder="Việc vướng quyền Mac (vd: launchctl kickstart / git push)…"
            />
            <button class="btn btn--warn" :disabled="busy || !escalateText.trim()" @click="escalateToCodex">
              Escalate
            </button>
          </div>
        </article>
      </div>
    </section>

    <!-- LIVE 3D ISOMETRIC OFFICE (REAL MULTI-PROJECT BRIDGE MONITOR) -->
    <section v-if="showOffice2D" class="section panel">
      <CompanyOffice2D
        :live-agents="data?.liveAgents ?? []"
        :live-activity="data?.liveActivity ?? []"
        :active-projects="data?.activeProjects ?? []"
        :chat-sending="chatSending"
        :chat-feedback="chatFeedback"
        :chair-sending="busy"
        :chair-feedback="chairFeedback"
        @set-chair="onOfficeSetChair"
        @chat-agent="onOfficeChatAgent"
      />
    </section>

    <!-- TIER 2.5: DIRECT PRIVATE CHAT WITH ANY SPECIFIC BOSS OR STAFF -->
    <section class="section panel">
      <div class="section-head">
        <h2>Chat Riêng Với 1 Sếp / Nhân Viên Cụ Thể</h2>
        <span class="muted">Chọn trực tiếp đúng Sếp (Claude / Codex Desktop / Codex CLI / Gemini) hoặc Nhân viên (ChatGPT / Gemini Chat) theo Chat ID</span>
      </div>
      <div class="delegate-form">
        <div class="form-row">
          <label class="field">
            <span>Chọn Agent đích (Sếp hoặc Nhân viên)</span>
            <select v-model="directAgentId" class="input">
              <option value="" disabled>-- Chọn 1 Sếp hoặc Nhân viên --</option>
              <option v-for="a in chatableAgents" :key="a.id" :value="a.id">
                {{ a.kind === 'boss' ? '[SẾP]' : '[NV]' }} {{ a.name }} · {{ a.projectName }} · {{ a.chatId }}
              </option>
            </select>
          </label>
        </div>
        <div class="escalate-row">
          <input
            v-model="directPrompt"
            class="input input--sm"
            placeholder="Nhập tin nhắn gửi thẳng tới đúng Sếp / Nhân viên đã chọn…"
            :disabled="chatSending || !selectedDirectAgent"
            @keydown.enter.prevent="sendDirectChat"
          />
          <button class="btn btn--primary" :disabled="chatSending || !selectedDirectAgent || !directPrompt.trim()" @click="sendDirectChat">
            {{ chatSending ? "Đang gửi…" : "Gửi riêng" }}
          </button>
        </div>
        <div v-if="chatFeedback" class="muted">{{ chatFeedback }}</div>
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
            <button class="btn" :disabled="busy || !form.task.trim()" @click="previewDelegate">Xem trước định tuyến</button>
            <button class="btn btn--primary" :disabled="busy || !form.task.trim()" @click="sendDelegate">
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
const quotaRefreshing = ref(false);
const busy = ref(false);
const error = ref("");
const notice = ref("");
const data = ref<any>(null);
const preview = ref<any>(null);
const escalateTarget = ref<"codex" | "codex-cli">("codex");
const escalateText = ref("");
const chatSending = ref(false);
const chatFeedback = ref("");
const chairFeedback = ref("");
const directAgentId = ref("");
const directPrompt = ref("");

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

const chatableAgents = computed(() => {
  const list = (data.value?.liveAgents ?? []) as Array<any>;
  return list.filter(a => a.kind !== "owner" && a.chatId && a.chatId !== "—" && a.roleLabel !== "Unresolved");
});

const selectedDirectAgent = computed(() => chatableAgents.value.find(a => a.id === directAgentId.value));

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
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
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
    notice.value = "Đã cập nhật quota realtime cho các Sếp.";
  } catch (e: any) {
    error.value = e?.message ?? String(e);
  } finally {
    quotaRefreshing.value = false;
  }
}

function bestBossTarget(role: string): { id: string; codexTwin?: string; codexHome?: string; projectPath?: string } {
  const agents = (data.value?.liveAgents ?? []) as Array<any>;
  const onlineExact = agents.filter(a => a.kind === "boss" && a.bossRole === role && a.sessionId && a.online);
  const onlineProj = onlineExact.filter(a => a.projectPath === form.project);
  if (onlineProj.length >= 1) return { id: onlineProj[0].sessionId, codexTwin: onlineProj[0].codexTwin, codexHome: onlineProj[0].codexHome, projectPath: onlineProj[0].projectPath };
  if (onlineExact.length >= 1) return { id: onlineExact[0].sessionId, codexTwin: onlineExact[0].codexTwin, codexHome: onlineExact[0].codexHome, projectPath: onlineExact[0].projectPath };
  const rosterProj = data.value?.roster?.projects?.[form.project]?.[role];
  if (rosterProj) return { id: rosterProj, projectPath: form.project };
  const rosterDefault = data.value?.roster?.default?.[role];
  if (rosterDefault) return { id: rosterDefault };
  const offlineExact = agents.filter(a => a.kind === "boss" && a.bossRole === role && a.sessionId);
  const offlineProj = offlineExact.filter(a => a.projectPath === form.project);
  if (offlineProj.length >= 1) return { id: offlineProj[0].sessionId, codexTwin: offlineProj[0].codexTwin, codexHome: offlineProj[0].codexHome, projectPath: offlineProj[0].projectPath };
  if (offlineExact.length >= 1) return { id: offlineExact[0].sessionId, codexTwin: offlineExact[0].codexTwin, codexHome: offlineExact[0].codexHome, projectPath: offlineExact[0].projectPath };
  const chair = data.value?.state?.projectChairs?.[form.project];
  if (chair && chair.role === role && chair.id) return { id: chair.id, projectPath: form.project };
  if (data.value?.state?.defaultChair?.role === role && data.value?.state?.defaultChair?.id) {
    return { id: data.value.state.defaultChair.id };
  }
  return { id: "", ...(role === "codex-cli" ? { codexTwin: "cli" } : role === "codex" ? { codexTwin: "desktop" } : {}) };
}

async function sendDirectChat() {
  const a = selectedDirectAgent.value;
  if (!a || !directPrompt.value.trim()) return;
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

async function load() {
  loading.value = true;
  error.value = "";
  try {
    data.value = await control.request("/company");
    if (data.value?.projects?.length && !data.value.projects.includes(form.project)) {
      form.project = data.value.projects[0];
    }
  } catch (e: any) {
    error.value = e?.message ?? String(e);
  } finally {
    loading.value = false;
  }
}

async function setChair(role: string) {
  const target = bestBossTarget(role);
  busy.value = true;
  error.value = "";
  notice.value = "";
  chairFeedback.value = "";
  try {
    await control.request("/company/chair", {
      action: "set",
      role,
      bossRole: role,
      ...(target.id ? { id: target.id, sessionId: target.id } : {}),
      ...(target.codexTwin ? { codexTwin: target.codexTwin } : {}),
      ...(target.codexHome ? { codexHome: target.codexHome } : {}),
      project: "all",
    });
    notice.value = `Đã đổi Chair sang ${role.toUpperCase()}${target.id ? ` (${target.id})` : ""} cho toàn công ty.`;
    await load();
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

let pollTimer: number | undefined;
onMounted(() => {
  void load();
  pollTimer = window.setInterval(() => {
    if (!document.hidden && !busy.value) void load();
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
.top-head-left { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.owner-actions { display: flex; gap: 6px; flex-wrap: wrap; }
.owner-stats { display: flex; flex-wrap: wrap; gap: 6px; }
.pill { padding: 3px 9px; border-radius: 999px; font-size: 0.74rem; background: rgba(148, 163, 184, 0.15); border: 1px solid rgba(148, 163, 184, 0.28); }
.pill--gold { background: rgba(245, 158, 11, 0.18); border-color: rgba(245, 158, 11, 0.45); color: #fde68a; }
.pill--ok { background: rgba(16, 185, 129, 0.16); border-color: rgba(16, 185, 129, 0.4); color: #6ee7b7; }
.pill--warn { background: rgba(239, 68, 68, 0.16); border-color: rgba(239, 68, 68, 0.4); color: #fca5a5; }
.quota-box { padding: 7px 9px; border-radius: 8px; background: rgba(15, 23, 42, 0.65); border: 1px solid rgba(56, 189, 248, 0.25); display: flex; flex-direction: column; gap: 3px; }
.quota-box--warn { border-color: rgba(239, 68, 68, 0.55); background: rgba(127, 29, 29, 0.25); }
.quota-box--stale { border-color: rgba(245, 158, 11, 0.45); }
.quota-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.quota-text { flex: 1; }
.quota-spin-btn { margin-left: auto; width: 22px; height: 22px; border-radius: 999px; border: 1px solid rgba(148, 163, 184, 0.35); background: rgba(30, 41, 59, 0.85); color: #93c5fd; font-size: 0.85rem; line-height: 1; display: inline-flex; align-items: center; justify-content: center; cursor: pointer; padding: 0; }
.quota-spin-btn:hover:not(:disabled) { border-color: #60a5fa; color: #f8fafc; }
.quota-spin-btn:disabled { opacity: 0.6; cursor: wait; }
.quota-spin-btn--spinning { animation: pa-spin 0.85s linear infinite; color: #fbbf24; border-color: #fbbf24; }
@keyframes pa-spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
.quota-tag { font-size: 0.64rem; font-weight: 800; padding: 1px 5px; border-radius: 4px; background: rgba(56, 189, 248, 0.2); color: #7dd3fc; }
.quota-box--warn .quota-tag { background: rgba(239, 68, 68, 0.28); color: #fca5a5; }
.quota-box--stale .quota-tag { background: rgba(245, 158, 11, 0.25); color: #fde68a; }
.quota-meta { font-size: 0.7rem; opacity: 0.72; }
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
.boss-controls { display: flex; gap: 8px; }
.escalate-row { display: flex; gap: 6px; margin-top: 4px; }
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
