import type { ChatRealtimeServerMessage } from '@freetalk/protocol';
import { db } from './db.js';
import { publicApiUrl } from './env.js';
import { liveInvitationSql, resolveUnavailableCallInvitations } from './call-invitation-state.js';

export type IncomingCallMessage = Extract<ChatRealtimeServerMessage, { type: 'incoming-call' }>;

/** Only the authenticated recipient may recover invitations missed during reconnect. */
export async function readPendingCallInvitations(
  inviteeId: string,
): Promise<IncomingCallMessage[]> {
  await resolveUnavailableCallInvitations({ inviteeId });
  const result = await db.query<{
    id: string;
    room_id: string;
    inviter_id: string;
    display_name: string;
    has_avatar: boolean;
    expires_at: Date;
  }>(
    `SELECT pending.* FROM (
       SELECT invitation.id,invitation.room_id,invitation.inviter_id,
         caller.display_name,caller.avatar_data IS NOT NULL AS has_avatar,
         invitation.expires_at,invitation.created_at
       FROM call_invitations invitation JOIN users caller ON caller.id=invitation.inviter_id
       WHERE invitation.invitee_id=$1 AND invitation.status='pending' AND (${liveInvitationSql})
       ORDER BY invitation.created_at DESC,invitation.id DESC LIMIT 8
     ) pending ORDER BY pending.created_at,pending.id`,
    [inviteeId],
  );
  return result.rows.map((row) => ({
    type: 'incoming-call',
    invitationId: row.id,
    roomId: row.room_id,
    inviter: {
      id: row.inviter_id,
      displayName: row.display_name,
      avatarUrl: row.has_avatar ? publicApiUrl(`/v1/users/${row.inviter_id}/avatar`) : null,
    },
    expiresAt: row.expires_at.toISOString(),
  }));
}
