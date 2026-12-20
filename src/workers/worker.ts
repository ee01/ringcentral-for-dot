import { randomUUID } from "node:crypto";
import { Bridge } from "../bridge.js";
import { RingCentral, ProviderError } from "../ringcentral/client.js";
import { verifyMessage, inboundCandidate } from "../policy/admission.js";
import {
  envelopeSchema,
  Fault,
  permitted,
  bindingMatches,
} from "../types/domain.js";
import { hash } from "../crypto.js";
import { EVENT, payloadSchema } from "../mcp/schemas.js";
import type { Query } from "../db/database.js";
export class Worker {
  constructor(
    public bridge: Bridge,
    public rc: RingCentral,
  ) {}
  async tick() {
    const c = await this.bridge.db.pool.connect();
    let locked = false;
    let connectionLost = false;
    const onError = () => {
      connectionLost = true;
    };
    c.on("error", onError);
    try {
      locked = (await c.query("SELECT pg_try_advisory_lock(137003) AS ok"))
        .rows[0].ok;
      if (!locked) return;
      await this.recover(c);
      await this.expire(c);
      await this.renew(c);
      const b = await this.bridge.db.binding(c);
      if (b && !bindingMatches(b, this.bridge.config)) {
        await c.query("UPDATE owner_bindings SET mode='paused'");
        await this.bridge.db.audit(
          "configuration_binding_mismatch",
          undefined,
          c,
        );
        return;
      }
      if (!permitted(b)) return;
      await this.ingress(c);
      if (connectionLost) return;
      await this.events(c);
      if (connectionLost) return;
      await this.replies(c);
    } finally {
      c.removeListener("error", onError);
      if (locked && !connectionLost)
        await c.query("SELECT pg_advisory_unlock(137003)").catch(() => {});
      c.release(connectionLost);
    }
  }
  async recover(q: Query) {
    await q.query(
      "UPDATE inbound_events SET state='received' WHERE state='validating'",
    );
    await q.query(
      "UPDATE event_outbox SET state='retry_wait',lease_until=NULL WHERE state='sending' AND lease_until<=now()",
    );
    const jobs = await q.query(
      "UPDATE reply_parts SET state='delivery_unknown',error='lease_lost',lease_until=NULL WHERE state='sending' AND lease_until<=now() RETURNING job_id",
    );
    for (const p of jobs.rows) {
      await q.query("UPDATE reply_jobs SET state='unknown' WHERE id=$1", [
        p.job_id,
      ]);
      await this.bridge.db.audit("delivery_unknown", p.job_id, q);
    }
  }
  async expire(q: Query) {
    await q.query(
      "UPDATE mcp_event_subscriptions SET previous_secret=NULL,secret_until=NULL WHERE secret_until<=now()",
    );
    const expired = await q.query(
      "UPDATE mcp_event_subscriptions SET state='expired' WHERE state='active' AND expires_at<=now() RETURNING id",
    );
    for (const row of expired.rows)
      await this.bridge.db.tx((t) => this.bridge.retire(t, row.id, "expired"));
    await q.query(
      "UPDATE event_outbox e SET state='expired' FROM mcp_event_subscriptions s WHERE e.subscription_id=s.id AND s.state<>'active' AND e.state IN ('pending','retry_wait')",
    );
    await q.query(
      "UPDATE rc_subscriptions SET state='Expired' WHERE expires_at<=now() AND state='Active'",
    );
  }
  async ingress(q: Query) {
    const { db, vault, config } = this.bridge;
    const row = (
      await q.query(
        "UPDATE inbound_events SET state='validating',attempt=attempt+1 WHERE id=(SELECT id FROM inbound_events WHERE state IN ('received','retryable_validation_failure') AND next_at<=now() ORDER BY id LIMIT 1) RETURNING *",
      )
    ).rows[0];
    if (!row) return;
    try {
      const e = envelopeSchema.parse(JSON.parse(vault.decrypt(row.body)));
      const b = await db.binding(q);
      if (!permitted(b)) throw new Fault("paused");
      if (e.event === "/team-messaging/v1/chats") {
        if (e.body.id === b.chat_id || e.body.groupId === b.chat_id) {
          if (e.body.eventType === "GroupLeft") {
            await q.query("UPDATE owner_bindings SET mode='paused'");
            throw new Fault("bot_left");
          }
          try {
            await this.rc.verifyChat();
          } catch {
            await q.query("UPDATE owner_bindings SET mode='paused'");
            await db.audit("members_changed_paused", undefined, q);
          }
        }
        throw new Fault("lifecycle");
      }
      if (
        /^\/restapi\/v1\.0\/account\/[^/]+\/extension\/[^/]+$/.test(e.event)
      ) {
        await this.rc.verifyIdentity();
        throw new Fault("lifecycle");
      }
      if (
        e.body.groupId === b.chat_id &&
        e.body.creatorId === b.owner_id &&
        ["PostChanged", "PostRemoved"].includes(String(e.body.eventType))
      ) {
        // Conservatively invalidate rather than execute edited content as a new command.
        const m = (
          await q.query(
            "UPDATE messages SET state='invalidated',revision=revision+1 WHERE post_id=$1 AND chat_id=$2 AND state<>'completed' RETURNING id",
            [e.body.id, b.chat_id],
          )
        ).rows[0];
        if (m) {
          await q.query(
            "UPDATE event_outbox SET state='suspended' WHERE message_id=$1 AND state<>'acknowledged'",
            [m.id],
          );
          await q.query(
            "UPDATE reply_parts SET state='cancelled' WHERE job_id IN(SELECT id FROM reply_jobs WHERE message_id=$1) AND state IN('queued','retry_wait')",
            [m.id],
          );
          await q.query(
            "UPDATE reply_jobs SET state='cancelled' WHERE message_id=$1 AND state IN('queued','retry_wait')",
            [m.id],
          );
        }
        throw new Fault("message_invalidated");
      }
      if (!inboundCandidate(e, config)) throw new Fault("out_of_scope");
      const post = await verifyMessage(e, config, this.rc);
      if (!b.activated_at || new Date(post.creationTime) < b.activated_at)
        throw new Fault("before_activation");
      await db.tx(async (t) => {
        const current = await db.binding(t);
        if (!permitted(current) || current.version !== b.version)
          throw new Fault("binding_changed");
        const sub = (
          await t.query(
            "SELECT * FROM mcp_event_subscriptions WHERE state='active' AND expires_at>now() AND binding_version=$1",
            [b.version],
          )
        ).rows[0];
        if (!sub) throw new Fault("no_active_subscription");
        const mid = "msg_" + randomUUID();
        const created = await t.query(
          "INSERT INTO messages(id,account_id,chat_id,post_id,binding_version,text,text_hash,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(account_id,chat_id,post_id,action) DO NOTHING RETURNING id",
          [
            mid,
            b.account_id,
            b.chat_id,
            post.id,
            b.version,
            vault.encrypt(post.text!),
            hash(post.text!),
            post.creationTime,
          ],
        );
        if (created.rowCount) {
          const eid = "evt_" + randomUUID();
          const data = payloadSchema.parse({
            schemaVersion: 1,
            eventKey: `rc:${b.account_id}:${b.chat_id}:${post.id}:added`,
            messageRef: mid,
            source: "ringcentral",
            verified: {
              senderRole: "configured_owner",
              chatKind: "bound_direct",
              bindingVersion: b.version,
            },
            message: { text: post.text, createdAt: post.creationTime },
            replyRoute: { routeRef: mid },
          });
          const payload = JSON.stringify({
            eventId: eid,
            name: EVENT,
            timestamp: post.creationTime,
            data,
            cursor: null,
          });
          await t.query(
            "INSERT INTO event_outbox(id,message_id,subscription_id,payload) VALUES($1,$2,$3,$4)",
            [eid, mid, sub.id, vault.encrypt(payload)],
          );
          await t.query(
            "UPDATE messages SET state='event_queued' WHERE id=$1",
            [mid],
          );
        }
        await t.query(
          "UPDATE inbound_events SET state=$2,body=NULL WHERE id=$1",
          [row.id, created.rowCount ? "accepted" : "duplicate"],
        );
        await db.audit(
          created.rowCount ? "admission_accepted" : "business_duplicate",
          hash(e.uuid),
          t,
        );
      });
    } catch (e) {
      if (
        e instanceof ProviderError &&
        (e.status === 401 || e.status === 403)
      ) {
        await q.query("UPDATE owner_bindings SET mode='paused'");
        await db.audit("rc_authorization_lost", undefined, q);
      }
      const permanent =
        e instanceof Fault ||
        (e instanceof ProviderError && [400, 401, 403, 404].includes(e.status));
      const retry = !permanent && row.attempt < config.MAX_ATTEMPTS;
      await q.query(
        "UPDATE inbound_events SET state=$2,error=$3,next_at=$4,body=CASE WHEN $5 THEN body ELSE NULL END WHERE id=$1",
        [
          row.id,
          retry
            ? "retryable_validation_failure"
            : permanent
              ? "ignored"
              : "quarantined",
          e instanceof Fault ? e.code : "validation_failed",
          new Date(Date.now() + this.delay(row.attempt, e)),
          retry,
        ],
      );
      await db.audit(
        retry ? "admission_retry" : "admission_rejected",
        String(row.id),
        q,
      );
    }
  }
  delay(attempt: number, e?: unknown) {
    return e instanceof ProviderError && e.status === 429
      ? e.retryAfter
      : Math.min(300000, 1000 * 2 ** attempt) + Math.floor(Math.random() * 500);
  }
  async events(q: Query) {
    const { db, vault, callbacks, config } = this.bridge;
    const b = await db.binding(q);
    if (!permitted(b)) return;
    const row = (
      await q.query(
        `SELECT e.*,s.callback,s.secret,s.previous_secret,s.secret_until FROM event_outbox e JOIN messages m ON m.id=e.message_id JOIN mcp_event_subscriptions s ON s.id=e.subscription_id
 WHERE e.state IN('pending','retry_wait') AND e.next_at<=now() AND s.state='active' AND s.expires_at>now() AND s.binding_version=$1 AND m.state='event_queued'
 AND m.seq=(SELECT min(seq) FROM messages WHERE binding_version=$1 AND state IN('event_queued','awaiting_reply','reply_queued')) ORDER BY m.seq LIMIT 1`,
        [b.version],
      )
    ).rows[0];
    if (!row) return;
    await q.query(
      "UPDATE event_outbox SET state='sending',attempt=attempt+1,lease_until=now()+interval '60 seconds' WHERE id=$1",
      [row.id],
    );
    try {
      const result = await callbacks.deliver(
        vault.decrypt(row.callback),
        vault.decrypt(row.secret),
        row.subscription_id,
        row.id,
        vault.decrypt(row.payload),
        row.previous_secret && row.secret_until > new Date()
          ? vault.decrypt(row.previous_secret)
          : undefined,
      );
      if (result.status >= 200 && result.status < 300) {
        await db.tx(async (t) => {
          await t.query(
            "UPDATE event_outbox SET state='acknowledged',lease_until=NULL WHERE id=$1 AND state='sending'",
            [row.id],
          );
          await t.query(
            "UPDATE messages SET state='awaiting_reply' WHERE id=$1 AND state='event_queued'",
            [row.message_id],
          );
          await db.audit("host_acknowledged", row.id, t);
        });
        return;
      }
      if ([410, 413].includes(result.status)) {
        await q.query(
          "UPDATE event_outbox SET state='dead_letter',error=$2,lease_until=NULL WHERE id=$1",
          [row.id, "http_" + result.status],
        );
        if (result.status === 410)
          await q.query(
            "UPDATE mcp_event_subscriptions SET state='terminated' WHERE id=$1",
            [row.subscription_id],
          );
        return;
      }
      throw new ProviderError(result.status);
    } catch (e) {
      const retry = row.attempt + 1 < config.MAX_ATTEMPTS;
      await q.query(
        "UPDATE event_outbox SET state=$2,error=$3,next_at=$4,lease_until=NULL WHERE id=$1 AND state='sending'",
        [
          row.id,
          retry ? "retry_wait" : "dead_letter",
          "callback_failed",
          new Date(Date.now() + this.delay(row.attempt + 1, e)),
        ],
      );
      await db.audit(retry ? "event_retry" : "event_dead_letter", row.id, q);
    }
  }
  async replies(q: Query) {
    const { db, vault } = this.bridge;
    const b = await db.binding(q);
    if (!permitted(b)) return;
    const row = (
      await q.query(
        `SELECT p.*,j.message_id,m.binding_version FROM reply_parts p JOIN reply_jobs j ON j.id=p.job_id JOIN messages m ON m.id=j.message_id
 WHERE p.state IN('queued','retry_wait') AND p.next_at<=now() AND j.state IN('queued','retry_wait','sending') AND m.state='reply_queued' AND m.binding_version=$1
 AND NOT EXISTS(SELECT 1 FROM reply_parts previous WHERE previous.job_id=p.job_id AND previous.part_index<p.part_index AND previous.state NOT IN('sent','reconciled_sent'))
 AND EXISTS(SELECT 1 FROM mcp_event_subscriptions WHERE state='active' AND expires_at>now() AND binding_version=$1)
 ORDER BY j.created_at,p.part_index LIMIT 1`,
        [b.version],
      )
    ).rows[0];
    if (!row) return;
    try {
      await this.rc.verifyIdentity();
      const current = await db.binding(q);
      if (!permitted(current) || current.version !== row.binding_version)
        return;
      const claimed = await db.tx(async (t) => {
        const current = await db.binding(t);
        if (
          !permitted(current) ||
          !bindingMatches(current, this.bridge.config) ||
          current.version !== row.binding_version
        )
          return false;
        const eligible = (
          await t.query(
            "SELECT 1 FROM messages WHERE id=$1 AND state='reply_queued' AND EXISTS(SELECT 1 FROM mcp_event_subscriptions WHERE state='active' AND expires_at>now() AND binding_version=$2)",
            [row.message_id, current.version],
          )
        ).rowCount;
        if (!eligible) return false;
        const result = await t.query(
          "UPDATE reply_parts SET state='sending',attempt=attempt+1,started_at=now(),lease_until=now()+interval '60 seconds' WHERE job_id=$1 AND part_index=$2 AND state IN('queued','retry_wait') RETURNING job_id",
          [row.job_id, row.part_index],
        );
        if (!result.rowCount) return false;
        await t.query("UPDATE reply_jobs SET state='sending' WHERE id=$1", [
          row.job_id,
        ]);
        return true;
      });
      if (!claimed) return;
      // A persisted sending marker precedes the network call. Every uncertain result remains unknown.
      try {
        const receipt = await this.rc.send(vault.decrypt(row.text));
        await db.tx(async (t) => {
          await t.query(
            "UPDATE reply_parts SET state='sent',provider_post_id=$3,finished_at=now(),lease_until=NULL WHERE job_id=$1 AND part_index=$2",
            [row.job_id, row.part_index, receipt.id],
          );
          await this.finishJob(t, row.job_id);
          await db.audit("rc_part_sent", row.job_id, t);
        });
      } catch (e) {
        const retry =
          e instanceof ProviderError &&
          e.status === 429 &&
          row.attempt + 1 < this.bridge.config.MAX_ATTEMPTS;
        const permanent =
          e instanceof ProviderError &&
          [400, 401, 403, 404, 429].includes(e.status);
        const state = retry
          ? "retry_wait"
          : permanent
            ? "failed_permanent"
            : "delivery_unknown";
        await db.tx(async (t) => {
          await t.query(
            "UPDATE reply_parts SET state=$3,error=$4,next_at=$5,lease_until=NULL WHERE job_id=$1 AND part_index=$2",
            [
              row.job_id,
              row.part_index,
              state,
              "send_failed",
              new Date(Date.now() + this.delay(row.attempt + 1, e)),
            ],
          );
          await t.query("UPDATE reply_jobs SET state=$2 WHERE id=$1", [
            row.job_id,
            retry ? "retry_wait" : permanent ? "failed" : "unknown",
          ]);
          if (e instanceof ProviderError && [401, 403].includes(e.status))
            await t.query("UPDATE owner_bindings SET mode='paused'");
          await db.audit(state, row.job_id, t);
        });
      }
    } catch (e) {
      if (
        (e instanceof ProviderError && [401, 403].includes(e.status)) ||
        e instanceof Fault
      ) {
        await q.query("UPDATE owner_bindings SET mode='paused'");
        await db.audit("pre_send_paused", row.job_id, q);
      } else {
        await q.query(
          "UPDATE reply_parts SET next_at=$3,attempt=attempt+1,error='pre_send_validation_failed' WHERE job_id=$1 AND part_index=$2",
          [
            row.job_id,
            row.part_index,
            new Date(Date.now() + this.delay(row.attempt + 1, e)),
          ],
        );
      }
    }
  }
  async finishJob(q: Query, jid: string) {
    const rows = (
      await q.query("SELECT state FROM reply_parts WHERE job_id=$1", [jid])
    ).rows;
    const states = rows.map((r) => r.state as string);
    const state = states.every((s) => ["sent", "reconciled_sent"].includes(s))
      ? "sent"
      : states.some((s) => ["delivery_unknown", "manual_review"].includes(s))
        ? "unknown"
        : states.includes("failed_permanent")
          ? "failed"
          : states.includes("cancelled")
            ? "cancelled"
            : states.includes("sending")
              ? "sending"
              : "queued";
    await q.query("UPDATE reply_jobs SET state=$2 WHERE id=$1", [jid, state]);
    if (["sent", "failed", "cancelled"].includes(state))
      await q.query(
        "UPDATE messages SET state=$2 WHERE id=(SELECT message_id FROM reply_jobs WHERE id=$1)",
        [
          jid,
          state === "sent"
            ? "completed"
            : state === "failed"
              ? "reply_failed"
              : "cancelled",
        ],
      );
  }
  async renew(q: Query) {
    const row = (
      await q.query(
        "SELECT * FROM rc_subscriptions WHERE state='Active' AND expires_at<now()+interval '2 days' AND next_at<=now() LIMIT 1",
      )
    ).rows[0];
    if (!row) return;
    try {
      const s = await this.rc.renew(row.id);
      if (s.disabledFilters?.length) throw new Fault("subscription_disabled");
      await q.query(
        "UPDATE rc_subscriptions SET state=$2,expires_at=$3,filters=$4,attempt=0,error=NULL,next_at=now() WHERE id=$1",
        [row.id, s.status, s.expirationTime, JSON.stringify(s.eventFilters)],
      );
      await this.bridge.db.audit("rc_subscription_renewed", row.id, q);
    } catch (e) {
      await q.query(
        "UPDATE rc_subscriptions SET attempt=attempt+1,next_at=$2,error='renew_failed' WHERE id=$1",
        [row.id, new Date(Date.now() + this.delay(row.attempt + 1, e))],
      );
      await this.bridge.db.audit("rc_renew_failed", row.id, q);
      if (e instanceof ProviderError && [401, 403, 404].includes(e.status))
        await q.query("UPDATE owner_bindings SET mode='paused'");
    }
  }
  async reconcile(jobId: string) {
    const { db } = this.bridge;
    const binding = await db.binding();
    if (!binding || !bindingMatches(binding, this.bridge.config))
      throw new Fault("binding_mismatch");
    let list: Awaited<ReturnType<RingCentral["recent"]>>;
    try {
      list = await this.rc.recent();
    } catch {
      await db.tx(async (q) => {
        await q.query(
          "UPDATE reply_parts SET state='manual_review' WHERE job_id=$1 AND state IN('delivery_unknown','manual_review')",
          [jobId],
        );
        await db.audit("reconciliation_read_failed", jobId, q);
      });
      return { jobId, status: "unknown" };
    }
    return db.tx(async (q) => {
      const rows = await q.query(
        "SELECT * FROM reply_parts WHERE job_id=$1 AND state IN('delivery_unknown','manual_review')",
        [jobId],
      );
      if (!rows.rowCount) throw new Fault("no_unknown_parts");
      // Read-only reconciliation cannot prove absence. Identical pre-existing text is ambiguous.
      for (const p of rows.rows) {
        const match = list.records.filter(
          (x) =>
            x.creatorId === this.bridge.config.RC_BOT_PERSON_ID &&
            x.groupId === this.bridge.config.RC_ALLOWED_DIRECT_CHAT_ID &&
            !!x.text &&
            hash(x.text) === p.text_hash &&
            p.started_at &&
            new Date(x.creationTime).getTime() >= p.started_at.getTime() &&
            new Date(x.creationTime).getTime() <=
              p.started_at.getTime() + 60000,
        );
        if (match.length === 1) {
          const used = (
            await q.query(
              "SELECT 1 FROM reply_parts WHERE provider_post_id=$1",
              [match[0]!.id],
            )
          ).rowCount;
          if (!used) {
            await q.query(
              "UPDATE reply_parts SET state='reconciled_sent',provider_post_id=$3,finished_at=now() WHERE job_id=$1 AND part_index=$2",
              [jobId, p.part_index, match[0]!.id],
            );
            await db.audit("reconciled_sent", jobId, q);
            continue;
          }
        }
        await q.query(
          "UPDATE reply_parts SET state='manual_review' WHERE job_id=$1 AND part_index=$2",
          [jobId, p.part_index],
        );
        await db.audit("manual_review", jobId, q);
      }
      await this.finishJob(q, jobId);
      const unresolved = (
        await q.query(
          "SELECT 1 FROM reply_parts WHERE job_id=$1 AND state IN('delivery_unknown','manual_review')",
          [jobId],
        )
      ).rowCount;
      if (unresolved)
        await q.query("UPDATE reply_jobs SET state='unknown' WHERE id=$1", [
          jobId,
        ]);
      return {
        jobId,
        status: (
          await q.query("SELECT state FROM reply_jobs WHERE id=$1", [jobId])
        ).rows[0].state as string,
      };
    });
  }
  async cleanup() {
    const { db, config } = this.bridge;
    await db.tx(async (q) => {
      await q.query(
        "UPDATE inbound_events SET body=NULL,state=CASE WHEN state IN('received','validating','retryable_validation_failure') THEN 'expired' ELSE state END WHERE received_at<now()-($1*interval '1 day')",
        [config.MESSAGE_RETENTION_DAYS],
      );
      await q.query(
        "UPDATE messages SET text=NULL,state=CASE WHEN state='completed' THEN state ELSE 'expired' END WHERE received_at<now()-($1*interval '1 day')",
        [config.MESSAGE_RETENTION_DAYS],
      );
      await q.query(
        "UPDATE reply_parts SET text=NULL,state=CASE WHEN state IN('queued','retry_wait') THEN 'cancelled' ELSE state END WHERE job_id IN(SELECT j.id FROM reply_jobs j JOIN messages m ON m.id=j.message_id WHERE m.text IS NULL)",
      );
      await q.query(
        "UPDATE reply_jobs SET state='cancelled' WHERE state IN('queued','retry_wait') AND message_id IN(SELECT id FROM messages WHERE text IS NULL)",
      );
      await q.query(
        "UPDATE event_outbox SET payload=$1,state=CASE WHEN state='acknowledged' THEN state ELSE 'expired' END WHERE message_id IN(SELECT id FROM messages WHERE text IS NULL)",
        [this.bridge.vault.encrypt("{}")],
      );
      await q.query(
        "DELETE FROM audit_log WHERE created_at<now()-($1*interval '1 day')",
        [config.AUDIT_RETENTION_DAYS],
      );
    });
  }
}
