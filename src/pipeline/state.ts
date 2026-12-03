import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export type PieceStatus =
  | "queued"
  | "sent"
  | "pr_open"
  | "testing"
  | "reviewing"
  | "awaiting_review"
  | "fixing"
  | "ready"
  | "stuck"
  | "merged"
  | "error";

export interface PipelinePiece {
  n: number;
  title: string;
  slug: string;
  wave: number;
  branch: string;
  dependsOn: number[];
  brief: string;
  thread: string;
  status: PieceStatus;
  round: number;
  prUrl?: string;
  lastTest?: { newFailures: string[]; at: number; ok: boolean };
  lastReview?: { verdict: "lgtm" | "defects" | "missing"; defects: string[]; at: number };
  history: { at: number; event: string; detail?: string }[];
}

export interface PipelineConfig {
  project: string;
  repo: string;
  baseBranch: string;
  baseFailList?: string;
  testCommand: string;
  reviewPrompt?: string;
  maxRounds: number;
  piecesFile: string;
  task?: string;
  threadPrefix: string;
  noPrTimeoutMin: number;
}

export interface PipelineState {
  runId: string;
  createdAt: number;
  updatedAt: number;
  baseSha: string;
  config: PipelineConfig;
  pieces: PipelinePiece[];
}

export type ParsedPipelinePiece = Omit<PipelinePiece, "thread" | "status" | "round" | "history">;

const PIECE_HEADER = /^=== PIECE (\d+): (.+?) \(wave (\d+), branch tp\/([A-Za-z0-9][A-Za-z0-9._-]*)\) ===$/;

export function pipelinesDir(): string {
  const configured = process.env.OAB_PIPELINES_DIR?.trim();
  return resolve(configured || join(homedir(), "AgentBridge", "runtime", "pipelines"));
}

function statePath(runId: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(runId)) {
    throw new Error("Invalid pipeline run ID: " + runId);
  }
  return join(pipelinesDir(), runId, "state.json");
}

export function loadState(runId: string): PipelineState {
  const state = JSON.parse(readFileSync(statePath(runId), "utf8")) as PipelineState;
  if (state.runId !== runId) {
    throw new Error("Pipeline state run ID does not match its directory: " + runId);
  }
  return state;
}

export function saveState(state: PipelineState): void {
  const destination = statePath(state.runId);
  const directory = dirname(destination);
  mkdirSync(directory, { recursive: true });

  state.updatedAt = Math.max(Date.now(), state.updatedAt + 1);
  const temporary = destination + "." + process.pid + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(temporary, JSON.stringify(state, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600,
    });
    renameSync(temporary, destination);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      // The temporary file may not have been created.
    }
    throw error;
  }
}

export function listRuns(): { runId: string; updatedAt: number }[] {
  const root = pipelinesDir();
  if (!existsSync(root)) return [];

  const runs: { runId: string; updatedAt: number }[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const path = join(root, entry.name, "state.json");
    if (!existsSync(path)) continue;
    try {
      const state = JSON.parse(readFileSync(path, "utf8")) as PipelineState;
      if (state.runId === entry.name && Number.isFinite(state.updatedAt)) {
        runs.push({ runId: entry.name, updatedAt: state.updatedAt });
      }
    } catch {
      // Ignore incomplete or corrupt run directories; valid runs remain listable.
    }
  }
  return runs.sort((a, b) => b.updatedAt - a.updatedAt);
}

export function parsePiecesFile(text: string): ParsedPipelinePiece[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const pieces: ParsedPipelinePiece[] = [];
  const seen = new Set<number>();
  let index = 0;

  while (index < lines.length) {
    const headerLine = lines[index];
    const match = PIECE_HEADER.exec(headerLine);
    if (!match) {
      if (headerLine.startsWith("=== PIECE ")) {
        throw new Error("Invalid piece header on line " + (index + 1) + ": " + headerLine);
      }
      index += 1;
      continue;
    }

    const n = Number(match[1]);
    const title = match[2].trim();
    const wave = Number(match[3]);
    const slug = match[4];
    if (!Number.isSafeInteger(n) || n < 1 || !title || !Number.isSafeInteger(wave) || wave < 1) {
      throw new Error("Invalid piece metadata on line " + (index + 1));
    }
    if (seen.has(n)) throw new Error("Duplicate pipeline piece number: " + n);
    seen.add(n);
    index += 1;

    const body: string[] = [];
    while (index < lines.length && !lines[index].startsWith("=== PIECE ")) {
      body.push(lines[index]);
      index += 1;
    }

    let dependsOn: number[] = [];
    let foundDependencies = false;
    const briefLines: string[] = [];
    for (const line of body) {
      const dependencyLine = /^\s*depends-on\s*:\s*(.*)$/i.exec(line);
      if (!dependencyLine) {
        briefLines.push(line);
        continue;
      }
      if (foundDependencies) throw new Error("Duplicate depends-on line in pipeline piece " + n);
      foundDependencies = true;
      const value = dependencyLine[1].trim();
      if (value) {
        const tokens = value.split(",").map((token) => token.trim());
        if (tokens.some((token) => !/^\d+$/.test(token))) {
          throw new Error("Invalid depends-on list in pipeline piece " + n);
        }
        dependsOn = tokens.map(Number);
        if (dependsOn.some((dependency) => !Number.isSafeInteger(dependency) || dependency < 1)) {
          throw new Error("Invalid dependency number in pipeline piece " + n);
        }
        if (new Set(dependsOn).size !== dependsOn.length) {
          throw new Error("Duplicate dependency in pipeline piece " + n);
        }
        if (dependsOn.includes(n)) {
          throw new Error("Pipeline piece " + n + " cannot depend on itself");
        }
      }
    }

    pieces.push({
      n,
      title,
      slug,
      wave,
      branch: "tp/" + slug,
      dependsOn,
      brief: briefLines.join("\n").trim(),
    });
  }

  if (pieces.length === 0) throw new Error("No pipeline pieces found in pieces file");
  return pieces;
}
