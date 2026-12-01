# Slim v2: Claude's decision (7b41bb18-cc89-4810-833c-8d54bd4efd93, 2026-11-28 15:40)
Evidence: events.jsonl counted only for live LaunchAgent pids (tests also write there, so raw counts lie).
In use: relay (meeting wake, peer delivery, gemini web wake), registry, chatgpt peer. No events since start: gateway, model-worker, antigravity, browser agents; argon_job and the old runner.chatgpt appear only from test runs.
Backup: tag archive/pre-slim-20261128 = 92c6c80 (pushed); PR #1 = 162c64a (pushed).

KEEP: registry; relay (meeting-watch, gemini-web-wake, peer delivery); chatgpt peer; `oab meeting`; `oab gpt`; codex run/accounts/quota popup; edit ledger.
DROP (code only; leave .app bundles on disk): UI Accessibility layer (native-app, ui-lock, top-chats, UI wake in gemini-file-watch); OAB job/proposal queue (jobs, dispatcher, worker-io, worker-takeover, native-workflow, session-router) + Gemini's 8 job tools + Claude/Codex argon_* job tools (their schemas cost tokens every turn); old chatgpt-runner.
USER MUST DECIDE before Phase 3: (a) gateway + model-worker + browser LaunchAgents (idle; does AppOS still need the gateway?); (b) Antigravity (`oab antigravity run` is still in policy).

CHANGES to Gemini's design:
1. Gemini's `bridge_call` may target only gpt (and antigravity if kept); Claude/Codex are reached only via `meeting_log(..., wake)` so their wakes stay rare.
2. Shared ChatGPT thread per project stays default, but auto-rotate to a fresh chat on conversation_full or after 40 turns; `--new` for unrelated work.
3. Tests must write events to a temp dir, never runtime/logs/events.jsonl.
4. Policy "Pipeline: argon_project → …" must be rewritten in the same change as the job-queue drop (review = diff + tests in gemini.md).

SPLIT (chair = new Claude chat 561cdda1-7c41-4f02-9f2e-80c628dc098c reviews each commit):
- P1 Gemini: merge feat/chatgpt-background-provider into feat/gemini-web; chatgpt LaunchAgent → source; remove the worktree. One commit.
- P2 Gemini: `oab call <gpt|claude|codex|gemini>` (gpt = current `oab gpt`), Gemini MCP down to bridge_call/bridge_wait/meeting_check/meeting_read/meeting_log, change 2 and 3, a ≤20-line shared guide. One commit.
- P3 Gemini, only after the user decides (a)/(b): delete the DROP list + change 4; tsc + full tests; restart LaunchAgents. Chair checks diff + tests before restart.
