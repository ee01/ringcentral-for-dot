import io
import json
import socket
import threading
import unittest
import urllib.error
from pathlib import Path

from loopguard import apply_post
from mirror import (
    DIRECTION,
    display_text,
    finish_mirror,
    http_create_post,
    http_update_post,
    http_whoami,
    mirror_user_credentials,
    prepare_mirror,
    recover_after_restart,
    run_mirror,
)


def bound_state():
    return {
        "initialized": True,
        "seen": [],
        "inbox": [],
        "outbound": [],
        "self_id": "sa",
        "target_id": "esone",
        "chat_id": "direct-1",
        "dots_injected": ["injected-1"],
        "dots_forwarded": ["forwarded-1"],
    }


SENDER_NAME = "Esone"


def user_config(**overrides):
    config = {
        "enabled": True,
        "mirror": True,
        "identity": "user",
        "token_present": True,
        "server": "https://platform.ringcentral.com",
        "sender_name": SENDER_NAME,
    }
    config.update(overrides)
    return config


def marked(text, name=SENDER_NAME):
    return "----\n__*" + name + ":*__\n\n" + text + "\n----"


def service_config():
    return user_config(identity="service_attributed", token_present=False, sender_name=SENDER_NAME)


def user_body(text="hello", source="evt-1"):
    return text + "\nE419-MIRROR " + source


def event(source="evt-1", text="hello", **extra):
    payload = {"sourceEventId": source, "text": text, "confirmation": "manual"}
    payload.update(extra)
    return payload


def memory(state):
    def persist(mutate):
        return mutate(state)
    return persist


def post(post_id, creator, text, chat_id="direct-1"):
    return {"id": post_id, "creatorId": creator, "text": text, "chatId": chat_id, "creationTime": "t"}


class Response:
    def __init__(self, status, payload):
        self.status = status
        self._payload = json.dumps(payload).encode()

    def read(self):
        return self._payload

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False


