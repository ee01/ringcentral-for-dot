import hmac
import json
import os
import secrets
import sys
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Dict, Optional

from dotsync import accept_dots, arm_pending, claim_pending, consume_injection_echo, mark_id, mark_injected, release_claim
from loopguard import apply_post, remember_outbound, seed_seen
from mirror import (
    default_mirror_identity,
    display_text,
    http_create_post,
    http_update_post,
    http_whoami,
    marker_source,
    interpret_create_response,
    recover_after_restart,
    run_dots_mirror,
    mirror_user_credentials,
    mirror_user_ready,
    run_mirror,
)
from rcclient import RcError, RingCentral, list_posts, normalize_post, resolve_binding, send_post, subscription_body


def load_env(path: Path) -> Dict[str, str]:
    values: Dict[str, str] = {}
    if not path.exists():
        return values
    for line in path.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        values[key.strip()] = value.strip().strip('"').strip("'")
    return values


def config_dir() -> Path:
    override = os.environ.get("CHAT_CONFIG_DIR")
    return Path(override) if override else Path.home() / ".config" / "chat-bridge"


class Settings:
    def __init__(self, config: Dict[str, str], credentials: Dict[str, str], voice_config: Dict[str, str], voice_credentials: Dict[str, str]):
        self.enabled = config.get("CHAT_ENABLED", "false").lower() == "true"
        self.transport = config.get("TRANSPORT", "poll")
        self.poll_seconds = max(3, int(config.get("POLL_SECONDS", "5") or "5"))
        self.bind_host = config.get("BIND_HOST", "127.0.0.1")
        self.bind_port = int(config.get("BIND_PORT", "8787") or "8787")
        self.server = config.get("RC_SERVER_URL") or voice_config.get("RC_VOICE_SERVER_URL") or "https://platform.ringcentral.com"
        self.target_extension = config.get("CHAT_TARGET_EXTENSION") or voice_config.get("VOICE_OWNER_EXTENSION") or ""
        self.sender_name = (voice_config.get("VOICE_OWNER_NAME") or config.get("CHAT_MIRROR_SENDER_NAME") or "").strip()
        self.dots_conversation = config.get("CHAT_DOTS_CONVERSATION") or ""
        self.mirror = config.get("CHAT_MIRROR_AS_TARGET", "false").lower() == "true"
        self.mirror_identity = default_mirror_identity(config.get("CHAT_MIRROR_IDENTITY"))
        mirror_user = mirror_user_credentials(credentials)
        self.mirror_client_id = mirror_user["client_id"]
        self.mirror_client_secret = mirror_user["client_secret"]
        self.mirror_jwt = mirror_user["jwt"]
        self.public_base = config.get("PUBLIC_BASE_URL", "").rstrip("/")
        self.webhook_route = config.get("WEBHOOK_ROUTE", "")
        self.webhook_verification = config.get("WEBHOOK_VERIFICATION_TOKEN", "")
        read_voice = config.get("READ_VOICE_CREDENTIALS", "true").lower() == "true"
        source = voice_credentials if read_voice else credentials
        if read_voice:
            self.client_id = source.get("RC_VOICE_CLIENT_ID", "")
            self.client_secret = source.get("RC_VOICE_CLIENT_SECRET", "")
            self.jwt = source.get("RC_VOICE_JWT", "")
        else:
            self.client_id = source.get("RC_CLIENT_ID", "")
            self.client_secret = source.get("RC_CLIENT_SECRET", "")
            self.jwt = source.get("RC_JWT", "")
        self.local_token = credentials.get("CHAT_LOCAL_TOKEN", "")
        self.target_client_id = credentials.get("RC_TARGET_CLIENT_ID", "")
        self.target_client_secret = credentials.get("RC_TARGET_CLIENT_SECRET", "")
        self.target_jwt = credentials.get("RC_TARGET_JWT", "")

    def service_ready(self) -> bool:
        return bool(self.client_id and self.client_secret and self.jwt and self.target_extension and self.local_token)

    def webhook_configured(self) -> bool:
        return bool(
            self.transport == "webhook"
            and self.public_base.startswith("https://")
            and self.webhook_route
            and len(self.webhook_verification) >= 16
        )

    def target_ready(self) -> bool:
        return bool(self.target_client_id and self.target_client_secret and self.target_jwt)

    def mirror_config(self) -> dict:
        return {
            "enabled": self.enabled,
            "mirror": self.mirror,
            "identity": self.mirror_identity,
            "token_present": mirror_user_ready({
                "RC_MIRROR_CLIENT_ID": self.mirror_client_id,
                "RC_MIRROR_CLIENT_SECRET": self.mirror_client_secret,
                "RC_MIRROR_JWT": self.mirror_jwt,
            }),
            "server": self.server,
            "sender_name": self.sender_name,
            "conversation_id": self.dots_conversation,
        }


