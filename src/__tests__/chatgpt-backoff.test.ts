import { describe, expect, it } from "vitest";
import {
  BACKOFF_SCHEDULE_MS,
  GIVE_UP_MS,
  nextBackoffMs,
  recordPendingRetry,
} from "../client/chatgpt-bridge-service.js";

describe("ChatGPT pending-turn backoff", () => {
  it("backs off pending turns 1/2/4/8/15m and gives up after 45m", () => {
    expect(BACKOFF_SCHEDULE_MS).toEqual([60_000, 120_000, 240_000, 480_000, 900_000]);
    expect(nextBackoffMs(0)).toBe(60_000);
    expect(nextBackoffMs(1)).toBe(120_000);
    expect(nextBackoffMs(2)).toBe(240_000);
    expect(nextBackoffMs(3)).toBe(480_000);
    expect(nextBackoffMs(4)).toBe(900_000);
    expect(nextBackoffMs(99)).toBe(900_000);

    let t = 1_000_000;
    let state = undefined;
    const delays: number[] = [];
    for (let i = 0; i < 6; i++) {
      const res = recordPendingRetry(state, t);
      expect(res.giveUp).toBe(false);
      delays.push(res.state.nextAt - t);
      t = res.state.nextAt;
      state = res.state;
    }
    expect(delays).toEqual([60_000, 120_000, 240_000, 480_000, 900_000, 900_000]);
    const finalRes = recordPendingRetry(state, 1_000_000 + GIVE_UP_MS);
    expect(finalRes.giveUp).toBe(true);
  });
});
