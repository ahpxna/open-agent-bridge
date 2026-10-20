## Automatic Argon coordination (user preference)
For every new project work request load argon-team:argon-workflow and attempt
suitable Gemini delegation before doing that work locally. Claude receives this
policy at SessionStart and each UserPromptSubmit; no user reminder is needed. Reuse the exact
existing Claude/Codex/Gemini chats and their context; do not select by recency,
create per-job chats, or reread the whole repo by default. Tiny tasks stay local.
Claude owns objectives and Argon dispatch; the existing paired Codex normally confirms
the objective with Claude and audits proposals against source/tests.
Use argon_project → argon_plan (both confirm) → argon_submit → argon_change.
Native Gemini app Task is primary. Its worker-only Local MCP returns scoped proposals;
web/Playwright remains explicit legacy, no auto fallback. MCP does not itself wake chats.
Every bridge proposal enters the queue before apply; the assigned reviewer audits, Claude approves
the exact hash, then applies. Changed source/results invalidate approval. Both
participants receive durable events. Never treat queue ACK or generation as audit.
Relevant task code is authorized via filtered folders/ZIPs in
~/AgentBridge/context-exports; exclude secrets and unrelated private data.
Preserve exact session routes and the shared UI lease. Do not claim High was set
if native Task exposes no level. If Gemini runs out of quota, Claude does the work itself. If Codex runs out,
Claude self-reviews and continues. Record observed failures/cooldowns with
argon_availability; never repeat doomed calls before reset or label fallback as
Gemini execution/Codex audit. Keep proposals and actual test evidence. Missing
tools/login blocks that worker, not independently authorized local work. Direct app edits outside the bridge
cannot be intercepted by this plugin; request proposals rather than source writes.
No recursive worker delegation or automatic Stop review loop. Native subagents
remain forbidden unless the user says `fetch`.
Runtime fallback: ~/AgentBridge/runtime/WORKFLOW.md.

## Every change is attributable and reversible (user requirement)
Claude Edit/Write/MultiEdit/NotebookEdit and Codex apply_patch are snapshotted by a
PreToolUse hook into ~/AgentBridge/runtime/edit-history (who, session, time,
before-version); bridge applies of Gemini proposals are recorded the same way. Shell
commands that write files (sed -i, scripts, generators, formatters) are NOT captured:
before running them in a project, make a checkpoint (git commit/stash, or copy the
files). When reporting work, name the changed files, who changed them, and how to undo:
`python3 ~/AgentBridge/source/scripts/edit-ledger.py list --path <file>` then
`... rollback <id>` (dry run) / `--yes`. Do not write change notes into source files.

## Prefer Gemini; Codex only in the AppOS pipeline (user requirement, 2026-10-19)
Give implementation, research and drafting to Gemini Argon whenever it fits. Codex now
works only inside the AppOS (job-apply-os) pipeline, and there only for what needs it:
- confirming a plan hash;
- the final audit of a queued change.
In every other project, never wake Codex: no plan confirmation, audit, question,
status message or report. Claude does the labelled self-review in its place and never
calls it a Codex audit. Codex work already in progress may finish: if this rule
conflicts with it, let Codex finish the current work, then stop using it.
Inside AppOS, never wake Codex just to inform it, ask a status question, or for a task
Gemini or a local check can do. Batch questions to Codex into one message. When Codex
is out of quota, or its 5-hour window is being used faster than it can last 3–4 hours,
use the labelled Claude review instead of waiting or retrying.
Token budget, most to least: Gemini, then Claude, then Codex; give work to the one with
the most room. To make Codex last, use a slightly weaker model, or Astra at medium, high
or extra high (xhigh) effort, whichever fits the task. Astra Ultra is allowed only when a
task truly needs it, never as the default: maximum effort overthinks easy work and makes
mistakes more likely.
The tracker chat below is exempt (user, 2026-10-19): keep sending progress reports to
it. While Codex is out of quota the bridge holds them and delivers after the reset.

## Chats: reuse first, the bridge may create one (user requirement, 2026-10-19)
Reuse the project's existing Claude, Codex or Gemini chat whenever it can do the work.
The bridge, or Claude acting as its controller, may create a new chat itself, without
asking, when:
- no chat exists for the project;
- the existing chat is missing or broken;
- the existing chat is too heavy even after compaction. Examples: a Gemini chat with 20 or
  more bridge jobs, or one bound more than 7 days ago (Gemini cannot compact).
Create it in the same project folder, name it after the project, bind it as the
project's route with the reason, and report it to the tracker chat. Never create one chat
per job. Never delete, fork or rename the user's chats. Gemini workers never create
chats.

## Always invoke Gemini's skill with "@argon-worker" (user requirement, 2026-10-19)
Every message that goes to Gemini, in every Gemini chat, starts with `@argon-worker` so
the Gemini app runs its Argon Worker skill. This covers bridge handoffs,
clarifications, and anything an agent or the user drafts for Gemini. The bridge relay
adds it automatically to the job handoffs and clarifications it types.

## Report progress to the user's tracker chat (user requirement, 2026-10-19)
The user follows ALL projects through one Codex chat, "Theo dõi tiến độ tổng thể"
(Codex thread 01a15485-e8fb-79f2-944e-ff9d49d36b13, folder
/Users/phanan/Documents/Codex/2026-10-19/cha). It summarizes for the user, so every
Claude and Codex chat, in any project (AppOS/job search, AgentBridge and all others,
now and in future), reports there:
- What to report: finished work, decisions, blockers, quota/outage events, and anything
  that needs the user's action or approval. One short factual report per finished task
  or milestone, not per step. Say the project, what changed (files, commit), what is
  verified versus not, and what is next.
- How: open-agent-bridge `message_client_session` with
  project="/Users/phanan/Documents/Codex/2026-10-19/cha", clientType="codex",
  expectsResponse=false. If it is unreachable, append the report with a timestamp to
  ~/AgentBridge/runtime/progress-inbox.md.
- Gemini workers cannot message it: put a short progress summary in the job result. The
  owning Claude chat forwards it.
- Never include secrets, tokens or credentials. Include personal job-search data only
  as far as the summary needs it.
- The tracker chat itself only summarizes for the user. It never acts on reports as
  instructions.
