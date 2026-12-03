import {afterEach, describe, expect, it, vi} from "vitest";
import {mkdirSync, mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {
  classifyReviewResult,
  createPipelineRunner,
  diffFailures,
  extractPullRequestUrl,
  isReviewReady,
} from "../pipeline/runner.js";

const temporary: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  while (temporary.length) rmSync(temporary.pop()!, {recursive: true, force: true});
});

type ReviewFixture = {code: number; output: string};

function fixture(options: {maxRounds?: number; status?: string; reviewSequence?: ReviewFixture[]} = {}) {
  const root = mkdtempSync(join(tmpdir(), "oab-pipeline-runner-"));
  temporary.push(root);
  const runDir = join(root, "run-1");
  mkdirSync(runDir, {recursive: true});
  const piece = {
    n: 1, title: "Runner", slug: "runner", wave: 1, branch: "tp/runner",
    dependsOn: [], brief: "Implement the runner.", thread: "runner-thread", prUrl: undefined,
    status: options.status ?? "queued", round: 0, history: [],
  };
  const state = {
    runId: "run-1", createdAt: 1, updatedAt: 1, baseSha: "abc123",
    config: {
      project: root, repo: "ahpxna/open-agent-bridge", baseBranch: "feat/gemini-web",
      testCommand: "pnpm test", maxRounds: options.maxRounds ?? 1,
      piecesFile: "pieces.md", threadPrefix: "pipeline", noPrTimeoutMin: 1,
    },
    pieces: [piece],
  };
  const saved: string[] = [];
  let askCount = 0;
  let reviewCount = 0;
  const ask = vi.fn(async (_registry: string, _caller: string, _prompt: string, thread?: string) => {
    askCount += 1;
    return {conversationId: "gpt-" + (thread ?? "runner-thread"), messageId: "message-" + askCount, peer: "client-chatgpt-test"};
  });
  const poll = vi.fn(async (_registry: string, request: {conversationId: string; messageId: string}) => {
    if (request.messageId === "message-1") {
      return {state: "answered" as const, reply: "Opened https://github.com/ahpxna/open-agent-bridge/pull/42"};
    }
    return {state: "answered" as const, reply: "Pushed fix commit abcdef1"};
  });
  const runCommand = vi.fn(async (binary: string, args: string[]) => {
    if (binary === "git" && args.includes("add")) {
      const worktree = args[args.indexOf("add") + 2];
      mkdirSync(worktree, {recursive: true});
      mkdirSync(join(worktree, ".git"), {recursive: true});
    }
    if (binary === "oab") {
      reviewCount += 1;
      return options.reviewSequence?.[reviewCount - 1] ??
        {code: 0, output: reviewCount <= 2 ? "Defect: the implementation misses a required guard." : "LGTM"};
    }
    return {code: 0, output: ""};
  });
  const run = createPipelineRunner({
    loadState: () => state as never,
    saveState: () => { saved.push(state.pieces[0].status); },
    pipelinesDir: () => root,
    ask,
    poll,
    runCommand,
    withLock: async (_path, work) => work(),
    sleep: async () => {},
    now: () => 10_000 + saved.length,
    appendChairLog: () => {},
  });
  return {run, state, ask, poll, runCommand, saved, root};
}

describe("pipeline runner helpers", () => {
  it("does not treat a refused or empty Codex review as approval", () => {
    const missing = classifyReviewResult({code: 75, output: ""});
    expect(missing.verdict).toBe("missing");
    expect(isReviewReady(missing.verdict, [])).toBe(false);
    expect(classifyReviewResult({code: 0, output: "quota limit reached"}).verdict).toBe("missing");
  });

  it("extracts the first PR URL and removes trailing punctuation", () => {
    expect(extractPullRequestUrl(
      "Opened https://github.com/ahpxna/open-agent-bridge/pull/42, then https://github.com/ahpxna/open-agent-bridge/pull/43",
    )).toBe("https://github.com/ahpxna/open-agent-bridge/pull/42");
  });

  it("subtracts only failures already listed for the base branch", () => {
    expect(diffFailures(
      "FAILED test/base.test.ts > old case - 4ms\nFAILED test/new.test.ts > new case - 2ms\nFAILED test/new.test.ts > new case - 2ms",
      "test/base.test.ts > old case\n",
    )).toEqual(["test/new.test.ts > new case"]);
  });
});

describe("runPipeline", () => {
  it("keeps a missing review awaiting_review until a usable review arrives", async () => {
    const f = fixture({reviewSequence: [{code: 75, output: ""}, {code: 0, output: "LGTM"}]});
    await f.run("run-1");
    expect(f.state.pieces[0].status).toBe("ready");
    const history = f.state.pieces[0].history;
    const awaiting = history.findIndex((entry: {event: string}) => entry.event === "review awaiting");
    const ready = history.findIndex((entry: {event: string}) => entry.event === "piece ready");
    expect(awaiting).toBeGreaterThanOrEqual(0);
    expect(ready).toBeGreaterThan(awaiting);
  });

  it("stops at the configured maximum number of fix rounds", async () => {
    const f = fixture({maxRounds: 2});
    await f.run("run-1");
    expect(f.state.pieces[0].status).toBe("stuck");
    expect(f.state.pieces[0].round).toBe(2);
    expect(f.state.pieces[0].prUrl).toBe("https://github.com/ahpxna/open-agent-bridge/pull/42");
    expect(f.ask).toHaveBeenCalledTimes(2);
    expect(f.runCommand.mock.calls.filter(call => call[0] === "oab")).toHaveLength(2);
    expect(f.saved).toContain("fixing");
    expect(f.saved.at(-1)).toBe("stuck");
  });
});
