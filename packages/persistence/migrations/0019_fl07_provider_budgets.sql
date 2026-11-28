ALTER TABLE provider_admission_ledger
  DROP CONSTRAINT provider_admission_ledger_purpose_check,
  ADD CONSTRAINT provider_admission_ledger_purpose_check
    CHECK (purpose IN ('hermes_inference','query_embedding','document_embedding','background_reindex','store_total')),
  ADD COLUMN max_concurrent integer NOT NULL DEFAULT 1 CHECK (max_concurrent > 0),
  ADD COLUMN reserved_cost_usd numeric(16,6) NOT NULL DEFAULT 0 CHECK (reserved_cost_usd >= 0);
CREATE UNIQUE INDEX provider_admission_store_total_uidx
  ON provider_admission_ledger (store_id) WHERE purpose='store_total';

-- Operator-maintained singleton. The runtime may account for spend and holds.
CREATE TABLE provider_global_budget (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  max_cost_usd numeric(16,6) NOT NULL CHECK (max_cost_usd > 0),
  max_concurrent integer NOT NULL CHECK (max_concurrent > 0),
  expires_at timestamptz NOT NULL,
  used_cost_usd numeric(16,6) NOT NULL DEFAULT 0 CHECK (used_cost_usd >= 0),
  reserved_cost_usd numeric(16,6) NOT NULL DEFAULT 0 CHECK (reserved_cost_usd >= 0),
  active_requests integer NOT NULL DEFAULT 0 CHECK (active_requests >= 0)
);
GRANT SELECT, UPDATE (used_cost_usd,reserved_cost_usd,active_requests)
  ON provider_global_budget TO vaarg_app;

CREATE TABLE provider_call_reservations (
  store_id uuid NOT NULL,
  provider_call_id uuid NOT NULL,
  allocation_id uuid NOT NULL,
  store_allocation_id uuid NOT NULL,
  reserved_cost_usd numeric(16,6) NOT NULL CHECK (reserved_cost_usd > 0),
  usage_status text NOT NULL DEFAULT 'RESERVED' CHECK (usage_status IN ('RESERVED','MEASURED','UNKNOWN')),
  measured_cost_usd numeric(16,6) CHECK (measured_cost_usd >= 0),
  lease_expires_at timestamptz NOT NULL,
  PRIMARY KEY (store_id,provider_call_id),
  FOREIGN KEY (store_id,allocation_id) REFERENCES provider_admission_ledger (store_id,allocation_id),
  FOREIGN KEY (store_id,store_allocation_id) REFERENCES provider_admission_ledger (store_id,allocation_id)
);
CREATE INDEX provider_call_reservations_unsettled_idx
  ON provider_call_reservations (store_id,lease_expires_at) WHERE usage_status='RESERVED';
ALTER TABLE provider_call_reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE provider_call_reservations FORCE ROW LEVEL SECURITY;
CREATE POLICY provider_call_reservations_tenant ON provider_call_reservations
  USING (store_id=NULLIF(current_setting('app.store_id',true),'')::uuid)
  WITH CHECK (store_id=NULLIF(current_setting('app.store_id',true),'')::uuid);
GRANT SELECT, INSERT, UPDATE ON provider_call_reservations TO vaarg_app;
