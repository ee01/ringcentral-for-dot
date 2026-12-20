import { loadConfig } from "../../src/config.js";
export function fixtureConfig(url = "postgresql://unused/test") {
  return loadConfig({
    NODE_ENV: "test",
    PUBLIC_BASE_URL: "https://bridge.test",
    DATABASE_URL: url,
    RC_SERVER_URL: "https://platform.ringcentral.com",
    RC_CLIENT_ID: "synthetic-client",
    RC_CLIENT_SECRET: "synthetic-client-secret",
    RC_BOT_ACCESS_TOKEN: "synthetic-bot-token",
    RC_WEBHOOK_VERIFICATION_TOKEN: "synthetic-verification-32-characters-long",
    RC_INSTALLATION_ROUTE: "synthetic-installation-route",
    RC_EXPECTED_ACCOUNT_ID: "account",
    RC_BOT_PERSON_ID: "bot",
    RC_OWNER_PERSON_ID: "human",
    RC_ALLOWED_DIRECT_CHAT_ID: "dm",
    OAUTH_ISSUER: "https://auth.test/",
    OAUTH_AUDIENCE: "https://bridge.test",
    OAUTH_JWKS_URL: "https://auth.test/jwks",
    OAUTH_ALLOWED_SUBJECT: "subject",
    DATA_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
  });
}
export const principal = {
  subject: "subject",
  scopes: ["bridge:read", "bridge:events", "bridge:reply"],
};
export const event = (
  uuid = "uuid-1",
  post = "post-1",
  extra: Record<string, unknown> = {},
) => ({
  uuid,
  event: "/team-messaging/v1/posts",
  timestamp: new Date().toISOString(),
  subscriptionId: "rc-sub",
  ownerId: "bot",
  body: {
    id: post,
    groupId: "dm",
    creatorId: "human",
    type: "TextMessage",
    eventType: "PostAdded",
    text: "webhook text is untrusted",
    ...extra,
  },
});
export const signingSecret = "whsec_" + Buffer.alloc(32, 2).toString("base64");
