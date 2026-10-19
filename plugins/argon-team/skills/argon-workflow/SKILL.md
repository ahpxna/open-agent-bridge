---
name: argon-workflow
description: Automatically coordinate substantial project tasks through the existing Claude–Codex pair and the existing Gemini Argon Task chat. Claude owns objectives and dispatch; Codex confirms objectives and audits queued proposals before apply. Use for coding, debugging, research, writing and bridge wakeups; skip tiny tasks and never recursively delegate worker results.
---

Use existing project/chat context first. A folder is a routing boundary, not a
replacement for conversation history. Never send a project to this setup chat,
choose a recent chat, or create a fresh review chat when its imported partner exists.
This external Argon workflow does not enable native subagents without `fetch`.

## Automatic workflow

For every new project work request, load this skill and attempt a suitable bounded
Argon job before doing that delegated work locally. This policy is re-injected by
Claude SessionStart and UserPromptSubmit hooks; do not make the user repeat it. Keep tiny work local.
Do not perform the delegated analysis twice. Reuse prior objective/decisions;
read only changed files and task-relevant evidence needed to avoid stale assumptions.

1. Call `argon_project` from the current chat. It reports the exact project,
   Gemini Task binding and imported Claude source (for a Codex chat). Missing or
   ambiguous binding blocks dispatch; never fall back to a shared chat or web.
2. Claude owns task creation. Discuss objective, constraints, allowed files and
   measurable acceptance criteria with the exact existing Codex partner through
   `astra-audit`. Create `argon_plan(action=create, taskKey, objective, acceptance,
   constraints, paths)`. The bridge resolves the existing imported partner by
   source-session identity. Both participants read and `confirm` the same plan ID
   and hash, unless observed Codex unavailability enables the explicit fallback below. Confirmation means the objective is understood, not that code passed.
   Codex-originated user work contacts its exact existing Claude counterpart using
   the imported session identity; never picks an unrelated Claude chat by folder.
3. Claude calls `argon_submit(taskKey, planId, prompt, contextBundle?)` after both
   confirmations or the recorded Codex-outage fallback. Job includes the pinned native chat/folder, objective and source
   fingerprints. Use the existing Argon context plus a concise delta. When needed,
   add filtered relevant code using [context.md](references/context.md). Relevant
   project code is user-authorized; exclude secrets and unrelated private data.
4. Delivery. If `argon_project` shows `nativeDelivery.by = "relay"` (or the job
   status says `delivery: "relay"`), the bridge relay types the job into the exact
   Gemini app chat itself through its Accessibility helper: do NOT claim the job and
   do not look for Computer Use; just follow `argon_jobs`. Only when
   `nativeDelivery.by = "controller"`: claim that exact job, then follow
   [worker.md](references/worker.md). Native
   Gemini app → Task is primary. A controller needs its own approved native Computer
   Use tool for initial delivery. When Gemini Local MCP is connected, use the
   separate job-scoped handoff capability described in worker.md; Gemini reads
   context and returns proposals directly. MCP does not itself wake or attest
   a native chat. Missing native
   tools, login, permission or quota blocks this job. Report once, continue
   independent authorized work, and do not claim Gemini ran.
   Live oversight: while Gemini works, the relay reads its visible thinking/steps in
   the app (first right after it accepts, then every 5 minutes) and sends new lines
   to both the Claude chat and the paired Codex. Compare them with the objective and
   the real code. On hallucination, wrong context or scope drift, call
   `argon_job(action="clarify", id, text)` at once with a short, specific
   correction; the relay types it into Gemini's chat. On track: do nothing.
   `argon_job(action="log")` shows the latest log and clarification states.
   Shared rules: `argon_plan create` snapshots the user's rules for this project
   (project CLAUDE.md/AGENTS.md/GEMINI.md, Claude's saved feedback rules for the
   project and its worktrees, account rules) into the plan; its hash covers them,
   so confirming the plan confirms the rules and Gemini receives the same set.
   Rules the user gave only in chat are not in any file: put the relevant ones in
   the plan `constraints`, and save lasting ones as feedback memories.
   `submitted` only means delivered. A stopped/out-of-quota Gemini is reported as
   "not done" and blocked; never treat a job as done without `completed`.
   User takeover: when the user wants to work with Codex/Gemini directly or pause the
   pipeline ("giữ quyền", "dừng pipeline", "để t nói với codex"), call
   `argon_hold(action="hold")` (scope project, or "all"); it interrupts the bridge's
   running Codex runs there and queues all bridge work. `argon_hold(action="release")`
   resumes it. Terminal: `~/AgentBridge/bin/oab-hold` / `oab-release`. Only on the
   user's request.
