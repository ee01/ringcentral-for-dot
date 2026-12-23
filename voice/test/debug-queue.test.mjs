import assert from "node:assert/strict";
import test from "node:test";
import { conversationIdFromUrl } from "../extension/debug-queue.mjs";

test("conversation id drops the secret suffix", () => {
  assert.equal(
    conversationIdFromUrl("https://chatgpt.com/dots/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee~secret"),
    "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
  );
});
