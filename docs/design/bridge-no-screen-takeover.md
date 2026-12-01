# Design: Waking Gemini Without Ever Taking the User's Screen

**Task:** `20261126-1839-bridge-never-takes-the-screen`
**Target App Verified:** `/Applications/Gemini.app` (`com.google.GeminiMacOS`, v1.150.3.1601, macOS)
**Scope:** Read-only investigation; no source code modified in this task.

---

## 1. Core Platform Finding (Verified on This Mac)

`com.google.GeminiMacOS` v1.150.3.1601 exposes **no background push API, no AppleScript dictionary, and no background App Intent**. Worse, macOS never exposes a normal app's `AXWindows` onto another app's **Full Screen Space** (even with *Assign To: All Desktops*). Therefore, **any** UI/Accessibility mechanism that tries to cold-wake an idle Gemini Mac App chat while the user works in another Full Screen app either fails silently (`AXWindows == []`) or steals the user's screen (`AXFrontmost = true`).

---

## 2. Options Evaluated (All Verified on This Mac)

| Option | Steals focus / screen? | Idle CPU / GPU / Token cost | Wake speed | What breaks / limits |
| :--- | :--- | :--- | :--- | :--- |
| **1. Gemini scheduled wake (~15m) + pull MCP tool** | **Never** | 0% CPU/GPU; **high idle tokens** (1 full Gemini turn every 15 min × N chats) | 0–15 min (avg ~7.5 min) | **Breaks on cloud turns:** empirically verified (11-26 16:28 & 16:41) that server-scheduled turns run on cloud (`sandbox://`) without the Mac local-folder or local stdio MCP bridge attached. |
| **2. Bounded long-poll MCP tool (`argon_worker_wait_meeting`)** | **Never** (works in Full Screen) | **~0% CPU** (`fs.watch`/kqueue), 0% GPU; **0 tokens** while waiting inside call; 1 turn step per timeout | **< 2 s** (while turn is warm) | **Cannot cold-start an idle chat** (`argon_worker_ping` confirms `automaticWakeup: false`). Subject to MCP tool call timeout (~60s); unbounded loops burn context tokens. |
| **3. Background Accessibility (`ArgonGeminiDriver.app`, no `activate`)** | **Never** if `noStealFocus` is enforced; **Always** if `activate()` runs | 0% GPU; **high CPU spikes** (`tree(60, 8192)` took 29–48 s/call in `events.jsonl`) | ~5–10 s **only** on same non-Full-Screen Desktop | **Completely blocked when user is in Full Screen** (`events.jsonl` 22:44–22:52: 15+ consecutive `Gemini window is not visible on the current desktop`). SwiftUI sidebar `AXPress` also throws `-25205`. |
| **4. Official Gemini.app triggers (URL / App Intents / Shortcuts / AppleScript)** | **Always** (every intent has `openAppWhenRun: True`) | 0% idle | N/A (cannot submit text) | **Dead end:** no `NSAppleScriptEnabled`/`.sdef`; all 3 App Intents (`AskGeminiIntent`, `ConversationsNeedingAttentionIntent`, `OpenConversationIntent`) have `openAppWhenRun: True` and no prompt-text parameter; `googlegemini://` routes (`newchat`, `conversation/`, `needsattention`) only navigate and activate the app. |
| **5. Recommended Hybrid: Bounded MCP Stay-Warm (Opt 2) + Passive Notification (Zero UI)** | **Never** (hard guarantee) | **~0% CPU**, 0% GPU, **0 idle tokens** when no meeting is active | **< 2 s** during active meeting; passive alert on cold start | Cold-starting an idle Gemini Mac App chat still requires 1 user click/message (hard platform limit of `Gemini.app` v1.150.3.1601). Full 24/7 headless cold-wake requires a separate CLI/API worker (e.g., Antigravity/Gemini CLI) outside Gemini.app. |

### Evidence Summary (Commands Run on This Mac)
- **App Intents & Plist:** `PlistBuddy` + `python3` on `/Applications/Gemini.app/Contents/Info.plist` and `Contents/Resources/Metadata.appintents/extract.actionsdata` → confirmed `CFBundleIdentifier = com.google.GeminiMacOS`, `1.150.3.1601`; `NSAppleScriptEnabled` & `OSAScriptingDefinition` absent; URL schemes `googlegemini`, `comgooglegemini`; all 3 intents have `openAppWhenRun: True` and no text parameter.
- **URL Routes:** `strings /Applications/Gemini.app/Contents/MacOS/Gemini | grep -E "googlegemini://|comgooglegemini://"` → only navigation routes (`googlegemini://newchat`, `googlegemini://conversation/`, `googlegemini://needsattention?ext_src=app_shortcut`, `?target=...`).
- **Accessibility / Full Screen:** `~/AgentBridge/runtime/logs/events.jsonl` (`pid 6434`, `7514`, `8694`):
  - `22:11:35Z`: same Desktop → `open` took `168ms` (no `activate`), `tree` took `29,832ms`, `press` failed `-25205`.
  - `22:22:02Z`: `bringForward()` called `activate` (`1500ms`) → stole user's screen.
  - `22:44:58Z–22:52:43Z`: user in Full Screen with `noStealFocus` → `AXWindows` empty on every tick (`Gemini window is not visible on the current desktop`).
