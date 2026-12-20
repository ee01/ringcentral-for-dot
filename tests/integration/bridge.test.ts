import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import {
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
  describe,
  it,
  expect,
} from "vitest";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { randomUUID } from "node:crypto";
import { generateKeyPair, SignJWT } from "jose";
import { Database } from "../../src/db/database.js";
import { Vault } from "../../src/crypto.js";
import { Bridge } from "../../src/bridge.js";
import { Worker } from "../../src/workers/worker.js";
import { RingCentral } from "../../src/ringcentral/client.js";
import { Callbacks } from "../../src/mcp/callback.js";
import { buildServer } from "../../src/server.js";
import { OAuth } from "../../src/auth/oauth.js";
import {
  fixtureConfig,
  event,
  principal,
  signingSecret,
} from "../fixtures/config.js";
import type { Config } from "../../src/config.js";
import { TestPools } from "../helpers/pg-lifecycle.js";
const pools = new TestPools();
const postgresDiagnostics: string[] = [];
let db: Database;
let embedded: EmbeddedPostgres | undefined;
let clusterRunning = false;
let clusterDir: string | undefined;
let admin: pg.Pool;
let schema: string;
let config: Config;
let bridge: Bridge;
let worker: Worker;
let callbackStatus = 200,
  callbackEvents: string[] = [];
let sendMode = "success",
  sendCount = 0;
let members = [{ id: "human" }, { id: "bot" }];
let recent: unknown[] = [];
let postCounter = 0;
let renewMode = "success",
  renewCount = 0;
let app: ReturnType<typeof buildServer>;
let bearer: string;
const api = async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
  const u = String(url);
  if (u.endsWith("/extension/~"))
    return Response.json({ id: "bot", account: { id: "account" } });
  if (u.includes("/persons/"))
    return Response.json({ id: u.split("/").at(-1) });
  if (u.includes("/conversations/"))
    return Response.json({ id: "dm", type: "Direct", members });
  if (u.includes("recordCount")) return Response.json({ records: recent });
  if (init?.method === "POST" && u.endsWith("/posts")) {
    sendCount++;
    if (sendMode === "timeout") throw new Error("socket closed after write");
    if (sendMode === "rate")
      return new Response("", {
        status: 429,
        headers: { "Retry-After": "60" },
      });
    return Response.json({ id: "bot-post-" + ++postCounter }, { status: 201 });
  }
  if (u.includes("/posts/"))
    return Response.json({
      id: decodeURIComponent(u.split("/").at(-1)!),
      groupId: "dm",
      creatorId: "human",
      type: "TextMessage",
      text: "verified text",
      creationTime: new Date().toISOString(),
    });
  if (u.endsWith("/renew")) {
    renewCount++;
    if (renewMode === "rate")
      return new Response("", {
        status: 429,
        headers: { "Retry-After": "120" },
      });
    return Response.json({
      id: "rc-sub",
      status: "Active",
      expirationTime: new Date(Date.now() + 604799000).toISOString(),
      eventFilters: ["/team-messaging/v1/posts"],
    });
  }
  throw new Error("unexpected test request");
};
const query = (sql: string, values: unknown[] = []) =>
  db.pool.query(sql, values);
