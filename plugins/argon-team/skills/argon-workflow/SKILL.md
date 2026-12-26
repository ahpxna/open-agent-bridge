---
name: argon-workflow
description: Automatically coordinate substantial project tasks through the existing Claude–Codex pair and the existing Gemini Argon Task chat. Claude owns, confirms and dispatches objectives; where Codex is used it supervises Gemini and audits queued proposals before apply. Use for coding, debugging, research, writing and bridge wakeups; skip small tasks and never recursively delegate worker results.
---

Use existing project/chat context first. A folder is a routing boundary, not a
replacement for conversation history. Never send a project to this setup chat,
choose a recent chat, or create a fresh review chat when its imported partner exists.
This external Argon workflow does not enable native subagents without `fetch`.

## One-command tools (user, 2026-12-25)
Run from the chat's own shell; `oab say --help` has examples.
- `oab chair`: every project's chair. `oab chair me | codex | <chat id> [-p <project>]` changes it, only when the user asks.
- `oab say <chair|claude|codex|codex-cli|project|chat id> "<message>"`: write to another coding chat. The answer arrives as a new message; `--wait` stays until it is here, `--fyi` needs none. `oab reply "<answer>"` answers, `oab inbox` lists what waits.
- `oab say gpt|gem|gem-app "<job>"`: give an employee a job. The command ends when the answer is printed, so run it in the background and its end is the notice.

