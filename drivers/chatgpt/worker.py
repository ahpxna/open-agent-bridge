"""Background ChatGPT Web worker. No desktop automation or personal Chrome profile."""
from __future__ import annotations

import argparse
import contextlib
from concurrent.futures import ThreadPoolExecutor
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import socket
import sqlite3
import subprocess
import sys
import threading
import time
from urllib.parse import urlsplit
from urllib.request import urlopen

import page_driver as driver
import tool_selection

ROOT = Path.home() / ".open-agent-bridge" / "chatgpt"
TARGET = "bridge-owned-page"
MAX_THREAD_TURNS = 40
BIND_URL_WAIT_SECONDS = 600
SIDEBAR_SCAN_LIMIT = 5
#: Page and menu hiccups before a send (common with several busy tabs) get a fresh tab.
PRE_SEND_RETRYABLE = frozenset({
    "page_not_ready", "page_unreadable", "page_goto_timeout", "composer_missing", "model_menu_closed",
    "model_not_confirmed", "effort_not_confirmed", "composer_write_unverified", "composer_content_mismatch",
    "send_not_ready", "chat_not_idle", "wrong_target", "tool_selection_unconfirmed"})
PRE_SEND_ATTEMPTS = 3
#: Failures of the ChatGPT page or account, not of one request.
PAGE_FAILURES = PRE_SEND_RETRYABLE - {"wrong_target", "tool_selection_unconfirmed"} | {
    "new_chat_not_empty", "send_uncertain", "chat_reply_error", "no_verified_reply",
    "usage_cap", "temporary_limit", "temporary_only"}
REPEAT_LIMIT = 3
REPEAT_COOLDOWN_SECONDS = 15 * 60
COMPOSER_ATTEMPTS = 3
SEND_PACE_SECONDS = max(0.0, float(os.getenv("OAB_CHATGPT_SEND_PACE_SECONDS", "1.5")))
CLOSE_TAB_AFTER_SEND = os.getenv("OAB_CHATGPT_CLOSE_TAB_AFTER_SEND", "0").strip().lower() in {"1", "true", "yes", "on"}
REOPEN_POLL_SECONDS = max(5.0, float(os.getenv("OAB_CHATGPT_REOPEN_POLL_SECONDS", "12.0")))
AUTH_FAILURES = frozenset({"login_required", "challenge"})

SIDEBAR_LINKS_FN = r"""() => {
  const seen = new Set();
  const urls = [];
  for (const a of document.querySelectorAll('a[href*="/c/"]')) {
    const href = a.href || a.getAttribute('href') || '';
    if (!href) continue;
    try {
      const full = new URL(href, location.origin).href;
      if (seen.has(full)) continue;
      seen.add(full);
      urls.push(full);
      if (urls.length >= %d) break;
    } catch {}
  }
  return urls;
}"""

class Blocked(RuntimeError):
    def __init__(self, kind):
        super().__init__(kind)
        self.kind = kind

def failure_kind(exc):
    if getattr(exc, "kind", None):
        return exc.kind
    # Playwright's class is often just "Error". Expose an operation and known
    # cause, never raw exception text (which can contain prompts or private URLs).
    if type(exc).__module__.startswith("playwright."):
        text = str(exc)
        operation = re.match(r"([A-Za-z]+\.[A-Za-z_]+):", text)
        prefix = re.sub(r"(?<!^)(?=[A-Z])", "_", operation[1].replace(".", "_")) if operation else "playwright"
        code = re.search(r"\bnet::(ERR_[A-Z_]+)\b", text)
        cause = code[1] if code else ("target_closed" if "closed" in text.lower()
                                    else "timeout" if "timeout" in text.lower() else type(exc).__name__)
        return (prefix + "_" + cause).lower()
    return type(exc).__name__

def digest(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True,
                                      separators=(",", ":")).encode()).hexdigest()

TOOL_ALIASES = {
    "websearch": "websearch", "web search": "websearch", "web_search": "websearch",
    "@websearch": "websearch", "@web search": "websearch",
    "browser": "browser", "@browser": "browser",
    "github": "github", "@github": "github",
}

def safe_chat_url(url):
    p = urlsplit(url)
    if p.scheme != "https" or p.netloc != "chatgpt.com" or p.username or p.password:
        raise Blocked("unexpected_chat_origin")
    return driver.conversation_url(url)

def normalize_chat_url(raw):
    if not isinstance(raw, str) or not raw.strip():
        raise Blocked("invalid_conversation_url")
    s = raw.strip()
    if "://" not in s and "/" not in s:
        s = f"https://chatgpt.com/c/{s}"
    url = safe_chat_url(s)
    if not url:
        raise Blocked("invalid_conversation_url")
    return url

def parse_tool_request(request):
    req_tool = request.get("requiredTool")
    explicit = None
    if req_tool is not None and str(req_tool).strip():
        explicit = TOOL_ALIASES.get(str(req_tool).strip().lower())
        if not explicit:
            raise Blocked("unsupported_tool")
    prompt = request["prompt"]
    first, sep, rest = prompt.partition("\n")
    first_norm = first.strip().lower()
    mentioned = TOOL_ALIASES.get(first_norm) if first_norm.startswith("@") else None
    body = rest.strip() if mentioned and sep else prompt.strip()
    if mentioned and not body:
        raise Blocked("invalid_request")
    if explicit and mentioned and explicit != mentioned:
        raise Blocked("invalid_request")
    return (explicit or mentioned), body

def marker_for(request):
    return "[OAB turn " + digest([request["conversationId"], request["messageId"]]) + "]"

TOOL_CHIP_PREFIXES = ("github", "@github", "websearch", "@websearch", "web search", "@web search", "browser", "@browser")

def marker_matches(state, marker):
    lines = [ln.strip() for ln in str(state.get("lastUserHead") or "").splitlines()[:4]]
    for ln in lines:
        if ln == marker:
            return True
        if ln.endswith(marker):
            prefix = ln[:-len(marker)].strip().lower()
            if prefix in TOOL_CHIP_PREFIXES:
                return True
    return False

def validate_request(request):
    for k in ("conversationId", "messageId", "sender", "prompt"):
        if not isinstance(request.get(k), str) or not request[k].strip():
            raise Blocked("invalid_request")
    if any(len(request[k]) > 512 for k in ("conversationId", "messageId", "sender")):
        raise Blocked("invalid_request")
    if len(request["prompt"]) > driver.MAX_TYPED_CHARS - 200:
        raise Blocked("prompt_too_long")
    if request.get("chatUrl") is not None and str(request.get("chatUrl")).strip():
        normalize_chat_url(str(request["chatUrl"]))
    tool_name, _ = parse_tool_request(request)
    if tool_name and os.getenv("OAB_CHATGPT_ALLOW_TOOLS", "0").strip().lower() not in {"1", "true", "yes", "on"}:
        raise Blocked("required_tool_not_verified")

