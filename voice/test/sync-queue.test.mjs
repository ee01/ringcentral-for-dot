import assert from "node:assert/strict";
import test from "node:test";
import {
  applySnapshot,
  isShanghaiToday,
  markQueueState,
  pendingWork,
} from "../extension/sync-queue.mjs";

const NOW = "2026-12-23T06:00:00.000Z";
const TODAY = "2026-12-23T02:00:00.000Z";
const YESTERDAY = "2026-12-22T10:00:00.000Z";

const dot = (id, sentAt, text = "reply") => ({ id, origin: "dot", text, sentAt });
const user = (id, text = "mine") => ({ id, origin: "user", text, sentAt: TODAY });

test("only a Dot message from the Shanghai day is waiting to sync", () => {
  assert.equal(isShanghaiToday(TODAY, NOW), true);
  assert.equal(isShanghaiToday(YESTERDAY, NOW), false);
  assert.equal(isShanghaiToday("", NOW), false);
  const result = applySnapshot([], [
    dot("today", TODAY, "fresh"),
    dot("old", YESTERDAY, "stale"),
    dot("untimed", "", "unknown"),
    user("mine"),
  ], { seeded: false, now: NOW });
  assert.equal(result.justSeeded, true);
  assert.equal(result.queue.find((item) => item.id === "today").state, "pending");
  assert.equal(result.queue.find((item) => item.id === "today").text, "fresh");
  assert.equal(result.queue.find((item) => item.id === "old").state, "skipped");
  assert.equal(result.queue.find((item) => item.id === "untimed").state, "skipped");
  assert.equal(result.queue.find((item) => item.id === "mine").state, "local");
  assert.deepEqual(pendingWork(result.queue).map((item) => item.id), ["today"]);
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