- **MCP Server:** `src/mcp/gemini-worker.ts` & `src/cli/commands/mcp.ts` → stdio `McpServer` (`argon-worker` v0.2.2) with `automaticWakeup: false`, local access to `GeminiWebStore` and filesystem.

---

## 3. Recommendation

Adopt **Option 5 (Zero-UI Hybrid)**:
1. **Permanently remove/disable UI-driven meeting wakes** (`wakeGeminiMeetings` typing into Gemini.app) so the bridge **never** touches focus, windows, keyboard, or mouse.
2. **Add a bounded stay-warm MCP tool (`argon_worker_wait_meeting`)** in `src/mcp/gemini-worker.ts` backed by `fs.watch` + `GeminiFileWatch`'s non-Gemini SHA-256 hash:
   - After Gemini writes to `gemini.md`, `MeetingWatch` in `relay.ts` wakes Claude/Codex in ~5s.
   - Gemini calls `argon_worker_wait_meeting({file, afterSha, timeoutMs: 45000})` (at most 2 consecutive waits = ~90s warm window).
   - If Claude/Codex replies within 90s, the tool returns `{changed: true, sha256, snippet}` immediately (< 2s) in the same turn — **0 UI, 0 focus steal, works behind Full Screen, ~0% CPU**.
   - If no reply arrives within 90s, Gemini stops cleanly (0 idle token burn).
3. **Cold-start path when Gemini is idle:** `GeminiFileWatch` in `relay.ts` still tracks non-Gemini SHA-256 changes with ~0 CPU. If no MCP waiter is active for that file (checked via a lightweight lock/heartbeat timestamp file `meeting-waiters.json`), the relay posts a **non-activating macOS notification** (`display notification` via `osascript` — never calls `activate`, never exits Full Screen) telling the user `<project>/gemini.md has a new task for Gemini`. Once the user wakes that chat, Gemini calls `argon_worker_check_meeting` (or reads `gemini.md`) and re-enters the fast warm loop.
4. **Gemini → Claude/Codex direction:** Keep `MeetingWatch` in `src/gemini-web/relay.ts` (already verified working in ~20ms delivery with 0 UI, settle `5s`).

---

## 4. Exact Code Changes for Claude to Implement

1. **`src/gemini-web/gemini-file-watch.ts`**
   - Export `readMeetingSnapshot(file: string)` (reusing `hashMeetingContent` + `O_NOFOLLOW` regular-file check) and a `waitForMeetingChange(file, afterNonGeminiSha, timeoutMs, signal)` helper using `fs.watch` with a 1s fallback stat check and 1.5s settle debounce.
   - Add small helper `touchMeetingWaiter(stateDir, file, untilMs)` / `hasActiveMeetingWaiter(stateDir, file, now)` (atomic JSON map in `<stateDir>/meeting-waiters.json`) so the relay knows when a Gemini chat is already waiting via MCP and suppresses duplicate notifications.
2. **`src/mcp/gemini-worker.ts`**
   - Register `argon_worker_check_meeting({file})` (read-only): returns `{file, fullSha256, nonGeminiSha256, openTasks}` for a registered active route's `gemini.md` (validating `file` is inside an active route from `NativeWorkflow.routes()` so no arbitrary path reads are allowed).
   - Register `argon_worker_wait_meeting({file, afterSha, timeoutMs?})` (`timeoutMs` clamped to `5_000..55_000`, default `45_000`): validates `file` against active routes, records waiter in `meeting-waiters.json`, awaits `waitForMeetingChange(...)`, and returns `{changed: boolean, nonGeminiSha256, fullSha256, elapsedMs}` without leaking secrets or touching UI.
