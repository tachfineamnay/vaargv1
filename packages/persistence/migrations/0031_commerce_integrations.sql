-- Additive integration records; existing Shopify projections and relations remain unchanged.
CREATE TABLE commerce_integrations (
  store_id uuid NOT NULL REFERENCES stores(store_id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('shopify', 'woocommerce')),
  configuration jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(configuration) = 'object'),
  enabled boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, provider)
);
CREATE TABLE commerce_credentials (
  store_id uuid NOT NULL,
  provider text NOT NULL,
  name text NOT NULL CHECK (name ~ '^[a-z][a-z0-9_]{0,63}$'),
  key_version text NOT NULL,
  nonce bytea NOT NULL CHECK (octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (octet_length(tag) = 16),
  ciphertext bytea NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, provider, name),
  FOREIGN KEY (store_id, provider) REFERENCES commerce_integrations(store_id, provider) ON DELETE CASCADE
);
ALTER TABLE commerce_integrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE commerce_integrations FORCE ROW LEVEL SECURITY;
CREATE POLICY commerce_integrations_tenant ON commerce_integrations
  USING (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid)
  WITH CHECK (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid);
ALTER TABLE commerce_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE commerce_credentials FORCE ROW LEVEL SECURITY;
CREATE POLICY commerce_credentials_tenant ON commerce_credentials
  USING (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid)
  WITH CHECK (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid);
REVOKE ALL ON commerce_integrations, commerce_credentials FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON commerce_integrations, commerce_credentials TO vaarg_app;
