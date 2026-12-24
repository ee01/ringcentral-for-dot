"""Manual mirror into the bound RingCentral Direct, plus its loop ledger.

The sender accepts an explicit manual event, posts once, and remembers the
source id, destination id, direction, binding, and status. It does not read
credential files, exchange OAuth tokens, or open a network connection unless
the caller supplies a live poster. Same text is not treated as the same event.
"""

import json
import re
import socket
import urllib.error
import urllib.parse
import urllib.request

from loopguard import fingerprint, remember_seen


DIRECTION = "mirror_out"
TEXT_LIMIT = 8000
# Create Post has no idempotency key. A user-identity post carries one exact
# marker line for its source event. Only that line, in the bound chat, from
# the bound person, closes the ledger. DOTS user speech uses that post when
# the human credentials are ready. Assistant replies stay on the service account.
PHASE1_IDENTITY = "service_attributed"
MARKER_PREFIX = "E419-MIRROR "
CREATE_POST_BODY_FIELDS = ("text", "parentPostId", "threadId", "attachments")
_ID = re.compile(r"^[A-Za-z0-9._:~-]{1,200}$")
_OFFICIAL_HOSTS = ("platform.ringcentral.com", "platform.devtest.ringcentral.com")


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def default_mirror_identity(raw) -> str:
    value = raw.strip().lower() if isinstance(raw, str) else ""
    return value or PHASE1_IDENTITY


def phase_identity(config) -> str:
    """Phase 2 only when a user access token is configured.

    The token is an access token, not the phone JWT. Whoami still has to match
    the bound person before a user send is stored. A lost Create Post response
    remains unresolved; that send is not repeated and is not followed by a
    service-account copy.
    """
    if isinstance(config, dict) and config.get("token_present"):
        return "user"
    return PHASE1_IDENTITY


def sender_name_from(config) -> str:
    """Display name of the voice target user. It is never a built-in literal."""
    raw = config.get("sender_name") if isinstance(config, dict) else ""
    if not isinstance(raw, str):
        return ""
    name = raw.strip()
    if not name or len(name) > 80 or any(ord(ch) < 32 or ch == "\x7f" for ch in name):
        return ""
    return name


def attributed_text(sender_name, text) -> str:
    """Label user speech. The name is the configured display name."""
    name = sender_name_from({"sender_name": sender_name})
    if not name:
        return ""
    return "----\n__*" + name + ":*__\n\n" + text + "\n----"


def create_body_identifies_send(body) -> bool:
    """True only when the body carries a field outside the official contract."""
    if not isinstance(body, dict):
        return False
    return any(key not in CREATE_POST_BODY_FIELDS and body.get(key) not in (None, "") for key in body)


def correlate_lost_send(later_post, create_response=None):
    """Decide whether a later post is the create call we already finished.

    Official Create Post accepts only text, parentPostId, threadId, and
    attachments. The only value that identifies that call on a later poll or
    webhook is the post id from the create response. A lost response leaves
    no such value. creatorId, text, and creationTime are not unique, and a
    tracing header on the lost HTTP response is not a field of the post.
    CMN-304 means a concurrent duplicate was rejected; it does not return the
    original post id.
    """
    response_id = ""
    if isinstance(create_response, dict):
        response_id = str(create_response.get("id") or "")
    later_id = str((later_post or {}).get("id") or "")
    if _ID.match(response_id):
        return "same" if later_id == response_id else "different"
    return "unresolved"


def usable_token(token) -> bool:
    return isinstance(token, str) and 0 < len(token) <= 4096 and not any(ch.isspace() for ch in token)


def _credential(values, key, limit):
    raw = values.get(key) if isinstance(values, dict) else ""
    if not isinstance(raw, str):
        return ""
    value = raw.strip()
    if not value or len(value) > limit or any(ch.isspace() for ch in value):
        return ""
    return value


