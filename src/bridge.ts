import { randomUUID } from "node:crypto";
import type { Config } from "./config.js";
import { Database, type Query } from "./db/database.js";
import { Vault, hash } from "./crypto.js";
import {
  Fault,
  empty,
  envelopeSchema,
  permitted,
  requireScope,
  bindingMatches,
} from "./types/domain.js";
import type { Principal } from "./auth/oauth.js";
import { Callbacks } from "./mcp/callback.js";
import {
  EVENT,
  PROTOCOL,
  eventDefinition,
  tools,
  contextInput,
  replyInput,
  statusInput,
  subscribeInput,
  unsubscribeInput,
} from "./mcp/schemas.js";
import { z } from "zod";
export class Bridge {
  constructor(
    public config: Config,
    public db: Database,
    public vault: Vault,
    public callbacks: Callbacks,
  ) {}
  async owner(p: Principal, q: Query = this.db.pool) {
    const b = await this.db.binding(q);
    if (
      !b?.enabled ||
      !bindingMatches(b, this.config) ||
      b.principal !== p.subject ||
      p.subject !== this.config.OAUTH_ALLOWED_SUBJECT
    )
      throw new Fault("forbidden", 403);
    return b;
  }
  async receive(value: unknown) {
    const e = envelopeSchema.parse(value);
    return this.db.tx(async (q) => {
      const sub = (
        await q.query(
          "SELECT id FROM rc_subscriptions WHERE id=$1 AND state='Active' AND expires_at>now()",
          [e.subscriptionId],
        )
      ).rows[0];
      if (!sub || e.ownerId !== this.config.RC_BOT_PERSON_ID)
        throw new Fault("unknown_installation", 403);
      const b = await this.db.binding(q);
      const raw = JSON.stringify(e);
      const active = permitted(b) && bindingMatches(b, this.config);
      const r = await q.query(
        "INSERT INTO inbound_events(uuid,post_id,event_type,body,body_hash,state) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(uuid) DO NOTHING RETURNING id",
        [
          e.uuid,
          typeof e.body.id === "string" ? e.body.id : null,
          String(e.body.eventType ?? e.event),
          active ? this.vault.encrypt(raw) : null,
          hash(raw),
          active ? "received" : "ignored_paused",
        ],
      );
      if (r.rowCount)
        await this.db.audit(
          active ? "ingress_persisted" : "ingress_ignored_paused",
          hash(e.uuid),
          q,
        );
      return { accepted: true };
    });
  }
  async subscribe(p: Principal, input: unknown) {
    requireScope(p.scopes, "bridge:events");
    const s = subscribeInput.parse(input);
    const b = await this.owner(p);
    const sid =
      "sub_" + hash(JSON.stringify([p.subject, s.delivery.url, EVENT, {}]));
    const other = (
      await this.db.pool.query(
        "SELECT id FROM mcp_event_subscriptions WHERE state='active' AND expires_at>now() AND id<>$1",
        [sid],
      )
    ).rows[0];
    if (other) throw new Fault("route_conflict", 409);
    try {
      await this.callbacks.verify(s.delivery.url, s.delivery.secret, sid);
    } catch {
      throw new Fault("callback_verification_failed", 400);
    }
    const expiry = new Date(
      Date.now() +
        Math.min(
          this.config.SUBSCRIPTION_TTL_MS,
          s.ttlMs ?? this.config.SUBSCRIPTION_TTL_MS,
        ),
    );
    await this.db.tx(async (q) => {
      const current = await this.owner(p, q);
      if (current.version !== b.version)
        throw new Fault("binding_changed", 409);
      await q.query(
        "UPDATE mcp_event_subscriptions SET state='expired' WHERE expires_at<=now()",
      );
      const conflict = (
        await q.query(
          "SELECT id FROM mcp_event_subscriptions WHERE state='active' AND id<>$1",
          [sid],
        )
      ).rows[0];
      if (conflict) throw new Fault("route_conflict", 409);
      const old = (
        await q.query("SELECT * FROM mcp_event_subscriptions WHERE id=$1", [
          sid,
        ])
      ).rows[0];
      if (
        old &&
        (old.state !== "active" ||
          old.expires_at <= new Date() ||
          old.binding_version !== b.version)
      )
        await this.retire(q, sid, "expired");
      await q.query(
        `INSERT INTO mcp_event_subscriptions(id,principal,binding_version,callback,secret,state,expires_at,previous_secret,secret_until) VALUES($1,$2,$3,$4,$5,'active',$6,$7,$8)
 ON CONFLICT(id) DO UPDATE SET callback=EXCLUDED.callback, secret=EXCLUDED.secret,state='active',expires_at=EXCLUDED.expires_at,binding_version=EXCLUDED.binding_version,previous_secret=EXCLUDED.previous_secret,secret_until=EXCLUDED.secret_until`,
        [
          sid,
          p.subject,
          b.version,
          this.vault.encrypt(s.delivery.url),
          this.vault.encrypt(s.delivery.secret),
          expiry,
          old &&
          old.state === "active" &&
          this.vault.decrypt(old.secret) !== s.delivery.secret
            ? old.secret
            : (old?.previous_secret ?? null),
          old &&
          old.state === "active" &&
          this.vault.decrypt(old.secret) !== s.delivery.secret
            ? new Date(Date.now() + 60000)
            : (old?.secret_until ?? null),
        ],
      );
      await this.db.audit("subscription_verified", sid, q);
    });
    return {
      id: sid,
      refreshBefore: expiry.toISOString(),
      cursor: null,
      truncated: false,
    };
  }
  async unsubscribe(p: Principal, input: unknown) {
    requireScope(p.scopes, "bridge:events");
    const s = unsubscribeInput.parse(input);
    const sid =
      "sub_" + hash(JSON.stringify([p.subject, s.delivery.url, EVENT, {}]));
    await this.db.tx(async (q) => {
      await this.owner(p, q);
      const removed = await q.query(
        "UPDATE mcp_event_subscriptions SET state='revoked' WHERE id=$1 AND principal=$2 AND state='active' RETURNING id",
        [sid, p.subject],
      );
      if (!removed.rowCount) return;
      await this.retire(q, sid, "suspended");
      await this.db.audit("subscription_revoked", sid, q);
    });
    return {};
  }
  async retire(q: Query, sid: string, state: "expired" | "suspended") {
    await q.query(
      "UPDATE event_outbox SET state=$2 WHERE subscription_id=$1 AND state IN('pending','retry_wait')",
      [sid, state],
    );
    await q.query(
      "UPDATE reply_parts SET state='cancelled' WHERE state IN('queued','retry_wait') AND job_id IN(SELECT j.id FROM reply_jobs j JOIN event_outbox e ON e.message_id=j.message_id WHERE e.subscription_id=$1 AND j.state<>'unknown')",
      [sid],
    );
    await q.query(
      "UPDATE reply_jobs SET state='cancelled' WHERE state IN('queued','retry_wait') AND message_id IN(SELECT message_id FROM event_outbox WHERE subscription_id=$1)",
      [sid],
    );
    await q.query(
      "UPDATE messages SET state='invalidated' WHERE id IN(SELECT message_id FROM event_outbox WHERE subscription_id=$1) AND state IN('event_queued','awaiting_reply','reply_queued')",
      [sid],
    );
  }
  async delivery(key: string, p: Principal, q: Query = this.db.pool) {
    await this.owner(p, q);
    const r = (
      await q.query(
        "SELECT id,state FROM reply_jobs WHERE binding_id='owner' AND operation_key=$1",
        [key],
      )
    ).rows[0];
    if (!r) throw new Fault("not_found", 404);
    const parts = await q.query(
      "SELECT part_index,state,provider_post_id FROM reply_parts WHERE job_id=$1 ORDER BY part_index",
      [r.id],
    );
    return {
      operationKey: key,
      status: r.state === "retry_wait" ? "queued" : r.state,
      deliveryRef: r.id,
      destination: "bound_owner_direct",
      parts: parts.rows.map((x) => ({
        index: x.part_index,
        status: x.state,
        ...(x.provider_post_id ? { providerPostId: x.provider_post_id } : {}),
      })),
    };
  }
  async reply(p: Principal, input: unknown) {
    requireScope(p.scopes, "bridge:reply");
    const s = replyInput.parse(input);
    if (s.text.length > this.config.MAX_OUTBOUND_TEXT_LENGTH)
      throw new Fault("text_too_long");
    return this.db.tx(async (q) => {
      const b = await this.owner(p, q);
      if (!permitted(b)) throw new Fault("bridge_paused", 403);
      const m = (
        await q.query(
          "SELECT * FROM messages WHERE id=$1 AND binding_version=$2 AND text IS NOT NULL AND state IN ('event_queued','awaiting_reply','reply_queued','completed') AND received_at>now()-($3*interval '1 day')",
          [s.messageRef, b.version, this.config.MESSAGE_RETENTION_DAYS],
        )
      ).rows[0];
      if (!m) throw new Fault("message_unavailable", 404);
      if (
        m.state === "event_queued" &&
        !(
          await q.query(
            "SELECT 1 FROM event_outbox WHERE message_id=$1 AND state IN('sending','retry_wait','acknowledged')",
            [s.messageRef],
          )
        ).rowCount
      )
        throw new Fault("message_not_delivered", 409);
      const existing = (
        await q.query(
          "SELECT * FROM reply_jobs WHERE operation_key=$1 AND binding_id='owner'",
          [s.operationKey],
        )
      ).rows[0];
      if (existing) {
        if (
          existing.message_id !== s.messageRef ||
          existing.text_hash !== hash(s.text)
        )
          throw new Fault("operation_conflict", 409);
        return this.delivery(s.operationKey, p, q);
      }
      if (
        (
          await q.query("SELECT id FROM reply_jobs WHERE message_id=$1", [
            s.messageRef,
          ])
        ).rowCount
      )
        throw new Fault("reply_slot_used", 409);
      const sub = (
        await q.query(
          "SELECT id FROM mcp_event_subscriptions WHERE state='active' AND expires_at>now() AND binding_version=$1",
          [b.version],
        )
      ).rows[0];
      if (!sub) throw new Fault("subscription_inactive", 403);
      const jid = "reply_" + randomUUID();
      await q.query(
        "INSERT INTO reply_jobs(id,binding_id,operation_key,message_id,text_hash) VALUES($1,'owner',$2,$3,$4)",
        [jid, s.operationKey, s.messageRef, hash(s.text)],
      );
      const parts = splitText(s.text, this.config.REPLY_PART_LENGTH);
      for (let i = 0; i < parts.length; i++)
        await q.query(
          "INSERT INTO reply_parts(job_id,part_index,text,text_hash) VALUES($1,$2,$3,$4)",
          [jid, i, this.vault.encrypt(parts[i]!), hash(parts[i]!)],
        );
      await q.query("UPDATE messages SET state='reply_queued' WHERE id=$1", [
        s.messageRef,
      ]);
      await this.db.audit("reply_queued", jid, q);
      return this.delivery(s.operationKey, p, q);
    });
  }
  async tool(p: Principal, name: string, input: unknown): Promise<unknown> {
    if (name === "reply_to_owner_message") return this.reply(p, input);
    requireScope(p.scopes, "bridge:read");
    const b = await this.owner(p);
    if (name === "get_delivery_status")
      return this.delivery(statusInput.parse(input).operationKey, p);
    if (name === "get_bridge_status") {
      empty.parse(input);
      const subs = await this.db.pool.query(
        "SELECT state,count(*)::int as count FROM mcp_event_subscriptions GROUP BY state",
      );
      const events = await this.db.pool.query(
        "SELECT state,count(*)::int as count FROM event_outbox GROUP BY state",
      );
      const replies = await this.db.pool.query(
        "SELECT state,count(*)::int as count FROM reply_jobs GROUP BY state",
      );
      const messageStates = await this.db.pool.query(
        "SELECT state,count(*)::int as count FROM messages GROUP BY state",
      );
      return {
        messages: messageStates.rows,
        mode: permitted(b) ? b.mode : "paused",
        bindingVersion: b.version,
        subscriptions: subs.rows,
        hostEvents: events.rows,
        replies: replies.rows,
        phase0: "NOT_VERIFIED",
      };
    }
    if (name === "get_owner_message_context") {
      const s = contextInput.parse(input);
      const target = (
        await this.db.pool.query(
          "SELECT seq FROM messages WHERE id=$1 AND binding_version=$2 AND text IS NOT NULL",
          [s.messageRef, b.version],
        )
      ).rows[0];
      if (!target) throw new Fault("message_unavailable", 404);
      const messages = await this.db.pool.query(
        "SELECT id,text,created_at FROM messages WHERE seq<=$1 AND binding_version=$2 AND text IS NOT NULL AND received_at>now()-($3*interval '1 day') ORDER BY seq DESC LIMIT $4",
        [target.seq, b.version, this.config.MESSAGE_RETENTION_DAYS, s.limit],
      );
      const related = [];
      for (const m of messages.rows.reverse()) {
        const parts = await this.db.pool.query(
          "SELECT p.text,p.state FROM reply_parts p JOIN reply_jobs j ON j.id=p.job_id WHERE j.message_id=$1 AND p.text IS NOT NULL ORDER BY p.part_index",
          [m.id],
        );
        related.push({
          messageRef: m.id,
          text: this.vault.decrypt(m.text),
          createdAt: m.created_at.toISOString(),
          replyParts: parts.rows.map((p) => ({
            text: this.vault.decrypt(p.text),
            status: p.state,
          })),
        });
      }
      return { messages: related };
    }
    throw new Fault("unknown_tool", 404);
  }
  async rpc(p: Principal, method: string, params: unknown): Promise<unknown> {
    await this.owner(p);
    if (method === "server/discover")
      return {
        resultType: "complete",
        supportedVersions: [PROTOCOL],
        capabilities: { tools: {}, events: {} },
      };
    if (method === "initialize")
      return {
        protocolVersion: "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "ringcentral-dot-bridge", version: "0.1.0" },
      };
    if (method === "ping") return {};
    if (method === "events/list") {
      requireScope(p.scopes, "bridge:events");
      empty.parse(params ?? {});
      return { events: [eventDefinition] };
    }
    if (method === "events/subscribe") return this.subscribe(p, params);
    if (method === "events/unsubscribe") return this.unsubscribe(p, params);
    if (method === "tools/list")
      return {
        tools: tools.filter((t) =>
          p.scopes.includes(
            t.name === "reply_to_owner_message"
              ? "bridge:reply"
              : "bridge:read",
          ),
        ),
      };
    if (method === "tools/call") {
      const a = z
        .object({ name: z.string(), arguments: z.unknown().optional() })
        .strict()
        .parse(params);
      const result = await this.tool(p, a.name, a.arguments ?? {});
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        structuredContent: result,
        isError: false,
      };
    }
    throw new Fault("method_not_found", 404);
  }
}
export function splitText(text: string, limit: number): string[] {
  const parts: string[] = [];
  let current = "";
  for (const segment of new Intl.Segmenter("und", {
    granularity: "grapheme",
  }).segment(text)) {
    if (segment.segment.length > limit) throw new Fault("grapheme_too_large");
    if (current.length + segment.segment.length > limit) {
      parts.push(current);
      current = "";
    }
    current += segment.segment;
  }
  if (current) parts.push(current);
  return parts;
}
