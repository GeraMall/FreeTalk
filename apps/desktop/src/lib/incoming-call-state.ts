import { parseChatRealtimeServerMessage, type ChatRealtimeServerMessage } from '@freetalk/protocol';
import type { IncomingCallInvitation } from '../components/IncomingCallDialog';

type Incoming = Extract<ChatRealtimeServerMessage, { type: 'incoming-call' }>;
type Resolved = Extract<ChatRealtimeServerMessage, { type: 'call-invitation-resolved' }>;

/** Realtime and restored snapshots share one account-scoped call lifecycle. */
export class IncomingCallState {
  private current?: IncomingCallInvitation;
  private terminal = new Map<string, number>();
  private revision = 0;
  private stopped = false;

  constructor(private readonly changed: (invitation: IncomingCallInvitation | undefined) => void) {}

  get snapshotRevision() {
    return this.revision;
  }

  receive(event: Incoming | Resolved) {
    if (this.stopped) return;
    this.revision += 1;
    if (event.type === 'call-invitation-resolved') this.resolve(event.invitationId);
    else this.incoming(event);
  }

  reconcile(values: unknown[], revision: number) {
    // A socket event that arrived during HTTP is more recent than its snapshot.
    if (this.stopped || revision !== this.revision) return;
    const candidates = values
      .flatMap((value) => {
        try {
          const message = parseChatRealtimeServerMessage(JSON.stringify(value));
          return message.type === 'incoming-call' && this.live(message) ? [message] : [];
        } catch {
          return [];
        }
      })
      .sort((a, b) => Date.parse(b.expiresAt) - Date.parse(a.expiresAt));
    const next = candidates[0];
    if (next) this.incoming(next);
    else if (this.current) this.resolve(this.current.invitationId);
  }

  resolve(id: string) {
    if (this.stopped) return;
    this.revision += 1;
    const now = Date.now();
    for (const [key, expiry] of this.terminal) if (expiry <= now) this.terminal.delete(key);
    if (this.terminal.size >= 256) this.terminal.delete(this.terminal.keys().next().value!);
    this.terminal.set(id, now + 60_000);
    if (this.current?.invitationId === id) {
      this.current = undefined;
      this.changed(undefined);
    }
  }

  stop() {
    this.stopped = true;
    this.current = undefined;
    this.terminal.clear();
  }

  private live(invitation: IncomingCallInvitation) {
    return (
      Date.parse(invitation.expiresAt) > Date.now() &&
      (this.terminal.get(invitation.invitationId) ?? 0) <= Date.now()
    );
  }

  private incoming(event: Incoming) {
    if (!this.live(event) || this.current?.invitationId === event.invitationId) return;
    if (this.current && Date.parse(this.current.expiresAt) > Date.parse(event.expiresAt)) return;
    this.revision += 1;
    this.current = {
      invitationId: event.invitationId,
      roomId: event.roomId,
      inviter: event.inviter,
      expiresAt: event.expiresAt,
    };
    this.changed(this.current);
  }
}
