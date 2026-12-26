"""Drive one saved ChatGPT conversation in the JobOS Chrome, through the
pipeline's own browser layer (OpenClawTransport), so it runs the same on Linux
and macOS.

The user, 2026-11-18: an application rarely finishes in one go. It waits for
input, a captcha or a quota, and when it resumes it must continue in the SAME
chat, with everything done so far. So the chat is an ordinary ChatGPT chat
(saved in history, reachable at chatgpt.com/c/<id>), never a Temporary Chat,
which disappears as soon as its tab closes.

This module only knows the page: open a new chat or reopen a saved one by its
URL, attach files, send one message, wait until the reply has completely
finished, and read it back. Which chat belongs to which application is
services/llm/application_chat_v1.py.

The user's supreme order holds here: a reply is never cut midway. There is no
deadline on a reply that is still streaming. A wait only ends when the reply
has finished, the page reports a state that needs a person (login wall,
challenge, usage cap), the conversation is gone or full, or nothing started.
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import shutil
import time
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Sequence

def env_int(name: str, default: int, *, minimum: int | None = None, maximum: int | None = None) -> int:
    """Read a bounded integer env setting without turning a typo into a node crash."""
    raw = os.getenv(name)
    try:
        value = int(raw) if raw is not None else int(default)
    except (TypeError, ValueError):
        value = int(default)
    if minimum is not None:
        value = max(int(minimum), value)
    if maximum is not None:
        value = min(int(maximum), value)
    return value

# Ported from AppOS commit 40274a1dfea245477e200c1c2fa1f7d68eaba96b; upstream blob 8ca2a01ce2bc434d94f670e7417ff857e6bf9133.
log = logging.getLogger(__name__)

NEW_CHAT_URL = "https://chatgpt.com/"
CHAT_HOSTS = ("chatgpt.com", "chat.openai.com")
UPLOAD_ROOT = Path("/tmp/openclaw/uploads")  # the OpenClaw gateway accepts uploads only from here
#: Never handed to a chat, whatever a caller passes.
FORBIDDEN_FILE = re.compile(r"(^|/)(\.env[^/]*|secrets|browser-profiles|\.codex|\.ssh)(/|$)")


#: Longer messages are attached as a Markdown file instead of typed.
MAX_TYPED_CHARS = env_int("JOBOS_CHATGPT_MAX_TYPED_CHARS", 90000, minimum=2000, maximum=400000)
#: Files attached in one message (ChatGPT accepts about ten).
FILES_PER_MESSAGE = env_int("JOBOS_CHATGPT_FILES_PER_MESSAGE", 8, minimum=1, maximum=20)
POLL_SECONDS = 1.0
#: A finished reply must read the same for this long before it is taken.
STABLE_SECONDS = 2.5
#: With nothing streaming and no new reply for this long, nothing started.
NO_START_SECONDS = env_int("JOBOS_CHATGPT_NO_START_SECONDS", 600, minimum=60, maximum=3600)
#: A streaming reply unchanged for this long is reported (never stopped).
STALL_REPORT_SECONDS = 600
UPLOAD_SECONDS = env_int("JOBOS_CHATGPT_UPLOAD_SECONDS", 300, minimum=30, maximum=1800)
#: How long a chat waits after ChatGPT refused a file ("Upload failed" with an
#: upgrade offer: the plan's file-upload limit) before it tries again.
UPLOAD_CAP_MINUTES = env_int("JOBOS_CHATGPT_UPLOAD_CAP_MINUTES", 60, minimum=5, maximum=1440)
UPLOAD_REFUSED = re.compile(r"upload failed|upload limit|file limit|too many files|upgrade your plan", re.I)
PAGE_READY_SECONDS = env_int("JOBOS_CHATGPT_PAGE_READY_SECONDS", 45, minimum=15, maximum=180)
#: A reopened conversation counts as gone only after ChatGPT has shown a ready
#: page without it this long (messages load after the composer).
LOADED_ELSEWHERE_SECONDS = 10
LOADED_EMPTY_SECONDS = 45
#: While a reply is being written, the page may be unreadable this long (a
#: browser hiccup) before the wait gives up; the reply is then collected later.
UNREADABLE_SECONDS = 180
#: A new chat may briefly show the previous page's messages while its profile loads.
NEW_CHAT_SETTLE_SECONDS = 15


def target_model() -> str:
    """The model to require, or "" to keep the one ChatGPT has selected."""
    return os.getenv("JOBOS_CHATGPT_MODEL", "").strip()


def target_effort() -> str:
    """The reasoning effort to require, or "" to keep the one ChatGPT has selected."""
    return os.getenv("JOBOS_CHATGPT_EFFORT", "").strip()


def enforce_model_effort() -> bool:
    return os.getenv("JOBOS_CHATGPT_ENFORCE_MODEL_EFFORT", "true").strip().lower() not in {"0", "false", "no", "off"}


class ChatPageError(RuntimeError):
    """The chat could not do what was asked; ``kind`` says why."""

    def __init__(self, kind: str, message: str, *, retry_at: datetime | None = None):
        super().__init__(f"{kind}: {message}")
        self.kind, self.retry_at = kind, retry_at


class ChatBlocked(ChatPageError):
    """A person or time must act first: login wall, challenge, usage cap."""


class ChatLost(ChatPageError):
    """This tab no longer shows the conversation (tab closed, navigated away),
    or the conversation itself is gone or full; ``kind`` tells which."""


#: ChatLost kinds after which the saved conversation cannot be continued.
#: chat_shared: the conversation also holds another application's messages.
CONVERSATION_ENDED = frozenset({"conversation_gone", "conversation_full", "chat_shared"})


#: chatgpt.com renders two composers (Duo Lu, 2026-11-20: eight file inputs,
#: two identical sets of four) and only one is on screen. Every script finds
#: the visible one; the first match in the page may be the hidden copy.
COMPOSER_JS = r"""const findComposer = () => {
    const all = ['#prompt-textarea', 'div[contenteditable="true"][id*="prompt"]',
      'form div.ProseMirror[contenteditable="true"]', 'textarea[name="prompt-textarea"]',
      'form [contenteditable="true"]', 'form textarea'].flatMap((s) => Array.from(document.querySelectorAll(s)));
    return all.find((el) => el.getClientRects().length > 0) || all[0] || null;
  };
  const findSend = (composer) => {
    const shown = (el) => !!el && el.getClientRects().length > 0;
    const sel = 'button[data-testid="send-button"], #composer-submit-button, button[aria-label*="Send" i]';
    const form = composer && composer.closest('form');
    const own = form ? Array.from(form.querySelectorAll(sel)) : [];
    return own.find(shown) || own[0] || Array.from(document.querySelectorAll(sel)).find(shown) || null;
  };"""
#: File tiles: their remove buttons when ChatGPT labels them, else the innermost
#: attachment-named elements (an outer row or the attach button would add one).
CHIPS_JS = r"""const chipsIn = (root) => {
    if (!root) return [];
    const removes = Array.from(root.querySelectorAll('button[aria-label*="Remove" i], button[aria-label*="Delete" i]'));
    if (removes.length) return removes;
    const tagged = Array.from(root.querySelectorAll('[data-testid*="attachment" i], [class*="attachment" i]'));
    const sized = (el) => Array.from(el.getClientRects()).some((r) => r.width > 4 && r.height > 4);
    return tagged.filter((el) => !tagged.some((o) => o !== el && el.contains(o))).filter(sized);
  };"""


# One read of the page, kept small: no page text leaves the browser except the
# last reply, the head of the last user message, and short status phrases.
PAGE_STATE_FN = r"""() => {
  const q = (s) => document.querySelector(s);
  const qa = (s) => Array.from(document.querySelectorAll(s));
  const visible = (el) => !!el && el.getClientRects().length > 0;
  const txt = (el) => (el && (el.innerText || el.textContent) || '').trim();
  __COMPOSER__
  __CHIPS__
  const composer = findComposer();
  const stop = qa('button[data-testid="stop-button"], button[aria-label*="Stop" i]').find(visible);
  const send = findSend(composer);
  const buttons = qa('button, a[role="button"], a').filter(visible);
  const byText = (re) => buttons.find((b) => re.test(txt(b)) || re.test(b.getAttribute('aria-label') || ''));
  // Each message carries its author (data-message-author-role). chatgpt.com's
  // newer renderer uses a user bubble or user text tone, and an assistant
  // text style. A saved chat can use a different user marker from a live turn.
  // Only the outermost mark of a message counts, and only the copy on screen
  // when the page also holds a hidden one.
  const USER_MSG = '[data-user-message-bubble="true"], [data-markdown-text-tone="user-message"]';
  // A thinking model's step headers ("Designed ...") use the assistant style in a tertiary
  // tone; they are not the reply, which would otherwise be read while ChatGPT still works.
  const MSG = `[data-message-author-role], ${USER_MSG}, [data-markdown-text-style="assistant-message"]:not([data-markdown-text-tone="tertiary"])`;
  const roleOf = (m) => m.getAttribute('data-message-author-role')
    || (m.matches(USER_MSG) ? 'user' : 'assistant');
  const marked = qa(MSG);
  const outer = marked.filter((m) => !marked.some((o) => o !== m && o.contains(m)));
  const shownMsgs = outer.filter(visible);
  const messages = shownMsgs.length ? shownMsgs : outer;
  const assistants = messages.filter((m) => roleOf(m) === 'assistant');
  const users = messages.filter((m) => roleOf(m) === 'user');
  const lastMsg = messages[messages.length - 1];
  const last = assistants[assistants.length - 1];
  const lastUser = users[users.length - 1];
  let lastText = '', blocks = [], codePartial = false;
  // The code viewer (CodeMirror) only puts the lines near the viewport in the
  // DOM, so a long block is read from the editor's own document.
  const fullCode = (box) => {
    const content = box.querySelector('.cm-content');
    if (!content) return null;
    const holder = content.cmTile || content.cmView || {};
    const view = holder.view || (holder.rootView && holder.rootView.view);
    if (view && view.state && view.state.doc) return view.state.doc.toString();
    if (content.querySelector('.cm-gap')) codePartial = true;
    return null;
  };
  if (last) {
    const md = last.querySelector('.markdown') || last;
    lastText = txt(md);
    for (const box of md.querySelectorAll('[data-code-block]')) {
      const code = fullCode(box), shown = txt(box);
      if (code === null || !shown) continue;
      const fence = '`'.repeat(Math.max(3, ...(code.match(/`+/g) || []).map((t) => t.length + 1)));
      lastText = lastText.replace(shown, () => `${fence}${box.getAttribute('data-language') || ''}\n${code}\n${fence}`);
    }
    // Code blocks: <pre>, or a block-level code component of the newer
    // renderer (never inline code: a short `true` would parse as the JSON).
    const codeEls = Array.from(md.querySelectorAll('pre, [data-d-component]')).filter((e) => e.tagName === 'PRE'
      || (/code/i.test(e.getAttribute('data-d-component') || '') && !/inline/i.test(e.getAttribute('data-d-component') || '')));
    blocks = codeEls.filter((e) => !codeEls.some((o) => o !== e && o.contains(e))).map((pre) => {
      const code = pre.querySelector('code');
      const lang = ((code && code.className) || '').match(/language-([\w-]+)/);
      const named = pre.getAttribute('data-language') || (code && code.getAttribute('data-language')) || '';
      return {lang: lang ? lang[1] : named, text: (code ? code.textContent : pre.innerText) || ''};
    });
  }
  const body = (document.body && document.body.innerText) || '';
  const tail = body.slice(-6000);
  const error = (tail.match(/(Something went wrong[^\n]{0,160}|There was an error generating a response[^\n]{0,80}|No response from ChatGPT[^\n]{0,100}|Network error[^\n]{0,80}|The message you submitted was too long[^\n]{0,120}|Unable to upload[^\n]{0,120}|[^\n]{0,60}failed to upload[^\n]{0,80})/i) || [null])[0];
  const full = /maximum (?:length|context)[^\n]{0,40}(?:conversation|chat)|conversation is too long|start a new chat to continue/i.test(tail);
  const notFound = /conversation not found|unable to load conversation|this conversation (?:was|has been) deleted|can[’']t load (?:this )?conversation/i.test(body.slice(0, 8000));
  const hasComposer = !!composer && visible(composer);
  const temporaryLimit = !hasComposer && /temporary limit is preventing this chat from loading|too many requests in 1 hour/i.test(body.slice(0, 6000));
  const cfFrame = qa('iframe[src*="challenges.cloudflare.com"]').some((f) => {
    if (!visible(f)) return false;
    const r = f.getBoundingClientRect();
    return r.width > 10 && r.height > 10;
  });
  const loggedOut = !hasComposer && !!(byText(/^log in$/i) && byText(/^sign up/i));
  const challenge = !hasComposer && !temporaryLimit && (
    /just a moment/i.test(document.title || '') || cfFrame
    || /verify you are human/i.test(body.slice(0, 4000))
  );
  const attachRow = composer && composer.closest('form');
  const chips = chipsIn(attachRow);
  const uploading = !!(attachRow && (attachRow.querySelector('[role="progressbar"], circle[stroke-dasharray], [class*="spinner" i], [class*="loading" i]')));
  // What a failed upload or send left on screen: a dialog, alert or toast
  // (an upload limit, an upgrade offer), and the composer's own buttons.
  const clean = (t) => t.replace(/\S+@\S+/g, '<email>').replace(/\s+/g, ' ').trim();
  const notices = qa('[role="dialog"], [role="alertdialog"], [role="alert"], [role="status"], [data-testid*="toast" i], [class*="toast" i]')
    .filter((el) => visible(el) && !el.closest(MSG) && !el.querySelector(MSG))
    .map((el) => txt(el)).filter(Boolean);
  const notice = clean(notices.join(' | ')).slice(0, 200);
  const status = notices.join('\n');
  const limit = (status.match(/You[’']ve (?:reached|hit) (?:our|your)[^\n]{0,40}limit[^\n]{0,200}/i)
    || status.match(/out of (?:usage|messages)[^\n]{0,200}/i)
    || status.match(/usage (?:cap|limit)[^\n]{0,200}/i) || [null])[0];
  const formButtons = attachRow ? Array.from(attachRow.querySelectorAll('button')).filter(visible).slice(0, 10)
    .map((b) => clean([b.getAttribute('data-testid') || '', b.getAttribute('aria-label') || '',
      (b.disabled || b.getAttribute('aria-disabled') === 'true') ? 'off' : 'on'].join(':')).slice(0, 50)) : null;
  return {
    url: location.href, title: document.title || '',
    temporary: /temporary-chat=true/.test(location.href),
    composer: !!composer && visible(composer), composerText: composer ? txt(composer).length : 0,
    streaming: !!stop, sendEnabled: !!send && !send.disabled && send.getAttribute('aria-disabled') !== 'true',
    assistantCount: assistants.length, userCount: users.length,
    lastRole: lastMsg ? roleOf(lastMsg) : '',
    lastUserHead: lastUser ? txt(lastUser).slice(0, 200) : '',
    lastText: lastText.slice(0, 400000), codePartial: codePartial, blocks: blocks.slice(-12),
    limit: limit, temporaryLimit: temporaryLimit, error: error || (/no response from chatgpt/i.test(notice) ? notice : null), full: full, notFound: notFound, loggedOut: loggedOut, challenge: challenge,
    continueButton: !!byText(/^continue generating$/i), retryButton: !!byText(/^(retry|regenerate|try again)$/i),
    attachments: chips.length, uploading: uploading, notice: notice, formButtons: formButtons,
  };
}""".replace("__COMPOSER__", COMPOSER_JS).replace("__CHIPS__", CHIPS_JS)

INSERT_TEXT_FN = r"""() => {
  const text = %s;
  __COMPOSER__
  const el = findComposer();
  if (!el) return {ok: false, why: 'no composer'};
  el.focus();
  if (el.tagName === 'TEXTAREA') {
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    set.call(el, text); el.dispatchEvent(new Event('input', {bubbles: true}));
  } else {
    const sel = window.getSelection(); const range = document.createRange();
    range.selectNodeContents(el); sel.removeAllRanges(); sel.addRange(range);
    document.execCommand('delete', false);
    for (let i = 0; i < text.length; i += 4000) {
      document.execCommand('insertText', false, text.slice(i, i + 4000));
    }
    const form = el.closest('form');
    if (form) {
      const btn = Array.from(form.querySelectorAll('button')).find((b) =>
        /show as text|paste as text|convert to text|hiển thị.*văn bản/i.test((b.innerText || b.getAttribute('aria-label') || '').trim()));
      if (btn) btn.click();
    }
  }
  return {ok: true, length: (el.value || el.innerText || '').trim().length};
}""".replace("__COMPOSER__", COMPOSER_JS)

FOCUS_COMPOSER_FN = r"""() => {
  __COMPOSER__
  const el = findComposer();
  if (!el) return {ok: false, why: 'no composer'};
  el.focus();
  if (el.tagName !== 'TEXTAREA') {
    const sel = window.getSelection(); const range = document.createRange();
    range.selectNodeContents(el); range.collapse(false);
    sel.removeAllRanges(); sel.addRange(range);
  }
  return {ok: true};
}""".replace("__COMPOSER__", COMPOSER_JS)

PICK_MENTION_FN = r"""() => {
  const name = %s.toLowerCase();
  const visible = (el) => !!el && el.getClientRects().length > 0;
  const normalize = (s) => (s || '').trim().toLowerCase().replace(/\s+/g, ' ');
  const aliases = {
    websearch: ['websearch', 'web search', 'search the web', 'search'],
    browser: ['browser'],
    github: ['github'],
  }[name];
  if (!aliases) return {picked: false};
  const menus = Array.from(document.querySelectorAll(
    '[role="listbox"], [role="menu"], [data-testid*="mention" i], [data-radix-popper-content-wrapper], ' +
    '[data-composer-overlay-floating-ui], [data-mention-list-scroll-area]'
  )).filter(visible);
  const items = [...new Set(menus.flatMap((m) => Array.from(m.querySelectorAll(
    '[role="option"], [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], button'
  ))))].filter((el) => visible(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true');
  const matches = items.filter((el) => [el.getAttribute('aria-label'), ...(el.innerText || '').split('\n')]
    .some((label) => aliases.includes(normalize(label))));
  // A menu may wrap its button in an element with an option role.
  const options = matches.filter((el) => !matches.some((other) => other !== el && other.contains(el)));
  if (options.length !== 1) return {picked: false, popup: menus.length > 0, count: options.length};
  const hit = options[0];
  // The plugin list scrolls; the tool can sit below the fold.
  hit.scrollIntoView({block: 'nearest'});
  if (!['aria-checked', 'aria-pressed'].some((attr) => hit.getAttribute(attr) === 'true')) hit.click();
  return {picked: true};
}"""

STRIP_LITERAL_MENTION_FN = r"""() => {
  const tok = %s;
  __COMPOSER__
  const el = findComposer();
  if (!el) return {hadLiteral: false};
  const escaped = tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp('(?:^|(?<=\\s))' + escaped + '\\s*$', 'i');
  if (el.tagName === 'TEXTAREA') {
    const raw = el.value || '';
    if (!re.test(raw)) return {hadLiteral: false};
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    set.call(el, raw.replace(re, ''));
    el.dispatchEvent(new Event('input', {bubbles: true}));
  } else {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let tail = null;
    for (let node; (node = walker.nextNode());) {
      if (node.textContent.trim() && !node.parentElement.closest('[contenteditable="false"]')) tail = node;
    }
    const match = tail?.textContent.match(re);
    if (!match) return {hadLiteral: false};
    const sel = window.getSelection();
    const range = document.createRange();
    range.setStart(tail, match.index);
    range.setEnd(tail, match.index + match[0].length);
    sel.removeAllRanges();
    sel.addRange(range);
    document.execCommand('delete', false);
  }
  return {hadLiteral: true};
}""".replace("__COMPOSER__", COMPOSER_JS)

OPEN_TOOLS_MENU_FN = r"""() => {
  __COMPOSER__
  const visible = (el) => !!el && el.getClientRects().length > 0;
  const el = findComposer();
  const form = el && el.closest('form');
  if (!form) return {ok: false};
  const btns = Array.from(form.querySelectorAll('button')).filter(visible);
  const hit = btns.find((b) => /add files and more|tools|connectors|\+/i.test(
    ((b.innerText || '') + ' ' + (b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '')).trim()
  ));
  if (!hit || hit.disabled) return {ok: false};
  hit.click();
  return {ok: true};
}""".replace("__COMPOSER__", COMPOSER_JS)

APPEND_TEXT_FN = r"""() => {
  const text = %s;
  __COMPOSER__
  const el = findComposer();
  if (!el) return {ok: false, why: 'no composer'};
  el.focus();
  if (el.tagName === 'TEXTAREA') {
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    set.call(el, (el.value || '') + text); el.dispatchEvent(new Event('input', {bubbles: true}));
  } else {
    const sel = window.getSelection(); const range = document.createRange();
    range.selectNodeContents(el); range.collapse(false);
    sel.removeAllRanges(); sel.addRange(range);
    for (let i = 0; i < text.length; i += 4000) {
      document.execCommand('insertText', false, text.slice(i, i + 4000));
    }
    const form = el.closest('form');
    if (form) {
      const btn = Array.from(form.querySelectorAll('button')).find((b) =>
        /show as text|paste as text|convert to text|hiển thị.*văn bản/i.test((b.innerText || b.getAttribute('aria-label') || '').trim()));
      if (btn) btn.click();
    }
  }
  return {ok: true, length: (el.value || el.innerText || '').trim().length};
}""".replace("__COMPOSER__", COMPOSER_JS)

#: Empty the visible composer: text, and files left by a turn that never went
#: out. A message must carry only its own text and files.
CLEAR_COMPOSER_FN = r"""() => {
  __COMPOSER__
  __CHIPS__
  const el = findComposer();
  if (!el) return {ok: false};
  const form = el.closest('form');
  const removes = form ? Array.from(form.querySelectorAll('button[aria-label*="Remove" i], button[aria-label*="Delete" i]')) : [];
  removes.forEach((b) => b.click());
  el.focus();
  if (el.tagName === 'TEXTAREA') {
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    set.call(el, ''); el.dispatchEvent(new Event('input', {bubbles: true}));
  } else if ((el.innerText || '').trim()) {
    const sel = window.getSelection(); const range = document.createRange();
    range.selectNodeContents(el); sel.removeAllRanges(); sel.addRange(range);
    document.execCommand('delete', false);
  }
  return {ok: true, removed: removes.length, chips: chipsIn(form).length,
          left: (el.value || el.innerText || '').trim().length};
}""".replace("__COMPOSER__", COMPOSER_JS).replace("__CHIPS__", CHIPS_JS)

#: chatgpt.com has several file inputs and OpenClaw fills the FIRST match of a
#: selector. On Duo Lu (2026-11-19) every seed's résumé and dossier "did not
#: attach": the first input takes images only. Mark the input that takes
#: documents, and upload to that one.
UPLOAD_MARK = "data-jobos-chat-upload"
PICK_FILE_INPUT_FN = r"""() => {
  __COMPOSER__
  const inputs = Array.from(document.querySelectorAll('input[type="file"]'));
  inputs.forEach((el) => el.removeAttribute('%(mark)s'));
  const acc = (el) => (el.getAttribute('accept') || '').toLowerCase();
  const general = (el) => { const a = acc(el); return !a || a.split(',').some((t) => ['*', '*/*'].includes(t.trim())) || a.includes('pdf') || a.includes('application/'); };
  const imagesOnly = (el) => { const a = acc(el); return !!a && a.split(',').every((t) => /^(image\/|\.(png|jpe?g|gif|webp|heic|bmp)$)/.test(t.trim())); };
  // Nearest to the visible composer first: the page holds a hidden copy of
  // every input, and a file given to that copy never shows up.
  const composer = findComposer();
  const mine = new Set(); for (let n = composer; n; n = n.parentElement) mine.add(n);
  const distance = (el) => { let d = 0; for (let n = el; n; n = n.parentElement, d++) if (mine.has(n)) return d; return 1e9; };
  const near = inputs.slice().sort((a, b) => distance(a) - distance(b));
  const pick = near.find(general) || near.find((el) => !imagesOnly(el));
  if (pick) pick.setAttribute('%(mark)s', '1');
  return {ok: !!pick, multiple: !!(pick && pick.multiple), inputs: inputs.length, nearest: pick ? distance(pick) : -1,
          accepts: inputs.map((el) => acc(el).slice(0, 60)).slice(0, 8)};
}""".replace("__COMPOSER__", COMPOSER_JS) % {"mark": UPLOAD_MARK}

#: Whether the composer shows these file names (chips change markup often;
#: the names they display do not). Only the composer's own form is searched,
#: so files of earlier messages never count.
ATTACHED_NAMES_FN = r"""() => {
  const names = %s;
  __COMPOSER__
  const composer = findComposer();
  const form = composer && composer.closest('form');
  if (!form) return {shown: -1};
  const labels = Array.from(form.querySelectorAll('[aria-label], [title], img[alt]'))
    .map((e) => [e.getAttribute('aria-label'), e.getAttribute('title'), e.getAttribute('alt')].join(' '));
  const hay = [form.innerText || ''].concat(labels).join('\n').toLowerCase();
  // A tile may show the name without its extension, the type on a line of its own.
  const hit = (n) => { const l = n.toLowerCase(); const stem = l.replace(/\.[a-z0-9]{1,5}$/, '');
    return hay.includes(l) || (stem.length >= 8 && hay.includes(stem)); };
  return {shown: names.filter(hit).length, text: (form.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 160)};
}""".replace("__COMPOSER__", COMPOSER_JS)

CLICK_FN = r"""() => {
  const visible = (el) => !!el && el.getClientRects().length > 0;
  const want = %s;
  __COMPOSER__
  const pick = {
    send: () => findSend(findComposer()),
    continue: () => Array.from(document.querySelectorAll('button')).filter(visible).find((b) => /^continue generating$/i.test((b.innerText || '').trim())),
    retry: () => Array.from(document.querySelectorAll('button')).filter(visible).reverse().find((b) => /^(retry|regenerate|try again)$/i.test((b.innerText || b.getAttribute('aria-label') || '').trim())),
  }[want];
  const b = pick && pick();
  if (!b || b.disabled) return {ok: false};
  b.click(); return {ok: true};
}""".replace("__COMPOSER__", COMPOSER_JS)

#: Read or open the visible ChatGPT model picker and reasoning-effort pill.
MODEL_EFFORT_JS = r"""const visible = (el) => !!el && el.getClientRects().length > 0;
  const lbl = (el) => [el.innerText || '', el.getAttribute('aria-label') || '', el.getAttribute('title') || '']
    .join(' ').replace(/\s+/g, ' ').trim();
  const findModelBtn = () => {
    const direct = Array.from(document.querySelectorAll(
      'button[data-testid="model-switcher-dropdown-button"], button[aria-label="Select ChatGPT model" i]'
    )).filter(visible);
    if (direct.length) return direct[0];
    return Array.from(document.querySelectorAll('header button, main button')).filter(visible)
      .find((b) => /\b(?:gpt[- ]?\d|chatgpt\s+\d|o\d|thinking|pro)\b/i.test(lbl(b)) && lbl(b).length <= 60) || null;
  };
  const findModelMenu = () => {
    const btn = findModelBtn();
    if (btn?.getAttribute('aria-expanded') !== 'true') return null;
    const menu = document.getElementById(btn.getAttribute('aria-controls'));
    return visible(menu) ? menu : null;
  };
  const findEffortBtn = (composer) => {
    const form = composer && composer.closest('form');
    const roots = [form, document.querySelector('header'), document.body].filter(Boolean);
    for (const root of roots) {
      const btns = Array.from(root.querySelectorAll('button')).filter(visible);
      const hit = btns.find((b) => /\b(?:reasoning\s+effort|thinking\s+(?:time|effort|level)|effort)\b/i.test(lbl(b)))
        || (root === form && btns.find((b) => /^(?:light|standard|medium|high|heavy|extended|thinking|pro)\b/i.test((b.innerText || '').trim())));
      if (hit) return hit;
    }
    return null;
  };"""

READ_MODEL_EFFORT_FN = r"""() => {
  __COMPOSER__
  __MODEL_EFFORT__
  const composer = findComposer();
  const mb = findModelBtn();
  const eb = findEffortBtn(composer);
  return {
    modelText: mb ? lbl(mb).slice(0, 120) : '',
    effortText: eb ? lbl(eb).slice(0, 120) : '',
    hasModelBtn: !!mb,
    hasEffortBtn: !!eb,
  };
}""".replace("__COMPOSER__", COMPOSER_JS).replace("__MODEL_EFFORT__", MODEL_EFFORT_JS)

OPEN_PICKER_FN = r"""() => {
  const kind = %s;
  __COMPOSER__
  __MODEL_EFFORT__
  const composer = findComposer();
  const btn = kind === 'effort' ? findEffortBtn(composer) : findModelBtn();
  if (!btn || btn.disabled) return {ok: false};
  btn.focus();
  if (btn.getAttribute('aria-expanded') !== 'true') {
    btn.dispatchEvent(new PointerEvent('pointerdown', {bubbles: true, cancelable: true, button: 0, isPrimary: true}));
  }
  return {
    ok: true,
    expanded: btn.getAttribute('aria-expanded') === 'true',
    controls: btn.getAttribute('aria-controls') || '',
    label: lbl(btn).slice(0, 120),
  };
}""".replace("__COMPOSER__", COMPOSER_JS).replace("__MODEL_EFFORT__", MODEL_EFFORT_JS)

CLOSE_MODEL_MENU_FN = r"""() => {
  __MODEL_EFFORT__
  const menu = findModelMenu();
  if (!menu) return {open: false};
  const active = document.activeElement;
  const target = menu.contains(active) ? active : menu;
  target.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'Escape', code: 'Escape', bubbles: true, cancelable: true,
  }));
  return {open: true};
}""".replace("__MODEL_EFFORT__", MODEL_EFFORT_JS)

INSPECT_MODEL_MENU_FN = r"""() => {
  __MODEL_EFFORT__
  const btn = findModelBtn();
  const menu = findModelMenu();
  if (!menu) return {open: false, label: btn ? lbl(btn).slice(0, 120) : ''};
  const radios = Array.from(menu.querySelectorAll('[role="menuitemradio"], [role="option"], [role="radio"]')).filter(visible);
  const models = radios.map((el) => ({
    text: lbl(el).slice(0, 100),
    checked: el.getAttribute('aria-checked') === 'true' || el.getAttribute('aria-selected') === 'true',
    disabled: !!el.disabled || el.getAttribute('aria-disabled') === 'true',
  }));
  const powerItem = menu.querySelector('[role="menuitem"][data-reasoning-slider="true"]');
  const slider = powerItem?.querySelector('[role="slider"]');
  const statusEl = menu.querySelector('[role="status"]');
  return {
    open: true,
    label: btn ? lbl(btn).slice(0, 120) : '',
    statusText: statusEl ? lbl(statusEl).slice(0, 80) : '',
    effortValue: slider?.getAttribute('aria-valuenow'),
    effortMin: slider?.getAttribute('aria-valuemin'),
    effortMax: slider?.getAttribute('aria-valuemax'),
    models,
  };
}""".replace("__MODEL_EFFORT__", MODEL_EFFORT_JS)

MOVE_EFFORT_FN = r"""() => {
  const key = %s;
  __MODEL_EFFORT__
  const row = findModelMenu()?.querySelector('[role="menuitem"][data-reasoning-slider="true"]');
  if (!visible(row) || row.getAttribute('aria-disabled') === 'true') return {ok: false};
  row.focus();
  if (document.activeElement !== row) return {ok: false};
  // The Power row handles these keys. Its nested thumb is aria-hidden.
  row.dispatchEvent(new KeyboardEvent('keydown', {key, code: key, bubbles: true, cancelable: true}));
  return {ok: true};
}""".replace("__MODEL_EFFORT__", MODEL_EFFORT_JS)

SELECT_MENU_ITEM_FN = r"""() => {
  const wantRe = new RegExp(%s, 'i');
  const skipRe = new RegExp(%s, 'i');
  __MODEL_EFFORT__
  const items = Array.from(findModelMenu()?.querySelectorAll('[role="menuitemradio"], [role="option"], [role="radio"]') || [])
    .filter(el => visible(el) && wantRe.test(lbl(el)) && !skipRe.test(lbl(el)));
  if (items.length !== 1) return {ok: false};
  const el = items[0];
  const label = lbl(el).slice(0, 120);
  if (el.disabled || el.hasAttribute('data-disabled') || el.getAttribute('aria-disabled') === 'true') {
    return {ok: false, disabled: true, label};
  }
  el.click();
  return {ok: true, label};
}""".replace("__MODEL_EFFORT__", MODEL_EFFORT_JS)


@dataclass
class Reply:
    text: str
    blocks: list[dict[str, str]] = field(default_factory=list)
    url: str = ""


ALLOWED_TOOL_MENTIONS = ("@websearch", "@browser", "@github")
MAX_TOOL_MENTIONS = 1


def split_mentions(text: str) -> tuple[list[str], str]:
    first, sep, rest = text.partition("\n")
    tokens = first.split()
    if tokens and all(re.fullmatch(r"@[A-Za-z0-9_.-]+", tok) for tok in tokens):
        unique = dict.fromkeys(tok.lower() for tok in tokens)
        mentions = [tok for tok in unique if tok in ALLOWED_TOOL_MENTIONS]
        return mentions[:MAX_TOOL_MENTIONS], rest if sep else ""
    return [], text


def is_chat_url(url: str) -> bool:
    host = re.sub(r"^https?://", "", str(url or "")).split("/", 1)[0].split(":", 1)[0].lower()
    return any(host == h or host.endswith("." + h) for h in CHAT_HOSTS)


def conversation_url(url: str) -> str | None:
    """The saved conversation's stable address (also inside a ChatGPT project), or None."""
    if not is_chat_url(url):
        return None
    m = re.search(r"/c/([0-9A-Za-z][0-9A-Za-z-]{7,})(?:[/?#]|$)", str(url))
    if not m or m.group(1).lower().startswith("local-"):
        return None
    return f"https://chatgpt.com/c/{m.group(1)}"


def extract_json(reply: Reply) -> Any:
    """The reply's JSON: its last json code block, else any code block that
    parses, else the outermost {...} or [...] in the text. Raises ValueError."""
    candidates = [b.get("text", "") for b in reply.blocks if (b.get("lang") or "").lower() in {"json", "jsonc"}]
    candidates += [b.get("text", "") for b in reply.blocks if (b.get("lang") or "").lower() not in {"json", "jsonc"}]
    candidates += re.findall(r"```(?:json)?\s*\n(.*?)```", reply.text, re.S)
    for raw in reversed(candidates):
        try:
            return json.loads(raw.strip())
        except (ValueError, TypeError):
            continue
    text = reply.text
    for open_c, close_c in (("{", "}"), ("[", "]")):
        start, end = text.find(open_c), text.rfind(close_c)
        if 0 <= start < end:
            try:
                return json.loads(text[start:end + 1])
            except ValueError:
                pass
    raise ValueError("the reply holds no parsable JSON")


def stage_file(path: Path) -> Path:
    """Copy one file under the gateway's upload root (0600), keyed by its hash."""
    source = Path(path).expanduser().resolve()
    if FORBIDDEN_FILE.search(str(source)):
        raise ChatPageError("forbidden_file", f"{source.name} is never sent to a chat")
    data = source.read_bytes()
    digest = hashlib.sha256(data).hexdigest()
    staged = UPLOAD_ROOT / digest[:16] / source.name
    staged.parent.mkdir(parents=True, exist_ok=True)
    if not staged.exists() or hashlib.sha256(staged.read_bytes()).hexdigest() != digest:
        shutil.copyfile(source, staged)
        staged.chmod(0o600)
    return staged


class ChatGPTPage:
    """One ChatGPT tab, by its stable CDP target id."""

    def __init__(self, transport: Any, target_id: str):
        self.t, self.target_id = transport, target_id

    # ---------------------------------------------------------------- reading
    def exists(self) -> bool:
        try:
            tabs = self.t.tabs()
        except Exception:
            return True  # cannot tell; let the next read decide
        ids = {self.t._stable_id(tab) if hasattr(self.t, "_stable_id") else str(tab.get("targetId") or "")
               for tab in tabs}
        return self.target_id in ids

    def state(self) -> dict[str, Any]:
        for attempt in range(3):
            try:
                raw = self.t._run(["evaluate", "--target-id", self.target_id, "--fn", PAGE_STATE_FN], json_output=True)
                data = self.t._json(raw) if isinstance(raw, str) else raw
                break
            except Exception as exc:
                if getattr(exc, "kind", None):
                    raise
                if not self.exists():
                    reason = re.sub(r"https?://\S+", "<url>", " ".join(str(exc).split()))[:160]
                    raise ChatLost("tab_closed", f"the ChatGPT tab is gone ({type(exc).__name__}: {reason})") from None
                # This read only looks at the page, so it may repeat: on Duo Lu
                # one "Snapshot request has finished" hiccup ended whole seeds.
                if attempt < 2:
                    time.sleep(1.0 + attempt)
                    continue
                # Keep the browser's own reason: a bare exception name left a
                # Linux machine with 150 failed fits and nothing to act on.
                reason = re.sub(r"https?://\S+", "<url>", " ".join(str(exc).split()))[:200]
                raise ChatPageError("page_unreadable", f"{type(exc).__name__}: {reason}" if reason
                                    else type(exc).__name__) from None
        result = data.get("result") if isinstance(data, dict) else None
        if not isinstance(result, dict):
            raise ChatPageError("page_unreadable", "no page state")
        if not is_chat_url(result.get("url", "")):
            raise ChatLost("navigated_away", "the tab no longer shows ChatGPT")
        return result

    def _eval(self, fn: str) -> dict[str, Any]:
        raw = self.t._run(["evaluate", "--target-id", self.target_id, "--fn", fn], json_output=True)
        data = self.t._json(raw) if isinstance(raw, str) else raw
        result = data.get("result") if isinstance(data, dict) else None
        return result if isinstance(result, dict) else {}

    @property
    def where(self) -> str:
        return str(getattr(self.t, "WHERE", "the JobOS Chrome"))

    def check_blockers(self, state: dict[str, Any]) -> None:
        """A usage-limit banner is not a blocker: ChatGPT keeps answering with a lighter model."""
        if state.get("temporaryLimit"):
            raise ChatBlocked("temporary_limit", "ChatGPT reports a temporary limit preventing this chat from loading")
        if state.get("challenge"):
            raise ChatBlocked("challenge", f"ChatGPT shows a human-verification page; solve it in {self.where}")
        if state.get("loggedOut"):
            raise ChatBlocked("login_required", f"ChatGPT is signed out in {self.where}; sign in there once")
        if state.get("notFound"):
            raise ChatLost("conversation_gone", "ChatGPT cannot load this conversation (deleted or unavailable)")
        if state.get("full"):
            raise ChatLost("conversation_full", "this conversation reached ChatGPT's maximum length")

    def wait_ready(self) -> dict[str, Any]:
        """Wait for the composer. Never stays in a Temporary Chat: it would not be saved."""
        deadline = time.monotonic() + PAGE_READY_SECONDS
        left_temporary = False
        while True:
            try:
                state = self.state()
            except ChatPageError as exc:
                if isinstance(exc, ChatLost) or time.monotonic() > deadline:
                    raise
                time.sleep(POLL_SECONDS)
                continue
            self.check_blockers(state)
            if state.get("temporary"):
                if left_temporary:
                    raise ChatBlocked("temporary_only", "ChatGPT keeps opening a Temporary Chat; nothing was sent")
                self.t.navigate(self.target_id, NEW_CHAT_URL)
                left_temporary = True
                time.sleep(POLL_SECONDS)
                continue
            if state.get("composer"):
                return state
            if time.monotonic() > deadline:
                raise ChatPageError("page_not_ready", "the ChatGPT composer never appeared")
            time.sleep(POLL_SECONDS)

    def wait_new_chat(self) -> dict[str, Any]:
        """Wait for the composer of a new chat, then for the page to show no messages.
        Returns the last state either way; the caller refuses a chat that stays non-empty."""
        state = self.wait_ready()
        deadline = time.monotonic() + NEW_CHAT_SETTLE_SECONDS
        while state.get("userCount") and not conversation_url(state.get("url")) and time.monotonic() < deadline:
            time.sleep(POLL_SECONDS)
            state = self.wait_ready()
        return state

    def wait_loaded(self) -> dict[str, Any]:
        """After reopening a saved conversation by its URL: wait until its
        messages show. ChatLost("conversation_gone") when ChatGPT opens another
        page instead, or keeps showing a ready composer with no messages."""
        deadline = time.monotonic() + PAGE_READY_SECONDS
        elsewhere_since = empty_since = None
        while True:
            state = self.state()
            self.check_blockers(state)
            now = time.monotonic()
            here = conversation_url(state.get("url", ""))
            if here and state.get("userCount", 0) > 0:
                return state
            ready = bool(state.get("composer")) and not state.get("streaming")
            elsewhere_since = (elsewhere_since or now) if ready and not here else None
            empty_since = (empty_since or now) if ready and here else None
            if elsewhere_since and now - elsewhere_since > LOADED_ELSEWHERE_SECONDS:
                raise ChatLost("conversation_gone", "ChatGPT opened another page instead of this conversation")
            if empty_since and now - empty_since > LOADED_EMPTY_SECONDS:
                raise ChatLost("conversation_gone", "this conversation shows no messages")
            if now > deadline:
                raise ChatPageError("page_not_ready", "the conversation did not finish loading")
            time.sleep(POLL_SECONDS)

    # ---------------------------------------------------------------- files
    def attach(self, files: Sequence[Path]) -> None:
        if not files:
            return
        staged = [str(stage_file(Path(f))) for f in files]
        names = [Path(p).name for p in staged]
        scope = ["--target-id", self.target_id]
        inputs: dict[str, Any] = {}
        # One file per upload. chatgpt.com's document input need not be
        # `multiple`; given two files at once, Duo Lu's seeds kept one.
        for i, path in enumerate(staged):
            so_far = names[:i + 1]
            before = self.state().get("attachments", 0)
            attempted = False
            try:
                inputs = self._eval(PICK_FILE_INPUT_FN)
                element = f'input[{UPLOAD_MARK}="1"]' if inputs.get("ok") else 'input[type="file"]'
                self.t._run(["upload", path, "--element", element, *scope])
                attempted = True
            except Exception as exc:
                log.info("chat upload by file input refused (%s); trying the attach button", type(exc).__name__)
            if attempted:
                if self._wait_attached(before, so_far, quick=True):
                    continue
                state = self.state()
                if state.get("uploading") or state.get("attachments", 0) > before \
                        or self._names_shown([names[i]]) > 0:
                    # The input took the file and ChatGPT is still uploading it:
                    # the attach button now would attach it a second time.
                    if self._wait_attached(before, so_far, quick=False):
                        continue
                    raise ChatPageError("upload_failed", self._upload_report(names, so_far, inputs))
            self._attach_by_button([path], scope)
            if not self._wait_attached(before, so_far, quick=False):
                raise ChatPageError("upload_failed", self._upload_report(names, so_far, inputs))

    def _attached_names(self, names: Sequence[str]) -> dict[str, Any]:
        try:
            return self._eval(ATTACHED_NAMES_FN % json.dumps(list(names)))
        except Exception:
            return {}

    def _names_shown(self, names: Sequence[str]) -> int:
        try:
            return int(self._attached_names(names).get("shown", -1))
        except (TypeError, ValueError):
            return -1

    def _upload_report(self, names: Sequence[str], so_far: Sequence[str], inputs: dict[str, Any]) -> str:
        """What the page showed when a file did not attach, so the next failure
        says why instead of only that it failed."""
        try:
            state = self.state()
        except ChatPageError:
            state = {}
        self._raise_if_upload_refused(state)
        shown = self._attached_names(names)
        return (f"file {len(so_far)} of {len(names)} did not attach (file inputs {inputs.get('inputs', '?')}, "
                f"accept {inputs.get('accepts', '?')}, document input multiple {inputs.get('multiple', '?')}, "
                f"chips {state.get('attachments', '?')}, names shown {shown.get('shown', '?')}, "
                f"uploading {state.get('uploading', '?')}, send enabled {state.get('sendEnabled', '?')}, "
                f"composer shows {shown.get('text', '?')!r}, on screen {state.get('notice') or '-'!r}, "
                f"composer buttons {state.get('formButtons')})")[:900]

    @staticmethod
    def _raise_if_upload_refused(state: dict[str, Any]) -> None:
        """ChatGPT refusing a file is a wait, not a broken chat: on Duo Lu
        (2026-11-20) the app showed "Upload failed" and an upgrade offer, and
        each retry left one more failed file in the composer."""
        notice = str(state.get("notice") or "")
        if UPLOAD_REFUSED.search(notice):
            raise ChatBlocked("upload_cap", f"ChatGPT refused a file upload (on screen {notice[:120]!r})",
                              retry_at=datetime.now(timezone.utc) + timedelta(minutes=UPLOAD_CAP_MINUTES))

    def _attach_by_button(self, staged: list[str], scope: list[str]) -> None:
        from services.autofill.autofill_agent_v1 import parse_snapshot  # the pipeline's own snapshot reader
        self.t._run(["upload", *staged, "--timeout-ms", "60000", *scope])  # arm the next file chooser
        names = re.compile(r"(attach|add photos|add files|upload (a )?file|upload from computer|^\+$|add files and more)", re.I)
        for _ in range(2):  # the "+" button may open a menu that holds the real entry
            nodes = parse_snapshot(self.t.snapshot(self.target_id)) if hasattr(self.t, "snapshot") else []
            hits = [n for n in nodes if names.search(str(n.get("name") or n.get("label") or ""))
                    and str(n.get("role") or "") in {"button", "menuitem", "option", "link"}]
            clicked = False
            for hit in reversed(hits):
                try:
                    self.t._run(["click", str(hit["ref"]), *scope])
                    clicked = True
                    break
                except Exception as exc:
                    # The snapshot also lists hidden menu entries; the browser
                    # refuses those before acting ("Element e758 not found or
                    # not visible" ended a reply on Duo Lu), so try the next one.
                    if not re.search(r"not found or not visible|Unknown ref", str(exc), re.I):
                        raise
            if not clicked:
                break
            time.sleep(1.5)
            state = self.state()
            if state.get("attachments", 0) or state.get("uploading"):
                return

    def _wait_attached(self, before: int, names: Sequence[str], *, quick: bool) -> bool:
        """Whether the newest of ``names`` (the files attached so far) is in."""
        deadline = time.monotonic() + (20 if quick else UPLOAD_SECONDS)
        while time.monotonic() < deadline:
            state = self.state()
            if state.get("error") and re.search(r"upload", str(state["error"]), re.I):
                raise ChatPageError("upload_failed", str(state["error"])[:200])
            if state.get("attachments", 0) > before and not state.get("uploading"):
                return True
            # Chip markup changes; the file names the composer shows do not.
            # ChatGPT keeps Send disabled until every upload has finished; the
            # newer composer may keep it disabled while it holds no text, so a
            # shown name with nothing uploading counts too (the send itself
            # still waits for an enabled Send).
            if (state.get("sendEnabled") or not state.get("uploading")) and self._names_shown(names) >= len(names):
                return True
            time.sleep(POLL_SECONDS)
        return False

    # ---------------------------------------------------------------- model & effort
    def ensure_model_and_effort(self) -> None:
        """Confirm the selected model and effort in the current conversation."""
        if not enforce_model_effort():
            return
        want_model, want_effort = target_model(), target_effort().casefold()
        if not want_model and not want_effort:
            return
        skip = r"\b(?:mini|nano|instant|fast|upgrade|locked)\b"
        version = re.fullmatch(r"(?:gpt[- ]?)?(\d+(?:\.\d+)?)", want_model, re.I)
        pattern = (r"\bgpt[- ]?" + re.escape(version[1]) + r"(?![.\d])"
                   if version else re.escape(want_model))

        def open_menu() -> dict[str, Any]:
            for _ in range(2):
                self._eval(OPEN_PICKER_FN % json.dumps("model"))
                for _ in range(6):
                    time.sleep(0.15)
                    snap = self._eval(INSPECT_MODEL_MENU_FN)
                    if snap.get("open") and snap.get("models"):
                        return snap
            raise ChatPageError("model_menu_closed", "ChatGPT's model picker did not expose its model options")

        def model_selected(snap: dict[str, Any]) -> bool:
            selected = [item for item in snap.get("models", []) if item.get("checked")]
            if not want_model:
                return True
            if len(selected) != 1:
                return False
            label = str(selected[0].get("text") or "")
            return bool(not selected[0].get("disabled") and re.search(pattern, label, re.I)
                        and not re.search(skip, label, re.I))

        def effort_selected(snap: dict[str, Any]) -> bool:
            if not want_effort:
                return True
            status = str(snap.get("statusText") or "")
            if re.match(r"^" + re.escape(want_effort) + r"\b", status, re.I):
                return True
            return want_effort == "high" and bool(re.match(r"^3 of 3\b", status, re.I))

        try:
            snap = open_menu()
            if not model_selected(snap):
                picked = self._eval(SELECT_MENU_ITEM_FN % (json.dumps(pattern), json.dumps(skip)))
                if not picked.get("ok"):
                    reason = "unavailable" if picked.get("disabled") else "not found"
                    raise ChatPageError("model_not_confirmed", f"ChatGPT model {want_model} is {reason}")
                time.sleep(0.25)
                snap = open_menu()
                if not model_selected(snap):
                    raise ChatPageError("model_not_confirmed", f"ChatGPT did not select {want_model}")

            for _ in range(3):
                if effort_selected(snap):
                    break
                current, low, high = (snap.get(key) for key in ("effortValue", "effortMin", "effortMax"))
                if any(value is None for value in (current, low, high)):
                    break
                destinations = {"high": int(high), "medium": (int(low) + int(high)) // 2,
                                "low": int(low), "light": int(low)}
                desired = destinations.get(want_effort)
                if desired is None or int(current) == desired:
                    break
                key = "ArrowRight" if int(current) < desired else "ArrowLeft"
                if not self._eval(MOVE_EFFORT_FN % json.dumps(key)).get("ok"):
                    break
                time.sleep(0.25)
                snap = self._eval(INSPECT_MODEL_MENU_FN)
                if not snap.get("open"):
                    snap = open_menu()

            if not model_selected(snap):
                raise ChatPageError("model_not_confirmed", f"ChatGPT did not confirm {want_model} after setting effort")
            if not effort_selected(snap):
                status = snap.get("statusText") or snap.get("label") or "unknown"
                raise ChatPageError("effort_not_confirmed", f"ChatGPT did not confirm {want_effort} (current={status!r})")
            log.info("ChatGPT confirmed before send: %s / %s", want_model, snap.get("statusText"))
        finally:
            self._eval(CLOSE_MODEL_MENU_FN)

    # ---------------------------------------------------------------- one turn
    def send(self, text: str, files: Sequence[Path] = (), *, spill_dir: Path | None = None,
             on_sent: Callable[[dict[str, Any]], None] | None = None) -> Reply:
        """Send one message (with files) and return the finished reply.

        ``on_sent(state)`` runs as soon as ChatGPT accepted the message, so the
        caller can record the conversation URL and that the message went out."""
        state = self.state()
        self.check_blockers(state)
        if state.get("streaming"):
            self._wait_finished(state.get("assistantCount", 0) - 1)
        if state.get("composerText") or state.get("attachments"):
            cleared = self._eval(CLEAR_COMPOSER_FN)
            log.info("cleared the ChatGPT composer before a new message (%s file(s) removed, %s chars left)",
                     cleared.get("removed"), cleared.get("left"))
        files = list(files)
        if len(text) > MAX_TYPED_CHARS:
            spill = Path(spill_dir or "/tmp/openclaw/chat-spill")
            spill.mkdir(parents=True, exist_ok=True)
            lines = text.splitlines()
            head = "\n".join(lines[:2]) if len(lines) >= 2 and lines[1].startswith("[JobOS step ") else lines[0]
            name = f"message-{hashlib.sha256(text.encode()).hexdigest()[:12]}.md"
            (spill / name).write_text(text, encoding="utf-8")
            files.append(spill / name)
            # The step marker stays the first line, so a resumed run can recognise this message.
            text = (f"{head}\nThe full instructions for this step are in the attached file {name}. "
                    "Read all of it and follow it exactly, including its reply format.")
        if files:
            self.ensure_model_and_effort()
        for i in range(0, len(files), FILES_PER_MESSAGE):
            self.attach(files[i:i + FILES_PER_MESSAGE])
            if i + FILES_PER_MESSAGE < len(files):
                self._send_now("Reference files for this application (more follow). Reply only: OK")
        return self._send_now(text, on_sent=on_sent)

    def collect(self, marker: str) -> Reply | None:
        """The reply to an earlier message that began with ``marker`` and is the
        chat's last user message (a run that stopped between send and reply).
        None when the chat's last user message is something else: it never went out."""
        state = self.state()
        self.check_blockers(state)
        head = str(state.get("lastUserHead") or "")
        if not (head.startswith(marker) or f"\n{marker}" in head or f" {marker}" in head):
            return None
        if state.get("lastRole") == "assistant" and not state.get("streaming"):
            return Reply(text=str(state.get("lastText") or ""), blocks=list(state.get("blocks") or []),
                         url=str(state.get("url") or ""))
        answered = state.get("assistantCount", 0) - (1 if state.get("lastRole") == "assistant" else 0)
        return self._finish(answered)

    def _type_with_mentions(self, text: str) -> dict[str, Any]:
        mentions, rest = split_mentions(text)
        if not mentions:
            return self._eval(INSERT_TEXT_FN % json.dumps(rest))
        self._eval(INSERT_TEXT_FN % json.dumps(""))
        focused = self._eval(FOCUS_COMPOSER_FN)
        if not focused.get("ok"):
            return focused
        scope = ["--target-id", self.target_id]
        try:
            tok = mentions[0]
            self._eval(FOCUS_COMPOSER_FN)
            self.t._run(["type", tok, *scope])
            time.sleep(0.35)
            self.t._run(["press", "Space", *scope])
            time.sleep(0.25)
            if rest:
                return self._eval(APPEND_TEXT_FN % json.dumps("\n" + rest))
            return self._eval(FOCUS_COMPOSER_FN)
        except Exception:
            return self._eval(INSERT_TEXT_FN % json.dumps(rest or text))

    def _send_now(self, text: str, on_sent: Callable[[dict[str, Any]], None] | None = None) -> Reply:
        before = self.state()
        if not before.get("composer"):
            before = self.wait_ready()
        self.check_blockers(before)
        self.ensure_model_and_effort()
        users0, assistants0 = before.get("userCount", 0), before.get("assistantCount", 0)
        prev_text = str(before.get("lastText") or "")
        typed = self._type_with_mentions(text)
        if not typed.get("ok"):
            raise ChatPageError("composer_missing", str(typed.get("why") or "cannot type"))
        # Send stays disabled while an attached file is still uploading; a
        # click or Enter before that is ignored ("not accepted" on Duo Lu).
        ready_by = time.monotonic() + UPLOAD_SECONDS
        while time.monotonic() < ready_by:
            state = self.state()
            if state.get("sendEnabled") and not state.get("uploading"):
                break
            time.sleep(POLL_SECONDS)
        sent = False
        for _attempt in range(3):
            clicked = self._eval(CLICK_FN % json.dumps("send"))
            if not clicked.get("ok"):
                self.t._run(["press", "Enter", "--target-id", self.target_id])
            deadline = time.monotonic() + 15
            while time.monotonic() < deadline:
                state = self.state()
                if state.get("userCount", 0) > users0 or state.get("streaming"):
                    sent = True
                    if on_sent:
                        on_sent(state)
                    break
                time.sleep(1)
            if sent:
                break
        if not sent:
            state = self.state()
            self.check_blockers(state)
            self._raise_if_upload_refused(state)
            if state.get("error"):
                raise ChatPageError("send_refused", str(state["error"])[:200])
            raise ChatPageError("send_failed", (
                f"the message was not accepted by ChatGPT (typed {typed.get('length', '?')} of {len(text)} chars, "
                f"composer {state.get('composerText', '?')}, send enabled {state.get('sendEnabled', '?')}, "
                f"chips {state.get('attachments', '?')}, uploading {state.get('uploading', '?')}, "
                f"on screen {state.get('notice') or '-'!r}, composer buttons {state.get('formButtons')})")[:900])
        return self._finish(assistants0, prev_text=prev_text)

    def _finish(self, assistants0: int, *, prev_text: str = "") -> Reply:
        retries = 0
        while True:
            state = self._wait_finished(assistants0, prev_text=prev_text)
            if state.get("error") and not state.get("lastText") and state.get("retryButton") and retries < 2:
                retries += 1
                self._eval(CLICK_FN % json.dumps("retry"))
                continue
            if state.get("error") and state.get("assistantCount", 0) <= assistants0:
                kind = "too_long" if "too long" in str(state["error"]).lower() else "reply_error"
                raise ChatPageError(kind, str(state["error"])[:200])
            return Reply(text=str(state.get("lastText") or ""), blocks=list(state.get("blocks") or []),
                         url=str(state.get("url") or ""))

    def _wait_finished(self, assistants0: int, *, prev_text: str = "") -> dict[str, Any]:
        started = time.monotonic()
        last_text, last_change, stall_reported = None, time.monotonic(), False
        unreadable_since = None
        while True:
            try:
                state = self.state()
            except ChatLost:
                raise
            except ChatPageError:
                # A browser hiccup must not cut a reply that is still being written.
                unreadable_since = unreadable_since or time.monotonic()
                if time.monotonic() - unreadable_since > UNREADABLE_SECONDS:
                    raise
                time.sleep(POLL_SECONDS)
                continue
            unreadable_since = None
            self.check_blockers(state)
            text = state.get("lastText") or ""
            if text != last_text:
                last_text, last_change, stall_reported = text, time.monotonic(), False
            if state.get("streaming"):
                if not stall_reported and time.monotonic() - last_change > STALL_REPORT_SECONDS:
                    log.warning("ChatGPT reply unchanged for %ss while still streaming; still waiting",
                                STALL_REPORT_SECONDS)
                    stall_reported = True
                time.sleep(POLL_SECONDS)
                continue
            if state.get("continueButton"):
                self._eval(CLICK_FN % json.dumps("continue"))
                time.sleep(POLL_SECONDS)
                continue
            # The desktop renderer creates a blank assistant node before
            # the reply arrives. That placeholder is not a finished reply.
            new_reply = (bool(text or state.get("blocks"))
                         and (state.get("assistantCount", 0) > assistants0 or text != prev_text)
                         and state.get("lastRole") != "user")
            if new_reply and time.monotonic() - last_change >= STABLE_SECONDS:
                return state
            if not new_reply and state.get("error"):
                return state
            if not new_reply and time.monotonic() - started > NO_START_SECONDS:
                raise ChatPageError("no_reply", f"no reply started within {NO_START_SECONDS}s")
            time.sleep(POLL_SECONDS)
