# Argon Team 0.2.1

Native Gemini Task workflow, retaining legacy MCP/web and all exact imported
Claude–Codex routes. Nine native project bindings live in runtime/native-routes.json.
Bindings use a unique exact UI title plus canonical folder and signed-in account;
no stable native chat-ID API has been established. A title/folder/account mismatch
must block before submission. No fuzzy matching or per-job chats.

Claude creates an objective with scoped paths and acceptance criteria; both the
existing Claude and paired Codex confirm its hash. Claude submits to the existing
Gemini Task. Results and candidate files enter a durable queue. Normally the exact
paired Codex audits; the observed-outage exception below allows labelled self-review; Claude separately approves before the guarded file writer
applies. Changed source or a replacement candidate invalidates approval.
Apply preserves before-copies and receipts; interrupted partial applies stay held.
Both sides receive durable events. Analysis-only proposals need no file apply.

The plugin provides instructions, role checks, queues and routing. Each host still
needs approved native UI tools. Native Task quota/login/permissions can block it.
The plugin cannot intercept Gemini/manual edits made directly outside the bridge,
cannot guarantee model compliance, and does not automatically keep all app chat
history in sync. Reuse old history plus source deltas; audit actual source/tests.

Build: pnpm build; pnpm exec vitest run; python3 scripts/build-plugin.py.
Install/update: scripts/install-plugin.py with the existing host CLI paths.
Refresh existing MCP connections for changed schemas; no new chat required.
Runtime services and user data stay outside the portable plugin archive.

## Default delegation and quota fallback

SessionStart plus UserPromptSubmit hooks inject the user's delegation policy on
startup and every Claude prompt. This is automatic instruction injection, not an
infallible guarantee of model tool selection. There is no Stop loop or model call
inside a hook. Tiny/status replies and incoming worker results do not recurse.

`argon_availability` records observed provider failure and a bounded cooldown.
Gemini exhaustion permits a Claude-origin local candidate; Codex exhaustion permits
Claude self-review labelled `claude-fallback`. Both still use the queue when available.
No false Gemini completion or independent Codex audit is recorded. Missing runtime
tools do not block already-authorized local work. Fresh attempts resume after the
cooldown, on a new task; nothing schedules repeated polling.
