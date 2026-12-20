import type { Config } from "../config.js";
import type { Envelope } from "../types/domain.js";
import { Fault } from "../types/domain.js";
import { RingCentral } from "../ringcentral/client.js";
export function inboundCandidate(e: Envelope, c: Config): boolean {
  return (
    e.ownerId === c.RC_BOT_PERSON_ID &&
    e.event === "/team-messaging/v1/posts" &&
    e.body.eventType === "PostAdded" &&
    e.body.type === "TextMessage" &&
    e.body.creatorId === c.RC_OWNER_PERSON_ID &&
    e.body.groupId === c.RC_ALLOWED_DIRECT_CHAT_ID &&
    typeof e.body.id === "string"
  );
}
export async function verifyMessage(e: Envelope, c: Config, rc: RingCentral) {
  if (!inboundCandidate(e, c)) throw new Fault("ignored", 403);
  await rc.verifyChat();
  const p = await rc.post(c.RC_ALLOWED_DIRECT_CHAT_ID, String(e.body.id));
  if (
    p.id !== e.body.id ||
    p.groupId !== c.RC_ALLOWED_DIRECT_CHAT_ID ||
    p.creatorId !== c.RC_OWNER_PERSON_ID ||
    p.type !== "TextMessage" ||
    !p.text?.trim() ||
    p.text.length > c.MAX_INBOUND_TEXT_LENGTH ||
    p.attachments?.length
  )
    throw new Fault("post_not_eligible", 403);
  return p;
}
