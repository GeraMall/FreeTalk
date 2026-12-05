import { describe, expect, it, vi } from 'vitest';
import type { ServerMessage } from '@freetalk/protocol';
import { RoomError, RoomManager, type PeerConnection } from '../src/room-manager.js';

class FakeConnection implements PeerConnection {
  messages: ServerMessage[] = [];
  closed = false;
  send(message: ServerMessage) {
    this.messages.push(message);
  }
  close() {
    this.closed = true;
  }
}

const room = 'ABCDEFGH2345';
const id = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, '0')}`;

describe('RoomManager', () => {
  it('publishes only the server-authorized Plus badge and updates an expired/revoked badge', () => {
    const manager = new RoomManager(),
      first = Object.assign(new FakeConnection(), { hasPlus: true }),
      second = new FakeConnection();
    manager.create(room, id(1), 'session-123456789', 'One', first, undefined, id(91));
    manager.join(room, id(2), 'session-223456789', 'Two', second, undefined, id(92));
    expect(first.messages.find((message) => message.type === 'joined-room')).toMatchObject({
      participants: [{ hasPlus: true }],
    });
    expect(manager.registeredAccountIds().sort()).toEqual([id(91), id(92)]);
    manager.refreshPlusBadges(new Map([[id(91), false]]));
    expect(second.messages.at(-1)).toMatchObject({
      type: 'participant-updated',
      participant: { id: id(1), hasPlus: false },
    });
  });
  it('sends the limits attached by server authorization only to the joining account', () => {
    const manager = new RoomManager(),
      first = Object.assign(new FakeConnection(), {
        planLimits: {
          maxFileBytes: 20 * 1024 * 1024,
          maxScreenWidth: 1280,
          maxScreenHeight: 720,
          maxScreenFps: 30,
        },
      }),
      second = new FakeConnection();
    manager.create(room, id(1), 'session-123456789', 'One', first);
    manager.join(room, id(2), 'session-223456789', 'Two', second);
    expect(first.messages.find((m) => m.type === 'joined-room')).toMatchObject({
      planLimits: first.planLimits,
    });
    expect(second.messages.find((m) => m.type === 'joined-room')).toMatchObject({
      planLimits: undefined,
    });
  });
  it('gates starting a tablet but broadcasts invitations and shares games with invited peers', () => {
    vi.useFakeTimers();
    try {
      const manager = new RoomManager();
      const host = Object.assign(new FakeConnection(), { canUseActivity: true });
      const guest = new FakeConnection();
      manager.create(room, id(1), 'session-123456789', 'Host', host);
      manager.join(room, id(2), 'session-223456789', 'Guest', guest);
      manager.updateActivity(room, id(2), 0, { kind: 'open' });
      expect(guest.messages.filter((m) => m.type === 'activity-state')).toHaveLength(0);
      manager.updateActivity(room, id(1), 0, { kind: 'open' });
      const invitation = guest.messages.at(-1);
      expect(invitation).toMatchObject({
        type: 'activity-state',
        activity: { open: true, startedBy: id(1), revision: 1 },
      });
      if (invitation?.type !== 'activity-state') throw Error('No invitation');
      expect(invitation.activity.sessionId).toMatch(/^[a-f0-9-]{36}$/);
      vi.advanceTimersByTime(126);
      manager.updateActivity(room, id(2), 1, { kind: 'game', game: 'chess' });
      expect(host.messages.at(-1)).toMatchObject({
        type: 'activity-state',
        activity: { game: { kind: 'chess' }, revision: 2 },
      });
      vi.advanceTimersByTime(126);
      manager.updateActivity(room, id(2), 2, { kind: 'close' });
      expect(host.messages.at(-1)).toMatchObject({ activity: { open: true } });
      manager.updateActivity(room, id(2), 2, { kind: 'move', from: 'e2', to: 'e4' });
      expect(host.messages.at(-1)).toMatchObject({
        activity: { revision: 3, game: { fen: expect.stringContaining('4P3') } },
      });
      const late = new FakeConnection();
      manager.join(room, id(3), 'session-323456789', 'Late', late);
      expect(late.messages.find((m) => m.type === 'joined-room')).toMatchObject({
        activity: { revision: 3, startedBy: id(1) },
      });
    } finally {
      vi.useRealTimers();
    }
  });
  it('broadcasts headphone state and keeps it in late-join and reconnect snapshots', () => {
    const manager = new RoomManager();
    const first = new FakeConnection();
    const second = new FakeConnection();
    manager.create(room, id(1), 'session-123456789', 'One', first);
    manager.join(room, id(2), 'session-223456789', 'Two', second);
    manager.setMuted(room, id(1), false, true);
    expect(second.messages.at(-1)).toEqual({
      type: 'mute-changed',
      participantId: id(1),
      muted: true,
      deafened: true,
    });
    const late = new FakeConnection();
    manager.join(room, id(3), 'session-323456789', 'Three', late);
    const joined = late.messages.find((message) => message.type === 'joined-room');
    if (joined?.type !== 'joined-room') throw new Error('Missing snapshot');
    expect(joined.participants.find((peer) => peer.id === id(1))).toMatchObject({
      muted: true,
      deafened: true,
    });
    const replacement = new FakeConnection();
    expect(manager.join(room, id(1), 'session-123456789', 'One', replacement)).toMatchObject({
      muted: true,
      deafened: true,
    });
    manager.setMuted(room, id(1), false, false);
    expect(second.messages.at(-1)).toMatchObject({ muted: false, deafened: false });
  });

  it('does not replace an authenticated participant with a different account', () => {
    const manager = new RoomManager();
    const original = new FakeConnection();
    manager.create(room, id(1), 'same-session-secret', 'Owner', original, undefined, 'account-1');
    expect(() =>
      manager.join(
        room,
        id(1),
        'same-session-secret',
        'Other',
        new FakeConnection(),
        undefined,
        'account-2',
      ),
    ).toThrow();
    expect(original.closed).toBe(false);
    expect(manager.roomSize(room)).toBe(1);
  });
  it('reports timed-out rooms for persistent call cleanup, once, without ending live rooms', () => {
    const manager = new RoomManager();
    const first = new FakeConnection();
    const second = new FakeConnection();
    manager.create(room, id(1), 'session-123456789', 'One', first);
    manager.join(room, id(2), 'session-223456789', 'Two', second);
    const now = Date.now();
    manager.touch(room, id(2), now + 50_000);
    expect(manager.removeStale(45_000, now + 60_000)).toEqual([]);
    expect(manager.activeRoomIds()).toEqual([room]);
    expect(manager.removeStale(45_000, now + 100_000)).toEqual([room]);
    expect(manager.activeRoomIds()).toEqual([]);
    expect(manager.removeStale(45_000, now + 150_000)).toEqual([]);
  });
  it('keeps an idle creator alive with heartbeat touches and accepts a late friend', () => {
    const manager = new RoomManager();
    const creator = new FakeConnection();
    manager.create(room, id(1), 'session-123456789', 'One', creator);
    const start = Date.now();
    for (let elapsed = 10_000; elapsed <= 180_000; elapsed += 10_000) {
      manager.touch(room, id(1), start + elapsed);
      manager.removeStale(45_000, start + elapsed);
    }
    expect(creator.closed).toBe(false);
    const friend = new FakeConnection();
    manager.join(room, id(2), 'session-223456789', 'Two', friend);
    expect(manager.roomSize(room)).toBe(2);
    expect(friend.messages.some((message) => message.type === 'joined-room')).toBe(true);
  });
  it('creates, joins and relays without storing media', () => {
    const manager = new RoomManager();
    const first = new FakeConnection();
    const second = new FakeConnection();
    manager.create(room, id(1), 'session-123456789', 'One', first);
    manager.join(room, id(2), 'session-223456789', 'Two', second);
    expect(manager.roomSize(room)).toBe(2);
    expect(
      manager.relay(room, id(1), id(2), {
        type: 'offer',
        from: id(1),
        description: { type: 'offer', sdp: 'v=0' },
      }),
    ).toBe(true);
    expect(second.messages.at(-1)?.type).toBe('offer');
  });

  it('shares registered account ids so call avatars can open profiles', () => {
    const manager = new RoomManager();
    const first = new FakeConnection();
    const second = new FakeConnection();
    manager.create(room, id(1), 'session-123456789', 'One', first, 'https://one.test/a', id(11));
    manager.join(room, id(2), 'session-223456789', 'Two', second, 'https://two.test/a', id(12));

    const joined = second.messages.find((message) => message.type === 'joined-room');
    expect(joined?.type === 'joined-room' ? joined.participants : []).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: id(1), accountId: id(11) }),
        expect.objectContaining({ id: id(2), accountId: id(12) }),
      ]),
    );
  });

  it('shares glass changes but retires participant decorations', () => {
    const manager = new RoomManager();
    const first = new FakeConnection();
    const second = new FakeConnection();
    manager.create(
      room,
      id(1),
      'session-123456789',
      'One',
      first,
      undefined,
      undefined,
      undefined,
      'avatar-glass',
      'japan',
    );
    manager.join(room, id(2), 'session-223456789', 'Two', second);

    const joined = second.messages.find((message) => message.type === 'joined-room');
    expect(joined?.type === 'joined-room' ? joined.participants : []).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: id(1), cardDecoration: 'none' }),
        expect.objectContaining({ id: id(2), cardStyle: 'avatar-glass' }),
      ]),
    );
    expect(manager.updateCardAppearance(room, id(1), 'classic', 'russia')).toBe(true);
    expect(second.messages.at(-1)).toMatchObject({
      type: 'participant-updated',
      participant: { id: id(1), cardStyle: 'classic', cardDecoration: 'none' },
    });
  });

  it('enforces the eight participant limit', () => {
    const manager = new RoomManager();
    manager.create(room, id(1), 'session-123456789', 'One', new FakeConnection());
    for (let n = 2; n <= 8; n++)
      manager.join(room, id(n), `session-${n}23456789`, `P${n}`, new FakeConnection());
    expect(() =>
      manager.join(room, id(9), 'session-923456789', 'Nine', new FakeConnection()),
    ).toThrow(RoomError);
  });

  it('deletes an empty room', () => {
    const manager = new RoomManager();
    const connection = new FakeConnection();
    manager.create(room, id(1), 'session-123456789', 'One', connection);
    manager.leave(room, id(1), connection);
    expect(manager.hasRoom(room)).toBe(false);
  });

  it('replaces the same session during reconnect and ignores the stale close', () => {
    const manager = new RoomManager();
    const oldConnection = new FakeConnection();
    const newConnection = new FakeConnection();
    manager.create(room, id(1), 'session-123456789', 'One', oldConnection);
    manager.join(room, id(1), 'session-123456789', 'One', newConnection);
    expect(oldConnection.closed).toBe(true);
    expect(manager.leave(room, id(1), oldConnection)).toBe(false);
    expect(manager.roomSize(room)).toBe(1);
  });

  it('allows only the owner to force-mute another participant', () => {
    const manager = new RoomManager();
    const owner = new FakeConnection();
    const member = new FakeConnection();
    manager.create(room, id(1), 'session-123456789', 'Owner', owner);
    manager.join(room, id(2), 'session-223456789', 'Member', member);

    expect(manager.moderationMute(room, id(2), id(1))).toBe('NOT_OWNER');
    expect(manager.moderationMute(room, id(1), id(2))).toBe('OK');
    expect(member.messages.some((message) => message.type === 'force-mute')).toBe(true);
    expect(
      owner.messages.some(
        (message) =>
          message.type === 'mute-changed' && message.participantId === id(2) && message.muted,
      ),
    ).toBe(true);
  });

  it('gives both participants equal rights in a direct call', () => {
    const manager = new RoomManager();
    const first = new FakeConnection();
    const second = new FakeConnection();
    manager.create(room, id(1), 'session-123456789', 'One', first, undefined, id(11), {
      scope: 'direct',
    });
    manager.join(room, id(2), 'session-223456789', 'Two', second, undefined, id(12), {
      scope: 'direct',
    });

    const joined = second.messages.find((message) => message.type === 'joined-room');
    expect(
      joined?.type === 'joined-room' ? joined.participants.every((item) => !item.isOwner) : false,
    ).toBe(true);
    expect(manager.moderationMute(room, id(1), id(2))).toBe('NOT_OWNER');
    expect(manager.moderationMute(room, id(2), id(1))).toBe('NOT_OWNER');
    expect(manager.recordingStarted(room, id(1))).toBe('OK');
    expect(manager.recordingStarted(room, id(2))).toBe('OK');
  });

  it('assigns group call control only to the group owner account', () => {
    const manager = new RoomManager();
    const member = new FakeConnection();
    const groupOwner = new FakeConnection();
    const authority = { scope: 'group', groupOwnerAccountId: id(12) } as const;
    manager.create(
      room,
      id(1),
      'session-123456789',
      'Member',
      member,
      undefined,
      id(11),
      authority,
    );
    manager.join(
      room,
      id(2),
      'session-223456789',
      'Group owner',
      groupOwner,
      undefined,
      id(12),
      authority,
    );

    const joined = groupOwner.messages.find((message) => message.type === 'joined-room');
    expect(joined?.type === 'joined-room' ? joined.participants : []).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ accountId: id(11), isOwner: false }),
        expect.objectContaining({ accountId: id(12), isOwner: true }),
      ]),
    );
    expect(manager.moderationMute(room, id(1), id(2))).toBe('NOT_OWNER');
    expect(manager.moderationMute(room, id(2), id(1))).toBe('OK');
    expect(manager.recordingStarted(room, id(1))).toBe('NOT_OWNER');
    expect(manager.recordingStarted(room, id(2))).toBe('OK');

    manager.leave(room, id(2), groupOwner);
    expect(manager.recordingStarted(room, id(1))).toBe('NOT_OWNER');
    expect(member.messages.some((message) => message.type === 'owner-changed')).toBe(false);
  });

  it('assigns ownership to the earliest remaining participant', () => {
    const manager = new RoomManager();
    const owner = new FakeConnection();
    const second = new FakeConnection();
    manager.create(room, id(1), 'session-123456789', 'Owner', owner);
    manager.join(room, id(2), 'session-223456789', 'Second', second);
    manager.leave(room, id(1), owner);
    expect(
      second.messages.some(
        (message) => message.type === 'owner-changed' && message.ownerId === id(2),
      ),
    ).toBe(true);
    expect(manager.moderationMute(room, id(2), id(1))).toBe('TARGET_NOT_FOUND');
  });

  it('keeps heartbeat-active participants and removes only stale peers', () => {
    const manager = new RoomManager();
    const owner = new FakeConnection();
    const member = new FakeConnection();
    manager.create(room, id(1), 'session-123456789', 'Owner', owner);
    manager.join(room, id(2), 'session-223456789', 'Member', member);

    manager.touch(room, id(1), 50_000);
    manager.touch(room, id(2), 50_000);
    manager.removeStale(45_000, 90_000);

    expect(manager.roomSize(room)).toBe(2);
    expect(owner.closed).toBe(false);
    expect(member.closed).toBe(false);
  });

  it('transfers ownership when only the owner is stale', () => {
    const manager = new RoomManager();
    const owner = new FakeConnection();
    const member = new FakeConnection();
    manager.create(room, id(1), 'session-123456789', 'Owner', owner);
    manager.join(room, id(2), 'session-223456789', 'Member', member);

    manager.touch(room, id(1), 1_000);
    manager.touch(room, id(2), 50_000);
    manager.removeStale(45_000, 90_000);

    expect(manager.roomSize(room)).toBe(1);
    expect(owner.closed).toBe(true);
    expect(member.closed).toBe(false);
    expect(
      member.messages.some(
        (message) => message.type === 'owner-changed' && message.ownerId === id(2),
      ),
    ).toBe(true);
  });

  it('broadcasts profile changes and limits them to five per five hours', () => {
    const manager = new RoomManager();
    const owner = new FakeConnection();
    const member = new FakeConnection();
    manager.create(room, id(1), 'session-123456789', 'Owner', owner);
    manager.join(room, id(2), 'session-223456789', 'Member', member);
    expect(manager.updateProfile(room, id(2), 'Member 1', undefined, 1_000)).toBe('OK');
    expect(manager.updateProfile(room, id(2), 'Member 2', undefined, 2_000)).toBe('OK');
    expect(manager.updateProfile(room, id(2), 'Member 3', undefined, 3_000)).toBe('OK');
    expect(manager.updateProfile(room, id(2), 'Member 4', undefined, 4_000)).toBe('OK');
    expect(manager.updateProfile(room, id(2), 'Member 5', undefined, 5_000)).toBe('OK');
    expect(manager.updateProfile(room, id(2), 'Member 6', undefined, 6_000)).toBe('RATE_LIMITED');
    expect(
      owner.messages.some(
        (message) =>
          message.type === 'participant-updated' && message.participant.name === 'Member 5',
      ),
    ).toBe(true);
  });

  it('broadcasts reactions but throttles rapid repeats', () => {
    const manager = new RoomManager();
    const owner = new FakeConnection();
    manager.create(room, id(1), 'session-123456789', 'Owner', owner);
    expect(manager.react(room, id(1), id(8), '🎉', 1_000)).toBe(true);
    expect(manager.react(room, id(1), id(9), '🔥', 1_200)).toBe(false);
    expect(owner.messages.some((message) => message.type === 'reaction')).toBe(true);
  });

  it('broadcasts recording starts only when announced by the owner', () => {
    const manager = new RoomManager();
    const owner = new FakeConnection();
    const member = new FakeConnection();
    manager.create(room, id(1), 'session-123456789', 'Owner', owner);
    manager.join(room, id(2), 'session-223456789', 'Member', member);

    expect(manager.recordingStarted(room, id(2), 12_000)).toBe('NOT_OWNER');
    expect(manager.recordingStarted(room, id(1), 12_345)).toBe('OK');
    expect(member.messages.at(-1)).toEqual({
      type: 'recording-started',
      participantId: id(1),
      participantName: 'Owner',
      timestamp: 12_345,
    });
  });

  it('broadcasts room chat in realtime and includes its history for late joiners', () => {
    const manager = new RoomManager();
    const owner = new FakeConnection();
    const member = new FakeConnection();
    manager.create(room, id(1), 'session-123456789', 'Owner', owner);
    expect(manager.chat(room, id(1), id(8), 'Привет', 12_345)).toBe(true);
    expect(
      owner.messages.some(
        (message) =>
          message.type === 'room-chat-message' &&
          message.message.senderName === 'Owner' &&
          message.message.text === 'Привет',
      ),
    ).toBe(true);

    manager.join(room, id(2), 'session-223456789', 'Member', member);
    const joined = member.messages.find((message) => message.type === 'joined-room');
    expect(joined?.type === 'joined-room' ? joined.roomChatMessages : []).toHaveLength(1);
  });

  it('clears ephemeral room chat when the last participant leaves', () => {
    const manager = new RoomManager();
    const first = new FakeConnection();
    manager.create(room, id(1), 'session-123456789', 'Owner', first);
    manager.chat(room, id(1), id(8), 'Не должно сохраниться');
    manager.leave(room, id(1), first);

    const replacement = new FakeConnection();
    manager.create(room, id(2), 'session-223456789', 'New owner', replacement);
    const joined = replacement.messages.find((message) => message.type === 'joined-room');
    expect(joined?.type === 'joined-room' ? joined.roomChatMessages : []).toEqual([]);
  });

  it('keeps only the latest 200 room chat messages', () => {
    const manager = new RoomManager();
    const owner = new FakeConnection();
    manager.create(room, id(1), 'session-123456789', 'Owner', owner);
    for (let index = 1; index <= 205; index += 1)
      manager.chat(room, id(1), id(1_000 + index), `Message ${index}`, index);
    const late = new FakeConnection();
    manager.join(room, id(2), 'session-223456789', 'Late', late);
    const joined = late.messages.find((message) => message.type === 'joined-room');
    const history = joined?.type === 'joined-room' ? (joined.roomChatMessages ?? []) : [];
    expect(history).toHaveLength(200);
    expect(history[0]?.text).toBe('Message 6');
    expect(history.at(-1)?.text).toBe('Message 205');
  });
});
