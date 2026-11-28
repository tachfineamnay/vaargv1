-- FL09: customer identity (Shopify Customer Account OIDC), CDP projections,
-- persistent memory and privacy propagation. Forward-only; every table is
-- store-scoped with composite tenant foreign keys and FORCE RLS.

-- ---------------------------------------------------------------------------
-- Identity extensions
-- ---------------------------------------------------------------------------
ALTER TABLE customers ADD COLUMN erased_at timestamptz;
ALTER TABLE customers ADD CONSTRAINT customers_external_id_shape
  CHECK (external_id IS NULL OR external_id ~ '^gid://shopify/Customer/[0-9]{1,20}$');
ALTER TABLE customer_identities ADD COLUMN verified_at timestamptz;
ALTER TABLE customer_identities ADD COLUMN last_login_at timestamptz;
ALTER TABLE customer_identities ADD CONSTRAINT customer_identities_issuer_shape
  CHECK (issuer ~ '^https://[a-z0-9.-]+/');

-- Pending Authorization Code + PKCE flows. Only hashes of state/nonce are kept;
-- the PKCE verifier is AES-256-GCM encrypted by the application.
CREATE TABLE customer_account_auth_flows (
  store_id uuid NOT NULL,
  flow_id uuid NOT NULL DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL,
  state_hash char(64) NOT NULL CHECK (state_hash ~ '^[0-9a-f]{64}$'),
  nonce_hash char(64) NOT NULL CHECK (nonce_hash ~ '^[0-9a-f]{64}$'),
  verifier_ciphertext bytea NOT NULL,
  verifier_nonce bytea NOT NULL CHECK (octet_length(verifier_nonce) = 12),
  verifier_tag bytea NOT NULL CHECK (octet_length(verifier_tag) = 16),
  key_version text NOT NULL CHECK (key_version ~ '^[A-Za-z0-9_-]{1,64}$'),
  issuer text NOT NULL,
  return_path text NOT NULL CHECK (return_path ~ '^/[A-Za-z0-9/_-]{0,200}$'),
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','CONSUMED','FAILED','EXPIRED')),
  failure_code text CHECK (failure_code IS NULL OR length(failure_code) <= 80),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  PRIMARY KEY (store_id, flow_id),
  UNIQUE (store_id, state_hash),
  FOREIGN KEY (store_id, session_id) REFERENCES visitor_sessions(store_id, session_id) ON DELETE CASCADE,
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '15 minutes')
);
CREATE INDEX customer_account_auth_flows_expiry_idx ON customer_account_auth_flows(store_id, expires_at);

-- Server-side customer account token vault (never exposed to the browser).
CREATE TABLE customer_account_sessions (
  store_id uuid NOT NULL,
  account_session_id uuid NOT NULL DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  issuer text NOT NULL,
  subject varchar(200) NOT NULL,
  access_ciphertext bytea NOT NULL,
  access_nonce bytea NOT NULL CHECK (octet_length(access_nonce) = 12),
  access_tag bytea NOT NULL CHECK (octet_length(access_tag) = 16),
  refresh_ciphertext bytea,
  refresh_nonce bytea,
  refresh_tag bytea,
  id_token_ciphertext bytea NOT NULL,
  id_token_nonce bytea NOT NULL CHECK (octet_length(id_token_nonce) = 12),
  id_token_tag bytea NOT NULL CHECK (octet_length(id_token_tag) = 16),
  key_version text NOT NULL CHECK (key_version ~ '^[A-Za-z0-9_-]{1,64}$'),
  granted_scopes text NOT NULL DEFAULT '',
  access_expires_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','REVOKED','EXPIRED','REAUTH_REQUIRED')),
  token_version integer NOT NULL DEFAULT 1 CHECK (token_version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  PRIMARY KEY (store_id, account_session_id),
  FOREIGN KEY (store_id, session_id) REFERENCES visitor_sessions(store_id, session_id) ON DELETE CASCADE,
  FOREIGN KEY (store_id, customer_id) REFERENCES customers(store_id, customer_id) ON DELETE CASCADE,
  CHECK ((refresh_ciphertext IS NULL AND refresh_nonce IS NULL AND refresh_tag IS NULL) OR
         (refresh_ciphertext IS NOT NULL AND octet_length(refresh_nonce) = 12 AND octet_length(refresh_tag) = 16))
);
CREATE UNIQUE INDEX customer_account_sessions_one_active ON customer_account_sessions(store_id, session_id)
  WHERE status = 'ACTIVE';
CREATE INDEX customer_account_sessions_customer_idx ON customer_account_sessions(store_id, customer_id, status);

-- ---------------------------------------------------------------------------
-- CDP projections (Shopify is the transaction authority)
-- ---------------------------------------------------------------------------
CREATE TABLE customer_profiles (
  store_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  shopify_customer_gid text NOT NULL CHECK (shopify_customer_gid ~ '^gid://shopify/Customer/[0-9]{1,20}$'),
  locale text CHECK (locale IS NULL OR locale ~ '^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})?$'),
  provider_state text CHECK (provider_state IS NULL OR length(provider_state) <= 32),
  provider_updated_at timestamptz,
  memory_version bigint NOT NULL DEFAULT 0 CHECK (memory_version >= 0),
  profile_version bigint NOT NULL DEFAULT 1 CHECK (profile_version >= 1),
  first_verified_at timestamptz,
  last_seen_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, customer_id),
  UNIQUE (store_id, shopify_customer_gid),
  FOREIGN KEY (store_id, customer_id) REFERENCES customers(store_id, customer_id) ON DELETE CASCADE
);

