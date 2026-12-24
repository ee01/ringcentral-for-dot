#!/usr/bin/env python3
import json
import struct
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path


def config_dir():
    return Path.home() / ".config" / "chat-bridge"


def load_env(path):
    values = {}
    if not path.exists():
        return values
    for line in path.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        values[key.strip()] = value.strip().strip('"').strip("'")
    return values


def read_message():
    raw_len = sys.stdin.buffer.read(4)
    if len(raw_len) < 4:
        return None
    length = struct.unpack("<I", raw_len)[0]
    if length <= 0 or length > 200000:
        return None
    raw = sys.stdin.buffer.read(length)
    if len(raw) < length:
        return None
    return json.loads(raw.decode())


def write_message(payload):
    raw = json.dumps(payload).encode()
    sys.stdout.buffer.write(struct.pack("<I", len(raw)))
    sys.stdout.buffer.write(raw)
    sys.stdout.buffer.flush()


def proxy(token, method, path, payload):
    body = json.dumps(payload).encode()
    request = urllib.request.Request(
        f"http://127.0.0.1:8787{path}",
        data=body,
        method=method,
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(request, timeout=8) as response:
            return json.loads(response.read().decode() or "{}")
    except urllib.error.HTTPError as error:
        detail = error.read().decode() or "{}"
        try:
            parsed = json.loads(detail)
        except json.JSONDecodeError:
            parsed = {"error": "bridge_http"}
        parsed["ok"] = False
        return parsed


def note(kind, status):
    path = Path.home() / "chat-bridge" / "logs" / "host.log"
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a") as handle:
        stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        handle.write(f"{stamp} {kind} {status}\n")


def handle(message):
    request_id = message.get("requestId")
    config = load_env(config_dir() / "config")
    credentials = load_env(config_dir() / "credentials")
    token = credentials.get("CHAT_LOCAL_TOKEN", "")
    kind = message.get("type")
    if kind == "trace":
        code = str(message.get("code") or "unknown")
        if len(code) > 40 or any(char.isspace() for char in code):
            code = "invalid"
        note("trace", code)
        return {"requestId": request_id, "ok": True}
    if kind == "config":
        note("config", "ok")
        return {
            "requestId": request_id,
            "ok": True,
            "enabled": config.get("CHAT_DOTS_ENABLED", "false").lower() == "true",
            "conversationId": config.get("CHAT_DOTS_CONVERSATION", ""),
            "pageUrl": config.get("CHAT_DOTS_URL", ""),
        }
    if not token:
        return {"requestId": request_id, "ok": False, "error": "local_token_missing"}
    routes = {
        "pending": ("/v1/dots/pending", {}),
        "claim": ("/v1/dots/claim", {"inboxId": message.get("inboxId") or ""}),
        "release": ("/v1/dots/release", {"inboxId": message.get("inboxId") or ""}),
        "forward": ("/v1/dots/in", {
            "dotsId": message.get("dotsId") or "",
            "origin": message.get("origin") or "",
            "conversationId": message.get("conversationId") or "",
            "text": message.get("text") or "",
        }),
        "injected": ("/v1/dots/injected", {
            "dotsId": message.get("dotsId") or "",
            "inboxId": message.get("inboxId") or "",
        }),
    }
    if kind not in routes:
        return {"requestId": request_id, "ok": False, "error": "unknown_command"}
    path, payload = routes[kind]
    result = proxy(token, "POST", path, payload)
    result["requestId"] = request_id
    result["ok"] = "error" not in result
    result.pop("text", None)
    note(kind, "ok" if result["ok"] else str(result.get("error") or "fail")[:40])
    return result


def main():
    while True:
        message = read_message()
        if message is None:
            return
        try:
            write_message(handle(message))
        except Exception:
            write_message({"requestId": message.get("requestId"), "ok": False, "error": "host_failed"})


if __name__ == "__main__":
    main()
