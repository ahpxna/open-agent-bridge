# Native Gemini Task worker

When `argon_project` reports `nativeDelivery.by = "relay"`, none of this applies to a
chat: the bridge relay (ArgonGeminiDriver) selects the exact chat, verifies title,
folder chip and Argon, types the job-scoped handoff and confirms it. Do not claim.

Use only the exact job named by the wakeup. Claim via `argon_job(action=claim)`;
keep its token local. A shared lease serializes UI operations. Do not touch another
worker's job, interrupt a running user generation or overwrite a user draft.

For `message.meta.nativePlanId`, use the existing Gemini desktop app through the
host's approved native Computer Use tool. The pinned `message.meta.nativeRoute`
contains the exact title, canonical folder and signed-in account. Inspect fresh UI,
select only one exact matching existing chat and verify its selected folder/account,
Task mode and Argon. Duplicate or renamed chats block. A missing chat blocks until the
bridge controller creates a replacement under the chat policy; a worker never creates chats.
Reuse its existing project context. Add only the authorized task delta/bundle.
A source folder already granted to Gemini is not authority to apply this proposal.
Tell Gemini to return analysis/diff, not edit, commit or deploy.

Before Send record `argon_job(action=checkpoint, phase=submitting, token, id,
observedTitle, observedFolder, observedAccount, observedMode="Task",
observedModel="Argon", observedThinking="high"|"not-exposed")`.
Use `not-exposed` only when the native Task UI genuinely has no thinking-level
selector; do not relabel this as verified High. Low/Medium are not accepted.
Send the exact stored prompt once with `[OAB job ID]`. After it is visibly posted,
checkpoint `submitted` with the same observations. Uncertain submission must block;
never click Send again merely because the tool timed out.

When the Gemini Argon Worker Local MCP is connected, call
`argon_job(action=handoff, id, token=<private controller lease>)` after claiming.
Send its returned `prompt` with the job-scoped `capability` into the verified chat;
NEVER send the private controller lease. Keep both delivery checkpoints above.
Gemini calls `argon_worker_context` (paged under the app's 32 KB tool-result cut;
it follows `next.cursor`), then returns its proposal directly with
`argon_worker_complete` (whole `files`, or exact-text `edits` for large files). A
block can carry Gemini's unsubmitted work in `details`; read it with
`argon_job(action="result", id)`. Follow queue status; do not scrape the rendered answer
or call complete a second time. If no MCP is connected, retain the existing
UI result path. MCP does not wake a chat or attest its stable native ID.

For the UI result path, capture only the completed answer for this job; `complete` stores it in the
pending change queue and notifies Claude and Codex. It does not apply code.
If native tools, permissions, login, quota or UI are unavailable, use `block` with
one concrete reason. Do not bypass or silently switch to web. On a worker wakeup,
never submit another Argon job or start a review loop.

For jobs without nativePlanId, read [legacy-web-worker.md](legacy-web-worker.md)
only when an explicit legacy web job is being handled. Keep its URL/profile and
High setting. The existing web/MCP transport remains available as legacy.

On observed quota exhaustion, block the exact leased job once and record
`argon_availability` with the visible reset time. Claude continues locally using
`stage_local`; if Codex also lacks quota, use labelled Claude self-review.
Never fabricate a successful worker result merely to release a lease.
