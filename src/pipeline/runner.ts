// @ts-ignore The shared pipeline state module is supplied by the parallel state implementation.
import type {PipelinePiece, PipelineState, PieceStatus} from "./state.js";
import {existsSync, mkdirSync, openSync, closeSync, readFileSync, statSync, unlinkSync, writeFileSync} from "node:fs";
import {homedir} from "node:os";
import {dirname, isAbsolute, join, resolve} from "node:path";
import {spawn} from "node:child_process";
import {askChatGPT, pollChatGPT, type ChatGPTAsk, type ChatGPTPoll} from "../client/chatgpt-ask.js";
import {appendLog} from "../gemini-web/meeting-file.js";
import {meetingRoom} from "../gemini-web/meeting-watch.js";

type CommandResult = {code: number; output: string; spawnError?: Error};
type CommandOptions = {cwd: string; env?: NodeJS.ProcessEnv};
type LockRunner = <T>(path: string, work: () => Promise<T>) => Promise<T>;
type Ask = (registryUrl: string, caller: string, prompt: string, thread?: string) => Promise<ChatGPTAsk>;
type Poll = (registryUrl: string, ask: Pick<ChatGPTAsk, "conversationId" | "messageId">) => Promise<ChatGPTPoll>;

export type PipelineRunnerDependencies = {
  loadState: (runId: string) => PipelineState | Promise<PipelineState>;
  saveState: (state: PipelineState) => void | Promise<void>;
  pipelinesDir: () => string;
  ask?: Ask;
  poll?: Poll;
  runCommand?: (command: string, args: string[], options: CommandOptions) => Promise<CommandResult>;
  withLock?: LockRunner;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  appendChairLog?: (state: PipelineState, piece: PipelinePiece, status: PieceStatus, detail: string) => void | Promise<void>;
  oabBinary?: string;
};

