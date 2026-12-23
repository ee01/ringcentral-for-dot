import unittest

from loopguard import apply_post, classify, remember_outbound, seed_seen


def post(post_id, creator, text="hello"):
    return {"id": post_id, "creatorId": creator, "text": text, "creationTime": "t"}


class LoopGuardTest(unittest.TestCase):
    def test_target_message_is_forwarded(self):
        self.assertEqual(classify(post("1", "target"), "self", "target", [], 100), "forward")

    def test_service_account_message_is_dropped(self):
        self.assertEqual(classify(post("1", "self"), "self", "target", [], 100), "drop:from_self")

    def test_other_person_and_empty_are_dropped(self):
        self.assertEqual(classify(post("1", "other"), "self", "target", [], 100), "drop:not_target")
        self.assertEqual(classify(post("2", "target", "  "), "self", "target", [], 100), "drop:empty")

    def test_mirror_is_not_forwarded_before_or_after_id_is_known(self):
        outbound = []
        record = remember_outbound(outbound, "from dots", "target", now=100)
        raced = post("m1", "target", "from dots")
        self.assertEqual(classify(raced, "self", "target", outbound, 120), "drop:mirror")
        record["id"] = "m1"
        self.assertEqual(classify(raced, "self", "target", outbound, 1000), "drop:own_id")

    def test_same_text_from_target_forwards_after_the_mirror_window(self):
        outbound = []
        remember_outbound(outbound, "from dots", "target", now=100, ttl=600)
        later = post("u2", "target", "from dots")
        self.assertEqual(classify(later, "self", "target", outbound, 701), "forward")

    def test_failed_mirror_can_be_cancelled_so_a_real_reply_survives(self):
        outbound = []
        record = remember_outbound(outbound, "from dots", "target", now=100)
        outbound.remove(record)
        self.assertEqual(
            classify(post("u1", "target", "from dots"), "self", "target", outbound, 110),
            "forward",
        )

    def test_seed_does_not_enqueue_history_and_later_posts_do(self):
        state = {"self_id": "self", "target_id": "target", "seen": [], "inbox": [], "outbound": []}
        self.assertEqual(seed_seen(state, [post("old", "target")]), 1)
        self.assertEqual(apply_post(state, post("old", "target"), 10), "seen")
        self.assertEqual(state["inbox"], [])
        self.assertEqual(apply_post(state, post("new", "target", "ping"), 10), "forward")
        self.assertEqual(state["inbox"][0]["text"], "ping")
        self.assertEqual(apply_post(state, post("new", "target", "ping"), 10), "seen")


if __name__ == "__main__":
    unittest.main()