def mirror_user_credentials(values) -> dict:
    """Human app credentials. The console shows these three, not an access token."""
    return {
        "client_id": _credential(values, "RC_MIRROR_CLIENT_ID", 256),
        "client_secret": _credential(values, "RC_MIRROR_CLIENT_SECRET", 512),
        "jwt": _credential(values, "RC_MIRROR_JWT", 8192),
    }


def mirror_user_ready(values) -> bool:
    found = mirror_user_credentials(values)
    return bool(found["client_id"] and found["client_secret"] and found["jwt"])


def official_server(server) -> bool:
    parsed = urllib.parse.urlsplit(server or "")
    if parsed.scheme != "https":
        return False
    if parsed.username or parsed.password or parsed.port is not None:
        return False
    if parsed.path not in ("", "/") or parsed.query or parsed.fragment:
        return False
    return (parsed.hostname or "").lower() in _OFFICIAL_HOSTS


def _stop(error, http, **extra):
    decision = {"action": "stop", "error": error, "http": http, "status": error}
    decision.update(extra)
    return decision


def _sent(message_id, source_event_id):
    return {
        "action": "stop",
        "http": 200,
        "status": "sent",
        "rcMessageId": message_id,
        "sourceEventId": source_event_id,
    }


def _public(decision):
    hidden = dict(decision)
    hidden.pop("text", None)
    return hidden


def _rows(state):
    return state.get("mirrors") or []


def _find(state, source_event_id):
    for row in _rows(state):
        if row.get("sourceEventId") == source_event_id and row.get("direction") == DIRECTION:
            return row
    return None


def _same_text(state, digest, chat_id, statuses, except_source=None):
    found = []
    for row in _rows(state):
        if row.get("sourceEventId") == except_source:
            continue
        if row.get("fingerprint") != digest or row.get("chatId") != chat_id:
            continue
        if row.get("status") in statuses:
            found.append(row)
    return found


def mirror_marker(source_event_id) -> str:
    if not isinstance(source_event_id, str) or not _ID.match(source_event_id):
        return ""
    return MARKER_PREFIX + source_event_id


def marker_source(text) -> str:
    """The source event id only when the final line is exactly the marker."""
    if not isinstance(text, str) or not text:
        return ""
    last = text.splitlines()[-1]
    if not last.startswith(MARKER_PREFIX):
        return ""
    source = last[len(MARKER_PREFIX):]
    if not _ID.match(source):
        return ""
    return source


def display_text(text) -> str:
    """Text shown in the chat. The marker line is not part of the visible message."""
    source = marker_source(text)
    if not source:
        return text if isinstance(text, str) else ""
    suffix = "\n" + mirror_marker(source)
    if isinstance(text, str) and text.endswith(suffix):
        return text[: -len(suffix)]
    return text if isinstance(text, str) else ""


def posted_text(identity, text, sender_name="", source_event_id=""):
    if identity == "service_attributed":
        return attributed_text(sender_name, text)
    if identity == "user":
        line = mirror_marker(source_event_id)
        if not line:
            return ""
        body = text.rstrip("\n")
        if body == line or body.endswith("\n" + line):
            return body
        return body + "\n" + line
    return text


