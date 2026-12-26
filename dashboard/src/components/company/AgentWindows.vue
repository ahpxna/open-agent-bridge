<template>
  <dialog ref="dialog" class="aw" :aria-label="title" @close="emit('close')" @click.self="dialog?.close()">
    <header>
      <button v-if="job" class="aw-btn" @click="job = ''">← Quay lại</button>
      <h3>{{ title }}</h3>
      <span class="aw-state" :class="{ on: working }">{{ stateText }}</span>
      <button class="aw-close" aria-label="Đóng" title="Đóng (Esc)" @click="dialog?.close()">×</button>
    </header>
    <div class="aw-grid">
      <section class="aw-info">
        <h4>Thông tin</h4>
        <dl>
          <dt>Làm việc dưới</dt>
          <dd>
            <button v-if="bossAgent" class="aw-link" @click="emit('open', bossAgent)">{{ bossName }}</button>
            <template v-else>{{ bossName }}</template>
          </dd>
          <dt>Dự án</dt>
          <dd :title="view?.project ?? agent.projectPath">{{ short(view?.project ?? agent.projectPath) }}</dd>
          <dt>Chat ID</dt>
          <dd class="aw-id">
            <a v-if="chatId.startsWith('https://')" :href="chatId" target="_blank" rel="noopener">{{ chatId }}</a>
            <code v-else>{{ chatId || "Chưa có" }}</code>
            <button v-if="chatId" class="aw-btn" @click="copy">{{ copied ? "Đã chép" : "Chép" }}</button>
          </dd>
          <template v-if="view?.model"><dt>Model</dt><dd>{{ view.model }}</dd></template>
          <template v-if="view?.startedAt"><dt>Bắt đầu</dt><dd>{{ clock(view.startedAt) }}<template v-if="seconds"> · {{ seconds }} giây</template></dd></template>
        </dl>
        <div v-if="!job && (canChair || pinned)" class="aw-actions">
          <button v-if="canChair" class="aw-btn aw-gold" :disabled="chairSending" @click="emit('chair')">Đặt làm chair</button>
          <button v-if="pinned" class="aw-btn" @click="emit('unpin')">Bỏ ghim vị trí</button>
        </div>
        <p v-if="chairFeedback && !job" class="aw-hint">{{ chairFeedback }}</p>
        <template v-if="view?.jobs?.length">
          <h4>{{ view.kind === "boss" ? "Việc đã giao" : "Việc gần đây" }}</h4>
          <ul class="aw-jobs">
            <li v-for="j in view.jobs" :key="j.id">
              <button :aria-current="j.id === view.job" @click="job = j.id">
                <i :class="j.state" /><span>{{ view.kind === "boss" ? WHO[j.who] + ": " : "" }}{{ j.title }}</span><time>{{ clock(j.at) }}</time>
              </button>
            </li>
          </ul>
        </template>
      </section>

      <section>
        <h4>Tin nhắn với {{ bossShort }}</h4>
        <div ref="messagesBox" class="aw-scroll" tabindex="0">
          <article v-for="(m, i) in view?.messages ?? []" :key="i" :class="{ me: m.me }">
            <small>{{ m.me ? agentLabel : sender(m.from) }} · {{ clock(m.at) }}</small>
            <p>{{ m.text }}</p>
          </article>
          <p v-if="view && !view.messages.length" class="aw-hint">{{ emptyMessages }}</p>
        </div>
        <form v-if="canSend && !job" class="aw-send" @submit.prevent="send">
          <input v-model="draft" :placeholder="`Nhắn cho ${agentLabel}…`" :disabled="chatSending" aria-label="Tin nhắn" />
          <button class="aw-btn aw-blue" :disabled="chatSending || !draft.trim()">{{ chatSending ? "Đang gửi…" : "Gửi" }}</button>
        </form>
        <p v-if="chatFeedback && !job" class="aw-hint">{{ chatFeedback }}</p>
      </section>

      <section>
        <h4>{{ working ? "Đang trả lời" : "Lần trả lời gần nhất" }}<i v-if="working" class="aw-live" /></h4>
        <div ref="liveBox" class="aw-scroll" tabindex="0" aria-live="off">
          <template v-for="(e, i) in view?.live ?? []" :key="i">
            <p v-if="e.kind === 'do'" class="aw-do">{{ e.text }}</p>
            <p v-else-if="e.kind === 'in'" class="aw-in"><b>{{ sender(e.from) }}:</b> {{ e.text }}</p>
            <p v-else-if="e.text" class="aw-say">{{ e.text }}</p>
          </template>
          <p v-if="view && !view.live.some(e => e.kind !== 'in' && e.text)" class="aw-hint">{{ working ? "Đã nhận việc, chưa có chữ nào." : "Chưa có câu trả lời." }}</p>
        </div>
      </section>
    </div>
    <p v-if="error" class="aw-hint aw-error">{{ error }}</p>
  </dialog>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import { useControlStore } from "@/stores/control";
