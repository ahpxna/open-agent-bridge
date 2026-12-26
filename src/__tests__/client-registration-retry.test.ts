import { expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { ChannelClientRuntime } from "../client/channel-client-runtime.js";
import type { ChannelTransport } from "../client/channel-transport.js";
import type { AgentRegistration } from "../types/messages.js";

it("registers again after a registration the registry did not answer", async () => {
  const registerClient = vi.fn().mockRejectedValueOnce(new Error("fetch failed")).mockResolvedValue(undefined);
  const transport = {
    registerClient,
    deregisterClient: vi.fn().mockResolvedValue(undefined),
    sendHeartbeat: vi.fn().mockResolvedValue(undefined),
    connectWs: vi.fn().mockReturnValue({ close: vi.fn(), on: vi.fn(), readyState: 1 }),
    identifyWebSocket: vi.fn(),
  } as unknown as ChannelTransport;
  const runtime = new ChannelClientRuntime({ transport, reconnectDelayMs: 999_999, maxReconnectAttempts: 0 });
  const registration = { agentId: "client-claude-code-1", entryType: "client" } as AgentRegistration;
  await expect(runtime.activateClient(registration)).rejects.toThrow("fetch failed");
  expect(runtime.getCurrentAgentId()).toBeNull();
  vi.useFakeTimers();
  try {
    const activated = runtime.activateClient(registration);
    await vi.advanceTimersByTimeAsync(5_000);
    await activated;
  } finally { vi.useRealTimers(); }
  expect(registerClient).toHaveBeenCalledTimes(2);
  await runtime.deactivateClient();
});

it("comes back after the registry was down long enough to refuse a reconnect", async () => {
  const listen = (port: number) => new Promise<WebSocketServer>(done => { const s: WebSocketServer = new WebSocketServer({ port, host: "127.0.0.1" }, () => { done(s); }); });
  let server = await listen(0);
  const port = (server.address() as { port: number }).port;
  let refused = 0;
  const transport = {
    connectWebSocket: (o: { onOpen?: () => void; onClose?: (code: number) => void; onError?: () => void }) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`);
      ws.on("open", () => o.onOpen?.());
      ws.on("close", code => o.onClose?.(code));
      ws.on("error", () => { refused++; o.onError?.(); });
      return ws;
    },
  } as unknown as ChannelTransport;
  const runtime = new ChannelClientRuntime({ transport, reconnectDelayMs: 1 });
  const opened = () => new Promise<void>(done => { const off = runtime.on("ws.open", () => { off(); done(); }); });
  const first = opened();
  runtime.connect();
  await first;
  for (const c of server.clients) c.terminate();
  await new Promise(done => server.close(done));
  await vi.waitFor(() => expect(refused).toBeGreaterThan(0), { timeout: 3_000 });
  const again = opened();
  server = await listen(port);
  await again;
  await runtime.destroyRuntime();
  await new Promise(done => server.close(done));
});
