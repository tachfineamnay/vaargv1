-- FL11: agentic marketing and customer retention (roadmap P09). Campaigns,
-- immutable revisions, human approval, audience snapshots, recipient ledger
-- with durable dispatch leases, suppression, unsubscribe/opt-in tokens and
-- provider delivery events. Forward-only; every table is store-scoped with
-- composite tenant foreign keys, FORCE RLS and least-privilege grants.
--
-- Invariants enforced at the schema level:
-- - Immutable revisions: content, hash and audience policy can never be
--   updated after insert (trigger rejects UPDATE/DELETE).
-- - One logical dispatch per (store, campaign, revision, recipient): UNIQUE.
-- - Consent synchronization: withdrawal of marketing_email immediately
--   suppresses pending recipients (trigger), and dispatch admission locks the
--   permission row so a concurrent withdrawal is ordered before or after an
--   admission, never around it.
-- - Suppression evidence is lawful minimum: email HASH only, no customer FK,
--   so erasure cannot cascade-restore or delete anti-abuse evidence.

-- Least-privilege verified email ingestion: populated ONLY from a verified
-- source (Shopify Customer Account OIDC claim / confirmed double opt-in).
-- Never derived from purchase, login or personalization consent.
ALTER TABLE customers ADD COLUMN email_verified_at timestamptz;

CREATE TABLE campaigns (
  store_id uuid NOT NULL,
  campaign_id uuid NOT NULL DEFAULT gen_random_uuid(),
  name varchar(120) NOT NULL CHECK (length(btrim(name)) > 0),
  objective text NOT NULL CHECK (objective IN
    ('NEWSLETTER','REACTIVATION','NEW_COLLECTION','ACCESSORY_RECOMMENDATION','ANNOUNCEMENT')),
  brief varchar(4000) NOT NULL CHECK (length(btrim(brief)) > 0),
  segment_id uuid NOT NULL,
  language varchar(3) NOT NULL CHECK (language ~ '^[a-z]{2,3}$'),
  market_country char(2) NOT NULL CHECK (market_country ~ '^[A-Z]{2}$'),
  product_gids text[] NOT NULL DEFAULT ARRAY[]::text[]
    CHECK (product_gids <@ ARRAY[]::text[] OR cardinality(product_gids) <= 12),
  frequency_policy jsonb NOT NULL
    CHECK (jsonb_typeof(frequency_policy) = 'object' AND pg_column_size(frequency_policy) <= 2048),
  -- Merchant authorization for INDIVIDUAL draft variations (still requires the
  -- recipient's current personalization consent at generation time).
  individual_variations boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'DRAFT' CHECK (status IN
    ('DRAFT','PREPARING','READY_FOR_REVIEW','APPROVED','SCHEDULED','DISPATCHING','COMPLETED','CANCELLED','FAILED')),
  current_revision integer CHECK (current_revision IS NULL OR current_revision >= 1),
  scheduled_at timestamptz,
  dispatch_started_at timestamptz,
  completed_at timestamptz,
  cancelled_at timestamptz,
  cancellation_reason varchar(300),
  failure_reason text CHECK (failure_reason IS NULL OR failure_reason IN
    ('PRODUCT_CLAIMS_CHANGED','AUDIENCE_STALE','BUDGET_EXCEEDED','RECIPIENT_CEILING_EXCEEDED',
     'EMAIL_PROVIDER_UNAVAILABLE','WORKFLOW_ERROR')),
  idempotency_key varchar(160) NOT NULL,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, campaign_id),
  UNIQUE (store_id, idempotency_key),
  FOREIGN KEY (store_id, segment_id) REFERENCES segment_definitions(store_id, segment_id),
  FOREIGN KEY (store_id, created_by) REFERENCES merchant_users(store_id, merchant_user_id)
    ON DELETE SET NULL (created_by),
  CHECK ((status = 'CANCELLED') = (cancelled_at IS NOT NULL)),
  CHECK (status NOT IN ('CANCELLED','FAILED') OR cancellation_reason IS NOT NULL OR failure_reason IS NOT NULL)
);
CREATE UNIQUE INDEX campaigns_active_name_uidx ON campaigns(store_id, lower(name)) WHERE status <> 'CANCELLED';
CREATE INDEX campaigns_status_idx ON campaigns(store_id, status, scheduled_at);

