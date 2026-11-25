import type { PoolClient } from 'pg';

type RoomAccess = {
  allowed: boolean;
  chat_type: 'direct' | 'group' | null;
  group_owner_id: string | null;
};

export async function ensureCallRoomScope(
  db: Pick<PoolClient, 'query'>,
  roomId: string,
  create: boolean,
) {
  // A previous API process may have announced a room after the migration's backfill.
  await db.query(
    `INSERT INTO call_room_scopes(room_id,is_private,chat_id)
     SELECT $1::text,candidate.is_private,candidate.chat_id FROM (
       (SELECT 1 AS priority,chat_id IS NOT NULL AS is_private,chat_id FROM call_sessions
        WHERE room_id=$1::text ORDER BY (ended_at IS NULL) DESC,started_at DESC,id DESC LIMIT 1)
       UNION ALL
       (SELECT 2,true,chat_id FROM messages
        WHERE kind='call' AND metadata->>'roomId'=$1::text
          AND metadata->>'ended' IS DISTINCT FROM 'true' AND NOT (metadata ? 'movedToChatId')
        ORDER BY created_at DESC,id DESC LIMIT 1)
       UNION ALL
       SELECT 3,false,NULL::uuid WHERE $2::boolean
     ) candidate
     WHERE NOT EXISTS (SELECT 1 FROM call_room_scopes WHERE room_id=$1::text)
     ORDER BY candidate.priority LIMIT 1
     ON CONFLICT (room_id) DO NOTHING`,
    [roomId, create],
  );
}

export async function readCallRoomAccess(
  db: Pick<PoolClient, 'query'>,
  roomId: string,
  userId: string,
) {
  const result = await db.query<RoomAccess>(
    `SELECT chat.type AS chat_type,
       (SELECT owner.user_id FROM chat_members owner
        WHERE owner.chat_id=chat.id AND owner.role='owner' AND owner.left_at IS NULL
        LIMIT 1) AS group_owner_id,
       NOT room.is_private OR (chat.id IS NOT NULL AND (
         EXISTS (
           SELECT 1 FROM chat_members member
           WHERE member.chat_id=chat.id AND member.user_id=$2 AND member.left_at IS NULL
         ) OR EXISTS (
           SELECT 1 FROM call_invitations invite
           WHERE invite.call_id=active.id AND invite.room_id=room.room_id
             AND invite.chat_id=chat.id AND invite.invitee_id=$2
             AND (invite.status='accepted' OR (invite.status='pending' AND invite.expires_at>now()))
             AND NOT EXISTS (
               SELECT 1 FROM chat_members former
               WHERE former.chat_id=chat.id AND former.user_id=$2
                 AND former.left_at>=invite.created_at
             )
             AND NOT EXISTS (
               SELECT 1 FROM blocks b
               WHERE (b.blocker_id=$2 AND b.blocked_id=invite.inviter_id)
                  OR (b.blocker_id=invite.inviter_id AND b.blocked_id=$2)
             )
         )
       ) AND (chat.type<>'direct' OR NOT EXISTS (
         SELECT 1 FROM chat_members other JOIN blocks b ON
           (b.blocker_id=$2 AND b.blocked_id=other.user_id)
           OR (b.blocker_id=other.user_id AND b.blocked_id=$2)
         WHERE other.chat_id=chat.id AND other.left_at IS NULL AND other.user_id<>$2
       ))) AS allowed
     FROM call_room_scopes room
     LEFT JOIN LATERAL (
       SELECT id,chat_id FROM call_sessions WHERE room_id=room.room_id AND ended_at IS NULL
       ORDER BY started_at DESC,id DESC LIMIT 1
     ) active ON room.is_private
     LEFT JOIN chats chat ON room.is_private
       AND chat.id=CASE WHEN active.id IS NULL THEN room.chat_id ELSE active.chat_id END
     WHERE room.room_id=$1`,
    [roomId, userId],
  );
  return result.rows[0];
}