## Meetings in gemini.md (user, 2026-11-25)
Roles (user, 2026-11-27): the user mostly chats with Gemini (Neon) directly. Gemini does every
small job itself without asking (chores, searches, reading, small fixes and code changes) and
escalates only big changes (design, hard logic/math, security, risky or wide changes, long new
code) to Claude or Codex (`gpt-6.2-sol`, extra high) with a TASK or a Log line tagged @Claude /
@Codex. Claude/Codex do the big work and hand Gemini everything quota-heavy. They meet in
`gemini.md` in the project folder; every line names its writer's full chat id. Progress lines
wake no one: Gemini tags @Claude / @Codex only for a question, review, decision, done or blocked. Gemini never uses
argon_submit, the native relay or Gemini web. Log lines are for the user: their language,
plain words, at most 3 lines, stamped with the real time (`date "+%m-%d %H:%M"`), never a
guessed or copied one.
1. File: if `gemini.md` has no header yet, start it with:
   ```
   # gemini.md · meeting room for Claude, Codex and Gemini (never commit)
   Each `## TASK` block is one job from the user; open tasks at the top. Gemini: read the open
   blocks, add `- [MM-DD HH:MM] Gemini: …` lines to their Log (plain, the user's language, real
   time), do the Split parts marked "(now)" or decided for you, and put findings and evidence in
   the Log (long output: a file, named by path). Only the chair edits Result and status.
   Gemini does small jobs itself without asking; big ones go to @Claude / @Codex (a tag wakes them;
   progress lines don't). Every line names its writer's full chat id. Keep lines short.
   ChatGPT (`client-chatgpt-c2f51969fc1a1e1f6e793630`) is the team helper: give it every job it can do before spending your own tokens. For TASK work use `oab gpt --task <id> [--meeting <gemini.md>] "<prompt>"` or the `ChatGPT:` TASK header hand-over; answers go to this TASK and wake its chair. Direct `oab say gpt "<job>"` ends when the answer is printed (`--each "<job 1>" "<job 2>"` = several at once). Self-contained prompts, terse output, verify answers, no secrets.
   Everyone: re-read right before writing; insert only your own lines; never rewrite, reorder or delete others' text.
   ```
2. Chair = the chat the user gave the task to. It adds a block under the header:
   ```
   ## TASK <yyyymmdd-hhmm>-<slug> · status: open
   From: user → <Claude|Codex> chat "<name>" (chair, session <id>) · <time>
   Gemini: chat "<name>" (<c_… id if known>)
   ChatGPT: chat "<name>" (<chatgpt.com/c/… url, optional>)
   Objective: …
   Output: <exact files / format / length>   Method: <steps, files to read, commands to run>
   Done when: …  Scope: <paths; read-only or may edit>
   Split (proposed): Claude … · Codex … · Gemini …   (parts that may start at once: "(now)")
   Leave no technical debt; keep the code clean.
   ### Result
   ### Log
   - [MM-DD HH:MM] Claude (<id>): <plain sentence in the user's language>
   ```
   `<id>` is your own chat id: `echo ${CLAUDE_CODE_SESSION_ID:-$CODEX_THREAD_ID}`. Never leave it out:
   the bridge wakes that chat when Gemini writes in this TASK's Log (without it, only a chat whose
   transcript holds the TASK id can be found). Every Log line names its writer with its chat id:
   `Claude (<id>)`, `Codex (<id>)`, `Gemini (c_<id>)`; Gemini writes a bare `Gemini` if it can't tell.
3. Invite the other two at once, one message each:
   - Codex (Claude chairs), in the background: `oab codex run --oab-lane meeting -- exec -m gpt-6.2-sol
     -c 'model_reasoning_effort="xhigh"' -s workspace-write --skip-git-repo-check -C <folder> "<invite>" </dev/null`
     (add `--oab-desktop` while Codex CLI is out; the lane keeps the project's one Codex thread on
     the account it started with and errors rather than switch).
   - Claude (Codex chairs): `oab say claude "<invite>"`; Claude answers "received" with
     `oab reply`, then works in the Log.
   - Gemini: nothing to send; give the TASK `Gemini: chat "<name>" (c_<id>)` (the web id from
     gemini.google.com/app/<id> the user gave; never guessed, else ask the user) and the bridge's
     own Chrome types only "wake up" into that web chat (once a minute at most; no schedules).
     If a send fails, the bridge pauses and pops up "Để sau / Đăng nhập lại" for the user: never
     retry or type "wake up" yourself; sends resume after the user logs in again. Name Gemini's part plainly in Split. After logging, Gemini itself waits
     up to 5 × 20 s for your reply with argon_worker_wait_meeting, so answer its questions promptly.
   Invite: "Meeting in <folder>/gemini.md, TASK <id> (rules: 'Meetings in gemini.md' in
   ~/AgentBridge/runtime/WORKFLOW.md). Read that block only; log your view of the plan and split
   and any objections; do your "(now)" parts; wait for the chair's "Split decided" line for the
   rest; log changes and evidence; stop." An invite counts as received only when that agent's
   line is in that TASK's Log; an exit code alone proves nothing.
4. Rest instead of waiting: do your own part, hand Gemini any chores that come up (new Log
   lines or TASKs), then end your turn. The bridge wakes the chair with a message from
   "Agent Bridge (gemini.md)" a few seconds after Gemini writes in that TASK's Log; read the TASK
   then. No Monitor, no polling, no sleep loops. Never do Gemini's part; if Gemini's quota is out,
   finish the TASK yourself only when it is nearly done, else wait for Gemini's reset.
5. Decide: after the first replies the chair logs "Split decided: …" and why. Gemini: all that
   is not hard (gathering info, searches, reading a lot, mechanical code from an exact spec,
   edits, tests) and a line-by-line check of hard code as it lands. Hard logic, math, design:
   Claude or Codex implements. Disagreements stay in the Log.
6. Work and cross-check: each worker logs every change (files, author, undo: ledger id, or the
   git state/copies taken before Gemini edits) and its evidence (command + result, test counts).
   A different worker reviews each change (diff + real test) before it counts as done.
7. Close: when Done when is met and cross-checked, the chair sets `status: done` (or
   `blocked: <why>`) and writes the Result for the user, in their language: what was done;
   verified (with evidence) vs not; who did what; how long it took; files changed and how to
   undo; an honest verdict on whether the meeting helped or cost more than it saved. Then one
   tracker report.
8. Honest and small: only evidence a reader can check counts as "verified"; failures, wrong
   claims and wasted rounds are logged and corrected, not hidden; long output goes to a file
   named by path. Tokens: never read the whole gemini.md. `oab meeting show <id> [--tail N]` reads
   one TASK (header + last N Log lines), `oab meeting log <id> "<text>" [--status S]` appends your
   line with time and chat id (Gemini: argon_worker_read_task / argon_worker_append_log); a chair's
   wake already carries Gemini's new lines, so often no read is needed. The relay moves done TASKs
   idle 2 h into `gemini-archive/<yyyy-mm>.md` (copy checked first). Never commit/push either (git
   ignores both); no secrets.

## ChatGPT answer routing

`oab say gpt "<job>"` ends when the answer is printed. For all TASK work, use `oab gpt --task <id> [--meeting <gemini.md>] "<prompt>"`: returns at once, logs the answer to that TASK as `ChatGPT (<peer>): @chair answer (N chars, full: ~/AgentBridge/runtime/chatgpt-answers/<task>-<msg>.md): <head>` and wakes its chair.

With `ChatGPT: chat "<thread name>"` (optional `https://chatgpt.com/c/<id>` in parentheses) in the TASK header, every new Claude/Codex Log line (Gemini only if it contains `@ChatGPT`) is sent automatically to ChatGPT; one ask per TASK at a time, intervening lines batched. Answers are logged and the chair woken as above. Failures are logged as `@chair failed: …`, never retried; `login_required`/`challenge` also pops up a dialog. ChatGPT lines never wake Gemini web.

The optional header format is `ChatGPT: chat "<name>" (<chatgpt.com/c/… url, optional>)`; omit the parentheses when the URL is unknown. Gemini can use `argon_worker_ask_chatgpt` / `argon_worker_chatgpt_result` for direct non-TASK calls. Use self-contained prompts, request terse exact output, verify answers and never send secrets.

## Automatic workflow

For every new project work request, load this skill and attempt a suitable bounded
Argon job before doing that delegated work locally. The policy is the argon-team block
in CLAUDE.md / AGENTS.md; do not make the user repeat it.
Who does what (user, 2026-11-25): Gemini Neon does only chores through gemini.md (gathering
info, searching, reading a lot, tedious parts, simple edits up to ~100 lines) and checks hard
code line by line as it lands. Hard logic, math, design and long code: the three confer
there, then Claude or Codex implements. Briefs name the exact output and method; every
Gemini brief ends "Leave no technical debt; keep the code clean."
Few new tests (user, 2026-10-27): a small fix gets no new test file or cases. Run the
existing suite as a guard, then prove the fix on the real target (live app or job,
real command or page) and report that run. Plans and briefs ask workers for few or no
new tests; one new test only for a large change or a path the real run cannot reach.
Do not perform the delegated analysis twice. Reuse prior objective/decisions;
read only changed files and task-relevant evidence needed to avoid stale assumptions.

1. Call `argon_project` from the current chat. It reports the exact project,
   Gemini Task binding and imported Claude source (for a Codex chat). Missing or
   ambiguous binding blocks dispatch; never fall back to a shared chat or web.
2. Claude owns task creation. Write the objective, constraints, allowed files and
   measurable acceptance criteria, create `argon_plan(action=create, taskKey,
   objective, acceptance, constraints, paths, priority?)`, and `confirm` its hash
   yourself. Codex does not confirm plans. The bridge resolves the existing imported
   Codex partner by source-session identity. Confirmation means the objective is
   understood, not that code passed. `priority` (low/normal/high, default normal)
   only reorders queued jobs while a worker is out of quota.
   Codex-originated user work contacts its exact existing Claude counterpart using
   the imported session identity; never picks an unrelated Claude chat by folder.
3. Claude calls `argon_submit(taskKey, planId, prompt, contextBundle?)` after
   confirming. Where Codex is used and available, the paired Codex receives the plan
   with the job as a supervision brief. Job includes the pinned native chat/folder, objective and source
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
   to both the Claude chat and the paired Codex. Where Codex is used it is the
   supervisor; otherwise Claude is. Compare them with the objective and
   the real code. On hallucination, wrong context or scope drift, call
   `argon_job(action="clarify", id, text)` at once with a short, specific
   correction; the relay types it into Gemini's chat. On track: do nothing.
   `argon_job(action="log")` shows the latest log and clarification states.
   Gemini's own progress notes arrive at once for the first one, then batched
   into one message every 10 minutes.
   Shared rules: `argon_plan create` snapshots the user's rules for this project
   (project CLAUDE.md/AGENTS.md/GEMINI.md, Claude's saved feedback rules for the
   project and its worktrees, account rules) into the plan; its hash covers them,
   so confirming the plan confirms the rules and Gemini receives the same set.
   Handoffs carry only the job capability and context pointer. Worker context
   exposes `rulesHash` and `ruleRefs` (paths and hashes); workers read the pinned
   rules once, then pass `knownRulesHash` while those rules remain in context.
   Do not copy the rule bodies into job prompts or Codex wakeups. Tool, login and
   permission outages persist until an observed successful call or explicit
   recovery clears them; elapsed time alone is not recovery.
   Rules the user gave only in chat are not in any file: put the relevant ones in
   the plan `constraints`, and save lasting ones as feedback memories.
   `submitted` only means delivered. A stopped/out-of-quota Gemini is reported as
   "not done" and blocked; never treat a job as done without `completed`.
   When Gemini can still finish a blocked job in its chat (it stopped on a question,
   or scoped files changed under it), the owning Claude resumes that same job with
   `argon_job(action="resume", id, text?)` instead of a new plan or job: the worker
   capability gets a fresh lease, a moved base becomes a revision with the same
   objective (confirmation carried over), and `text` is typed like a clarification.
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
   Gemini edits only its own working copy (~/.gemini/tasks/c_<id>/workspace), never
   the real folder. When its edits are done but the result was not submitted (for
   example its per-turn output limit), `argon_change(action=stage_workspace,
   planId)` queues the changed scope files from that copy as Gemini's untrusted
   proposal; review the diff as usual.
6. The exact paired Codex reads `argon_plan` and `argon_change`, resolves objective
   questions with Claude, reviews against actual source and meaningful tests,
   then records `argon_change(action=audit, id, hash, verdict, evidence)` and hands
   the work back to Claude. Where Codex is used, only that Codex identity can audit;
   elsewhere, and during an observed Codex outage, Claude does the labelled
   self-review below. No rubber-stamp or invented test evidence.
   A Gemini result audited `needs_changes` (incomplete, wrong) goes back to the
   same Gemini chat: Claude or the paired Codex calls `argon_job(action="revise",
   id, text?)`. Same job, chat and capability; the candidate is withdrawn, the
   findings are typed into the chat, and Gemini returns a complete new proposal
   for a fresh audit. Never `argon_submit` the same work again for this.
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
- Gemini stops mid-job on quota (or its lease expires): the relay takes the job
  over. It checkpoints the scope files already changed, Gemini's unsubmitted
  working-copy edits and its last progress notes, makes a revision plan on the
  current tree (confirmations carried over, labelled) and hands it to Claude, or to
  Codex where Codex is used when Claude is out; with nobody free it waits and
  retries on recovery for up to 24 hours. Follow the takeover message: finish the
  objective, test, then `stage_local` on the revision plan. The tracker gets a report.
- Codex unavailable: Claude dispatches Gemini as usual (it never needed Codex's
  confirmation). Claude reviews/tests the candidate itself with
  `argon_change(action=audit)`; the system records `auditBy=claude-fallback`.
  Claude can then approve/apply. Do not require another permission or an automatic
  future review loop. Very hard tasks go to Codex in any project, always as
  `oab codex run -- <codex exec args>`, never a bare `codex exec` (no Codex app
  needed). Run it in the background and answer Codex's questions with `reply`; the
  answer returns inside Codex's own tool call. It refuses to start near the quota limit (85% of the 5-hour or 95% of the weekly
  window; do the task with Claude or Gemini, or pass --oab-force), and a usage-limit
  failure is recorded for that account at once and every chat is told. It runs on
  Codex CLI, the desktop's twin (own login and quota, shared context; provider
  `codex-cli`), so it never spends Codex desktop's quota; `--oab-desktop` uses the
  desktop account instead.