-- Immutable revision of brief content + audience policy. The bound segment
-- revision is fixed at preparation; membership freshness is re-verified at
-- approval, scheduling and dispatch.
CREATE TABLE campaign_revisions (
  store_id uuid NOT NULL,
  campaign_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision >= 1),
  segment_id uuid NOT NULL,
  content jsonb NOT NULL
    CHECK (jsonb_typeof(content) = 'object' AND pg_column_size(content) <= 131072),
  content_hash char(64) NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  draft_engine varchar(40) NOT NULL CHECK (draft_engine IN ('manual','synthetic-fixture-v1','marketing-agent')),
  segment_revision integer NOT NULL CHECK (segment_revision >= 1),
  audience_policy jsonb NOT NULL
    CHECK (jsonb_typeof(audience_policy) = 'object' AND pg_column_size(audience_policy) <= 2048),
  max_recipients integer NOT NULL CHECK (max_recipients BETWEEN 1 AND 200000),
  cost_ceiling_amount numeric(20,6) NOT NULL CHECK (cost_ceiling_amount >= 0),
  cost_ceiling_currency char(3) NOT NULL CHECK (cost_ceiling_currency ~ '^[A-Z]{3}$'),
  variations jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(variations) = 'array' AND pg_column_size(variations) <= 16777216),
  product_claims jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(product_claims) = 'array' AND pg_column_size(product_claims) <= 32768),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, campaign_id, revision),
  FOREIGN KEY (store_id, campaign_id) REFERENCES campaigns(store_id, campaign_id) ON DELETE CASCADE,
  FOREIGN KEY (store_id, segment_id, segment_revision)
    REFERENCES segment_revisions(store_id, segment_id, revision) ON DELETE RESTRICT
    DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (store_id, created_by) REFERENCES merchant_users(store_id, merchant_user_id)
    ON DELETE SET NULL (created_by)
);
CREATE INDEX campaign_revisions_created_idx ON campaign_revisions(store_id, campaign_id, created_at DESC);

-- Revisions and their binding are append-only.
CREATE FUNCTION fl11_revisions_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'CAMPAIGN_REVISION_IMMUTABLE';
END $$;
CREATE TRIGGER campaign_revisions_immutable BEFORE UPDATE OR DELETE ON campaign_revisions
  FOR EACH ROW EXECUTE FUNCTION fl11_revisions_append_only();

-- Human approval bound to the exact revision. One approval per revision.
CREATE TABLE campaign_approvals (
  store_id uuid NOT NULL,
  campaign_id uuid NOT NULL,
  revision integer NOT NULL,
  content_hash char(64) NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  audience_policy_hash char(64) NOT NULL CHECK (audience_policy_hash ~ '^[0-9a-f]{64}$'),
  max_recipients integer NOT NULL CHECK (max_recipients >= 1),
  cost_ceiling_amount numeric(20,6) NOT NULL CHECK (cost_ceiling_amount >= 0),
  cost_ceiling_currency char(3) NOT NULL CHECK (cost_ceiling_currency ~ '^[A-Z]{3}$'),
  schedule_at timestamptz,
  approval_signature char(64) NOT NULL CHECK (approval_signature ~ '^[0-9a-f]{64}$'),
  approved_by uuid NOT NULL,
  approved_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, campaign_id, revision),
  FOREIGN KEY (store_id, campaign_id, revision) REFERENCES campaign_revisions(store_id, campaign_id, revision) ON DELETE CASCADE,
  FOREIGN KEY (store_id, approved_by) REFERENCES merchant_users(store_id, merchant_user_id),
  CHECK (max_recipients >= 1)
);
CREATE TRIGGER campaign_approvals_immutable BEFORE UPDATE OR DELETE ON campaign_approvals
  FOR EACH ROW EXECUTE FUNCTION fl11_revisions_append_only();

-- Bounded audience snapshot per revision (counts + exclusions; recipients are
-- materialized into campaign_recipients at approval).
CREATE TABLE campaign_audience_snapshots (
  store_id uuid NOT NULL,
  snapshot_id uuid NOT NULL DEFAULT gen_random_uuid(),
  campaign_id uuid NOT NULL,
  revision integer NOT NULL,
  segment_id uuid NOT NULL,
  segment_revision integer NOT NULL,
  as_of timestamptz NOT NULL,
  member_count integer NOT NULL CHECK (member_count >= 0),
  eligible_count integer NOT NULL CHECK (eligible_count >= 0),
  exclusions jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(exclusions) = 'object' AND pg_column_size(exclusions) <= 4096),
  bound_recipients integer NOT NULL DEFAULT 0 CHECK (bound_recipients >= 0),
  binding_capped boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, snapshot_id),
  UNIQUE (store_id, campaign_id, revision, snapshot_id),
  FOREIGN KEY (store_id, campaign_id, revision) REFERENCES campaign_revisions(store_id, campaign_id, revision) ON DELETE CASCADE,
  FOREIGN KEY (store_id, segment_id) REFERENCES segment_definitions(store_id, segment_id)
);
CREATE INDEX campaign_audience_snapshots_campaign_idx ON campaign_audience_snapshots(store_id, campaign_id, revision, created_at DESC);