import type { LiveOfficeAgent } from "./office";

type Who = "chatgpt" | "gemini-web" | "gemini-app" | "antigravity";
interface JobLine { id: string; who: Who; state: string; at: number; title: string }
interface ChatView {
  kind: "boss" | "employee"; working: boolean; found?: boolean; state?: string; job?: string; who?: Who; model?: string;
  chat?: string; project?: string; boss?: { role?: string; session?: string }; startedAt?: number; updatedAt?: number;
  messages: { at: number; me: boolean; from?: string; text: string }[];
  live: { at: number; kind: "in" | "say" | "do"; from?: string; text: string }[];
  jobs: JobLine[];
}

const props = defineProps<{
  agent: LiveOfficeAgent; agents: LiveOfficeAgent[]; nameOf: (a: LiveOfficeAgent) => string;
  canChair: boolean; canSend: boolean; pinned: boolean;
  chatSending?: boolean; chatFeedback?: string; chairSending?: boolean; chairFeedback?: string;
}>();
const emit = defineEmits<{ close: []; chair: []; unpin: []; send: [prompt: string]; open: [agent: LiveOfficeAgent] }>();

const WHO: Record<Who, string> = { chatgpt: "ChatGPT", "gemini-web": "Gemini web", "gemini-app": "Gemini app", antigravity: "Antigravity" };
const control = useControlStore();
const dialog = ref<HTMLDialogElement>(), messagesBox = ref<HTMLElement>(), liveBox = ref<HTMLElement>();
const view = shallowRef<ChatView | null>(null);
const job = ref(""), draft = ref(""), error = ref(""), copied = ref(false);

const query = computed((): Record<string, string> => {
  const a = props.agent;
  if (job.value || a.jobId) return { job: job.value || a.jobId! };
  if (a.kind === "boss" && a.sessionId && (a.provider === "claude" || a.provider === "codex")) {
    return { provider: a.provider, session: a.sessionId, project: a.projectPath };
  }
  return { who: a.provider === "chatgpt" ? "chatgpt" : a.provider === "gemini-chat" ? "gemini-web" : "gemini-app" };
});
const path = computed(() => "/company/chat?" + new URLSearchParams(query.value));

const working = computed(() => view.value?.working ?? props.agent.busy);
const stateText = computed(() => working.value ? "Đang làm" : view.value?.state === "failed" ? "Không xong"
  : view.value?.state === "answered" ? "Đã trả lời" : props.agent.resting ? "Đang nghỉ" : props.agent.online ? "Sẵn sàng" : "Ngoại tuyến");
