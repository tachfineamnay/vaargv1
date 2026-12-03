-- A cursor and its idempotency receipts are valid only for their originating provider.
ALTER TABLE catalog_imports ADD COLUMN provider text NOT NULL DEFAULT 'shopify'
  CHECK (provider IN ('shopify', 'woocommerce'));
ALTER TABLE catalog_job_receipts ADD COLUMN provider text NOT NULL DEFAULT 'shopify'
  CHECK (provider IN ('shopify', 'woocommerce'));