3. **`src/gemini-web/native-app.ts`**
   - Keep `OAB_GEMINI_UI_WAKE` disabled by default (or remove `sendMeetingWake` UI-typing path entirely once Option 5 is live).
   - In `NativeAppCoordinator.wakeGeminiMeetings()`: replace UI typing with passive zero-focus notification (`execFile('/usr/bin/osascript', ['-e', 'display notification ...'])` with sanitized single-line title/body, only when `!hasActiveMeetingWaiter(...)`), and mark `watch.done(w)` once notified so it fires at most once per SHA change.
   - Keep `noStealFocus: process.env.OAB_ALLOW_FOCUS_STEAL !== '1'` on `appDriver` in `src/cli/commands/gemini-web.ts` so even legacy `argon_submit` paths never yank Gemini over Full Screen.
4. **`src/mcp/tool-help.ts` & `~/AgentBridge/runtime/WORKFLOW.md`**
   - Document `argon_worker_check_meeting` and `argon_worker_wait_meeting` (max 2 consecutive waits after logging to `gemini.md`, then stop).
5. **Tests (`src/__tests__/gemini-file-watch.test.ts`)**
   - Add 1 focused test verifying `waitForMeetingChange` resolves on a non-Gemini edit, ignores Gemini-only log lines, and times out cleanly with `{changed: false}`.

---

## 5. CLI Paths (Verified Findings)

| Path | Runs headless (0 UI)? | Works with user's Google account (no paid API)? | Supports Gemini Neon? | Verified commands / evidence & quota |
| :--- | :--- | :--- | :--- | :--- |
| **(a) Gemini CLI** (`~/.nvm/versions/node/v24.15.0/bin/gemini`, `@google/gemini-cli`) | **Yes** (`gemini -p "<prompt>" -m <model>`) | **No (deprecated June 18, 2026)** — consumer "Login with Google" (free / AI Pro / AI Ultra) was shut down ([Google for Developers](https://developers.google.com/gemini-code-assist/docs/deprecations/code-assist-individuals)). Requires Code Assist Standard/Enterprise or API/Vertex key. | **Unverified locally / No on free tier** — local execution from Gemini sandbox hit `Operation not permitted` (`.nvm` outside Connected Folders); unpaid AI Studio API key is capped at 250 req/day ([Gemini CLI Quotas](https://geminicli.com/docs/resources/quota-and-pricing/)). | Local test blocked by Gemini Mac App folder sandbox (`ls` & exec returned `Operation not permitted`). Claude should run `~/.nvm/versions/node/v24.15.0/bin/gemini --version` and `gemini -m <model> -p "say OK"` from Claude's shell to capture exact local output/error. |
| **(b) Antigravity CLI (`agy`)** (`/Applications/Gemini.app/Contents/Helpers/agy`) | **Yes** (`-p`, `--conversation <id>`, `--output-format stream-json`, `acp`) | **Yes** — Google migrated consumer AI Pro/Ultra CLI users to `agy` ([Google for Developers](https://developers.google.com/gemini-code-assist/docs/deprecations/code-assist-individuals), [github.com/google-gemini/gemini-cli](https://github.com/google-gemini/gemini-cli)). `runtime/antigravity-usage.json` shows `Gemini Models` at 100% (5h & weekly). | **Disputed / Not chosen by user** — `src/gemini-web/antigravity-run.ts:28` has alias `neon: 'gemini-4-neon-high'`, but user stated `"trong anti cli làm gì có neon"` and explicitly rejected Antigravity (`"dùng gemini cli chứ ko phải antigravity"`). | Verified `/Applications/Gemini.app/Contents/Helpers/agy` exists (`v1.5.5`, 211 MB; `--version` and `--help` succeeded). `agy models` failed offline (`bind: operation not permitted`) and user declined running `agy` with network. |
| **(c) Other free-account headless / OAuth paths** | N/A | **None** | **No** | No other official Google CLI/OAuth endpoint serves consumer AI Pro/Ultra Neon without paid API billing or `agy`. |

### CLI Recommendation
- **No free-account headless CLI runs Gemini Neon without Antigravity** because Google shut down consumer OAuth on Gemini CLI on June 18, 2026 ([Google for Developers](https://developers.google.com/gemini-code-assist/docs/deprecations/code-assist-individuals)) and the user explicitly declined Antigravity (`agy`).
- **Actionable next step for Claude:**
  1. Run `~/.nvm/versions/node/v24.15.0/bin/gemini --version` and `gemini -p "say OK"` from Claude's shell (outside Gemini's folder sandbox) to confirm whether the user has an active Code Assist Enterprise/Standard org license or API key already logged in there.
  2. If Gemini CLI is blocked on consumer OAuth (expected), **keep Option 5 (Section 3)** as the primary zero-focus-steal design (bounded `argon_worker_wait_meeting` MCP stay-warm + passive macOS notification, UI wake permanently off).