def inspect_mirror(state, event, config):
    """Validate a mirror event without writing the ledger or calling the network."""
    if not isinstance(event, dict):
        return _stop("mirror_unconfirmed", 400)
    if not config.get("enabled", False):
        return _stop("disabled", 409)
    live = bool(config.get("live_dots")) and event.get("confirmation") == "dots"
    if not live and not config.get("mirror", False):
        return _stop("mirror_disabled", 409)
    identity = config.get("identity") or "user"
    if identity not in ("user", "service_attributed", "assistant"):
        return _stop("mirror_identity_invalid", 409)
    if event.get("confirmation") != "manual" and not live:
        return _stop("mirror_unconfirmed", 400)
    if event.get("attachments") or event.get("conversationType") not in (None, "", "Direct"):
        return _stop("mirror_unsupported", 400)
    source_event_id = event.get("sourceEventId") if isinstance(event.get("sourceEventId"), str) else ""
    if not _ID.match(source_event_id):
        return _stop("invalid_source", 400)
    if source_event_id in (state.get("dots_injected") or []) or source_event_id in (state.get("dots_forwarded") or []):
        return _stop("mirror_blocked_source", 409, sourceEventId=source_event_id)
    text = event.get("text") if isinstance(event.get("text"), str) else ""
    text = text.strip()
    if not text or "\x00" in text:
        return _stop("invalid_text", 400, sourceEventId=source_event_id)
    chat_id = state.get("chat_id") or ""
    self_id = state.get("self_id") or ""
    target_id = state.get("target_id") or ""
    if not chat_id or not self_id or not target_id:
        return _stop("chat_not_ready", 409, sourceEventId=source_event_id)
    requested_chat = event.get("chatId") or ""
    if requested_chat and requested_chat != chat_id:
        return _stop("binding_mismatch", 409, sourceEventId=source_event_id)
    sender_name = sender_name_from(config)
    if identity == "service_attributed" and not sender_name:
        return _stop("mirror_sender_unnamed", 409, sourceEventId=source_event_id)
    body = posted_text(identity, text, sender_name, source_event_id)
    if not body or len(body) > TEXT_LIMIT:
        return _stop("invalid_text", 400, sourceEventId=source_event_id)
    row = _find(state, source_event_id)
    if row and (row.get("chatId") != chat_id or row.get("selfId") != self_id or row.get("targetId") != target_id):
        return _stop("binding_mismatch", 409, sourceEventId=source_event_id)
    if row and row.get("status") == "sent" and row.get("rcMessageId"):
        return _sent(row["rcMessageId"], source_event_id)
    if row and row.get("status") == "sending":
        return _stop("mirror_inflight", 409, sourceEventId=source_event_id)
    if row and row.get("status") == "unknown":
        return _stop("mirror_unknown", 502, sourceEventId=source_event_id)
    if row and row.get("status") == "rejected":
        return _stop("mirror_rejected", 409, sourceEventId=source_event_id)
    if identity == "user":
        if not official_server(config.get("server")):
            return _stop("mirror_transport_unavailable", 409, sourceEventId=source_event_id)
        if not config.get("token_present"):
            return _stop("user_auth_missing", 409, sourceEventId=source_event_id)
    echo_creator = target_id if identity == "user" else self_id
    return {
        "action": "ready",
        "identity": identity,
        "sourceEventId": source_event_id,
        "chatId": chat_id,
        "targetId": target_id,
        "selfId": self_id,
        "text": body,
        "fingerprint": fingerprint(body),
        "echoCreatorId": echo_creator,
    }


def prepare_mirror(state, event, config, now):
    """Persist a sending row before any post. Replay of that source does not send again."""
    decision = inspect_mirror(state, event, config)
    if decision.get("action") != "ready":
        return decision
    if decision["identity"] == "user" and not config.get("identity_verified"):
        return _stop("user_identity_unverified", 409, sourceEventId=decision["sourceEventId"])
    state.setdefault("mirrors", []).append(
        {
            "sourceEventId": decision["sourceEventId"],
            "direction": DIRECTION,
            "chatId": decision["chatId"],
            "selfId": decision["selfId"],
            "targetId": decision["targetId"],
            "identity": decision["identity"],
            "status": "sending",
            "rcMessageId": "",
            "fingerprint": decision["fingerprint"],
            "echoCreatorId": decision["echoCreatorId"],
            "updatedAt": now,
        }
    )
    decision = dict(decision)
    decision["action"] = "send"
    return decision


def recover_after_restart(state, now):
    """A send that died before its result was stored must not be posted again."""
    changed = []
    for row in _rows(state):
        if row.get("status") == "sending":
            row["status"] = "unknown"
            row["updatedAt"] = now
            changed.append(row)
    for row in changed:
        _settle(state, row, now)
    return bool(changed)


def _quarantine(state):
    return state.setdefault("mirror_quarantine", [])


