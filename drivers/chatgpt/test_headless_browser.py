"""Real headless Chromium, synthetic ChatGPT-shaped page, no network or credentials."""
import os
from concurrent.futures import ThreadPoolExecutor
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch
import page_driver as driver
import worker

HTML = """<!doctype html><html><body>
<form><textarea id="prompt-textarea" name="prompt-textarea"></textarea>
<button type="button" data-testid="send-button">Send</button></form>
<div id="history"></div><script>
window.sends=0;
const composer=document.querySelector('#prompt-textarea');
document.querySelector('button').addEventListener('click',()=>{
  window.sends++;
  const u=document.createElement('div');
  u.setAttribute('data-message-author-role','user');
  u.innerText=composer.value;
  document.querySelector('#history').append(u);
  composer.value='';
  history.pushState({},'', '/c/12345678');
  const a=document.createElement('div');
  a.setAttribute('data-message-author-role','assistant');
  a.innerText='synthetic verified reply';
  document.querySelector('#history').append(a);
});
</script></body></html>"""

@unittest.skipUnless(os.getenv("OAB_TEST_REAL_BROWSER") == "1", "opt-in real browser fixture")
class RealHeadless(unittest.TestCase):
    def test_parallel_tabs_share_one_browser_and_close_independently(self):
        from playwright.sync_api import sync_playwright
        with tempfile.TemporaryDirectory() as tmp, sync_playwright() as owner:
            root = Path(tmp)
            port = worker.pick_free_port()
            pause, creation_lock = worker.AskPause(), threading.Lock()
            barrier = threading.Barrier(3, timeout=30)
            with worker.open_page(owner, root, "doctor", "chromium", port) as anchor:
                worker.wait_for_cdp(port)
                anchor.goto("about:blank")

                def ask(i):
                    with sync_playwright() as pw, worker.ask_page(pw, port, creation_lock, pause) as page:
                        page.evaluate("(n) => { window.askMarker = n; }", i)
                        barrier.wait()
                        return page.evaluate("window.askMarker")

                with ThreadPoolExecutor(max_workers=3) as pool:
                    self.assertEqual(list(pool.map(ask, range(3))), [0, 1, 2])
                # Query CDP, not the owner's potentially stale page event cache.
                session = anchor.context.new_cdp_session(anchor)
                try:
                    targets = session.send("Target.getTargets")["targetInfos"]
                    pages = [t for t in targets if t["type"] == "page"]
                    self.assertTrue(all(t["url"] == "about:blank" for t in pages))
                    self.assertLessEqual(len(pages), 2)  # anchor + optional startup tab
                    self.assertEqual(anchor.evaluate("1 + 1"), 2)
                finally:
                    session.detach()

    def test_send_and_durable_replay(self):
        from playwright.sync_api import sync_playwright
        with tempfile.TemporaryDirectory() as tmp, sync_playwright() as pw:
            ctx = pw.chromium.launch_persistent_context(
                str(Path(tmp)/"profile"), channel="chromium", headless=True)
            try:
                # All requests, including unexpected subresources, are intercepted.
                ctx.route("**/*", lambda route: route.fulfill(
                    status=200, content_type="text/html", body=HTML)
                    if route.request.url == "https://chatgpt.com/" else route.abort())
                page=ctx.new_page()
                transport=worker.HeadlessTransport(page)
                db=worker.open_db(Path(tmp))
                req={"conversationId":"c", "messageId":"m", "sender":"peer", "prompt":"Hello"}
                try:
                    with patch.object(driver.ChatGPTPage,"ensure_model_and_effort"), \
                         patch.object(driver,"STABLE_SECONDS",0), patch.object(driver,"POLL_SECONDS",0.01):
                        result=worker.execute_turn(db,transport,req)
                        self.assertEqual(result["reply"],"synthetic verified reply")
                        self.assertEqual(result["url"],"https://chatgpt.com/c/12345678")
                        self.assertEqual(page.evaluate("window.sends"),1)
                        self.assertEqual(worker.execute_turn(db,transport,req),result)
                        self.assertEqual(page.evaluate("window.sends"),1)
                finally:
                    db.close()
            finally:
                ctx.close()

if __name__ == "__main__":
    unittest.main()
