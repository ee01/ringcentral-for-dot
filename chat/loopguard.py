import hashlib
from typing import Dict, List


def fingerprint(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def classify(post: Dict[str, str], self_id: str, target_id: str, outbound: List[dict], now: float) -> str:
    """Decide whether a Team Messaging post should be handed to DOTS.

    Messages this service created are dropped. A mirror posted with the target
    user's token is dropped by id, and also by text fingerprint until that
    record expires, so a fast webhook cannot loop back into DOTS.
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
        role = item.get("role")
        if role == "target" and creator == target_id:
            return "drop:mirror"
        if role == "service" and creator == self_id:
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


def apply_post(state: dict, post: dict, now: float) -> str:
    post_id = post.get("id") or ""
    seen = state.setdefault("seen", [])
    if post_id and post_id in seen:
        return "seen"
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
    if post_id:
        seen.append(post_id)
        if len(seen) > 5000:
            del seen[:-5000]
    return decision
