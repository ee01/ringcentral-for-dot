import assert from "node:assert/strict";
import test from "node:test";
import { sessionRefreshDelayMs, sipStatusCode } from "../src/session-refresh.mjs";

test("refreshes before a short SIP session timer and caps long ones", () => {
  assert.equal(sessionRefreshDelayMs(undefined), 40_000);
  assert.equal(sessionRefreshDelayMs("90;refresher=uac"), 40_000);
  assert.equal(sessionRefreshDelayMs("180"), 85_000);
  assert.equal(sessionRefreshDelayMs("300;refresher=uas"), 90_000);
  assert.equal(sessionRefreshDelayMs("40"), 20_000);
});

test("reads only the SIP status code", () => {
  assert.equal(sipStatusCode("SIP/2.0 200 OK"), 200);
  assert.equal(sipStatusCode("SIP/2.0 481 Call Does Not Exist"), 481);
  assert.equal(sipStatusCode("UPDATE sip:example SIP/2.0"), 0);
});