CREATE TABLE customer_orders (
  store_id uuid NOT NULL,
  order_id uuid NOT NULL DEFAULT gen_random_uuid(),
  shopify_order_gid text NOT NULL CHECK (shopify_order_gid ~ '^gid://shopify/Order/[0-9]{1,20}$'),
  -- Provider-stated customer; association to an internal customer requires a
  -- verified identity bound to the same stable Shopify customer id.
  shopify_customer_gid text CHECK (shopify_customer_gid IS NULL OR shopify_customer_gid ~ '^gid://shopify/Customer/[0-9]{1,20}$'),
  customer_id uuid,
  name varchar(64) NOT NULL,
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  total_amount numeric(20,6) NOT NULL CHECK (total_amount >= 0),
  subtotal_amount numeric(20,6) CHECK (subtotal_amount IS NULL OR subtotal_amount >= 0),
  total_refunded_amount numeric(20,6) NOT NULL DEFAULT 0 CHECK (total_refunded_amount >= 0),
  financial_status varchar(64),
  fulfillment_status varchar(64) NOT NULL,
  return_status varchar(64),
  cancelled_at timestamptz,
  cancel_reason varchar(64),
  processed_at timestamptz NOT NULL,
  provider_created_at timestamptz NOT NULL,
  provider_updated_at timestamptz NOT NULL,
  fulfillments jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(fulfillments) = 'array' AND pg_column_size(fulfillments) <= 32768),
  test boolean NOT NULL DEFAULT false,
  source text NOT NULL CHECK (source IN ('ADMIN_API','HISTORY_SYNC')),
  redacted_at timestamptz,
  synced_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, order_id),
  UNIQUE (store_id, shopify_order_gid),
  FOREIGN KEY (store_id, customer_id) REFERENCES customers(store_id, customer_id) ON DELETE SET NULL (customer_id),
  CHECK (customer_id IS NULL OR shopify_customer_gid IS NOT NULL)
);
CREATE INDEX customer_orders_customer_idx ON customer_orders(store_id, customer_id, processed_at DESC);
CREATE INDEX customer_orders_provider_customer_idx ON customer_orders(store_id, shopify_customer_gid);

CREATE TABLE customer_order_items (
  store_id uuid NOT NULL,
  line_item_gid text NOT NULL CHECK (line_item_gid ~ '^gid://shopify/LineItem/[0-9]{1,20}$'),
  order_id uuid NOT NULL,
  product_gid text CHECK (product_gid IS NULL OR product_gid ~ '^gid://shopify/Product/[0-9]{1,20}$'),
  variant_gid text CHECK (variant_gid IS NULL OR variant_gid ~ '^gid://shopify/ProductVariant/[0-9]{1,20}$'),
  title varchar(300) NOT NULL,
  variant_title varchar(300),
  sku varchar(255),
  quantity integer NOT NULL CHECK (quantity >= 0),
  refundable_quantity integer CHECK (refundable_quantity IS NULL OR refundable_quantity >= 0),
  unit_amount numeric(20,6) NOT NULL CHECK (unit_amount >= 0),
  total_amount numeric(20,6) NOT NULL CHECK (total_amount >= 0),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  PRIMARY KEY (store_id, line_item_gid),
  FOREIGN KEY (store_id, order_id) REFERENCES customer_orders(store_id, order_id) ON DELETE CASCADE
);
CREATE INDEX customer_order_items_order_idx ON customer_order_items(store_id, order_id);

