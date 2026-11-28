ALTER TABLE cart_operations ADD COLUMN outcome_warnings text[] NOT NULL DEFAULT ARRAY[]::text[];
ALTER TABLE cart_operations ADD CONSTRAINT cart_operation_warnings_safe CHECK (
  cardinality(outcome_warnings) <= 3 AND outcome_warnings <@ ARRAY['STOCK_CHANGED','PRICE_CHANGED','PROVIDER_WARNING']::text[]
);
