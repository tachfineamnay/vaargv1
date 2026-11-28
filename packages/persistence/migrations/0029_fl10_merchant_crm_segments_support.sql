-- FL10: merchant CRM notes, versioned segmentation, support/SAV and verified
-- merchant policies. Forward-only. Every table is store-scoped with composite
-- tenant foreign keys, FORCE RLS and least-privilege grants.

-- ---------------------------------------------------------------------------
-- CRM notes (purpose-separated: COMMERCIAL vs SERVICE)
-- ---------------------------------------------------------------------------
CREATE TABLE customer_notes (
  store_id uuid NOT NULL,
  note_id uuid NOT NULL DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL,
  category text NOT NULL CHECK (category IN ('COMMERCIAL','SERVICE')),
  body varchar(2000) NOT NULL CHECK (length(btrim(body)) > 0),
  author_merchant_user_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, note_id),
  FOREIGN KEY (store_id, customer_id) REFERENCES customers(store_id, customer_id) ON DELETE CASCADE,
  FOREIGN KEY (store_id, author_merchant_user_id) REFERENCES merchant_users(store_id, merchant_user_id)
    ON DELETE SET NULL (author_merchant_user_id)
);
CREATE INDEX customer_notes_customer_idx ON customer_notes(store_id, customer_id, category, created_at DESC);

-- ---------------------------------------------------------------------------
-- Segmentation: typed definitions, immutable revisions, evaluations, memberships
-- ---------------------------------------------------------------------------
CREATE TABLE segment_definitions (
  store_id uuid NOT NULL,
  segment_id uuid NOT NULL DEFAULT gen_random_uuid(),
  name varchar(120) NOT NULL CHECK (length(btrim(name)) > 0),
  description varchar(500),
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ARCHIVED')),
  current_revision integer NOT NULL DEFAULT 1 CHECK (current_revision >= 1),
  dependencies text[] NOT NULL DEFAULT '{}'
    CHECK (dependencies <@ ARRAY['ORDERS','METRICS','PROFILE','MEMORY','CONSENT','CATALOG']::text[]),
  evaluated_revision integer CHECK (evaluated_revision IS NULL OR evaluated_revision >= 1),
  evaluated_at timestamptz,
  member_count integer CHECK (member_count IS NULL OR member_count >= 0),
  -- Set by data-change triggers (corrections, erasure, consent, purchases);
  -- cleared only by a completed evaluation of the current revision.
  stale_since timestamptz,
  idempotency_key varchar(160) NOT NULL,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz,
  PRIMARY KEY (store_id, segment_id),
  UNIQUE (store_id, idempotency_key),
  FOREIGN KEY (store_id, created_by) REFERENCES merchant_users(store_id, merchant_user_id) ON DELETE SET NULL (created_by),
  CHECK ((status = 'ARCHIVED') = (archived_at IS NOT NULL))
);
CREATE UNIQUE INDEX segment_definitions_active_name_uidx ON segment_definitions(store_id, lower(name)) WHERE status = 'ACTIVE';
CREATE INDEX segment_definitions_stale_idx ON segment_definitions(store_id, stale_since) WHERE status = 'ACTIVE';

CREATE TABLE segment_revisions (
  store_id uuid NOT NULL,
  segment_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision >= 1),
  definition jsonb NOT NULL CHECK (jsonb_typeof(definition) = 'object' AND pg_column_size(definition) <= 16384),
  definition_hash char(64) NOT NULL CHECK (definition_hash ~ '^[0-9a-f]{64}$'),
  dependencies text[] NOT NULL DEFAULT '{}',
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, segment_id, revision),
  FOREIGN KEY (store_id, segment_id) REFERENCES segment_definitions(store_id, segment_id) ON DELETE CASCADE,
  FOREIGN KEY (store_id, created_by) REFERENCES merchant_users(store_id, merchant_user_id) ON DELETE SET NULL (created_by)
);

