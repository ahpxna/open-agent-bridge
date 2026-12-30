<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useControlStore } from "@/stores/control";
import CodexAccountDialog from "@/components/company/CodexAccountDialog.vue";
import type { CodexTwin } from "@/components/company/office";

const props = defineProps<{ section: string }>();
const api = useControlStore();
const sections = [
  { id: "workers", title: "Worker và quota" }, { id: "jobs", title: "Job" },
  { id: "changes", title: "Hàng duyệt thay đổi" }, { id: "chats", title: "Chat và route" },
  { id: "policies", title: "Policy" }, { id: "services", title: "Gateway và service" },
];
const title = computed(() => sections.find(s => s.id === props.section)?.title ?? "Bảng điều khiển");
const data = ref<any>(null), history = ref<any[]>([]), detail = ref<any>(null), notice = ref("");
const project = ref(""), scope = ref("all"), worker = ref("gemini"), reason = ref("quota"), evidence = ref("");
const expires = ref(""), minutes = ref(120), message = ref(""), selectedChat = ref("");
const outageChat = ref(""), accountTwin = ref<CodexTwin | null>(null);
const fileId = ref(""), file = ref<any>(null), content = ref(""), ledger = ref<any[]>([]), ledgerPath = ref("");
const routeEdit = ref(""), pairThread = ref(""), selectedPair = ref<any>(null);
const argumentsText = ref(""), service = ref<any>(null), logs = ref<any[]>([]), models = ref<any>(null);
const preview = ref<any>(null), previewAction = ref<(() => Promise<void>) | null>(null);
let reloadPending = false;
const pretty = (value: unknown) => JSON.stringify(value, null, 2);
const time = (value: string | number) => value ? new Date(value).toLocaleString("vi-VN") : "—";
const enc = encodeURIComponent;
const routes = computed(() => data.value?.routes ?? []);
const filteredJobs = computed(() => (data.value?.jobs ?? []).filter((j: any) => !project.value || j.project === project.value));
const filteredPlans = computed(() => (data.value?.plans ?? []).filter((p: any) => !project.value || p.project === project.value));
async function run(action: () => Promise<void>) {
  if (api.busy) return;
  api.busy = true; api.error = ""; notice.value = "";
  try { await action(); } catch (e) { api.error = e instanceof Error ? e.message : String(e); }
  finally {
    api.busy = false;
    if (reloadPending) { reloadPending = false; void run(load); }
  }
}
async function load() {
  const section = props.section;
  const result = await api.request(section === "policies" ? "/files" : `/${section}`);
  if (section !== props.section) return;
  data.value = result;
  if (section === "chats" && selectedPair.value) selectedPair.value = result.pairs.find((p: any) => p.source_key === selectedPair.value.source_key) ?? null;
  history.value = await api.request("/history");
  if (section === "changes") ledger.value = await api.request("/ledger" + (ledgerPath.value ? `?path=${enc(ledgerPath.value)}` : ""));
  if (section === "workers" && !project.value) project.value = result.routes[0]?.project ?? "";
}
async function mutate(path: string, body: any, confirmation?: string, reconnect = false) {
  if (confirmation && !window.confirm(confirmation)) return;
  await run(async () => {
    let result: any;
    try { result = await api.request(path, { ...body, ...(confirmation ? { confirm: true } : {}) }); }
    catch (e) {
      if (reconnect && e instanceof Error && (e.name === "TypeError" || e.name === "TimeoutError")) {
        await api.reconnect(); await load(); notice.value = "Đã kết nối lại. Kiểm tra kết quả dịch vụ; không tự gửi lại thao tác."; return;
      }
      throw e;
    }
    if (reconnect) await api.reconnect();
    await load(); notice.value = "Đã ghi nhận thao tác của người dùng.";
    if (path === "/workers/quota") detail.value = result.result;
    if (path.startsWith("/changes/") && detail.value?.id) detail.value = await api.request(`/changes/${enc(detail.value.id)}`);
    if (path.startsWith("/files/") && fileId.value) await openFile();
  });
}
async function openFile() { file.value = await api.request(`/files/${enc(fileId.value)}`); content.value = file.value.content; }
async function review(id: string) { await run(async () => { detail.value = await api.request(`/changes/${enc(id)}`); evidence.value = ""; }); }
async function audit(action: string) {
  await mutate(`/changes/${enc(detail.value.id)}/${action}`, { hash: detail.value.hash, verdict: "accepted", evidence: ['audit', 'reject'].includes(action) ? evidence.value.split("\n").filter(s => s.trim()) : undefined },
    `Xác nhận ${action} đúng bản hash ${detail.value.hash}?`);
}
async function previewUndo(entry: any) {
  await run(async () => {
    preview.value = await api.request(`/history/${enc(entry.id)}/preview`, {});
    const hash = preview.value.previewHash;
    previewAction.value = async () => { await mutate(`/history/${enc(entry.id)}/undo`, { previewHash: hash }, "Xác nhận hoàn tác bản ghi đã xem thử?", entry.action === "service" && entry.target === "registry"); };
  });
}
async function previewRollback(entry: any, path: string) {
  await run(async () => {
    preview.value = await api.request("/ledger/preview", { id: entry.id, path });
    const hash = preview.value.previewHash;
    previewAction.value = async () => { await mutate("/ledger/rollback", { id: entry.id, path, previewHash: hash }, "Khôi phục tệp về bản trước đã xem thử?"); };
  });
}
async function applyPreview() { const action = previewAction.value; preview.value = null; if (action) await action(); }
async function openService(row: any) {
  await run(async () => { service.value = row; argumentsText.value = pretty(row.arguments); logs.value = await api.request(`/services/${enc(row.name)}/logs`); });
}
async function saveArguments() {
  let args: unknown;
  try { args = JSON.parse(argumentsText.value); } catch { api.error = "Đối số phải là mảng JSON."; return; }
  await mutate(`/services/${enc(service.value.name)}/arguments`, { arguments: args, hash: service.value.hash },
    "Sao lưu plist, kiểm tra rồi nạp lại dịch vụ với các đối số này?", service.value.name === "registry");
  service.value = data.value?.find((s: any) => s.name === service.value?.name) ?? null;
}
async function saveRoute() {
  let body: unknown;
  try { body = JSON.parse(routeEdit.value); } catch { api.error = "Route phải là JSON hợp lệ."; return; }
  await mutate("/chats/route", body, "Xác nhận đổi liên kết Gemini của dự án?");
}
watch(() => props.section, () => {
  data.value = null; detail.value = null; file.value = null; service.value = null; preview.value = null; project.value = "";
  if (api.busy) reloadPending = true;
  else void run(load);
}, { immediate: true });
</script>

