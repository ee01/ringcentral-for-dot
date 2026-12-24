import unittest

import time

from dotsync import accept_dots, arm_pending, claim_pending, consume_injection_echo, mark_injected, release_claim
from loopguard import fingerprint


class DotsSyncTest(unittest.TestCase):
    def test_arm_skips_existing_inbox_until_a_later_message(self):
        state = {"inbox": [{"id": "old", "text": "before", "creationTime": "2026-12-22T00:00:00.000Z"}], "dots_claims": {}}
        self.assertEqual(arm_pending(state, "2026-12-22T01:00:00.000Z"), [])
        state["inbox"].append({"id": "new", "text": "after", "creationTime": "2026-12-22T02:00:00.000Z"})
        pending = arm_pending(state, "2026-12-22T03:00:00.000Z")
        self.assertEqual([item["id"] for item in pending], ["new"])

    def test_claim_and_injected_id_are_not_forwarded_again(self):
        state = {"inbox": [{"id": "inbox-1", "text": "hello", "creationTime": "2026-12-22T02:00:00.000Z"}], "dots_since": "2026-12-22T01:00:00.000Z", "dots_claims": {}}
        self.assertEqual(claim_pending(state, "inbox-1", "2026-12-22T02:00:01.000Z"), "ok")
        self.assertEqual(claim_pending(state, "inbox-1", "2026-12-22T02:00:02.000Z"), "claimed")
        self.assertEqual(arm_pending(state, "2026-12-22T02:00:03.000Z"), [])
        release_claim(state, "inbox-1")
        self.assertEqual(accept_dots(state, "dots-1"), "send")
        mark_injected(state, "dots-1", "inbox-1")
        self.assertEqual(accept_dots(state, "dots-1"), "skip")
        self.assertEqual(state["inbox"], [])
        self.assertTrue(consume_injection_echo(state, "dots-real", "hello", "user", time.time()))
        self.assertEqual(accept_dots(state, "dots-real"), "skip")
        self.assertFalse(consume_injection_echo(state, "dots-other", "different", "user", time.time()))
        self.assertEqual(accept_dots(state, "dots-other"), "send")
        self.assertFalse(consume_injection_echo(state, "dots-late", "hello", "user", time.time() + 1000))
        state["injection_echoes"].append(
            {"inboxId": "inbox-1", "fingerprint": fingerprint("later"), "until": time.time() - 1, "consumed": False}
        )
        self.assertFalse(consume_injection_echo(state, "dots-expired", "later", "user", time.time()))
        self.assertEqual(accept_dots(state, "dots-expired"), "send")

    def test_listen_cursor_starts_once_and_drops_earlier_service_account_mail(self):
        state = {
            "inbox": [{"id": "before", "text": "old", "creationTime": "2026-12-23T00:30:00.000Z"}],
            "dots_since": "2026-12-22T00:00:00.000Z",
            "dots_claims": {},
        }
        self.assertEqual(arm_pending(state, "2026-12-23T06:00:00.000Z"), [])
        self.assertEqual(state["sa_listen_from"], "2026-12-23T06:00:00.000Z")
        self.assertEqual(state["dots_since"], "2026-12-23T06:00:00.000Z")
        state["inbox"].append({"id": "after", "text": "new", "creationTime": "2026-12-23T07:00:00.000Z"})
        pending = arm_pending(state, "2026-12-23T08:00:00.000Z")
        self.assertEqual([item["id"] for item in pending], ["after"])
        self.assertEqual(state["sa_listen_from"], "2026-12-23T06:00:00.000Z")

    def test_stale_claim_can_be_retried_and_a_fresh_claim_cannot(self):
        state = {
            "inbox": [{"id": "inbox-1", "text": "hello", "creationTime": "2026-12-23T07:00:00.000Z"}],
            "sa_listen_from": "2026-12-23T06:00:00.000Z",
            "dots_since": "2026-12-23T06:00:00.000Z",
            "dots_claims": {},
        }
        self.assertEqual(claim_pending(state, "inbox-1", "2026-12-23T07:00:00.000Z"), "ok")
        self.assertEqual(arm_pending(state, "2026-12-23T07:01:00.000Z"), [])
        pending = arm_pending(state, "2026-12-23T07:04:00.000Z")
        self.assertEqual([item["id"] for item in pending], ["inbox-1"])


if __name__ == "__main__":
    unittest.main()
