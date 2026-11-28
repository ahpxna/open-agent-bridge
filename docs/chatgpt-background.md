# Background ChatGPT provider (macOS / Linux)

The provider reuses AppOS's page driver, pinned to 40274a1dfea245477e200c1c2fa1f7d68eaba96b, blob 8ca2a01ce2bc434d94f670e7417ff857e6bf9133. The active worker uses its UI selectors, page-state reading, and model/effort enforcement, but replaces the unsafe send/retry path with an exact marker and a SQLite send fence. The Linux Electron launcher is NOT copied onto macOS.

Normal start/doctor/turn use Playwright Chromium with headless=true and a dedicated profile under ~/.open-agent-bridge/chatgpt. They never use a global mouse, clipboard, AppleScript, Accessibility, or the user's regular Chrome profile. The only headed action is an explicit login command. No automatic fallback to a visible window, alternate account, or lower model.

Setup (from checkout, macOS Python 3.10+ and existing Node 22+/pnpm):
    python3 -m venv ~/.open-agent-bridge/chatgpt-venv
    ~/.open-agent-bridge/chatgpt-venv/bin/python -m pip install -r drivers/chatgpt/requirements.txt
    ~/.open-agent-bridge/chatgpt-venv/bin/python -m playwright install chromium
    pnpm install --frozen-lockfile
    pnpm run build

Keep an existing local registry running. In the SAME project, registry URL and identity for each command:
    node dist/cli/index.js chatgpt login --project "$PWD" --identity private
    node dist/cli/index.js chatgpt doctor --project "$PWD" --identity private
    node dist/cli/index.js chatgpt start --project "$PWD" --identity private

Sign in manually in the dedicated browser then press Enter at the login prompt. Stop the provider before login. Send an explicitly targeted chat/task_request with expectsResponse=true to the printed client-chatgpt ID, using the matching registry identity. No broadcast or fire-and-forget requests are consumed. The registry must be trusted and local. No OpenAI API key is used; respect account access, usage limits, and site terms. No CAPTCHA bypass.

The worker stores one URL per Bridge conversation, a durable message fingerprint and send fence, and completed replies in SQLite. An uncertain first send with no saved URL, or a marker mismatch, requires manual reconciliation; never erase a pending turn to blindly retry. Known saved turns can be recovered; the Bridge posts replies with stable message IDs using the existing registry dedupe contract. Graceful shutdown waits for an in-flight reply; a forced kill may leave an uncertain turn. Login, challenge, quota and UI selector failures are reported, not bypassed.

Limitations: native macOS ChatGPT Desktop transport is not implemented; ordinary text channel requests only, no arbitrary peer-controlled file attachments, and explicit GitHub/Web Search tool activation is intentionally blocked until the real UI picker is verified. Model/effort labels must be available in the account or the worker fails closed. This is a review candidate, not a verified live macOS session. To verify: run pnpm test, pnpm build, and python -m unittest discover -s drivers/chatgpt -p 'test_*.py'; then manually run login/doctor/start and send two harmless requests in one conversation and another in a second conversation. Confirm the foreground app remains unchanged and no window appears during doctor/start/turn. Repeat a message ID and verify no duplicate send. Do not test against private content without authorization.

Rollback: stop the new provider and switch back to production. No existing AppOS, Bridge registry schema, Codex or Claude paths are modified. Retain the private profile and SQLite ledger unless explicitly deleting them.

Recovery: stop the provider, then run `node dist/cli/index.js chatgpt recover --project "$PWD" --identity private --message-id ID --url https://chatgpt.com/c/ID`. The worker verifies the exact saved user-message marker before binding and collecting; restart the provider to deliver the cached response. A provider-wide OS file lease prevents competing Bridge daemons; it releases on parent exit. Login/recover require the provider to be stopped.

The macOS CI job uses a real headless Chromium with a fully intercepted synthetic page; it checks DOM submission, exact conversation binding, durable cached replay and no duplicate send. It does not contact the real ChatGPT service or test real account authentication. Run locally with `OAB_TEST_REAL_BROWSER=1 python -m unittest discover -s drivers/chatgpt -p 'test_*.py'` using the installed virtual environment.
