CREATE TABLE IF NOT EXISTS call_room_scopes (
  room_id varchar(32) PRIMARY KEY,
  is_private boolean NOT NULL,
  chat_id uuid REFERENCES chats(id) ON DELETE SET NULL,
  CHECK (is_private OR chat_id IS NULL)
);

-- Prefer the current session, including direct calls that moved to a group.
INSERT INTO call_room_scopes(room_id, is_private, chat_id)
SELECT DISTINCT ON (room_id) room_id, chat_id IS NOT NULL, chat_id
FROM call_sessions
ORDER BY room_id, (ended_at IS NULL) DESC, started_at DESC, id DESC
ON CONFLICT (room_id) DO NOTHING;

-- Older clients announce the call before opening the signaling connection.
INSERT INTO call_room_scopes(room_id, is_private, chat_id)
SELECT DISTINCT ON (metadata->>'roomId') metadata->>'roomId', true, chat_id
FROM messages
WHERE kind='call' AND jsonb_typeof(metadata->'roomId')='string'
  AND length(metadata->>'roomId') BETWEEN 8 AND 32
  AND metadata->>'ended' IS DISTINCT FROM 'true'
  AND NOT (metadata ? 'movedToChatId')
ORDER BY metadata->>'roomId', created_at DESC, id DESC
ON CONFLICT (room_id) DO NOTHING;

CREATE INDEX IF NOT EXISTS call_sessions_room_started_idx
ON call_sessions(room_id, started_at DESC, id DESC);
