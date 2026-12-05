"""Select and prove a ChatGPT composer tool (@github, @websearch, @browser).

Ported from AppOS services/llm/chatgpt_tool_selection.py; the page JS is kept
verbatim. The composer text is never proof: only a non-editable mention token,
a selected tool control or its remove control counts, so a turn is never sent
with a literal, unselected "@github".
"""
from __future__ import annotations

import json
import time

from page_driver import COMPOSER_JS, CLEAR_COMPOSER_FN, STRIP_LITERAL_MENTION_FN

#: Menu labels per tool. "search" is too generic for menu matching alone; it is
#: accepted only together with the web-search names (as in AppOS).
NAMES = {
    "websearch": ["web search", "search the web", "search"],
    "github": ["github"],
    "browser": ["browser", "browse"],
}


class ToolSelectionError(RuntimeError):
    pass


_COMPOSER = COMPOSER_JS + r"""
  const plusSelector = 'button[data-composer-navigation-target="add-context"],button[data-testid="composer-plus-btn"],button[aria-label="Add files and more" i]';
  const composerRoot = editor => {
    for (let el = editor; el && el !== document.body; el = el.parentElement) {
      if (el.matches('form') || el.querySelector(plusSelector)) return el;
    }
    return null;
  };
"""

_MENU_SELECTOR = (
    '[role="listbox"],[role="menu"],[role="dialog"],'
    '[data-testid*="mention" i],[data-radix-popper-content-wrapper],'
    '[data-composer-overlay-floating-ui],[data-mention-list-scroll-area],'
    '[data-state="open"][data-side]'
)

# Never consider the composer text itself proof of a tool selection.
# Only recognize a non-editable mention token, a selected tool toggle, or
# an explicit removal control for the selected tool, scoped to the composer.
_OBSERVE = r"""() => {
  const names = %s;
  const norm = x => String(x || '').trim().toLowerCase().replace(/\s+/g, ' ');
  const visible = e => !!e && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
  __COMPOSER__
  const editor = findComposer();
  if (!visible(editor)) return {selected:false, reason:'composer_missing'};
  const form = composerRoot(editor);
  const match = e => [e.getAttribute('aria-label'), e.getAttribute('title'), e.getAttribute('data-name'), e.getAttribute('data-label'), e.innerText].some(t => names.includes(norm(t)));
  const token = [...editor.querySelectorAll('[contenteditable="false"]')].find(e => visible(e) && match(e));
  if (token) return {selected:true, proof:'noneditable_mention'};
  if (form) {
    const toggle = [...form.querySelectorAll('button,[role="button"],[role="switch"]')].find(e => visible(e) && !editor.contains(e) && (e.getAttribute('aria-pressed') === 'true' || e.getAttribute('aria-checked') === 'true' || e.getAttribute('data-state') === 'on') && match(e));
    if (toggle) return {selected:true, proof:'selected_tool_control'};
    const remove = [...form.querySelectorAll('button,[role="button"]')].find(e => visible(e) && !editor.contains(e) && names.some(n => norm(e.getAttribute('aria-label') || e.getAttribute('title')).includes('remove ' + n)));
    if (remove) return {selected:true, proof:'remove_tool_control'};
  }
  return {selected:false, reason:'no_visible_selection_evidence'};
}""".replace("__COMPOSER__", _COMPOSER)

_OPEN_PLUS = r"""() => {
  const visible=e=>!!e&&e.getClientRects().length>0&&getComputedStyle(e).visibility!=='hidden';
  __COMPOSER__
  const root=composerRoot(findComposer());
  if(!root)return {ok:false,reason:'no_composer_toolbar'};
  const hits=[...root.querySelectorAll(plusSelector)].filter(e=>visible(e)&&!e.disabled);
  if(hits.length!==1)return {ok:false,reason:'plus_not_unique',count:hits.length};
  if(hits[0].getAttribute('aria-expanded')!=='true')hits[0].click();
  return {ok:true};
}""".replace("__COMPOSER__", _COMPOSER)

_PICK_MENTION = (r"""() => {
  const names=%s;
  const norm=x=>String(x||'').trim().toLowerCase().replace(/\s+/g,' ');
  const visible=e=>!!e&&e.getClientRects().length>0&&getComputedStyle(e).visibility!=='hidden';
  const menus=[...document.querySelectorAll('__MENU_SELECTOR__')].filter(visible);
  const all=[...new Set(menus.flatMap(m=>[...m.querySelectorAll('[role="option"],[role="menuitem"],[role="menuitemradio"],[role="menuitemcheckbox"],button')]))];
  const label = e => [...e.querySelectorAll('[data-menu-row-content] span')]
    .find(span => !span.children.length && span.textContent.trim())?.textContent;
  const matches=all.filter(e=>visible(e)&&!e.disabled&&e.getAttribute('aria-disabled')!=='true'&&[e.getAttribute('aria-label'),e.getAttribute('title'),label(e),...(e.innerText||'').split('\n')].some(t=>names.includes(norm(t))));
  const hits=matches.filter(e=>!matches.some(x=>x!==e&&x.contains(e)));
  if(hits.length!==1)return {picked:false,popup:menus.length>0,count:hits.length};
  const hit=hits[0];
  hit.scrollIntoView({block:'nearest'});
  if (!['aria-checked','aria-pressed'].some(attr=>hit.getAttribute(attr)==='true')) {
    const active = document.activeElement;
    if (hit.id && active?.getAttribute('aria-activedescendant') === hit.id) {
      active.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Enter', code: 'Enter', bubbles: true, cancelable: true,
      }));
    } else {
      hit.click();
    }
  }
  return {picked:true,count:1,menus:menus.length};
}""").replace("__MENU_SELECTOR__", _MENU_SELECTOR)


def selected(page, tool):
    return page._eval(_OBSERVE % json.dumps(NAMES[tool]))


def _poll(fn, accept, seconds=3.0, interval=0.15):
    end = time.monotonic() + seconds
    while True:
        result = fn()
        if accept(result) or time.monotonic() >= end:
            return result
        time.sleep(interval)


def activate(page, keyboard, tool):
    """Insert one mention (or open "+" for web search), pick its single exact menu item,
    and return the observed proof; on any doubt clear the composer and raise."""
    if tool not in NAMES:
        raise ToolSelectionError(f"unsupported tool {tool}")
    current = selected(page, tool)
    if current.get("selected"):
        return current
    try:
        keyboard.press("Escape")
        page._eval(CLEAR_COMPOSER_FN)
        if tool == "websearch":
            opened = page._eval(_OPEN_PLUS)
            if not opened.get("ok"):
                raise ToolSelectionError(f"plus menu failed: {opened}")
        else:
            keyboard.insert_text("@" + tool)
        picked = _poll(lambda: page._eval(_PICK_MENTION % json.dumps(NAMES[tool])), lambda r: r.get("picked"))
        if not picked.get("picked"):
            raise ToolSelectionError(f"{tool}: no unique selectable menu item (matches={picked.get('count')})")
        proof = _poll(lambda: selected(page, tool), lambda r: r.get("selected"))
        if not proof.get("selected"):
            raise ToolSelectionError(f"{tool}: selected UI state not observed ({proof.get('reason')})")
        return proof
    except Exception:
        try:
            keyboard.press("Escape")
            page._eval(STRIP_LITERAL_MENTION_FN % json.dumps("@" + tool))
            page._eval(CLEAR_COMPOSER_FN)
        except Exception:
            pass
        raise
