import json
import threading
import unittest

from loopguard import apply_post
from mirror import (
    PHASE1_IDENTITY,
    correlate_lost_send,
    create_body_identifies_send,
    default_mirror_identity,
    finish_mirror,
    phase_identity,
    prepare_mirror,
    recover_after_restart,
    run_dots_mirror,
    run_mirror,
)
from test_mirror import bound_state, event, marked, memory, post, service_config, user_body, user_config


MARKED = marked("hello")


def poster(calls, message_id):
    def send(chat_id, text):
        calls.append((chat_id, text))
        return ("sent", message_id)
    return send


class OfficialCorrelationTest(unittest.TestCase):
    def test_official_create_body_has_no_send_identifier(self):
        official = {"text": "hello", "parentPostId": "", "threadId": "", "attachments": []}
        self.assertFalse(create_body_identifies_send(official))
        self.assertEqual(
            correlate_lost_send({"id": "later-1", "creatorId": "esone", "text": "hello", "creationTime": "t"}),
            "unresolved",
        )

    def test_saved_post_id_correlates_and_same_text_does_not(self):
        created = {"id": "6401972207624", "creatorId": "esone", "text": "hello"}
        self.assertEqual(correlate_lost_send({"id": "6401972207624", "text": "hello"}, created), "same")
        self.assertEqual(correlate_lost_send({"id": "other-9", "creatorId": "esone", "text": "hello"}, created), "different")

    def test_lost_response_and_concurrent_duplicate_do_not_identify_the_post(self):
        later = {"id": "late-1", "creatorId": "esone", "text": "hello", "creationTime": "t", "chatId": "direct-1"}
        self.assertEqual(correlate_lost_send(later, None), "unresolved")
        duplicate = {"errorCode": "CMN-304", "message": "Duplicate concurrent request. Try again later"}
        self.assertEqual(correlate_lost_send(later, duplicate), "unresolved")
        self.assertNotIn("RCRequestId", later)
        official_event = {
            "eventType": "PostAdded",
            "id": "637468356",
            "type": "TextMessage",
            "text": "hello",
            "creatorId": "esone",
            "groupId": "direct-1",
            "creationTime": "2017-02-05T12:00:00Z",
            "lastModifiedTime": "2017-02-05T12:00:00Z",
            "attachments": [],
            "activity": None,
            "title": None,
            "iconUri": None,
            "iconEmoji": None,
            "mentions": None,
        }
        self.assertEqual(correlate_lost_send(official_event, None), "unresolved")
        self.assertEqual(correlate_lost_send(official_event, {"errorCode": "CMN-304"}), "unresolved")

    def test_user_identity_cannot_drop_a_late_echo_without_dropping_a_real_message(self):
        state = bound_state()
        config = dict(user_config(), identity_verified=True)
        prepared = prepare_mirror(state, event("evt-user", "hello"), config, 10)
        finish_mirror(state, prepared["sourceEventId"], ("unknown", ""), 11)
        echo = apply_post(state, post("late-echo", "esone", "hello"), 20)
        real = apply_post(state, post("real-user", "esone", "hello"), 21)
        self.assertEqual(echo, "forward")
        self.assertEqual(real, "forward")
        self.assertEqual([item["id"] for item in state["inbox"]], ["late-echo", "real-user"])


