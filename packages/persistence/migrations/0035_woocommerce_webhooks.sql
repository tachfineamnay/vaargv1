-- A webhook received during a sweep keeps its result stale until a later sweep.
ALTER TABLE catalog_imports ADD COLUMN last_webhook_at timestamptz;
