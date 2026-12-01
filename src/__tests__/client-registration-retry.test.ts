import { expect, it, vi } from "vitest";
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