def load_settings() -> Settings:
    root = config_dir()
    voice_root = Path.home() / ".config" / "voice-bridge"
    return Settings(
        load_env(root / "config"),
        load_env(root / "credentials"),
        load_env(voice_root / "config"),
        load_env(voice_root / "credentials"),
    )


def default_state() -> dict:
    return {
        "initialized": False,
        "seen": [],
        "inbox": [],
        "outbound": [],
        "self_id": "",
        "target_id": "",
        "chat_id": "",
        "subscription_id": "",
        "dots_since": "",
        "dots_claims": {},
        "dots_forwarded": [],
        "dots_injected": [],
        "mirrors": [],
        "mirror_quarantine": [],
    }


class Store:
    def __init__(self, path: Path):
        self.path = path
        self.lock = threading.Lock()
        self.path.parent.mkdir(parents=True, exist_ok=True)
        if not self.path.exists():
            self.path.write_text(json.dumps(default_state()))
            os.chmod(self.path, 0o600)

    def read(self) -> dict:
        with self.lock:
            try:
                state = json.loads(self.path.read_text() or "{}")
            except json.JSONDecodeError:
                state = default_state()
            for key, value in default_state().items():
                state.setdefault(key, value)
            return state

    def update(self, mutate):
        with self.lock:
            try:
                state = json.loads(self.path.read_text() or "{}")
            except json.JSONDecodeError:
                state = default_state()
            for key, value in default_state().items():
                state.setdefault(key, value)
            result = mutate(state)
            temporary = self.path.with_suffix(".json.tmp")
            temporary.write_text(json.dumps(state))
            os.chmod(temporary, 0o600)
            os.replace(temporary, self.path)
            return result


def log(event: str, **fields) -> None:
    safe = " ".join("%s=%s" % (key, value) for key, value in fields.items())
    print(event + (" " + safe if safe else ""), flush=True)


