CREATE TABLE merchant_invitations (
  invitation_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid NOT NULL REFERENCES stores(store_id) ON DELETE CASCADE,
  inviter_id uuid NOT NULL,
  email varchar(320) NOT NULL,
  role merchant_role NOT NULL CHECK (role IN ('marketing', 'support')),
  token_hash char(64) NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (store_id, inviter_id) REFERENCES merchant_users(store_id, merchant_user_id)
);
CREATE UNIQUE INDEX merchant_invitations_token_idx ON merchant_invitations(store_id, token_hash);
CREATE INDEX merchant_invitations_store_idx ON merchant_invitations(store_id, created_at DESC);
ALTER TABLE merchant_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE merchant_invitations FORCE ROW LEVEL SECURITY;
CREATE POLICY merchant_invitations_tenant ON merchant_invitations
  USING (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid)
  WITH CHECK (store_id = NULLIF(current_setting('app.store_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON merchant_invitations TO vaarg_app;
