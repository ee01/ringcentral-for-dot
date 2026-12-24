import assert from "node:assert/strict";
import test from "node:test";
import {
  applySnapshot,
  collectDecision,
  isShanghaiToday,
  markQueueState,
  pendingWork,
} from "../extension/sync-queue.mjs";

const NOW = "2026-12-23T06:00:00.000Z";
const TODAY = "2026-12-23T02:00:00.000Z";
const YESTERDAY = "2026-12-22T10:00:00.000Z";

const dot = (id, sentAt, text = "reply") => ({ id, origin: "dot", text, sentAt });
const user = (id, text = "mine") => ({ id, origin: "user", text, sentAt: TODAY });

test("today's user speech and assistant replies both wait, with their own roles", () => {
  assert.equal(isShanghaiToday(TODAY, NOW), true);
  assert.equal(isShanghaiToday(YESTERDAY, NOW), false);
  assert.equal(isShanghaiToday("", NOW), false);
  const result = applySnapshot([], [
    dot("today", TODAY, "fresh"),
    dot("old", YESTERDAY, "stale"),
    dot("untimed", "", "unknown"),
    user("mine", "same words"),
    dot("assistant-same", TODAY, "same words"),
    { id: "stranger", origin: "unknown", text: "who", sentAt: TODAY },
  ], { seeded: false, now: NOW });
  assert.equal(result.justSeeded, true);
  assert.equal(result.queue.find((item) => item.id === "today").state, "pending");
  assert.equal(result.queue.find((item) => item.id === "today").origin, "dot");
  assert.equal(result.queue.find((item) => item.id === "old").state, "skipped");
  assert.equal(result.queue.find((item) => item.id === "untimed").state, "skipped");
  assert.equal(result.queue.find((item) => item.id === "mine").state, "pending");
  assert.equal(result.queue.find((item) => item.id === "mine").origin, "user");
  assert.equal(result.queue.find((item) => item.id === "stranger"), undefined);
  assert.deepEqual(pendingWork(result.queue).map((item) => item.id).sort(), ["assistant-same", "mine", "today"]);
});

test("an empty day forwards nothing", () => {
  const result = applySnapshot([], [dot("old", YESTERDAY)], { seeded: false, now: NOW });
  assert.equal(pendingWork(result.queue).length, 0);
});

test("a synced Dot is not opened again, and yesterday's pending is dropped after midnight", () => {
  const first = applySnapshot([], [dot("today", TODAY, "fresh")], { seeded: false, now: NOW });
  const synced = markQueueState(first.queue, "today", "synced");
  const again = applySnapshot(synced, [dot("today", TODAY, "fresh")], { seeded: true, now: NOW });
  assert.equal(again.queue.find((item) => item.id === "today").state, "synced");
  assert.equal(again.queue.find((item) => item.id === "today").text, "");
  const nextDay = "2026-12-24T02:00:00.000Z";
  const rolled = applySnapshot(first.queue, [], { seeded: true, now: nextDay });
  assert.equal(rolled.queue.find((item) => item.id === "today").state, "skipped");
  assert.equal(pendingWork(rolled.queue).length, 0);
});

test("a dot request card without a timestamp still syncs on the Shanghai day it was seen", () => {
  const result = applySnapshot([], [{
    id: "request-card",
    origin: "dot",
    text: "Jira 初估\n\n[可选操作]\n• 发到 China Core\n• 先不发",
    sentAt: "",
    requestCard: true,
  }], { seeded: false, now: NOW });
  assert.equal(result.queue.find((item) => item.id === "request-card").state, "pending");
  assert.equal(pendingWork(result.queue).length, 1);
});

test("a failed collect with messages is kept, and a resolved card is not chosen again", () => {
  const kept = collectDecision({
    ok: false,
    error: "r0-id0-tx0-m0-t0",
    page: "r0-id0-tx0-m0-t0",
    messages: [{ id: "user-2", origin: "user", text: "验收原文", sentAt: TODAY }],
  });
  assert.equal(kept.use, true);
  assert.equal(kept.messages[0].id, "user-2");
  const mismatch = collectDecision({
    ok: false,
    error: "conversation-mismatch",
    messages: [{ id: "other", origin: "user", text: "别的会话", sentAt: TODAY }],
  });
  assert.equal(mismatch.use, false);
  assert.equal(mismatch.code, "conversation-mismatch");
  const empty = collectDecision({ ok: false, error: "r1-id0-tx0-m0-t1", page: "r1-id0-tx0-m0-t1", messages: [] });
  assert.equal(empty.use, false);
  assert.equal(empty.code, "r1-id0-tx0-m0-t1");
  const card = "请确认\n\n[可选操作]\n• 继续";
  const first = applySnapshot([], [{ id: "card-1", origin: "dot", text: card, sentAt: "", requestCard: true }], { seeded: true, now: NOW });
  const synced = markQueueState(first.queue, "card-1", "synced");
  const again = applySnapshot(synced, [{
    id: "card-1",
    origin: "dot",
    text: `${card}\n• 已解决`,
    sentAt: "",
    requestCard: true,
  }], { seeded: true, now: NOW });
  assert.equal(again.queue.find((item) => item.id === "card-1").state, "synced");
  assert.equal(pendingWork(again.queue).some((item) => item.id === "card-1"), false);
});

test("an injected echo stays out of the forward queue", () => {
  const echoed = [{
    id: "e1",
    origin: "user",
    state: "echo",
    sentAt: TODAY,
    text: "",
    textPreview: "sent",
    firstSeenAt: NOW,
    lastSeenAt: NOW,
    syncedAt: "",
  }];
  const next = applySnapshot(echoed, [user("e1")], { seeded: true, now: NOW });
  assert.equal(next.queue.find((item) => item.id === "e1").state, "echo");
  assert.equal(pendingWork(next.queue).length, 0);
});