CREATE TABLE customer_order_refunds (
  store_id uuid NOT NULL,
  refund_gid text NOT NULL CHECK (refund_gid ~ '^gid://shopify/Refund/[0-9]{1,20}$'),
  order_id uuid NOT NULL,
  amount numeric(20,6) NOT NULL CHECK (amount >= 0),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  provider_created_at timestamptz NOT NULL,
  PRIMARY KEY (store_id, refund_gid),
  FOREIGN KEY (store_id, order_id) REFERENCES customer_orders(store_id, order_id) ON DELETE CASCADE
);
CREATE INDEX customer_order_refunds_order_idx ON customer_order_refunds(store_id, order_id);

CREATE TABLE customer_order_returns (
  store_id uuid NOT NULL,
  return_gid text NOT NULL CHECK (return_gid ~ '^gid://shopify/Return/[0-9]{1,20}$'),
  order_id uuid NOT NULL,
  name varchar(64),
  status varchar(64) NOT NULL,
  PRIMARY KEY (store_id, return_gid),
  FOREIGN KEY (store_id, order_id) REFERENCES customer_orders(store_id, order_id) ON DELETE CASCADE
);

CREATE TABLE customer_order_transactions (
  store_id uuid NOT NULL,
  transaction_gid text NOT NULL CHECK (transaction_gid ~ '^gid://shopify/OrderTransaction/[0-9]{1,20}$'),
  order_id uuid NOT NULL,
  kind varchar(32) NOT NULL,
  status varchar(32) NOT NULL,
  amount numeric(20,6) NOT NULL CHECK (amount >= 0),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  processed_at timestamptz,
  PRIMARY KEY (store_id, transaction_gid),
  FOREIGN KEY (store_id, order_id) REFERENCES customer_orders(store_id, order_id) ON DELETE CASCADE
);

-- Deterministic per-currency metrics; never aggregated across currencies.
CREATE TABLE customer_metrics (
  store_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  order_count integer NOT NULL CHECK (order_count >= 0),
  gross_amount numeric(20,6) NOT NULL CHECK (gross_amount >= 0),
  refunded_amount numeric(20,6) NOT NULL CHECK (refunded_amount >= 0),
  net_amount numeric(20,6) NOT NULL CHECK (net_amount >= 0),
  first_order_at timestamptz,
  last_order_at timestamptz,
  recency_days integer CHECK (recency_days IS NULL OR recency_days >= 0),
  recency_score smallint NOT NULL CHECK (recency_score BETWEEN 1 AND 5),
  frequency_score smallint NOT NULL CHECK (frequency_score BETWEEN 1 AND 5),
  monetary_score smallint NOT NULL CHECK (monetary_score BETWEEN 1 AND 5),
  model text NOT NULL,
  coverage_window_start timestamptz,
  computed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, customer_id, currency),
  FOREIGN KEY (store_id, customer_id) REFERENCES customers(store_id, customer_id) ON DELETE CASCADE,
  CHECK (net_amount = gross_amount - refunded_amount)
);

CREATE TABLE customer_sync_status (
  store_id uuid NOT NULL,
  sync_key text NOT NULL CHECK (sync_key ~ '^[a-z_]{1,40}$'),
  status text NOT NULL CHECK (status IN ('NOT_CONFIGURED','LIMITED_SCOPE','RUNNING','PARTIAL','COMPLETED','FAILED')),
  window_days integer CHECK (window_days IS NULL OR window_days > 0),
  read_all_orders boolean NOT NULL DEFAULT false,
  granted_scopes text NOT NULL DEFAULT '',
  coverage_start timestamptz,
  coverage_end timestamptz,
  cursor text CHECK (cursor IS NULL OR length(cursor) <= 500),
  pages_processed integer NOT NULL DEFAULT 0 CHECK (pages_processed >= 0),
  orders_projected integer NOT NULL DEFAULT 0 CHECK (orders_projected >= 0),
  last_error_code text CHECK (last_error_code IS NULL OR length(last_error_code) <= 120),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  synced_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, sync_key)
);

