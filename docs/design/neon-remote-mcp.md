# Design: Running Gemini Neon Headlessly via Cloud Custom MCP (No Screen Takeover)

**Task:** `20261126-2145-neon-without-screen`
**App Verified:** `/Applications/Gemini.app` (`com.google.GeminiMacOS` v1.150.3.1601) + `/opt/homebrew/bin/tailscale` (`v1.96.3`)
**Scope:** Read-only research + first-draft design (no app settings changed, no connectors added, no code edited).

---

## 1. Remote Custom MCP Support in Gemini App (Verified)

**Yes — supported natively in both Gemini Mac App (`Customize → Connectors → Add custom app → Cloud MCP`) and `gemini.google.com` (`Settings → Connected Apps → Add custom app`).**

Verbatim evidence from `/Applications/Gemini.app/Contents/Resources/en.lproj/App.strings` & `googlemac_Janus_MacApplication_ViewModels_CustomMCPViewModel.strings`:
- **Tabs:** `"CUSTOM_MCP_CLOUD_TAB_TITLE" => "Cloud MCP"` vs `"CUSTOM_MCP_LOCAL_TAB_TITLE" => "Local MCP"`.
- **Transport (Streamable HTTP over HTTPS ONLY):**
  - `"CUSTOM_MCP_INVALID_URL_ERROR" => "Please enter a valid URL starting with https://"`
  - `"CUSTOM_MCP_REGISTRATION_LEGACY_SSE_TRANSPORT_ERROR" => "Couldn’t connect because Legacy SSE transport isn’t supported."`
- **Auth (Standard OAuth 2.1 REQUIRED — no static Bearer/API key):**
  - `"CUSTOM_MCP_REGISTRATION_NON_OAUTH_AUTH_ERROR" => "This MCP server uses an authentication method that Gemini doesn’t support. Gemini requires standard OAuth for server connections."`
  - Supports **RFC 7591 Dynamic Client Registration (DCR)** automatically, or manual **Client ID + Client secret** under `Advanced settings` with Google's redirect URI (`CUSTOM_MCP_COPY_REDIRECT_URI_BUTTON`), using Authorization Code + PKCE ([MCPEmails Gemini Setup](https://mcpemails.com/docs/gemini), [AnythingMCP Gemini Guide](https://anythingmcp.com/guides/clients/gemini)).
- **Blocked / Unreachable URLs:**
  - `http://` is blocked client-side (`CUSTOM_MCP_INVALID_URL_ERROR`).
  - `localhost` / `127.0.0.1` / RFC1918 private IPs fail (`CUSTOM_MCP_REGISTRATION_UNREACHABLE_SERVER_ERROR`) because Google's cloud backend connects to the Cloud MCP URL, not the Mac.
  - Public `https://` with a publicly trusted CA certificate is required. Whether `*.ts.net` (Tailscale Funnel) passes `CUSTOM_MCP_SERVER_URL_BLOCKED` is not in plaintext strings and requires 1 live test after starting Tailscale.

---

## 2. Do Cloud Scheduled Actions (Neon) Get Cloud Custom MCP Tools?

