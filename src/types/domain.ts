import { z } from "zod";
export class Fault extends Error {
  constructor(
    public code: string,
    public status = 400,
  ) {
    super(code);
  }
}
export const id = z.string().min(1).max(200);
export const empty = z.object({}).strict();
export const postSchema = z.object({
  id,
  groupId: id,
  creatorId: id,
  type: z.string(),
  text: z.string().optional(),
  creationTime: z.string().datetime({ offset: true }),
  attachments: z.array(z.unknown()).optional(),
});
export const conversationSchema = z.object({
  id,
  type: z.string(),
  members: z.array(z.object({ id })),
});
export const envelopeSchema = z.object({
  uuid: id,
  event: z.string(),
  timestamp: z.string().datetime({ offset: true }),
  subscriptionId: id,
  ownerId: id,
  body: z.record(z.string(), z.unknown()),
});
export type Envelope = z.infer<typeof envelopeSchema>;
export interface Binding {
  id: string;
  principal: string;
  account_id: string;
  owner_id: string;
  bot_id: string;
  chat_id: string;
  version: number;
  mode: "paused" | "test" | "active";
  enabled: boolean;
  test_until: Date | null;
  activated_at: Date | null;
}
export function permitted(
  b: Binding | undefined,
  now = Date.now(),
): b is Binding {
  return (
    !!b &&
    b.enabled &&
    (b.mode === "active" ||
      (b.mode === "test" && !!b.test_until && b.test_until.getTime() > now))
  );
}
export function requireScope(scopes: string[], scope: string) {
  if (!scopes.includes(scope)) throw new Fault("insufficient_scope", 403);
}

export function bindingMatches(
  b: Binding,
  c: import("../config.js").Config,
): boolean {
  return (
    b.principal === c.OAUTH_ALLOWED_SUBJECT &&
    b.account_id === c.RC_EXPECTED_ACCOUNT_ID &&
    b.owner_id === c.RC_OWNER_PERSON_ID &&
    b.bot_id === c.RC_BOT_PERSON_ID &&
    b.chat_id === c.RC_ALLOWED_DIRECT_CHAT_ID
  );
}
