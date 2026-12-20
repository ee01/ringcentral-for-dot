import { expect, it } from "vitest";
import {
  eventDefinition,
  replyInput,
  subscribeInput,
  PROTOCOL,
  payloadSchema,
} from "../../src/mcp/schemas.js";
import { signingSecret } from "../fixtures/config.js";
it("MCP event schema separates subscription arguments from business payload", () => {
  expect(PROTOCOL).toBe("2026-07-28");
  expect(eventDefinition.name).toBe("ringcentral.owner_dm.message");
  expect(eventDefinition.inputSchema.additionalProperties).toBe(false);
  expect(
    payloadSchema.safeParse({ role: "user", chatId: "arbitrary" }).success,
  ).toBe(false);
});
it("reply forbids recipients/blank/oversize and validates all fields", () => {
  for (const x of [
    { messageRef: "m", text: " ", operationKey: "k" },
    { messageRef: "m", text: "x".repeat(8001), operationKey: "k" },
    { messageRef: "m", text: "x", operationKey: "k", recipientId: "evil" },
  ])
    expect(replyInput.safeParse(x).success).toBe(false);
});
it("subscribe enforces host-supplied signing secret size and replay boundary", () => {
  const a = {
    name: "ringcentral.owner_dm.message",
    arguments: {},
    delivery: {
      mode: "webhook",
      url: "https://host.test/cb",
      secret: signingSecret,
    },
    cursor: null,
  };
  expect(subscribeInput.safeParse(a).success).toBe(true);
  expect(
    subscribeInput.safeParse({
      ...a,
      delivery: { ...a.delivery, secret: "whsec_eA==" },
    }).success,
  ).toBe(false);
  expect(
    subscribeInput.safeParse({ ...a, cursor: "old-history" }).success,
  ).toBe(false);
});

it("official CDN contract pins API version, paths, successful statuses and member objects", async () => {
  const { default: c } = await import("../fixtures/official-contract.json", {
    with: { type: "json" },
  });
  expect(c.version).toBe("1.0.60-20260812-12a43af6");
  expect(c.conversation.memberIdType).toBe("string");
  expect(c.conversation.types).toContain("Direct");
  expect(c.operations.createGlipPostNew.responses).toContain("201");
  expect(c.operations.createSubscription.responses).toContain("200");
  expect(c.operations.renewSubscription.path).toBe(
    "/restapi/v1.0/subscription/{subscriptionId}/renew",
  );
  expect(c.pagination.recordCount.maximum).toBe(250);
});