- Codex stops mid-task on its usage limit: you get a CLAUDE TAKEOVER HANDOFF note
  (from `oab codex run` output or a bridge notice; saved in
  ~/AgentBridge/runtime/handoffs/). Continue from it: do not re-confirm the
  objective, re-review finished steps or re-read code they did not leave open; read
  only what the remaining steps need, test, and label the result.
- Antigravity is a helper any agent may use for bounded side work (reading and
  summarizing code, research, drafts, second opinions, small scoped edits); Gemini
  Argon stays the worker for argon_plan jobs. Start it with `oab antigravity run
  --model <flash|flash-medium|flash-low|sonnet|opus|gpt> --mode plan|accept-edits --
  "<prompt>"` in the background (plan mode is read-only) and answer its questions with
  `reply`, or message the `antigravity-worker` peer with leading `model:`/`mode:`/
  `effort:`/`cwd:` lines. It refuses to start when that model group is nearly out
  (`oab antigravity usage`); an outage covers only that group (Gemini models, or
  Claude and GPT models), so use the other group, Gemini or Claude. Its edits are
  ledgered as `antigravity`; review the diff like any change. If it stops mid-task you
  get a CLAUDE TAKEOVER HANDOFF note: continue as for Codex and label the result.
- Both unavailable: Claude does the work and self-review, retaining fallback labels.
- If only this chat's bridge MCP tools fail ("Server open-agent-bridge unavailable",
  "Chat identity unavailable") while the registry answers, run the same tool from
  this chat's shell: `oab argon <project|plan|submit|jobs|job|change|availability|hold>
  '<json input>'`. It acts as this chat (its own session id), never another one.
  The same holds when a tool rejects an action or field these instructions name
  ("Invalid enum value"): this chat's bridge process predates that build.
- If the bridge/native tools themselves are unavailable, continue locally under
  the user's existing authorization, keep a local proposal/diff and test evidence,
  and say the bridge audit was not recorded. No alternate chat, provider, paid API
  or permission bypass. Never invoke a worker to verify its own outage.

Never use this exception to skip a working reviewer or invent an outage. When an
observed recovery occurs, clear it with evidence; expired quota cooldowns allow a
fresh attempt on the next task. Tools, login and permission faults remain until
recovery is observed. Do not schedule retries without the user's request.
