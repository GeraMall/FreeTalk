-- An answer cancelled before joining may only be compensated by the session
-- that accepted it, never another device signed into the same account.
ALTER TABLE call_invitations ADD COLUMN accepted_session_id uuid
  REFERENCES sessions(id) ON DELETE SET NULL;

CREATE TABLE apple_voip_devices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL UNIQUE REFERENCES sessions(id) ON DELETE CASCADE,
  token varchar(512) NOT NULL CHECK (
    token ~ '^[0-9a-f]+$' AND length(token) BETWEEN 32 AND 512 AND length(token) % 2 = 0
  ),
  environment varchar(10) NOT NULL CHECK (environment IN ('sandbox','production')),
  generation uuid NOT NULL DEFAULT gen_random_uuid(),
  registered_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(environment,token)
);

-- A repeated invitation or token registration must not produce another incoming
-- CallKit notification for the same invitation/device. Failed sends are not
-- retried: APNs may already have accepted a request whose response was lost.
CREATE TABLE apple_voip_deliveries (
  invitation_id uuid NOT NULL REFERENCES call_invitations(id) ON DELETE CASCADE,
  device_id uuid NOT NULL REFERENCES apple_voip_devices(id) ON DELETE CASCADE,
  generation uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(invitation_id,device_id)
);
CREATE INDEX apple_voip_deliveries_created_idx ON apple_voip_deliveries(created_at);

-- Revocation invalidates registration even if a client cannot send DELETE.
CREATE FUNCTION revoke_apple_voip_devices() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.revoked_at IS NOT NULL THEN
    DELETE FROM apple_voip_devices WHERE session_id=NEW.id;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER sessions_revoke_apple_voip_devices AFTER UPDATE OF revoked_at ON sessions
FOR EACH ROW EXECUTE FUNCTION revoke_apple_voip_devices();