-- Draft variations (named FK target used by the ledger; content also kept in
-- the revision jsonb for the immutable record).
CREATE TABLE campaign_draft_variations (
  store_id uuid NOT NULL,
  variation_id uuid NOT NULL DEFAULT gen_random_uuid(),
  campaign_id uuid NOT NULL,
  revision integer NOT NULL,
  scope text NOT NULL CHECK (scope IN ('BASELINE','PROFILE','INDIVIDUAL')),
  profile_key varchar(120),
  customer_id uuid,
  subject varchar(200) NOT NULL CHECK (length(btrim(subject)) > 0),
  content jsonb NOT NULL
    CHECK (jsonb_typeof(content) = 'object' AND pg_column_size(content) <= 65536),
  content_hash char(64) NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (store_id, variation_id),
  UNIQUE (store_id, campaign_id, revision, variation_id),
  FOREIGN KEY (store_id, campaign_id, revision) REFERENCES campaign_revisions(store_id, campaign_id, revision) ON DELETE CASCADE,
  FOREIGN KEY (store_id, customer_id) REFERENCES customers(store_id, customer_id) ON DELETE CASCADE,
  CHECK ((scope = 'INDIVIDUAL') = (customer_id IS NOT NULL))
);
CREATE INDEX campaign_draft_variations_customer_idx ON campaign_draft_variations(store_id, customer_id)
  WHERE scope = 'INDIVIDUAL';

-- Recipient ledger: one logical dispatch per (store, campaign, revision,
-- recipient). States: PENDING, EXECUTING, ACCEPTED, DELIVERED, SUPPRESSED,
-- FAILED, UNKNOWN, RECONCILIATION_REQUIRED. Email is stored server-side only:
-- hash for matching/suppression + AES-GCM ciphertext for the transport, both
-- removed at erasure; there is no plaintext email column.
CREATE TABLE campaign_recipients (
  store_id uuid NOT NULL,
  campaign_id uuid NOT NULL,
  revision integer NOT NULL,
  customer_id uuid NOT NULL,
  variation_id uuid,
  state text NOT NULL DEFAULT 'PENDING' CHECK (state IN
    ('PENDING','EXECUTING','ACCEPTED','DELIVERED','SUPPRESSED','FAILED','UNKNOWN','RECONCILIATION_REQUIRED')),
  suppression_reason text CHECK (suppression_reason IS NULL OR suppression_reason IN
    ('NO_OPT_IN','OPT_IN_WITHDRAWN','ERASED','SUPPRESSED_LIST','HARD_BOUNCE','COMPLAINT',
     'FREQUENCY_LIMIT','NO_USABLE_EMAIL','PRODUCT_CLAIMS_CHANGED','CAMPAIGN_CANCELLED',
     'RECIPIENT_CEILING','BUDGET_CEILING','SEND_WINDOW')),
  email_hash char(64) NOT NULL CHECK (email_hash ~ '^[0-9a-f]{64}$'),
  email_ciphertext bytea,
  email_nonce bytea CHECK (email_nonce IS NULL OR octet_length(email_nonce) = 12),
  email_tag bytea CHECK (email_tag IS NULL OR octet_length(email_tag) = 16),
  email_key_version text CHECK (email_key_version IS NULL OR email_key_version ~ '^[A-Za-z0-9_-]{1,64}$'),
  provider_idempotency_key varchar(256) NOT NULL,
  provider_message_id varchar(200),
  provider_idempotency_until timestamptz,
  dispatch_attempts integer NOT NULL DEFAULT 0 CHECK (dispatch_attempts >= 0),
  dispatch_holder uuid,
  dispatch_fence bigint,
  lease_expires_at timestamptz,
  sent_at timestamptz,
  accepted_at timestamptz,
  delivered_at timestamptz,
  last_state_at timestamptz NOT NULL DEFAULT now(),
  last_error_code varchar(120),
  bound_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, campaign_id, revision, customer_id),
  UNIQUE (store_id, campaign_id, revision, provider_idempotency_key),
  FOREIGN KEY (store_id, campaign_id, revision) REFERENCES campaign_revisions(store_id, campaign_id, revision) ON DELETE CASCADE,
  FOREIGN KEY (store_id, customer_id) REFERENCES customers(store_id, customer_id) ON DELETE CASCADE,
  FOREIGN KEY (store_id, variation_id) REFERENCES campaign_draft_variations(store_id, variation_id) ON DELETE SET NULL,
  CHECK ((state IN ('SUPPRESSED','FAILED')) = (suppression_reason IS NOT NULL)),
  CHECK ((email_ciphertext IS NULL) = (email_nonce IS NULL AND email_tag IS NULL AND email_key_version IS NULL))
);
CREATE INDEX campaign_recipients_state_idx ON campaign_recipients(store_id, campaign_id, revision, state);
CREATE INDEX campaign_recipients_customer_idx ON campaign_recipients(store_id, customer_id, sent_at);
CREATE INDEX campaign_recipients_lease_idx ON campaign_recipients(store_id, state, lease_expires_at)
  WHERE state = 'EXECUTING';