def _related(state, row):
    digest = row.get("fingerprint")
    chat_id = row.get("chatId")
    return [
        item
        for item in state.get("mirror_quarantine") or []
        if item.get("fingerprint") == digest and item.get("chatId") == chat_id
    ]


def _drop_related(state, row, predicate):
    digest = row.get("fingerprint")
    chat_id = row.get("chatId")
    kept = []
    chosen = []
    for item in state.get("mirror_quarantine") or []:
        if item.get("fingerprint") == digest and item.get("chatId") == chat_id and predicate(item):
            chosen.append(item)
        else:
            kept.append(item)
    state["mirror_quarantine"] = kept
    return chosen


def _seal(state, items):
    for item in items:
        remember_seen(state, item.get("id") or "")


def _release(state, items, now):
    from loopguard import apply_post

    for item in items:
        apply_post(
            state,
            {
                "id": item.get("id") or "",
                "chatId": item.get("chatId") or "",
                "creatorId": item.get("creatorId") or "",
                "text": item.get("text") or "",
                "creationTime": item.get("creationTime") or "",
            },
            now,
        )


def _settle(state, row, now):
    """Resolve posts that arrived before the send result.

    A returned id is the echo. Other posts from that same in-flight window are
    real messages and may enter DOTS once no sibling send is still running.
    Unknown seals only that window. A definite rejection releases it, because
    no post was created. Later ids are not compared by text.
    """
    digest = row.get("fingerprint")
    chat_id = row.get("chatId")
    source = row.get("sourceEventId")
    if _same_text(state, digest, chat_id, ("sending",), source):
        if row.get("rcMessageId"):
            _drop_related(state, row, lambda item: item.get("id") == row.get("rcMessageId"))
            remember_seen(state, row.get("rcMessageId") or "")
        return
    rejected = row.get("status") == "rejected"
    sibling_unknown = _same_text(state, digest, chat_id, ("unknown",), source)
    if rejected or (row.get("status") == "sent" and not sibling_unknown):
        echo_id = row.get("rcMessageId") or ""
        if echo_id:
            _drop_related(state, row, lambda item: item.get("id") == echo_id)
            remember_seen(state, echo_id)
        _release(state, _drop_related(state, row, lambda item: True), now)
        return
    _seal(state, _drop_related(state, row, lambda item: True))
    if row.get("rcMessageId"):
        remember_seen(state, row.get("rcMessageId") or "")


def finish_mirror(state, source_event_id, outcome, now):
    row = _find(state, source_event_id)
    if row is None:
        return _stop("invalid_source", 400, sourceEventId=source_event_id)
    if row.get("status") == "sent" and row.get("rcMessageId"):
        return _sent(row["rcMessageId"], source_event_id)
    kind, message_id = outcome if isinstance(outcome, tuple) and len(outcome) == 2 else ("unknown", "")
    message_id = message_id if isinstance(message_id, str) and _ID.match(message_id) else ""
    if kind == "sent" and message_id and row.get("status") in ("sending", "unknown"):
        row["status"] = "sent"
        row["rcMessageId"] = message_id
        row["updatedAt"] = now
        remember_seen(state, message_id)
        _settle(state, row, now)
        return _sent(message_id, source_event_id)
    if row.get("status") == "rejected":
        return _stop("mirror_rejected", 409, sourceEventId=source_event_id)
    if kind in ("rejected", "unauthorized") and row.get("status") in ("sending", "unknown"):
        row["status"] = "rejected"
        row["updatedAt"] = now
        _settle(state, row, now)
        return _stop("mirror_rejected", 409, sourceEventId=source_event_id)
    if row.get("status") in ("sending", "unknown"):
        row["status"] = "unknown"
        row["updatedAt"] = now
        _settle(state, row, now)
    return _stop("mirror_unknown", 502, sourceEventId=source_event_id)


