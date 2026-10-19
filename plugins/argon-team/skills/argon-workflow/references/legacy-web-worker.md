# Shared Gemini worker protocol

Use only the approved `gemini-browser` MCP. Every worker shares one persistent
Google login. Never start a browser per source chat or close/reset the shared
context. The global job lease serializes browser actions across tabs/projects.

1. Claim only the exact job using `argon_job(action=claim, id=...)`. If idle, do
   not touch the browser. A lease token is a local capability, never prompt content.
2. Inspect the current browser. Verify the job's Google account and exact
   `chatUrl`, Argon model, and High/Cao thinking. Select High if necessary and
   re-observe. Preserve a user's draft and any active generation. Never substitute
   a model/account or send with an unverified mode.
3. If `job.message.meta.contextBundle` exists, read its local manifest. Check the
   archive hash and selected paths; verify it belongs to this task and contains
   no unrelated context, credentials or private personal data. The user has
   authorized relevant project code to be provided as context for delegated
   tasks. This is not permission for secrets or unrelated files. Use the
   prepared filtered folder with Gemini's `Nhập mã` → `Tải thư mục lên`, or the
   ZIP with `Tải tệp lên` if supported by the current UI. Use approved upload
   tools and confirm that the attachment finishes processing. Do not upload the
   original whole project folder. If ZIP/import fails, send selected supported
   files or a readable text bundle with the same scope; do not silently drop the
   context. Ask Gemini to identify received files and cite concrete symbols.
4. Before Send, `argon_job(action=checkpoint, phase=submitting, token=...,
   observedUrl=..., observedModel=Argon, observedThinking=high)`. Send only the
   task prompt plus `[OAB job ID]`. Then confirm the exact prompt visibly appears
   and checkpoint `phase=submitted`. No second click when delivery is uncertain.
5. Wait for the matching answer to finish, observing only relevant UI. Capture
   the answer and call `argon_job(action=complete, token=..., text=...)`. This is
   completion of generation, not review acceptance. Stop touching the browser.
6. Review in the parent task: inspect cited source/code, compare the result with
   requirements and the exact context manifest, validate calculations and
   assumptions, and run appropriate tests/type checks for code changes. Apply
   diffs only after review. Do not trust claims that Gemini ran local tests.
   Record `argon_job(action=audit, verdict=accepted|needs_changes, evidence=[...])`
   with actual checks/results and limitations. Evidence is a review log, not an
   independent proof; never fabricate it. Claude uses the paired Astra for a
   consequential review; a standalone Astra chat can review directly. If Astra
   reviews via a paired chat, return its evidence to the source owner to record
   against the owner's job. Missing required review stays pending.

On login, CAPTCHA, quota, approval, account mismatch, stale context, ambiguous
submission, or changed UI, call `argon_job(action=block, token=..., text=reason)`
and report the concrete blocker. Do not bypass the restriction or resend. Resolve
blocked jobs only after inspecting the original chat via the runtime WORKER.md
recovery commands. Native Agent/subagent tools remain disabled unless `fetch`.