5. Completion creates a durable pending proposal and notifies both participants.
   `argon_change(action=stage, planId, files=[{path,content}])` may turn a completed
   Gemini answer into an exact file candidate. Review any conversion from diff;
   stage again when candidate bytes change. Never write to the source first.
6. The exact paired Codex reads `argon_plan` and `argon_change`, resolves objective
   questions with Claude, reviews against actual source and meaningful tests,
   then records `argon_change(action=audit, id, hash, verdict, evidence)`. Normally only
   that Codex identity can audit; the observed-outage fallback below is an explicit exception. No rubber-stamp or invented test evidence.
7. Claude reads the audit and separately `approve`s the same candidate hash.
   `apply` writes only the agreed paths, preserving before-copies and a receipt.
   Source changes, a new result or a different candidate invalidate approval.
   Partial/uncertain apply stays blocked for inspection, never auto-replayed.
   Analysis-only outputs can be approved without file apply.

## Operational boundaries

Native routes use an explicitly recorded exact UI title + canonical selected
folder + account. They are not guessed IDs. Require one unique matching chat and
verify all three before Send; rename, duplicate title or missing folder blocks.
Existing native chat history remains intact. Do not create per-job Gemini chats.
High/Cao is required where the native UI exposes a thinking control; if Task
exposes no level, record `not-exposed`, never claim High was set. Legacy web still
requires visible High/Cao and its exact URL; use only when explicitly selected.

All bridge results/changes enter the queue and events reach both existing chats.
The bridge does NOT intercept direct Gemini/manual writes outside this workflow
or continuously scrape every app conversation. A native Task granted write access
to the original folder can bypass the queue. Ask Gemini for proposals only; use
an isolated task copy for write-heavy work, and keep source application with Claude.

No automatic Stop review loop, recursive delegation, automatic web fallback,
or unbounded confirmation ping-pong. Observed Codex quota exhaustion enables explicitly labelled Claude self-review; do not claim independent Codex audit.
Keep sessions/logins and exact response routes. Queued, generated, audited,
approved and applied are distinct states. See [operations.md](references/operations.md).

## Continue locally when a provider is unavailable

The user explicitly authorizes Claude to continue itself when Gemini or Codex
runs out of quota. Do not stop the whole task, ask permission again, or wait for a
reset. Check `argon_availability(action=status, provider=gemini|codex)` first.
Record an actual failed call or visible limit with `action=report`, reason, concise
evidence and expiresAt (Unix milliseconds). Use the visible reset time; if unknown,
use the default 15-minute cooldown. Quota is shared only within the configured
account; a tool/login/permission issue stays local to the reporting chat. A cached
outage counts as unavailable; do not make another doomed call every prompt.

- Gemini unavailable: Claude does the task locally. Preserve the agreed objective
  and queue the exact candidate with `argon_change(action=stage_local, planId,
  text, files)`. Its origin is `claude-fallback`, never Gemini. Codex still audits
  if available.
- Codex unavailable: Claude confirms its objective and may dispatch Gemini without
  pretending Codex confirmed it. Claude reviews/tests the candidate itself with
  `argon_change(action=audit)`; the system records `auditBy=claude-fallback`.
  Claude can then approve/apply. Do not require another permission or an automatic
  future review loop.
- Both unavailable: Claude does the work and self-review, retaining fallback labels.
- If the bridge/native tools themselves are unavailable, continue locally under
  the user's existing authorization, keep a local proposal/diff and test evidence,
  and say the bridge audit was not recorded. No alternate chat, provider, paid API
  or permission bypass. Never invoke a worker to verify its own outage.

Never use this exception to skip a working reviewer or invent an outage. When an
observed recovery occurs, clear it with evidence; expired cooldowns allow a fresh
attempt on the next task. Do not schedule retries without the user's request.
