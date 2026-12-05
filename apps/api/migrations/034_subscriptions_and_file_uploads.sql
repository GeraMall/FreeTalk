BEGIN;

CREATE TABLE user_subscriptions (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz,
  lifetime boolean NOT NULL DEFAULT false,
  granted_by uuid REFERENCES users(id) ON DELETE SET NULL,
  reason varchar(500) NOT NULL,
  revoked_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((lifetime AND expires_at IS NULL) OR (NOT lifetime AND expires_at IS NOT NULL AND isfinite(expires_at)))
);

CREATE TABLE subscription_grant_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign varchar(80) NOT NULL UNIQUE,
  snapshot_sha256 char(64) NOT NULL UNIQUE,
  actor_id uuid REFERENCES users(id) ON DELETE SET NULL,
  cutoff_at timestamptz NOT NULL,
  user_count integer NOT NULL CHECK (user_count>=0),
  reason varchar(500) NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE subscription_audit (
  id bigserial PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  actor_id uuid REFERENCES users(id) ON DELETE SET NULL,
  action varchar(16) NOT NULL CHECK (action IN ('grant','revoke')),
  expires_at timestamptz,
  lifetime boolean NOT NULL DEFAULT false,
  batch_id uuid REFERENCES subscription_grant_batches(id),
  reason varchar(500) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((action='revoke' AND NOT lifetime AND expires_at IS NULL) OR
    (action='grant' AND ((lifetime AND expires_at IS NULL) OR (NOT lifetime AND expires_at IS NOT NULL AND isfinite(expires_at)))))
);
CREATE INDEX subscription_audit_user_idx ON subscription_audit(user_id, created_at DESC);
CREATE UNIQUE INDEX subscription_audit_batch_user_idx ON subscription_audit(batch_id,user_id) WHERE batch_id IS NOT NULL;

CREATE TABLE chat_file_uploads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  chat_id uuid NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  filename varchar(255) NOT NULL,
  mime varchar(255) NOT NULL,
  size integer NOT NULL CHECK (size BETWEEN 1 AND 1073741824),
  received_size integer NOT NULL DEFAULT 0 CHECK (received_size >= 0 AND received_size <= size),
  caption varchar(1000) NOT NULL DEFAULT '',
  reply_to_message_id uuid,
  message_id uuid REFERENCES messages(id) ON DELETE SET NULL,
  status varchar(16) NOT NULL DEFAULT 'active' CHECK (status IN ('active','complete')),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '24 hours',
  CHECK ((status='active' AND message_id IS NULL) OR status='complete')
);
CREATE INDEX chat_file_uploads_active_user_idx ON chat_file_uploads(user_id, expires_at) WHERE status='active';

ALTER TABLE message_files ALTER COLUMN data DROP NOT NULL;
ALTER TABLE message_files ADD COLUMN storage_key uuid UNIQUE REFERENCES chat_file_uploads(id);
ALTER TABLE message_files DROP CONSTRAINT message_files_size_check;
ALTER TABLE message_files DROP CONSTRAINT message_files_check;
ALTER TABLE message_files ADD CONSTRAINT message_files_size_check CHECK (size BETWEEN 1 AND 1073741824);
ALTER TABLE message_files ADD CONSTRAINT message_files_storage_check CHECK (
  (data IS NOT NULL AND storage_key IS NULL AND octet_length(data)=size AND size <= 31457280)
  OR (data IS NULL AND storage_key IS NOT NULL)
);

CREATE TABLE file_download_tickets (
  token_hash bytea PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  message_id uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX file_download_tickets_expiry_idx ON file_download_tickets(expires_at);

COMMIT;