CREATE INDEX campaign_recipients_email_idx ON campaign_recipients(store_id, email_hash);

-- Suppression list: lawful minimum evidence (email hash), NOT FK-linked to
-- customers so erasure can neither cascade-delete it nor resurrect it.
CREATE TABLE campaign_suppressions (
  store_id uuid NOT NULL,
  email_hash char(64) NOT NULL CHECK (email_hash ~ '^[0-9a-f]{64}$'),
  reason text NOT NULL CHECK (reason IN
    ('HARD_BOUNCE','COMPLAINT','UNSUBSCRIBE','MERCHANT','ERASURE','BOUNCE_SOFT_REPEATED')),
  source text NOT NULL CHECK (source IN ('UNSUBSCRIBE','WEBHOOK','MERCHANT','ERASURE','SYSTEM')),
  note varchar(300),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, email_hash)
);

-- Unsubscribe tokens: opaque, store+customer scoped, hashed at rest. GET never
-- unsubscribes; POST with a valid token does (single scope, bounded lifetime).
CREATE TABLE unsubscribe_tokens (
  store_id uuid NOT NULL,
  token_hash char(64) NOT NULL CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  customer_id uuid NOT NULL,
  scope text NOT NULL DEFAULT 'marketing_email_unsubscribe_v1',
  issued_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  PRIMARY KEY (store_id, token_hash),
  FOREIGN KEY (store_id, customer_id) REFERENCES customers(store_id, customer_id) ON DELETE CASCADE,
  CHECK (expires_at > issued_at AND expires_at <= issued_at + interval '180 days')
);

-- Newsletter double opt-in: explicit signup issues a confirmation token; the
-- email is usable for marketing only after confirmation (or a verified
-- provider identity). Confirmation is delivered by the operator's
-- transactional channel, never by marketing email.
CREATE TABLE marketing_optin_tokens (
  store_id uuid NOT NULL,
  token_hash char(64) NOT NULL CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  customer_id uuid NOT NULL,
  email_hash char(64) NOT NULL CHECK (email_hash ~ '^[0-9a-f]{64}$'),
  issued_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  confirmed_at timestamptz,
  PRIMARY KEY (store_id, token_hash),
  FOREIGN KEY (store_id, customer_id) REFERENCES customers(store_id, customer_id) ON DELETE CASCADE,
  CHECK (expires_at > issued_at AND expires_at <= issued_at + interval '14 days')
);

-- Provider delivery events: persisted minimized BEFORE acknowledgement,
-- deduplicated per svix message id, reconciled out-of-order.
CREATE TABLE email_provider_events (
  store_id uuid NOT NULL,
  event_id uuid NOT NULL DEFAULT gen_random_uuid(),
  provider varchar(20) NOT NULL CHECK (provider IN ('resend','simulated')),
  svix_id varchar(200) NOT NULL,
  event_type text NOT NULL CHECK (event_type IN
    ('email.sent','email.delivered','email.delivery_delayed','email.bounced','email.complained','email.failed')),
  provider_message_id varchar(200) NOT NULL,
  email_hash char(64),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (pg_column_size(payload) <= 16384),
  ingest_status text NOT NULL DEFAULT 'PENDING' CHECK (ingest_status IN
    ('PENDING','PROCESSED','UNMATCHED','DUPLICATE')),
  matched_campaign_id uuid,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  PRIMARY KEY (store_id, event_id),
  UNIQUE (store_id, provider, svix_id)
);
CREATE INDEX email_provider_events_message_idx ON email_provider_events(store_id, provider, provider_message_id, received_at DESC);