CREATE TABLE customer_timeline (
  store_id uuid NOT NULL,
  event_id uuid NOT NULL DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('ACCOUNT_LINKED','ORDER_PLACED','ORDER_UPDATED','ORDER_CANCELLED','ORDER_REFUNDED',
    'PREFERENCE_DECLARED','MEMORY_CORRECTED','MEMORY_DELETED','CONSENT_CHANGED','PRIVACY_REQUESTED','DATA_EXPORTED')),
  ref text CHECK (ref IS NULL OR length(ref) <= 200),
  dedupe_key text NOT NULL CHECK (length(dedupe_key) BETWEEN 1 AND 300),
  occurred_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, event_id),
  UNIQUE (store_id, dedupe_key),
  FOREIGN KEY (store_id, customer_id) REFERENCES customers(store_id, customer_id) ON DELETE CASCADE
);
CREATE INDEX customer_timeline_customer_idx ON customer_timeline(store_id, customer_id, occurred_at DESC);

-- ---------------------------------------------------------------------------
-- Persistent memory (PostgreSQL authoritative)
-- ---------------------------------------------------------------------------
CREATE TABLE customer_memory_candidates (
  store_id uuid NOT NULL,
  candidate_id uuid NOT NULL DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL,
  source_kind text NOT NULL CHECK (source_kind IN ('ACCOUNT_FORM','CONVERSATION','AGENT_PROPOSAL','ORDER','CORRECTION')),
  proposal_hash char(64) NOT NULL CHECK (proposal_hash ~ '^[0-9a-f]{64}$'),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object' AND pg_column_size(payload) <= 4096),
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','ACCEPTED','REJECTED')),
  rejection_reason text CHECK (rejection_reason IS NULL OR length(rejection_reason) <= 120),
  receipt_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  PRIMARY KEY (store_id, candidate_id),
  UNIQUE (store_id, customer_id, proposal_hash),
  FOREIGN KEY (store_id, customer_id) REFERENCES customers(store_id, customer_id) ON DELETE CASCADE
);
CREATE INDEX customer_memory_candidates_pending_idx ON customer_memory_candidates(store_id, customer_id, created_at)
  WHERE status = 'PENDING';

CREATE TABLE customer_memory_records (
  store_id uuid NOT NULL,
  memory_id uuid NOT NULL DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL,
  memory_key varchar(64) NOT NULL CHECK (memory_key ~ '^[a-z][a-z0-9_]{1,63}$'),
  value varchar(160) NOT NULL CHECK (length(btrim(value)) > 0),
  scope text NOT NULL CHECK (scope IN ('PREFERENCE','AVERSION','SIZE','BUDGET','STYLE','OCCASION','PURCHASE_PATTERN')),
  subject text NOT NULL CHECK (subject IN ('SELF','GIFT','UNKNOWN')),
  polarity text NOT NULL CHECK (polarity IN ('POSITIVE','NEGATIVE','NEUTRAL')),
  provenance text NOT NULL CHECK (provenance IN ('DECLARED','OBSERVED','INFERRED','TRANSACTION')),
  confidence numeric(4,3) NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  purpose text NOT NULL CHECK (purpose IN ('PERSONALIZATION','SERVICE')),
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','SUPERSEDED','REJECTED','DELETED','EXPIRED')),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  supersedes_memory_id uuid,
  superseded_by_memory_id uuid,
  candidate_id uuid,
  observed_at timestamptz NOT NULL,
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  status_changed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, memory_id),
  FOREIGN KEY (store_id, customer_id) REFERENCES customers(store_id, customer_id) ON DELETE CASCADE,
  FOREIGN KEY (store_id, supersedes_memory_id) REFERENCES customer_memory_records(store_id, memory_id) ON DELETE SET NULL (supersedes_memory_id),
  CHECK (scope <> 'BUDGET' OR (expires_at IS NOT NULL AND expires_at <= observed_at + interval '31 days')),
  CHECK (scope <> 'AVERSION' OR polarity = 'NEGATIVE')
);
CREATE INDEX customer_memory_records_active_idx ON customer_memory_records(store_id, customer_id, memory_key, subject)
  WHERE status = 'ACTIVE';

