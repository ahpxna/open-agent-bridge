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
