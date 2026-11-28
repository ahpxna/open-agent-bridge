import tempfile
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
                page.return_value.wait_ready.side_effect = worker.Blocked("stop_before_send")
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
                page.return_value.wait_ready.side_effect = worker.Blocked("stop_before_send")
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

    def test_profile_lock(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(worker,"ROOT",Path(tmp)):
            with worker.locked_profile("a"*64):
                with self.assertRaisesRegex(worker.Blocked,"profile_busy"):
                    with worker.locked_profile("a"*64):
                        pass

    def test_conversation_cannot_bind_to_two_threads(self):
        with tempfile.TemporaryDirectory() as tmp:
            db=worker.open_db(Path(tmp))
            worker.bind_url(db,"a","m","https://chatgpt.com/c/12345678")
            with self.assertRaises(worker.Blocked):
                worker.bind_url(db,"b","m2","https://chatgpt.com/c/12345678")
            db.close()

if __name__ == "__main__":
    unittest.main()
