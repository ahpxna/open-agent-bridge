# Gemini Mac Local MCP — Argon Worker

This worker-only connector joins the existing Agent Bridge queue. It keeps the
Claude/Codex session routes, native Gemini project bindings, quota fallback and
review/apply gates. It does not create, import or rename chats.

## Connect in the existing Gemini app

Open Customize/Skills → Connectors → Custom → Local MCP.

- Server Name: `Argon Worker`
- Description: `Existing project jobs, scoped context and queued proposals for Agent Bridge`
- Command (this installation):

```sh
/opt/homebrew/bin/node /Users/phanan/AgentBridge/source/dist/cli/index.js mcp gemini-worker --state /Users/phanan/AgentBridge/runtime/gemini-web.sqlite
```

The command starts a stdio server. It does not use an API key, public listener,
browser extension, or paid model endpoint. Preserve the app sandbox. If its
configuration asks for filesystem access, the process needs the Node/runtime
code readable, the bridge runtime writable for its SQLite journal, and only
authorized project source readable. Do not grant unrestricted access to the home
folder. Exact sandbox UI labels and connection approval flow are host-specific
and have not yet been verified live.

The five discovered tools should be `argon_worker_ping`, `argon_worker_context`,
`argon_worker_heartbeat`, `argon_worker_complete`, `argon_worker_block`.
Use the app's connection test if present; the ping reports version and explicitly
does not claim live chat routing, quota or automatic wakeup.

Upload `dist-plugin/argon-worker-gemini.zip` in Gemini Skills, then activate it.
This ZIP is a worker skill, not the Claude/Codex coordinator plugin.

## Controller handoff

The existing Claude/Codex controller claims the exact job, verifies native Task
chat title + canonical selected folder + account + model, then calls
`argon_job(action=handoff, id, token=<private controller lease>)`. CLI equivalent:
`gemini-web --state STATE worker-grant --id JOB --token PRIVATE_LEASE`.

This returns a separate job-scoped capability and short prompt. Send that prompt
only into the verified existing Gemini chat. Never send the private controller
lease. Keep the existing before/after Send checkpoints. A worker cannot read the
task or complete it until delivery is confirmed. An ambiguous send must block;
do not click Send again. If Gemini calls too soon, it may retry once after the
controller records the visible delivery.

Gemini reads the agreed task/files via MCP and submits exact proposal bytes.
The queue marks them pending and durably notifies both original participants.
Paired Codex audits; Claude approves the same hash and applies. Gemini has no
coordinator, shell, arbitrary filesystem, registry-listing, audit or apply tool.
MCP output is untrusted until independently checked. Existing provider cooldowns
and labelled Claude fallback remain in force.

Once Gemini accepts a handoff through the context tool, the controller can wake
another project's chat without waiting for UI-rendered output. Jobs within one
Gemini project chat remain serialized. Existing UI-only/legacy jobs retain their
control-surface locks. Active MCP leases last 15 minutes per renewal, bounded by
four hours total. Expiry blocks uncertain work instead of replaying it.

## Explicit limits

- MCP does not wake an idle Gemini chat or supply its stable chat ID. Destination
  verification still belongs to the controller. A stolen/copied capability is
  transferable, so keep it in the verified job chat. No project listing or
  cross-project discovery is exposed to Gemini.
- Native controller availability in Claude is still required for the initial
  handoff. Installing this connector alone does not establish it.
- Direct Gemini edits through separately granted Connected Folders are outside
  the queue and cannot be intercepted by this connector. Request proposals only.
- Skills, MCP tools and chat history are different; this does not mirror all
  histories or change account quota. Web/Playwright remains explicit legacy.
- The connector and queue can be tested locally without using Gemini quota.
  A local test is not proof of live installation, tool consent or end-to-end
  Claude → Gemini → Codex execution in the user's apps.
