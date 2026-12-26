import contextlib
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import Mock, patch
import worker

class Contracts(unittest.TestCase):
    def setUp(self):
        self.req = {"conversationId":"c", "messageId":"m", "sender":"a", "prompt":"hello"}

    def test_required_tool_fails_closed(self):
        for req in ({**self.req,"requiredTool":"github"}, {**self.req,"prompt":"@github\nread"}):
            with self.assertRaises(worker.Blocked):
                worker.validate_request(req)

    def test_marker_is_exact(self):
        marker = worker.marker_for(self.req)
        self.assertTrue(worker.marker_matches({"lastUserHead":marker+"\nhello"}, marker))
        self.assertFalse(worker.marker_matches({"lastUserHead":"x "+marker}, marker))
        self.assertNotEqual(marker, worker.marker_for({**self.req,"messageId":"other"}))

    def test_origin_and_scope(self):
        for url in ("http://chatgpt.com/", "https://evil.chatgpt.com/", "https://chatgpt.com@evil.com/"):
            with self.assertRaises(worker.Blocked):
                worker.safe_chat_url(url)

    def test_uncertain_send_is_never_replayed(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = worker.open_db(Path(tmp))
            with db:
                db.execute("INSERT INTO turns VALUES (?,?,?,?,?,?,NULL)",
                           ("m","c",worker.digest(self.req),worker.marker_for(self.req),"pending",None))
            transport = Mock()
            with self.assertRaisesRegex(worker.Blocked,"manual_reconciliation_required"):
                worker.execute_turn(db,transport,self.req)
            transport.navigate.assert_not_called()
            with self.assertRaisesRegex(worker.Blocked,"prior_turn_unresolved"):
                worker.execute_turn(db,transport,{**self.req,"messageId":"m2"})
            with self.assertRaisesRegex(worker.Blocked,"message_id_collision"):
                worker.execute_turn(db,transport,{**self.req,"prompt":"different"})
            db.close()

    def test_saved_reply_is_replayed_without_browser(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = worker.open_db(Path(tmp))
            with db:
                db.execute("INSERT INTO turns VALUES (?,?,?,?,?,?,?)",
                           ("m","c",worker.digest(self.req),worker.marker_for(self.req),"done",
                            "https://chatgpt.com/c/12345678","answer"))
            transport=Mock()
            self.assertEqual(worker.execute_turn(db,transport,self.req)["reply"],"answer")
            transport.navigate.assert_not_called()
            db.close()

    def test_shared_thread_rotates_after_forty_turns(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = worker.open_db(Path(tmp))
            conv, url = "gpt-project", "https://chatgpt.com/c/12345678"
            worker.bind_conversation(db, conv, url)
            with db:
                for i in range(40):
                    db.execute("INSERT INTO turns VALUES (?,?,?,?,?,?,?)",
                               (str(i), conv, "fingerprint", "marker", "done", url, "reply"))
            transport = Mock()
            with patch.object(worker.driver, "ChatGPTPage") as page:
                page.return_value.wait_new_chat.side_effect = worker.Blocked("stop_before_send")
                with self.assertRaisesRegex(worker.Blocked, "stop_before_send"):
                    worker.execute_turn(db, transport, {**self.req, "conversationId": conv, "chatUrl": url})
            transport.navigate.assert_called_once_with(worker.TARGET, worker.driver.NEW_CHAT_URL)
            self.assertIsNone(db.execute("SELECT url FROM conversations WHERE id=?", (conv,)).fetchone())
            with self.assertRaises(worker.Blocked):
                worker.bind_conversation(db, "gpt-other", url)
            db.close()

    def test_full_thread_rotates_without_replaying_failed_turn(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = worker.open_db(Path(tmp))
            conv, url = "gpt-project", "https://chatgpt.com/c/12345678"
            req = {**self.req, "conversationId": conv}
            worker.bind_conversation(db, conv, url)
            transport = Mock()
            with patch.object(worker.driver, "ChatGPTPage") as page:
                page.return_value.wait_loaded.side_effect = worker.Blocked("conversation_full")
                with self.assertRaisesRegex(worker.Blocked, "conversation_full"):
                    worker.execute_turn(db, transport, req)
                self.assertIsNone(db.execute("SELECT url FROM conversations WHERE id=?", (conv,)).fetchone())
                page.return_value.wait_new_chat.side_effect = worker.Blocked("stop_before_send")
                with self.assertRaisesRegex(worker.Blocked, "stop_before_send"):
                    worker.execute_turn(db, transport, {**req, "messageId": "next"})
                transport.navigate.assert_called_with(worker.TARGET, worker.driver.NEW_CHAT_URL)
            worker.bind_conversation(db, conv, "https://chatgpt.com/c/87654321")
            transport.reset_mock()
            with self.assertRaisesRegex(worker.Blocked, "conversation_full"):
                worker.execute_turn(db, transport, req)
            transport.navigate.assert_not_called()
            self.assertEqual(db.execute("SELECT url FROM conversations WHERE id=?", (conv,)).fetchone()["url"],
                             "https://chatgpt.com/c/87654321")
            db.close()

    def test_profile_lock_still_excludes_external_workers(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(worker,"ROOT",Path(tmp)):
            with worker.locked_profile("a"*64):
                with self.assertRaisesRegex(worker.Blocked,"profile_busy"):
                    with worker.locked_profile("a"*64):
                        pass

    def test_service_lease_still_excludes_second_provider(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(worker, "ROOT", Path(tmp)):
            with worker.service_lease("a"*64):
                with self.assertRaisesRegex(worker.Blocked, "provider_already_running"):
                    with worker.service_lease("a"*64):
                        pass

    def test_auth_latch_stops_every_transport_without_retry(self):
        pause = worker.AskPause()
        page1, page2 = Mock(), Mock()
        page1.url = "https://chatgpt.com/"
        page1.evaluate.return_value = {"challenge": True}
        page2.url = "https://chatgpt.com/"
        t1 = worker.HeadlessTransport(page1, pause)
        t2 = worker.HeadlessTransport(page2, pause)
        args = ["evaluate", "--target-id", worker.TARGET, "--fn", worker.driver.PAGE_STATE_FN]
        with self.assertRaisesRegex(worker.Blocked, "challenge"):
            t1._run(args)
        with self.assertRaisesRegex(worker.Blocked, "challenge"):
            worker.driver.ChatGPTPage(t1, worker.TARGET).state()
        self.assertEqual(worker.failure_kind(worker.Blocked("challenge")), "challenge")
        Error = type("Error", (Exception,), {"__module__": "playwright._impl._errors"})
        self.assertEqual(worker.failure_kind(Error("Page.goto: net::ERR_CONNECTION_RESET at https://private.invalid/secret")),
                         "page_goto_err_connection_reset")
        self.assertEqual(pause.stop("login_required"), "challenge")
        with self.assertRaisesRegex(worker.Blocked, "challenge"):
            t2._run(["evaluate", "--target-id", worker.TARGET, "--fn",
                     worker.driver.CLICK_FN % '"send"'])
        page2.evaluate.assert_not_called()
        self.assertEqual(t2.tabs(), [])
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            worker.AskPause(root).stop("challenge")
            restarted = worker.AskPause(root)
            self.assertEqual(restarted.reason, "challenge")
            with self.assertRaisesRegex(worker.Blocked, "challenge"):
                restarted.check()

    def test_repeated_page_failure_engages_brake(self):
        brake, failed = worker.RepeatBrake(), {"ok": False, "kind": "send_not_ready"}
        for result in (failed, failed, {"ok": True}, failed, failed, {"ok": False, "kind": "invalid_request"}):
            brake.record(result)
        self.assertFalse(brake.engaged())
        brake.record(failed)
        self.assertTrue(brake.engaged())

    def test_login_redirect_latches_before_conversation_mismatch(self):
        pause = worker.AskPause()
        page = Mock()
        page.url = "https://chatgpt.com/auth/login"
        transport = worker.HeadlessTransport(page, pause)
        transport.expected = "https://chatgpt.com/c/12345678"
        with self.assertRaisesRegex(worker.Blocked, "login_required"):
            transport._run(["evaluate", "--target-id", worker.TARGET, "--fn",
                            worker.driver.PAGE_STATE_FN])
        self.assertEqual(pause.reason, "login_required")
        page.evaluate.assert_not_called()

    def test_each_ask_closes_only_its_verified_cdp_target(self):
        pw, browser, ctx, session, page = (Mock() for _ in range(5))
        pw.chromium.connect_over_cdp.return_value = browser
        browser.contexts = [ctx]
        browser.new_browser_cdp_session.return_value = session
        created = Mock(value=page)
        ctx.expect_page.side_effect = lambda **_: contextlib.nullcontext(created)
        ctx.new_cdp_session.return_value.send.return_value = {"targetInfo": {"targetId": "own"}}
        session.send.side_effect = lambda method, *_: (
            {"targetId": "own"} if method == "Target.createTarget" else {"success": True})
        with self.assertRaisesRegex(RuntimeError, "turn failed"):
            with worker.ask_page(pw, 12345, threading.Lock(), worker.AskPause()) as actual:
                self.assertIs(actual, page)
                raise RuntimeError("turn failed")
        session.send.assert_any_call("Target.closeTarget", {"targetId": "own"})
        browser.close.assert_called_once_with()
        page.close.assert_not_called()

    def test_target_mismatch_never_yields_or_closes_sibling(self):
        pw, browser, ctx, session, page = (Mock() for _ in range(5))
        pw.chromium.connect_over_cdp.return_value = browser
        browser.contexts = [ctx]
        browser.new_browser_cdp_session.return_value = session
        ctx.expect_page.side_effect = lambda **_: contextlib.nullcontext(Mock(value=page))
        ctx.new_cdp_session.return_value.send.return_value = {"targetInfo": {"targetId": "sibling"}}
        session.send.side_effect = lambda method, *_: (
            {"targetId": "own"} if method == "Target.createTarget" else {"success": True})
        with self.assertRaisesRegex(worker.Blocked, "wrong_target"):
            with worker.ask_page(pw, 12345, threading.Lock(), worker.AskPause()):
                self.fail("wrong tab yielded")
        session.send.assert_any_call("Target.closeTarget", {"targetId": "own"})
        browser.close.assert_called_once_with()
        page.close.assert_not_called()

    def test_cdp_connection_closes_even_if_session_creation_fails(self):
        pw, browser = Mock(), Mock()
        pw.chromium.connect_over_cdp.return_value = browser
        browser.contexts = [Mock()]
        browser.new_browser_cdp_session.side_effect = RuntimeError("session failed")
        with self.assertRaisesRegex(RuntimeError, "session failed"):
            with worker.ask_page(pw, 12345, threading.Lock(), worker.AskPause()):
                self.fail("page yielded")
        browser.close.assert_called_once_with()

    def test_service_settles_journal_without_cdp(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            with contextlib.closing(worker.open_db(root)) as db, patch.object(worker, "ask_page") as page:
                def run(req):
                    return worker.service_turn(root, 12345, threading.Lock(), worker.AskPause(), req)
                with db:
                    db.execute("INSERT INTO turns VALUES (?,?,?,?,?,?,?)",
                               ("m", "c", worker.digest(self.req), worker.marker_for(self.req),
                                "pending", None, None))
                self.assertEqual(run(self.req)["kind"], "manual_reconciliation_required")
                self.assertEqual(run(self.req)["kind"], "turn_abandoned")
                self.assertEqual(db.execute("SELECT note FROM turn_failures WHERE id='m'").fetchone()[0], "manual_reconciliation_required")
                self.assertEqual(db.execute("SELECT count(*) FROM turns WHERE status='pending'").fetchone()[0], 0)
                collision = run({**self.req, "prompt": "different"})
                self.assertEqual(collision["kind"], "message_id_collision")
                self.assertFalse(collision["uncertain"])
                with db:
                    db.execute("UPDATE turns SET status='failed' WHERE id='m'")
                self.assertEqual(run(self.req)["kind"], "conversation_full")
                with db:
                    db.execute("UPDATE turns SET status='done', reply='answer' WHERE id='m'")
                self.assertEqual(run(self.req)["reply"], "answer")
                page.assert_not_called()

    def test_conversation_cannot_bind_to_two_threads(self):
        with tempfile.TemporaryDirectory() as tmp:
            db=worker.open_db(Path(tmp))
            worker.bind_url(db,"a","m","https://chatgpt.com/c/12345678")
            with self.assertRaises(worker.Blocked):
                worker.bind_url(db,"b","m2","https://chatgpt.com/c/12345678")
            db.close()

if __name__ == "__main__":
    unittest.main()