<template>
  <main class="control">
    <div class="heading"><div><p class="eyebrow">AGENT BRIDGE · ĐIỀU KHIỂN CỤC BỘ</p><h1>{{ title }}</h1></div>
      <button :disabled="api.busy" @click="run(load)">Tải lại</button></div>
    <nav aria-label="Các mục điều khiển"><RouterLink v-for="s in sections" :key="s.id" :to="`/control/${s.id}`">{{ s.title }}</RouterLink></nav>
    <p v-if="api.reconnecting" role="status" class="notice">đang kết nối lại…</p>
    <p v-else-if="api.busy" role="status">Đang xử lý…</p>
    <p v-if="api.error" role="alert" class="error">{{ api.error }}</p>
    <p v-if="notice" role="status" class="notice">{{ notice }}</p>
    <fieldset :disabled="api.busy">
      <template v-if="section === 'workers' && data">
        <div class="grid"><section><h2>Khả dụng và sự cố</h2>
          <label>Dự án<select v-model="project"><option v-for="r in routes" :key="r.project" :value="r.project">{{ r.project }}</option></select></label>
          <label>Worker<select v-model="worker"><option>gemini</option><option>codex</option><option>claude</option><option>antigravity</option></select></label>
          <label>Chat gặp sự cố<select v-model="outageChat"><option value="">Quota tài khoản (toàn cục)</option><option v-for="c in data.clients.filter((c: any) => c.projectPath === project)" :key="c.agentId" :value="c.agentId">{{ c.name }} · {{ c.agentId }}</option></select></label>
          <label>Lý do<select v-model="reason"><option value="quota">Hết quota</option><option value="tools">Công cụ</option><option value="login">Đăng nhập</option><option value="permission">Quyền truy cập</option></select></label>
          <label>Bằng chứng<textarea v-model="evidence" /></label><label>Hết hạn (không bắt buộc)<input v-model="expires" type="datetime-local"></label>
          <div class="actions"><button :disabled="!project || !evidence" @click="mutate('/workers/availability', { project, provider: worker, action: 'report', reason, agentId: outageChat || undefined, evidence, expiresAt: expires ? new Date(expires).getTime() : undefined })">Báo sự cố</button>
          <button :disabled="!project || !evidence" @click="mutate('/workers/availability', { project, provider: worker, action: 'clear', agentId: outageChat || undefined, evidence })">Xóa sự cố</button></div>
          <pre>{{ pretty(data.status) }}</pre>
          <article v-for="o in data.outages" :key="o.key"><pre>{{ pretty(o) }}</pre><button :disabled="!evidence" @click="mutate(`/workers/outages/${enc(o.key)}/clear`, { evidence })">Xóa bản ghi này</button></article>
        </section><section><h2>Giữ / tiếp tục pipeline</h2>
          <label>Phạm vi<select v-model="scope"><option value="all">Tất cả dự án</option><option v-for="r in routes" :key="r.project" :value="r.project">{{ r.project }}</option></select></label>
          <label>Số phút<input v-model.number="minutes" type="number" min="1" max="1440"></label>
          <div class="actions"><button @click="mutate('/workers/hold', { scope, minutes, action: 'hold' }, 'Giữ pipeline và ngắt lượt Codex đang chạy trong phạm vi đã chọn?')">Giữ</button>
          <button @click="mutate('/workers/hold', { scope, action: 'release' })">Tiếp tục</button></div><pre>{{ pretty(data.holds) }}</pre>
          <h2>Tài khoản và quota</h2><div class="actions"><button @click="accountTwin = 'desktop'">Đổi tài khoản app Codex</button>
          <button @click="accountTwin = 'cli'">Đổi tài khoản Codex CLI</button><button @click="mutate('/workers/quota', {})">Đọc quota mới</button></div>
          <CodexAccountDialog v-if="accountTwin" :twin="accountTwin" @close="accountTwin = null; run(load)" />
          <pre>{{ pretty({ quotaCodexApp: data.codexReading, quotaCodexCli: data.codexCliReading, antigravity: data.antigravity }) }}</pre>
          <pre v-if="detail">{{ pretty(detail) }}</pre>
        </section></div>
      </template>

      <template v-if="section === 'jobs' && data">
        <label>Lọc dự án<select v-model="project"><option value="">Tất cả</option><option v-for="p in [...new Set(data.plans.map((p: any) => p.project))]" :key="String(p)" :value="p">{{ p }}</option></select></label>
        <section><h2>Kế hoạch Argon</h2><p v-if="!filteredPlans.length">Chưa có kế hoạch.</p>
          <details v-for="p in filteredPlans" :key="p.id"><summary>{{ p.objective }} · {{ p.id }}</summary><pre>{{ pretty(p) }}</pre></details></section>
        <section><h2>Job và check-in</h2><p v-if="!filteredJobs.length">Chưa có job.</p>
          <label>Nội dung làm rõ / gửi lại<textarea v-model="message" placeholder="Yêu cầu gửi tới Gemini" /></label>
          <details v-for="j in filteredJobs" :key="j.id"><summary>{{ j.state }} · {{ j.project }} · {{ j.id }}</summary>
            <pre>{{ pretty(j) }}</pre><div class="actions">
              <button :disabled="!message || !['submitted', 'submitting'].includes(j.state)" @click="mutate(`/jobs/${enc(j.id)}/clarify`, { text: message })">Gửi làm rõ</button>
              <button :disabled="j.state !== 'queued'" @click="mutate(`/jobs/${enc(j.id)}/cancel`, {}, 'Hủy job đang chờ?')">Hủy job</button>
              <button :disabled="!message || !['completed', 'cancelled'].includes(j.state)" @click="mutate(`/jobs/${enc(j.id)}/resubmit`, { text: message }, 'Gửi job mới trên cùng kế hoạch?')">Gửi lại cùng kế hoạch</button>
            </div></details>
          <p class="hint">Job đã bắt đầu cần Gemini xác nhận dừng qua tin làm rõ. Không tự đánh dấu hủy khi worker vẫn chạy.</p>
        </section>
      </template>

      <template v-if="section === 'changes' && data">
        <section><h2>Đề xuất</h2><p v-if="!data.length">Chưa có đề xuất.</p>
          <button v-for="c in data" :key="c.id" class="row" @click="review(c.id)">{{ c.state }} · {{ c.id }} · {{ c.hash.slice(0, 12) }}</button>
        </section>
        <section v-if="detail"><h2>{{ detail.id }} · {{ detail.state }}</h2><p class="hash">Hash: {{ detail.hash }}</p>
          <div v-for="f in detail.files" :key="f.path"><h3>{{ f.path }}</h3><div class="diff"><div><h4>Hiện tại</h4><pre>{{ f.before }}</pre></div><div><h4>Đề xuất</h4><pre>{{ f.after ?? '(xóa tệp)' }}</pre></div></div></div>
          <label>Bằng chứng đánh giá (mỗi dòng một mục)<textarea v-model="evidence" placeholder="Kết quả kiểm tra, lệnh test và nhận xét của bạn" /></label>
          <div class="actions"><button :disabled="!evidence.trim()" @click="audit('audit')">Ghi đánh giá chấp nhận</button><button @click="audit('approve')">Duyệt đúng hash</button>
          <button @click="audit('apply')">Áp dụng</button><button :disabled="!evidence.trim()" @click="audit('reject')">Từ chối</button></div>
          <details><summary>Bằng chứng và lịch sử duyệt</summary><pre>{{ pretty({ auditBy: detail.auditBy, approvedBy: detail.approvedBy, evidence: detail.evidence, ledger: detail.ledger }) }}</pre></details>
        </section>
        <section><h2>Lịch sử sửa tệp</h2><label>Đường dẫn tệp được phép<input v-model="ledgerPath" placeholder="Để trống để xem tất cả tệp được phép"></label><button @click="run(load)">Lọc lịch sử</button>
          <p v-if="!ledger.length">Chưa có bản ghi phù hợp.</p>
          <article v-for="e in ledger" :key="e.id"><p>{{ time(e.time) }} · {{ e.agent }} · {{ e.tool }}</p><div v-for="f in e.files" :key="f.path" class="actions"><code>{{ f.path }}</code><button @click="previewRollback(e, f.path)">Xem thử khôi phục</button></div></article>
        </section>
      </template>

      <template v-if="section === 'chats' && data">
        <div class="grid"><section><h2>Chat Claude / Codex</h2><label>Chat nhận<select v-model="selectedChat"><option value="">Chọn chat</option><option v-for="c in data.clients" :key="c.agentId" :value="c.agentId">{{ c.offline ? 'Ngoại tuyến' : 'Trực tuyến' }} · {{ c.sessionContext.provider }} · {{ c.sessionContext.title || c.name }} · {{ c.projectPath }}</option></select></label>
          <label>Tin nhắn<textarea v-model="message" /></label><button :disabled="!selectedChat || !message" @click="mutate('/chats/message', { agentId: selectedChat, text: message }, 'Gửi tin nhắn này? Tin đã gửi không thể thu hồi.')">Gửi tin nhắn</button>
          <details><summary>Danh sách chat và định danh</summary><pre>{{ pretty(data.clients) }}</pre></details>
        </section><section><h2>Route Gemini</h2><p class="hint">Folder phải trùng dự án. Route có job đã ghim sẽ được bảo vệ.</p>
          <button v-for="r in data.routes" :key="r.project" class="row" @click="routeEdit = pretty({ project: r.project, folder: r.folder, title: r.title, account: r.account, status: r.status, evidence: r.evidence, revision: r.revision })">{{ r.project }} · {{ r.title }}</button>
          <label>Liên kết (JSON)<textarea v-model="routeEdit" class="editor" spellcheck="false" /></label><button :disabled="!routeEdit" @click="saveRoute">Lưu route</button>
        </section></div>
        <section><h2>Cặp Claude – Codex</h2><button v-for="p in data.pairs" :key="p.source_key" class="row" @click="selectedPair = p; pairThread = p.thread_id">{{ p.source_id }} → {{ p.thread_id }} · {{ p.cwd }}</button>
          <template v-if="selectedPair"><pre>{{ pretty(selectedPair) }}</pre><label>Codex thread UUID<input v-model="pairThread"></label><button @click="mutate('/chats/pair', { key: selectedPair.source_key, threadId: pairThread, expectedThread: selectedPair.thread_id }, 'Đổi cặp sang chat Codex hiện có trong cùng dự án?')">Đổi cặp</button></template>
        </section>
      </template>

      <template v-if="section === 'policies' && data">
        <section><label>Tệp chính sách / hướng dẫn<select v-model="fileId" @change="run(openFile)"><option value="">Chọn tệp</option><option v-for="f in data" :key="f.id" :value="f.id">{{ f.path }}</option></select></label>
          <template v-if="file"><p class="hash">{{ file.path }} · {{ file.exists ? file.hash : 'Chưa có tệp' }}</p>
            <p v-if="file.redacted" class="error">Có thông tin xác thực đã ẩn. Không thể lưu tệp này từ bảng điều khiển.</p>
            <label>Nội dung<textarea v-model="content" class="editor large" spellcheck="false" :readonly="file.redacted" /></label>
            <button :disabled="file.redacted" @click="mutate(`/files/${enc(fileId)}`, { content, hash: file.hash }, 'Lưu chính sách sau khi kiểm tra và sao lưu bản trước?')">Kiểm tra và lưu</button>
            <p class="hint">Profile ChatGPT chỉ có hiệu lực khi gateway được chạy với --chatgpt-profile trỏ tới tệp này. Thay đổi hướng dẫn được đọc theo vòng đời của từng worker.</p>
          </template>
        </section>
      </template>

      <template v-if="section === 'services' && data">
        <section><h2>Năm dịch vụ launchd</h2><article v-for="s in data" :key="s.name"><div class="actions"><strong>{{ s.name }}</strong><span>{{ s.state || s.error }} · PID {{ s.pid || '—' }}</span>
          <button @click="openService(s)">Log và đối số</button><button @click="mutate(`/services/${enc(s.name)}/restart`, {}, `Khởi động lại ${s.name}?`, s.name === 'registry')">Khởi động lại</button></div><pre v-if="s.result">{{ pretty(s.result) }}</pre></article>
        </section>
        <section v-if="service"><h2>{{ service.name }}</h2><label>ProgramArguments (mảng JSON)<textarea v-model="argumentsText" class="editor" spellcheck="false" /></label>
          <button :disabled="!service.exists || service.redacted" @click="saveArguments">Kiểm tra plist và nạp lại</button>
          <p class="hint">Giữ nguyên chương trình đầu tiên. Bản plist cũ được sao lưu trước khi nạp lại.</p>
          <div v-for="log in logs" :key="log.stream"><h3>{{ log.stream }}</h3><pre>{{ log.text || '(trống)' }}</pre></div>
        </section>
        <section><h2>Model gateway</h2><button @click="run(async () => { models = await api.request('/models'); })">Đọc danh sách model</button><pre v-if="models">{{ pretty(models) }}</pre></section>
      </template>

      <section class="history"><h2>Nhật ký thao tác của người dùng</h2><p class="hint">Xem thử trước khi hoàn tác. Gửi tin, quota probe và khởi động lại không thể thu hồi. Tệp đã áp dụng được khôi phục trong lịch sử sửa tệp.</p>
        <p v-if="!history.length">Chưa có thao tác.</p>
        <details v-for="e in history.slice(0, 100)" :key="e.id"><summary>{{ time(e.at) }} · {{ e.action }} · {{ e.status }} · {{ e.target }}</summary><pre>{{ pretty(e) }}</pre>
          <button v-if="e.undoable && e.status === 'done'" @click="previewUndo(e)">Xem thử hoàn tác</button></details>
      </section>
    </fieldset>
    <div v-if="preview" class="overlay"><section role="dialog" aria-modal="true" aria-label="Xem thử khôi phục" tabindex="-1"><h2>Xem thử · chưa ghi thay đổi</h2><pre>{{ pretty(preview) }}</pre><div class="actions"><button @click="preview = null">Đóng</button><button :disabled="api.busy || preview.redacted" @click="applyPreview">Tiếp tục xác nhận khôi phục</button></div></section></div>
  </main>
