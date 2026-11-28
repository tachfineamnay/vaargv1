-- FL08: store-scoped durable cart references and operation ledger.
-- Provider identifiers are encrypted by the application, never stored in clear text.
CREATE TABLE cart_links (
  store_id uuid NOT NULL,
  cart_link_id uuid NOT NULL,
  session_id uuid NOT NULL,
  customer_id uuid,
  country text NOT NULL CHECK (country ~ '^[A-Z]{2}$'),
  language text NOT NULL CHECK (language ~ '^[A-Z]{2,3}$'),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  cart_version bigint NOT NULL DEFAULT 0 CHECK (cart_version >= 0),
  provider_reference_ciphertext bytea,
  provider_reference_nonce bytea,
  provider_reference_tag bytea,
  key_version text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (store_id, cart_link_id),
  UNIQUE (store_id, session_id),
  UNIQUE (store_id, session_id, cart_link_id),
  FOREIGN KEY (store_id, session_id) REFERENCES visitor_sessions(store_id, session_id) ON DELETE CASCADE,
  FOREIGN KEY (store_id, customer_id) REFERENCES customers(store_id, customer_id),
  CHECK ((provider_reference_ciphertext IS NULL AND provider_reference_nonce IS NULL AND provider_reference_tag IS NULL AND key_version IS NULL) OR
         (provider_reference_ciphertext IS NOT NULL AND octet_length(provider_reference_nonce) = 12 AND octet_length(provider_reference_tag) = 16 AND key_version IS NOT NULL))
);
CREATE TABLE cart_operations (
  store_id uuid NOT NULL,
  operation_id uuid NOT NULL,
  session_id uuid NOT NULL,
  cart_link_id uuid NOT NULL,
  idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 200),
  payload_hash text NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  kind text NOT NULL CHECK (kind IN ('CREATE','ADD','UPDATE','REMOVE','BUYER_IDENTITY','CLEAR')),
  status text NOT NULL CHECK (status IN ('PENDING','EXECUTING','APPLIED','REJECTED','UNKNOWN','RECONCILIATION_REQUIRED')),
  expected_version bigint NOT NULL CHECK (expected_version >= 0),
  expected_effect_hash text,
  fence bigint NOT NULL DEFAULT 0 CHECK (fence >= 0),
  lease_owner uuid,
  lease_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (store_id, operation_id),
  UNIQUE (store_id, session_id, idempotency_key),
  FOREIGN KEY (store_id, session_id, cart_link_id) REFERENCES cart_links(store_id, session_id, cart_link_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX cart_operations_one_unresolved ON cart_operations(store_id, cart_link_id)
  WHERE status IN ('PENDING','EXECUTING','UNKNOWN','RECONCILIATION_REQUIRED');
CREATE TABLE checkout_attempts (
  store_id uuid NOT NULL,
  checkout_attempt_id uuid NOT NULL,
  session_id uuid NOT NULL,
  cart_link_id uuid NOT NULL,
  cart_version bigint NOT NULL CHECK (cart_version >= 0),
  status text NOT NULL CHECK (status IN ('PREPARED','REJECTED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (store_id, checkout_attempt_id),
  FOREIGN KEY (store_id, session_id, cart_link_id) REFERENCES cart_links(store_id, session_id, cart_link_id) ON DELETE CASCADE
);
CREATE INDEX cart_links_retention_idx ON cart_links(store_id, expires_at);
CREATE INDEX cart_operations_retention_idx ON cart_operations(store_id, expires_at);
CREATE INDEX checkout_attempts_retention_idx ON checkout_attempts(store_id, expires_at);
ALTER TABLE cart_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE cart_links FORCE ROW LEVEL SECURITY;
ALTER TABLE cart_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE cart_operations FORCE ROW LEVEL SECURITY;
ALTER TABLE checkout_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE checkout_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY cart_links_tenant ON cart_links USING (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid) WITH CHECK (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid);
CREATE POLICY cart_operations_tenant ON cart_operations USING (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid) WITH CHECK (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid);
CREATE POLICY checkout_attempts_tenant ON checkout_attempts USING (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid) WITH CHECK (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON cart_links, cart_operations, checkout_attempts TO vaarg_app;
