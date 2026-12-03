-- Dynamic Merchant and Store Management (FL12)
-- Extends the tenant model with dynamic merchant registration, store onboarding,
-- domain management, provider connections, and market configuration.

-- =============================================================================
-- Merchants (registered platform users who own/operate stores)
-- =============================================================================
CREATE TABLE merchants (
  merchant_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email varchar(320) NOT NULL,
  password_hash text NOT NULL,
  display_name varchar(200),
  status varchar(32) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'deleted')),
  email_verified boolean NOT NULL DEFAULT false,
  verification_token text,
  verification_expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX merchants_email_uidx ON merchants (email);

-- =============================================================================
-- Merchant Authentication (separate from store-scoped merchant_users)
-- =============================================================================
CREATE TABLE merchant_sessions (
  session_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id uuid NOT NULL REFERENCES merchants(merchant_id) ON DELETE CASCADE,
  token_hash char(64) NOT NULL, -- SHA-256 hex
  user_agent text,
  ip_hash char(64),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX merchant_sessions_merchant_idx ON merchant_sessions (merchant_id);
CREATE INDEX merchant_sessions_token_hash_idx ON merchant_sessions (token_hash);

-- =============================================================================
-- Stores (tenants) — extend existing stores table with dynamic fields
-- =============================================================================
ALTER TABLE stores ADD COLUMN IF NOT EXISTS merchant_id uuid REFERENCES merchants(merchant_id) ON DELETE SET NULL;
ALTER TABLE stores ADD COLUMN IF NOT EXISTS domain varchar(253);
ALTER TABLE stores ADD COLUMN IF NOT EXISTS subdomain varchar(120);
ALTER TABLE stores ADD COLUMN IF NOT EXISTS default_country varchar(2) CHECK (default_country ~ '^[A-Z]{2}$');
ALTER TABLE stores ADD COLUMN IF NOT EXISTS default_language varchar(3) CHECK (default_language ~ '^[A-Z]{2,3}$');
ALTER TABLE stores ADD COLUMN IF NOT EXISTS default_currency varchar(3) CHECK (default_currency ~ '^[A-Z]{3}$');
ALTER TABLE stores ADD COLUMN IF NOT EXISTS activation_status varchar(32) NOT NULL DEFAULT 'pending' CHECK (activation_status IN ('pending', 'active', 'deactivated'));
ALTER TABLE stores ADD COLUMN IF NOT EXISTS storefront_url varchar(500);
ALTER TABLE stores ADD COLUMN IF NOT EXISTS admin_url varchar(500);
CREATE INDEX IF NOT EXISTS stores_merchant_idx ON stores (merchant_id);
CREATE INDEX IF NOT EXISTS stores_domain_idx ON stores (domain) WHERE domain IS NOT NULL;
CREATE INDEX IF NOT EXISTS stores_subdomain_idx ON stores (subdomain) WHERE subdomain IS NOT NULL;

-- =============================================================================
-- Store Domains (custom domains and subdomains)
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
-- Store Provider Connections (dynamic per-store provider configs)
-- =============================================================================
ALTER TABLE commerce_integrations DROP CONSTRAINT IF EXISTS commerce_integrations_provider_check;
ALTER TABLE commerce_integrations ADD CONSTRAINT commerce_integrations_provider_check 
  CHECK (provider IN ('shopify', 'woocommerce', 'wordpress'));
ALTER TABLE commerce_integrations ADD COLUMN IF NOT EXISTS market_config jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE commerce_integrations ADD COLUMN IF NOT EXISTS webhook_base_url varchar(500);

-- =============================================================================
-- Store Markets (country/language/currency configurations)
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
  UNIQUE (store_id, country, language),
  UNIQUE (store_id, is_default) DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX store_markets_store_idx ON store_markets (store_id);

-- =============================================================================
-- Merchant-Store Memberships (platform-level, separate from store-scoped memberships)
-- =============================================================================
CREATE TABLE merchant_store_memberships (
  membership_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id uuid NOT NULL REFERENCES merchants(merchant_id) ON DELETE CASCADE,
  store_id uuid NOT NULL REFERENCES stores(store_id) ON DELETE CASCADE,
  role varchar(32) NOT NULL DEFAULT 'owner' CHECK (role IN ('owner', 'admin', 'manager', 'viewer')),
  status varchar(16) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked', 'pending')),
  invited_at timestamptz NOT NULL DEFAULT now(),
  accepted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (merchant_id, store_id)
);
CREATE INDEX merchant_store_memberships_merchant_idx ON merchant_store_memberships (merchant_id);
CREATE INDEX merchant_store_memberships_store_idx ON merchant_store_memberships (store_id);

-- =============================================================================
-- Store Onboarding Sessions (for guided setup flow)
-- =============================================================================
CREATE TABLE store_onboarding_sessions (
  session_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid NOT NULL REFERENCES stores(store_id) ON DELETE CASCADE,
  merchant_id uuid NOT NULL REFERENCES merchants(merchant_id) ON DELETE CASCADE,
  current_step varchar(64) NOT NULL DEFAULT 'welcome',
  completed_steps jsonb NOT NULL DEFAULT '[]'::jsonb,
  step_data jsonb NOT NULL DEFAULT '{}'::jsonb,
  status varchar(16) NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress', 'completed', 'abandoned')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
CREATE INDEX store_onboarding_sessions_store_idx ON store_onboarding_sessions (store_id);
CREATE INDEX store_onboarding_sessions_merchant_idx ON store_onboarding_sessions (merchant_id);

-- =============================================================================
-- RLS Policies
-- =============================================================================
ALTER TABLE merchants ENABLE ROW LEVEL SECURITY;
ALTER TABLE merchants FORCE ROW LEVEL SECURITY;
CREATE POLICY merchants_tenant ON merchants
  USING (merchant_id = NULLIF(current_setting('app.merchant_id', true), '')::uuid)
  WITH CHECK (merchant_id = NULLIF(current_setting('app.merchant_id', true), '')::uuid);

ALTER TABLE merchant_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE merchant_sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY merchant_sessions_tenant ON merchant_sessions
  USING (merchant_id = NULLIF(current_setting('app.merchant_id', true), '')::uuid)
  WITH CHECK (merchant_id = NULLIF(current_setting('app.merchant_id', true), '')::uuid);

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

ALTER TABLE merchant_store_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE merchant_store_memberships FORCE ROW LEVEL SECURITY;
CREATE POLICY merchant_store_memberships_merchant ON merchant_store_memberships
  USING (merchant_id = NULLIF(current_setting('app.merchant_id', true), '')::uuid)
  WITH CHECK (merchant_id = NULLIF(current_setting('app.merchant_id', true), '')::uuid);
CREATE POLICY merchant_store_memberships_store ON merchant_store_memberships
  USING (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid)
  WITH CHECK (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid);

ALTER TABLE store_onboarding_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE store_onboarding_sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY store_onboarding_sessions_store ON store_onboarding_sessions
  USING (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid)
  WITH CHECK (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid);
CREATE POLICY store_onboarding_sessions_merchant ON store_onboarding_sessions
  USING (merchant_id = NULLIF(current_setting('app.merchant_id', true), '')::uuid)
  WITH CHECK (merchant_id = NULLIF(current_setting('app.merchant_id', true), '')::uuid);

-- Grant permissions
REVOKE ALL ON merchants, merchant_sessions, store_domains, store_markets, 
  merchant_store_memberships, store_onboarding_sessions FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON 
  merchants, merchant_sessions, store_domains, store_markets,
  merchant_store_memberships, store_onboarding_sessions TO vaarg_app;

-- =============================================================================
-- Updated stores table trigger for updated_at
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

DROP TRIGGER IF EXISTS update_merchant_store_memberships_updated_at ON merchant_store_memberships;
CREATE TRIGGER update_merchant_store_memberships_updated_at BEFORE UPDATE ON merchant_store_memberships
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

DROP TRIGGER IF EXISTS update_store_onboarding_sessions_updated_at ON store_onboarding_sessions;
CREATE TRIGGER update_store_onboarding_sessions_updated_at BEFORE UPDATE ON store_onboarding_sessions
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();