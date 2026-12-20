import type { Config } from "../config.js";
import { conversationSchema, postSchema, Fault } from "../types/domain.js";
import { z } from "zod";
export class ProviderError extends Error {
  constructor(
    public status: number,
    public retryAfter: number = 30000,
  ) {
    super("provider_http_" + status);
  }
}
export type Http = typeof fetch;
export class RingCentral {
  constructor(
    private config: Config,
    private http: Http = fetch,
  ) {}
  async request(
    path: string,
    method = "GET",
    body?: unknown,
    expected?: number,
  ): Promise<unknown> {
    const r = await this.http(this.config.RC_SERVER_URL + path, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      headers: {
        Authorization: "Bearer " + this.config.RC_BOT_ACCESS_TOKEN,
        "Content-Type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!r.ok) {
      const raw = r.headers.get("retry-after");
      const delay = raw
        ? Number.isFinite(Number(raw))
          ? Number(raw) * 1000
          : Date.parse(raw) - Date.now()
        : 30000;
      throw new ProviderError(r.status, Math.max(30000, delay || 30000));
    }
    if (expected !== undefined && r.status !== expected)
      throw new ProviderError(r.status);
    return r.status === 204 ? {} : r.json();
  }
  async identity() {
    return z
      .object({
        id: z.union([z.string(), z.number().safe()]).transform(String),
        account: z.object({
          id: z.union([z.string(), z.number().safe()]).transform(String),
        }),
      })
      .parse(await this.request("/restapi/v1.0/account/~/extension/~"));
  }
  async person(personId: string) {
    return z
      .object({ id: z.string() })
      .passthrough()
      .parse(
        await this.request(
          "/team-messaging/v1/persons/" + encodeURIComponent(personId),
        ),
      );
  }
  async conversation(chat: string) {
    return conversationSchema.parse(
      await this.request(
        "/team-messaging/v1/conversations/" + encodeURIComponent(chat),
      ),
    );
  }
  async post(chat: string, post: string) {
    return postSchema.parse(
      await this.request(
        "/team-messaging/v1/chats/" +
          encodeURIComponent(chat) +
          "/posts/" +
          encodeURIComponent(post),
      ),
    );
  }
  async verifyChat() {
    const c = await this.conversation(this.config.RC_ALLOWED_DIRECT_CHAT_ID);
    const ids = c.members.map((m) => m.id);
    if (
      c.id !== this.config.RC_ALLOWED_DIRECT_CHAT_ID ||
      c.type !== "Direct" ||
      ids.length !== 2 ||
      new Set(ids).size !== 2 ||
      !ids.includes(this.config.RC_OWNER_PERSON_ID) ||
      !ids.includes(this.config.RC_BOT_PERSON_ID)
    )
      throw new Fault("invalid_direct_binding", 403);
    return c;
  }
  async verifyIdentity() {
    const [me, owner, bot] = await Promise.all([
      this.identity(),
      this.person(this.config.RC_OWNER_PERSON_ID),
      this.person(this.config.RC_BOT_PERSON_ID),
    ]);
    if (
      me.id !== this.config.RC_BOT_PERSON_ID ||
      me.account.id !== this.config.RC_EXPECTED_ACCOUNT_ID ||
      owner.id !== this.config.RC_OWNER_PERSON_ID ||
      bot.id !== this.config.RC_BOT_PERSON_ID
    )
      throw new Fault("identity_mismatch", 403);
    await this.verifyChat();
    return { verified: true };
  }
  async send(text: string) {
    return z
      .object({ id: z.string() })
      .parse(
        await this.request(
          "/team-messaging/v1/chats/" +
            encodeURIComponent(this.config.RC_ALLOWED_DIRECT_CHAT_ID) +
            "/posts",
          "POST",
          { text },
          201,
        ),
      );
  }
  async recent() {
    return z
      .object({
        records: z.array(postSchema),
        navigation: z.unknown().optional(),
      })
      .parse(
        await this.request(
          "/team-messaging/v1/chats/" +
            encodeURIComponent(this.config.RC_ALLOWED_DIRECT_CHAT_ID) +
            "/posts?recordCount=30",
        ),
      );
  }
  async createSubscription() {
    return this.subscription(
      await this.request("/restapi/v1.0/subscription", "POST", {
        eventFilters: [
          "/team-messaging/v1/posts",
          "/team-messaging/v1/chats",
          "/restapi/v1.0/account/~/extension/~",
          "/restapi/v1.0/subscription/~?threshold=60&interval=15",
        ],
        deliveryMode: {
          transportType: "WebHook",
          address:
            this.config.PUBLIC_BASE_URL +
            "/webhooks/ringcentral/" +
            this.config.RC_INSTALLATION_ROUTE,
          verificationToken: this.config.RC_WEBHOOK_VERIFICATION_TOKEN,
        },
        expiresIn: 604799,
      }),
    );
  }
  subscription(v: unknown) {
    return z
      .object({
        id: z.string(),
        status: z.string(),
        expirationTime: z.string().datetime({ offset: true }),
        eventFilters: z.array(z.string()),
        disabledFilters: z.array(z.unknown()).optional(),
      })
      .parse(v);
  }
  async renew(id: string) {
    return this.subscription(
      await this.request(
        "/restapi/v1.0/subscription/" + encodeURIComponent(id) + "/renew",
        "POST",
      ),
    );
  }
  async readSubscription(id: string) {
    return this.subscription(
      await this.request(
        "/restapi/v1.0/subscription/" + encodeURIComponent(id),
      ),
    );
  }
  async deleteSubscription(id: string) {
    await this.request(
      "/restapi/v1.0/subscription/" + encodeURIComponent(id),
      "DELETE",
    );
  }
}
