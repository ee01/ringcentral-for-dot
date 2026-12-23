from datetime import datetime, timezone


FORWARDED_CAP = 5000
CLAIM_TTL_SECONDS = 180


def _parse(stamp):
    if not isinstance(stamp, str) or not stamp:
        return None
    for pattern in ("%Y-%m-%dT%H:%M:%S.%fZ", "%Y-%m-%dT%H:%M:%SZ"):
        try:
            return datetime.strptime(stamp, pattern).replace(tzinfo=timezone.utc)
        except ValueError:
            continue
    return None


def ensure_listen_from(state, now):
    if not state.get("sa_listen_from"):
        state["sa_listen_from"] = now
    listen_from = state["sa_listen_from"]
    since = state.get("dots_since") or ""
    if not since or since < listen_from:
        state["dots_since"] = listen_from
    return state["dots_since"]


def release_stale_claims(state, now):
    current = _parse(now)
    claims = state.setdefault("dots_claims", {})
    if current is None:
        return
    for inbox_id, claimed_at in list(claims.items()):
        started = _parse(claimed_at)
        if started is None or (current - started).total_seconds() >= CLAIM_TTL_SECONDS:
            claims.pop(inbox_id, None)


def arm_pending(state, now):
    since = ensure_listen_from(state, now)
    release_stale_claims(state, now)
    pending = []
    for item in state.get("inbox") or []:
        created = item.get("creationTime") or ""
        if created and created > since and item.get("id") not in (state.get("dots_claims") or {}):
            pending.append({"id": item.get("id") or "", "text": item.get("text") or "", "creationTime": created})
    return pending


def claim_pending(state, inbox_id, now):
    inbox_id = inbox_id or ""
    if not any(item.get("id") == inbox_id for item in state.get("inbox") or []):
        return "missing"
    claims = state.setdefault("dots_claims", {})
    if inbox_id in claims:
        return "claimed"
    claims[inbox_id] = now
    return "ok"


def release_claim(state, inbox_id):
    claims = state.setdefault("dots_claims", {})
    claims.pop(inbox_id, None)


def accept_dots(state, dots_id):
    if not dots_id:
        return "skip"
    if dots_id in (state.get("dots_injected") or []) or dots_id in (state.get("dots_forwarded") or []):
        return "skip"
    return "send"


def mark_id(state, key, dots_id):
    items = state.setdefault(key, [])
    if dots_id and dots_id not in items:
        items.append(dots_id)
    if len(items) > FORWARDED_CAP:
        del items[:-FORWARDED_CAP]


def mark_injected(state, dots_id, inbox_id):
    mark_id(state, "dots_injected", dots_id)
    release_claim(state, inbox_id)
    if inbox_id:
        state["inbox"] = [item for item in state.get("inbox") or [] if item.get("id") != inbox_id]
