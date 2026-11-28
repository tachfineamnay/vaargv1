-- Explicit null checks are required because SQL CHECK accepts UNKNOWN.
ALTER TABLE cart_links ADD CONSTRAINT cart_links_reference_complete CHECK (
  (provider_reference_ciphertext IS NULL AND provider_reference_nonce IS NULL AND provider_reference_tag IS NULL AND key_version IS NULL)
  OR (provider_reference_ciphertext IS NOT NULL AND provider_reference_nonce IS NOT NULL AND provider_reference_tag IS NOT NULL
      AND octet_length(provider_reference_nonce) = 12 AND octet_length(provider_reference_tag) = 16 AND key_version IS NOT NULL)
);
