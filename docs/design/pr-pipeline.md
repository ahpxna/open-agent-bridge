# Persistent GitHub PR batch pipeline

Run the existing batch command with a local pipeline config:

```sh
oab call batch manifest.json --task TASK_ID --pipeline pipeline.json
```

The manifest remains a JSON array. Every item has a stable ChatGPT thread alias, a prompt, an expected same-repository PR head branch, and optionally an existing ChatGPT conversation URL:

```json
[
  {
    "thread": "worker-2037-a",
    "prompt": "Implement the assigned change and open a PR.",
    "branch": "feat/worker-2037-a"
  },
  {
    "thread": "reviewer-2037-a",
    "prompt": "Give an independent advisory review of the assigned change.",
    "branch": "feat/worker-2037-review",
    "role": "verifier"
  }
]
```

The optional role is `implementation` (the default) or `verifier`. A verifier is assistant-only advisory: its answer never bypasses the independent test and review gates. Each manifest item still names the exact PR head branch the coordinator must discover and verify.

The pipeline config is read only from the local CLI path. Executable test configuration is never accepted from a manifest, PR, chat message, or HTTP request:

```json
{
  "repo": "owner/repository",
  "baseBranch": "feat/gemini-web",
  "baseFailList": ["existing::known_failure"],
  "testCommand": "pnpm test",
  "reviewPrompt": "Review correctness, regressions, security, and maintainability.",
  "maxRounds": 5,
  "prWait": {
    "timeoutMs": 600000,
    "pollIntervalMs": 5000
  }
}
```

`baseFailList` may instead be a path to a local text file (one test ID per line) or local JSON array; relative paths resolve from the config file. `maxRounds` defaults to 5 and cannot exceed 5. `prWait` is optional and bounded to one hour per invocation; if omitted, the command makes one discovery pass and returns a resumable state.

All implementation and verifier messages are submitted immediately through the existing ChatGPT peer using their unchanged thread aliases. The coordinator does not wait for individual answers and does not spawn the ordinary batch waiter. It discovers PRs from `gh` metadata, not worker prose, and rejects forks, wrong head/base branches, changed pinned base SHAs, stale branch tips, and PR heads that move during a check.

Checks run one at a time across all pieces and pipeline runs under a shared runtime lock. The checker is loaded lazily from `src/pipeline/verify-pr.ts` and must export `verifyPr({cwd, repo, base, head, baselineFailures, testCommand, reviewPrompt}, onPhase)`. Its worktree path is inside the run's private pipeline directory; it must not modify the user's project checkout. A missing checker leaves the piece `QUEUED` so the same command can be resumed after the checker dependency is installed.

Run state is private under `companyRuntime()/pr-pipelines/<run-id>/`. `summary.json` is an atomic mode-0600 projection; it contains statuses and PR identity only, never prompts, test commands, or raw output. The checkpoint records delivery fences and evaluated heads. Repeating the same command resumes that run: an uncertain send is never replayed, and the single permitted initial retry requires a definitive pre-submission failure plus a fresh check that the expected PR is absent. Interrupted checks fail closed rather than replaying a possibly submitted review.

`READY` requires the same exact PR head SHA to pass both the test and review gates, followed by a fresh identity check. New test failures or review defects are sent in bounded form to the same thread; the coordinator waits for a newer SHA and evaluates it within the configured round limit. No PR is merged. Once every piece is `READY` or `STUCK`, the coordinator persists the terminal projection and writes one idempotent `@chair` TASK notice. A `STUCK` notice also mentions `@Codex` and points to the consolidated evidence file.
