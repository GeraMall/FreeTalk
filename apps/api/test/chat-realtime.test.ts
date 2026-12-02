import { describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import { ChatRealtimeHub } from '../src/chat-realtime.js';

function fakeSocket(bufferedAmount = 0) {
  return {
    readyState: 1,
    bufferedAmount,
    send: vi.fn(),
    close: vi.fn(),
  } as unknown as WebSocket;
}

describe('ChatRealtimeHub', () => {
  it('delivers a chat event only to intended users and removes closed connections', () => {
    const hub = new ChatRealtimeHub();
    const first = fakeSocket();
    const second = fakeSocket();
    const removeFirst = hub.add('user-a', first);
    hub.add('user-b', second);

    hub.publish(['user-a'], { type: 'history-cleared', chatId: crypto.randomUUID() });
    expect(first.send).toHaveBeenCalledOnce();
    expect(second.send).not.toHaveBeenCalled();

    removeFirst();
    expect(hub.connectionCount()).toBe(1);
  });

  it('disconnects a slow consumer instead of growing its memory buffer', () => {
    const hub = new ChatRealtimeHub();
    const socket = fakeSocket(300 * 1024);
    hub.add('user-a', socket);
    hub.publish(['user-a'], { type: 'history-cleared', chatId: crypto.randomUUID() });
    expect(socket.send).not.toHaveBeenCalled();
    expect(socket.close).toHaveBeenCalledWith(1013, 'Client is too slow');
  });

  it('aggregates online, away, dnd and invisible devices', () => {
    const hub = new ChatRealtimeHub();
    const changes = vi.fn();
    hub.onPresenceChanged(changes);
    const desktop = fakeSocket();
    const laptop = fakeSocket();
    const removeDesktop = hub.add('user-a', desktop);
    const removeLaptop = hub.add('user-a', laptop);

    expect(hub.presence('user-a')).toBe('online');
    hub.setPresence('user-a', desktop, 'away');
    expect(hub.presence('user-a')).toBe('online');
    hub.setPresence('user-a', laptop, 'away');
    expect(hub.presence('user-a')).toBe('away');
    hub.setPresence('user-a', desktop, 'dnd');
    expect(hub.presence('user-a')).toBe('dnd');
    hub.setPresence('user-a', desktop, 'offline');
    hub.setPresence('user-a', laptop, 'offline');
    expect(hub.presence('user-a')).toBe('offline');
    removeDesktop();
    expect(hub.presence('user-a')).toBe('offline');
    removeLaptop();
    expect(hub.presence('user-a')).toBe('offline');
    expect(changes).toHaveBeenCalledWith('user-a', 'offline');
  });

  it('replays pending calls only to the reconnecting socket after ready and deduplicates live delivery', async () => {
    const hub = new ChatRealtimeHub();
    const socket = fakeSocket();
    const otherDevice = fakeSocket();
    const otherUser = fakeSocket();
    hub.add('recipient', socket);
    hub.add('recipient', otherDevice);
    hub.add('unrelated', otherUser);
    const invitation = incoming();
    socket.send(JSON.stringify({ type: 'ready' }));
    await hub.replayPending('recipient', socket, async () => [invitation]);
    expect(socket.send).toHaveBeenNthCalledWith(1, JSON.stringify({ type: 'ready' }));
    expect(socket.send).toHaveBeenNthCalledWith(2, JSON.stringify(invitation));
    expect(otherDevice.send).not.toHaveBeenCalled();
    expect(otherUser.send).not.toHaveBeenCalled();
    hub.publish(['recipient'], invitation);
    expect(socket.send).toHaveBeenCalledTimes(2);
    expect(otherDevice.send).toHaveBeenCalledOnce();
  });

  it('cannot resurrect a call resolved while the pending query was in flight', async () => {
    const hub = new ChatRealtimeHub();
    const socket = fakeSocket();
    hub.add('recipient', socket);
    const invitation = incoming();
    let complete!: (rows: [typeof invitation]) => void;
    const replay = hub.replayPending(
      'recipient',
      socket,
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    hub.publish(['recipient'], {
      type: 'call-invitation-resolved',
      invitationId: invitation.invitationId,
      status: 'accepted',
    });
    complete([invitation]);
    await replay;
    hub.publish(['recipient'], invitation);
    expect(socket.send).toHaveBeenCalledOnce();
    expect(JSON.parse(vi.mocked(socket.send).mock.calls[0]![0] as string).type).toBe(
      'call-invitation-resolved',
    );
  });

  it('fences closed or replaced account registrations and rejects cross-user replay requests', async () => {
    const hub = new ChatRealtimeHub();
    const socket = fakeSocket();
    const remove = hub.add('old-user', socket);
    const invitation = incoming();
    let complete!: (rows: [typeof invitation]) => void;
    const replay = hub.replayPending(
      'old-user',
      socket,
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    remove();
    hub.add('new-user', socket);
    complete([invitation]);
    await replay;
    const query = vi.fn(async () => [invitation]);
    await hub.replayPending('old-user', socket, query);
    expect(query).not.toHaveBeenCalled();
    expect(socket.send).not.toHaveBeenCalled();
  });

  it('does not deliver an expired snapshot and does not let a retired cleanup remove a new registration', async () => {
    const hub = new ChatRealtimeHub();
    const socket = fakeSocket();
    const oldRemove = hub.add('recipient', socket);
    hub.add('recipient', socket);
    oldRemove();
    await hub.replayPending('recipient', socket, async () => [
      incoming(new Date(Date.now() - 1).toISOString()),
    ]);
    expect(socket.send).not.toHaveBeenCalled();
    expect(hub.connectionCount()).toBe(1);
  });

  it('bounds terminal memory and retires the cancellation fence after its invitation window', () => {
    vi.useFakeTimers();
    try {
      const hub = new ChatRealtimeHub();
      const socket = fakeSocket();
      hub.add('recipient', socket);
      for (let i = 0; i < 4200; i++)
        hub.publish([], {
          type: 'call-invitation-resolved',
          invitationId: `resolved-${i}`,
          status: 'missed',
        });
      const invitation = incoming();
      hub.publish(['recipient'], { ...invitation, invitationId: 'resolved-0' });
      expect(socket.send).toHaveBeenCalledOnce();
      hub.publish(['recipient'], { ...invitation, invitationId: 'resolved-4199' });
      expect(socket.send).toHaveBeenCalledOnce();
      vi.mocked(socket.send).mockClear();
      hub.publish([], {
        type: 'call-invitation-resolved',
        invitationId: invitation.invitationId,
        status: 'declined',
      });
      hub.publish(['recipient'], invitation);
      expect(socket.send).not.toHaveBeenCalled();
      vi.advanceTimersByTime(60_001);
      hub.publish(['recipient'], {
        ...invitation,
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
      });
      expect(socket.send).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});

function incoming(expiresAt = new Date(Date.now() + 30_000).toISOString()) {
  return {
    type: 'incoming-call' as const,
    invitationId: '11111111-1111-4111-8111-111111111111',
    roomId: 'ABCDEFGHJKLM',
    inviter: { id: '22222222-2222-4222-8222-222222222222', displayName: 'Caller', avatarUrl: null },
    expiresAt,
  };
}
