# Structured diagnostic events

AgentBridge appends JSON Lines to `~/AgentBridge/runtime/logs/events.jsonl`.
Gateway, native relay and MCP job processes use the same writer. A process must
be restarted to load this instrumentation; it does not backfill older activity.

Every row has `ts` (UTC ISO 8601), `system` (`agentbridge`), `component`, `pid`,
`request_id`, `application_id`, `step`, `event`, `outcome` (`ok`, `error`, `wait`,
`skip`), `error_code`, `message`, and `duration_ms`. Unknown IDs, codes and durations
are null. Durations use milliseconds. Start events have duration zero; end events
measure the operation. Job state changes and availability notifications are point
events with duration zero.

The gateway accepts `X-JobOS-Request-Id` and echoes it in the response header. If
absent or invalid, it generates a UUID. IDs accept 1–128 ASCII letters, digits,
underscore, dot, colon or hyphen, starting with a letter, digit or underscore.
Optional `X-JobOS-Application-Id` (or the JSON body's `application_id`) identifies
the application. Gateway Gemini jobs preserve both IDs in message metadata for
the separate relay process. Safe integer application IDs are normalized to strings.
Other Argon work falls back to its message ID.
Outgoing job replies and acknowledgements use the originating job's IDs when
available. Account-wide worker events outside a request have null IDs.

Find one request across processes (also search retained rotations):

```sh
jq -c 'select(.request_id == "your-request-id")' ~/AgentBridge/runtime/logs/events.jsonl*
jq -c 'select(.outcome == "error")' ~/AgentBridge/runtime/logs/events.jsonl
```

Read `gateway/received`, `gateway/<agent>.limiter` (`queue_enter`, `queue_wait`),
`runner.<agent>/run`, then the driver's `open`, `temporary`, `text`, `send`,
`send_or_confirm`, `read`, menu/focus operations, and `gateway/end`. Driver
operations describe Accessibility commands; their success alone does not prove
the model answered. Runner and gateway end events record the final result.
ChatGPT screen recognition failures add `ui_check` with the named UI phase.
Gemini delivery adds its semantic state (`submitted`, `waiting`, `blocked`, etc.).
`argon_job/state_change` covers queue, lease, submit and terminal transitions.
Transaction transitions emit after commit; rollback drops their events. Relay
`deliver` and `ack` errors identify delivery failures; `poll` records service
start/outage/recovery. `worker.<provider>/availability` records observed outages
and recovery. No polling success event is emitted every tick.

The default limit is 5 MiB per file with three backups (`.1` newest to `.3`
oldest). `OAB_EVENT_LOG_PATH`, `OAB_EVENT_LOG_MAX_BYTES` and
`OAB_EVENT_LOG_BACKUPS` override these settings for all processes that inherit
them. Rotation uses a short cross-process lock; a busy/failed rotation may
temporarily exceed the limit. Appends open the current path each time, allowing
other processes to rotate it. File mode is 0600, new directories 0700. This is
best-effort diagnostics: filesystem or logger failures never fail a request.

Call sites emit fixed diagnostic messages, never prompts, model answers, raw
errors, screen contents, credentials, auth files or chat/session URLs. The writer
also masks URLs, credential assignments and common token formats, removes control
characters and truncates messages to 500 characters. Correlation IDs are validated
before writing. Existing stderr and operational databases retain their existing
behavior; treat their access separately from this sanitized trail.

## Survey before this change

The gateway's launchd stderr contained lines like
`[agent-gateway] request failed status=503 code=chatgpt_unavailable` and success
durations/token counts. The ChatGPT driver sometimes named a failed UI step.
Relay stderr contained message IDs and errors such as `Message ID collision`.
Neither stream consistently supplied timestamps or a shared request ID. Gateway
and relay stdout files were empty. SQLite retained job, lease, result, audit and
worker-availability records, but matching these to an HTTP request and its UI
phase required manual correlation. Those records were useful individually;
they did not provide a quick end-to-end error trail.
