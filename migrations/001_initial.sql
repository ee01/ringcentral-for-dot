CREATE TABLE IF NOT EXISTS schema_migrations(version text PRIMARY KEY);
CREATE TABLE owner_bindings (
 id text PRIMARY KEY DEFAULT 'owner' CHECK(id='owner'), principal text UNIQUE NOT NULL,
 account_id text NOT NULL, owner_id text NOT NULL, bot_id text NOT NULL, chat_id text NOT NULL,
 version integer NOT NULL DEFAULT 1, mode text NOT NULL DEFAULT 'paused' CHECK(mode IN('paused','test','active')),
 test_until timestamptz, enabled boolean NOT NULL DEFAULT true, verified_at timestamptz NOT NULL,
 activated_at timestamptz, CHECK(owner_id<>bot_id)
);
CREATE TABLE rc_subscriptions (
 id text PRIMARY KEY, state text NOT NULL, expires_at timestamptz NOT NULL, filters jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), attempt integer NOT NULL DEFAULT 0, next_at timestamptz NOT NULL DEFAULT now(), error text
);
CREATE UNIQUE INDEX one_rc_subscription ON rc_subscriptions((true)) WHERE state='Active';
CREATE TABLE mcp_event_subscriptions (
 id text PRIMARY KEY, principal text NOT NULL, binding_version integer NOT NULL,
 callback text NOT NULL, secret text NOT NULL, previous_secret text, secret_until timestamptz, state text NOT NULL, expires_at timestamptz NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX one_mcp_route ON mcp_event_subscriptions((true)) WHERE state='active';
CREATE TABLE inbound_events (
 id bigserial PRIMARY KEY, uuid text UNIQUE NOT NULL, post_id text, event_type text NOT NULL,
 body text, body_hash text NOT NULL, state text NOT NULL DEFAULT 'received',
 attempt integer NOT NULL DEFAULT 0, next_at timestamptz NOT NULL DEFAULT now(),
 received_at timestamptz NOT NULL DEFAULT now(), error text
);
CREATE TABLE messages (
 id text PRIMARY KEY, seq bigserial UNIQUE, account_id text NOT NULL, chat_id text NOT NULL,
 post_id text NOT NULL, action text NOT NULL DEFAULT 'added', binding_version integer NOT NULL,
 text text, text_hash text NOT NULL, created_at timestamptz NOT NULL, received_at timestamptz NOT NULL DEFAULT now(),
 state text NOT NULL DEFAULT 'accepted', revision integer NOT NULL DEFAULT 1,
 UNIQUE(account_id,chat_id,post_id,action)
);
CREATE TABLE event_outbox (
 id text PRIMARY KEY, message_id text NOT NULL REFERENCES messages(id), subscription_id text NOT NULL REFERENCES mcp_event_subscriptions(id),
 payload text NOT NULL, state text NOT NULL DEFAULT 'pending', attempt integer NOT NULL DEFAULT 0,
 next_at timestamptz NOT NULL DEFAULT now(), lease_until timestamptz, error text,
 UNIQUE(message_id,subscription_id)
);
CREATE TABLE reply_jobs (
 id text PRIMARY KEY, binding_id text NOT NULL REFERENCES owner_bindings(id), operation_key text NOT NULL,
 message_id text UNIQUE NOT NULL REFERENCES messages(id), text_hash text NOT NULL, state text NOT NULL DEFAULT 'queued',
 created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(binding_id,operation_key)
);
CREATE TABLE reply_parts (
 job_id text NOT NULL REFERENCES reply_jobs(id), part_index integer NOT NULL, text text, text_hash text NOT NULL,
 state text NOT NULL DEFAULT 'queued', provider_post_id text UNIQUE, attempt integer NOT NULL DEFAULT 0,
 started_at timestamptz, finished_at timestamptz, next_at timestamptz NOT NULL DEFAULT now(), lease_until timestamptz,
 error text, PRIMARY KEY(job_id,part_index)
);
CREATE TABLE audit_log (
 id bigserial PRIMARY KEY, decision text NOT NULL, correlation_id text, created_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO schema_migrations(version) VALUES('001');