CREATE TABLE customer_memory_evidence (
  store_id uuid NOT NULL,
  evidence_id uuid NOT NULL DEFAULT gen_random_uuid(),
  memory_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('ACCOUNT_FORM','CONVERSATION','AGENT_PROPOSAL','ORDER','CORRECTION')),
  ref varchar(200) NOT NULL,
  excerpt varchar(300),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, evidence_id),
  FOREIGN KEY (store_id, memory_id) REFERENCES customer_memory_records(store_id, memory_id) ON DELETE CASCADE
);
CREATE INDEX customer_memory_evidence_memory_idx ON customer_memory_evidence(store_id, memory_id);

-- Effective preference projection rebuilt deterministically by consolidation.
CREATE TABLE customer_preferences (
  store_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  memory_key varchar(64) NOT NULL,
  subject text NOT NULL CHECK (subject IN ('SELF','GIFT','UNKNOWN')),
  value varchar(160) NOT NULL,
  polarity text NOT NULL CHECK (polarity IN ('POSITIVE','NEGATIVE','NEUTRAL')),
  provenance text NOT NULL CHECK (provenance IN ('DECLARED','OBSERVED','INFERRED','TRANSACTION')),
  scope text NOT NULL,
  memory_id uuid NOT NULL,
  memory_version bigint NOT NULL,
  expires_at timestamptz,
  PRIMARY KEY (store_id, customer_id, memory_key, subject, value),
  FOREIGN KEY (store_id, customer_id) REFERENCES customers(store_id, customer_id) ON DELETE CASCADE,
  FOREIGN KEY (store_id, memory_id) REFERENCES customer_memory_records(store_id, memory_id) ON DELETE CASCADE
);

-- Durable consolidation receipts (Hatchet idempotency + audit).
CREATE TABLE customer_memory_consolidations (
  store_id uuid NOT NULL,
  receipt_id uuid NOT NULL DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL,
  receipt_key varchar(200) NOT NULL,
  status text NOT NULL CHECK (status IN ('COMPLETED','SKIPPED_ERASED','SKIPPED_NO_CANDIDATES')),
  accepted integer NOT NULL DEFAULT 0 CHECK (accepted >= 0),
  rejected integer NOT NULL DEFAULT 0 CHECK (rejected >= 0),
  expired integer NOT NULL DEFAULT 0 CHECK (expired >= 0),
  memory_version bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, receipt_id),
  UNIQUE (store_id, receipt_key),
  FOREIGN KEY (store_id, customer_id) REFERENCES customers(store_id, customer_id) ON DELETE CASCADE
);

-- Optional derived pgvector index of memory. Never authoritative. FL09 does not
-- generate embeddings (no external model calls); erasure always clears it.
CREATE TABLE customer_memory_embeddings (
  store_id uuid NOT NULL,
  memory_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  embedding vector NOT NULL,
  model text NOT NULL,
  memory_version bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, memory_id),
  FOREIGN KEY (store_id, memory_id) REFERENCES customer_memory_records(store_id, memory_id) ON DELETE CASCADE,
  FOREIGN KEY (store_id, customer_id) REFERENCES customers(store_id, customer_id) ON DELETE CASCADE
);

-- ---------------------------------------------------------------------------
-- Privacy propagation
-- ---------------------------------------------------------------------------
ALTER TABLE privacy_requests ALTER COLUMN customer_id DROP NOT NULL;
ALTER TABLE privacy_requests ADD COLUMN origin text NOT NULL DEFAULT 'CUSTOMER'
  CHECK (origin IN ('CUSTOMER','SHOPIFY_WEBHOOK','MERCHANT'));
ALTER TABLE privacy_requests ADD COLUMN subject_scope text NOT NULL DEFAULT 'CUSTOMER'
  CHECK (subject_scope IN ('CUSTOMER','SHOP'));
ALTER TABLE privacy_requests ADD COLUMN subject_ref_hash char(64)
  CHECK (subject_ref_hash IS NULL OR subject_ref_hash ~ '^[0-9a-f]{64}$');
ALTER TABLE privacy_requests ADD COLUMN dedupe_key varchar(200);
ALTER TABLE privacy_requests ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE privacy_requests ADD CONSTRAINT privacy_requests_subject_presence
  CHECK (subject_scope = 'SHOP' OR customer_id IS NOT NULL OR subject_ref_hash IS NOT NULL);
