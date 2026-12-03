-- Preserve existing public identifiers while recording their provider origin.
CREATE TABLE commerce_external_identifiers (
  store_id uuid NOT NULL REFERENCES stores(store_id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('shopify', 'woocommerce')),
  entity_type text NOT NULL CHECK (entity_type IN ('product', 'variant', 'collection')),
  external_id text NOT NULL CHECK (length(external_id) BETWEEN 1 AND 2048),
  canonical_id text NOT NULL CHECK (length(canonical_id) BETWEEN 1 AND 2048),
  PRIMARY KEY (store_id, provider, entity_type, external_id),
  UNIQUE (store_id, provider, entity_type, canonical_id)
);
INSERT INTO commerce_external_identifiers (store_id, provider, entity_type, external_id, canonical_id)
SELECT DISTINCT store_id, 'shopify', 'product', product_gid, product_gid FROM catalog_products
UNION
SELECT DISTINCT store_id, 'shopify', 'variant', variant_gid, variant_gid FROM catalog_variants
UNION
SELECT DISTINCT store_id, 'shopify', 'collection', collection_gid, collection_gid FROM catalog_collections
ON CONFLICT DO NOTHING;

ALTER TABLE commerce_external_identifiers ENABLE ROW LEVEL SECURITY;
ALTER TABLE commerce_external_identifiers FORCE ROW LEVEL SECURITY;
CREATE POLICY commerce_external_identifiers_tenant ON commerce_external_identifiers
  USING (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid)
  WITH CHECK (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid);
REVOKE ALL ON commerce_external_identifiers FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON commerce_external_identifiers TO vaarg_app;