const agentLabel = computed(() => view.value?.who && view.value.kind === "employee" ? WHO[view.value.who] : props.nameOf(props.agent));
const title = computed(() => `${agentLabel.value} · ${short(view.value?.project ?? props.agent.projectPath)}`);
const chatId = computed(() => view.value?.chat ?? (view.value?.kind === "employee" ? "" : props.agent.chatId));
const bossAgent = computed(() => {
  const session = view.value?.boss?.session;
  return session ? props.agents.find(a => a.kind === "boss" && a.sessionId === session) : undefined;
});
const bossShort = computed(() => {
  const boss = view.value?.boss;
  if (boss?.role === "owner") return "bạn";
  return bossAgent.value ? props.nameOf(bossAgent.value) : boss?.role ?? "sếp";
});
const bossName = computed(() => {
  const boss = view.value?.boss;
  if (!boss) return "Chưa có việc nào";
  if (boss.role === "owner") return "Bạn (chat này là chair)";
  return `${bossAgent.value ? props.nameOf(bossAgent.value) : boss.role ?? "Chat"} · ${boss.session?.slice(0, 8) ?? ""}`;
});
const emptyMessages = computed(() => view.value?.found === false ? "Không tìm thấy nội dung phiên này trên máy." : "Chưa có tin nhắn.");
const seconds = computed(() => {
  const v = view.value;
  return v?.startedAt && v.updatedAt && !v.working ? Math.max(1, Math.round((v.updatedAt - v.startedAt) / 1000)) : 0;
});

function short(path?: string) { return path?.split("/").filter(Boolean).pop() ?? "—"; }
function clock(at: number) {
  const d = new Date(at), today = d.toDateString() === new Date().toDateString();
  return d.toLocaleString("vi-VN", { hour: "2-digit", minute: "2-digit", ...(today ? {} : { day: "2-digit", month: "2-digit" }) });
}
function sender(from?: string) { return !from ? bossShort.value === "bạn" ? "Bạn" : bossShort.value : from === "user" ? "Bạn" : from; }
async function copy() {
  try {
    await navigator.clipboard.writeText(chatId.value);
    copied.value = true;
    window.setTimeout(() => { copied.value = false; }, 1600);
  } catch { /* The ID stays selectable. */ }
}
function send() {
  const prompt = draft.value.trim();
  if (prompt) emit("send", prompt);
}
watch(() => props.chatSending, (now, before) => { if (before && !now && !props.chatFeedback?.startsWith("Lỗi")) draft.value = ""; });

// Follow new text unless the reader scrolled up.
function followers() {
  return [messagesBox.value, liveBox.value].filter((el): el is HTMLElement => !!el && el.scrollHeight - el.scrollTop - el.clientHeight < 40);
}
let timer: number | undefined, stopped = false, turn = 0;
async function refresh(first = false) {
  window.clearTimeout(timer);
  const mine = ++turn, wanted = path.value;
  if (!document.hidden) {
    try {
      const result = await control.request(wanted) as ChatView;
      if (stopped || mine !== turn) return;
      const follow = first ? [messagesBox.value, liveBox.value] : followers();
      view.value = result;
      error.value = "";
      await nextTick();
      for (const el of follow) if (el) el.scrollTop = el.scrollHeight;
    } catch (e: any) {
      if (stopped || mine !== turn) return;
      error.value = e?.message ?? String(e);
    }
  }
  timer = window.setTimeout(refresh, working.value ? 1000 : 2500);
}
watch(() => props.agent.id, () => { job.value = ""; draft.value = ""; });
watch(path, () => { view.value = null; void refresh(true); });
onMounted(() => { dialog.value?.showModal(); void refresh(true); });
onBeforeUnmount(() => { stopped = true; window.clearTimeout(timer); });
</script>