CREATE UNIQUE INDEX privacy_requests_dedupe_uidx ON privacy_requests(store_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE UNIQUE INDEX privacy_requests_store_request_uidx ON privacy_requests(store_id, request_id);

CREATE TABLE privacy_request_steps (
  store_id uuid NOT NULL,
  request_id uuid NOT NULL,
  step text NOT NULL CHECK (step ~ '^[A-Z_]{2,40}$'),
  status text NOT NULL CHECK (status IN ('COMPLETED','SKIPPED','FAILED')),
  affected integer NOT NULL DEFAULT 0 CHECK (affected >= 0),
  detail varchar(300),
  completed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, request_id, step),
  FOREIGN KEY (store_id, request_id) REFERENCES privacy_requests(store_id, request_id) ON DELETE CASCADE
);

-- Erasure tombstones: hashed subject refs only. Stale jobs, caches and webhook
-- replays must check these before writing any customer-linked data.
CREATE TABLE privacy_erasure_tombstones (
  store_id uuid NOT NULL,
  subject_kind text NOT NULL CHECK (subject_kind IN ('CUSTOMER','SHOPIFY_CUSTOMER','SHOP')),
  subject_hash char(64) NOT NULL CHECK (subject_hash ~ '^[0-9a-f]{64}$'),
  request_id uuid,
  erased_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, subject_kind, subject_hash)
);

-- ---------------------------------------------------------------------------
-- Durable webhook inbox extensions (reuse webhook_inbox)
-- ---------------------------------------------------------------------------
ALTER TABLE webhook_inbox ADD COLUMN shop_domain varchar(255);
ALTER TABLE webhook_inbox ADD COLUMN api_version varchar(16);
ALTER TABLE webhook_inbox ADD COLUMN provider_event_group_id varchar(200);
ALTER TABLE webhook_inbox ADD COLUMN provider_triggered_at timestamptz;
ALTER TABLE webhook_inbox ADD COLUMN body_sha256 char(64) CHECK (body_sha256 IS NULL OR body_sha256 ~ '^[0-9a-f]{64}$');
ALTER TABLE webhook_inbox ADD COLUMN next_attempt_at timestamptz;
ALTER TABLE webhook_inbox ADD COLUMN outcome varchar(120);
CREATE INDEX webhook_inbox_pending_idx ON webhook_inbox(store_id, status, next_attempt_at)
  WHERE status IN ('received','failed');
CREATE UNIQUE INDEX webhook_inbox_store_inbox_uidx ON webhook_inbox(store_id, inbox_id);

-- ---------------------------------------------------------------------------
-- RLS + least-privilege grants
-- ---------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['customer_account_auth_flows','customer_account_sessions','customer_profiles',
    'customer_orders','customer_order_items','customer_order_refunds','customer_order_returns',
    'customer_order_transactions','customer_metrics','customer_sync_status','customer_timeline',
    'customer_memory_candidates','customer_memory_records','customer_memory_evidence','customer_preferences',
    'customer_memory_consolidations','customer_memory_embeddings','privacy_request_steps','privacy_erasure_tombstones']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (store_id = NULLIF(current_setting(''app.store_id'', true), '''')::uuid) WITH CHECK (store_id = NULLIF(current_setting(''app.store_id'', true), '''')::uuid)', t || '_tenant', t);
    EXECUTE format('REVOKE ALL ON %I FROM PUBLIC', t);
    EXECUTE format('REVOKE ALL ON %I FROM vaarg_app', t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON customer_account_auth_flows, customer_account_sessions, customer_profiles,
  customer_orders, customer_order_items, customer_order_refunds, customer_order_returns, customer_order_transactions,
  customer_metrics, customer_sync_status, customer_memory_candidates, customer_memory_records,
  customer_preferences, customer_memory_embeddings TO vaarg_app;
-- Append-only (or delete-on-erasure only) evidence surfaces.
GRANT SELECT, INSERT, DELETE ON customer_timeline, customer_memory_evidence TO vaarg_app;
GRANT SELECT, INSERT ON customer_memory_consolidations TO vaarg_app;
GRANT DELETE ON customer_memory_consolidations TO vaarg_app;
GRANT SELECT, INSERT, UPDATE ON privacy_request_steps TO vaarg_app;
-- Tombstones can never be removed or rewritten by the runtime role.
GRANT SELECT, INSERT ON privacy_erasure_tombstones TO vaarg_app;