class ServiceAttributedAcceptance(unittest.TestCase):
    def test_phase1_recommendation_is_service_attributed_and_switch_stays_off(self):
        self.assertEqual(PHASE1_IDENTITY, "service_attributed")
        self.assertEqual(default_mirror_identity(None), "service_attributed")
        self.assertEqual(default_mirror_identity("  "), "service_attributed")
        state = bound_state()
        calls = []
        result = run_mirror(
            state,
            event(),
            service_config() | {"mirror": False},
            lambda: (_ for _ in ()).throw(AssertionError("identify")),
            poster(calls, "rc-1"),
            10,
            memory(state),
        )
        self.assertEqual(result["error"], "mirror_disabled")
        self.assertEqual(calls, [])
        self.assertEqual(state["inbox"], [])
        self.assertNotIn("mirrors", state)

    def test_unknown_late_echo_stays_out_and_same_text_user_message_enters(self):
        state = bound_state()
        calls = []

        def explode(chat_id, text):
            calls.append((chat_id, text))
            raise TimeoutError("lost response")

        first = run_mirror(state, event("evt-1", "hello"), service_config(), None, explode, 10, memory(state))
        self.assertEqual(first["error"], "mirror_unknown")
        self.assertEqual(calls, [("direct-1", MARKED)])
        self.assertEqual(apply_post(state, post("late-echo", "sa", MARKED), 20), "drop:from_self")
        self.assertEqual(apply_post(state, post("user-real", "esone", "hello"), 21), "forward")
        self.assertEqual(apply_post(state, post("user-marked", "esone", MARKED), 22), "forward")
        again = run_mirror(state, event("evt-1", "hello"), service_config(), None, explode, 23, memory(state))
        self.assertEqual(again["error"], "mirror_unknown")
        self.assertEqual(len(calls), 1)
        self.assertEqual([item["id"] for item in state["inbox"]], ["user-real", "user-marked"])

    def test_same_text_events_each_send_once_and_neither_echo_returns(self):
        state = bound_state()
        calls = []
        ids = iter(["rc-a", "rc-b"])

        def send(chat_id, text):
            calls.append((chat_id, text))
            return ("sent", next(ids))

        first = run_mirror(state, event("evt-a", "hello"), service_config(), None, send, 10, memory(state))
        second = run_mirror(state, event("evt-b", "hello"), service_config(), None, send, 11, memory(state))
        replay = run_mirror(state, event("evt-a", "hello"), service_config(), None, send, 12, memory(state))
        self.assertEqual(first["rcMessageId"], "rc-a")
        self.assertEqual(second["rcMessageId"], "rc-b")
        self.assertEqual(replay["rcMessageId"], "rc-a")
        self.assertEqual(calls, [("direct-1", MARKED), ("direct-1", MARKED)])
        self.assertEqual(apply_post(state, post("rc-a", "sa", MARKED), 13), "seen")
        self.assertEqual(apply_post(state, post("rc-b", "sa", MARKED), 14), "seen")
        self.assertEqual(apply_post(state, post("user-1", "esone", "hello"), 15), "forward")
        self.assertEqual([item["id"] for item in state["inbox"]], ["user-1"])

    def test_restart_does_not_resend_and_still_drops_the_late_echo(self):
        state = bound_state()
        disk = {"state": json.loads(json.dumps(state))}
        calls = []

        def persist(mutate):
            current = json.loads(json.dumps(disk["state"]))
            result = mutate(current)
            disk["state"] = current
            return result

        prepared = persist(lambda current: prepare_mirror(current, event("evt-r", "hello"), service_config(), 10))
        self.assertEqual(prepared["action"], "send")
        recovered = json.loads(json.dumps(disk["state"]))
        self.assertTrue(recover_after_restart(recovered, 11))
        disk["state"] = recovered
        replay = run_mirror(disk["state"], event("evt-r", "hello"), service_config(), None, poster(calls, "rc-r"), 12, persist)
        self.assertEqual(replay["error"], "mirror_unknown")
        self.assertEqual(calls, [])
        self.assertEqual(apply_post(disk["state"], post("late-echo", "sa", MARKED), 13), "drop:from_self")
        self.assertEqual(apply_post(disk["state"], post("user-real", "esone", "hello"), 14), "forward")
        self.assertEqual([item["id"] for item in disk["state"]["inbox"]], ["user-real"])

    def test_two_paths_concurrently_keep_user_messages_and_drop_service_echoes(self):
        state = bound_state()
        lock = threading.Lock()
        started = threading.Barrier(2)
        inbound = {}

        def mirror_path():
            with lock:
                decision = prepare_mirror(state, event("evt-m", "hello"), service_config(), 10)
            started.wait()
            with lock:
                inbound["finish"] = finish_mirror(state, decision["sourceEventId"], ("unknown", ""), 12)

        def inbound_path():
            started.wait()
            with lock:
                inbound["during-user"] = apply_post(state, post("during-user", "esone", "hello"), 11)
                inbound["during-echo"] = apply_post(state, post("during-echo", "sa", MARKED), 11)

        threads = [threading.Thread(target=mirror_path), threading.Thread(target=inbound_path)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(inbound["finish"]["error"], "mirror_unknown")
        self.assertEqual(inbound["during-user"], "forward")
        self.assertIn(inbound["during-echo"], ("hold:mirror_echo", "drop:from_self", "seen"))
        self.assertEqual(apply_post(state, post("late-echo", "sa", MARKED), 13), "drop:from_self")
        self.assertEqual(apply_post(state, post("later-user", "esone", "hello"), 14), "forward")
        self.assertEqual([item["id"] for item in state["inbox"]], ["during-user", "later-user"])
        calls = []
        replay = run_mirror(state, event("evt-m", "hello"), service_config(), None, poster(calls, "rc-x"), 15, memory(state))
        self.assertEqual(replay["error"], "mirror_unknown")
        self.assertEqual(calls, [])


DOTS_ID = "a" * 32 + "~~" + "b" * 32 + "~~CalpicoMessage~~Sentinel_" + "c" * 20
BOUND = "dots-bound"


def live_config(**overrides):
    config = service_config() | {"conversation_id": BOUND, "mirror": False, "token_present": True}
    config.update(overrides)
    return config


def identify_ok():
    return ("ok", "esone")


def live(state, source, text, origin, calls, message_id, conversation_id=BOUND, **config):
    return run_dots_mirror(
        state,
        source,
        text,
        live_config(**config),
        identify_ok,
        poster(calls, message_id),
        10,
        memory(state),
        origin=origin,
        conversation_id=conversation_id,
    )


class LiveDotsPhaseTest(unittest.TestCase):
    def test_user_speech_uses_the_person_and_assistant_reply_stays_service(self):
        state = bound_state()
        calls = []
        seen = []
        user_result = run_dots_mirror(
            state,
            DOTS_ID,
            "hello",
            live_config(),
            identify_ok,
            poster(calls, "rc-user"),
            10,
            memory(state),
            seen.append,
            origin="user",
            conversation_id=BOUND,
        )
        assistant = live(state, "evt-assistant", "hello", "dot", calls, "rc-assistant")
        self.assertEqual(user_result["status"], "sent")
        self.assertEqual(assistant["status"], "sent")
        self.assertEqual(calls, [("direct-1", user_body("hello", DOTS_ID)), ("direct-1", "hello")])
        self.assertEqual(calls[0][1].count("[可选操作]"), 0)
        self.assertEqual(seen, ["user"])
        self.assertEqual(state["mirrors"][0]["identity"], "user")
        self.assertEqual(state["mirrors"][0]["echoCreatorId"], "esone")
        self.assertEqual(state["mirrors"][1]["identity"], "assistant")
        self.assertNotIn("E419-MIRROR", calls[1][1])
        self.assertNotIn("----", calls[1][1])
        self.assertEqual(apply_post(state, post("rc-user", "esone", calls[0][1]), 11), "seen")
        self.assertEqual(apply_post(state, post("rc-assistant", "sa", "hello"), 12), "seen")
        self.assertEqual(apply_post(state, post("human-again", "esone", "hello"), 13), "forward")
        self.assertEqual([item["id"] for item in state["inbox"]], ["human-again"])

    def test_lost_user_receipt_binds_the_marker_and_does_not_resend(self):
        state = bound_state()
        calls = []

        def lose(chat_id, text):
            calls.append((chat_id, text))
            raise TimeoutError("lost")

        lost = run_dots_mirror(
            state,
            "evt-lost",
            "hello",
            live_config(),
            identify_ok,
            lose,
            10,
            memory(state),
            origin="user",
            conversation_id=BOUND,
        )
        self.assertEqual(lost["error"], "mirror_unknown")
        self.assertEqual(len(calls), 1)
        self.assertEqual(apply_post(state, post("rc-late", "esone", calls[0][1]), 11), "drop:mirror_marker")
        self.assertEqual(state["inbox"], [])
        self.assertEqual(state["mirrors"][0]["rcMessageId"], "rc-late")
        replay = live(state, "evt-lost", "hello", "user", calls, "rc-again")
        self.assertEqual(replay["rcMessageId"], "rc-late")
        self.assertEqual(len(calls), 1)
        self.assertEqual(apply_post(state, post("real-same", "esone", "hello"), 12), "forward")
        self.assertEqual(apply_post(state, post("wrong-person", "other", calls[0][1]), 13), "drop:not_target")
        self.assertEqual([item["id"] for item in state["inbox"]], ["real-same"])

    def test_same_text_user_events_both_send_and_unknown_sender_is_refused(self):
        state = bound_state()
        calls = []
        first = live(state, "evt-user-1", "hello", "user", calls, "rc-1")
        second = live(state, "evt-user-2", "hello", "user", calls, "rc-2")
        unknown = live(state, "evt-unknown", "hello", "", calls, "rc-x")
        stranger = live(state, "evt-stranger", "hello", "bot", calls, "rc-y")
        unbound = live(state, "evt-other", "hello", "user", calls, "rc-z", conversation_id="other-chat")
        self.assertEqual(first["rcMessageId"], "rc-1")
        self.assertEqual(second["rcMessageId"], "rc-2")
        self.assertEqual(calls, [("direct-1", user_body("hello", "evt-user-1")), ("direct-1", user_body("hello", "evt-user-2"))])
        self.assertEqual(unknown["error"], "mirror_sender_unknown")
        self.assertEqual(stranger["error"], "mirror_sender_unknown")
        self.assertEqual(unbound["error"], "mirror_unbound")
        self.assertEqual(len(state["mirrors"]), 2)

    def test_missing_human_credentials_keep_the_labeled_service_post(self):
        state = bound_state()
        calls = []
        result = live(state, "evt-name", "hello", "user", calls, "rc-ada", sender_name="Ada", token_present=False)
        self.assertEqual(result["status"], "sent")
        self.assertEqual(calls, [("direct-1", "----\n__*Ada:*__\n\nhello\n----")])
        self.assertEqual(state["mirrors"][0]["identity"], "service_attributed")
        unnamed = live(state, "evt-blank", "hello", "user", calls, "rc-blank", sender_name="", token_present=False)
        self.assertEqual(unnamed["error"], "mirror_sender_unnamed")
        self.assertEqual(len(calls), 1)


if __name__ == "__main__":
    unittest.main()
