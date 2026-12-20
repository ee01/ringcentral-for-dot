import assert from "node:assert/strict";
import test from "node:test";
import { isOwnerCaller, normalizeCaller } from "../src/admission.mjs";

const config = {
  ownerExtension: "121",
  ownerNumber: "+8613489991340",
};

test("normalizes SIP identities without weakening exact matching", () => {
  assert.equal(normalizeCaller("sip:121@sip.ringcentral.com"), "121");
  assert.equal(normalizeCaller("+86 (134) 8999-1340"), "+8613489991340");
  assert.equal(isOwnerCaller("sip:121@sip.ringcentral.com", config), true);
  assert.equal(isOwnerCaller("+8613489991340", config), true);
  assert.equal(isOwnerCaller("+8613489991341", config), false);
  assert.equal(isOwnerCaller("1210", config), false);
  assert.equal(isOwnerCaller(undefined, config), false);
});
