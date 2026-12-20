import assert from "node:assert/strict";
import test from "node:test";
import { isBridgeSignal } from "../extension/bridge-protocol.js";

test("accepts only SDP descriptions and ICE candidates for signaling", () => {
  assert.equal(isBridgeSignal({ description: { type: "offer", sdp: "v=0" } }), true);
  assert.equal(isBridgeSignal({ candidate: { candidate: "candidate:1" } }), true);
  assert.equal(isBridgeSignal({ description: { type: "offer" } }), false);
  assert.equal(isBridgeSignal({ candidate: { sdpMid: "0" } }), false);
  assert.equal(isBridgeSignal({ audio: new Uint8Array([1, 2, 3]) }), false);
  assert.equal(isBridgeSignal({ description: { type: "offer", sdp: "v=0" }, audio: "never relay" }), false);
  assert.equal(isBridgeSignal(null), false);
});