CREATE TABLE segment_evaluations (
  store_id uuid NOT NULL,
  evaluation_id uuid NOT NULL DEFAULT gen_random_uuid(),
  segment_id uuid NOT NULL,
  revision integer NOT NULL,
  status text NOT NULL CHECK (status IN ('QUEUED','RUNNING','COMPLETED','FAILED','SUPERSEDED')),
  as_of timestamptz NOT NULL,
  member_count integer CHECK (member_count IS NULL OR member_count >= 0),
  idempotency_key varchar(200) NOT NULL,
  error_code varchar(120),
  started_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  PRIMARY KEY (store_id, evaluation_id),
  UNIQUE (store_id, idempotency_key),
  FOREIGN KEY (store_id, segment_id, revision) REFERENCES segment_revisions(store_id, segment_id, revision) ON DELETE CASCADE
);
CREATE INDEX segment_evaluations_segment_idx ON segment_evaluations(store_id, segment_id, started_at DESC);

CREATE TABLE segment_memberships (
  store_id uuid NOT NULL,
  segment_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  revision integer NOT NULL,
  evaluation_id uuid NOT NULL,
  as_of timestamptz NOT NULL,
  PRIMARY KEY (store_id, segment_id, customer_id),
  FOREIGN KEY (store_id, segment_id) REFERENCES segment_definitions(store_id, segment_id) ON DELETE CASCADE,
  FOREIGN KEY (store_id, customer_id) REFERENCES customers(store_id, customer_id) ON DELETE CASCADE,
  FOREIGN KEY (store_id, evaluation_id) REFERENCES segment_evaluations(store_id, evaluation_id) ON DELETE CASCADE
);
CREATE INDEX segment_memberships_customer_idx ON segment_memberships(store_id, customer_id);

-- Invalidation: any change to an input class marks dependent ACTIVE segments
-- stale (over-invalidation is safe; missed invalidation is not). Statement
-- level, scoped to the transaction tenant (FORCE RLS guarantees the store).
CREATE FUNCTION fl10_mark_segments_stale() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE segment_definitions SET stale_since = now()
   WHERE store_id = NULLIF(current_setting('app.store_id', true), '')::uuid
     AND status = 'ACTIVE' AND stale_since IS NULL
     AND (TG_ARGV[0] = 'ANY' OR TG_ARGV[0] = ANY(dependencies));
  RETURN NULL;
END $$;

CREATE TRIGGER customer_orders_segments_stale AFTER INSERT OR UPDATE OR DELETE ON customer_orders
  FOR EACH STATEMENT EXECUTE FUNCTION fl10_mark_segments_stale('ORDERS');
CREATE TRIGGER customer_order_items_segments_stale AFTER INSERT OR UPDATE OR DELETE ON customer_order_items
  FOR EACH STATEMENT EXECUTE FUNCTION fl10_mark_segments_stale('ORDERS');
CREATE TRIGGER customer_metrics_segments_stale AFTER INSERT OR UPDATE OR DELETE ON customer_metrics
  FOR EACH STATEMENT EXECUTE FUNCTION fl10_mark_segments_stale('METRICS');
CREATE TRIGGER customer_profiles_segments_stale AFTER INSERT OR UPDATE OR DELETE ON customer_profiles
  FOR EACH STATEMENT EXECUTE FUNCTION fl10_mark_segments_stale('PROFILE');
CREATE TRIGGER customer_preferences_segments_stale AFTER INSERT OR UPDATE OR DELETE ON customer_preferences
  FOR EACH STATEMENT EXECUTE FUNCTION fl10_mark_segments_stale('MEMORY');
CREATE TRIGGER marketing_permissions_segments_stale AFTER INSERT OR UPDATE OR DELETE ON marketing_permissions
  FOR EACH STATEMENT EXECUTE FUNCTION fl10_mark_segments_stale('CONSENT');
CREATE TRIGGER customers_segments_stale AFTER UPDATE OF status, erased_at ON customers
  FOR EACH STATEMENT EXECUTE FUNCTION fl10_mark_segments_stale('ANY');
CREATE TRIGGER catalog_products_segments_stale AFTER INSERT OR UPDATE OR DELETE ON catalog_products
  FOR EACH STATEMENT EXECUTE FUNCTION fl10_mark_segments_stale('CATALOG');
