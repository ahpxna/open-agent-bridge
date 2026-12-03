import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listRuns, loadState, parsePiecesFile, saveState, type PipelineState } from "../pipeline/state.js";

let root = "";

function makeState(runId: string, updatedAt = 1): PipelineState {
  return {
    runId,
    createdAt: 1,
    updatedAt,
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
    pieces: [],
  };
}

describe("pipeline state", () => {
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "oab-pipelines-"));
    vi.stubEnv("OAB_PIPELINES_DIR", root);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it("saves atomically, advances updatedAt, and lists persisted runs newest first", () => {
    const older = makeState("run-old", 1);
    const newer = makeState("run-new", 2);
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(1_000));
      saveState(older);
      vi.setSystemTime(new Date(2_000));
      saveState(newer);
    } finally {
      vi.useRealTimers();
    }

    expect(older.updatedAt).toBe(1_000);
    expect(loadState("run-old")).toMatchObject({ runId: "run-old", updatedAt: older.updatedAt });
    expect(listRuns().map((run) => run.runId)).toEqual(["run-new", "run-old"]);
    expect(readdirSync(join(root, "run-old"))).toEqual(["state.json"]);
    expect(readFileSync(join(root, "run-old", "state.json"), "utf8")).toContain('"runId": "run-old"');
  });

  it("rejects run IDs that could escape the pipelines directory", () => {
    expect(() => loadState("../outside")).toThrow(/runId/);
    expect(() => saveState(makeState("bad/name"))).toThrow(/runId/);
  });

  it("parses piece headers and optional dependencies", () => {
    const pieces = parsePiecesFile([
      "intro ignored",
      "=== PIECE 2: Dashboard polling (wave 1, branch tp/pipeline-dashboard) ===",
      "depends-on: 1, 3",
      "Build the live dashboard.",
      "",
      "=== PIECE 4: Registry API (wave 2, branch tp/pipeline-api) ===",
      "Expose read-only endpoints.",
    ].join("\n"));

    expect(pieces).toEqual([
      {
        n: 2,
        title: "Dashboard polling",
        slug: "pipeline-dashboard",
        wave: 1,
        branch: "tp/pipeline-dashboard",
        dependsOn: [1, 3],
        brief: "Build the live dashboard.",
      },
      {
        n: 4,
        title: "Registry API",
        slug: "pipeline-api",
        wave: 2,
        branch: "tp/pipeline-api",
        dependsOn: [],
        brief: "Expose read-only endpoints.",
      },
    ]);
  });
});
