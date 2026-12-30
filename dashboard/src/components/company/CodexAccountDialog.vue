<template>
  <dialog ref="dialog" class="ca" :aria-label="title" @close="emit('close')" @click.self="dialog?.close()">
    <header>
      <h3>{{ title }}</h3>
      <button class="ca-close" aria-label="Đóng" title="Đóng (Esc)" @click="dialog?.close()">×</button>
    </header>
    <p v-if="chat" class="ca-hint">Chat <code>{{ chat }}</code></p>
    <p v-if="!data && busy" class="ca-hint" role="status">Đang đọc quota từng tài khoản…</p>
    <ul v-if="data">
      <li v-for="a in data.accounts" :key="a.id" :class="{ active: a.id === data.active }">
        <div class="ca-who"><b>{{ a.email ?? a.id }}</b><span v-if="a.id === data.active">Đang dùng</span></div>
        <p class="ca-hint">{{ quota(a.reading) }}</p>
        <div v-if="a.id !== data.active" class="ca-actions">
          <button v-if="chat" class="ca-main" :disabled="busy || working" @click="change(a.id, true)">Đổi và chạy tiếp chat này</button>
          <button :disabled="busy" @click="change(a.id, false)">Chỉ đổi tài khoản</button>
        </div>
      </li>
    </ul>
    <p v-if="data && data.accounts.length < 2" class="ca-hint">
      Chưa có tài khoản khác. Chạy lệnh này để thêm: <code>oab codex account add --{{ twin }}</code>
    </p>
    <p v-if="data && twin === 'desktop' && chat && data.accounts.length > 1" class="ca-hint">
      Chạy tiếp sẽ tắt rồi mở lại app Codex; mọi chat đang trả lời trong app đều bị ngắt.
    </p>
    <p v-if="data && working && data.accounts.length > 1" class="ca-hint">Chat này đang trả lời. Khi lượt này dừng, nút chạy tiếp sẽ bấm được.</p>
    <button v-if="data?.waiting" :disabled="busy" @click="resume">Chạy tiếp {{ data.waiting }} việc đang chờ quota</button>
    <p v-if="data && busy" class="ca-hint" role="status">Đang xử lý…</p>
    <p v-if="message" class="ca-done" role="status">{{ message }}</p>
    <div v-if="command" class="ca-command">
      <code>{{ command }}</code><button @click="copy">{{ copied ? "Đã chép" : "Chép" }}</button>
    </div>
    <button v-if="needsRestart" :disabled="busy" @click="restart">Khởi động lại app Codex</button>
    <p v-if="error" class="ca-error" role="alert">{{ error }}</p>
  </dialog>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { useControlStore } from "@/stores/control";
import type { CodexTwin } from "./office";

interface Reading { primary?: number | null; secondary?: number | null; allowed?: boolean | null }
interface Accounts {
  active: string | null; waiting: number; appRunning: boolean;
  accounts: { id: string; email: string | null; plan: string | null; reading: Reading | null }[];
}
interface Switched {
  switched: boolean; reason: string; email: string | null;
  opened: "app" | "terminal" | null; command: string | null; background: number;
}

const props = defineProps<{ twin: CodexTwin; chat?: string; working?: boolean }>();
const emit = defineEmits<{ close: [] }>();
const control = useControlStore();
const dialog = ref<HTMLDialogElement>(), data = ref<Accounts | null>(null);
const busy = ref(false), message = ref(""), error = ref(""), command = ref(""), copied = ref(false), needsRestart = ref(false);
const title = computed(() => `Tài khoản ${props.twin === "cli" ? "Codex CLI" : "app Codex"}`);

