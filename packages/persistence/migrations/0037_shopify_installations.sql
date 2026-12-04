-- Shopify merchant-managed installations (VAARG 01).
--
-- Two server-side ledgers are added:
--  * commerce_oauth_states — single-use OAuth state bound to one store and
--    one merchant. Only the SHA-256 hash of the state is stored; the usable
--    value never reaches the database.
--  * commerce_webhook_subscriptions — the complete set of webhooks VAARG owns.
--    A reconciliation run may only delete a subscription that appears in that
--    table, so merchant-owned webhooks are never touched.
--
-- Both tables keep the app.store_id RLS contract of every other tenant table.

CREATE TABLE commerce_oauth_states (
  state_hash text PRIMARY KEY CHECK (state_hash ~ '^[a-f0-9]{64}$'),
  store_id uuid NOT NULL REFERENCES stores(store_id) ON DELETE CASCADE,
  merchant_user_id uuid NOT NULL REFERENCES merchant_users(merchant_user_id) ON DELETE CASCADE,
  provider text NOT NULL DEFAULT 'shopify' CHECK (provider IN ('shopify')),
  shop_domain text NOT NULL CHECK (shop_domain ~ '^[a-z0-9][a-z0-9-]*\.myshopify\.com$'),
  scope_requested text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz
);
CREATE INDEX commerce_oauth_states_store_idx ON commerce_oauth_states (store_id);
CREATE INDEX commerce_oauth_states_expiry_idx ON commerce_oauth_states (expires_at);

CREATE TABLE commerce_webhook_subscriptions (
  store_id uuid NOT NULL REFERENCES stores(store_id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('shopify', 'woocommerce')),
  topic text NOT NULL,
  provider_subscription_id text NOT NULL,
  address text NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'STALE', 'DELETED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, provider, topic),
  UNIQUE (provider, provider_subscription_id)
);
CREATE INDEX commerce_webhook_subscriptions_store_idx ON commerce_webhook_subscriptions (store_id);

ALTER TABLE commerce_oauth_states ENABLE ROW LEVEL SECURITY;
ALTER TABLE commerce_oauth_states FORCE ROW LEVEL SECURITY;
CREATE POLICY commerce_oauth_states_tenant ON commerce_oauth_states
  USING (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid)
  WITH CHECK (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid);

ALTER TABLE commerce_webhook_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE commerce_webhook_subscriptions FORCE ROW LEVEL SECURITY;
CREATE POLICY commerce_webhook_subscriptions_tenant ON commerce_webhook_subscriptions
  USING (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid)
  WITH CHECK (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid);

REVOKE ALL ON commerce_oauth_states, commerce_webhook_subscriptions FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON commerce_oauth_states, commerce_webhook_subscriptions TO vaarg_app;

DROP TRIGGER IF EXISTS commerce_webhook_subscriptions_updated_at ON commerce_webhook_subscriptions;
CREATE TRIGGER commerce_webhook_subscriptions_updated_at BEFORE UPDATE ON commerce_webhook_subscriptions
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- Cross-tenant resolution helpers. Both expose a narrow projection only, in
-- the same SECURITY DEFINER shape as resolve_storefront_by_domain (0036).
CREATE OR REPLACE FUNCTION resolve_shopify_store_by_domain(domain text)
RETURNS TABLE (store_id uuid, shop_id text, domain text, status text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT ci.store_id,
         COALESCE(ci.configuration->>'shopId', ''),
         ci.configuration->>'domain',
         COALESCE(ci.configuration->>'status', 'CONNECTED')
  FROM commerce_integrations ci
  WHERE ci.provider = 'shopify'
    AND ci.enabled
    AND ci.configuration->>'domain' = lower(domain)
  LIMIT 1;
$$;

-- The store that already owns a shop domain, if any. The lookup crosses
-- the tenant boundary on purpose: a shop may belong to exactly one store.
CREATE OR REPLACE FUNCTION shopify_domain_owner(domain text)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT ci.store_id
  FROM commerce_integrations ci
  WHERE ci.provider = 'shopify'
    AND ci.enabled
    AND ci.configuration->>'domain' = lower(domain)
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION list_shopify_installations()
RETURNS TABLE (
  store_id uuid,
  domain text,
  shop_id text,
  token_expires_at timestamptz,
  refresh_expires_at timestamptz,
  status text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT ci.store_id,
         ci.configuration->>'domain',
         COALESCE(ci.configuration->>'shopId', ''),
         NULLIF(ci.configuration->>'adminTokenExpiresAt', '')::timestamptz,
         NULLIF(ci.configuration->>'refreshTokenExpiresAt', '')::timestamptz,
         COALESCE(ci.configuration->>'status', 'CONNECTED')
  FROM commerce_integrations ci
  WHERE ci.provider = 'shopify' AND ci.enabled;
$$;

REVOKE ALL ON FUNCTION resolve_shopify_store_by_domain(text), shopify_domain_owner(text), list_shopify_installations() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION resolve_shopify_store_by_domain(text), shopify_domain_owner(text), list_shopify_installations() TO vaarg_app;