CREATE TRIGGER catalog_collection_members_segments_stale AFTER INSERT OR UPDATE OR DELETE ON catalog_collection_members
  FOR EACH STATEMENT EXECUTE FUNCTION fl10_mark_segments_stale('CATALOG');

-- ---------------------------------------------------------------------------
-- Verified merchant policies (support may only state VERIFIED text)
-- ---------------------------------------------------------------------------
CREATE TABLE merchant_policies (
  store_id uuid NOT NULL,
  policy_id uuid NOT NULL DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('RETURN','REFUND','SHIPPING','WARRANTY')),
  locale varchar(3) NOT NULL CHECK (locale ~ '^[a-z]{2,3}$'),
  version integer NOT NULL CHECK (version >= 1),
  status text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','VERIFIED','ARCHIVED')),
  title varchar(160) NOT NULL CHECK (length(btrim(title)) > 0),
  body varchar(8000) NOT NULL CHECK (length(btrim(body)) > 0),
  created_by uuid,
  verified_by uuid,
  verified_at timestamptz,
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, policy_id),
  UNIQUE (store_id, kind, locale, version),
  FOREIGN KEY (store_id, created_by) REFERENCES merchant_users(store_id, merchant_user_id) ON DELETE SET NULL (created_by),
  FOREIGN KEY (store_id, verified_by) REFERENCES merchant_users(store_id, merchant_user_id) ON DELETE SET NULL (verified_by),
  CHECK (status <> 'VERIFIED' OR verified_at IS NOT NULL)
);
CREATE UNIQUE INDEX merchant_policies_one_verified_uidx ON merchant_policies(store_id, kind, locale) WHERE status = 'VERIFIED';

-- ---------------------------------------------------------------------------
-- Support / SAV
-- ---------------------------------------------------------------------------
CREATE TABLE support_case_counters (
  store_id uuid NOT NULL PRIMARY KEY REFERENCES stores(store_id) ON DELETE CASCADE,
  last_number bigint NOT NULL DEFAULT 0 CHECK (last_number >= 0)
);

CREATE TABLE support_cases (
  store_id uuid NOT NULL,
  case_id uuid NOT NULL DEFAULT gen_random_uuid(),
  case_number bigint NOT NULL CHECK (case_number >= 1),
  customer_id uuid,
  order_id uuid,
  subject varchar(160) NOT NULL CHECK (length(btrim(subject)) > 0),
  category text NOT NULL CHECK (category IN ('ORDER_STATUS','DELIVERY','RETURN','REFUND','PRODUCT','ACCOUNT','OTHER')),
  priority text NOT NULL DEFAULT 'NORMAL' CHECK (priority IN ('LOW','NORMAL','HIGH','URGENT')),
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','WAITING_CUSTOMER','ESCALATED','RESOLVED','CLOSED')),
  escalated boolean NOT NULL DEFAULT false,
  escalation_reason varchar(120),
  origin text NOT NULL CHECK (origin IN ('CUSTOMER','MERCHANT','AGENT_CONFIRMED')),
  assignee_merchant_user_id uuid,
  policy_kind text CHECK (policy_kind IS NULL OR policy_kind IN ('RETURN','REFUND','SHIPPING','WARRANTY')),
  policy_id uuid,
  policy_status text CHECK (policy_status IS NULL OR policy_status IN ('VERIFIED','MISSING')),
  idempotency_key varchar(200) NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  last_customer_message_at timestamptz,
  resolved_at timestamptz,
  closed_at timestamptz,
  retention_expires_at timestamptz,
  redacted_at timestamptz,
  PRIMARY KEY (store_id, case_id),
  UNIQUE (store_id, case_number),
  UNIQUE (store_id, idempotency_key),
  FOREIGN KEY (store_id, customer_id) REFERENCES customers(store_id, customer_id) ON DELETE SET NULL (customer_id),
  FOREIGN KEY (store_id, order_id) REFERENCES customer_orders(store_id, order_id) ON DELETE SET NULL (order_id),
  FOREIGN KEY (store_id, assignee_merchant_user_id) REFERENCES merchant_users(store_id, merchant_user_id)
    ON DELETE SET NULL (assignee_merchant_user_id),
  FOREIGN KEY (store_id, policy_id) REFERENCES merchant_policies(store_id, policy_id) ON DELETE SET NULL (policy_id),
  CHECK (customer_id IS NOT NULL OR redacted_at IS NOT NULL),
  CHECK (status <> 'CLOSED' OR closed_at IS NOT NULL)
);
CREATE INDEX support_cases_inbox_idx ON support_cases(store_id, status, updated_at DESC, case_id);
CREATE INDEX support_cases_customer_idx ON support_cases(store_id, customer_id, created_at DESC);
CREATE INDEX support_cases_assignee_idx ON support_cases(store_id, assignee_merchant_user_id, updated_at DESC);
CREATE INDEX support_cases_retention_idx ON support_cases(store_id, retention_expires_at) WHERE redacted_at IS NULL;

