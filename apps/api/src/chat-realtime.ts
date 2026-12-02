import type { WebSocket } from 'ws';
import type { ChatRealtimeServerMessage, PresenceStatus } from '@freetalk/protocol';

export type { ChatRealtimeServerMessage, PresenceStatus } from '@freetalk/protocol';

const MAX_BUFFERED_BYTES = 256 * 1024;
const TERMINAL_INVITATION_TTL_MS = 60_000;
const MAX_TERMINAL_INVITATIONS = 4096;
const MAX_SOCKET_INVITATIONS = 16;
type IncomingCallMessage = Extract<ChatRealtimeServerMessage, { type: 'incoming-call' }>;
interface SocketRegistration {
  userId: string;
}

export class ChatRealtimeHub {
  private readonly socketsByUser = new Map<string, Set<WebSocket>>();
  private readonly statusBySocket = new Map<WebSocket, PresenceStatus>();
  private readonly registrations = new Map<WebSocket, SocketRegistration>();
  private readonly invitationsBySocket = new WeakMap<WebSocket, Map<string, number>>();
  private readonly terminalInvitations = new Map<string, number>();
  private presenceListener?: (userId: string, status: PresenceStatus) => void;

  onPresenceChanged(listener: (userId: string, status: PresenceStatus) => void) {
    this.presenceListener = listener;
  }

  presence(userId: string): PresenceStatus {
    const sockets = this.socketsByUser.get(userId);
    if (!sockets?.size) return 'offline';
    for (const socket of sockets) if (this.statusBySocket.get(socket) === 'online') return 'online';
    for (const socket of sockets) if (this.statusBySocket.get(socket) === 'dnd') return 'dnd';
    for (const socket of sockets) if (this.statusBySocket.get(socket) === 'away') return 'away';
    return 'offline';
  }

  add(userId: string, socket: WebSocket) {
    const previousRegistration = this.registrations.get(socket);
    if (previousRegistration) this.remove(socket, previousRegistration);
    const before = this.presence(userId);
    const sockets = this.socketsByUser.get(userId) ?? new Set<WebSocket>();
    sockets.add(socket);
    this.statusBySocket.set(socket, 'online');
    this.socketsByUser.set(userId, sockets);
    const registration = { userId };
    this.registrations.set(socket, registration);
    this.invitationsBySocket.set(socket, new Map());
    this.emitPresenceChange(userId, before);
    return () => this.remove(socket, registration);
  }

  private remove(socket: WebSocket, registration: SocketRegistration) {
    if (this.registrations.get(socket) !== registration) return;
    const { userId } = registration;
    const before = this.presence(userId);
    const sockets = this.socketsByUser.get(userId);
    sockets?.delete(socket);
    if (sockets?.size === 0) this.socketsByUser.delete(userId);
    this.statusBySocket.delete(socket);
    this.registrations.delete(socket);
    this.invitationsBySocket.delete(socket);
    this.emitPresenceChange(userId, before);
  }

  setPresence(userId: string, socket: WebSocket, status: PresenceStatus) {
    if (!this.socketsByUser.get(userId)?.has(socket)) return;
    const before = this.presence(userId);
    this.statusBySocket.set(socket, status);
    this.emitPresenceChange(userId, before);
  }

  private emitPresenceChange(userId: string, before: PresenceStatus) {
    const after = this.presence(userId);
    if (after !== before) this.presenceListener?.(userId, after);
  }

  publish(userIds: Iterable<string>, event: ChatRealtimeServerMessage) {
    if (event.type === 'call-invitation-resolved') {
      this.pruneTerminalInvitations();
      this.terminalInvitations.delete(event.invitationId);
      if (this.terminalInvitations.size >= MAX_TERMINAL_INVITATIONS)
        this.terminalInvitations.delete(this.terminalInvitations.keys().next().value!);
      this.terminalInvitations.set(event.invitationId, Date.now() + TERMINAL_INVITATION_TTL_MS);
    }
    const payload = JSON.stringify(event);
    for (const userId of new Set(userIds)) {
      for (const socket of this.socketsByUser.get(userId) ?? []) {
        this.deliver(socket, event, payload);
      }
    }
  }

  /** Replay only to this still-authenticated registration, never to its other devices. */
  async replayPending(
    userId: string,
    socket: WebSocket,
    readInvitations: () => Promise<IncomingCallMessage[]>,
  ) {
    const registration = this.registrations.get(socket);
    if (!registration || registration.userId !== userId) return;
    const invitations = await readInvitations();
    if (this.registrations.get(socket) !== registration) return;
    for (const invitation of invitations) this.deliver(socket, invitation);
  }

  private pruneTerminalInvitations() {
    const now = Date.now();
    for (const [id, expiresAt] of this.terminalInvitations)
      if (expiresAt <= now) this.terminalInvitations.delete(id);
  }

  private deliver(socket: WebSocket, event: ChatRealtimeServerMessage, payload?: string) {
    if (socket.readyState !== 1) return;
    let delivered: Map<string, number> | undefined;
    let expiresAt = 0;
    if (event.type === 'incoming-call') {
      this.pruneTerminalInvitations();
      expiresAt = Date.parse(event.expiresAt);
      if (
        !Number.isFinite(expiresAt) ||
        expiresAt <= Date.now() ||
        this.terminalInvitations.has(event.invitationId)
      )
        return;
      delivered = this.invitationsBySocket.get(socket);
      if (!delivered) return;
      for (const [id, end] of delivered) if (end <= Date.now()) delivered.delete(id);
      if (delivered.has(event.invitationId)) return;
    }
    if (socket.bufferedAmount > MAX_BUFFERED_BYTES) {
      socket.close(1013, 'Client is too slow');
      return;
    }
    try {
      socket.send(payload ?? JSON.stringify(event));
      if (event.type === 'incoming-call' && delivered) {
        if (delivered.size >= MAX_SOCKET_INVITATIONS)
          delivered.delete(delivered.keys().next().value!);
        delivered.set(event.invitationId, expiresAt);
      }
    } catch {
      try {
        socket.close(1011, 'Realtime delivery failed');
      } catch {
        // The close event removes this socket; keep delivering to other members.
      }
    }
  }

  connectionCount() {
    let count = 0;
    for (const sockets of this.socketsByUser.values()) count += sockets.size;
    return count;
  }
}

export const chatRealtimeHub = new ChatRealtimeHub();