async function subscribe(url = "https://host.test/cb") {
  return bridge.subscribe(principal, {
    name: "ringcentral.owner_dm.message",
    arguments: {},
    delivery: { mode: "webhook", url, secret: signingSecret },
  });
}
async function enqueue(post = "post-1") {
  await bridge.receive(event(randomUUID(), post));
  await worker.tick();
  return (await query("SELECT id FROM messages WHERE post_id=$1", [post]))
    .rows[0]?.id as string;
}
async function queueReply() {
  const ref = await enqueue();
  return bridge.reply(principal, {
    messageRef: ref,
    text: "answer",
    operationKey: "op-1",
  });
}
beforeAll(async () => {
  let url = process.env.TEST_DATABASE_URL;
  if (!url) {
    await mkdir(".local", { recursive: true });
    const dir = await mkdtemp(".local/test-pg-");
    clusterDir = dir;
    const port = await new Promise<number>((resolve) => {
      const s = createServer();
      s.listen(0, "127.0.0.1", () => {
        const addr = s.address();
        if (typeof addr !== "object" || !addr) throw new Error("port");
        s.close(() => resolve(addr.port));
      });
    });
    embedded = new EmbeddedPostgres({
      databaseDir: dir,
      user: "postgres",
      password: "synthetic-only",
      port,
      persistent: true,
      postgresFlags: ["-h", "127.0.0.1"],
      onLog: (message) => {
        postgresDiagnostics.push(String(message));
        if (postgresDiagnostics.length > 30) postgresDiagnostics.shift();
      },
      onError: pools.recordError,
    });
    await embedded.initialise();
    await embedded.start();
    clusterRunning = true;
    url = `postgresql://postgres:synthetic-only@127.0.0.1:${port}/postgres`;
  }
  admin = pools.create({ connectionString: url });
  schema = "bridge_test_" + randomUUID().replaceAll("-", "");
  await admin.query("CREATE SCHEMA " + schema);
  db = new Database(
    pools.create({
      connectionString: url,
      options: "-c search_path=" + schema,
      max: 8,
    }),
  );
  await db.migrate();
  console.info(
    "Integration PostgreSQL " +
      (await query("SHOW server_version")).rows[0].server_version,
  );
  config = fixtureConfig(url);
  const vault = new Vault("v1", config.DATA_ENCRYPTION_KEY);
  const callbacks = new Callbacks(async (_url, body) => {
    const v = JSON.parse(body);
    if (v.type === "verification")
      return { status: 200, body: JSON.stringify({ challenge: v.challenge }) };
    callbackEvents.push(body);
    return { status: callbackStatus, body: "{}" };
  });
  bridge = new Bridge(config, db, vault, callbacks);
  worker = new Worker(bridge, new RingCentral(config, api));
  const keys = await generateKeyPair("RS256");
  bearer =
    "Bearer " +
    (await new SignJWT({ scope: principal.scopes.join(" ") })
      .setProtectedHeader({ alg: "RS256" })
      .setIssuer(config.OAUTH_ISSUER)
      .setAudience(config.OAUTH_AUDIENCE)
      .setSubject("subject")
      .setIssuedAt()
      .setExpirationTime("15m")
      .sign(keys.privateKey));
  app = buildServer(bridge, new OAuth(config, keys.publicKey));
}, 60000);
afterAll(async () => {
  const failures: unknown[] = [];
  const cleanup = async (work: () => Promise<unknown>) => {
    try {
      await work();
    } catch (error) {
      failures.push(error);
    }
  };
  if (app) await cleanup(() => app.close());
  if (db) await cleanup(() => pools.close(db.pool));
  if (admin && !admin.ending && schema)
    await cleanup(() => admin.query("DROP SCHEMA " + schema + " CASCADE"));
  await cleanup(() => pools.closeAll());
  if (embedded && clusterRunning)
    await cleanup(async () => {
      await embedded!.stop();
      clusterRunning = false;
    });
  if (clusterDir && !clusterRunning)
    await cleanup(() => rm(clusterDir!, { recursive: true, force: true }));
  try {
    pools.assertHealthy();
  } catch (error) {
    failures.push(error);
  }
  if (failures.length) {
    console.error(
      "PostgreSQL lifecycle diagnostics:\n" + postgresDiagnostics.join(""),
    );
    throw new AggregateError(failures, "Integration teardown failed");
  }
});
afterEach(() => pools.assertHealthy());
beforeEach(async () => {
  await query(
    "TRUNCATE audit_log,reply_parts,reply_jobs,event_outbox,messages,inbound_events,mcp_event_subscriptions,rc_subscriptions,owner_bindings RESTART IDENTITY CASCADE",
  );
  await query(
    "INSERT INTO owner_bindings(id,principal,account_id,owner_id,bot_id,chat_id,verified_at,mode,activated_at) VALUES('owner','subject','account','human','bot','dm',now(),'active',now()-interval '1 minute')",
  );
  await query(
    "INSERT INTO rc_subscriptions(id,state,expires_at,filters) VALUES('rc-sub','Active',now()+interval '7 days','[]')",
  );
  callbackStatus = 200;
  callbackEvents = [];
  sendMode = "success";
  sendCount = 0;
  renewMode = "success";
  renewCount = 0;
  members = [{ id: "human" }, { id: "bot" }];
  recent = [];
  await subscribe();
});
describe("real PostgreSQL durable delivery", () => {
  it("durable ingress -> host ACK -> queued -> RC sent are distinct", async () => {
    const ref = await enqueue();
    expect(callbackEvents).toHaveLength(1);
    expect(JSON.parse(callbackEvents[0]!).data.message.text).toBe(
      "verified text",
    );
    expect((await query("SELECT state FROM messages")).rows[0].state).toBe(
      "awaiting_reply",
    );
    expect(sendCount).toBe(0);
    const r = await bridge.reply(principal, {
      messageRef: ref,
      text: "answer",
      operationKey: "op",
    });
    expect(r.status).toBe("queued");
    expect(sendCount).toBe(0);
    await worker.tick();
    expect((await bridge.delivery("op", principal)).status).toBe("sent");
    expect(sendCount).toBe(1);
  });
  it("deduplicates ten UUID repeats and same post with a different UUID", async () => {
    const e = event();
    await Promise.all(Array.from({ length: 10 }, () => bridge.receive(e)));
    await bridge.receive(event("different-uuid"));
    await worker.tick();
    await worker.tick();
    expect(
      (await query("SELECT count(*)::int n FROM inbound_events")).rows[0].n,
    ).toBe(2);
    expect(
      (await query("SELECT count(*)::int n FROM messages")).rows[0].n,
    ).toBe(1);
    expect(callbackEvents).toHaveLength(1);
  });
  it("serializes concurrent reply keys and conflicts with changed contents", async () => {
    const ref = await enqueue();
    const input = { messageRef: ref, text: "answer", operationKey: "same" };
    const results = await Promise.all(
      Array.from({ length: 5 }, () => bridge.reply(principal, input)),
    );
    expect(new Set(results.map((r) => r.deliveryRef)).size).toBe(1);
    await expect(
      bridge.reply(principal, { ...input, text: "changed" }),
    ).rejects.toThrow("operation_conflict");
    await expect(
      bridge.reply(principal, { ...input, operationKey: "new" }),
    ).rejects.toThrow("reply_slot_used");
  });
  it("does not claim the second message while first awaits a reply", async () => {
    await enqueue("first");
    await enqueue("second");
    expect(callbackEvents).toHaveLength(1);
    const ref = (await query("SELECT id FROM messages WHERE post_id='first'"))
      .rows[0].id;
    await bridge.reply(principal, {
      messageRef: ref,
      text: "done",
      operationKey: "first",
    });
    await worker.tick();
    await worker.tick();
    expect(callbackEvents).toHaveLength(2);
  });
  it("part claim remains atomic even without the worker session lock", async () => {
    await queueReply();
    await Promise.all([worker.replies(db.pool), worker.replies(db.pool)]);
    expect(sendCount).toBe(1);
  });
  it.skipIf(!!process.env.TEST_DATABASE_URL)(
    "PostgreSQL process restart preserves queued replies and dedup",
    async () => {
      await queueReply();
      await pools.closeAll();
      expect(pools.openClientCount).toBe(0);
      pools.assertHealthy();
      await embedded!.stop();
      clusterRunning = false;
      pools.assertHealthy();
      await embedded!.start();
      clusterRunning = true;
      admin = pools.create({ connectionString: config.DATABASE_URL });
      db = new Database(
        pools.create({
          connectionString: config.DATABASE_URL,
          options: "-c search_path=" + schema,
          max: 8,
        }),
      );
      bridge.db = db;
      await worker.tick();
      expect((await bridge.delivery("op-1", principal)).status).toBe("sent");
      await bridge.receive(event("restart-new-uuid"));
      await worker.tick();
      expect(
        (await query("SELECT count(*)::int n FROM messages")).rows[0].n,
      ).toBe(1);
      expect(sendCount).toBe(1);
    },
  );
  it("a tool call during callback delivery cannot be lost when host ACK commits", async () => {
    const saved = bridge.callbacks;
    bridge.callbacks = new Callbacks(async (_url, body) => {
      const v = JSON.parse(body);
      await bridge.reply(principal, {
        messageRef: v.data.messageRef,
        text: "early answer",
        operationKey: "early-op",
      });
      return { status: 200, body: "{}" };
    });
    try {
      await enqueue();
      expect((await bridge.delivery("early-op", principal)).status).toBe(
        "sent",
      );
      expect(sendCount).toBe(1);
    } finally {
      bridge.callbacks = saved;
    }
  });
  it("multiple workers cannot double-send", async () => {
    await queueReply();
    await Promise.all([
      worker.tick(),
      new Worker(bridge, new RingCentral(config, api)).tick(),
    ]);
    expect(sendCount).toBe(1);
  });
  it("timeout after write becomes unknown and is not automatically resent", async () => {
    await queueReply();
    sendMode = "timeout";
    await worker.tick();
    expect((await bridge.delivery("op-1", principal)).status).toBe("unknown");
    await worker.tick();
    expect(sendCount).toBe(1);
    expect((await query("SELECT state FROM reply_parts")).rows[0].state).toBe(
      "delivery_unknown",
    );
  });
  it("lease-expired sending after restart becomes unknown", async () => {
    await queueReply();
    await query(
      "UPDATE reply_parts SET state='sending',lease_until=now()-interval '1 second'",
    );
    await query("UPDATE reply_jobs SET state='sending'");
    await new Worker(bridge, new RingCentral(config, api)).tick();
    expect((await bridge.delivery("op-1", principal)).status).toBe("unknown");
    expect(sendCount).toBe(0);
  });
  it("RC receipt followed by DB failure preserves unknown instead of retry", async () => {
    await queueReply();
    await query(
      `CREATE FUNCTION fail_receipt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.state='sent' THEN RAISE EXCEPTION 'synthetic persistence failure'; END IF; RETURN NEW; END $$`,
    );
    await query(
      "CREATE TRIGGER fail_receipt BEFORE UPDATE ON reply_parts FOR EACH ROW EXECUTE FUNCTION fail_receipt()",
    );
    try {
      await worker.tick();
      expect((await bridge.delivery("op-1", principal)).status).toBe("unknown");
      await worker.tick();
      expect(sendCount).toBe(1);
    } finally {
      await query("DROP TRIGGER fail_receipt ON reply_parts");
      await query("DROP FUNCTION fail_receipt()");
    }
  });
  it("no reconciliation match remains manual review; a unique receipt resolves", async () => {
    const r = await queueReply();
    sendMode = "timeout";
    await worker.tick();
    expect((await worker.reconcile(r.deliveryRef)).status).toBe("unknown");
    expect((await query("SELECT state FROM reply_parts")).rows[0].state).toBe(
      "manual_review",
    );
    const started = (await query("SELECT started_at FROM reply_parts")).rows[0]
      .started_at;
    recent = [
      {
        id: "observed-post",
        groupId: "dm",
        creatorId: "bot",
        type: "TextMessage",
        text: "answer",
        creationTime: new Date(started.getTime() + 100).toISOString(),
      },
    ];
    expect((await worker.reconcile(r.deliveryRef)).status).toBe("sent");
    expect(sendCount).toBe(1);
  });
  it("ambiguous receipts never resolve as sent", async () => {
    const r = await queueReply();
    sendMode = "timeout";
    await worker.tick();
    const started = (await query("SELECT started_at FROM reply_parts")).rows[0]
      .started_at;
    recent = ["x", "y"].map((id) => ({
      id,
      groupId: "dm",
      creatorId: "bot",
      type: "TextMessage",
      text: "answer",
      creationTime: new Date(started.getTime() + 100).toISOString(),
    }));
    expect((await worker.reconcile(r.deliveryRef)).status).toBe("unknown");
  });
  it("429 delays sending without false sent", async () => {
    await queueReply();
    sendMode = "rate";
    await worker.tick();
    expect(
      (await query("SELECT state,next_at>now() AS future FROM reply_parts"))
        .rows[0],
    ).toMatchObject({ state: "retry_wait", future: true });
    await worker.tick();
    expect(sendCount).toBe(1);
  });
  it("callback retry retains eventId, 410 stops and 413 dead-letters", async () => {
    callbackStatus = 503;
    await enqueue();
    expect((await query("SELECT state FROM event_outbox")).rows[0].state).toBe(
      "retry_wait",
    );
    await query("UPDATE event_outbox SET next_at=now()");
    callbackStatus = 410;
    await worker.tick();
    expect(callbackEvents).toHaveLength(2);
    expect(JSON.parse(callbackEvents[0]!).eventId).toBe(
      JSON.parse(callbackEvents[1]!).eventId,
    );
    expect(
      (await query("SELECT state FROM mcp_event_subscriptions")).rows[0].state,
    ).toBe("terminated");
  });
  it("paused ingress is durably ignored and not replayed later", async () => {
    await query("UPDATE owner_bindings SET mode='paused'");
    await bridge.receive(event());
    await query("UPDATE owner_bindings SET mode='active'");
    await worker.tick();
    expect(callbackEvents).toHaveLength(0);
    expect(
      (await query("SELECT body,state FROM inbound_events")).rows[0],
    ).toMatchObject({ body: null, state: "ignored_paused" });
  });
  it("changing configured destination requires rebind and immediately pauses worker", async () => {
    await queueReply();
    config.RC_ALLOWED_DIRECT_CHAT_ID = "other-dm";
    try {
      await worker.tick();
      expect(sendCount).toBe(0);
      expect((await db.binding())!.mode).toBe("paused");
      await expect(
        bridge.tool(principal, "get_bridge_status", {}),
      ).rejects.toThrow("forbidden");
    } finally {
      config.RC_ALLOWED_DIRECT_CHAT_ID = "dm";
    }
  });
  it("rotated event secret has a bounded encrypted old-key overlap", async () => {
    const rotated = "whsec_" + Buffer.alloc(32, 9).toString("base64");
    await bridge.subscribe(principal, {
      name: "ringcentral.owner_dm.message",
      arguments: {},
      delivery: {
        mode: "webhook",
        url: "https://host.test/cb",
        secret: rotated,
      },
    });
    const row = (
      await query(
        "SELECT secret,previous_secret,secret_until FROM mcp_event_subscriptions",
      )
    ).rows[0];
    expect(bridge.vault.decrypt(row.secret)).toBe(rotated);
    expect(bridge.vault.decrypt(row.previous_secret)).toBe(signingSecret);
    await query(
      "UPDATE mcp_event_subscriptions SET secret_until=now()-interval '1 second'",
    );
    await worker.tick();
    expect(
      (await query("SELECT previous_secret FROM mcp_event_subscriptions"))
        .rows[0].previous_secret,
    ).toBeNull();
  });
  it("expiry negotiation never grants longer than a finite requested TTL", async () => {
    const result = await bridge.subscribe(principal, {
      name: "ringcentral.owner_dm.message",
      arguments: {},
      delivery: {
        mode: "webhook",
        url: "https://host.test/cb",
        secret: signingSecret,
      },
      ttlMs: 5000,
    });
    expect(Date.parse(result.refreshBefore) - Date.now()).toBeLessThanOrEqual(
      5000,
    );
  });
  it("413 is terminal without retry", async () => {
    callbackStatus = 413;
    await enqueue();
    await worker.tick();
    expect(callbackEvents).toHaveLength(1);
    expect((await query("SELECT state FROM event_outbox")).rows[0].state).toBe(
      "dead_letter",
    );
  });
  it("read-only context includes persisted reply parts without opening arbitrary chat access", async () => {
    const r = await queueReply();
    await worker.tick();
    const m = (
      await query("SELECT message_id FROM reply_jobs WHERE id=$1", [
        r.deliveryRef,
      ])
    ).rows[0];
    const result = (await bridge.tool(principal, "get_owner_message_context", {
      messageRef: m.message_id,
    })) as any;
    expect(result.messages[0].replyParts).toEqual([
      { text: "answer", status: "sent" },
    ]);
  });
  it("RC renewal persists actual expiration even while message processing is paused", async () => {
    await query(
      "UPDATE rc_subscriptions SET expires_at=now()+interval '1 hour'",
    );
    await query("UPDATE owner_bindings SET mode='paused'");
    await worker.tick();
    expect(renewCount).toBe(1);
    expect(
      (
        await query(
          "SELECT expires_at>now()+interval '5 days' fresh FROM rc_subscriptions",
        )
      ).rows[0].fresh,
    ).toBe(true);
    expect(sendCount).toBe(0);
  });
  it("RC renewal honors Retry-After and does not hammer a failing subscription", async () => {
    await query(
      "UPDATE rc_subscriptions SET expires_at=now()+interval '1 hour'",
    );
    renewMode = "rate";
    await worker.tick();
    await worker.tick();
    expect(renewCount).toBe(1);
    expect(
      (
        await query(
          "SELECT attempt,next_at>now()+interval '100 seconds' delayed FROM rc_subscriptions",
        )
      ).rows[0],
    ).toMatchObject({ attempt: 1, delayed: true });
  });
  it("membership changes prevent outbound sending", async () => {
    await queueReply();
    members.push({ id: "stranger" });
    await worker.tick();
    expect(sendCount).toBe(0);
    expect((await db.binding())!.mode).toBe("paused");
  });
  it("MCP expiry stops all sending and renewal does not replay old outbox", async () => {
    await queueReply();
    await query(
      "UPDATE mcp_event_subscriptions SET expires_at=now()-interval '1 second'",
    );
    await worker.tick();
    expect(sendCount).toBe(0);
    expect(
      (await query("SELECT state FROM mcp_event_subscriptions")).rows[0].state,
    ).toBe("expired");
  });
  it("retention clears encrypted text but retains uniqueness tombstones", async () => {
    await enqueue();
    await query("UPDATE messages SET received_at=now()-interval '8 days'");
    await worker.cleanup();
    expect(
      (await query("SELECT text,state FROM messages")).rows[0],
    ).toMatchObject({ text: null, state: "expired" });
    await bridge.receive(event("later"));
    await worker.tick();
    expect(
      (await query("SELECT count(*)::int n FROM messages")).rows[0].n,
    ).toBe(1);
  });
  it("edit/delete invalidate unsent work, no new task is executed", async () => {
    await enqueue();
    await bridge.receive(event("edit", "post-1", { eventType: "PostChanged" }));
    await worker.tick();
    expect((await query("SELECT state FROM messages")).rows[0].state).toBe(
      "invalidated",
    );
    expect(callbackEvents).toHaveLength(1);
  });
  it("context and delivery are principal-bound, additional routing inputs rejected", async () => {
    const ref = await enqueue();
    await expect(
      bridge.tool(
        { ...principal, subject: "other" },
        "get_owner_message_context",
        { messageRef: ref },
      ),
    ).rejects.toThrow("forbidden");
    await expect(
      bridge.reply(principal, {
        messageRef: ref,
        text: "answer",
        operationKey: "x",
        chatId: "other",
      }),
    ).rejects.toThrow();
    expect(
      (
        (await bridge.tool(principal, "get_owner_message_context", {
          messageRef: ref,
        })) as any
      ).messages[0].text,
    ).toBe("verified text");
  });
  it("subscribe is idempotent and rejects another callback; unsubscribe stops queued work", async () => {
    const a = await subscribe();
    const b = await subscribe();
    expect(a.id).toBe(b.id);
    await expect(subscribe("https://host.test/second")).rejects.toThrow(
      "route_conflict",
    );
    await queueReply();
    await bridge.unsubscribe(principal, {
      name: "ringcentral.owner_dm.message",
      arguments: {},
      delivery: { mode: "webhook", url: "https://host.test/cb" },
    });
    await worker.tick();
    expect(sendCount).toBe(0);
    expect((await bridge.delivery("op-1", principal)).status).toBe("cancelled");
  });
  it("multipart unknown reconciliation returns queued until the remaining part is sent", async () => {
    config.REPLY_PART_LENGTH = 3;
    try {
      const ref = await enqueue();
      const r = await bridge.reply(principal, {
        messageRef: ref,
        text: "abcdef",
        operationKey: "parts-unknown",
      });
      sendMode = "timeout";
      await worker.tick();
      const started = (
        await query("SELECT started_at FROM reply_parts WHERE part_index=0")
      ).rows[0].started_at;
      recent = [
        {
          id: "observed-first",
          groupId: "dm",
          creatorId: "bot",
          type: "TextMessage",
          text: "abc",
          creationTime: new Date(started.getTime() + 100).toISOString(),
        },
      ];
      expect((await worker.reconcile(r.deliveryRef)).status).toBe("queued");
      sendMode = "success";
      await worker.tick();
      expect((await bridge.delivery("parts-unknown", principal)).status).toBe(
        "sent",
      );
      expect(sendCount).toBe(2);
    } finally {
      config.REPLY_PART_LENGTH = 4000;
    }
  });
  it("wrong unsubscribe identity is idempotent and does not cancel current queued replies", async () => {
    await queueReply();
    await bridge.unsubscribe(principal, {
      name: "ringcentral.owner_dm.message",
      arguments: {},
      delivery: { mode: "webhook", url: "https://host.test/not-subscribed" },
    });
    await worker.tick();
    expect(sendCount).toBe(1);
    expect((await bridge.delivery("op-1", principal)).status).toBe("sent");
  });
  it("an expired route cannot replay old pending events after refresh", async () => {
    callbackStatus = 503;
    await enqueue("old");
    await query(
      "UPDATE mcp_event_subscriptions SET expires_at=now()-interval '1 second'",
    );
    await worker.tick();
    await subscribe();
    callbackStatus = 200;
    await enqueue("fresh");
    expect(
      (await query("SELECT state FROM messages WHERE post_id='old'")).rows[0]
        .state,
    ).toBe("invalidated");
    expect(callbackEvents).toHaveLength(2);
    expect(JSON.parse(callbackEvents[1]!).data.messageRef).not.toBe(
      JSON.parse(callbackEvents[0]!).data.messageRef,
    );
  });
  it("multiple parts send in order with aggregate sent only after all receipts", async () => {
    config.REPLY_PART_LENGTH = 3;
    try {
      const ref = await enqueue();
      await bridge.reply(principal, {
        messageRef: ref,
        text: "abcdef",
        operationKey: "parts",
      });
      await worker.tick();
      expect((await bridge.delivery("parts", principal)).status).toBe("queued");
      await worker.tick();
      expect((await bridge.delivery("parts", principal)).status).toBe("sent");
      expect(
        (
          await query(
            "SELECT part_index,state FROM reply_parts ORDER BY part_index",
          )
        ).rows,
      ).toEqual([
        { part_index: 0, state: "sent" },
        { part_index: 1, state: "sent" },
      ]);
    } finally {
      config.REPLY_PART_LENGTH = 4000;
    }
  });
  it("SQL transaction rollback leaves no orphan reply jobs", async () => {
    const ref = await enqueue();
    config.REPLY_PART_LENGTH = 1;
    try {
      await expect(
        bridge.reply(principal, {
          messageRef: ref,
          text: "👨‍👩‍👧‍👦",
          operationKey: "bad",
        }),
      ).rejects.toThrow();
      expect(
        (await query("SELECT count(*)::int n FROM reply_jobs")).rows[0].n,
      ).toBe(0);
    } finally {
      config.REPLY_PART_LENGTH = 4000;
    }
  });
});
describe("CLI and live process smoke", () => {
  function childEnv() {
    const u = new URL(config.DATABASE_URL);
    u.searchParams.set("options", "-c search_path=" + schema);
    return {
      ...process.env,
      ...Object.fromEntries(
        Object.entries(config).map(([k, v]) => [k, String(v)]),
      ),
      DATABASE_URL: u.toString(),
    };
  }
  it.each([
    { flags: [], error: "dry_run_add_--apply" },
    { flags: ["--apply"], error: "phase0_evidence_required" },
    { flags: ["--phase0-evidence-confirmed"], error: "dry_run_add_--apply" },
  ])(
    "activate preflight rejects $flags without effects",
    async ({ flags, error }) => {
      await query(
        "UPDATE owner_bindings SET mode='paused',test_until=NULL,activated_at=NULL",
      );
      const before = await db.binding();
      const run = promisify(execFile);
      await expect(
        run(
          process.execPath,
          [
            "--import",
            "tsx",
            "--import",
            "./tests/fixtures/deny-network.mjs",
            "src/cli.ts",
            "activate",
            ...flags,
          ],
          { env: childEnv(), timeout: 10000 },
        ),
      ).rejects.toMatchObject({
        code: 1,
        stdout: "",
        stderr: error + "\n",
      });
      expect(await db.binding()).toEqual(before);
      expect(
        (
          await query(
            "SELECT 1 FROM audit_log WHERE decision='operator_phase0_confirmed'",
          )
        ).rowCount,
      ).toBe(0);
    },
  );
  it("CLI help requires no credentials", async () => {
    const r = await promisify(execFile)(
      process.execPath,
      ["node_modules/tsx/dist/cli.mjs", "src/cli.ts", "--help"],
      { env: { PATH: process.env.PATH }, timeout: 10000 },
    );
    expect(r.stdout).toContain("test-window");
  });
  it("doctor checks actual storage without external writes and mutations need apply", async () => {
    const run = promisify(execFile);
    const r = await run(
      process.execPath,
      ["node_modules/tsx/dist/cli.mjs", "src/cli.ts", "doctor"],
      { env: childEnv(), timeout: 10000 },
    );
    expect(JSON.parse(r.stdout)).toMatchObject({
      version: "0.1.0",
      storage: "ready",
      externalWrites: false,
    });
    await expect(
      run(
        process.execPath,
        ["node_modules/tsx/dist/cli.mjs", "src/cli.ts", "test-window", "60"],
        { env: childEnv(), timeout: 10000 },
      ),
    ).rejects.toHaveProperty("code", 1);
  });
  it("CLI manual recovery preserves multipart receipts and unsent later parts", async () => {
    config.REPLY_PART_LENGTH = 3;
    try {
      const ref = await enqueue();
      const r = await bridge.reply(principal, {
        messageRef: ref,
        text: "abcdef",
        operationKey: "manual",
      });
      sendMode = "timeout";
      await worker.tick();
      const run = promisify(execFile);
      await run(
        process.execPath,
        ["node_modules/tsx/dist/cli.mjs", "src/cli.ts", "pause", "--apply"],
        { env: childEnv(), timeout: 10000 },
      );
      expect(
        (await query("SELECT state FROM reply_parts WHERE part_index=1"))
          .rows[0].state,
      ).toBe("queued");
      await subscribe();
      await run(
        process.execPath,
        [
          "node_modules/tsx/dist/cli.mjs",
          "src/cli.ts",
          "resend-part",
          r.deliveryRef,
          "0",
          "--apply",
          "--confirm-duplicate-risk",
        ],
        { env: childEnv(), timeout: 10000 },
      );
      await query("UPDATE owner_bindings SET mode='active'");
      sendMode = "success";
      await worker.tick();
      await worker.tick();
      expect((await bridge.delivery("manual", principal)).status).toBe("sent");
      expect(sendCount).toBe(3);
      expect(
        (
          await query(
            "SELECT 1 FROM audit_log WHERE decision='operator_confirmed_duplicate_risk'",
          )
        ).rowCount,
      ).toBe(1);
    } finally {
      config.REPLY_PART_LENGTH = 4000;
    }
  });
  it("actual HTTP service starts, reports readiness and exits cleanly on SIGTERM", async () => {
    const port = await new Promise<number>((resolve) => {
      const s = createServer();
      s.listen(0, "127.0.0.1", () => {
        const a = s.address() as import("node:net").AddressInfo;
        s.close(() => resolve(a.port));
      });
    });
    const child = spawn(
      process.execPath,
      ["node_modules/tsx/dist/cli.mjs", "src/main.ts"],
      {
        env: { ...childEnv(), PORT: String(port) },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let timer: NodeJS.Timeout | undefined;
    const ended = new Promise<number | null>((resolve) =>
      child.once("exit", (code) => resolve(code)),
    );
    try {
      await new Promise<void>((resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("service readiness deadline")),
          10000,
        );
        child.stdout.on("data", (b: Buffer) => {
          if (b.toString().includes("listening")) resolve();
        });
        child.once("error", reject);
        child.once("exit", () => reject(new Error("early exit")));
      });
      const r = await fetch(`http://127.0.0.1:${port}/health/ready`);
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({ status: "ready" });
    } finally {
      if (timer) clearTimeout(timer);
      child.kill("SIGTERM");
      expect(await ended).toBe(0);
    }
  });
});
describe("authenticated HTTP/MCP contracts", () => {
  it("empty JSON body handshake echoes token; notification requires independent verification", async () => {
    const url = "/webhooks/ringcentral/" + config.RC_INSTALLATION_ROUTE;
    const h = await app.inject({
      method: "POST",
      url,
      headers: {
        "content-type": "application/json",
        "Validation-Token": "challenge",
      },
    });
    expect(h.statusCode).toBe(200);
    expect(h.headers["validation-token"]).toBe("challenge");
    expect(
      (
        await app.inject({
          method: "POST",
          url,
          payload: event(),
          headers: { "Verification-Token": "wrong" },
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: "POST",
          url,
          payload: event(),
          headers: {
            "Verification-Token": config.RC_WEBHOOK_VERIFICATION_TOKEN,
          },
        })
      ).statusCode,
    ).toBe(200);
  });
  it("database failure never produces accepted webhook ACK", async () => {
    const original = bridge.receive;
    bridge.receive = async () => {
      throw new Error("database unavailable with private token");
    };
    try {
      const r = await app.inject({
        method: "POST",
        url: "/webhooks/ringcentral/" + config.RC_INSTALLATION_ROUTE,
        headers: { "Verification-Token": config.RC_WEBHOOK_VERIFICATION_TOKEN },
        payload: event(),
      });
      expect(r.statusCode).toBe(500);
      expect(r.body).not.toContain("private token");
    } finally {
      bridge.receive = original;
    }
  });
  it("401 advertises resource metadata; discover/events use actual authenticated RPC", async () => {
    const r = await app.inject({ method: "POST", url: "/mcp", payload: {} });
    expect(r.statusCode).toBe(401);
    expect(r.headers["www-authenticate"]).toContain("resource_metadata");
    for (const method of ["server/discover", "events/list", "tools/list"]) {
      const r = await app.inject({
        method: "POST",
        url: "/mcp",
        headers: { authorization: bearer },
        payload: { jsonrpc: "2.0", id: "test-id", method, params: {} },
      });
      expect(r.statusCode).toBe(200);
      expect(r.json().id).toBe("test-id");
      expect(r.json().error).toBeUndefined();
    }
  });
  it("missing reply scope is forbidden; invalid JSON-RPC and protocol rejected", async () => {
    await expect(
      bridge.reply({ ...principal, scopes: ["bridge:read"] }, {}),
    ).rejects.toThrow("insufficient_scope");
    const r = await app.inject({
      method: "POST",
      url: "/mcp",
      headers: { authorization: bearer },
      payload: { bad: true },
    });
    expect(r.json().error.code).toBe(-32600);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/mcp",
          headers: { authorization: bearer, "mcp-protocol-version": "wrong" },
          payload: {},
        })
      ).statusCode,
    ).toBe(400);
  });
});

it("declared structured tool output schemas match actual authorized results", async () => {
  const { outputSchemas } = await import("../../src/mcp/schemas.js");
  const r = await queueReply();
  expect(outputSchemas.reply_to_owner_message.safeParse(r).success).toBe(true);
  expect(
    outputSchemas.get_bridge_status.safeParse(
      await bridge.tool(principal, "get_bridge_status", {}),
    ).success,
  ).toBe(true);
  const m = (
    await query("SELECT message_id FROM reply_jobs WHERE id=$1", [
      r.deliveryRef,
    ])
  ).rows[0];
  expect(
    outputSchemas.get_owner_message_context.safeParse(
      await bridge.tool(principal, "get_owner_message_context", {
        messageRef: m.message_id,
      }),
    ).success,
  ).toBe(true);
  expect(
    outputSchemas.get_delivery_status.safeParse(
      await bridge.delivery("op-1", principal),
    ).success,
  ).toBe(true);
});
