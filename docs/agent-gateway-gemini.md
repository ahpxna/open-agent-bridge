# Native Gemini answers through the agent gateway

The local OpenAI-compatible gateway accepts plain `gemini` for background text
requests, always using Argon in the app. `gemini:<suffix>` and `gemini-*` return
400; callers cannot select another Gemini model. It enqueues answer-only jobs into the existing native
relay; it does not invoke a Gemini CLI, create chats or use a browser.

Configure an **existing, active native Task binding** first using the established
`gemini-web native-config` workflow. The gateway's title and canonical folder must
exactly match that binding; the bound account is reused. Select the same SQLite
state file as the native relay:

```sh
oab agent-gateway \
  --gemini-chat 'Exact existing chat title' \
  --gemini-folder /absolute/path/to/bound/folder \
  --gemini-state "$HOME/AgentBridge/runtime/gemini-web.sqlite" \
  --token-file /absolute/path/to/existing/token
```

`--gemini-identity` defaults to `global`. `--gemini-state` defaults to
`~/AgentBridge/runtime/gemini-web.sqlite`. The token file is only read; keep its
permissions at `0600`. The gateway listens on `127.0.0.1:4997` by default. Enabling
these options does not start or restart the relay or bind a new chat.

Both chat options enable the model in `/v1/models`. Requests return 503 with code
`gemini_unavailable` if configuration/binding is missing, the native driver relay
is inactive, or an account-wide Gemini cooldown is active. A blocked job returns
503, or 429 when its reason reports quota exhaustion. The request deadline is
15 minutes; expiry returns 504 and cancels queued work or blocks submitted work,
revoking its worker capability. A stopped/expired job cannot later be marked done.

The relay retains its existing idle gate, user holds, shared lease, exact chat
checks and protection for busy chats and unsent drafts. Answer jobs require
whole-text Accessibility input. They never wake a fallback CLI/controller.

Gemini reads the capability-scoped request with `argon_worker_context` and returns
`argon_worker_complete(summary=..., files=[], sources=[...])`. Source URLs must be
HTTP(S) and must not contain credentials. Text answers append a `Sources:` list
when URLs are supplied. JSON mode keeps the answer as JSON; Gemini is instructed
to put citations within the caller's requested schema. File reads and proposed
file changes are rejected. Answer jobs create no objective plan, `argon_change`
record, review requirement or coordinator notification.

Prompt/answer text lives in the local queue and the selected Gemini chat; it is
not included in gateway logs or oversight notifications. Use an appropriate
existing chat for these requests. Usage counts are character-based estimates.
Synthetic tests exercise the HTTP handler in memory, the worker MCP and fake
native delivery without spending model quota or opening the Gemini app.
