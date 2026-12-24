import assert from "node:assert/strict";
import test from "node:test";
import {
  appendRequestActions,
  freshMessages,
  matchSubmission,
  mergeMessageText,
  mergeReads,
  requestActionBlock,
  storageMessageFromRecord,
  storageSentAt,
  storageTextFromValue,
} from "../extension/chat-dots.mjs";

const dotId = `${"a".repeat(32)}~~${"b".repeat(32)}~~CalpicoMessage~~Sentinel_${"c".repeat(20)}`;
const TODAY = "2026-12-24T02:00:00.000Z";

test("storage timestamps and request action blocks are forwarded as readable text", () => {
  assert.equal(storageSentAt({ createdAt: "2026-12-23T08:31:24.919Z" }), "2026-12-23T08:31:24.919Z");
  const article = {
    querySelectorAll(selector) {
      if (selector === '[data-dot-request-action="true"]') {
        return [{ textContent: "发到 China Core" }, { textContent: "先不发" }];
      }
      return [];
    },
  };
  assert.match(requestActionBlock(article), /发到 China Core/);
  assert.match(appendRequestActions("正文", article), /\[可选操作\]/);
});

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
    createdAt: "2026-12-23T08:31:24.919Z",
  }), {
    id: dotId,
    origin: "dot",
    author: "",
    text: "回复",
    sentAt: "2026-12-23T08:31:24.919Z",
  });
});

test("storage pulls request-card body from parts when value.text only has button labels", () => {
  const body = "我这边已先核对 E-413：确认 GitHub memory reader 当前属 pm-e311，reader Key 为 github-pull-reader。";
  const record = storageMessageFromRecord("records", {
    id: dotId,
    origin: "dot",
    text: "确认，是这把 reader Key\n不确定，需要再核对",
    parts: [
      { type: "text", text: body },
      { type: "actions", buttons: [{ label: "确认，是这把 reader Key" }] },
    ],
    request_card: true,
    createdAt: "2026-12-24T05:35:00.000Z",
  });
  assert.match(record.text, /E-413/);
  assert.equal(record.requestCard, true);
  assert.equal(storageTextFromValue({ text: "先不发", parts: [{ type: "text", text: body }] }), body);
});

test("merge keeps storage body when dom only captured request-card actions", () => {
  const body = "E-413 的 GitHub 静默条件已通过本地变更并推送到 origin/e367。";
  const actions = "[可选操作]\n• 我现在可以值守，两个入口都可用\n• 等我明天在线再做";
  const merged = mergeMessageText(actions, body);
  assert.match(merged, /E-413 的 GitHub/);
  assert.match(merged, /我现在可以值守/);
  assert.doesNotMatch(merged, /E-413[\s\S]*E-413/);
  const fromReads = mergeReads(
    [{ id: dotId, origin: "dot", text: body, author: "", sentAt: TODAY }],
    [{ id: dotId, origin: "dot", text: actions, author: "道慈", sentAt: TODAY, requestCard: true }],
  );
  assert.match(fromReads[0].text, /E-413 的 GitHub/);
  assert.match(fromReads[0].text, /\[可选操作\]/);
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