-- Marketing permissions changes immediately invalidate pending sends
-- (durable consent synchronization; dispatch admission additionally locks the
-- permission row). Personalization withdrawal must not touch campaigns.
CREATE FUNCTION fl11_permission_withdrawal() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_store uuid;
  v_customer uuid;
  v_withdrawn boolean;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_store := OLD.store_id;
    v_customer := OLD.customer_id;
    v_withdrawn := (OLD.purpose = 'marketing_email' AND OLD.granted);
  ELSE
    v_store := NEW.store_id;
    v_customer := NEW.customer_id;
    v_withdrawn := (OLD.purpose = 'marketing_email' AND OLD.granted AND NOT NEW.granted);
  END IF;
  IF v_withdrawn THEN
    UPDATE campaign_recipients SET state = 'SUPPRESSED', suppression_reason = 'OPT_IN_WITHDRAWN',
           last_state_at = now(), last_error_code = NULL
     WHERE store_id = v_store AND customer_id = v_customer AND state = 'PENDING';
    UPDATE campaign_draft_variations SET content = '{}'::jsonb, content_hash = repeat('0', 64)
     WHERE store_id = v_store AND customer_id = v_customer AND scope = 'INDIVIDUAL';
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER marketing_permissions_withdrawal AFTER UPDATE OR DELETE ON marketing_permissions
  FOR EACH ROW EXECUTE FUNCTION fl11_permission_withdrawal();

-- Hard bounces and complaints create suppression evidence via the events
-- processor (application layer); this index accelerates the block checks.
CREATE INDEX campaign_suppressions_created_idx ON campaign_suppressions(store_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- RLS and grants
-- ---------------------------------------------------------------------------
ALTER TABLE campaigns ENABLE ROW LEVEL SECURITY;
ALTER TABLE campaigns FORCE ROW LEVEL SECURITY;
ALTER TABLE campaign_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE campaign_revisions FORCE ROW LEVEL SECURITY;
ALTER TABLE campaign_approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE campaign_approvals FORCE ROW LEVEL SECURITY;
ALTER TABLE campaign_audience_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE campaign_audience_snapshots FORCE ROW LEVEL SECURITY;
ALTER TABLE campaign_recipients ENABLE ROW LEVEL SECURITY;
ALTER TABLE campaign_recipients FORCE ROW LEVEL SECURITY;
ALTER TABLE campaign_draft_variations ENABLE ROW LEVEL SECURITY;
ALTER TABLE campaign_draft_variations FORCE ROW LEVEL SECURITY;
ALTER TABLE campaign_suppressions ENABLE ROW LEVEL SECURITY;
ALTER TABLE campaign_suppressions FORCE ROW LEVEL SECURITY;
ALTER TABLE unsubscribe_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE unsubscribe_tokens FORCE ROW LEVEL SECURITY;
ALTER TABLE marketing_optin_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE marketing_optin_tokens FORCE ROW LEVEL SECURITY;
ALTER TABLE email_provider_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE email_provider_events FORCE ROW LEVEL SECURITY;

CREATE POLICY campaigns_all ON campaigns
  USING (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid)
  WITH CHECK (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid);
CREATE POLICY campaign_revisions_all ON campaign_revisions
  USING (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid)
  WITH CHECK (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid);
CREATE POLICY campaign_approvals_all ON campaign_approvals
  USING (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid)
  WITH CHECK (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid);
CREATE POLICY campaign_audience_snapshots_all ON campaign_audience_snapshots
  USING (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid)
  WITH CHECK (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid);
CREATE POLICY campaign_recipients_all ON campaign_recipients
  USING (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid)
  WITH CHECK (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid);
CREATE POLICY campaign_draft_variations_all ON campaign_draft_variations
  USING (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid)
  WITH CHECK (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid);
CREATE POLICY campaign_suppressions_all ON campaign_suppressions
  USING (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid)
  WITH CHECK (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid);
CREATE POLICY unsubscribe_tokens_all ON unsubscribe_tokens
  USING (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid)
  WITH CHECK (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid);
CREATE POLICY marketing_optin_tokens_all ON marketing_optin_tokens
  USING (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid)
  WITH CHECK (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid);
CREATE POLICY email_provider_events_all ON email_provider_events
  USING (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid)
  WITH CHECK (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON campaigns, campaign_revisions, campaign_approvals,
  campaign_audience_snapshots, campaign_recipients, campaign_draft_variations,
  campaign_suppressions, unsubscribe_tokens, marketing_optin_tokens, email_provider_events
  TO vaarg_app;
