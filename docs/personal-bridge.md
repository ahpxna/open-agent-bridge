# Persistent Claude ↔ Astra / shared Gemini browser bridge

This fork adds a local per-chat router and an approved-browser Gemini worker to
Open Agent Bridge. This is custom fork code, not an official Anthropic, OpenAI,
or Google integration. Upstream was a small project when inspected. Neither
GitHub stars, tests, nor dependency audit prove the absence of malicious code.
The fork owner must maintain these additions as upstream APIs change.

## Conversation identity

Every Claude Code / Desktop Code chat can use the user-scope MCP tool
`message_client_session(clientId="astra-audit", message=...)`.
The router uses the source's exact session/transcript identity and project path.
Codex tool-call `threadId` metadata is used when no child environment ID exists.
Claude SessionStart/bridge PreToolUse hooks record only the owning session ID,
transcript path and title keyed to that chat's messaging socket (no token/content):

1. Reuse a saved route on every later call, including after a process restart.
2. For a previously unseen source, look up the exact source path in Codex's local
   `external_agent_session_imports.json` and reuse its imported thread.
3. Only if no imported/saved partner exists, create one persistent Codex thread
   with GPT-6 Astra and the source project directory. Name it from the source
   session title when available, otherwise project plus a short source ID.
4. Use `codex queue --thread UUID` to wake that exact thread. No `--last`, cwd-only
   matching, same-name guessing, global working thread, or new chat per job.

Two Claude chats in the same repository have separate Codex partners. Different
partners can work concurrently; calls within a partner retain the same context.
The local import map is read-only input. Imports are snapshots: this bridge does
not continuously mirror the full transcripts in both directions or overwrite
Codex history with later Claude history. Send relevant new context with each task.
A thread which was deleted, moved to a mismatched cwd, or has ambiguous identity
is held for repair rather than silently replaced. Missing source IDs require a
MCP reconnect or client compatibility fix, not a guessed target.

Creation reservations and delivery receipts are journaled before external writes.
After a lost creation response, the route remains `uncertain`; inspect the app
and route DB before recovery. Do not delete a reservation merely to retry.
Delivery ACK means queued/accepted, never task completion. A recipient must return
an explicit correlated answer. Approval requests stay with the owning app.

## Installation

Requires macOS, Node >=22.13 (SQLite), pnpm, installed/logged-in Claude Code and
Codex, the Codex desktop app, and an approved browser connection to Gemini Argon.
Consumer web access does not imply Argon API or Gemini CLI access.

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm build
python3 scripts/install-personal.py --gemini-chat https://gemini.google.com/app/EXISTING_HEX_ID --account-label 'Personal Google account' --codex /absolute/path/to/codex
```

The installer backs up configs, adds global MCP entries and two user LaunchAgents:
`io.ahpxna.agent-bridge.registry` and `io.ahpxna.agent-bridge.relay`. Existing chats
need one MCP reconnect/resume (and Claude hook configuration approval if its UI requests it) to load new tools/settings. It does not close them.
It sets `OAB_SESSION_ROUTER=1` for Codex MCP so the dispatcher owns push delivery
without competing with the old socket injector. Services restart on user login.

Runtime files are under `~/AgentBridge/runtime`, including
SQLite queues, session routes, delivery receipts, local task envelopes, logs,
config backups and `WORKER.md`. They are local/private; they are not committed.
No API key, browser cookie export, global approval bypass or auto-update is used.
`gemini-web --state PATH status` shows jobs; `routes` shows exact partner mappings.

## Gemini execution and limits

The Gemini endpoint uses a durable queue and a bound Gemini account/chat.
It does not pin a Chrome profile ID. The same account/chat can move to another
approved profile; a different Google account needs its own chat binding.
Workers must visibly verify Argon with High/Cao thinking before every Send.
Claude-originated jobs wake the exact originating Claude session without a
Codex model call or thread creation. Astra-originated jobs still use their Codex
partner. Opus should therefore own Gemini submissions when independence from
Codex quota is needed. Browser actions use an approved shared MCP connection. The `WORKER.md` protocol journals the state before
Send, confirms the visible prompt, and records only the matching completed answer.
Submission uncertainty blocks the job instead of clicking Send again.

The browser is globally serialized by the job lease, including tab selection and
navigation, so multiple agents cannot race the shared active tab. The current
default Gemini chat is shared: only one generation at a time. Astra partners can run in parallel, but this is not 11 parallel
Argon browser sessions. An instruction to use only the current task does not
provide hard context isolation inside a shared Gemini chat. Explicit per-conversation
Gemini bindings are supported if separate browser contexts are later needed.
Plans-before-work and audit-before-delivery are agent instructions, not a formal
workflow gate. Model outputs still require review. File uploads must follow the
browser's data-sharing permissions; installing this does not authorize every
private project file to be sent to Google.

## Shared login without a browser per chat

Install the pinned official Microsoft Playwright MCP service once:

```sh
python3 scripts/install-shared-browser.py --codex /absolute/path/to/codex
```

This adds `gemini-browser` to the user-scope MCP configuration of Claude and
Codex, pointing both to `http://127.0.0.1:4998/mcp`. One LaunchAgent runs one
server with `--shared-browser-context` and a dedicated persistent
`gemini-browser-profile` in the private runtime directory. Do not configure an
independent stdio Playwright process per chat: that would cause profile locking
or separate profiles. No ChatGPT/Claude extension is required for this mode.