class Service:
    def __init__(self):
        self.store = Store(config_dir() / "state.json")
        self.settings = load_settings()
        self.last_error = "none"
        self.chat_ready = False
        self._rc: Optional[RingCentral] = None
        self._target_rc: Optional[RingCentral] = None
        self._lock = threading.Lock()
        self.store.update(lambda state: recover_after_restart(state, time.time()))

    def reload(self) -> None:
        previous = (
            self.settings.server,
            self.settings.client_id,
            self.settings.jwt,
            self.settings.target_jwt,
        )
        self.settings = load_settings()
        current = (
            self.settings.server,
            self.settings.client_id,
            self.settings.jwt,
            self.settings.target_jwt,
        )
        if current != previous:
            self._rc = None
            self._target_rc = None

    def client(self) -> RingCentral:
        if self._rc is None:
            settings = self.settings
            self._rc = RingCentral(settings.server, settings.client_id, settings.client_secret, settings.jwt)
        return self._rc

    def target_client(self) -> RingCentral:
        if self._target_rc is None:
            settings = self.settings
            self._target_rc = RingCentral(
                settings.server,
                settings.target_client_id,
                settings.target_client_secret,
                settings.target_jwt,
            )
        return self._target_rc

    def poll_once(self) -> None:
        settings = self.settings
        if not settings.enabled:
            self.last_error = "disabled"
            self.chat_ready = False
            return
        if not settings.service_ready():
            self.last_error = "credentials_incomplete"
            self.chat_ready = False
            return
        state = self.store.read()
        try:
            if not (state.get("self_id") and state.get("target_id") and state.get("chat_id")):
                binding = resolve_binding(self.client(), settings.target_extension)
                self.store.update(
                    lambda current: current.update(
                        {"self_id": binding[0], "target_id": binding[1], "chat_id": binding[2]}
                    )
                )
                state = self.store.read()
            self.chat_ready = True
            posts = list_posts(self.client(), state["chat_id"])
            if settings.webhook_configured() and not state.get("subscription_id"):
                self.ensure_subscription()
        except RcError as error:
            self.last_error = error.code
            self.chat_ready = False
            log("rc_error", code=error.code, status=error.status)
            self.store.update(
                lambda current: current.update({"self_id": "", "target_id": "", "chat_id": ""})
            )
            return

        def mutate(current):
            if current.get("chat_id") != state["chat_id"]:
                return "stale", 0
            if not current.get("initialized"):
                return "seeded", seed_seen(current, posts)
            forwarded = 0
            for item in posts:
                if item["chatId"] and item["chatId"] != current["chat_id"]:
                    continue
                if apply_post(current, item, time.time()) == "forward":
                    forwarded += 1
            return "polled", forwarded

        kind, count = self.store.update(mutate)
        self.last_error = "none"
        log("poll", result=kind, count=count, transport=settings.transport)
        self._hide_polled_markers(state, posts)

    def ensure_subscription(self) -> None:
        settings = self.settings
        if self.store.read().get("subscription_id"):
            return
        payload = self.client().post(
            "/restapi/v1.0/subscription",
            subscription_body(settings.public_base, settings.webhook_route, settings.webhook_verification),
        )
        subscription_id = str(payload.get("id") or "")

        def save(current):
            current["subscription_id"] = subscription_id

        self.store.update(save)
        log("webhook_subscription", present=bool(subscription_id))

    def accept_webhook(self, payload: dict) -> None:
        body = payload.get("body") if isinstance(payload, dict) else None
        if not isinstance(body, dict) or not body.get("id"):
            return
        post = normalize_post(body)

        def mutate(state):
            if not state.get("initialized") or not state.get("chat_id"):
                return "not_ready"
            if post["chatId"] and post["chatId"] != state["chat_id"]:
                return "other_chat"
            return apply_post(state, post, time.time())

        decision = self.store.update(mutate)
        log("webhook_post", result=decision)

    def send(self, text: str, mirror: bool) -> str:
        if mirror:
            raise RcError(409, "mirror_requires_event")
        settings = self.settings
        if not settings.enabled:
            raise RcError(409, "disabled")
        cleaned = text.strip()
        if not cleaned or len(cleaned) > 8000:
            raise RcError(400, "invalid_text")
        role = "service"
        client = self.client()
        record = {}

        def start(state):
            if not state.get("chat_id") or not state.get("self_id"):
                raise RcError(409, "chat_not_ready")
            nonlocal record
            record = remember_outbound(state.setdefault("outbound", []), cleaned, role, time.time())
            return state["chat_id"]

        try:
            chat_id = self.store.update(start)
            message_id = send_post(client, chat_id, cleaned)
        except Exception:
            if record:
                self.store.update(lambda state: state["outbound"].remove(record) if record in state["outbound"] else None)
            raise

        def finish(state):
            record["id"] = message_id
            if message_id not in state["seen"]:
                state["seen"].append(message_id)
            return message_id

        self.store.update(finish)
        log("sent", role=role)
        return message_id

    def _hide_polled_markers(self, state: dict, posts) -> None:
        if not self.settings.mirror_client_id:
            return
        token = ""
        try:
            token = RingCentral(
                self.settings.server,
                self.settings.mirror_client_id,
                self.settings.mirror_client_secret,
                self.settings.mirror_jwt,
            ).token()
        except RcError:
            return
        if not token:
            return
        target = str(state.get("target_id") or "")
        for item in posts:
            if str(item.get("creatorId") or "") != target or not marker_source(item.get("text") or ""):
                continue
            self._hide_marker(state.get("chat_id") or "", item.get("id") or "", item.get("text") or "", token)

    def _hide_marker(self, chat_id: str, post_id: str, body: str, access_token: str) -> None:
        cleaned = display_text(body)
        if not cleaned or cleaned == body or not post_id:
            return
        result = http_update_post(self.settings.server, chat_id, post_id, cleaned, access_token)
        log("marker_hidden", result=result)

    def submit_mirror(self, payload: dict) -> dict:
        config = self.settings.mirror_config()
        if config.get("token_present"):
            config = dict(config)
            config["identity"] = "user"
        exchanged = RingCentral(
            self.settings.server,
            self.settings.mirror_client_id,
            self.settings.mirror_client_secret,
            self.settings.mirror_jwt,
        )

        def user_access_token():
            try:
                return exchanged.token()
            except RcError:
                return ""

        def identify():
            token = user_access_token()
            if not token:
                return ("unauthorized", "")
            return http_whoami(self.settings.server, token)

        def poster(chat_id, text):
            if config["identity"] == "service_attributed":
                try:
                    return ("sent", send_post(self.client(), chat_id, text))
                except RcError as error:
                    return interpret_create_response(error.status, {})
            token = user_access_token()
            if not token:
                return ("rejected", "")
            outcome = http_create_post(self.settings.server, chat_id, text, token)
            if outcome[0] == "sent":
                self._hide_marker(chat_id, outcome[1], text, token)
            return outcome

        def persist(mutate):
            return self.store.update(mutate)

        result = run_mirror(self.store.read(), payload, config, identify, poster, time.time(), persist)
        log("mirror", result=result.get("status") or result.get("error") or "", source=result.get("sourceEventId") or "")
        return result

    def submit_dots(self, dots_id: str, text: str, origin: str, conversation_id: str) -> dict:
        config = self.settings.mirror_config()
        chosen = {"identity": "service_attributed"}
        exchanged = RingCentral(
            self.settings.server,
            self.settings.mirror_client_id,
            self.settings.mirror_client_secret,
            self.settings.mirror_jwt,
        )

        def user_access_token():
            try:
                return exchanged.token()
            except RcError:
                return ""

        def identify():
            token = user_access_token()
            if not token:
                return ("unauthorized", "")
            return http_whoami(self.settings.server, token)

        def poster(chat_id, body):
            if chosen["identity"] == "user":
                token = user_access_token()
                if not token:
                    return ("rejected", "")
                outcome = http_create_post(self.settings.server, chat_id, body, token)
                if outcome[0] == "sent":
                    self._hide_marker(chat_id, outcome[1], body, token)
                return outcome
            try:
                return ("sent", send_post(self.client(), chat_id, body))
            except RcError as error:
                return interpret_create_response(error.status, {})

        def persist(mutate):
            return self.store.update(mutate)

        result = run_dots_mirror(
            self.store.read(),
            dots_id,
            text,
            config,
            identify,
            poster,
            time.time(),
            persist,
            lambda identity: chosen.__setitem__("identity", identity),
            origin,
            conversation_id,
        )
        log("dots_mirror", result=result.get("status") or result.get("error") or "", identity=chosen["identity"])
        return result

    def snapshot(self) -> dict:
        state = self.store.read()
        settings = self.settings
        return {
            "ok": self.last_error in ("none", "disabled"),
            "enabled": settings.enabled,
            "transport": settings.transport,
            "chatReady": bool(state.get("chat_id") and state.get("initialized") and self.last_error == "none"),
            "mirror": settings.mirror,
            "mirrorIdentity": settings.mirror_identity,
            "webhookConfigured": settings.webhook_configured(),
            "lastError": self.last_error,
            "inbox": len(state.get("inbox") or []),
        }


