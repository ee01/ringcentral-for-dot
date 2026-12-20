import { z } from "zod";
const https = z
  .string()
  .url()
  .refine(
    (s) =>
      new URL(s).protocol === "https:" &&
      !new URL(s).username &&
      !new URL(s).password &&
      !new URL(s).search &&
      !new URL(s).hash,
  );
const key = z
  .string()
  .refine(
    (s) => Buffer.from(s, "base64").length === 32,
    "32-byte base64 key required",
  );
const envSchema = z
  .object({
    NODE_ENV: z
      .enum(["development", "test", "production"])
      .default("development"),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    PUBLIC_BASE_URL: https.refine(
      (s) => new URL(s).pathname === "/" && !s.endsWith("/"),
      "base URL must be origin without trailing slash",
    ),
    DATABASE_URL: z.string().min(1),
    RC_SERVER_URL: z
      .enum([
        "https://platform.ringcentral.com",
        "https://platform.devtest.ringcentral.com",
      ])
      .default("https://platform.ringcentral.com"),
    RC_CLIENT_ID: z.string().min(1),
    RC_CLIENT_SECRET: z.string().min(1),
    RC_BOT_ACCESS_TOKEN: z.string().min(1),
    RC_WEBHOOK_VERIFICATION_TOKEN: z.string().min(32),
    RC_INSTALLATION_ROUTE: z.string().regex(/^[a-zA-Z0-9_-]{16,100}$/),
    RC_EXPECTED_ACCOUNT_ID: z.string().min(1),
    RC_BOT_PERSON_ID: z.string().min(1),
    RC_OWNER_PERSON_ID: z.string().min(1),
    RC_ALLOWED_DIRECT_CHAT_ID: z.string().min(1),
    OAUTH_ISSUER: https,
    OAUTH_AUDIENCE: https,
    OAUTH_JWKS_URL: https,
    OAUTH_ALLOWED_SUBJECT: z.string().min(1),
    DATA_ENCRYPTION_KEY: key,
    DATA_ENCRYPTION_KEY_ID: z
      .string()
      .regex(/^[a-zA-Z0-9_-]+$/)
      .default("v1"),
    DATA_DECRYPTION_KEYS: z
      .string()
      .default("{}")
      .refine((s) => {
        try {
          return z
            .record(z.string().regex(/^[a-zA-Z0-9_-]+$/), key)
            .safeParse(JSON.parse(s)).success;
        } catch {
          return false;
        }
      }, "invalid old-key map"),
    BRIDGE_MODE: z.literal("paused").default("paused"),
    ALLOW_PROACTIVE_DM: z.literal("false").default("false"),
    MESSAGE_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(7),
    AUDIT_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(30),
    MAX_INBOUND_TEXT_LENGTH: z.coerce
      .number()
      .int()
      .min(1)
      .max(8000)
      .default(8000),
    MAX_OUTBOUND_TEXT_LENGTH: z.coerce
      .number()
      .int()
      .min(1)
      .max(8000)
      .default(8000),
    REPLY_PART_LENGTH: z.coerce.number().int().min(1).max(8000).default(4000),
    SUBSCRIPTION_TTL_MS: z.coerce
      .number()
      .int()
      .min(60000)
      .max(86400000)
      .default(86400000),
    WORKER_INTERVAL_MS: z.coerce.number().int().min(100).default(1000),
    MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(6),
  })
  .refine(
    (e) => e.RC_OWNER_PERSON_ID !== e.RC_BOT_PERSON_ID,
    "owner must differ from Bot",
  )
  .superRefine((e, ctx) => {
    if (e.NODE_ENV !== "production") return;
    for (const field of [
      "RC_BOT_ACCESS_TOKEN",
      "RC_CLIENT_SECRET",
      "RC_WEBHOOK_VERIFICATION_TOKEN",
      "PUBLIC_BASE_URL",
      "OAUTH_ISSUER",
      "OAUTH_ALLOWED_SUBJECT",
    ] as const) {
      if (/synthetic|replace-|inject-|verified-|example\.com/i.test(e[field]))
        ctx.addIssue({
          code: "custom",
          path: [field],
          message: "production placeholder forbidden",
        });
    }
    if (new Set(Buffer.from(e.DATA_ENCRYPTION_KEY, "base64")).size < 8)
      ctx.addIssue({
        code: "custom",
        path: ["DATA_ENCRYPTION_KEY"],
        message: "production debug key forbidden",
      });
  });
export type Config = z.infer<typeof envSchema>;
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const r = envSchema.safeParse(env);
  if (!r.success)
    throw new Error(
      "Invalid configuration fields: " +
        r.error.issues.map((i) => i.path.join(".")).join(", "),
    );
  return r.data;
}
