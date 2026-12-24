import hashlib
from typing import Dict, List


def fingerprint(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def classify(post: Dict[str, str], self_id: str, target_id: str, outbound: List[dict], now: float) -> str:
    """Decide whether a Team Messaging post should be handed to DOTS.

    Posts this service created are dropped by id. The service account's own
    author is always dropped. A target user's text is not a duplicate key:
    the mirror ledger owns an in-flight echo, and a new post with the same
    words still passes.
    """
    post_id = post.get("id") or ""
    creator = post.get("creatorId") or ""
    text = post.get("text") or ""
    if not post_id:
        return "drop:missing_id"
    digest = fingerprint(text)
    for item in outbound:
        if item.get("id") and item["id"] == post_id:
            return "drop:own_id"
        if item.get("until", 0) < now or item.get("fingerprint") != digest:
            continue
        if item.get("role") == "service" and creator == self_id:
            return "drop:service_echo"
    if creator == self_id:
        return "drop:from_self"
    if creator != target_id:
        return "drop:not_target"
    if not text.strip():
        return "drop:empty"
    return "forward"


def remember_outbound(outbound: List[dict], text: str, role: str, now: float, ttl: float = 600, message_id: str = "") -> dict:
    record = {
        "id": message_id,
        "fingerprint": fingerprint(text),
        "role": role,
        "until": now + ttl,
    }
    outbound.append(record)
    if len(outbound) > 1000:
        del outbound[:-1000]
    return record


def seed_seen(state: dict, posts: List[dict]) -> int:
    if state.get("initialized"):
        return 0
    seen = state.setdefault("seen", [])
    added = 0
    for post in posts:
        post_id = post.get("id") or ""
        if post_id and post_id not in seen:
            seen.append(post_id)
            added += 1
    state["initialized"] = True
    return added


def remember_seen(state: dict, post_id: str) -> None:
    if not post_id:
        return
    seen = state.setdefault("seen", [])
    if post_id not in seen:
        seen.append(post_id)
    if len(seen) > 5000:
        del seen[:-5000]


def apply_post(state: dict, post: dict, now: float) -> str:
    post_id = post.get("id") or ""
    seen = state.setdefault("seen", [])
    if post_id and post_id in seen:
        return "seen"
    from mirror import observe_inbound

    observed = observe_inbound(state, post, now)
    if observed:
        return observed
    decision = classify(
        post,
        state.get("self_id") or "",
        state.get("target_id") or "",
        state.setdefault("outbound", []),
        now,
    )
    if decision == "forward":
        inbox = state.setdefault("inbox", [])
        inbox.append(
            {
                "id": post_id,
                "text": post.get("text") or "",
                "creationTime": post.get("creationTime") or "",
            }
        )
        if len(inbox) > 200:
            del inbox[:-200]
    remember_seen(state, post_id)
    return decision