def observe_inbound(state, post, now):
    """Bind a user-identity echo by its marker line. Same words without it stay eligible."""
    post_id = str(post.get("id") or "")
    if not post_id:
        return None
    for row in _rows(state):
        if row.get("rcMessageId") and row.get("rcMessageId") == post_id:
            remember_seen(state, post_id)
            return "drop:mirror_echo"
    text = post.get("text") if isinstance(post.get("text"), str) else ""
    source = marker_source(text)
    if source:
        row = _find(state, source)
        chat_id = str(post.get("chatId") or "")
        creator = str(post.get("creatorId") or "")
        if (
            row
            and row.get("identity") == "user"
            and row.get("direction") == DIRECTION
            and row.get("chatId") == chat_id
            and row.get("echoCreatorId") == creator
            and row.get("status") in ("sending", "unknown", "sent")
        ):
            if not row.get("rcMessageId"):
                row["rcMessageId"] = post_id
                row["status"] = "sent"
                row["updatedAt"] = now
            remember_seen(state, post_id)
            return "drop:mirror_marker"
    chat_id = str(post.get("chatId") or "")
    creator = str(post.get("creatorId") or "")
    digest = fingerprint(text)
    sending = [
        row
        for row in _rows(state)
        if row.get("status") == "sending"
        and row.get("chatId") == chat_id
        and row.get("echoCreatorId") == creator
        and row.get("fingerprint") == digest
    ]
    if not sending:
        return None
    held = _quarantine(state)
    if not any(item.get("id") == post_id for item in held) and len(held) < 200:
        held.append(
            {
                "id": post_id,
                "chatId": chat_id,
                "creatorId": creator,
                "text": text,
                "creationTime": str(post.get("creationTime") or ""),
                "fingerprint": digest,
            }
        )
    return "hold:mirror_echo"


def gate_user_identity(target_id, identify):
    """Confirm the bearer is the bound person before a user-mode post is stored."""
    try:
        status, found = identify()
    except (TimeoutError, socket.timeout, urllib.error.URLError, OSError):
        status, found = "unknown", ""
    if status == "ok" and found == target_id and target_id:
        return None
    if status == "unknown":
        return _stop("mirror_unknown", 502)
    if status == "unauthorized":
        return _stop("user_auth_missing", 409)
    return _stop("user_identity_unverified", 409)


def mirror_role(origin):
    """User speech is labeled. An assistant reply stays the assistant."""
    if origin == "user":
        return "user"
    if origin in ("dot", "assistant"):
        return "assistant"
    return ""


def run_dots_mirror(
    state,
    dots_id,
    text,
    config,
    identify,
    poster,
    now,
    persist,
    on_identity=None,
    origin="",
    conversation_id="",
):
    """Mirror one DOTS event by role into the bound conversation.

    User speech is posted as the bound person when human credentials are
    ready, with one marker line for that source event. Without those
    credentials it stays the labeled service-account post. An assistant
    reply is always the service account, without the label or the marker.
    An unknown role or a different conversation is refused before any send.
    """
    role = mirror_role(origin)
    if not role:
        return _public(_stop("mirror_sender_unknown", 409))
    bound = (config or {}).get("conversation_id") or ""
    if not isinstance(conversation_id, str) or not bound or conversation_id != bound:
        return _public(_stop("mirror_unbound", 409))
    base = dict(config or {})
    base["live_dots"] = True
    base["mirror"] = True
    if role == "assistant" or not base.get("token_present"):
        base["identity"] = "assistant" if role == "assistant" else PHASE1_IDENTITY
        base["token_present"] = False
    else:
        base["identity"] = "user"
    if on_identity:
        on_identity(base["identity"])
    event = {"sourceEventId": dots_id, "text": text, "confirmation": "dots"}
    return run_mirror(state, event, base, identify, poster, now, persist)


def run_mirror(state, event, config, identify, poster, now, persist):
    decision = inspect_mirror(state, event, config)
    if decision.get("action") != "ready":
        return _public(decision)
    verified = dict(config)
    if decision["identity"] == "user":
        blocked = gate_user_identity(decision["targetId"], identify)
        if blocked:
            blocked["sourceEventId"] = decision["sourceEventId"]
            return _public(blocked)
        verified["identity_verified"] = True
    decision = persist(lambda current: prepare_mirror(current, event, verified, now))
    if decision.get("action") != "send":
        return _public(decision)
    try:
        outcome = poster(decision["chatId"], decision["text"])
    except Exception:
        outcome = ("unknown", "")
    source_event_id = decision["sourceEventId"]
    result = persist(lambda current: finish_mirror(current, source_event_id, outcome, now))
    return _public(result)


