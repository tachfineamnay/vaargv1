ALTER TABLE proposal_publications
  DROP CONSTRAINT IF EXISTS proposal_publications_store_id_idempotency_key_key;
DROP INDEX IF EXISTS proposal_publications_idempotency_uidx;
CREATE UNIQUE INDEX proposal_publications_idempotency_uidx
  ON proposal_publications (store_id, session_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

ALTER TABLE action_proposals ADD COLUMN applied_composition jsonb
  CHECK (pg_column_size(applied_composition) <= 262144);

ALTER TABLE anonymous_consent_projections ADD COLUMN expires_at timestamptz;
UPDATE anonymous_consent_projections p SET expires_at = (
  SELECT r.expires_at FROM anonymous_consent_records r
  WHERE r.store_id=p.store_id AND r.session_id=p.session_id AND r.purpose=p.purpose
  ORDER BY r.created_at DESC, r.record_id DESC LIMIT 1
);

ALTER TABLE agent_runs ADD COLUMN stream_pump_started boolean NOT NULL DEFAULT false;
