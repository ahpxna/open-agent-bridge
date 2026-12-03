import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Command } from "commander";
import { resolveCliEntry } from "../lib/runtime.js";
import {
  listRuns,
  loadState,
  parsePiecesFile,
  pipelinesDir,
  saveState,
  type PipelineConfig,
  type PipelineState,
} from "../../pipeline/state.js";

const moduleDirectory = dirname(fileURLToPath(import.meta.url));

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Pipeline config must be a JSON object");
  }
  return value as Record<string, unknown>;
}

function requiredString(config: Record<string, unknown>, key: string): string {
  const value = config[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error("Pipeline config field '" + key + "' must be a non-empty string");
  }
  return value.trim();
}

function optionalString(config: Record<string, unknown>, key: string): string | undefined {
  const value = config[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new Error("Pipeline config field '" + key + "' must be a string");
  }
  return value;
}

function validateConfig(value: unknown, configPath: string): PipelineConfig {
  const input = record(value);
  const configDirectory = dirname(configPath);
  const project = resolve(configDirectory, requiredString(input, "project"));
  const piecesFile = resolve(configDirectory, requiredString(input, "piecesFile"));
  const repo = requiredString(input, "repo");
  const baseBranch = requiredString(input, "baseBranch");
  const testCommand = requiredString(input, "testCommand");
  const threadPrefix = requiredString(input, "threadPrefix");
  const maxRounds = input.maxRounds;
  const noPrTimeoutMin = input.noPrTimeoutMin;

  if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) {
    throw new Error("Pipeline config field 'repo' must use owner/name format");
  }
  if (typeof maxRounds !== "number" || !Number.isSafeInteger(maxRounds) || maxRounds < 1) {
    throw new Error("Pipeline config field 'maxRounds' must be a positive integer");
  }
  if (
    typeof noPrTimeoutMin !== "number" ||
    !Number.isSafeInteger(noPrTimeoutMin) ||
    noPrTimeoutMin < 0
  ) {
    throw new Error("Pipeline config field 'noPrTimeoutMin' must be a non-negative integer");
  }

  try {
    if (!statSync(project).isDirectory()) throw new Error("not a directory");
  } catch {
    throw new Error("Pipeline project directory does not exist: " + project);
  }
  try {
    if (!statSync(piecesFile).isFile()) throw new Error("not a file");
  } catch {
    throw new Error("Pipeline pieces file does not exist: " + piecesFile);
  }

  return {
    project,
    repo,
    baseBranch,
    baseFailList: optionalString(input, "baseFailList"),
    testCommand,
    reviewPrompt: optionalString(input, "reviewPrompt"),
    maxRounds,
    piecesFile,
    task: optionalString(input, "task"),
    threadPrefix,
    noPrTimeoutMin,
  };
}

function runIdentifier(project: string, date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  const timestamp =
    String(date.getFullYear()) +
    pad(date.getMonth() + 1) +
    pad(date.getDate()) +
    "-" +
    pad(date.getHours()) +
    pad(date.getMinutes());
  const projectSlug =
    basename(project)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "project";
  return timestamp + "-" + projectSlug;
}

function cliEntry(): string {
  const installedEntry = resolveCliEntry();
  return existsSync(installedEntry) ? installedEntry : resolve(moduleDirectory, "../../../dist/cli/index.js");
}

function spawnRunner(runId: string): void {
  const runDirectory = join(pipelinesDir(), runId);
  mkdirSync(runDirectory, { recursive: true });
  const logPath = join(runDirectory, "runner.log");
  const logFd = openSync(logPath, "a", 0o600);

  try {
    const entry = cliEntry();
    if (!existsSync(entry)) {
      throw new Error("Built CLI entry not found: " + entry + " (run the project build first)");
    }
    const child = spawn(process.execPath, [entry, "pipeline", "run", runId], {
      detached: true,
      stdio: ["ignore", logFd, logFd],
    });
    child.once("error", (error) => {
      try {
        appendFileSync(logPath, "Failed to start pipeline runner: " + error.message + "\n");
      } catch {
        // The CLI still reports the spawn failure if the log cannot be written.
      }
      console.error("Failed to start pipeline runner: " + error.message);
      process.exitCode = 1;
    });
    child.unref();
  } finally {
    closeSync(logFd);
  }
}

function showStatus(runId?: string): void {
  const selectedRunId = runId ?? listRuns()[0]?.runId;
  if (!selectedRunId) {
    console.log("No pipeline runs found.");
    return;
  }

  const state = loadState(selectedRunId);
  console.log("Pipeline run: " + state.runId);
  console.table(
    state.pieces.map((piece) => ({
      n: piece.n,
      title: piece.title,
      status: piece.status,
      round: piece.round,
      PR: piece.prUrl ?? "",
    })),
  );
}

export function registerPipelineCommand(program: Command): void {
  const pipeline = program.command("pipeline").description("Start and inspect multi-piece pipelines");

  pipeline
    .command("start <config.json>")
    .description("Create a pipeline run and start its detached runner")
    .action((configArgument: string) => {
      try {
        const configPath = resolve(configArgument);
        const rawConfig = JSON.parse(readFileSync(configPath, "utf8")) as unknown;
        const config = validateConfig(rawConfig, configPath);
        const pieces = parsePiecesFile(readFileSync(config.piecesFile, "utf8"));
        const baseSha = execFileSync(
          "git",
          ["-C", config.project, "rev-parse", "origin/" + config.baseBranch],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
        ).trim();
        if (!baseSha) throw new Error("Could not resolve origin/" + config.baseBranch);

        const now = Date.now();
        const runId = runIdentifier(config.project, new Date(now));
        const runDirectory = join(pipelinesDir(), runId);
        if (existsSync(runDirectory)) {
          throw new Error("Pipeline run already exists for this minute: " + runId);
        }

        const state: PipelineState = {
          runId,
          createdAt: now,
          updatedAt: now,
          baseSha,
          config,
          pieces: pieces.map((piece) => ({
            ...piece,
            thread: config.threadPrefix + " tp" + String(piece.n).padStart(2, "0"),
            status: "queued",
            round: 0,
            history: [],
          })),
        };
        saveState(state);
        spawnRunner(runId);
        console.log(runId);
      } catch (error) {
        console.error("Pipeline start failed: " + (error instanceof Error ? error.message : String(error)));
        process.exitCode = 1;
      }
    });

  pipeline
    .command("status [runId]")
    .description("Show piece status for a pipeline run (defaults to the latest run)")
    .action((runId?: string) => {
      try {
        showStatus(runId);
      } catch (error) {
        console.error("Pipeline status failed: " + (error instanceof Error ? error.message : String(error)));
        process.exitCode = 1;
      }
    });

  pipeline
    .command("list")
    .description("List saved pipeline runs")
    .action(() => {
      const runs = listRuns();
      if (runs.length === 0) {
        console.log("No pipeline runs found.");
        return;
      }
      console.table(
        runs.map((run) => ({
          runId: run.runId,
          updatedAt: new Date(run.updatedAt).toISOString(),
        })),
      );
    });

  pipeline
    .command("run <runId>")
    .description("Run a saved pipeline (internal runner entry point)")
    .action(async (runId: string) => {
      try {
        const { runPipeline } = await import("../../pipeline/runner.js");
        await runPipeline(runId);
      } catch (error) {
        console.error("Pipeline runner failed: " + (error instanceof Error ? error.message : String(error)));
        process.exitCode = 1;
      }
    });
}
