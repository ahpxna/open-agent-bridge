import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  listRuns,
  loadState,
  parsePiecesFile,
  pipelinesDir,
  saveState,
  type PipelineState,
} from "../pipeline/state.js";

let root = "";
let previousPipelinesDir: string | undefined;

beforeEach(() => {
  previousPipelinesDir = process.env.OAB_PIPELINES_DIR;
  root = mkdtempSync(join(tmpdir(), "oab-pipeline-state-"));
  process.env.OAB_PIPELINES_DIR = root;
});

afterEach(() => {
  if (previousPipelinesDir === undefined) delete process.env.OAB_PIPELINES_DIR;
  else process.env.OAB_PIPELINES_DIR = previousPipelinesDir;
  rmSync(root, { recursive: true, force: true });
});

describe("pipeline state", () => {
  it("parses piece headers, branch slugs, dependency lists, and block briefs", () => {
    const pieces = parsePiecesFile(
      [
        "# Batch",
        "",
        "=== PIECE 1: Build state (wave 1, branch tp/pipeline-state) ===",
        "Implement the persistent state module.",
        "depends-on: ",
        "",
        "=== PIECE 3: Add CLI (wave 2, branch tp/pipeline-cli) ===",
        "Wire the commands.",
        "depends-on: 1, 2",
        "Add status and list.",
      ].join("\n"),
    );

    expect(pieces).toEqual([
      {
        n: 1,
        title: "Build state",
        slug: "pipeline-state",
        wave: 1,
        branch: "tp/pipeline-state",
        dependsOn: [],
        brief: "Implement the persistent state module.",
      },
      {
        n: 3,
        title: "Add CLI",
        slug: "pipeline-cli",
        wave: 2,
        branch: "tp/pipeline-cli",
        dependsOn: [1, 2],
        brief: "Wire the commands.\nAdd status and list.",
      },
    ]);
  });

  it("atomically saves, reloads, and lists a run without leaving temporary files", () => {
    const state: PipelineState = {
      runId: "20261203-1811-project",
      createdAt: 1,
      updatedAt: 1,
      baseSha: "abc123",
      config: {
        project: "/tmp/project",
        repo: "owner/repo",
        baseBranch: "main",
        testCommand: "pnpm test",
        maxRounds: 3,
        piecesFile: "/tmp/pieces.md",
        threadPrefix: "review",
        noPrTimeoutMin: 30,
      },
      pieces: [
        {
          n: 1,
          title: "Build state",
          slug: "pipeline-state",
          wave: 1,
          branch: "tp/pipeline-state",
          dependsOn: [],
          brief: "Persist pipeline state.",
          thread: "review tp01",
          status: "queued",
          round: 0,
          history: [],
        },
      ],
    };

    saveState(state);

    expect(state.updatedAt).toBeGreaterThan(1);
    expect(loadState(state.runId)).toEqual(state);
    expect(listRuns()).toEqual([{ runId: state.runId, updatedAt: state.updatedAt }]);
    expect(readdirSync(join(pipelinesDir(), state.runId))).toEqual(["state.json"]);
    expect(JSON.parse(readFileSync(join(pipelinesDir(), state.runId, "state.json"), "utf8"))).toEqual(state);
  });
});
