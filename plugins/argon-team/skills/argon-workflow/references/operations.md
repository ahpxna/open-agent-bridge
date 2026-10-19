# Operations

Native tools: `argon_availability`, `argon_project`, `argon_plan`, `argon_submit`, `argon_jobs`,
`argon_job`, `argon_change`. Tool names may have a host-specific prefix.
The global local MCP runtime is shared by both hosts; the plugin supplies the
workflow and Claude startup reminder, avoiding duplicate MCP registrations.

Runtime: ~/AgentBridge/runtime. Source: ~/AgentBridge/source.
`gemini-web.sqlite.native.sqlite` stores native routes, objectives, proposals and
notification outbox; the existing queue and route databases retain old sessions.
`native-routes.json` is the reviewed nine-project configuration. CLI
`gemini-web --state PATH native-status` reports bindings without opening an app.

Reload the existing MCP connection if native tools are absent; no new chat is
needed. Source updates do not hot-reload an already-running MCP process.
Both hosts need their own approved native Gemini app control tool. Installing this
plugin cannot confer that permission or guarantee Claude has a native controller.

Native queue is primary. `legacyWeb=true` explicitly selects the old web path;
never use it to evade native login, quota or permission restrictions.
The old shared Playwright MCP remains at http://127.0.0.1:4998/mcp with its existing
profile. Do not close/reset it as routine cleanup.

An interrupted send/apply is held for manual inspection. Do not cancel another
chat's active job or clear global state to unblock yours. Notifications are durable
and idempotent, but delivery is not proof the recipient read/confirmed the objective.
Only role-bound confirmation/audit records establish those transitions.

Availability stores actual provider outages and bounded cooldowns. Gemini outage
permits `argon_change stage_local`; Codex outage permits labelled Claude self-review.
Claude startup and each-prompt hooks inject the policy without calling a model.

Gemini Local MCP setup: ~/AgentBridge/source/docs/gemini-local-mcp.md.
The Gemini worker skill is dist-plugin/argon-worker-gemini.zip. Keep it separate
from the coordinator skill to avoid recursive delegation. The local connector
provides scoped context/result transport, not automatic native chat wakeup.
