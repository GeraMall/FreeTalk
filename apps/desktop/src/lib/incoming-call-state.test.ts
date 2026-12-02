import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatRealtimeServerMessage } from '@freetalk/protocol';
import { IncomingCallState } from './incoming-call-state';
type Incoming = Extract<ChatRealtimeServerMessage, { type: 'incoming-call' }>;
const first = '11111111-1111-4111-8111-111111111111';
const second = '22222222-2222-4222-8222-222222222222';
const invitation = (id = first, remaining = 30_000): Incoming => ({
  type: 'incoming-call',
  invitationId: id,
  roomId: 'ABCDEFGH2345',
  inviter: { id: '33333333-3333-4333-8333-333333333333', displayName: 'Друг', avatarUrl: null },
  expiresAt: new Date(Date.now() + remaining).toISOString(),
});
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-02T12:00:00Z'));
});
afterEach(() => vi.useRealTimers());
describe('incoming invitation lifecycle', () => {
  it('recovers a missed incoming event from a live authenticated snapshot', () => {
    const changed = vi.fn(),
      state = new IncomingCallState(changed);
    state.reconcile([invitation()], state.snapshotRevision);
    expect(changed).toHaveBeenCalledWith(expect.objectContaining({ invitationId: first }));
    state.receive(invitation());
    state.reconcile([invitation()], state.snapshotRevision);
    expect(changed).toHaveBeenCalledOnce();
  });
  it('does not revive an accepted or cancelled invitation from late replay', () => {
    const changed = vi.fn(),
      state = new IncomingCallState(changed);
    state.receive(invitation());
    state.receive({ type: 'call-invitation-resolved', invitationId: first, status: 'accepted' });
    state.receive(invitation());
    state.reconcile([invitation()], state.snapshotRevision);
    expect(changed).toHaveBeenCalledTimes(2);
    expect(changed).toHaveBeenLastCalledWith(undefined);
  });
  it('does not let a snapshot started before an incoming event hide it', () => {
    const changed = vi.fn(),
      state = new IncomingCallState(changed);
    const revision = state.snapshotRevision;
    state.receive(invitation());
    state.reconcile([], revision);
    expect(changed).toHaveBeenCalledOnce();
    state.reconcile([], state.snapshotRevision);
    expect(changed).toHaveBeenLastCalledWith(undefined);
  });
  it('preserves the newest call when old packets or old cancellation arrive', () => {
    const changed = vi.fn(),
      state = new IncomingCallState(changed);
    state.receive(invitation(first, 20_000));
    state.receive(invitation(second, 30_000));
    state.receive(invitation(first, 20_000));
    state.receive({ type: 'call-invitation-resolved', invitationId: first, status: 'missed' });
    expect(changed).toHaveBeenCalledTimes(2);
    expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ invitationId: second }));
  });
  it('ignores expired, malformed and unrelated snapshot entries and chooses newest', () => {
    const changed = vi.fn(),
      state = new IncomingCallState(changed);
    state.reconcile(
      [invitation(first, -1), { type: 'ready' }, { invitationId: 'malformed' }, invitation(second)],
      state.snapshotRevision,
    );
    expect(changed).toHaveBeenCalledOnce();
    expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ invitationId: second }));
  });
  it('ignores queued events and snapshots after logout', () => {
    const changed = vi.fn(),
      state = new IncomingCallState(changed);
    state.stop();
    state.receive(invitation());
    state.reconcile([invitation()], state.snapshotRevision);
    expect(changed).not.toHaveBeenCalled();
  });
});