@contextlib.contextmanager
def service_lease(profile_key):
    if len(profile_key) != 64 or any(c not in "0123456789abcdef" for c in profile_key):
        raise Blocked("invalid_profile")
    ROOT.mkdir(mode=0o700, parents=True, exist_ok=True)
    root = ROOT / profile_key
    if root.is_symlink():
        raise Blocked("unsafe_profile")
    root.mkdir(mode=0o700, exist_ok=True)
    root.chmod(0o700)
    with (root / "service.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Blocked("provider_already_running") from None
        try:
            yield
        finally:
            fcntl.flock(lock, fcntl.LOCK_UN)

@contextlib.contextmanager
def locked_profile(profile_key):
    if len(profile_key) != 64 or any(c not in "0123456789abcdef" for c in profile_key):
        raise Blocked("invalid_profile")
    ROOT.mkdir(mode=0o700, parents=True, exist_ok=True)
    root = ROOT / profile_key
    if root.is_symlink():
        raise Blocked("unsafe_profile")
    root.mkdir(mode=0o700, exist_ok=True)
    root.chmod(0o700)
    with (root / "owner.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Blocked("profile_busy") from None
        try:
            yield root
        finally:
            fcntl.flock(lock, fcntl.LOCK_UN)

def open_db(root, init_schema=True):
    db = sqlite3.connect(root / "turns.sqlite", timeout=30)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA busy_timeout=30000")
    if init_schema:
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("PRAGMA synchronous=FULL")
        db.executescript("""
          CREATE TABLE IF NOT EXISTS conversations (
            id TEXT PRIMARY KEY, url TEXT NOT NULL UNIQUE);
          CREATE TABLE IF NOT EXISTS retired_chats (
            url TEXT PRIMARY KEY, conversation TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS turns (
            id TEXT PRIMARY KEY, conversation TEXT NOT NULL, fingerprint TEXT NOT NULL,
            marker TEXT NOT NULL, status TEXT NOT NULL, url TEXT, reply TEXT);
        """)
    return db

class AskPause:
    """Authentication latch; only an explicit successful login clears it."""
    def __init__(self, root=None):
        self.lock = threading.Lock()
        self.reason = None
        self.root = root
        if root and (root / "auth-pause.json").exists():
            state = json.loads((root / "auth-pause.json").read_text())
            if state.get("kind") in AUTH_FAILURES:
                self.reason = state["kind"]

    def stop(self, kind):
        with self.lock:
            if self.reason is None:
                self.reason = kind
                if self.root:
                    path = self.root / "auth-pause.json"
                    tmp = path.with_suffix(".tmp")
                    tmp.write_text(json.dumps({"kind": kind, "at": time.time()}))
                    tmp.replace(path)
            return self.reason

    def check(self):
        if self.reason:
            raise Blocked(self.reason)

    def observe(self, state):
        if state.get("challenge"):
            raise Blocked(self.stop("challenge"))
        if state.get("loggedOut"):
            raise Blocked(self.stop("login_required"))

    def send(self, page, fn):
        # Linearize dispatch with the authentication latch. A send already in
        # progress is fenced in SQLite; no new send begins after the latch.
        with self.lock:
            self.check()
            return page.evaluate(fn)


class RepeatBrake:
    """Refuses new asks for a while after the same page failure several times
    in a row, so a broken page or account is not flooded with new chats."""
    def __init__(self):
        self.lock = threading.Lock()
        self.kind, self.count, self.until = None, 0, 0.0

    def engaged(self):
        return time.monotonic() < self.until

    def record(self, result):
        kind = result.get("kind")
        with self.lock:
            if result.get("ok"):
                self.kind, self.count = None, 0
            elif kind in PAGE_FAILURES:
                self.count = self.count + 1 if kind == self.kind else 1
                self.kind = kind
                if self.count >= REPEAT_LIMIT:
                    print(f"[chatgpt] {kind} {self.count} times in a row; refusing asks for "
                          f"{REPEAT_COOLDOWN_SECONDS // 60} minutes", file=sys.stderr, flush=True)
                    self.until = time.monotonic() + REPEAT_COOLDOWN_SECONDS
                    self.kind, self.count = None, 0


class HeadlessTransport:
    """Implements the small AppOS page-driver interface, using only Playwright.
    No bring_to_front, OS keyboard, clipboard, or global mouse."""
    WHERE = "the dedicated Open Agent Bridge ChatGPT browser"
    def __init__(self, page, pause=None):
        self.page = page
        self.expected = None
        self.pause = pause

    def tabs(self):
        return [] if self.page.is_closed() or (self.pause and self.pause.reason) else [{"targetId": TARGET}]

    @staticmethod
    def _json(raw):
        return json.loads(raw)

    def navigate(self, target, url):
        if target != TARGET:
            raise Blocked("wrong_target")
        if self.pause:
            self.pause.check()
        self.expected = safe_chat_url(url)
        if url != driver.NEW_CHAT_URL and not self.expected:
            raise Blocked("invalid_conversation_url")
        self.page.goto(url, wait_until="domcontentloaded", timeout=60_000)

    def assert_target(self):
        actual = safe_chat_url(self.page.url)
        if self.expected and actual != self.expected:
            raise Blocked("conversation_mismatch")
        return actual

    def _run(self, args, *, json_output=False):
        if "--target-id" not in args or args[args.index("--target-id") + 1] != TARGET:
            raise Blocked("wrong_target")
        if self.pause:
            self.pause.check()
            # A saved chat can redirect to the sign-in page; detect that
            # before the expected-conversation guard rejects the navigation.
            location = urlsplit(self.page.url)
            if (location.hostname in {"auth.openai.com", "auth0.openai.com"}
                    or location.hostname == "chatgpt.com" and location.path.startswith("/auth/login")):
                raise Blocked(self.pause.stop("login_required"))
        command = args[0]
        if command == "evaluate":
            fn = args[args.index("--fn") + 1]
            if self.pause and fn == driver.PAGE_STATE_FN:
                # Read-only and only on the trusted origin, even if the
                # conversation redirected. Check blockers before URL matching.
                safe_chat_url(self.page.url)
                state = self.page.evaluate(fn)
                if isinstance(state, dict):
                    self.pause.observe(state)
                self.assert_target()
                return {"result": state}
            self.assert_target()
            if self.pause and fn == driver.CLICK_FN % json.dumps("send"):
                return {"result": self.pause.send(self.page, fn)}
            return {"result": self.page.evaluate(fn)}
        # No fallback to OS input, other pages, or file chooser.
        raise Blocked("unsupported_transport_command")

# Set by the thread that serves a turn: receives the answer as it grows.
progress = threading.local()

def wait_for_answer(page, marker, assistants_before=None):
    """Only accept the assistant reply after our exact last-user marker."""
    last = None
    stable_since = time.monotonic()
    no_start = time.monotonic() + driver.NO_START_SECONDS
    while True:
        state = page.state()
        page.check_blockers(state)
        if not marker_matches(state, marker):
            raise Blocked("turn_marker_mismatch")
        if state.get("error"):
            raise Blocked("chat_reply_error")
        if state.get("continueButton"):
            # Do not implicitly click retry/continue; no duplicate external effect.
            raise Blocked("continuation_required")
        url = safe_chat_url(state.get("url", ""))
        if not url:
            raise Blocked("conversation_not_saved")
        text = str(state.get("lastText") or "")
        if text != last and state.get("lastRole") == "assistant" and hasattr(progress, "report"):
            progress.report(text)
        if text != last or state.get("streaming"):
            last, stable_since = text, time.monotonic()
        # marker_matches(state, marker) above already proves our unique SHA-256 marker is the
        # newest user message, so lastRole == "assistant" proves the reply follows our turn
        # even when ChatGPT virtualizes older nodes in long reused threads.
        if (text.strip() and state.get("lastRole") == "assistant"
                and not state.get("streaming") and time.monotonic() - stable_since >= driver.STABLE_SECONDS):
            if state.get("codePartial"):
                raise Blocked("code_block_unreadable")
            return text, url
        if not state.get("streaming") and time.monotonic() > no_start:
            raise Blocked("no_verified_reply")
        time.sleep(driver.POLL_SECONDS)

def bind_conversation(db, conv, raw_url):
    if not isinstance(conv, str) or not conv.strip() or len(conv) > 512:
        raise Blocked("invalid_request")
    url = normalize_chat_url(raw_url)
    if db.execute("SELECT 1 FROM retired_chats WHERE url=?", (url,)).fetchone():
        raise Blocked("conversation_already_retired")
    existing = db.execute("SELECT url FROM conversations WHERE id=?", (conv,)).fetchone()
    if existing and existing["url"] != url:
        raise Blocked("conversation_mismatch")
    try:
        with db:
            db.execute("INSERT OR IGNORE INTO conversations VALUES (?,?)", (conv, url))
            bound = db.execute("SELECT url FROM conversations WHERE id=?", (conv,)).fetchone()
            if not bound or bound["url"] != url:
                raise Blocked("conversation_already_owned")
    except sqlite3.IntegrityError:
        raise Blocked("conversation_already_owned") from None
    return url

def bind_url(db, conv, message_id, url):
    bind_conversation(db, conv, url)
    with db:
        db.execute("UPDATE turns SET url=? WHERE id=?", (url, message_id))

def settle_from_db(db, request):
    """Settle any turn whose outcome SQLite already decides, without launching Chrome."""
    validate_request(request)
    mid, conv = request["messageId"], request["conversationId"]
    fingerprint = digest(request)
    row = db.execute("SELECT * FROM turns WHERE id=?", (mid,)).fetchone()
    if row:
        if row["fingerprint"] != fingerprint:
            return {"ok": False, "kind": "message_id_collision", "uncertain": False, "recoverable": False}
        if row["status"] == "done":
            return {"ok": True, "reply": row["reply"], "url": row["url"]}
        if row["status"] == "failed":
            return {"ok": False, "kind": "conversation_full", "uncertain": False, "recoverable": False}
        if row["status"] == "abandoned":
            return {"ok": False, "kind": "turn_abandoned", "uncertain": False, "recoverable": False}
        if row["status"] == "pending" and not row["url"]:
            return {"ok": False, "kind": "manual_reconciliation_required", "uncertain": True, "recoverable": False}
        return None
    if db.execute("SELECT 1 FROM turns WHERE conversation=? AND status='pending'", (conv,)).fetchone():
        return {"ok": False, "kind": "prior_turn_unresolved", "uncertain": False, "recoverable": False}
    return None

def find_chat_url_by_marker(transport, page, marker, limit=SIDEBAR_SCAN_LIMIT):
    """Scan up to `limit` newest sidebar chats, opening each at most once, to bind a turn by marker."""
    raw_links = page._eval(SIDEBAR_LINKS_FN % int(limit))
    if not isinstance(raw_links, list):
        return None, None
    visited = set()
    for raw in raw_links:
        if len(visited) >= limit:
            break
        try:
            cand_url = safe_chat_url(str(raw))
        except Blocked:
            continue
        if not cand_url or cand_url in visited:
            continue
        visited.add(cand_url)
        transport.navigate(TARGET, cand_url)
        cand_page = driver.ChatGPTPage(transport, TARGET)
        cand_state = cand_page.wait_loaded()
        if marker_matches(cand_state, marker):
            return cand_url, cand_page
    return None, None

def finish(db, message_id, reply, url):
    with db:
        db.execute("UPDATE turns SET status='done', reply=?, url=? WHERE id=?",
                   (reply, url, message_id))
    return {"ok": True, "reply": reply, "url": url}

def retire_chat(db, conv):
    with db:
        db.execute("INSERT INTO retired_chats SELECT url,id FROM conversations WHERE id=?", (conv,))
        db.execute("DELETE FROM conversations WHERE id=?", (conv,))

def execute_turn(db, transport, request, dispatch_lock=None, close_after_bind=False):
    try:
        return _execute_turn(db, transport, request, dispatch_lock=dispatch_lock, close_after_bind=close_after_bind)
    except Exception as exc:
        conv, mid = request.get("conversationId"), request.get("messageId")
        if getattr(exc, "kind", None) == "conversation_full" and isinstance(conv, str) and conv.startswith("gpt-"):
            prior = db.execute("SELECT status FROM turns WHERE id=?", (mid,)).fetchone()
            if prior and prior["status"] == "failed":
                raise
            with db:
                saved = db.execute("SELECT url FROM conversations WHERE id=?", (conv,)).fetchone()
                db.execute("INSERT OR IGNORE INTO turns VALUES (?,?,?,?,?,?,NULL)",
                           (mid, conv, digest(request), marker_for(request), "failed", saved["url"] if saved else None))
                db.execute("UPDATE turns SET status='failed' WHERE id=? AND status='pending'", (mid,))
                retire_chat(db, conv)
        raise

def inspect_turn(db, request):
    mid, conv = request["messageId"], request["conversationId"]
    row = db.execute("SELECT * FROM turns WHERE id=?", (mid,)).fetchone()
    if row:
        if row["fingerprint"] != digest(request):
            raise Blocked("message_id_collision")
        if row["status"] == "failed":
            raise Blocked("conversation_full")
        if row["status"] == "abandoned":
            raise Blocked("turn_abandoned")
        if row["status"] == "pending" and not row["url"]:
            raise Blocked("manual_reconciliation_required")
    elif db.execute("SELECT 1 FROM turns WHERE conversation=? AND status='pending'", (conv,)).fetchone():
        raise Blocked("prior_turn_unresolved")
    return row

def _execute_turn(db, transport, request, dispatch_lock=None, close_after_bind=False):
    validate_request(request)
    tool_name, prompt_body = parse_tool_request(request)
    mid, conv = request["messageId"], request["conversationId"]
    fingerprint = digest(request)
    marker = marker_for(request)
    row = inspect_turn(db, request)
    if row:
        if row["status"] == "done":
            return {"ok": True, "reply": row["reply"], "url": row["url"]}
        if row["status"] == "abandoned":
            raise Blocked("turn_abandoned")
        if close_after_bind and row["url"]:
            return {"_bound_url": row["url"], "_marker": marker, "_assistants_before": None}
        transport.navigate(TARGET, row["url"])
        page = driver.ChatGPTPage(transport, TARGET)
        state = page.wait_loaded()
        if not marker_matches(state, marker):
            raise Blocked("manual_reconciliation_required")
        reply, url = wait_for_answer(page, marker)
        if url != row["url"]:
            raise Blocked("conversation_mismatch")
        return finish(db, mid, reply, url)
    saved = db.execute("SELECT url FROM conversations WHERE id=?", (conv,)).fetchone()
    if conv.startswith("gpt-") and saved:
        turns = db.execute("SELECT COUNT(*) FROM turns WHERE conversation=? AND url=? AND status='done'",
                           (conv, saved["url"])).fetchone()[0]
        if turns >= MAX_THREAD_TURNS:
            retire_chat(db, conv)
            saved = None
    if request.get("chatUrl"):
        requested_url = normalize_chat_url(request["chatUrl"])
        retired = db.execute("SELECT conversation FROM retired_chats WHERE url=?", (requested_url,)).fetchone()
        if not retired or retired["conversation"] != conv:
            bind_conversation(db, conv, requested_url)
            saved = db.execute("SELECT url FROM conversations WHERE id=?", (conv,)).fetchone()
    # Serialize the UI compose-and-send phase (one calm send at a time with gentle pacing)
    # so ChatGPT never sees a robotic burst, then release immediately so all tabs stream in parallel.
    with (dispatch_lock if dispatch_lock is not None else contextlib.nullcontext()):
        transport.navigate(TARGET, saved["url"] if saved else driver.NEW_CHAT_URL)
        page = driver.ChatGPTPage(transport, TARGET)
        state = page.wait_loaded() if saved else page.wait_new_chat()
        if state.get("streaming"):
            raise Blocked("chat_not_idle")
        if state.get("composerText") or state.get("attachments"):
            # A restored draft or file left by an unsent turn; nothing was sent, so clear it.
            page._eval(driver.CLEAR_COMPOSER_FN)
            state = page.state()
            if state.get("composerText") or state.get("attachments"):
                raise Blocked("chat_not_idle")
        if not saved and (safe_chat_url(state["url"]) or state.get("userCount")):
            raise Blocked("new_chat_not_empty")
        text = marker + "\n" + prompt_body
        page.ensure_model_and_effort()
        if tool_name:
            kb = getattr(getattr(transport, "page", None), "keyboard", None)
            if kb is None:
                raise Blocked("tool_selection_unconfirmed")
            try:
                tool_selection.activate(page, kb, tool_name)
            except Exception as exc:
                raise Blocked("tool_selection_unconfirmed") from exc
            page._eval(driver.FOCUS_COMPOSER_FN)
            typed = page._eval(driver.APPEND_TEXT_FN % json.dumps(text))
        else:
            typed = page._eval(driver.INSERT_TEXT_FN % json.dumps(text))
        # The exact composer check below verifies content; innerText lengths differ for ProseMirror paragraphs.
        if not typed.get("ok"):
            raise Blocked("composer_write_unverified")
        deadline = time.monotonic() + driver.UPLOAD_SECONDS
        while True:
            before = page.state()
            page.check_blockers(before)
            if before.get("sendEnabled") and not before.get("uploading"):
                break
            if time.monotonic() >= deadline:
                raise Blocked("usage_cap" if before.get("limit") else "send_not_ready")
            time.sleep(driver.POLL_SECONDS)
        # Check the prepared DOM text immediately before creating a durable fence.
        # Normalize only browser line endings; allow leading blue @tool chip when tool_name is active.
        def composer_matches():
            exact = transport.page.evaluate(r"""() => {
              const all = [...document.querySelectorAll('div.ProseMirror[contenteditable="true"], #prompt-textarea')];
              const e = all.find(x => x.getClientRects().length);
              if (!e) return null;
              if (e.tagName === "TEXTAREA") return e.value;
              // ProseMirror keeps one <p> per line (an empty line is an empty <p>); anything else fails closed.
              const lines = [...e.children];
              if (lines.length && lines.every(p => p.tagName === "P")) return lines.map(p => p.textContent).join("\n");
              return e.innerText ?? e.textContent ?? '';
            }""")
            norm = exact.replace("\r\n", "\n").strip() if isinstance(exact, str) else ""
            return bool(norm) and (norm == text.strip() or bool(tool_name and norm.endswith(text.strip())))

        for attempt in range(COMPOSER_ATTEMPTS):
            if composer_matches():
                break
            if attempt == COMPOSER_ATTEMPTS - 1:
                raise Blocked("composer_content_mismatch")
            # ChatGPT can re-render the composer (restoring its draft) while a long prompt is
            # written, dropping blank or whitespace-only lines; let it settle, then rewrite it.
            time.sleep(1.0)
            if not tool_name and not composer_matches():
                page._eval(driver.INSERT_TEXT_FN % json.dumps(text))
                time.sleep(0.5)
        if tool_name and not tool_selection.selected(page, tool_name).get("selected"):
            raise Blocked("tool_selection_unconfirmed")
        with db:
            db.execute("INSERT INTO turns VALUES (?,?,?,?,?,?,NULL)",
                       (mid, conv, fingerprint, marker, "pending", saved["url"] if saved else None))
        # Exactly one dispatch. Any exception after the fence leaves the turn pending.
        clicked = page._eval(driver.CLICK_FN % json.dumps("send"))
        if not clicked.get("ok"):
            raise Blocked("send_uncertain")
        if dispatch_lock is not None and SEND_PACE_SECONDS > 0:
            time.sleep(SEND_PACE_SECONDS)
    deadline = time.monotonic() + BIND_URL_WAIT_SECONDS
    while time.monotonic() < deadline:
        state = page.state()
        page.check_blockers(state)
        url = safe_chat_url(state.get("url", ""))
        # marker is a unique SHA-256 of (conversationId, messageId), so marker_matches(lastUserHead)
        # proves our turn landed even when DOM virtualization keeps userCount constant on long threads.
        if url and marker_matches(state, marker):
            bind_url(db, conv, mid, url)
            transport.expected = url
            if close_after_bind:
                return {"_bound_url": url, "_marker": marker, "_assistants_before": before.get("assistantCount", 0)}
            reply, end_url = wait_for_answer(page, marker, before.get("assistantCount", 0))
            if end_url != url:
                raise Blocked("conversation_mismatch")
            return finish(db, mid, reply, url)
        time.sleep(driver.POLL_SECONDS)
    found_url, found_page = find_chat_url_by_marker(transport, page, marker)
    if found_url and found_page:
        bind_url(db, conv, mid, found_url)
        transport.expected = found_url
        if close_after_bind:
            return {"_bound_url": found_url, "_marker": marker, "_assistants_before": before.get("assistantCount", 0)}
        reply, end_url = wait_for_answer(found_page, marker, before.get("assistantCount", 0))
        if end_url != found_url:
            raise Blocked("conversation_mismatch")
        return finish(db, mid, reply, found_url)
    raise Blocked("send_uncertain")

def select_transport(platform=None, env=None):
    plat = sys.platform if platform is None else platform
    env = os.environ if env is None else env
    choice = (env.get("OAB_CHATGPT_TRANSPORT") or "").strip().lower()
    if choice in ("chrome-cdp", "chrome-headless", "chromium"):
        return choice
    return "chrome-cdp" if plat == "darwin" else "chromium"

def pick_free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]

# Files Chrome downloads again by itself. Sign-ins, cookies and site data are not in here.
CHROME_CACHES = ("Default/Cache", "Default/Code Cache", "component_crx_cache")
CHROME_CACHE_LIMIT = 150 * 1024 * 1024

def trim_chrome_cache(chrome_dir, limit=CHROME_CACHE_LIMIT):
    """Empty the profile's caches once they pass the limit. Only while its Chrome is not running."""
    caches = [d for d in (chrome_dir / name for name in CHROME_CACHES) if d.is_dir() and not d.is_symlink()]
    size = sum(f.lstat().st_size for d in caches for f in d.rglob("*") if not f.is_dir())
    if size <= limit:
        return 0
    for d in caches:
        shutil.rmtree(d, ignore_errors=True)
    return size

BROWSER_CLOSED = 75  # exit code; BROWSER_CLOSED in chatgpt-bridge-service.ts

def chrome_launch_args(chrome_dir, port):
    return [
        "open", "-g", "-j", "-na", "Google Chrome", "--args",
        f"--user-data-dir={chrome_dir}",
        f"--remote-debugging-port={port}",
        "--no-first-run",
        f"--disk-cache-size={CHROME_CACHE_LIMIT // 2}",
        # No startup window or about:blank tab; the page is created minimized over CDP.
        # With this flag Cmd+Q only closes the tabs, so chrome_closed() finishes the quit;
        # --silent-launch quits by itself but brings Chrome to the front.
        "--no-startup-window",
    ]

def chrome_login_args(chrome_dir):
    return [
        "open", "-na", "Google Chrome", "--args",
        f"--user-data-dir={chrome_dir}",
        "--no-first-run",
        driver.NEW_CHAT_URL,
    ]

def find_chrome_pid(chrome_dir, port=None, ps_output=None):
    if ps_output is None:
        proc = subprocess.run(["ps", "-axo", "pid=,command="], capture_output=True, text=True, check=False)
        ps_output = proc.stdout
    dir_flag = f"--user-data-dir={chrome_dir}"
    port_flag = f"--remote-debugging-port={port}" if port is not None else None
    for line in ps_output.splitlines():
        parts = line.strip().split(None, 1)
        if len(parts) != 2 or not parts[0].isdigit():
            continue
        pid, cmd = int(parts[0]), parts[1]
        if "--type=" in cmd or dir_flag not in cmd:
            continue
        if port_flag is not None and port_flag not in cmd:
            continue
        return pid
    return None

def wait_for_cdp(port, timeout=20.0):
    url = f"http://127.0.0.1:{port}/json/version"
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            with urlopen(url, timeout=1.0) as resp:
                if resp.status == 200 and json.loads(resp.read().decode()).get("webSocketDebuggerUrl"):
                    return
        except Exception:
            pass
        time.sleep(0.2)
    raise Blocked("browser_launch_failed")

def chrome_closed(chrome_dir, port):
    """True once the user quit: the process is gone, or it is an empty shell without tabs."""
    if find_chrome_pid(chrome_dir, port) is None:
        return True
    try:
        with urlopen(f"http://127.0.0.1:{port}/json/list", timeout=2.0) as resp:
            return not any(t.get("type") == "page" for t in json.loads(resp.read().decode()))
    except Exception:
        return False

def terminate_pid(pid, wait_seconds=5.0):
    if not pid:
        return
    try:
        os.kill(pid, signal.SIGTERM)
    except ProcessLookupError:
        return
    deadline = time.monotonic() + wait_seconds
    while time.monotonic() < deadline:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return
        time.sleep(0.1)
    try:
        os.kill(pid, signal.SIGKILL)
    except ProcessLookupError:
        pass

@contextlib.contextmanager
def open_background_chrome(pw, chrome_dir, port=None, reclaim_stale=False):
    if chrome_dir.is_symlink():
        raise Blocked("unsafe_profile")
    chrome_dir.mkdir(mode=0o700, exist_ok=True)
    chrome_dir.chmod(0o700)
    stale = find_chrome_pid(chrome_dir)
    if stale is not None:
        if not reclaim_stale:
            raise Blocked("profile_busy")
        terminate_pid(stale)
        if find_chrome_pid(chrome_dir) is not None:
            raise Blocked("profile_busy")
    trim_chrome_cache(chrome_dir)
    port = port if port is not None else pick_free_port()
    subprocess.run(chrome_launch_args(chrome_dir, port), check=True)
    pid = None
    browser = None
    page = None
    try:
        wait_for_cdp(port)
        pid = find_chrome_pid(chrome_dir, port)
        browser = pw.chromium.connect_over_cdp(f"http://127.0.0.1:{port}")
        ctx = browser.contexts[0] if browser.contexts else browser.new_context(accept_downloads=False)
        # macOS clamps off-screen windows back onto the display, so the window is created
        # minimized: it never appears on screen, and the page still renders as visible.
        with ctx.expect_page(timeout=15000) as created:
            browser.new_browser_cdp_session().send("Target.createTarget", {
                "url": "about:blank", "newWindow": True, "windowState": "minimized", "background": True})
        page = created.value
        yield page
    finally:
        if page is not None:
            with contextlib.suppress(Exception):
                page.close()
        if browser is not None:
            with contextlib.suppress(Exception):
                browser.close()
        terminate_pid(pid or find_chrome_pid(chrome_dir, port))

@contextlib.contextmanager
def open_page(pw, root, mode, transport_kind, port=None, reclaim_stale=False):
    if transport_kind == "chrome-cdp":
        chrome_dir = root / "chrome"
        if chrome_dir.is_symlink():
            raise Blocked("unsafe_profile")
        chrome_dir.mkdir(mode=0o700, exist_ok=True)
        chrome_dir.chmod(0o700)
        if mode == "login":
            if find_chrome_pid(chrome_dir) is not None:
                raise Blocked("profile_busy")
            subprocess.run(chrome_login_args(chrome_dir), check=True)
            print("Sign in manually in the dedicated Chrome window, quit it (Cmd+Q), then press Enter here.",
                  file=sys.stderr, flush=True)
            input()
        with open_background_chrome(pw, chrome_dir, port, reclaim_stale=reclaim_stale) as page:
            yield page
        return
    # This profile is never a personal/default browser profile.
    browser_dir = root / "chromium"
    if browser_dir.is_symlink():
        raise Blocked("unsafe_profile")
    channel = "chrome" if transport_kind == "chrome-headless" else "chromium"
    # Headed mode exists ONLY for explicit interactive login.
    ctx = pw.chromium.launch_persistent_context(
        str(browser_dir), channel=channel, headless=mode != "login",
        accept_downloads=False, viewport={"width": 1440, "height": 1000},
        args=[] if port is None else [
            "--remote-debugging-address=127.0.0.1", f"--remote-debugging-port={port}"])
    try:
        page = ctx.new_page()
        if mode == "login":
            page.goto(driver.NEW_CHAT_URL, wait_until="domcontentloaded")
            print("Sign in manually in the dedicated browser, then press Enter here.",
                  file=sys.stderr, flush=True)
            input()
        yield page
    finally:
        ctx.close()

def turn_failure(db, request, kind):
    row = None if kind == "message_id_collision" else db.execute(
        "SELECT status,url FROM turns WHERE id=?", (request.get("messageId"),)).fetchone()
    pending = bool(row and row["status"] == "pending")
    recoverable = bool(pending and row["url"] and kind not in AUTH_FAILURES)
    if pending and not recoverable:
        abandon_pending(db, kind, request.get("messageId"))
    return {"ok": False, "kind": kind, "uncertain": pending, "recoverable": recoverable}


def abandon_pending(db, note, message_id=None):
    # Keep the original journal and the reason; never silently replay an uncertain send.
    with db:
        db.execute("CREATE TABLE IF NOT EXISTS turn_failures (id TEXT PRIMARY KEY, note TEXT NOT NULL, at REAL NOT NULL)")
        where = "status='pending'" + (" AND id=?" if message_id else "")
        params = (message_id,) if message_id else ()
        db.execute(f"INSERT OR REPLACE INTO turn_failures SELECT id,?,? FROM turns WHERE {where}",
                   (note, time.time(), *params))
        db.execute(f"UPDATE turns SET status='abandoned' WHERE {where}", params)


@contextlib.contextmanager
def ask_page(pw, port, creation_lock, pause):
    """Connect from this thread; match the exact created CDP targetId without expect_page races."""
    pause.check()
    browser = pw.chromium.connect_over_cdp(f"http://127.0.0.1:{port}")
    session = None
    target = None
    try:
        ctx = browser.contexts[0]
        session = browser.new_browser_cdp_session()
        with creation_lock:
            pause.check()
            with ctx.expect_page(timeout=15000) as created:
                spec = {"url": "about:blank", "newWindow": False, "background": True}
                try:
                    target = session.send("Target.createTarget", spec)["targetId"]
                except Exception as exc:
                    if "no browser is open" not in str(exc):
                        raise
                    # Its last window was closed: open the tab in a new minimized window,
                    # which never shows on screen.
                    target = session.send("Target.createTarget", {
                        **spec, "newWindow": True, "windowState": "minimized"})["targetId"]
            page = created.value
            page_session = ctx.new_cdp_session(page)
            try:
                actual = page_session.send("Target.getTargetInfo")["targetInfo"]["targetId"]
            finally:
                page_session.detach()
            if actual != target:
                # Another parallel tab event won expect_page; scan ctx.pages for our exact targetId.
                matched = None
                pages = getattr(ctx, "pages", None)
                if isinstance(pages, (list, tuple)):
                    deadline = time.monotonic() + 10.0
                    while time.monotonic() < deadline and matched is None:
                        for cand in list(ctx.pages):
                            if cand.is_closed():
                                continue
                            try:
                                ps = ctx.new_cdp_session(cand)
                                try:
                                    tid = ps.send("Target.getTargetInfo")["targetInfo"]["targetId"]
                                finally:
                                    ps.detach()
                                if tid == target:
                                    matched = cand
                                    break
                            except Exception:
                                continue
                        if matched is None:
                            time.sleep(0.1)
                if matched is None:
                    raise Blocked("wrong_target")
                page = matched
        yield page
    finally:
        # Close exactly our target (including failed setup), never a sibling tab.
        try:
            if session is not None:
                try:
                    if target:
                        session.send("Target.closeTarget", {"targetId": target})
                finally:
                    session.detach()
        finally:
            with contextlib.suppress(Exception):
                browser.close()


def poll_bound_reply(db, pw, port, creation_lock, pause, mid, url, marker, assistants_before=None):
    """Low-RAM collector: tab stays CLOSED between checks; briefly reopens /c/<uuid> every REOPEN_POLL_SECONDS."""
    no_start = time.monotonic() + driver.NO_START_SECONDS
    while True:
        pause.check()
        time.sleep(REOPEN_POLL_SECONDS)
        pause.check()
        with ask_page(pw, port, creation_lock, pause) as poll_page:
            poll_transport = HeadlessTransport(poll_page, pause)
            poll_transport.navigate(TARGET, url)
            chat = driver.ChatGPTPage(poll_transport, TARGET)
            state = chat.wait_loaded()
            chat.check_blockers(state)
            if not marker_matches(state, marker):
                raise Blocked("turn_marker_mismatch")
            if state.get("error"):
                raise Blocked("chat_reply_error")
            if state.get("continueButton"):
                raise Blocked("continuation_required")
            cur_url = safe_chat_url(state.get("url", ""))
            if cur_url != url:
                raise Blocked("conversation_mismatch")
            text = str(state.get("lastText") or "")
            # marker_matches(state, marker) already proves our turn is the last user message,
            # so lastRole == "assistant" proves the reply after our marker exists even if
            # ChatGPT virtualizes older assistant nodes on a freshly reopened tab.
            if text.strip() and state.get("lastRole") == "assistant" and not state.get("streaming"):
                time.sleep(driver.STABLE_SECONDS)
                state2 = chat.state()
                chat.check_blockers(state2)
                text2 = str(state2.get("lastText") or "")
                if not state2.get("streaming") and text2 == text:
                    if state2.get("codePartial"):
                        raise Blocked("code_block_unreadable")
                    return finish(db, mid, text2, url)
            elif not state.get("streaming") and time.monotonic() > no_start:
                raise Blocked("no_verified_reply")


def service_turn(root, port, creation_lock, pause, request, dispatch_lock=None):
    with contextlib.closing(open_db(root, init_schema=False)) as db:
        try:
            if request.get("action") == "abandon":
                abandon_pending(db, "reconciliation timed out; not resent", request["messageId"])
                return {"ok": True}
            pause.check()
            validate_request(request)
            row = inspect_turn(db, request)
            if row and row["status"] == "done":
                return {"ok": True, "reply": row["reply"], "url": row["url"]}
            from playwright.sync_api import sync_playwright
            # Playwright's sync API is thread-affine: each ask has its own
            # connection and SQLite handle, but shares the browser and profile.
            with sync_playwright() as pw:
                for attempt in range(PRE_SEND_ATTEMPTS):
                    try:
                        with ask_page(pw, port, creation_lock, pause) as page:
                            result = execute_turn(
                                db, HeadlessTransport(page, pause), request,
                                dispatch_lock=dispatch_lock, close_after_bind=CLOSE_TAB_AFTER_SEND,
                            )
                        break
                    except Exception as exc:
                        # Nothing was sent until the turn is journaled, so a fresh tab may try again.
                        if (attempt == PRE_SEND_ATTEMPTS - 1 or failure_kind(exc) not in PRE_SEND_RETRYABLE
                                or db.execute("SELECT 1 FROM turns WHERE id=?", (request["messageId"],)).fetchone()):
                            raise
                        time.sleep(5 * (attempt + 1))
                # Tab is now closed immediately after binding /c/<uuid>; reopen periodically to collect.
                if isinstance(result, dict) and "_bound_url" in result:
                    return poll_bound_reply(
                        db, pw, port, creation_lock, pause,
                        request["messageId"], result["_bound_url"], result["_marker"],
                        result.get("_assistants_before"),
                    )
                return result
        except Exception as exc:
            kind = failure_kind(exc)
            if kind in AUTH_FAILURES:
                pause.stop(kind)
            result = turn_failure(db, request, pause.reason or kind)
            if pause.reason:
                abandon_pending(db, pause.reason)
            return result


def serve(args):
    paused_reason = None
    profile_root = None
    with service_lease(args.profile):
        with locked_profile(args.profile) as root:
            profile_root = root
            pause = AskPause(root)
            if not pause.reason:
                try:
                    return serve_active(args, root, pause)
                except Exception as exc:
                    kind = pause.reason or getattr(exc, "kind", None)
                    if kind not in AUTH_FAILURES:
                        raise
                    pause.stop(kind)
            paused_reason = pause.reason
            with contextlib.closing(open_db(root)) as db:
                abandon_pending(db, paused_reason)
        # Browser is closed and owner.lock is released so `oab chatgpt doctor/login` can run cleanly.
        # Remain discoverable and fail requests until auth-pause.json is cleared by explicit login.
        print(json.dumps({"ok": True, "paused": paused_reason}), flush=True)
        for line in sys.stdin:
            request = json.loads(line)
            if profile_root and AskPause(profile_root).reason is None:
                print(json.dumps({"id": request["messageId"], "result": {
                    "ok": False, "kind": "restarting_after_login"}}), flush=True)
                return 0
            print(json.dumps({"id": request["messageId"], "result": {
                "ok": False, "kind": paused_reason}}), flush=True)
    return 0


def serve_active(args, root, pause):
    """The parent owns one browser, the provider lease and the profile lock.

    JSON-lines protocol: a readiness result followed by one correlated result
    per request. stdin EOF drains accepted work and then closes the browser.
    The bridge owns FIFO admission, with an optional max_parallel limit.
    """
    from playwright.sync_api import sync_playwright
    transport_kind = select_transport()
    creation_lock = threading.Lock()
    dispatch_lock = threading.Lock()
    output_lock = threading.Lock()
    active_lock = threading.Lock()
    active_threads = set()

    def emit(value):
        with output_lock:
            print(json.dumps(value, ensure_ascii=False), flush=True)

    # Create the WAL and schema before any concurrent connection opens.
    with contextlib.closing(open_db(root)):
        pass
    port = pick_free_port()
    with sync_playwright() as pw, open_page(pw, root, "doctor", transport_kind, port, reclaim_stale=True) as anchor:
        wait_for_cdp(port)
        transport = HeadlessTransport(anchor, pause)
        transport.navigate(TARGET, driver.NEW_CHAT_URL)
        chat = driver.ChatGPTPage(transport, TARGET)
        try:
            chat.wait_ready()
            chat.ensure_model_and_effort()
        except Exception:
            pause.check()
            raise
        anchor.goto("about:blank")
        emit({"ok": True})
        closing = threading.Event()
        brake = RepeatBrake()
        if transport_kind == "chrome-cdp":
            # Without its browser (the user quit it, or it crashed) every later ask would fail at
            # connect_over_cdp; exit so the bridge opens a fresh one for the next job.
            chrome_dir = root / "chrome"

            def watch_browser():
                empty = 0
                while not closing.wait(1.5):
                    # Twice in a row: a tab may be about to open.
                    empty = empty + 1 if chrome_closed(chrome_dir, port) else 0
                    if empty >= 2 and not pause.reason and not closing.is_set():
                        terminate_pid(find_chrome_pid(chrome_dir, port))
                        print("[chatgpt] browser closed; worker exits", file=sys.stderr, flush=True)
                        os._exit(BROWSER_CLOSED)

            threading.Thread(target=watch_browser, daemon=True).start()

        def work(request, conv, mid):
            progress.report = lambda text: emit({"id": mid, "text": text})
            try:
                result = service_turn(root, port, creation_lock, pause, request, dispatch_lock=dispatch_lock)
            except Exception as exc:
                kind = failure_kind(exc)
                if kind in AUTH_FAILURES:
                    pause.stop(kind)
                result = {"ok": False, "kind": pause.reason or kind, "uncertain": True}
            if not request.get("action"):
                brake.record(result)
            with active_lock:
                active_threads.remove(conv)
                emit({"id": mid, "result": result})

        with ThreadPoolExecutor(max_workers=args.max_parallel if args.max_parallel is not None else sys.maxsize) as pool:
            for line in sys.stdin:
                request = json.loads(line)
                conv, mid = request["conversationId"], request["messageId"]
                with active_lock:
                    if pause.reason:
                        emit({"id": mid, "result": {"ok": False, "kind": pause.reason}})
                    elif brake.engaged() and not request.get("action"):
                        emit({"id": mid, "result": {"ok": False, "kind": "repeated_failure"}})
                    elif conv in active_threads or (args.max_parallel is not None and len(active_threads) >= args.max_parallel):
                        # Internal protocol violation, not a retryable browser lock.
                        emit({"id": mid, "result": {"ok": False, "kind": "admission_violation"}})
                    else:
                        active_threads.add(conv)
                        pool.submit(work, request, conv, mid)
            closing.set()
    return 0


def run(args, request=None):
    if args.mode == "bind":
        with locked_profile(args.profile) as root, contextlib.closing(open_db(root)) as db:
            url = bind_conversation(db, args.conversation, args.url)
            return {"ok": True, "conversation": args.conversation, "url": url}
    if args.mode == "abandon":
        with locked_profile(args.profile) as root, contextlib.closing(open_db(root)) as db:
            with db:
                if args.message_id:
                    count = db.execute("SELECT count(*) FROM turns WHERE id=? AND status='pending'", (args.message_id,)).fetchone()[0]
                    abandon_pending(db, "explicitly abandoned; not resent", args.message_id)
                elif args.conversation:
                    ids = db.execute("SELECT id FROM turns WHERE conversation=? AND status='pending'", (args.conversation,)).fetchall()
                    count = len(ids)
                    for row in ids:
                        abandon_pending(db, "explicitly abandoned; not resent", row["id"])
                else:
                    raise Blocked("invalid_request")
            return {"ok": True, "abandoned": count}
    from playwright.sync_api import sync_playwright
    transport_kind = select_transport()
    # When the service is paused (browser closed, owner.lock released), allow explicit `login`
    # without colliding on service_lease so the user never has to bootout launchd first.
    need_lease = args.mode == "recover" or (args.mode == "login" and AskPause(ROOT / args.profile).reason is None)
    with (service_lease(args.profile) if need_lease else contextlib.nullcontext()), locked_profile(args.profile) as root:
        pause = AskPause(root)
        if args.mode != "login":
            pause.check()
        with contextlib.closing(open_db(root)) as db:
            if request:
                settled = settle_from_db(db, request)
                if settled is not None:
                    return settled
            with sync_playwright() as pw, open_page(pw, root, args.mode, transport_kind) as page:
                transport = HeadlessTransport(page)
                if args.mode == "login":
                    transport.navigate(TARGET, driver.NEW_CHAT_URL)
                    driver.ChatGPTPage(transport, TARGET).wait_ready()
                    (root / "auth-pause.json").write_text(json.dumps({"kind": None, "at": time.time()}))
                    return {"ok": True}
                if args.mode == "doctor":
                    transport.navigate(TARGET, driver.NEW_CHAT_URL)
                    chat = driver.ChatGPTPage(transport, TARGET)
                    state = chat.wait_ready()
                    chat.ensure_model_and_effort()
                    return {"ok": True, "composer": bool(state.get("composer")), "headless": transport_kind != "chrome-cdp", "transport": transport_kind}
                if args.mode == "recover":
                    row = db.execute("SELECT * FROM turns WHERE id=?", (args.message_id,)).fetchone()
                    if not row or row["status"] != "pending":
                        raise Blocked("pending_turn_not_found")
                    url = safe_chat_url(args.url or "")
                    if not url or (row["url"] and row["url"] != url):
                        raise Blocked("conversation_mismatch")
                    transport.navigate(TARGET, url)
                    chat = driver.ChatGPTPage(transport, TARGET)
                    state = chat.wait_loaded()
                    if not marker_matches(state, row["marker"]):
                        raise Blocked("turn_marker_mismatch")
                    bind_url(db, row["conversation"], row["id"], url)
                    reply, end_url = wait_for_answer(chat, row["marker"])
                    if end_url != url:
                        raise Blocked("conversation_mismatch")
                    finish(db, row["id"], reply, url)
                    return {"ok": True}
                try:
                    return execute_turn(db, transport, request)
                except Exception as exc:
                    kind = failure_kind(exc)
                    if kind in AUTH_FAILURES:
                        pause.stop(kind)
                    return turn_failure(db, request, kind)

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=["login", "doctor", "turn", "recover", "bind", "abandon", "lease", "serve"])
    parser.add_argument("--profile", required=True)
    parser.add_argument("--message-id")
    parser.add_argument("--conversation")
    parser.add_argument("--url")
    parser.add_argument("--max-parallel", type=int)
    args = parser.parse_args()
    if args.max_parallel is not None and args.max_parallel < 1:
        parser.error("--max-parallel must be positive")
    os.umask(0o077)
    try:
        if args.mode == "serve":
            return serve(args)
        if args.mode == "lease":
            with service_lease(args.profile):
                print(json.dumps({"ok": True}), flush=True)
                sys.stdin.read()
            return 0
        request = json.load(sys.stdin) if args.mode == "turn" else None
        result = run(args, request)
    except Exception as exc:
        result = {"ok": False, "kind": failure_kind(exc)}
    print(json.dumps(result, ensure_ascii=False), flush=True)
    return 0 if result.get("ok") else 1

if __name__ == "__main__":
    sys.exit(main())
