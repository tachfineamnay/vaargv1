-- FL09 final completion: durable processing leases (fencing) for webhook_inbox.
-- Forward-only. A claim takes a random lease token with an expiry; only the
-- holder of the current token may finish the row or write projections for it.
-- A worker interrupted mid-processing leaves an expired lease that the
-- bounded recovery sweep reclaims (attempts still bounded by the processor).
ALTER TABLE webhook_inbox ADD COLUMN lease_token uuid;
ALTER TABLE webhook_inbox ADD COLUMN lease_expires_at timestamptz;
CREATE INDEX webhook_inbox_lease_idx ON webhook_inbox(store_id, lease_expires_at)
  WHERE status = 'processing';
