import { runtime } from "./runtime.js";
import { Fault, permitted, bindingMatches } from "./types/domain.js";
import { hash } from "./crypto.js";
if (process.argv.includes("--help") || !process.argv[2]) {
  console.info(
    "bridge migrate | doctor | verify | bind | pause | revoke | test-window [seconds] | activate | rc-subscribe | rc-renew | rc-unsubscribe | subscriptions | reconcile JOB | resend-part JOB PART | resume-job JOB | cancel-message REF | cleanup | rotate-data-key; mutations require --apply; activate requires --phase0-evidence-confirmed",
  );
  process.exit(0);
}
const r = runtime();
const [command, arg, ...flags] = process.argv.slice(2);
const yes = process.argv.includes("--apply");
function confirm() {
  if (!yes) throw new Fault("dry_run_add_--apply");
}
try {
  switch (command) {
    case "migrate":
      await r.db.migrate();
      console.info("migrations applied");
      break;
    case "doctor": {
      await r.db.pool.query("SELECT version FROM schema_migrations");
      const b = await r.db.binding();
      console.info(
        JSON.stringify({
          version: "0.1.0",
          storage: "ready",
          bound: !!b,
          mode: permitted(b) && bindingMatches(b, r.config) ? b.mode : "paused",
          phase0: "NOT_VERIFIED",
          externalWrites: false,
        }),
      );
      break;
    }
    case "verify":
      await r.rc.verifyIdentity();
      console.info("RC identity and Direct membership verified (read-only)");
      break;
    case "bind": {
      confirm();
      await r.rc.verifyIdentity();
      await r.db.tx(async (q) => {
        const existing = await r.db.binding(q);
        if (existing && existing.mode !== "paused")
          throw new Fault("pause_before_rebind");
        await q.query(
          `INSERT INTO owner_bindings(id,principal,account_id,owner_id,bot_id,chat_id,verified_at) VALUES('owner',$1,$2,$3,$4,$5,now()) ON CONFLICT(id) DO UPDATE SET principal=EXCLUDED.principal,account_id=EXCLUDED.account_id,owner_id=EXCLUDED.owner_id,bot_id=EXCLUDED.bot_id,chat_id=EXCLUDED.chat_id,verified_at=now(),version=owner_bindings.version+1,mode='paused',enabled=true,activated_at=NULL`,
          [
            r.config.OAUTH_ALLOWED_SUBJECT,
            r.config.RC_EXPECTED_ACCOUNT_ID,
            r.config.RC_OWNER_PERSON_ID,
            r.config.RC_BOT_PERSON_ID,
            r.config.RC_ALLOWED_DIRECT_CHAT_ID,
          ],
        );
        await q.query("UPDATE mcp_event_subscriptions SET state='revoked'");
        await q.query(
          "UPDATE messages SET state='invalidated' WHERE state NOT IN('completed','expired')",
        );
        await q.query(
          "UPDATE reply_jobs SET state='cancelled' WHERE state IN('queued','retry_wait')",
        );
        await q.query(
          "UPDATE reply_parts SET state='cancelled' WHERE state IN('queued','retry_wait')",
        );
        await r.db.audit("binding_confirmed", undefined, q);
      });
      console.info("binding verified, saved paused; previous routes revoked");
      break;
    }
    case "pause":
    case "revoke": {
      confirm();
      await r.db.tx(async (q) => {
        await q.query(
          "UPDATE owner_bindings SET mode='paused',test_until=NULL,enabled=CASE WHEN $1 THEN false ELSE enabled END",
          [command === "revoke"],
        );
        await q.query("UPDATE mcp_event_subscriptions SET state='revoked'");
        await q.query(
          "UPDATE event_outbox SET state='suspended' WHERE state IN('pending','retry_wait')",
        );
        await q.query(
          "UPDATE reply_parts SET state='cancelled' WHERE state IN('queued','retry_wait') AND job_id IN(SELECT id FROM reply_jobs WHERE state<>'unknown')",
        );
        await q.query(
          "UPDATE reply_jobs SET state='cancelled' WHERE state IN('queued','retry_wait')",
        );
        await q.query(
          "UPDATE messages SET state='invalidated' WHERE state IN('event_queued','awaiting_reply','reply_queued')",
        );
        await r.db.audit(command, undefined, q);
      });
      console.info(
        "paused; routes revoked, in-flight requests may already have been sent",
      );
      break;
    }
    case "test-window":
    case "activate": {
      confirm();
      if (
        command === "activate" &&
        !process.argv.includes("--phase0-evidence-confirmed")
      )
        throw new Fault("phase0_evidence_required");
      await r.rc.verifyIdentity();
      const seconds = command === "test-window" ? Number(arg ?? 300) : null;
      if (
        seconds !== null &&
        (!Number.isInteger(seconds) || seconds < 30 || seconds > 1800)
      )
        throw new Fault("test_window_30_to_1800_seconds");
      await r.db.tx(async (q) => {
        const b = await r.db.binding(q);
        if (!b?.enabled || !bindingMatches(b, r.config))
          throw new Fault("bind_first");
        await q.query(
          "UPDATE owner_bindings SET mode=$1,test_until=$2,activated_at=now()",
          [
            command === "activate" ? "active" : "test",
            seconds ? new Date(Date.now() + seconds * 1000) : null,
          ],
        );
        await r.db.audit(
          command === "activate"
            ? "operator_phase0_confirmed"
            : "test_window_authorized",
          undefined,
          q,
        );
      });
      console.info(
        command === "activate"
          ? "active by explicit operator confirmation"
          : "test window active; subscribe current dot, then send a fresh nonce",
      );
      break;
    }
    case "rc-subscribe": {
      confirm();
      await r.rc.verifyIdentity();
      const old = await r.db.pool.query(
        "SELECT id FROM rc_subscriptions WHERE state='Active'",
      );
      if (old.rowCount) throw new Fault("existing_rc_subscription");
      const s = await r.rc.createSubscription();
      if (s.status !== "Active" || s.disabledFilters?.length)
        throw new Fault("rc_subscription_not_active");
      await r.db.pool.query(
        "INSERT INTO rc_subscriptions(id,state,expires_at,filters) VALUES($1,$2,$3,$4)",
        [s.id, s.status, s.expirationTime, JSON.stringify(s.eventFilters)],
      );
      await r.db.audit("rc_subscription_created", s.id);
      console.info(
        "RC subscription saved; if DB write fails inspect RC subscriptions before retry",
      );
      break;
    }
    case "rc-renew": {
      confirm();
      const row = (
        await r.db.pool.query(
          "SELECT id FROM rc_subscriptions WHERE state='Active' LIMIT 1",
        )
      ).rows[0];
      if (!row) throw new Fault("no_subscription");
      const s = await r.rc.renew(row.id);
      await r.db.pool.query(
        "UPDATE rc_subscriptions SET state=$2,expires_at=$3 WHERE id=$1",
        [row.id, s.status, s.expirationTime],
      );
      console.info("RC subscription renewal saved");
      break;
    }
    case "rc-unsubscribe": {
      confirm();
      const rows = await r.db.pool.query(
        "SELECT id FROM rc_subscriptions WHERE state='Active'",
      );
      for (const s of rows.rows) {
        await r.rc.deleteSubscription(s.id);
        await r.db.pool.query(
          "UPDATE rc_subscriptions SET state='Deleted' WHERE id=$1",
          [s.id],
        );
      }
      console.info("RC subscriptions deleted");
      break;
    }
    case "subscriptions":
      console.info(
        JSON.stringify({
          rc: (
            await r.db.pool.query(
              "SELECT state,expires_at FROM rc_subscriptions",
            )
          ).rows,
          mcp: (
            await r.db.pool.query(
              "SELECT state,expires_at FROM mcp_event_subscriptions",
            )
          ).rows,
        }),
      );
      break;
    case "reconcile": {
      if (!arg) throw new Fault("job_id_required");
      confirm();
      console.info(JSON.stringify(await r.worker.reconcile(arg)));
      break;
    }
    case "resend-part": {
      confirm();
      const index = Number(flags[0]);
      if (
        !arg ||
        !Number.isInteger(index) ||
        !process.argv.includes("--confirm-duplicate-risk")
      )
        throw new Fault("job_part_and_duplicate_risk_confirmation_required");
      await r.db.tx(async (q) => {
        const b = await r.db.binding(q);
        if (b?.mode !== "paused")
          throw new Fault("pause_before_manual_recovery");
        if (!b || !b.enabled || !bindingMatches(b, r.config))
          throw new Fault("binding_mismatch");
        if (
          !(
            await q.query(
              "SELECT 1 FROM mcp_event_subscriptions WHERE state='active' AND expires_at>now() AND binding_version=$1",
              [b.version],
            )
          ).rowCount
        )
          throw new Fault("resubscribe_before_recovery");
        const valid = (
          await q.query(
            "SELECT 1 FROM reply_jobs j JOIN messages m ON m.id=j.message_id WHERE j.id=$1 AND m.binding_version=$2 AND m.text IS NOT NULL AND m.received_at>now()-($3*interval '1 day')",
            [arg, b.version, r.config.MESSAGE_RETENTION_DAYS],
          )
        ).rowCount;
        if (!valid) throw new Fault("message_unavailable");
        const v = await q.query(
          "UPDATE reply_parts SET state='queued',lease_until=NULL,next_at=now(),error='operator_confirmed_resend' WHERE job_id=$1 AND part_index=$2 AND state IN('delivery_unknown','manual_review') AND text IS NOT NULL RETURNING job_id",
          [arg, index],
        );
        if (!v.rowCount) throw new Fault("no_recoverable_part");
        await q.query("UPDATE reply_jobs SET state='queued' WHERE id=$1", [
          arg,
        ]);
        await q.query(
          "UPDATE messages SET state='reply_queued' WHERE id=(SELECT message_id FROM reply_jobs WHERE id=$1)",
          [arg],
        );
        await r.db.audit("operator_confirmed_duplicate_risk", arg, q);
      });
      console.info(
        "part queued; reauthorize current route and open a test window before sending",
      );
      break;
    }
    case "resume-job": {
      confirm();
      if (!arg || !process.argv.includes("--confirm-recovery"))
        throw new Fault("job_and_recovery_confirmation_required");
      await r.db.tx(async (q) => {
        const b = await r.db.binding(q);
        if (!b || b.mode !== "paused")
          throw new Fault("pause_before_manual_recovery");
        if (
          !(
            await q.query(
              "SELECT 1 FROM mcp_event_subscriptions WHERE state='active' AND expires_at>now() AND binding_version=$1",
              [b.version],
            )
          ).rowCount
        )
          throw new Fault("resubscribe_before_recovery");
        const job = (
          await q.query(
            "SELECT j.id FROM reply_jobs j JOIN messages m ON m.id=j.message_id WHERE j.id=$1 AND j.state='queued' AND m.binding_version=$2 AND m.text IS NOT NULL AND NOT EXISTS(SELECT 1 FROM reply_parts p WHERE p.job_id=j.id AND p.state IN('sending','delivery_unknown','manual_review','cancelled','failed_permanent'))",
            [arg, b.version],
          )
        ).rows[0];
        if (!job) throw new Fault("job_not_resumable");
        await q.query(
          "UPDATE messages SET state='reply_queued' WHERE id=(SELECT message_id FROM reply_jobs WHERE id=$1)",
          [arg],
        );
        await r.db.audit("operator_authorized_recovery_resume", arg, q);
      });
      console.info(
        "remaining known-unsent parts authorized; resubscribe and open a test window",
      );
      break;
    }
    case "cancel-message": {
      confirm();
      if (!arg) throw new Fault("message_ref_required");
      await r.db.tx(async (q) => {
        const sending = await q.query(
          "SELECT 1 FROM reply_parts p JOIN reply_jobs j ON j.id=p.job_id WHERE j.message_id=$1 AND p.state='sending'",
          [arg],
        );
        if (sending.rowCount) throw new Fault("sending_in_flight");
        await q.query("UPDATE messages SET state='cancelled' WHERE id=$1", [
          arg,
        ]);
        await q.query(
          "UPDATE event_outbox SET state='suspended' WHERE message_id=$1 AND state<>'acknowledged'",
          [arg],
        );
        await q.query(
          "UPDATE reply_parts SET state='cancelled' WHERE job_id IN(SELECT id FROM reply_jobs WHERE message_id=$1) AND state IN('queued','retry_wait')",
          [arg],
        );
        await q.query(
          "UPDATE reply_jobs SET state='cancelled' WHERE message_id=$1 AND state NOT IN('sent','unknown')",
          [arg],
        );
        await r.db.audit("operator_cancelled_message", arg, q);
      });
      console.info("message cancelled; unknown receipts retained");
      break;
    }
    case "cleanup":
      confirm();
      await r.worker.cleanup();
      console.info("retention cleanup complete; dedup tombstones retained");
      break;
    case "rotate-data-key": {
      confirm();
      await r.db.tx(async (q) => {
        for (const [table, columns, keys] of [
          ["messages", ["text"], ["id"]],
          ["inbound_events", ["body"], ["id"]],
          [
            "mcp_event_subscriptions",
            ["callback", "secret", "previous_secret"],
            ["id"],
          ],
          ["event_outbox", ["payload"], ["id"]],
          ["reply_parts", ["text"], ["job_id", "part_index"]],
        ] as const) {
          const rows = await q.query(`SELECT * FROM ${table}`);
          for (const row of rows.rows)
            for (const column of columns)
              if (row[column])
                await q.query(
                  `UPDATE ${table} SET ${column}=$1 WHERE ${keys.map((k, i) => `${k}=$${i + 2}`).join(" AND ")}`,
                  [
                    r.vault.encrypt(r.vault.decrypt(row[column])),
                    ...keys.map((k) => row[k]),
                  ],
                );
        }
        await r.db.audit(
          "data_key_rotated",
          hash(r.config.DATA_ENCRYPTION_KEY_ID),
          q,
        );
      });
      console.info(
        "sensitive rows re-encrypted; retain old keys until backups expire",
      );
      break;
    }
    default:
      console.info(
        "bridge migrate | doctor | verify | bind | pause | revoke | test-window [seconds] | activate | rc-subscribe | rc-renew | rc-unsubscribe | subscriptions | reconcile JOB | resend-part JOB PART | cancel-message REF | cleanup | rotate-data-key; mutations require --apply",
      );
  }
} catch (e) {
  console.error(
    e instanceof Fault ? e.code : "operation_failed_no_secrets_logged",
  );
  process.exitCode = 1;
} finally {
  await r.db.close();
}