def interpret_create_response(status, payload):
    if status in (200, 201) and isinstance(payload, dict):
        message_id = str(payload.get("id") or "")
        if _ID.match(message_id):
            return ("sent", message_id)
        return ("unknown", "")
    if status in (408, 429) or status >= 500 or status in (200, 201, 301, 302, 303, 307, 308):
        return ("unknown", "")
    if 400 <= status < 500:
        return ("rejected", "")
    return ("unknown", "")


def _read_payload(response):
    raw = response.read()
    try:
        payload = json.loads((raw or b"{}").decode())
    except (UnicodeDecodeError, json.JSONDecodeError):
        return {}
    return payload if isinstance(payload, dict) else {}


def _request(server, path, access_token, body=None, method=None):
    if not official_server(server) or not usable_token(access_token):
        return None
    data = None if body is None else json.dumps(body, ensure_ascii=False).encode("utf-8")
    if method is None:
        method = "POST" if body is not None else "GET"
    return urllib.request.Request(
        server.rstrip("/") + path,
        data=data,
        method=method,
        headers={
            "Authorization": "Bearer " + access_token,
            "Accept": "application/json",
            "Content-Type": "application/json",
        },
    )


def _open(request, opener, timeout=25):
    if opener is None:
        opener = urllib.request.build_opener(_NoRedirect()).open
    try:
        with opener(request, timeout=timeout) as response:
            return response.status, _read_payload(response)
    except urllib.error.HTTPError as error:
        try:
            return error.code, _read_payload(error)
        finally:
            error.close()
    except (TimeoutError, socket.timeout, urllib.error.URLError, OSError):
        return None


def http_whoami(server, access_token, opener=None):
    request = _request(server, "/team-messaging/v1/persons/~", access_token)
    if request is None:
        return ("unauthorized", "")
    opened = _open(request, opener)
    if opened is None:
        return ("unknown", "")
    status, payload = opened
    if status == 200:
        found = str(payload.get("id") or "")
        if _ID.match(found):
            return ("ok", found)
        return ("unknown", "")
    if status in (401, 403):
        return ("unauthorized", "")
    return ("unknown", "")


def http_create_post(server, chat_id, text, access_token, opener=None):
    if not isinstance(chat_id, str) or not _ID.match(chat_id):
        return ("rejected", "")
    path = "/team-messaging/v1/chats/%s/posts" % urllib.parse.quote(chat_id, safe="")
    request = _request(server, path, access_token, {"text": text})
    if request is None:
        return ("unauthorized", "")
    opened = _open(request, opener)
    if opened is None:
        return ("unknown", "")
    return interpret_create_response(opened[0], opened[1])


def http_update_post(server, chat_id, post_id, text, access_token, opener=None):
    """Replace a post's text. Used to remove the marker after its id is stored."""
    if not isinstance(chat_id, str) or not _ID.match(chat_id):
        return "rejected"
    if not isinstance(post_id, str) or not _ID.match(post_id):
        return "rejected"
    if not isinstance(text, str) or not text.strip():
        return "rejected"
    path = "/team-messaging/v1/chats/%s/posts/%s" % (
        urllib.parse.quote(chat_id, safe=""),
        urllib.parse.quote(post_id, safe=""),
    )
    request = _request(server, path, access_token, {"text": text}, method="PATCH")
    if request is None:
        return "unauthorized"
    opened = _open(request, opener)
    if opened is None:
        return "unknown"
    status, payload = opened
    if status == 200 and str(payload.get("id") or "") == post_id:
        return "updated"
    if status in (401, 403):
        return "unauthorized"
    if 400 <= status < 500:
        return "rejected"
    return "unknown"
