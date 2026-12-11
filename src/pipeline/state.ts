import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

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

const RUN_ID_PATTERN = /^[A-Za-z0-9-]+$/;

export function pipelinesDir(): string {
  const configured = process.env.OAB_PIPELINES_DIR?.trim();
  return resolve(configured || join(homedir(), "AgentBridge", "runtime", "pipelines"));
}

function assertRunId(runId: string): void {
  if (!RUN_ID_PATTERN.test(runId)) {
    throw new TypeError("Pipeline runId must contain only letters, numbers, and hyphens");
  }
}

export function loadState(runId: string): PipelineState {
  assertRunId(runId);
  return JSON.parse(readFileSync(join(pipelinesDir(), runId, "state.json"), "utf8")) as PipelineState;
}

export function saveState(state: PipelineState): void {
  assertRunId(state.runId);
  const directory = join(pipelinesDir(), state.runId);
  mkdirSync(directory, { recursive: true });
  state.updatedAt = Date.now();

  const destination = join(directory, "state.json");
  const temporary = join(directory, `.state-${process.pid}-${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    renameSync(temporary, destination);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

export function listRuns(): { runId: string; updatedAt: number }[] {
  const root = pipelinesDir();
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }

  return entries
    .filter((entry) => entry.isDirectory() && RUN_ID_PATTERN.test(entry.name))
    .flatMap((entry) => {
      try {
        const state = loadState(entry.name);
        if (state.runId !== entry.name) return [];
        return [{
          runId: entry.name,
          updatedAt: Number.isFinite(state.updatedAt) ? state.updatedAt : 0,
        }];
      } catch {
        return [];
      }
    })
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export function parsePiecesFile(text: string): ParsedPipelinePiece[] {
  const header = /^=== PIECE (\d+): (.+) \(wave (\d+), branch tp\/([A-Za-z0-9._-]+)\) ===$/;
  const pieces: ParsedPipelinePiece[] = [];
  let current: { n: number; title: string; wave: number; slug: string; body: string[] } | undefined;

  const finish = () => {
    if (!current) return;
    const dependencyLine = current.body.find((line) => /^\s*depends-on:/i.test(line));
    const dependsOn = dependencyLine
      ? [...new Set(dependencyLine.slice(dependencyLine.indexOf(":") + 1)
          .split(",")
          .map((value) => Number(value.trim()))
          .filter((value) => Number.isSafeInteger(value) && value > 0))]
      : [];
    const brief = current.body.filter((line) => !/^\s*depends-on:/i.test(line)).join("\n").trim();
    pieces.push({
      n: current.n,
      title: current.title,
      slug: current.slug,
      wave: current.wave,
      branch: `tp/${current.slug}`,
      dependsOn,
      brief,
    });
  };

  for (const line of text.split(/\r?\n/)) {
    const match = header.exec(line.trim());
    if (match) {
      finish();
      current = {
        n: Number(match[1]),
        title: match[2]!,
        wave: Number(match[3]),
        slug: match[4]!,
        body: [],
      };
    } else if (current) {
      current.body.push(line);
    }
  }
  finish();
  return pieces;
}