class MirrorSenderTest(unittest.TestCase):
    def test_switch_off_does_not_send_or_write(self):
        state = bound_state()
        calls = []

        def persist(mutate):
            raise AssertionError("persist")

        result = run_mirror(
            state,
            event(),
            user_config(mirror=False),
            lambda: calls.append("identify"),
            lambda chat_id, text: calls.append("post"),
            10,
            persist,
        )
        self.assertEqual(result["error"], "mirror_disabled")
        self.assertEqual(calls, [])
        self.assertNotIn("mirrors", state)
        self.assertNotIn("text", result)

    def test_disabled_bridge_and_unconfirmed_events_do_not_send(self):
        state = bound_state()
        posts = []
        result = run_mirror(state, event(), user_config(enabled=False), self._ok, self._poster(posts), 10, memory(state))
        self.assertEqual(result["error"], "disabled")
        result = run_mirror(
            state,
            event(confirmation="dots-auto"),
            user_config(),
            self._ok,
            self._poster(posts),
            10,
            memory(state),
        )
        self.assertEqual(result["error"], "mirror_unconfirmed")
        self.assertEqual(posts, [])

    def test_injected_and_forwarded_sources_are_blocked(self):
        state = bound_state()
        posts = []
        for source in ("injected-1", "forwarded-1"):
            result = run_mirror(state, event(source), user_config(), self._ok, self._poster(posts), 10, memory(state))
            self.assertEqual(result["error"], "mirror_blocked_source")
        self.assertEqual(posts, [])

    def test_user_mode_without_token_does_not_fall_back(self):
        state = bound_state()
        posts = []
        identified = []
        result = run_mirror(
            state,
            event(),
            user_config(token_present=False),
            lambda: identified.append("called"),
            self._poster(posts),
            10,
            memory(state),
        )
        self.assertEqual(result["error"], "user_auth_missing")
        self.assertEqual(posts, [])
        self.assertEqual(identified, [])
        self.assertNotIn("mirrors", state)

    def test_user_post_uses_bound_direct_and_records_receipt(self):
        state = bound_state()
        posts = []
        result = run_mirror(state, event(), user_config(), self._ok, self._poster(posts), 10, memory(state))
        self.assertEqual(result["status"], "sent")
        self.assertEqual(result["rcMessageId"], "rc-1")
        self.assertEqual(posts, [("direct-1", user_body())])
        self.assertNotIn("[可选操作]", posts[0][1])
        row = state["mirrors"][0]
        self.assertEqual(row["direction"], DIRECTION)
        self.assertEqual(row["identity"], "user")
        self.assertEqual(row["status"], "sent")
        self.assertEqual(row["echoCreatorId"], "esone")
        self.assertNotIn("text", row)
        self.assertNotIn("hello", json.dumps(row))
        self.assertNotIn("text", result)

    def test_subject_mismatch_and_whoami_timeout_do_not_stick(self):
        state = bound_state()
        posts = []
        mismatch = run_mirror(
            state,
            event(),
            user_config(),
            lambda: ("ok", "someone-else"),
            self._poster(posts),
            10,
            memory(state),
        )
        self.assertEqual(mismatch["error"], "user_identity_unverified")
        self.assertNotIn("mirrors", state)
        attempts = {"n": 0}

        def identify():
            attempts["n"] += 1
            if attempts["n"] == 1:
                return ("unknown", "")
            return ("ok", "esone")

        first = run_mirror(state, event(), user_config(), identify, self._poster(posts), 10, memory(state))
        self.assertEqual(first["error"], "mirror_unknown")
        second = run_mirror(state, event(), user_config(), identify, self._poster(posts), 11, memory(state))
        self.assertEqual(second["rcMessageId"], "rc-1")
        self.assertEqual(len(posts), 1)

    def test_replay_restart_and_unknown_do_not_send_again(self):
        state = bound_state()
        posts = []
        disk = {"state": json.loads(json.dumps(state))}

        def persist(mutate):
            current = json.loads(json.dumps(disk["state"]))
            result = mutate(current)
            disk["state"] = current
            return result

        prepared = persist(lambda current: prepare_mirror(current, event(), dict(user_config(), identity_verified=True), 10))
        self.assertEqual(prepared["action"], "send")
        crashed = json.loads(json.dumps(disk["state"]))
        self.assertTrue(recover_after_restart(crashed, 11))
        disk["state"] = crashed
        replay = run_mirror(disk["state"], event(), user_config(), self._ok, self._poster(posts), 12, persist)
        self.assertEqual(replay["error"], "mirror_unknown")
        self.assertEqual(posts, [])

        fresh = bound_state()
        sent = run_mirror(fresh, event(), user_config(), self._ok, self._poster(posts, "rc-9"), 10, memory(fresh))
        again = run_mirror(fresh, event(), user_config(token_present=False), self._ok, self._poster(posts), 11, memory(fresh))
        self.assertEqual(sent["rcMessageId"], "rc-9")
        self.assertEqual(again["rcMessageId"], "rc-9")
        self.assertEqual(posts, [("direct-1", user_body())])

    def test_timeout_sticks_but_another_same_text_event_still_sends(self):
        state = bound_state()
        posts = []

        def explode(chat_id, text):
            raise TimeoutError("timed out")

        first = run_mirror(state, event("evt-1"), user_config(), self._ok, explode, 10, memory(state))
        self.assertEqual(first["error"], "mirror_unknown")
        second = run_mirror(state, event("evt-1"), user_config(), self._ok, self._poster(posts), 11, memory(state))
        self.assertEqual(second["error"], "mirror_unknown")
        third = run_mirror(state, event("evt-2"), user_config(), self._ok, self._poster(posts, "rc-2"), 12, memory(state))
        self.assertEqual(third["rcMessageId"], "rc-2")
        self.assertEqual(posts, [("direct-1", user_body("hello", "evt-2"))])
        self.assertNotIn("hello", json.dumps(state["mirrors"]))

    def test_local_refusal_after_prepare_is_rejected_not_unknown(self):
        state = bound_state()
        prepared = prepare_mirror(state, event(), dict(user_config(), identity_verified=True), 10)
        result = finish_mirror(state, prepared["sourceEventId"], ("unauthorized", ""), 11)
        self.assertEqual(result["error"], "mirror_rejected")
        self.assertEqual(state["mirrors"][0]["status"], "rejected")
        posts = []
        again = run_mirror(state, event(), user_config(), self._ok, self._poster(posts), 12, memory(state))
        self.assertEqual(again["error"], "mirror_rejected")
        self.assertEqual(posts, [])

    def test_rejection_does_not_resend_and_same_words_still_enter(self):
        state = bound_state()
        config = dict(user_config(), identity_verified=True)
        prepared = prepare_mirror(state, event(), config, 10)
        self.assertEqual(apply_post(state, post("real-1", "esone", "hello"), 11), "forward")
        result = finish_mirror(state, prepared["sourceEventId"], ("rejected", ""), 12)
        self.assertEqual(result["error"], "mirror_rejected")
        self.assertEqual(state["inbox"], [{"id": "real-1", "text": "hello", "creationTime": "t"}])
        posts = []
        again = run_mirror(state, event(), user_config(), self._ok, self._poster(posts), 13, memory(state))
        self.assertEqual(again["error"], "mirror_rejected")
        self.assertEqual(posts, [])

    def test_marker_echo_is_dropped_and_same_text_real_message_is_kept(self):
        state = bound_state()
        config = dict(user_config(), identity_verified=True)
        prepared = prepare_mirror(state, event(), config, 10)
        self.assertNotIn("[可选操作]", prepared["text"])
        self.assertTrue(prepared["text"].endswith("E419-MIRROR evt-1"))
        self.assertEqual(apply_post(state, post("other-1", "esone", "different"), 11), "forward")
        self.assertEqual(apply_post(state, post("real-1", "esone", "hello"), 11), "forward")
        self.assertEqual(apply_post(state, post("rc-echo", "esone", prepared["text"]), 11), "drop:mirror_marker")
        self.assertEqual(apply_post(state, post("rc-echo", "esone", prepared["text"]), 11), "seen")
        self.assertEqual(apply_post(state, post("sa-1", "sa", "hello"), 11), "drop:from_self")
        self.assertEqual(state["mirrors"][0]["rcMessageId"], "rc-echo")
        self.assertEqual([item["id"] for item in state["inbox"]], ["other-1", "real-1"])
        finish_mirror(state, prepared["sourceEventId"], ("unknown", ""), 12)
        self.assertEqual(state["mirrors"][0]["status"], "sent")
        self.assertEqual(apply_post(state, post("later-1", "esone", "hello"), 14), "forward")
        self.assertEqual([item["id"] for item in state["inbox"]], ["other-1", "real-1", "later-1"])
        wrong = apply_post(state, post("rc-other-chat", "esone", prepared["text"], "other-chat"), 15)
        self.assertNotEqual(wrong, "drop:mirror_marker")

    def test_unknown_binds_a_late_marker_and_does_not_resend(self):
        state = bound_state()
        config = dict(user_config(), identity_verified=True)
        prepared = prepare_mirror(state, event("evt-lost", "E419-P2-TEST"), config, 10)
        result = finish_mirror(state, prepared["sourceEventId"], ("unknown", ""), 12)
        self.assertEqual(result["error"], "mirror_unknown")
        self.assertEqual(apply_post(state, post("rc-late", "esone", prepared["text"]), 13), "drop:mirror_marker")
        self.assertEqual(state["mirrors"][0]["status"], "sent")
        self.assertEqual(state["mirrors"][0]["rcMessageId"], "rc-late")
        self.assertEqual(state["inbox"], [])
        posts = []
        replay = run_mirror(state, event("evt-lost", "E419-P2-TEST"), user_config(), self._ok, self._poster(posts), 14, memory(state))
        self.assertEqual(replay["rcMessageId"], "rc-late")
        self.assertEqual(posts, [])
        self.assertEqual(apply_post(state, post("later-1", "esone", "E419-P2-TEST"), 15), "forward")
        self.assertEqual([item["id"] for item in state["inbox"]], ["later-1"])
        card = prepare_mirror(state, event("evt-card", "请确认\n\n[可选操作]\n• 继续"), config, 16)
        self.assertEqual(card["text"].count("[可选操作]"), 1)
        self.assertTrue(card["text"].endswith("E419-MIRROR evt-card"))

    def test_two_same_text_sends_drop_their_own_markers(self):
        state = bound_state()
        config = dict(user_config(), identity_verified=True)
        first = prepare_mirror(state, event("evt-1"), config, 10)
        second = prepare_mirror(state, event("evt-2"), config, 11)
        self.assertEqual(first["action"], "send")
        self.assertEqual(second["action"], "send")
        self.assertNotEqual(first["text"], second["text"])
        self.assertEqual(apply_post(state, post("real-9", "esone", "hello"), 12), "forward")
        self.assertEqual(apply_post(state, post("echo-1", "esone", first["text"]), 12), "drop:mirror_marker")
        self.assertEqual(apply_post(state, post("echo-2", "esone", second["text"]), 12), "drop:mirror_marker")
        self.assertEqual(finish_mirror(state, "evt-1", ("sent", "echo-1"), 13)["rcMessageId"], "echo-1")
        self.assertEqual(finish_mirror(state, "evt-2", ("sent", "echo-2"), 14)["rcMessageId"], "echo-2")
        self.assertEqual([item["id"] for item in state["inbox"]], ["real-9"])
        self.assertEqual(apply_post(state, post("echo-1", "esone", first["text"]), 15), "seen")
        self.assertEqual(apply_post(state, post("echo-2", "esone", second["text"]), 15), "seen")

    def test_service_attribution_is_explicit_and_does_not_enter_dots(self):
        state = bound_state()
        posts = []
        identified = []
        result = run_mirror(
            state,
            event(text="from dots"),
            service_config(),
            lambda: identified.append("called") or ("ok", "sa"),
            self._poster(posts, "rc-sa"),
            10,
            memory(state),
        )
        self.assertEqual(posts, [("direct-1", marked("from dots"))])
        self.assertEqual(result["rcMessageId"], "rc-sa")
        self.assertEqual(identified, [])
        self.assertEqual(state["mirrors"][0]["identity"], "service_attributed")
        self.assertEqual(state["mirrors"][0]["echoCreatorId"], "sa")
        self.assertEqual(apply_post(state, post("rc-sa", "sa", marked("from dots")), 11), "seen")
        self.assertEqual(state["inbox"], [])

    def test_other_chat_group_and_bad_identity_are_refused(self):
        state = bound_state()
        posts = []
        self.assertEqual(
            run_mirror(state, event(chatId="group-9"), user_config(), self._ok, self._poster(posts), 10, memory(state))["error"],
            "binding_mismatch",
        )
        self.assertEqual(
            run_mirror(state, event(conversationType="Group"), user_config(), self._ok, self._poster(posts), 10, memory(state))["error"],
            "mirror_unsupported",
        )
        self.assertEqual(
            run_mirror(state, event(), user_config(identity="bot"), self._ok, self._poster(posts), 10, memory(state))["error"],
            "mirror_identity_invalid",
        )
        empty = bound_state()
        empty["chat_id"] = ""
        self.assertEqual(
            run_mirror(empty, event(), user_config(), self._ok, self._poster(posts), 10, memory(empty))["error"],
            "chat_not_ready",
        )
        self.assertEqual(posts, [])

    def test_concurrent_same_event_sends_once_and_two_events_both_send(self):
        state = bound_state()
        lock = threading.Lock()
        ready = threading.Barrier(2)
        actions = []

        def worker(source):
            ready.wait()
            with lock:
                decision = prepare_mirror(state, event(source), dict(user_config(), identity_verified=True), 10)
                actions.append(decision["action"])

        threads = [threading.Thread(target=worker, args=("evt-1",)) for _ in range(2)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(actions.count("send"), 1)
        self.assertEqual(len(state["mirrors"]), 1)

        ready = threading.Barrier(2)
        more = []

        def other(source):
            ready.wait()
            with lock:
                decision = prepare_mirror(state, event(source, text=source), dict(user_config(), identity_verified=True), 11)
                more.append(decision["action"])

        threads = [threading.Thread(target=other, args=(source,)) for source in ("evt-8", "evt-9")]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(more, ["send", "send"])

    def test_create_post_parses_official_id_and_refuses_unsafe_transport(self):
        seen = {}

        def opener(request, timeout):
            seen["url"] = request.full_url
            seen["method"] = request.method
            seen["body"] = json.loads(request.data.decode())
            seen["authorization"] = request.get_header("Authorization")
            return Response(201, {"id": "6401972207624", "creatorId": "esone", "email": "hidden@example.com", "text": "hello"})

        outcome = http_create_post("https://platform.ringcentral.com", "direct-1", "hello", "synthetic-access-token", opener)
        self.assertEqual(outcome, ("sent", "6401972207624"))
        self.assertEqual(seen["method"], "POST")
        self.assertTrue(seen["url"].endswith("/team-messaging/v1/chats/direct-1/posts"))
        self.assertEqual(seen["body"], {"text": "hello"})
        self.assertEqual(display_text("hello\nE419-MIRROR evt-1"), "hello")
        self.assertEqual(display_text("hello"), "hello")

        def patched(request, timeout):
            seen["url"] = request.full_url
            seen["method"] = request.method
            seen["body"] = json.loads(request.data.decode())
            return Response(200, {"id": "6401972207624", "text": "hello"})

        self.assertEqual(
            http_update_post("https://platform.ringcentral.com", "direct-1", "6401972207624", "hello", "synthetic-access-token", patched),
            "updated",
        )
        self.assertEqual(seen["method"], "PATCH")
        self.assertEqual(seen["body"], {"text": "hello"})
        self.assertTrue(seen["url"].endswith("/posts/6401972207624"))
        self.assertEqual(seen["authorization"], "Bearer synthetic-access-token")

        def missing(request, timeout):
            return Response(201, {"creatorId": "esone"})

        self.assertEqual(http_create_post("https://platform.ringcentral.com", "direct-1", "hello", "synthetic-access-token", missing), ("unknown", ""))

        def rejected(request, timeout):
            raise urllib.error.HTTPError(request.full_url, 400, "bad", hdrs=None, fp=io.BytesIO(b'{"message":"no"}'))

        self.assertEqual(http_create_post("https://platform.ringcentral.com", "direct-1", "hello", "synthetic-access-token", rejected), ("rejected", ""))

        def timed_out(request, timeout):
            raise socket.timeout()

        self.assertEqual(http_create_post("https://platform.ringcentral.com", "direct-1", "hello", "synthetic-access-token", timed_out), ("unknown", ""))
        called = []
        self.assertEqual(
            http_create_post("http://evil.example", "direct-1", "hello", "synthetic-access-token", lambda request, timeout: called.append(1)),
            ("unauthorized", ""),
        )
        self.assertEqual(
            http_create_post("https://platform.ringcentral.com", "direct-1", "hello", "bad token", lambda request, timeout: called.append(1)),
            ("unauthorized", ""),
        )
        self.assertEqual(called, [])

    def test_whoami_returns_only_the_person_id(self):
        def opener(request, timeout):
            self.assertTrue(request.full_url.endswith("/team-messaging/v1/persons/~"))
            self.assertEqual(request.method, "GET")
            return Response(200, {"id": "esone", "email": "hidden@example.com"})

        self.assertEqual(http_whoami("https://platform.ringcentral.com", "synthetic-access-token", opener), ("ok", "esone"))

        def denied(request, timeout):
            raise urllib.error.HTTPError(request.full_url, 401, "no", hdrs=None, fp=io.BytesIO(b"{}"))

        self.assertEqual(http_whoami("https://platform.ringcentral.com", "synthetic-access-token", denied), ("unauthorized", ""))

    def test_human_credentials_are_client_id_secret_and_jwt(self):
        found = mirror_user_credentials({
            "RC_MIRROR_CLIENT_ID": "client",
            "RC_MIRROR_CLIENT_SECRET": "secret",
            "RC_MIRROR_JWT": "header.payload.sig",
            "RC_MIRROR_ACCESS_TOKEN": "do-not-use",
        })
        self.assertEqual(found["client_id"], "client")
        self.assertEqual(found["client_secret"], "secret")
        self.assertEqual(found["jwt"], "header.payload.sig")
        self.assertNotIn("do-not-use", json.dumps(found))
        ignored = mirror_user_credentials({"RC_MIRROR_ACCESS_TOKEN": "only-this"})
        self.assertEqual(ignored, {"client_id": "", "client_secret": "", "jwt": ""})

    def test_module_does_not_reference_phone_credentials_or_token_exchange(self):
        source = Path(__file__).with_name("mirror.py").read_text()
        for banned in ("RC_VOICE", "voice-bridge", "RC_TARGET_JWT", "oauth/token", "grant_type", "authorization_code", "Esone"):
            self.assertNotIn(banned, source)

    def _ok(self):
        return ("ok", "esone")

    def _poster(self, calls, message_id="rc-1"):
        def poster(chat_id, text):
            calls.append((chat_id, text))
            return ("sent", message_id)
        return poster


if __name__ == "__main__":
    unittest.main()