-- Customer-visible conversation.
CREATE TABLE support_case_messages (
  store_id uuid NOT NULL,
  message_id uuid NOT NULL DEFAULT gen_random_uuid(),
  case_id uuid NOT NULL,
  author_kind text NOT NULL CHECK (author_kind IN ('CUSTOMER','MERCHANT','SYSTEM')),
  author_merchant_user_id uuid,
  body varchar(8000) NOT NULL CHECK (length(btrim(body)) > 0),
  idempotency_key varchar(200) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (store_id, message_id),
  UNIQUE (store_id, case_id, idempotency_key),
  FOREIGN KEY (store_id, case_id) REFERENCES support_cases(store_id, case_id) ON DELETE CASCADE,
  FOREIGN KEY (store_id, author_merchant_user_id) REFERENCES merchant_users(store_id, merchant_user_id)
    ON DELETE SET NULL (author_merchant_user_id),
  CHECK (author_kind = 'MERCHANT' OR author_merchant_user_id IS NULL)
);
CREATE INDEX support_case_messages_case_idx ON support_case_messages(store_id, case_id, created_at);

-- Internal notes live in a separate table: customer-facing queries never touch it.
CREATE TABLE support_case_internal_notes (
  store_id uuid NOT NULL,
  note_id uuid NOT NULL DEFAULT gen_random_uuid(),
  case_id uuid NOT NULL,
  author_merchant_user_id uuid,
  body varchar(4000) NOT NULL CHECK (length(btrim(body)) > 0),
  idempotency_key varchar(200) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (store_id, note_id),
  UNIQUE (store_id, case_id, idempotency_key),
  FOREIGN KEY (store_id, case_id) REFERENCES support_cases(store_id, case_id) ON DELETE CASCADE,
  FOREIGN KEY (store_id, author_merchant_user_id) REFERENCES merchant_users(store_id, merchant_user_id)
    ON DELETE SET NULL (author_merchant_user_id)
);
CREATE INDEX support_case_internal_notes_case_idx ON support_case_internal_notes(store_id, case_id, created_at);

-- Append-only audit history (no free text; redaction-safe).
CREATE TABLE support_case_events (
  store_id uuid NOT NULL,
  event_id uuid NOT NULL DEFAULT gen_random_uuid(),
  case_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind ~ '^[A-Z_]{2,40}$'),
  actor_kind text NOT NULL CHECK (actor_kind IN ('CUSTOMER','MERCHANT','SYSTEM','AGENT_CONFIRMED')),
  actor_merchant_user_id uuid,
  from_status text,
  to_status text,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(detail) = 'object' AND pg_column_size(detail) <= 1024),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (store_id, event_id),
  FOREIGN KEY (store_id, case_id) REFERENCES support_cases(store_id, case_id) ON DELETE CASCADE,
  FOREIGN KEY (store_id, actor_merchant_user_id) REFERENCES merchant_users(store_id, merchant_user_id)
    ON DELETE SET NULL (actor_merchant_user_id)
);
CREATE INDEX support_case_events_case_idx ON support_case_events(store_id, case_id, created_at);

