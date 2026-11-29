// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { accountClient } from './api-client';
import { pendingCallInvitation } from './pending-call-invitation';
const user = '11111111-1111-4111-8111-111111111111',
  id = '22222222-2222-4222-8222-222222222222';
const current = () => ({
  invitation: {
    id,
    callUUID: id,
    recipientId: user,
    status: 'pending',
    roomId: 'ABCDEFGHJKLM',
    expiresAt: new Date(Date.now() + 30000).toISOString(),
    inviter: { id: '33333333-3333-4333-8333-333333333333', displayName: 'Макс', avatarUrl: null },
  },
});
beforeEach(() => {
  accountClient.user = { id: user } as never;
});
afterEach(() => {
  accountClient.user = undefined;
  vi.restoreAllMocks();
});
it('uses authoritative recipient/call state before exposing a notification action', async () => {
  const request = vi.spyOn(accountClient, 'request').mockResolvedValue(current());
  expect(await pendingCallInvitation(id, user)).toMatchObject({
    invitationId: id,
    roomId: 'ABCDEFGHJKLM',
  });
  expect(request).toHaveBeenCalledWith(`/v1/call-invitations/${id}`);
});
it.each(['accepted', 'declined', 'missed'])(
  'does not accept a notification for a %s invitation',
  async (status) => {
    const value = current();
    value.invitation.status = status;
    vi.spyOn(accountClient, 'request').mockResolvedValue(value);
    expect(await pendingCallInvitation(id, user)).toBeUndefined();
  },
);
it.each(['expired', 'wrong-recipient', 'wrong-call', 'invalid-room'])(
  'rejects a stale or mismatched notification: %s',
  async (reason) => {
    const value = current();
    if (reason === 'expired') value.invitation.expiresAt = new Date(Date.now() - 1).toISOString();
    if (reason === 'wrong-recipient') value.invitation.recipientId = 'another-account';
    if (reason === 'wrong-call') value.invitation.callUUID = 'another-call';
    if (reason === 'invalid-room') value.invitation.roomId = '../somewhere';
    vi.spyOn(accountClient, 'request').mockResolvedValue(value);
    expect(await pendingCallInvitation(id, user)).toBeUndefined();
  },
);
it('ignores an old account response after switching accounts', async () => {
  let complete!: (value: ReturnType<typeof current>) => void;
  vi.spyOn(accountClient, 'request').mockImplementation(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }) as never,
  );
  const pending = pendingCallInvitation(id, user);
  accountClient.user = { id: 'another-user' } as never;
  complete(current());
  expect(await pending).toBeUndefined();
});
