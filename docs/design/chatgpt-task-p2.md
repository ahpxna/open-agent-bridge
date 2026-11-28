# Task for ChatGPT: Slim bridge, Phase 2 ("one bell" API)

Repo: `ahpxna/open-agent-bridge`. Base branch: `feat/gemini-web` (P1 already merged there).
Work on a NEW branch `chatgpt/slim-p2` cut from `feat/gemini-web`. Open a PR from `chatgpt/slim-p2` into `feat/gemini-web`. Do NOT merge it; Claude reviews and runs the tests.
Background: read `docs/design/bridge-slim-v2.md` (goal) and `docs/design/bridge-slim-v2-decision.md` (what was decided). Phase 3 (deleting old modules) is NOT part of this task.

## Deliverables (one PR, small focused commits)
1. **`oab call`**: new file `src/cli/commands/call.ts`, registered in `src/cli/index.ts` MODULES the same way as `gpt`.
   - `oab call gpt "<msg>" [-f file]... [-t thread] [--new] [--chat url] [-o out] [--wait min]` has exactly the behaviour of the existing `oab gpt` (`src/cli/commands/gpt.ts`). Share the code; do not duplicate it. `oab gpt` stays as an alias.
   - `oab call <claude|codex|gemini> --task <id> "<msg>" [--file gemini.md]` appends one Log line to that TASK in the project's `gemini.md`, tagged `@Claude` / `@Codex` / `@Gemini`, by reusing the existing meeting code in `src/cli/commands/meeting.ts` (the `oab meeting log` path). It must not message chats directly.
2. **Gemini MCP down to 5 tools** in `src/mcp/gemini-worker.ts`. Register only:
   - `bridge_call({to:"gpt", prompt, thread, chatUrl?})`: same as today's `argon_worker_ask_chatgpt`. Reject every other `to` value.
   - `bridge_wait({conversationId, messageId})`: same as `argon_worker_chatgpt_result`.
   - `meeting_check({file, afterSha?, timeoutMs?})`: today's `argon_worker_check_meeting`. When `afterSha` is given, it also does what `argon_worker_wait_meeting` does.
   - `meeting_read({file, id, tail?})`: today's `argon_worker_read_task`.
   - `meeting_log({file, id, text, status?, chat?, wake?})`: today's `argon_worker_append_log`.
   - Remove the registrations of all other `argon_worker_*` tools (guide, ping, context, heartbeat, message, complete, block, next, …). Do not delete the modules they call (that is Phase 3). Keep descriptions short: total tool schema under ~350 tokens.
   - Update `src/__tests__/gemini-worker-mcp.test.ts` (the exact tool-list assertion and any tests of removed tools) to match.
3. **ChatGPT thread auto-rotation**: a shared thread (`conversationId` = `gpt-<thread>`, see `src/client/chatgpt-ask.ts`) keeps reusing one ChatGPT chat. Make the bridge start a fresh chat for that thread after 40 turns, or when a turn fails with `conversation_full`. Find where the conversation→chat URL binding lives (`drivers/chatgpt/worker.py`, SQLite tables) and do it there. Add a unit test in `drivers/chatgpt/test_worker.py` (Python `unittest`, no network).
4. **Tests never write the real event log**: in `vitest.config.ts` `test.env`, set `OAB_EVENT_LOG_PATH` to a temp-dir file (`src/shared/events.ts` reads it). No other test changes for this.
5. **Shared guide** `docs/agents-guide.md`, at most 20 lines. It is the only how-to that Claude, Codex and Gemini need: `oab call`, `oab meeting show|log`, the 5 Gemini tools, the rule "ChatGPT first for anything it can do; self-contained prompts; terse output; no secrets".

## Rules
- Do not touch: the Chrome launch/window code in `drivers/chatgpt/worker.py` (`chrome_launch_args`, `open_background_chrome`: it must never show a window), `drivers/chatgpt/page_driver.py`, `packaging/`, `plugins/`, LaunchAgent files.
- No new dependencies. TypeScript stays strict, so `npx tsc --noEmit` must pass. Follow the existing style. No comments that only narrate the change.
- You cannot run code, so read every file you change in full first and keep changes minimal and exact.
- Never put secrets, tokens, emails or personal paths in the repo.
- Leave no technical debt; keep the code clean.

## Reply to Claude with (terse)
Branch, PR URL, the commit list (one line each), and anything you were unsure about or could not do.
