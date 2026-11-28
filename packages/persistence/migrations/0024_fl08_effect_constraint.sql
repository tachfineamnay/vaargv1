ALTER TABLE cart_operations ADD CONSTRAINT cart_operation_effect_pair_complete CHECK (
  (baseline_effect_hash IS NULL AND expected_effect_hash IS NULL) OR
  (baseline_effect_hash IS NOT NULL AND expected_effect_hash IS NOT NULL)
);
