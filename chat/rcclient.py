import base64
import json
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Optional


class RcError(Exception):
    def __init__(self, status: int, code: str):
        super().__init__(code or "http_%s" % status)
        self.status = status
        self.code = code or "http_%s" % status


def error_code(payload, status: int) -> str:
    if isinstance(payload, dict):
        errors = payload.get("errors") or []
        if errors and isinstance(errors[0], dict):
            return str(errors[0].get("errorCode") or status)
        if payload.get("errorCode"):
            return str(payload["errorCode"])
    return "http_%s" % status


class RingCentral:
    def __init__(self, server: str, client_id: str, client_secret: str, jwt: str):
        self.server = server.rstrip("/")
        self.client_id = client_id
        self.client_secret = client_secret
        self.jwt = jwt
        self._token = ""
        self._deadline = 0.0

    def token(self) -> str:
        now = time.time()
        if self._token and now < self._deadline:
            return self._token
        basic = base64.b64encode((self.client_id + ":" + self.client_secret).encode()).decode()
        body = urllib.parse.urlencode(
            {
                "grant_type": "urn:ietf:params:oauth:grant-type:jwt-bearer",
                "assertion": self.jwt,
            }
        ).encode()
        request = urllib.request.Request(
            self.server + "/restapi/oauth/token",
            data=body,
            method="POST",
            headers={
                "Authorization": "Basic " + basic,
                "Content-Type": "application/x-www-form-urlencoded",
                "Accept": "application/json",
            },
        )
        status, payload = self._read(request)
        if status != 200 or not isinstance(payload, dict) or not payload.get("access_token"):
            raise RcError(status, error_code(payload, status))
        self._token = str(payload["access_token"])
        self._deadline = now + max(30, int(payload.get("expires_in") or 3600) - 60)
        return self._token

    def get(self, path: str):
        return self._json("GET", path, None)

    def post(self, path: str, body: dict):
        return self._json("POST", path, body)

    def _json(self, method: str, path: str, body: Optional[dict]):
        data = None if body is None else json.dumps(body).encode()
        request = urllib.request.Request(
            self.server + path,
            data=data,
            method=method,
            headers={
                "Authorization": "Bearer " + self.token(),
                "Accept": "application/json",
                "Content-Type": "application/json",
            },
        )
        status, payload = self._read(request)
        if status < 200 or status >= 300:
            raise RcError(status, error_code(payload, status))
        return payload

    def _read(self, request):
        try:
            with urllib.request.urlopen(request, timeout=25) as response:
                raw = response.read().decode()
                return response.status, json.loads(raw or "{}")
        except urllib.error.HTTPError as error:
            raw = error.read().decode("utf-8", "replace")
            try:
                payload = json.loads(raw or "{}")
            except json.JSONDecodeError:
                payload = {}
            return error.code, payload


def normalize_post(post: dict) -> dict:
    text = post.get("text")
    return {
        "id": str(post.get("id") or ""),
        "chatId": str(post.get("chatId") or ""),
        "creatorId": str(post.get("creatorId") or ""),
        "text": text if isinstance(text, str) else "",
        "creationTime": str(post.get("creationTime") or ""),
    }


def resolve_binding(rc: RingCentral, extension_number: str):
    me = rc.get("/team-messaging/v1/persons/~")
    self_id = str(me.get("id") or "")
    if not self_id:
        raise RcError(200, "self_missing")
    quoted = urllib.parse.quote(extension_number)
    found = rc.get("/restapi/v1.0/account/~/extension?extensionNumber=%s&perPage=5" % quoted)
    records = found.get("records") or []
    if len(records) != 1:
        raise RcError(404, "target_extension_not_unique")
    contact = records[0].get("contact") or {}
    email = str(contact.get("email") or "").strip().lower()
    extension_id = str(records[0].get("id") or "")
    person = rc.get("/team-messaging/v1/persons/" + urllib.parse.quote(extension_id))
    person_email = str(person.get("email") or "").strip().lower()
    target_id = str(person.get("id") or "")
    if not email or not target_id or person_email != email:
        raise RcError(404, "target_person_mismatch")
    chat_id = ""
    page = "/team-messaging/v1/conversations?recordCount=50"
    for _ in range(5):
        payload = rc.get(page)
        for record in payload.get("records") or []:
            if record.get("type") != "Direct":
                continue
            members = {str(member.get("id") or "") for member in record.get("members") or []}
            if members == {self_id, target_id}:
                chat_id = str(record.get("id") or "")
                break
        if chat_id:
            break
        navigation = payload.get("navigation") or {}
        next_page = navigation.get("nextPage") or {}
        uri = next_page.get("uri") if isinstance(next_page, dict) else ""
        if not uri or not uri.startswith(rc.server):
            break
        page = uri[len(rc.server) :]
    if not chat_id:
        raise RcError(404, "direct_chat_missing")
    return self_id, target_id, chat_id


def list_posts(rc: RingCentral, chat_id: str):
    payload = rc.get(
        "/team-messaging/v1/chats/%s/posts?recordCount=50" % urllib.parse.quote(chat_id)
    )
    posts = [normalize_post(item) for item in payload.get("records") or []]
    posts.sort(key=lambda item: item["creationTime"])
    return posts


def send_post(rc: RingCentral, chat_id: str, text: str) -> str:
    payload = rc.post(
        "/team-messaging/v1/chats/%s/posts" % urllib.parse.quote(chat_id),
        {"text": text},
    )
    message_id = str((payload or {}).get("id") or "")
    if not message_id:
        raise RcError(200, "post_id_missing")
    return message_id


def subscription_body(public_base: str, route: str, verification: str) -> dict:
    return {
        "eventFilters": ["/team-messaging/v1/posts"],
        "deliveryMode": {
            "transportType": "WebHook",
            "address": public_base.rstrip("/") + "/webhooks/ringcentral/" + route,
            "verificationToken": verification,
        },
        "expiresIn": 604800,
    }
