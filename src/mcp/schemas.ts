import { z } from "zod";
import { empty, id } from "../types/domain.js";
export const EVENT = "ringcentral.owner_dm.message";
export const PROTOCOL = "2026-07-28";
export const contextInput = z
  .object({
    messageRef: id,
    limit: z.number().int().min(1).max(30).default(10),
  })
  .strict();
export const replyInput = z
  .object({
    messageRef: id,
    text: z
      .string()
      .min(1)
      .max(8000)
      .refine((s) => !!s.trim()),
    operationKey: id,
  })
  .strict();
export const statusInput = z.object({ operationKey: id }).strict();
export const payloadSchema = z
  .object({
    schemaVersion: z.literal(1),
    eventKey: z.string(),
    messageRef: id,
    source: z.literal("ringcentral"),
    verified: z
      .object({
        senderRole: z.literal("configured_owner"),
        chatKind: z.literal("bound_direct"),
        bindingVersion: z.number().int().positive(),
      })
      .strict(),
    message: z
      .object({
        text: z.string(),
        createdAt: z.string().datetime({ offset: true }),
      })
      .strict(),
    replyRoute: z.object({ routeRef: id }).strict(),
  })
  .strict();
export const eventDefinition = {
  name: EVENT,
  description:
    "New verified owner text in the single bound owner/Bot Direct. Excludes groups and Bot messages.",
  delivery: ["webhook"],
  inputSchema: z.toJSONSchema(empty),
  payloadSchema: z.toJSONSchema(payloadSchema),
};
const counts = z.array(
  z
    .object({ state: z.string(), count: z.number().int().nonnegative() })
    .strict(),
);
export const deliveryOutput = z
  .object({
    operationKey: id,
    status: z.enum([
      "queued",
      "sending",
      "sent",
      "unknown",
      "failed",
      "cancelled",
    ]),
    deliveryRef: id,
    destination: z.literal("bound_owner_direct"),
    parts: z.array(
      z
        .object({
          index: z.number().int().nonnegative(),
          status: z.string(),
          providerPostId: id.optional(),
        })
        .strict(),
    ),
  })
  .strict();
export const outputSchemas = {
  get_bridge_status: z
    .object({
      messages: counts,
      mode: z.enum(["paused", "test", "active"]),
      bindingVersion: z.number().int().positive(),
      subscriptions: counts,
      hostEvents: counts,
      replies: counts,
      phase0: z.literal("NOT_VERIFIED"),
    })
    .strict(),
  get_owner_message_context: z
    .object({
      messages: z.array(
        z
          .object({
            messageRef: id,
            text: z.string(),
            createdAt: z.string().datetime({ offset: true }),
            replyParts: z.array(
              z.object({ text: z.string(), status: z.string() }).strict(),
            ),
          })
          .strict(),
      ),
    })
    .strict(),
  reply_to_owner_message: deliveryOutput,
  get_delivery_status: deliveryOutput,
};
export const tools = [
  {
    name: "get_bridge_status",
    outputSchema: z.toJSONSchema(outputSchemas.get_bridge_status),
    description:
      "Check owner binding, subscription, and separate host ACK / queued / RC sent counts. No secrets.",
    inputSchema: z.toJSONSchema(empty),
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "get_owner_message_context",
    outputSchema: z.toJSONSchema(outputSchemas.get_owner_message_context),
    description:
      "Read limited related context for one authorized message, never arbitrary chats.",
    inputSchema: z.toJSONSchema(contextInput),
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
  },
  {
    name: "reply_to_owner_message",
    outputSchema: z.toJSONSchema(outputSchemas.reply_to_owner_message),
    description:
      "Queue one logical reply to the verified original owner Direct. queued does not mean RC sent. Stable operationKey required.",
    inputSchema: z.toJSONSchema(replyInput),
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "get_delivery_status",
    outputSchema: z.toJSONSchema(outputSchemas.get_delivery_status),
    description:
      "Check queued/sent/unknown/failed for your operation. unknown must not be blindly retried.",
    inputSchema: z.toJSONSchema(statusInput),
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
  },
];
const secret = z
  .string()
  .regex(/^whsec_[A-Za-z0-9+/]+={0,2}$/)
  .refine((s) => {
    const n = Buffer.from(s.slice(6), "base64").length;
    return n >= 24 && n <= 64;
  });
export const subscribeInput = z
  .object({
    name: z.literal(EVENT),
    arguments: empty,
    delivery: z
      .object({ mode: z.literal("webhook"), url: z.string().url(), secret })
      .strict(),
    cursor: z.null().optional(),
    ttlMs: z.number().int().positive().nullable().optional(),
    maxAgeMs: z.number().int().nonnegative().optional(),
  })
  .strict();
export const unsubscribeInput = z
  .object({
    name: z.literal(EVENT),
    arguments: empty,
    delivery: z
      .object({ mode: z.literal("webhook"), url: z.string().url() })
      .strict(),
  })
  .strict();
