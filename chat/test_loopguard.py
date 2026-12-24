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

    def test_target_fingerprint_alone_does_not_drop_a_different_post(self):
        outbound = []
        record = remember_outbound(outbound, "from dots", "target", now=100)
        raced = post("m1", "target", "from dots")
        self.assertEqual(classify(raced, "self", "target", outbound, 120), "forward")
        record["id"] = "m1"
        self.assertEqual(classify(raced, "self", "target", outbound, 1000), "drop:own_id")

    def test_same_text_from_target_stays_forwardable(self):
        outbound = []
        remember_outbound(outbound, "from dots", "target", now=100, ttl=600)
        later = post("u2", "target", "from dots")
        self.assertEqual(classify(later, "self", "target", outbound, 120), "forward")
        self.assertEqual(classify(later, "self", "target", outbound, 701), "forward")

    def test_service_author_is_dropped_even_when_the_text_matches(self):
        self.assertEqual(
            classify(post("s1", "self", "from dots"), "self", "target", [], 110),
            "drop:from_self",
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