The installer starts the HTTP service but performs no browser actions. On first
approved use, the user signs in manually to Google in this dedicated Chrome
window. This is a separate profile, not an import of personal Chrome cookies.
All connected clients then share the login, until Google expires or revokes it.
Use only tools permitted by the calling app; this installation does not override
Codex/Work browser restrictions, client approvals or site restrictions. If Google
blocks automated-browser sign-in, stop and report it; do not use stealth options,
copy cookies, spoof the browser, or bypass CAPTCHA.

This reuses Microsoft's browser automation implementation; the queue, exact-chat
routing, lease protocol and Gemini workflow are maintained in this custom fork.
It is not a model-free Gemini scraper: Claude still uses its own quota to operate
the MCP tools. Codex being unavailable does not prevent direct Claude jobs, but
Astra planning/audit remains pending and must not be claimed complete.

Shared authentication is separate from shared conversation context. Exact
per-conversation Gemini URL bindings already exist, but automatic creation of
one Gemini conversation per Claude source is not implemented. The default stays
the existing Gemini conversation; never promise context isolation from it.

The browser service is loopback-only, with Host checks, but has no authentication
against other local processes. Use it only on this trusted single-user machine.
Do not expose the port. Stop with
`launchctl bootout gui/$(id -u)/io.ahpxna.agent-bridge.browser`; remove only the
`gemini-browser` MCP entries if uninstalling. Keep the dedicated profile private;
its normal browser storage contains the user's login session.

Sources: [Microsoft Playwright MCP](https://github.com/microsoft/playwright-mcp)
(shared HTTP context and persistent profile),
[Claude Code browser support](https://code.claude.com/docs/en/desktop#browse-external-sites).

## Security / maintenance scope

The registry listens on loopback and rejects cross-site Origin/Host requests for
HTTP and WebSockets. The registry is not authenticated against other local OS
processes, and `global` is a routing namespace, not a confidentiality boundary.
Do not expose port 4999 to the network or use it on an untrusted shared machine.
The code uses argv spawning instead of executing peer text through a shell.
Task envelopes are files to avoid argv size limits. Local SQLite/files persist
until explicitly cleaned; logs currently have no automatic rotation.

Known compatibility surface: Claude child session environment, Codex import
history format and app-server JSON-RPC, `codex queue`, Chrome/Gemini UI and quotas.
A crash-safe queue improves recovery but cannot guarantee unattended 24/7 work.
Dependencies were updated within their existing compatible ranges; production
`pnpm audit` reported zero advisories at validation time, not a full security audit.

## Stop / restore

```sh
launchctl bootout gui/$(id -u)/io.ahpxna.agent-bridge.relay
launchctl bootout gui/$(id -u)/io.ahpxna.agent-bridge.registry
```

To keep them stopped after login, move the two matching plists out of
`~/Library/LaunchAgents` into the runtime backup folder. Remove only this MCP entry
with `claude mcp remove --scope user open-agent-bridge` and
`codex mcp remove open-agent-bridge`, or merge the saved backup entries without
overwriting unrelated later config edits. Remove only hooks whose command ends with this checkout's
`scripts/record-claude-session.py` from `~/.claude/settings.json`; preserve all
unrelated hooks. Keep runtime databases to resume routes.
