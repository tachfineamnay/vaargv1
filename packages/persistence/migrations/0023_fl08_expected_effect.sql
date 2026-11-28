ALTER TABLE cart_operations ADD COLUMN baseline_effect_hash text;
ALTER TABLE cart_operations ADD CONSTRAINT cart_operation_effect_hashes CHECK (
  (baseline_effect_hash IS NULL AND expected_effect_hash IS NULL) OR
  (baseline_effect_hash ~ '^[0-9a-f]{64}$' AND expected_effect_hash ~ '^[0-9a-f]{64}$' AND baseline_effect_hash <> expected_effect_hash)
);
