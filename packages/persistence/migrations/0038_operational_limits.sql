-- VAARG 08 — tenant operational limits.
--
-- Two additive, tenant-scoped configuration tables:
--  * store_rate_limits — the request pacing applied to this store's commerce
--    provider requests. Absent a row, the platform default pacing applies.
--  * store_ai_budgets — the monthly AI spend and call cap enforced for this
--    store. Absent a row, the per-run budget policy applies unchanged.
--
-- Both keep the app.store_id RLS contract of every other tenant table and
-- contain no credential, only limits.

CREATE TABLE store_rate_limits (
  store_id uuid NOT NULL REFERENCES stores(store_id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('shopify', 'woocommerce', 'wordpress')),
  requests_per_minute integer NOT NULL CHECK (requests_per_minute BETWEEN 1 AND 600),
  burst integer NOT NULL DEFAULT 1 CHECK (burst BETWEEN 1 AND 50),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, provider)
);

CREATE TABLE store_ai_budgets (
  store_id uuid PRIMARY KEY REFERENCES stores(store_id) ON DELETE CASCADE,
  monthly_limit_usd numeric(12,6) NOT NULL CHECK (monthly_limit_usd > 0),
  monthly_call_limit integer NOT NULL CHECK (monthly_call_limit > 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE store_rate_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE store_rate_limits FORCE ROW LEVEL SECURITY;
CREATE POLICY store_rate_limits_tenant ON store_rate_limits
  USING (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid)
  WITH CHECK (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid);

ALTER TABLE store_ai_budgets ENABLE ROW LEVEL SECURITY;
ALTER TABLE store_ai_budgets FORCE ROW LEVEL SECURITY;
CREATE POLICY store_ai_budgets_tenant ON store_ai_budgets
  USING (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid)
  WITH CHECK (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid);

REVOKE ALL ON store_rate_limits, store_ai_budgets FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON store_rate_limits, store_ai_budgets TO vaarg_app;
