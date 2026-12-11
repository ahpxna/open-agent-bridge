import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RegistryServer } from "../registry/server.js";
import { saveState, type PipelineState } from "../pipeline/state.js";

let root = "";
let server: RegistryServer | undefined;

function makeState(): PipelineState {
  return {
    runId: "run-123",
    createdAt: 1,
    updatedAt: 1,
    baseSha: "abc123",
    config: {
      project: "demo",
      repo: "owner/repo",
      baseBranch: "main",
      testCommand: "pnpm test",
      maxRounds: 3,
      piecesFile: "pieces.md",
      threadPrefix: "pipeline",
      noPrTimeoutMin: 30,
    },
    pieces: [{
      n: 1,
      title: "API",
      slug: "api",
      wave: 1,
      branch: "tp/api",
      dependsOn: [],
      brief: "Read-only registry endpoints",
      thread: "thread-1",
      status: "ready",
      round: 2,
      lastTest: { newFailures: [], at: 10, ok: true },
      lastReview: { verdict: "lgtm", defects: [], at: 11 },
      history: [{ at: 12, event: "ready" }],
    }],
  };
}

afterEach(async () => {
  if (server) await server.stop();
  server = undefined;
  vi.unstubAllEnvs();
  if (root) rmSync(root, { recursive: true, force: true });
  root = "";
});

describe("pipeline registry API", () => {
  it("lists run counts, serves a run, and returns 404 for invalid or unknown IDs", async () => {
    root = mkdtempSync(join(tmpdir(), "oab-pipeline-api-"));
    vi.stubEnv("OAB_PIPELINES_DIR", join(root, "pipelines"));
    const state = makeState();
    saveState(state);

    server = new RegistryServer(0, { dbPath: join(root, "registry.sqlite") });
    await server.start();
    const address = (server as unknown as {
      httpServer: { address(): { port: number } | string | null };
    }).httpServer.address();
    if (!address || typeof address === "string") throw new Error("Registry did not bind a TCP port");
    const baseUrl = `http://localhost:${address.port}`;

    const listResponse = await fetch(`${baseUrl}/api/pipelines`);
    expect(listResponse.status).toBe(200);
    const runs = await listResponse.json() as Array<{ runId: string; counts: Record<string, number> }>;
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ runId: "run-123", counts: { ready: 1, stuck: 0, queued: 0 } });

    const detailResponse = await fetch(`${baseUrl}/api/pipelines/run-123`);
    expect(detailResponse.status).toBe(200);
    expect(await detailResponse.json()).toMatchObject({ runId: "run-123", pieces: [{ n: 1, status: "ready" }] });

    expect((await fetch(`${baseUrl}/api/pipelines/missing`)).status).toBe(404);
    expect((await fetch(`${baseUrl}/api/pipelines/bad%21`)).status).toBe(404);
  });
});