SERVICE = Service()


class Handler(BaseHTTPRequestHandler):
    server_version = "chat-bridge"

    def log_message(self, fmt, *args):
        log("http", path=self.path.split("?", 1)[0], code=args[1] if len(args) > 1 else "")

    def _json(self, status: int, payload: dict, headers: Optional[Dict[str, str]] = None) -> None:
        raw = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        for key, value in (headers or {}).items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(raw)

    def _empty(self, status: int, headers: Optional[Dict[str, str]] = None) -> None:
        self.send_response(status)
        self.send_header("Content-Length", "0")
        for key, value in (headers or {}).items():
            self.send_header(key, value)
        self.end_headers()

    def _authorized(self) -> bool:
        expected = SERVICE.settings.local_token
        header = self.headers.get("Authorization", "")
        supplied = header[7:] if header.startswith("Bearer ") else ""
        if not expected or not supplied:
            return False
        return hmac.compare_digest(supplied, expected)

    def _read_json(self) -> dict:
        length = int(self.headers.get("Content-Length", "0") or "0")
        if length < 0 or length > 20000:
            raise RcError(400, "invalid_body")
        raw = self.rfile.read(length) if length else b"{}"
        try:
            payload = json.loads(raw.decode() or "{}")
        except json.JSONDecodeError as error:
            raise RcError(400, "invalid_json") from error
        if not isinstance(payload, dict):
            raise RcError(400, "invalid_json")
        return payload

    def do_GET(self):
        path = urllib.parse.urlsplit(self.path).path
        if path == "/health":
            self._json(200, SERVICE.snapshot())
            return
        if path == "/v1/inbox":
            if not self._authorized():
                self._json(401, {"error": "unauthorized"})
                return
            state = SERVICE.store.read()
            self._json(200, {"messages": state.get("inbox") or []})
            return
        self._json(404, {"error": "not_found"})

    def do_POST(self):
        path = urllib.parse.urlsplit(self.path).path
        try:
            if path.startswith("/webhooks/ringcentral/"):
                self._webhook(path)
                return
            if not self._authorized():
                self._json(401, {"error": "unauthorized"})
                return
            payload = self._read_json()
            if path == "/v1/send":
                message_id = SERVICE.send(str(payload.get("text") or ""), mirror=False)
                self._json(200, {"id": message_id})
                return
            if path == "/v1/mirror":
                result = SERVICE.submit_mirror(payload)
                if result.get("error"):
                    self._json(result.get("http") or 409, {"error": result["error"]})
                    return
                self._json(result.get("http") or 200, {"id": result.get("rcMessageId") or "", "status": result.get("status") or "sent"})
                return
            if path == "/v1/inbox/ack":
                ids = payload.get("ids") if isinstance(payload.get("ids"), list) else []
                wanted = {str(item) for item in ids}

                def mutate(state):
                    state["inbox"] = [item for item in state.get("inbox") or [] if item.get("id") not in wanted]
                    return len(state["inbox"])

                remaining = SERVICE.store.update(mutate)
                self._json(200, {"remaining": remaining})
                return
            if path == "/v1/dots/pending":
                messages = SERVICE.store.update(lambda state: arm_pending(state, time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime())))
                self._json(200, {"messages": messages[:1]})
                return
            if path == "/v1/dots/claim":
                status = SERVICE.store.update(lambda state: claim_pending(state, str(payload.get("inboxId") or ""), time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime())))
                self._json(200, {"status": status})
                return
            if path == "/v1/dots/release":
                SERVICE.store.update(lambda state: release_claim(state, str(payload.get("inboxId") or "")) or "released")
                self._json(200, {"status": "released"})
                return
            if path == "/v1/dots/in":
                dots_id = str(payload.get("dotsId") or "")
                origin = str(payload.get("origin") or "")
                text = str(payload.get("text") or "")
                conversation_id = str(payload.get("conversationId") or "")
                if not text.strip():
                    raise RcError(400, "invalid_dots")
                decision = SERVICE.store.update(lambda state: accept_dots(state, dots_id))
                if decision != "send":
                    self._json(200, {"status": "skip"})
                    return
                echo = SERVICE.store.update(
                    lambda state: consume_injection_echo(state, dots_id, text, origin, time.time())
                )
                if echo:
                    log("dots_injection_echo")
                    self._json(200, {"status": "skip"})
                    return
                result = SERVICE.submit_dots(dots_id, text, origin, conversation_id)
                if result.get("error") in ("mirror_sender_unknown", "mirror_unbound", "mirror_sender_unnamed", "user_identity_unverified"):
                    self._json(200, {"status": "refused", "code": result["error"]})
                    return
                if result.get("error"):
                    raise RcError(result.get("http") or 409, result["error"])
                SERVICE.store.update(lambda state: mark_id(state, "dots_forwarded", dots_id) or "marked")
                log("dots_forward", origin=origin)
                self._json(200, {"status": "sent", "id": result.get("rcMessageId") or ""})
                return
            if path == "/v1/dots/injected":
                dots_id = str(payload.get("dotsId") or "")
                inbox_id = str(payload.get("inboxId") or "")
                SERVICE.store.update(lambda state: mark_injected(state, dots_id, inbox_id) or "injected")
                log("dots_injected")
                self._json(200, {"status": "injected"})
                return
            self._json(404, {"error": "not_found"})
        except RcError as error:
            status = error.status if error.status in (400, 401, 409) else 502
            self._json(status, {"error": error.code})

    def _webhook(self, path: str) -> None:
        settings = SERVICE.settings
        route = path[len("/webhooks/ringcentral/") :]
        validation = self.headers.get("Validation-Token")
        if validation is not None and int(self.headers.get("Content-Length", "0") or "0") == 0:
            self._empty(200, {"Validation-Token": validation})
            return
        if not settings.webhook_configured() or not hmac.compare_digest(route, settings.webhook_route):
            self._json(404, {"error": "not_found"})
            return
        supplied = self.headers.get("Verification-Token", "")
        if not hmac.compare_digest(supplied, settings.webhook_verification):
            self._json(401, {"error": "unauthorized"})
            return
        payload = self._read_json()
        SERVICE.accept_webhook(payload)
        self._empty(200)


def serve() -> None:
    settings = SERVICE.settings
    if settings.bind_host != "127.0.0.1":
        raise SystemExit("chat bridge only binds loopback")
    server = ThreadingHTTPServer((settings.bind_host, settings.bind_port), Handler)
    thread = threading.Thread(target=server.serve_forever, name="chat-http", daemon=True)
    thread.start()
    log("listening", port=settings.bind_port)
    while True:
        started = time.time()
        try:
            SERVICE.reload()
            SERVICE.poll_once()
        except Exception as error:
            SERVICE.last_error = error.__class__.__name__
            log("tick_error", error=error.__class__.__name__)
        delay = max(1, SERVICE.settings.poll_seconds - (time.time() - started))
        time.sleep(delay)


def main() -> None:
    if len(sys.argv) > 1 and sys.argv[1] == "token":
        print(secrets.token_urlsafe(32))
        return
    serve()


if __name__ == "__main__":
    main()
