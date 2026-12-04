-- Dynamic merchant and store management (FL12) — repaired.
--
-- The platform keeps ONE identity plane: merchant_users / store_memberships /
-- merchant_sessions are store-scoped (migrations 0000 and 0006). This migration
-- therefore adds only the dynamic storefront surface — domains, markets and
-- onboarding — plus the tenant resolver used before a store context exists.
-- It never creates a second merchants or merchant_sessions table.

-- =============================================================================
-- Stores: operator-facing URLs. Domains live in store_domains and markets in
-- store_markets, so this table stays the single tenant record.
-- =============================================================================
ALTER TABLE stores ADD COLUMN IF NOT EXISTS storefront_url varchar(500);
ALTER TABLE stores ADD COLUMN IF NOT EXISTS admin_url varchar(500);

-- =============================================================================
-- Store domains — storefront hosts owned by a store. A domain becomes a tenant
-- host only once its ownership is verified.
-- =============================================================================
CREATE TABLE store_domains (
  domain_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid NOT NULL REFERENCES stores(store_id) ON DELETE CASCADE,
  domain varchar(253) NOT NULL,
  domain_type varchar(16) NOT NULL DEFAULT 'custom' CHECK (domain_type IN ('primary', 'subdomain', 'custom')),
  verification_status varchar(16) NOT NULL DEFAULT 'pending' CHECK (verification_status IN ('pending', 'verified', 'failed')),
  verification_token text,
  verification_expires_at timestamptz,
  ssl_status varchar(16) NOT NULL DEFAULT 'none' CHECK (ssl_status IN ('none', 'pending', 'active', 'failed')),
  is_primary boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (store_id, domain),
  UNIQUE (domain)
);
CREATE INDEX store_domains_store_idx ON store_domains (store_id);

-- =============================================================================
-- Store markets — country/language/currency per store. At most one market per
-- store is the default one (partial unique index).
-- =============================================================================
CREATE TABLE store_markets (
  market_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid NOT NULL REFERENCES stores(store_id) ON DELETE CASCADE,
  country varchar(2) NOT NULL CHECK (country ~ '^[A-Z]{2}$'),
  language varchar(3) NOT NULL CHECK (language ~ '^[A-Z]{2,3}$'),
  currency varchar(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  is_default boolean NOT NULL DEFAULT false,
  status varchar(16) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (store_id, country, language)
);
CREATE INDEX store_markets_store_idx ON store_markets (store_id);
CREATE UNIQUE INDEX store_markets_store_default_uidx ON store_markets (store_id) WHERE is_default;

-- =============================================================================
-- Store onboarding sessions — guided setup tracking, one per store.
-- =============================================================================
CREATE TABLE store_onboarding_sessions (
  session_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid NOT NULL REFERENCES stores(store_id) ON DELETE CASCADE,
  current_step varchar(64) NOT NULL DEFAULT 'welcome',
  completed_steps jsonb NOT NULL DEFAULT '[]',
  step_data jsonb NOT NULL DEFAULT '{}',
  status varchar(16) NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress', 'completed', 'abandoned')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  UNIQUE (store_id)
);
CREATE INDEX store_onboarding_sessions_store_idx ON store_onboarding_sessions (store_id);

-- =============================================================================
-- RLS policies — the application context stays app.store_id only.
-- =============================================================================
ALTER TABLE store_domains ENABLE ROW LEVEL SECURITY;
ALTER TABLE store_domains FORCE ROW LEVEL SECURITY;
CREATE POLICY store_domains_tenant ON store_domains
  USING (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid)
  WITH CHECK (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid);

ALTER TABLE store_markets ENABLE ROW LEVEL SECURITY;
ALTER TABLE store_markets FORCE ROW LEVEL SECURITY;
CREATE POLICY store_markets_tenant ON store_markets
  USING (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid)
  WITH CHECK (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid);

ALTER TABLE store_onboarding_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE store_onboarding_sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY store_onboarding_sessions_tenant ON store_onboarding_sessions
  USING (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid)
  WITH CHECK (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid);

REVOKE ALL ON store_domains, store_markets, store_onboarding_sessions FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON store_domains, store_markets, store_onboarding_sessions TO vaarg_app;

-- =============================================================================
-- updated_at triggers
-- =============================================================================
CREATE OR REPLACE FUNCTION update_updated_at_column()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS update_stores_updated_at ON stores;
CREATE TRIGGER update_stores_updated_at BEFORE UPDATE ON stores
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

DROP TRIGGER IF EXISTS update_store_domains_updated_at ON store_domains;
CREATE TRIGGER update_store_domains_updated_at BEFORE UPDATE ON store_domains
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

DROP TRIGGER IF EXISTS update_store_markets_updated_at ON store_markets;
CREATE TRIGGER update_store_markets_updated_at BEFORE UPDATE ON store_markets
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

DROP TRIGGER IF EXISTS update_store_onboarding_sessions_updated_at ON store_onboarding_sessions;
CREATE TRIGGER update_store_onboarding_sessions_updated_at BEFORE UPDATE ON store_onboarding_sessions
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- =============================================================================
-- Tenant resolution before a store context exists.
--
-- Host -> store happens before the tenant is known, so it cannot run under the
-- store-scoped RLS policies. This SECURITY DEFINER function exposes exactly one
-- projection (verified domain + active store + default market) and nothing else.
-- =============================================================================
CREATE OR REPLACE FUNCTION resolve_storefront_by_domain(host text)
RETURNS TABLE (store_id uuid, country varchar, language varchar, currency varchar, status varchar)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT s.store_id, m.country, m.language, m.currency, s.status::text
  FROM store_domains d
  JOIN stores s ON s.store_id = d.store_id
  JOIN store_markets m ON m.store_id = s.store_id AND m.is_default AND m.status = 'active'
  WHERE d.domain = lower(host)
    AND d.verification_status = 'verified'
    AND s.status = 'active'
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION resolve_storefront_by_domain(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION resolve_storefront_by_domain(text) TO vaarg_app;
