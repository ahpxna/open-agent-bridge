import { defineStore } from "pinia";
import { ref } from "vue";

export const useControlStore = defineStore("control", () => {
  const token = ref("");
  const reconnecting = ref(false);
  const error = ref("");
  const busy = ref(false);
  async function request(path: string, body?: unknown, signal?: AbortSignal): Promise<any> {
    if (body !== undefined && !token.value) await session();
    const response = await fetch(`/api/control${path}`, {
      method: body === undefined ? "GET" : "POST",
      credentials: "same-origin",
      headers: body === undefined ? {} : { "Content-Type": "application/json", "x-agent-bridge-control": token.value },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: signal ?? AbortSignal.timeout(120_000),
    });
    const result = await response.json().catch(() => ({ error: "Registry chưa sẵn sàng" }));
    if (!response.ok) {
      if (response.status === 403) token.value = "";
      throw new Error(result.error ?? `Lỗi HTTP ${response.status}`);
    }
    return result;
  }
  async function session() { token.value = (await request("/session")).token; }
  async function reconnect() {
    reconnecting.value = true;
    token.value = "";
    await new Promise(resolve => setTimeout(resolve, 1800));
    for (let attempt = 0; attempt < 60; attempt++) {
      try { await session(); reconnecting.value = false; return; }
      catch { await new Promise(resolve => setTimeout(resolve, 2000)); }
    }
    reconnecting.value = false;
    throw new Error("Chưa kết nối lại được. Kiểm tra registry rồi bấm Tải lại; thao tác ghi không được tự gửi lại.");
  }
  return { token, error, busy, reconnecting, request, session, reconnect };
});