function quota(r: Reading | null) {
  if (!r) return "Chưa đọc được quota";
  const used = `Đã dùng ${r.primary ?? "?"}% của 5 giờ, ${r.secondary ?? "?"}% của tuần`;
  return r.allowed === false ? `Hết quota · ${used}` : used;
}
async function run(action: () => Promise<void>) {
  busy.value = true;
  error.value = "";
  try { await action(); } catch (e) { error.value = e instanceof Error ? e.message : String(e); }
  finally { busy.value = false; }
}
async function load() { data.value = (await control.request("/codex/accounts", { twin: props.twin })) as Accounts; }
async function change(account: string, resumeChat: boolean) {
  message.value = command.value = "";
  needsRestart.value = false;
  await run(async () => {
    try {
      const { result: r } = await control.request("/codex/switch",
        { twin: props.twin, account, ...(resumeChat ? { chat: props.chat } : {}), confirm: true }) as { result: Switched };
      if (!r.switched) {
        throw new Error(r.reason.startsWith("Codex did not accept")
          ? `Đăng nhập đã lưu của tài khoản này không còn dùng được, nên vẫn giữ tài khoản cũ. Đăng nhập lại bằng: oab codex account add --${props.twin}`
          : `Chưa đổi được: ${r.reason}`);
      }
      command.value = r.command ?? "";
      message.value = `Đã đổi sang ${r.email ?? "tài khoản đã chọn"}. ` + (
        r.background ? "Chat này chạy tiếp trong vòng một phút."
        : r.opened === "app" ? "App Codex đã mở lại đúng chat này; bấm Enter ở đó để chạy tiếp."
        : r.command ? "Để chạy tiếp chat này, đóng phiên cũ của nó nếu còn mở rồi chạy lệnh dưới đây trong terminal."
        : props.twin === "cli" ? "Các lượt Codex CLI mới sẽ dùng tài khoản này." : "");
      needsRestart.value = props.twin === "desktop" && r.opened !== "app" && !!data.value?.appRunning;
      if (needsRestart.value) message.value += "App Codex vẫn giữ tài khoản cũ cho tới khi được mở lại.";
    } finally { await load(); }
  });
}
async function resume() {
  await run(async () => {
    const { result } = await control.request("/codex/continue", { twin: props.twin, confirm: true }) as { result: number };
    message.value = `${result} việc sẽ chạy tiếp trong vòng một phút.`;
    await load();
  });
}
async function restart() {
  await run(async () => {
    await control.request("/codex/restart-app", { confirm: true });
    needsRestart.value = false;
    message.value = "Đã mở lại app Codex với tài khoản mới.";
  });
}
async function copy() {
  try {
    await navigator.clipboard.writeText(command.value);
    copied.value = true;
    window.setTimeout(() => { copied.value = false; }, 1600);
  } catch { /* The command stays selectable. */ }
}
onMounted(() => { dialog.value?.showModal(); void run(load); });
</script>

<style scoped>
.ca { width: min(460px, 94vw); max-height: 90vh; margin: auto; padding: 16px; border: 1px solid #39485c; border-radius: 16px; background: #0d1522; color: #e2eaf5; font-size: .875rem; overflow: auto; }
.ca[open] { display: grid; gap: 12px; }
.ca::backdrop { background: #050a12b8; }
.ca header, .ca-who, .ca-actions, .ca-command { display: flex; align-items: center; gap: 8px; }
.ca-actions { flex-wrap: wrap; }
.ca h3 { font-size: 1rem; font-weight: 650; }
.ca ul { display: grid; gap: 8px; margin: 0; padding: 0; list-style: none; }
.ca li { display: grid; gap: 8px; padding: 12px; border: 1px solid #263448; border-radius: 12px; background: #111a29; overflow-wrap: anywhere; }
.ca li.active { border-color: #83eacb; }
.ca-who span { margin-left: auto; padding: 2px 10px; border-radius: 999px; background: #83eacb; color: #0b2826; font-size: .75rem; font-weight: 650; white-space: nowrap; }
.ca button { padding: 6px 12px; border: 1px solid #39485c; border-radius: 7px; background: #1c293c; color: inherit; font-size: .8rem; }
.ca button:hover:not(:disabled) { background: #2a3b53; }
.ca button:disabled { opacity: .5; }
.ca button:focus-visible { outline: 2px solid #82efce; outline-offset: 1px; }
.ca .ca-main { background: #2563eb; border-color: #3b82f6; }
.ca .ca-main:hover:not(:disabled) { background: #1d4ed8; }
.ca .ca-close { margin-left: auto; padding: 0 9px; border: 0; background: none; font-size: 1.25rem; }
.ca p { margin: 0; line-height: 1.5; }
.ca-hint { color: #9fb1c8; font-size: .8rem; }
.ca-done { color: #83eacb; }
.ca-error { color: #fca5a5; overflow-wrap: anywhere; }
.ca code { font-size: .78rem; color: #fde68a; user-select: all; overflow-wrap: anywhere; }
.ca-command { padding: 10px; border-radius: 8px; background: #0b1320; }
.ca-command code { flex: 1; min-width: 0; }
</style>