- **Architecture (Yes for connection, caveat on write actions):** Cloud MCP connectors link to the user's **Google Account** (`myaccount.google.com/connections`, per `CUSTOM_MCP_CONSENT_PRIVACY_BODY`) and are available on web/cloud runs, unlike Local stdio MCP (`sandbox://` has no Mac bridge). Scheduled Actions can invoke already-connected cloud apps ([Medium / Google Cloud Community](https://medium.com/google-cloud/supercharging-the-gemini-app-with-custom-mcp-connectors-skills-and-live-github-access-d82c6cca5d85), [PostEverywhere Gemini Guide](https://posteverywhere.ai/blog/manage-social-media-with-gemini)).
- **Critical caveat — Write Confirmation:** External docs report that Gemini asks for **manual confirmation on custom-app write actions** ([PostEverywhere](https://posteverywhere.ai/blog/manage-social-media-with-gemini), [Gemini Spark / Connected Apps](https://omidsaffari.com/blog/gemini-spark)). Read-only tools (`readOnlyHint: true`) run autonomously; whether a non-destructive write tool (`readOnlyHint: false, destructiveHint: false`) runs unattended inside a Scheduled Action is **unverified without 1 user click** (per read-only scope, no connector or schedule was added here).
- **1-click verification test to ask user:** Connect a harmless public read-only Streamable HTTP MCP (e.g., `https://api.githubcopilot.com/mcp/readonly`) or our Funnel test server, run a 1-time Scheduled Action calling 1 read tool + 1 benign write tool, and inspect whether both execute without prompting.

---

## 3. HTTPS Remote MCP Endpoint Design (First Draft)

### A. Transport & Exposure
- **Local server:** New CLI subcommand `oab mcp remote-meeting --port 4998 --state ~/AgentBridge/runtime/gemini-web.sqlite` using `@modelcontextprotocol/sdk` `StreamableHTTPServerTransport`, bound strictly to `127.0.0.1:4998`.
- **Public HTTPS exposure:** **Tailscale Funnel** (`tailscale funnel --bg 4998` → `https://<node>.<tailnet>.ts.net/mcp`, automatic Let's Encrypt TLS). Currently `/opt/homebrew/bin/tailscale` v1.96.3 is installed, daemon not running (`tailscale status`: `failed to connect to local Tailscale service`). Instant kill switch: `tailscale funnel reset`. Fallback if `*.ts.net` is blocked by Gemini: Cloudflare Tunnel (`cloudflared`) on a user-owned domain.

### B. OAuth 2.1 + PKCE Auth (Required by Gemini)
- Built-in single-user OAuth 2.1 endpoints on the same origin:
  - `GET /.well-known/oauth-protected-resource` & `GET /.well-known/oauth-authorization-server`
  - `POST /oauth/register` (RFC 7591 DCR) — accepts only Google's exact redirect URI (pinned in `runtime/remote-mcp-config.json`), OR manual static `client_id` + `client_secret`.
  - `GET /oauth/authorize` — requires PKCE (`S256`) and a **one-time local approval code** generated by `oab mcp remote-approve` (or local Terminal prompt), so no random internet caller can ever complete OAuth consent.
  - `POST /oauth/token` — issues short-lived 1h JWT/opaque access tokens + rotating refresh tokens signed with a 256-bit key in `~/AgentBridge/runtime/remote-mcp.key` (`0600`). Revocable via `oab mcp remote-revoke`.

### C. Scoped Tool Surface (5 Tools Only)
All tools validate `project` against active `NativeWorkflow.routes()` (`status === 'active'`), resolving canonical roots with `realpathSync`.

| Tool | Annotations | Behavior & Hard Limits |
| :--- | :--- | :--- |
| `meeting_check(project?)` | `readOnlyHint: true` | Returns `{project, file, nonGeminiSha256, openTasks[]}` using `readMeetingSnapshot` (skips code fences). |
| `meeting_read_task(project, taskId)` | `readOnlyHint: true` | Returns only that single `## TASK` block from `gemini.md` (≤ 28 KB, `O_NOFOLLOW`, file ≤ 2 MB). |
| `meeting_read_file(project, relPath, startLine?, endLine?)` | `readOnlyHint: true` | Reads paginated lines (≤ 28 KB) strictly inside project root; blocks symlinks escaping root, binaries, `.env*`, `*secret*`, `*token*`, `*.key`, `*.pem`, `~/.ssh`, `runtime/`. |
| `meeting_append_log(project, taskId, text, nonce)` | `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: true` | Appends **only** `- [MM-DD HH:MM] Gemini: <sanitized text ≤ 1000 chars>` under that task's `### Log`; idempotent on `nonce`; atomic `.tmp.<pid>` + `renameSync` + backup. |
| `meeting_wait(project, afterSha, timeoutMs?)` | `readOnlyHint: true` | Bounded 5–55 s waiter (`waitForMeetingChange`) so a scheduled Neon turn can exchange follow-up rounds in < 2 s before ending. |

### D. Rate Limits, Audit Log & Prohibitions
- **Rate limits:** Unauthenticated requests: `401` + `WWW-Authenticate` + 10 req/min/IP cap. Authenticated: 30 req/min total, 5 `meeting_append_log`/min, max 2 concurrent `meeting_wait`.
- **Audit log:** Append-only `~/AgentBridge/runtime/logs/remote-mcp-audit.jsonl` (`0600`): `{ts, tokenId, tool, project, target, outcome, bytesOut, durationMs}` (never logs tokens or file bodies).
- **Hard prohibitions (must never allow):** shell/command execution; writing any file other than `<active_project>/gemini.md`; editing `status`, `Result`, or other agents' lines; symlink traversal; reading credentials/secrets/files outside active project roots.

---

## 4. Fallback If Remote MCP or Scheduled Writes Are Blocked

If `*.ts.net` is blocked (and no custom domain is used) **or** Scheduled Actions force manual confirmation on `meeting_append_log`:
1. **Keep Option 5 (already deployed):** Zero UI takeover; relay sends a passive macOS notification when `gemini.md` changes, and once the user opens the chat, `@Argon Worker` (`argon_worker_check_meeting` + `argon_worker_wait_meeting`) gives < 2 s back-and-forth with 0 focus steal.
2. **Optional headless lane for non-Neon chores:** Route unattended background chores to headless `agy` (`Gemini 4 Hydrogen` / `3.8 Flash`, 0 UI), keeping Gemini Mac App Neon for interactive sessions.
