import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from "vue";
import { dashboardChannelRuntime } from "@/lib/channel-runtime";
import { useRegistryStore } from "@/stores/registry";
import { useControlStore } from "@/stores/control";
import type { WsMessage } from "@/types";
import type { LiveOfficeAgent, LiveOfficeEvent } from "./office";

const taskLabels = {
  submitted: "Đã nhận việc", working: "Đang xử lý", completed: "Đã hoàn tất",
  failed: "Thất bại", canceled: "Đã hủy", "input-required": "Chờ phản hồi",
};

export function useCompanyLive() {
  const control = useControlStore();
  const registry = useRegistryStore();
  const snapshot = shallowRef<(Record<string, any> & {
    liveAgents: LiveOfficeAgent[];
    liveActivity: LiveOfficeEvent[];
  }) | null>(null);
  const working = new Map<string, {officeId: string; expires: number}>();
  const active = shallowRef(new Set<string>());
  function syncTasks() {
    const ids = new Set<string>();
    for (const [key, task] of working) {
      if (task.expires <= Date.now()) working.delete(key);
      else ids.add(task.officeId);
    }
    if (ids.size !== active.value.size || [...ids].some(id => !active.value.has(id))) active.value = ids;
  }
  const data = computed(() => {
    const current = snapshot.value;
    if (!current || !active.value.size) return current;
    return {...current, liveAgents: current.liveAgents.map((a: LiveOfficeAgent) =>
      a.online && active.value.has(a.id) ? {...a, busy: true} : a)};
  });
  const loading = ref(false);
  const loadError = ref("");
  const lastSync = ref(0);
  const now = ref(Date.now());
  const stale = computed(() => !!loadError.value || (lastSync.value > 0 && now.value - lastSync.value > 15_000));
  const status = computed(() => stale.value ? "Dữ liệu cũ" : !lastSync.value ? "Đang kết nối"
    : registry.status === "connected" ? "Trực tiếp" : "Cập nhật định kỳ");
  const streamed = shallowRef<LiveOfficeEvent[]>([]);
  const activity = computed<LiveOfficeEvent[]>(() =>
    [...streamed.value, ...(data.value?.liveActivity ?? [])].sort((a, b) => (b.at ?? 0) - (a.at ?? 0)).slice(0, 50));
  let controller: AbortController | undefined;
  let queued = false;
  let stopped = false;
  let refreshTimer: number | undefined;
  let clock: number | undefined;
  let off: (() => void) | undefined;
  let inFlight: Promise<void> | undefined;
  let lastAttempt = 0;

  // Coalesce bursts. Keep just one trailing refresh if a change arrived mid-read.
  function schedule() {
    if (stopped || document.hidden || refreshTimer !== undefined) return;
    refreshTimer = window.setTimeout(() => {
      refreshTimer = undefined;
      if (!document.hidden) void load();
    }, Math.max(180, lastAttempt + 1500 - Date.now()));
  }

  async function read() {
    controller = new AbortController();
    const timeout = window.setTimeout(() => controller?.abort(), 12_000);
    lastAttempt = Date.now();
    try {
      const result = await control.request("/company", undefined, controller.signal);
      if (!Array.isArray(result?.liveAgents) || !result?.state || !Array.isArray(result?.liveActivity)) {
        throw Error("Registry trả về dữ liệu văn phòng không đầy đủ");
      }
      if (stopped) return;
      snapshot.value = result;
      lastSync.value = now.value = Date.now();
      loadError.value = "";
    } catch (e) {
      if (!stopped) loadError.value = controller.signal.aborted ? "Registry phản hồi chậm" : String(e);
    } finally {
      clearTimeout(timeout);
    }
  }
  function load(): Promise<void> {
    if (stopped) return Promise.resolve();
    if (inFlight) {
      queued = true;
      return inFlight;
    }
    loading.value = true;
    inFlight = read().finally(() => {
      inFlight = undefined;
      loading.value = false;
      if (queued) {
        queued = false;
        schedule();
      }
    });
    return inFlight;
  }

  function receive(msg: WsMessage) {
    if (msg.type === "snapshot" || (msg.type?.startsWith("agent.") && msg.type !== "agent.heartbeat")) {
      if (msg.type === "snapshot" && loading.value && !snapshot.value) return;
      schedule();
      return;
    }
    if (msg.type !== "channel.message" && msg.type !== "task.update") return;
    const id = msg.type === "channel.message" ? "msg:" + msg.data.messageId
      : JSON.stringify([msg.data.agentId, msg.data.taskId, msg.data.state, msg.timestamp]);
    if (streamed.value.some(e => e.id === id)) return;
    const agents = data.value?.liveAgents ?? [];
    function byId(id?: string) {
      if (!id) return;
      const matches = agents.filter(a => a.agentId === id || (id === "user-ui" && a.kind === "owner"));
      if (matches.length === 1) return matches[0];
    }
    const from = byId(msg.type === "channel.message" ? msg.data.fromAgentId : msg.data.agentId);
    const to = byId(msg.type === "channel.message" ? msg.data.toAgentId : msg.data.clientId);
    if (msg.type === "task.update" && from && msg.data.taskId) {
      const key = JSON.stringify([from.id, msg.data.taskId]);
      if (msg.data.state === "working" || msg.data.state === "submitted") {
        working.set(key, {officeId: from.id, expires: Date.now() + 120_000});
      } else working.delete(key);
      syncTasks();
    }
    const project = from && from.kind !== "owner" ? from : to;
    const at = (typeof msg.timestamp === "number" ? msg.timestamp : Date.parse(msg.timestamp)) || Date.now();
    let text: string;
    if (msg.type === "task.update") {
      text = Object.hasOwn(taskLabels, msg.data.state) ? taskLabels[msg.data.state] : "Cập nhật tác vụ";
    } else {
      text = msg.data.kind === "task_request" ? "Giao việc" : "Trao đổi qua Bridge";
    }
    // Keep channel contents private. Only exact registry IDs animate a handoff.
    const event: LiveOfficeEvent = {
      id, at, source: "registry", projectName: project?.projectName ?? "Bridge",
      from: from?.id ?? "unknown", to: to?.id ?? "unknown",
      ts: new Date(at).toLocaleTimeString("vi-VN"),
      kind: msg.type === "channel.message" && msg.data.kind === "task_request" ? "handoff" : "talk",
      text,
    };
    streamed.value = [event, ...streamed.value.slice(0, 39)];
    schedule();
  }

  function onVisible() {
    if (!document.hidden) void load();
  }
  onMounted(() => {
    off = dashboardChannelRuntime.on("registry", receive);
    document.addEventListener("visibilitychange", onVisible);
    void load();
    clock = window.setInterval(() => {
      now.value = Date.now();
      if (working.size) syncTasks();
      if (!document.hidden && !loading.value && now.value - lastAttempt >= 5000) void load();
    }, 1000);
  });
  onBeforeUnmount(() => {
    stopped = true;
    off?.();
    clearInterval(clock);
    clearTimeout(refreshTimer);
    controller?.abort();
    document.removeEventListener("visibilitychange", onVisible);
  });
  return { data, load, loading, loadError, activity, lastSync, status, stale, now };
}