<style scoped>
.aw { width: min(1280px, 96vw); height: min(780px, 90vh); margin: auto; padding: 0; border: 1px solid #39485c; border-radius: 16px; background: #0d1522; color: #e2eaf5; font-size: .875rem; overflow: hidden; }
.aw[open] { display: flex; flex-direction: column; }
.aw::backdrop { background: #050a12b8; }
.aw header { display: flex; align-items: center; gap: 10px; padding: 12px 16px; border-bottom: 1px solid #263448; }
.aw h3 { font-size: 1rem; font-weight: 650; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.aw h4 { display: flex; align-items: center; gap: 8px; font-size: .82rem; font-weight: 650; color: #b9c7da; }
.aw-state { padding: 2px 10px; border-radius: 999px; background: #223046; color: #b9c7da; font-size: .76rem; white-space: nowrap; }
.aw-state.on { background: #83eacb; color: #0b2826; font-weight: 650; }
.aw-close { margin-left: auto; width: 32px; height: 32px; border-radius: 8px; font-size: 1.25rem; line-height: 1; color: #b9c7da; }
.aw-close:hover, .aw-jobs button:hover { background: #223046; color: #fff; }
.aw-grid { flex: 1; min-height: 0; display: grid; grid-template-columns: 280px minmax(0, 1fr) minmax(0, 1fr); gap: 12px; padding: 12px; }
.aw section { display: flex; flex-direction: column; gap: 10px; min-width: 0; min-height: 0; padding: 14px; background: #111a29; border: 1px solid #263448; border-radius: 12px; }
.aw-info { overflow: auto; }
.aw dl { display: grid; gap: 2px; margin: 0; }
.aw dt { color: #8fa1b8; font-size: .75rem; }
.aw dd { margin: 0 0 8px; overflow-wrap: anywhere; }
.aw-id { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.aw-id code, .aw-id a { font-size: .78rem; color: #fde68a; user-select: all; }
.aw-link { color: #83eacb; text-decoration: underline; text-underline-offset: 3px; text-align: left; }
.aw-actions { display: flex; flex-wrap: wrap; gap: 6px; }
.aw-btn { padding: 4px 10px; border-radius: 7px; border: 1px solid #39485c; background: #1c293c; font-size: .78rem; white-space: nowrap; }
.aw-btn:hover:not(:disabled) { background: #2a3b53; }
.aw-btn:disabled { opacity: .5; }
.aw-gold { border-color: #b7791f; color: #fde68a; }
.aw-blue { background: #2563eb; border-color: #3b82f6; }
.aw button:focus-visible, .aw input:focus-visible, .aw-scroll:focus-visible { outline: 2px solid #82efce; outline-offset: 1px; }
.aw-jobs { display: grid; grid-template-columns: minmax(0, 1fr); gap: 2px; margin: 0 -6px; padding: 0; list-style: none; }
.aw-jobs button { width: 100%; display: flex; align-items: baseline; gap: 8px; padding: 5px 6px; border-radius: 7px; text-align: left; font-size: .8rem; }
.aw-jobs button[aria-current=true] { background: #1c293c; }
.aw-jobs span { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.aw-jobs time { color: #8fa1b8; font-size: .72rem; }
.aw-jobs i { flex: none; width: 7px; height: 7px; border-radius: 50%; background: #64748b; }
.aw-jobs i.working { background: #83eacb; }
.aw-jobs i.failed { background: #f87171; }
.aw-scroll { flex: 1; min-height: 0; overflow: auto; display: flex; flex-direction: column; gap: 10px; scrollbar-width: thin; scrollbar-color: #3c5068 transparent; }
.aw-scroll p { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.5; }
.aw article { align-self: flex-start; max-width: 92%; padding: 8px 12px; border-radius: 12px 12px 12px 3px; background: #1c293c; }
.aw article.me { align-self: flex-end; background: #17443d; border-radius: 12px 12px 3px; }
.aw small { display: block; margin-bottom: 3px; color: #9fb1c8; font-size: .72rem; }
.aw-do { color: #8fa1b8; font-size: .78rem; padding-left: 12px; border-left: 2px solid #2a3b53; }
.aw-in { padding: 8px 12px; border-radius: 10px; background: #1c293c; color: #b9c7da; font-size: .8rem; }
.aw-live { width: 8px; height: 8px; border-radius: 50%; background: #83eacb; animation: aw-pulse 1.2s ease-in-out infinite; }
@keyframes aw-pulse { 50% { opacity: .25; } }
@media (prefers-reduced-motion: reduce) { .aw-live { animation: none; } }
.aw-send { display: flex; gap: 8px; }
.aw-send input { flex: 1; min-width: 0; padding: 7px 10px; border-radius: 8px; border: 1px solid #39485c; background: #0b1320; color: inherit; font-size: .84rem; }
.aw-hint { margin: 0; color: #9fb1c8; font-size: .8rem; }
.aw-error { padding: 0 16px 12px; color: #fca5a5; }
@media (max-width: 960px) {
  .aw-grid { grid-template-columns: minmax(0, 1fr); grid-auto-rows: max-content; overflow: auto; }
  .aw-info { overflow: visible; }
  .aw-scroll { max-height: 46vh; }
}
</style>
