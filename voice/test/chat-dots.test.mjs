import assert from "node:assert/strict";
import test from "node:test";
import { freshMessages, matchSubmission, mergeReads, storageMessageFromRecord } from "../extension/chat-dots.mjs";

const dotId = `${"a".repeat(32)}~~${"b".repeat(32)}~~CalpicoMessage~~Sentinel_${"c".repeat(20)}`;

test("storage records need a submitted message id and never accept drafts", () => {
  assert.equal(storageMessageFromRecord("orbit-message-drafts-v1", {
    id: dotId,
    text: "draft",
    origin: "user",
  }), null);
  assert.deepEqual(storageMessageFromRecord("records", {
    id: dotId,
    text: "回复",
    origin: "dot",
  }), {
    id: dotId,
    origin: "dot",
    author: "",
    text: "回复",
    sentAt: "",
  });
});

test("storage fills the same id and DOM keeps ids storage does not have", () => {
  const merged = mergeReads(
    [{ id: dotId, origin: "dot", text: "from-storage", author: "", sentAt: "" }],
    [
      { id: dotId, origin: "dot", text: "from-dom", author: "十三", sentAt: "" },
      { id: `${"d".repeat(40)}`, origin: "user", text: "only-dom", author: "", sentAt: "" },
    ],
  );
  assert.equal(merged.find((item) => item.id === dotId).text, "from-storage");
  assert.equal(merged.find((item) => item.id === dotId).source, "storage");
  assert.equal(merged.some((item) => item.text === "only-dom"), true);
});

test("a submission is confirmed only by one new user row", () => {
  const before = ["old"];
  assert.deepEqual(matchSubmission(before, [
    { id: "old", origin: "user", text: "keep" },
    { id: "new", origin: "user", text: "nonce" },
  ], "nonce"), { ok: true, id: "new" });
  assert.equal(matchSubmission(before, [
    { id: "one", origin: "user", text: "nonce" },
    { id: "two", origin: "user", text: "nonce" },
  ], "nonce").error, "submit-ambiguous");
  assert.deepEqual(freshMessages([{ id: "new", origin: "dot" }], ["old"]).map((item) => item.id), ["new"]);
});