-- ---------------------------------------------------------------------------
-- Durable commerce counters (dashboard evidence). checkout_attempts rows expire
-- after minutes and are purged, so prepared checkouts and new visitor sessions
-- are counted per UTC day at write time. Counts only — no identifiers.
-- Coverage starts at the first counted day (reported by the dashboard).
-- ---------------------------------------------------------------------------
CREATE TABLE commerce_daily_counters (
  store_id uuid NOT NULL REFERENCES stores(store_id) ON DELETE CASCADE,
  day date NOT NULL,
  metric text NOT NULL CHECK (metric IN ('SESSION_STARTED','CHECKOUT_PREPARED')),
  value bigint NOT NULL DEFAULT 0 CHECK (value >= 0),
  PRIMARY KEY (store_id, day, metric)
);

CREATE FUNCTION fl10_count_commerce_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Nested branches: PL/pgSQL evaluates every operand, and the two tables
  -- have different columns.
  IF TG_TABLE_NAME = 'checkout_attempts' THEN
    IF NEW.status <> 'PREPARED' THEN RETURN NULL; END IF;
  ELSIF TG_TABLE_NAME = 'visitor_sessions' THEN
    IF NEW.rotated_from IS NOT NULL THEN RETURN NULL; END IF;
  ELSE
    RETURN NULL;
  END IF;
  INSERT INTO commerce_daily_counters (store_id, day, metric, value)
  VALUES (NEW.store_id, (now() AT TIME ZONE 'UTC')::date, TG_ARGV[0], 1)
  ON CONFLICT (store_id, day, metric) DO UPDATE SET value = commerce_daily_counters.value + 1;
  RETURN NULL;
END $$;
CREATE TRIGGER checkout_attempts_daily_counter AFTER INSERT ON checkout_attempts
  FOR EACH ROW EXECUTE FUNCTION fl10_count_commerce_event('CHECKOUT_PREPARED');
CREATE TRIGGER visitor_sessions_daily_counter AFTER INSERT ON visitor_sessions
  FOR EACH ROW EXECUTE FUNCTION fl10_count_commerce_event('SESSION_STARTED');

-- ---------------------------------------------------------------------------
-- RLS + least-privilege grants
-- ---------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['customer_notes','segment_definitions','segment_revisions','segment_evaluations',
    'segment_memberships','merchant_policies','support_case_counters','support_cases','support_case_messages',
    'support_case_internal_notes','support_case_events','commerce_daily_counters']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (store_id = NULLIF(current_setting(''app.store_id'', true), '''')::uuid) WITH CHECK (store_id = NULLIF(current_setting(''app.store_id'', true), '''')::uuid)', t || '_tenant', t);
    EXECUTE format('REVOKE ALL ON %I FROM PUBLIC', t);
    EXECUTE format('REVOKE ALL ON %I FROM vaarg_app', t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, DELETE ON customer_notes TO vaarg_app;
GRANT SELECT, INSERT, UPDATE ON segment_definitions TO vaarg_app;
-- Revisions are immutable.
GRANT SELECT, INSERT ON segment_revisions TO vaarg_app;
GRANT SELECT, INSERT, UPDATE ON segment_evaluations TO vaarg_app;
GRANT SELECT, INSERT, DELETE ON segment_memberships TO vaarg_app;
GRANT SELECT, INSERT, UPDATE ON merchant_policies TO vaarg_app;
GRANT SELECT, INSERT, UPDATE ON support_case_counters TO vaarg_app;
GRANT SELECT, INSERT, UPDATE ON support_cases TO vaarg_app;
GRANT SELECT, INSERT, DELETE ON support_case_messages, support_case_internal_notes TO vaarg_app;
-- Audit history can never be rewritten or deleted by the runtime role.
GRANT SELECT, INSERT ON support_case_events TO vaarg_app;
GRANT SELECT, INSERT, UPDATE ON commerce_daily_counters TO vaarg_app;
