import { db } from './db.js';
import { chatRealtimeHub } from './chat-realtime.js';

// Shared by wake-up reconciliation, accepting an invitation and APNs delivery.
// An invite can grant access without membership, but never after explicit removal.
export const liveInvitationSql = `
  invitation.expires_at>now()
  AND EXISTS (
    SELECT 1 FROM call_sessions active_call
    JOIN call_participants caller ON caller.call_id=active_call.id
    WHERE active_call.id=invitation.call_id AND active_call.room_id=invitation.room_id
      AND active_call.ended_at IS NULL AND caller.user_id=invitation.inviter_id
      AND caller.left_at IS NULL
      AND (active_call.chat_id IS NULL OR active_call.chat_id=invitation.chat_id)
  )
  AND NOT EXISTS (
    SELECT 1 FROM chat_members former WHERE former.chat_id=invitation.chat_id
      AND ((former.user_id=invitation.invitee_id AND former.left_at>=invitation.created_at)
        OR (former.user_id=invitation.inviter_id AND former.left_at IS NOT NULL))
  )
  AND NOT EXISTS (
    SELECT 1 FROM blocks blocked
    WHERE (blocked.blocker_id=invitation.invitee_id AND blocked.blocked_id=invitation.inviter_id)
       OR (blocked.blocker_id=invitation.inviter_id AND blocked.blocked_id=invitation.invitee_id)
  )
  AND EXISTS (SELECT 1 FROM users caller WHERE caller.id=invitation.inviter_id AND caller.deleted_at IS NULL)
  AND EXISTS (SELECT 1 FROM users recipient WHERE recipient.id=invitation.invitee_id AND recipient.deleted_at IS NULL)
`;

export async function resolveUnavailableCallInvitations(
  scope: { roomId?: string; invitationId?: string; inviteeId?: string } = {},
) {
  const expired = await db.query<{
    id: string;
    room_id: string;
    inviter_id: string;
    invitee_id: string;
  }>(
    `WITH due AS (
       SELECT invitation.id FROM call_invitations invitation
       WHERE invitation.status='pending' AND NOT (${liveInvitationSql})
         AND ($1::text IS NULL OR invitation.room_id=$1::text)
         AND ($2::uuid IS NULL OR invitation.id=$2::uuid)
         AND ($3::uuid IS NULL OR invitation.invitee_id=$3::uuid)
       FOR UPDATE OF invitation SKIP LOCKED
     ) UPDATE call_invitations invitation SET status='missed',responded_at=now()
       FROM due WHERE invitation.id=due.id AND invitation.status='pending'
       RETURNING invitation.id,invitation.room_id,invitation.inviter_id,invitation.invitee_id`,
    [scope.roomId ?? null, scope.invitationId ?? null, scope.inviteeId ?? null],
  );
  for (const invitation of expired.rows) {
    chatRealtimeHub.publish([invitation.invitee_id], {
      type: 'call-invitation-resolved',
      invitationId: invitation.id,
      status: 'missed',
    });
    chatRealtimeHub.publish([invitation.inviter_id], {
      type: 'call-invitation-resolved',
      invitationId: invitation.id,
      status: 'missed',
      roomId: invitation.room_id,
      inviteeId: invitation.invitee_id,
    });
  }
  return expired.rowCount ?? 0;
}