</template>

<style scoped>
.control { max-width: 1440px; margin: auto; padding: 28px; color: var(--text-ink, #271d19); }
.heading, .actions { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.actions { justify-content: flex-start; margin: 12px 0; }
.eyebrow { color: var(--text-ghost, #8c7562); font-size: .85rem; } .hint { color: var(--text-dim, #a4adbe); font-size: .85rem; }
h1 { font-size: 1.8rem; margin: 8px 0 20px; } h2 { font-size: 1.15rem; margin: 0 0 16px; } h3, h4 { margin: 16px 0 8px; }
nav { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 24px; } nav a { padding: 10px 14px; border: 1px solid rgba(39, 29, 25, .3); border-radius: 8px; color: inherit; text-decoration: none; } nav .router-link-active { background: #234d56; border-color: #65b4bd; color: #f3f6fa; }
fieldset { border: 0; padding: 0; min-width: 0; } section { background: var(--bg-panel, #161e2b); color: #e4e7ed; border: 1px solid #354053; border-radius: 12px; padding: 20px; margin-bottom: 20px; min-width: 0; }
.grid, .diff { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 20px; }
label { display: block; margin: 14px 0; font-size: .9rem; } input, select, textarea { display: block; width: 100%; box-sizing: border-box; margin-top: 7px; padding: 10px; color: inherit; background: #101722; border: 1px solid #566279; border-radius: 6px; } textarea { min-height: 90px; resize: vertical; }
.editor { font-family: monospace; min-height: 220px; } .large { min-height: 450px; }
button { border: 1px solid #62768c; background: #253a4d; color: #f3f6fa; padding: 9px 14px; border-radius: 6px; cursor: pointer; } button:hover { background: #33516b; } button:disabled { opacity: .45; cursor: default; }
button.row { display: block; width: 100%; text-align: left; margin: 8px 0; overflow-wrap: anywhere; }
pre { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 460px; overflow: auto; background: #0d1420; padding: 14px; border-radius: 6px; font-size: .8rem; line-height: 1.6; } code, .hash { overflow-wrap: anywhere; font-family: monospace; font-size: .8rem; }
details, article { border-top: 1px solid #354053; padding: 14px 0; } summary { cursor: pointer; overflow-wrap: anywhere; } .error { color: #ffb1b1; background: #47232c; padding: 14px; border-radius: 6px; } .notice { color: #a2e8db; background: #173f3b; padding: 14px; border-radius: 6px; }
.overlay { position: fixed; inset: 0; z-index: 100; background: #000b; display: grid; place-items: center; padding: 24px; } .overlay section { max-width: 950px; width: 100%; max-height: 85vh; overflow: auto; box-sizing: border-box; }
:focus-visible { outline: 2px solid #94d9ec; outline-offset: 3px; }
@media (max-width: 850px) { .grid, .diff { grid-template-columns: 1fr; } .control { padding: 16px; } }
</style>
