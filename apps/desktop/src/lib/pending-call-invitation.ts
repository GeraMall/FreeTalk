import { ROOM_CODE_PATTERN } from '@freetalk/config';
import type { IncomingCallInvitation } from '../components/IncomingCallDialog';
import { accountClient } from './api-client';

export async function pendingCallInvitation(
  id: string,
  userId: string,
): Promise<IncomingCallInvitation | undefined> {
  id = id.toLowerCase();
  if (accountClient.user?.id !== userId) return;
  const { invitation } = await accountClient.request<{
    invitation: {
      id: string;
      callUUID: string;
      recipientId: string;
      status: string;
      roomId: string;
      expiresAt: string;
      inviter: { id: string; displayName: string; avatarUrl: string | null };
    };
  }>(`/v1/call-invitations/${encodeURIComponent(id)}`);
  if (
    accountClient.user?.id !== userId ||
    invitation.id.toLowerCase() !== id ||
    invitation.callUUID.toLowerCase() !== id ||
    invitation.recipientId !== userId ||
    invitation.status !== 'pending' ||
    !ROOM_CODE_PATTERN.test(invitation.roomId) ||
    !Number.isFinite(Date.parse(invitation.expiresAt)) ||
    Date.parse(invitation.expiresAt) <= Date.now()
  )
    return;
  return {
    invitationId: id,
    roomId: invitation.roomId,
    inviter: invitation.inviter,
    expiresAt: invitation.expiresAt,
  };
}