const POLL_INTERVAL_MS = 5_000;
const REVIEW_BACKOFF_MIN_MS = 5 * 60_000;
const LOCK_RETRY_MS = 1_000;
const LOCK_STALE_MS = 60 * 60_000;
const MAX_OUTPUT_CHARS = 2_000_000;
const PR_URL = /https?:\/\/github\.com\/[^\s<>"')\]]+\/pull\/\d+/i;
const QUOTA_REFUSAL = /\b(quota|usage limit|rate limit|too many requests|limit reached|out of credits|insufficient credits)\b/i;

function delay(ms: number): Promise<void> {
  return new Promise(resolveDelay => setTimeout(resolveDelay, ms));
}

function command(commandName: string, args: string[], options: CommandOptions): Promise<CommandResult> {
  return new Promise(resolveResult => {
    let output = "";
    let settled = false;
    const finish = (result: CommandResult) => {
      if (settled) return;
      settled = true;
      resolveResult(result);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(commandName, args, {
        cwd: options.cwd,
        env: {...process.env, ...options.env},
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      finish({code: 127, output: "", spawnError: error instanceof Error ? error : new Error(String(error))});
      return;
    }
    const collect = (chunk: Buffer | string) => {
      output = (output + chunk.toString()).slice(-MAX_OUTPUT_CHARS);
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    child.once("error", error => finish({code: 127, output, spawnError: error}));
    child.once("close", code => finish({code: code ?? 1, output}));
  });
}

function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function withFileLock<T>(path: string, work: () => Promise<T>, sleep: (ms: number) => Promise<void>): Promise<T> {
  mkdirSync(dirname(path), {recursive: true, mode: 0o700});
  const token = String(process.pid) + ":" + String(Date.now()) + ":" + Math.random().toString(36).slice(2);
  let fd: number | undefined;
  for (;;) {
    try {
      fd = openSync(path, "wx", 0o600);
      writeFileSync(fd, JSON.stringify({pid: process.pid, at: Date.now(), token}));
      closeSync(fd);
      fd = undefined;
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let stale = false;
      try {
        const before = statSync(path);
        let lock: {pid?: number; at?: number} = {};
        try { lock = JSON.parse(readFileSync(path, "utf8")) as {pid?: number; at?: number}; } catch { /* malformed lock */ }
        const age = Date.now() - (typeof lock.at === "number" ? lock.at : before.mtimeMs);
        stale = typeof lock.pid === "number" ? !pidIsAlive(lock.pid) : age > LOCK_STALE_MS;
        if (stale && statSync(path).ino === before.ino) unlinkSync(path);
      } catch (statError) {
        if ((statError as NodeJS.ErrnoException).code !== "ENOENT") throw statError;
      }
      if (!stale) await sleep(LOCK_RETRY_MS);
    }
  }
  try {
    return await work();
  } finally {
    try {
      const lock = JSON.parse(readFileSync(path, "utf8")) as {token?: string};
      if (lock.token === token) unlinkSync(path);
    } catch { /* another process already removed the stale lock */ }
  }
}

function safeRunId(runId: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(runId) || runId === "." || runId === "..") {
    throw new Error("Invalid pipeline run id");
  }
  return runId;
}

function safeSlug(slug: string): string {
  const safe = slug.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  if (!safe || safe === "." || safe === "..") throw new Error("Invalid pipeline piece slug");
  return safe;
}

function projectRoot(state: PipelineState): string {
  const configured = state.config.project?.trim();
  if (configured) {
    const candidate = configured.startsWith("~/") ? resolve(homedir(), configured.slice(2)) : resolve(configured);
    try {
      if (statSync(candidate).isDirectory()) return candidate;
    } catch { /* use the command's current project */ }
  }
  return process.cwd();
}

function parseFailureIds(text: string): string[] {
  return text.split(/\r?\n/)
    .filter(line => line.startsWith("FAILED "))
    .map(line => line.replace(/^FAILED /, "").replace(/ - .*/, "").trim())
    .filter(Boolean);
}

function parseBaseFailureIds(text: string): string[] {
  return text.split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line && !line.startsWith("#"))
    .map(line => line.startsWith("FAILED ")
      ? line.replace(/^FAILED /, "").replace(/ - .*/, "").trim()
      : line.replace(/ - .*/, "").trim())
    .filter(Boolean);
}

/** Returns failing test IDs not already recorded in the base failure list. */
export function diffFailures(testOutput: string, baseFailList = ""): string[] {
  const base = new Set(parseBaseFailureIds(baseFailList));
  return [...new Set(parseFailureIds(testOutput).filter(id => !base.has(id)))];
}

export type ReviewVerdict = "lgtm" | "defects" | "missing";
export type ReviewClassification = {verdict: ReviewVerdict; defects: string[]};

/** Empty/refused/quota-limited reviews are missing evidence, never approval. */
export function classifyReviewResult(result: CommandResult): ReviewClassification {
  const output = result.output.trim();
  if (result.spawnError || result.code === 75 || !output || QUOTA_REFUSAL.test(output)) {
    return {verdict: "missing", defects: []};
  }
  if (/\bLGTM\b|\blooks good\b|\bno (?:new )?(?:issues|defects|blocking findings)\b/i.test(output)) {
    return {verdict: "lgtm", defects: []};
  }
  return {verdict: "defects", defects: output.split(/\r?\n/).filter(line => line.trim().length > 0)};
}

export function isReviewReady(verdict: ReviewVerdict, newFailures: string[]): boolean {
  return verdict === "lgtm" && newFailures.length === 0;
}

export function extractPullRequestUrl(reply: string): string | undefined {
  const match = PR_URL.exec(reply);
  return match?.[0]?.replace(/[.,;:!?]+$/, "");
}

function appendAskHistory(piece: PipelinePiece, ask: ChatGPTAsk, now: () => number): void {
  piece.thread = ask.conversationId;
  piece.history.push({at: now(), event: "chatgpt ask", detail: ask.messageId});
}

function reviewBackoffMs(piece: PipelinePiece): number {
  const misses = piece.history.filter((entry: {at: number; event: string; detail?: string}) => entry.event === "review awaiting").length;
  return Math.min(30 * 60_000, REVIEW_BACKOFF_MIN_MS * 2 ** Math.max(0, misses - 1));
}

function latestAsk(piece: PipelinePiece): ChatGPTAsk | undefined {
  const event = [...piece.history].reverse().find(item => item.event === "chatgpt ask" && item.detail);
  return event && piece.thread
    ? {conversationId: piece.thread, messageId: event.detail!, peer: ""}
    : undefined;
}

function threadName(piece: PipelinePiece, state: PipelineState): string {
  const current = piece.thread?.trim();
  if (current?.startsWith("gpt-")) return current.slice(4);
  const name = current || ((state.config.threadPrefix || "pipeline") + " tp" + String(piece.n).padStart(2, "0"));
  return name + " " + state.runId;
}

function dispatchPrompt(state: PipelineState, piece: PipelinePiece): string {
  const config = state.config;
  const header = [
    "Repository: " + config.repo,
    "Base branch: " + config.baseBranch + " at " + state.baseSha,
    "Create branch " + piece.branch + " from that base SHA, push your commits, and open a PR into " + config.baseBranch + ".",
    "Reply ONLY with the PR URL and <=6 lines (what changed, how you tested).",
  ].join("\n");
  const dependencies = state.pieces
    .filter((candidate: PipelinePiece) => piece.dependsOn.includes(candidate.n))
    .map((candidate: PipelinePiece) => "REFERENCE ONLY: code against their interfaces, do not implement them\n" + candidate.brief);
  return [header, piece.brief, ...dependencies, "Leave no technical debt; keep the code clean."].join("\n\n");
}

function fixPrompt(piece: PipelinePiece): string {
  const failures = piece.lastTest?.newFailures ?? [];
  const defects = piece.lastReview?.defects ?? [];
  const findings = [
    failures.length ? "New test failures (fix these; do not edit tests):\n" + failures.join("\n") : "",
    defects.length ? "Codex review defects (fix these verbatim; do not edit tests):\n" + defects.join("\n") : "",
  ].filter(Boolean).join("\n\n");
  return "Continue the existing pull request on branch " + piece.branch + ". Fix the findings below, push commits to the SAME branch, do not edit tests, and reply with the commit SHA + <=4 lines.\n\n" +
    findings + "\n\nLeave no technical debt; keep the code clean.";
}

function defaultChairLog(state: PipelineState, piece: PipelinePiece, status: PieceStatus, detail: string): void {
  if (!state.config.task) return;
  const room = meetingRoom(projectRoot(state));
  if (!room) throw new Error("No gemini.md meeting room found for TASK " + state.config.task);
  appendLog(room, state.config.task, "Pipeline runner",
    "@chair pipeline " + state.runId + ": piece " + piece.n + " (" + piece.slug + ") " + status + " — " + detail);
}

export function createPipelineRunner(dependencies: PipelineRunnerDependencies): (runId: string) => Promise<void> {
  const now = dependencies.now ?? Date.now;
  const sleep = dependencies.sleep ?? delay;
  const runCommand = dependencies.runCommand ?? command;
  const ask = dependencies.ask ?? askChatGPT;
  const poll = dependencies.poll ?? pollChatGPT;
  const withLock: LockRunner = dependencies.withLock ?? ((path, work) => withFileLock(path, work, sleep));
  const save = async (state: PipelineState) => { await dependencies.saveState(state); };

  async function record(
    state: PipelineState,
    piece: PipelinePiece,
    event: string,
    detail: string,
    status?: PieceStatus,
    wake = false,
  ): Promise<void> {
    if (status) piece.status = status;
    piece.history.push({at: now(), event, ...(detail ? {detail} : {})});
    await save(state);
    if (wake) {
      try {
        await (dependencies.appendChairLog ?? defaultChairLog)(state, piece, piece.status, detail);
      } catch (error) {
        // The state transition is durable even if the optional meeting room is unavailable.
        console.error("[pipeline] chair wake failed: " + (error instanceof Error ? error.message : String(error)));
      }
    }
  }

  async function sendAsk(state: PipelineState, piece: PipelinePiece, prompt: string, status?: PieceStatus): Promise<ChatGPTAsk> {
    const askResult = await ask(
      process.env.AGENT_BRIDGE_REGISTRY ?? "http://localhost:4999",
      ("pipeline-" + state.runId).slice(0, 64),
      prompt,
      threadName(piece, state),
    );
    appendAskHistory(piece, askResult, now);
    await record(state, piece, "chatgpt ask sent", "message " + askResult.messageId, status);
    return askResult;
  }

  async function sendAskWithRetry(state: PipelineState, piece: PipelinePiece, prompt: string, status?: PieceStatus): Promise<ChatGPTAsk> {
    try {
      return await sendAsk(state, piece, prompt, status);
    } catch (firstError) {
      try {
        return await sendAsk(state, piece, prompt, status);
      } catch (secondError) {
        throw new Error("ChatGPT ask failed twice: " + String(secondError), {cause: firstError});
      }
    }
  }

  async function waitForInitialPr(state: PipelineState, piece: PipelinePiece, prompt: string): Promise<string | undefined> {
    const deadline = now() + Math.max(0, state.config.noPrTimeoutMin) * 60_000;
    let retried = false;
    for (;;) {
      const handle = latestAsk(piece);
      if (!handle) return undefined;
      let answer: ChatGPTPoll;
      try { answer = await poll(process.env.AGENT_BRIDGE_REGISTRY ?? "http://localhost:4999", handle); }
      catch { answer = {state: "pending"}; }
      if (answer.state === "answered") {
        const prUrl = extractPullRequestUrl(answer.reply);
        if (prUrl) return prUrl;
      } else if (answer.state === "failed") {
        if (retried) return undefined;
        retried = true;
        try { await sendAsk(state, piece, prompt); }
        catch { return undefined; }
      }
      const remaining = deadline - now();
      if (remaining <= 0) return undefined;
      await sleep(Math.min(POLL_INTERVAL_MS, remaining));
    }
  }

  async function waitForFixAnswer(state: PipelineState, piece: PipelinePiece, prompt: string): Promise<boolean> {
    const deadline = now() + Math.max(0, state.config.noPrTimeoutMin) * 60_000;
    let retried = false;
    for (;;) {
      const handle = latestAsk(piece);
      if (!handle) return false;
      let answer: ChatGPTPoll;
      try { answer = await poll(process.env.AGENT_BRIDGE_REGISTRY ?? "http://localhost:4999", handle); }
      catch { answer = {state: "pending"}; }
      if (answer.state === "answered") return true;
      if (answer.state === "failed") {
        if (retried) return false;
        retried = true;
        try { await sendAsk(state, piece, prompt); }
        catch { return false; }
      }
      const remaining = deadline - now();
      if (remaining <= 0) return false;
      await sleep(Math.min(POLL_INTERVAL_MS, remaining));
    }
  }

  async function git(root: string, args: string[]): Promise<void> {
    const result = await runCommand("git", ["-C", root, ...args], {cwd: root});
    if (result.spawnError || result.code !== 0) {
      throw new Error("git " + args.join(" ") + " failed: " + (result.output || result.spawnError?.message || "exit " + result.code));
    }
  }

  async function prepareWorktree(state: PipelineState, piece: PipelinePiece, runDir: string): Promise<string> {
    if (!/^[A-Za-z0-9._/-]+$/.test(piece.branch) || piece.branch.startsWith("-") || piece.branch.includes("..")) {
      throw new Error("Invalid piece branch: " + piece.branch);
    }
    const root = projectRoot(state);
    const worktree = join(runDir, "wt", safeSlug(piece.slug));
    mkdirSync(join(runDir, "wt"), {recursive: true, mode: 0o700});
    if (existsSync(worktree)) {
      if (!existsSync(join(worktree, ".git"))) throw new Error("Worktree path exists but is not a git worktree: " + worktree);
      await git(worktree, ["fetch", "origin", piece.branch]);
      await git(worktree, ["reset", "--hard", "FETCH_HEAD"]);
    } else {
      await git(root, ["fetch", "origin", piece.branch]);
      await git(root, ["worktree", "add", "--force", worktree, "FETCH_HEAD"]);
    }
    return worktree;
  }

  async function baseFailures(state: PipelineState, root: string): Promise<string> {
    const file = state.config.baseFailList;
    if (!file) return "";
    const path = isAbsolute(file) ? file : resolve(root, file);
    try { return readFileSync(path, "utf8"); }
    catch (error) { throw new Error("Cannot read base failure list " + path + ": " + String(error)); }
  }

  async function runTests(state: PipelineState, piece: PipelinePiece, worktree: string, root: string, testLock: string): Promise<void> {
    await record(state, piece, "test suite started", state.config.testCommand, "testing");
    const result = await withLock(testLock, () => runCommand(
      process.env.SHELL ?? "/bin/sh",
      ["-lc", state.config.testCommand],
      {cwd: worktree},
    ));
    if (result.spawnError) throw new Error("Could not start test command: " + result.spawnError.message);
    const newFailures = diffFailures(result.output, await baseFailures(state, root));
    piece.lastTest = {newFailures, at: now(), ok: newFailures.length === 0};
    await record(state, piece, "test suite finished", newFailures.length
      ? newFailures.join(", ")
      : "no failures beyond the base failure list");
  }

  async function runReview(state: PipelineState, piece: PipelinePiece, worktree: string, reviewLock: string): Promise<ReviewClassification> {
    await record(state, piece, "Codex review started", "origin/" + state.config.baseBranch, "reviewing");
    const result = await withLock(reviewLock, async () => {
      const binary = dependencies.oabBinary ?? process.env.OAB_BINARY ?? "oab";
      let review = await runCommand(binary,
        ["codex", "run", "--", "review", "--base", "origin/" + state.config.baseBranch],
        {cwd: worktree});
      const unsupported = review.code !== 0 && /unknown command|unrecognized command|unexpected argument|invalid choice/i.test(review.output);
      if (unsupported && state.config.reviewPrompt && !review.spawnError) {
        review = await runCommand(binary,
          ["codex", "run", "--", "exec", "-s", "read-only", state.config.reviewPrompt],
          {cwd: worktree});
      }
      return review;
    });
    const classification = classifyReviewResult(result);
    piece.lastReview = {verdict: classification.verdict, defects: classification.defects, at: now()};
    await record(state, piece, "Codex review finished",
      classification.verdict === "missing" ? "review unavailable; will retry" : classification.verdict);
    return classification;
  }

  async function markStuck(state: PipelineState, piece: PipelinePiece, detail: string): Promise<void> {
    await record(state, piece, "piece stuck", detail, "stuck", true);
  }

  async function processPiece(state: PipelineState, piece: PipelinePiece, runDir: string, testLock: string, reviewLock: string): Promise<void> {
    if (piece.status === "ready" || piece.status === "stuck" || piece.status === "merged" || piece.status === "error") return;
    if (piece.status === "sent") {
      const prompt = dispatchPrompt(state, piece);
      const prUrl = await waitForInitialPr(state, piece, prompt);
      if (!prUrl) {
        await markStuck(state, piece, "no pull request after " + state.config.noPrTimeoutMin + " minutes");
        return;
      }
      piece.prUrl = prUrl;
      await record(state, piece, "pull request opened", prUrl, "pr_open");
    }
    if (!piece.prUrl) throw new Error("Piece " + piece.n + " has no PR URL");

    const root = projectRoot(state);
    if (piece.status === "fixing") {
      const prompt = fixPrompt(piece);
      if (!await waitForFixAnswer(state, piece, prompt)) {
        await markStuck(state, piece, "no ChatGPT fix response after " + state.config.noPrTimeoutMin + " minutes");
        return;
      }
    }
    if (piece.status === "awaiting_review" && piece.lastReview) {
      const remaining = reviewBackoffMs(piece) - (now() - piece.lastReview.at);
      if (remaining > 0) await sleep(remaining);
    }
    let worktree = await prepareWorktree(state, piece, runDir);
    let runTestSuite = piece.status !== "awaiting_review" || !piece.lastTest;
    for (;;) {
      if (runTestSuite) await runTests(state, piece, worktree, root, testLock);
      const review = await runReview(state, piece, worktree, reviewLock);
      if (review.verdict === "missing") {
        await record(state, piece, "review awaiting", "Codex did not provide a usable review", "awaiting_review");
        const retryAt = (piece.lastReview?.at ?? now()) + reviewBackoffMs(piece);
        await sleep(Math.max(0, retryAt - now()));
        runTestSuite = false;
        continue;
      }
      if (isReviewReady(review.verdict, piece.lastTest?.newFailures ?? [])) {
        await record(state, piece, "piece ready", "LGTM with no new test failures", "ready", true);
        return;
      }
      piece.round += 1;
      if (piece.round >= state.config.maxRounds) {
        await markStuck(state, piece, "maximum fix rounds exhausted (" + state.config.maxRounds + ")");
        return;
      }
      const prompt = fixPrompt(piece);
      await record(state, piece, "fix requested", "round " + piece.round, "fixing");
      try { await sendAskWithRetry(state, piece, prompt); }
      catch (error) {
        await markStuck(state, piece, "ChatGPT fix ask failed: " + String(error));
        return;
      }
      if (!await waitForFixAnswer(state, piece, prompt)) {
        await markStuck(state, piece, "no ChatGPT fix response after " + state.config.noPrTimeoutMin + " minutes");
        return;
      }
      worktree = await prepareWorktree(state, piece, runDir);
      runTestSuite = true;
    }
  }

  return async function runPipeline(runId: string): Promise<void> {
    safeRunId(runId);
    const state = await dependencies.loadState(runId);
    const runDir = resolve(dependencies.pipelinesDir(), runId);
    const lockDir = join(dependencies.pipelinesDir(), ".locks");
    mkdirSync(runDir, {recursive: true, mode: 0o700});
    mkdirSync(lockDir, {recursive: true, mode: 0o700});
    const testLock = join(lockDir, "test-suite.lock");
    const reviewLock = join(lockDir, "codex-review.lock");

    const queued = state.pieces.filter((piece: PipelinePiece) => piece.status === "queued");
    await Promise.all(queued.map(async (piece: PipelinePiece) => {
      try {
        await sendAskWithRetry(state, piece, dispatchPrompt(state, piece), "sent");
      } catch (error) {
        await markStuck(state, piece, "ChatGPT ask failed after one retry: " + String(error));
      }
    }));

    await Promise.all(state.pieces.map(async (piece: PipelinePiece) => {
      try {
        await processPiece(state, piece, runDir, testLock, reviewLock);
      } catch (error) {
        await record(state, piece, "bridge error", error instanceof Error ? error.message : String(error), "error", true);
      }
    }));
  };
}

/** Runs a persisted pipeline. Each queued piece gets its own ChatGPT chat; no dependency gating or merging occurs here. */
export async function runPipeline(runId: string): Promise<void> {
  // @ts-ignore The shared state module is supplied by the parallel state implementation.
  const stateApi = await import("./state.js");
  const runner = createPipelineRunner({
    loadState: stateApi.loadState,
    saveState: stateApi.saveState,
    pipelinesDir: stateApi.pipelinesDir,
    ask: askChatGPT,
    poll: pollChatGPT,
  });
  await runner(runId);
}
