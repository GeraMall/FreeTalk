import {
  parseChatRealtimeServerMessage,
  type ChatRealtimeServerMessage,
  type PresenceStatus,
} from '@freetalk/protocol';
import { accountClient, accountRealtimeUrl } from './api-client';
import { selfPresence } from './self-presence';
import { emitChatInteraction } from './chat-interactions';
import { signalSubscriptionRefresh } from './subscription-events';
import {
  createAccountSocket,
  type SignalSocket,
  type SignalCloseDetails,
} from './signaling-transport';
import {
  ACCOUNT_PRESENCE_EVENT,
  CALL_ACTIVITY_EVENT,
  VOICE_ACTIVITY_EVENT,
} from './presence-activity';
import {
  getPresenceMode,
  PRESENCE_MODE_EVENT,
  resolvePresence,
  type PresenceMode,
} from './presence-preference';

const MAX_RECONNECT_DELAY_MS = 30_000;
const CONNECT_TIMEOUT_MS = 10_000;
export const AWAY_AFTER_MS = 5 * 60 * 1_000;

export class ChatRealtimeClient {
  private socket?: SignalSocket;
  private generation = 0;
  private retryTimer?: number;
  private stopped = true;
  private attempt = 0;
  private lastActivityAt = Date.now();
  private lastActivitySignalAt = 0;
  private awayTimer?: number;
  private currentPresence: PresenceStatus = 'offline';
  private presenceMode: PresenceMode = getPresenceMode();
  private authenticated = false;
  private connecting = false;
  private selfPresenceSubscription?: ReturnType<typeof selfPresence.subscribe>;

  constructor(
    private readonly onEvent: (event: ChatRealtimeServerMessage) => void,
    private readonly onSelfPresence?: (status: PresenceStatus) => void,
    private readonly onReady?: () => void,
  ) {}

  get connected() {
    return !this.stopped && this.authenticated;
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.selfPresenceSubscription = selfPresence.subscribe(
      accountClient.user?.id ?? 'local-account',
      this.onSelfPresence,
    );
    this.attachActivityListeners();
    window.addEventListener(PRESENCE_MODE_EVENT, this.handlePresenceModeChange);
    window.addEventListener(CALL_ACTIVITY_EVENT, this.handleCallActivityChange);
    window.addEventListener(VOICE_ACTIVITY_EVENT, this.markActive);
    window.addEventListener('online', this.handleNetworkOnline);
    window.addEventListener('focus', this.handleResume);
    window.addEventListener('pageshow', this.handleResume);
    document.addEventListener('visibilitychange', this.handleVisibilityChange);
    this.scheduleAway();
    void this.connect();
  }

  stop() {
    this.stopped = true;
    this.authenticated = false;
    this.connecting = false;
    this.generation += 1;
    if (this.retryTimer !== undefined) window.clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    const socket = this.socket;
    this.socket = undefined;
    socket?.close(1000, 'Client stopped');
    this.detachActivityListeners();
    window.removeEventListener(PRESENCE_MODE_EVENT, this.handlePresenceModeChange);
    window.removeEventListener(CALL_ACTIVITY_EVENT, this.handleCallActivityChange);
    window.removeEventListener(VOICE_ACTIVITY_EVENT, this.markActive);
    window.removeEventListener('online', this.handleNetworkOnline);
    window.removeEventListener('focus', this.handleResume);
    window.removeEventListener('pageshow', this.handleResume);
    document.removeEventListener('visibilitychange', this.handleVisibilityChange);
    if (this.awayTimer !== undefined) window.clearTimeout(this.awayTimer);
    this.awayTimer = undefined;
    this.selfPresenceSubscription?.stop();
    this.selfPresenceSubscription = undefined;
    this.currentPresence = 'offline';
  }

  private async connect() {
    if (this.stopped || this.connecting) return;
    this.connecting = true;
    const generation = ++this.generation;
    try {
      const userId = accountClient.user?.id;
      const token = await accountClient.realtimeAccessToken();
      if (this.stopped || generation !== this.generation || accountClient.user?.id !== userId)
        return;
      const socket = createAccountSocket(accountRealtimeUrl(), userId);
      this.socket = socket;
      const connectTimeout = window.setTimeout(() => socket.close(), CONNECT_TIMEOUT_MS);

      socket.addEventListener('open', () => {
        if (this.stopped || this.socket !== socket) return;
        socket.send(JSON.stringify({ type: 'authenticate', token }));
      });
      socket.addEventListener('message', (event) => {
        if (this.stopped || this.socket !== socket) return;
        try {
          const message = parseChatRealtimeServerMessage(String((event as MessageEvent).data));
          if (message.type === 'ready') {
            this.attempt = 0;
            this.authenticated = true;
            window.clearTimeout(connectTimeout);
            this.sendPresence(this.resolvedPresence());
            signalSubscriptionRefresh();
            this.onReady?.();
            return;
          }
          if (message.type === 'presence-updated')
            window.dispatchEvent(new CustomEvent(ACCOUNT_PRESENCE_EVENT, { detail: message }));
          this.onEvent(message);
          if (message.type === 'subscription-changed') signalSubscriptionRefresh();
          if (message.type === 'chat-typing' || message.type === 'chat-reads')
            emitChatInteraction(message);
          else if (message.type === 'message-created' && message.message.sender_id)
            emitChatInteraction({
              type: 'chat-typing',
              chatId: message.chatId,
              userId: message.message.sender_id,
              name: '',
              expiresAt: 0,
            });
        } catch {
          // Ignore malformed server data without breaking subsequent realtime events.
        }
      });
      socket.addEventListener('close', (event) => {
        window.clearTimeout(connectTimeout);
        if (this.stopped || this.socket !== socket) return;
        this.socket = undefined;
        this.authenticated = false;
        this.selfPresenceSubscription?.disconnected();
        const details =
          event instanceof MessageEvent
            ? (event.data as SignalCloseDetails)
            : (event as CloseEvent);
        if (details.code === 4401 && details.reason === 'Session ended') {
          this.stop();
          window.location.reload();
          return;
        }
        this.scheduleReconnect();
      });
    } catch {
      if (!this.stopped && generation === this.generation) this.scheduleReconnect();
    } finally {
      if (generation === this.generation) this.connecting = false;
    }
  }

  /** A native wake/unlock must replace an apparently open but stale connection. */
  reconnect() {
    if (this.stopped) return;
    this.generation += 1;
    this.connecting = false;
    this.authenticated = false;
    if (this.retryTimer !== undefined) window.clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.attempt = 0;
    const previous = this.socket;
    this.socket = undefined;
    previous?.close(1000, 'Native resume');
    void this.connect();
  }

  private readonly handleNetworkOnline = () => {
    if (this.stopped || this.socket || this.connecting) return;
    if (this.retryTimer !== undefined) window.clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.attempt = 0;
    void this.connect();
  };

  private readonly handleVisibilityChange = () => {
    if (document.visibilityState === 'visible') this.handleResume();
  };

  private readonly handleResume = () => {
    if (this.stopped) return;
    this.markActive();
    if (!this.socket) this.handleNetworkOnline();
    else if (this.authenticated) this.sendPresence(this.resolvedPresence());
  };

  private readonly markActive = () => {
    const now = Date.now();
    if (this.presenceMode !== 'auto') return;
    if (this.currentPresence !== 'away' && now - this.lastActivitySignalAt < 1_000) return;
    this.lastActivitySignalAt = now;
    this.lastActivityAt = now;
    if (this.currentPresence === 'away') this.sendPresence('online');
    this.scheduleAway();
  };

  private attachActivityListeners() {
    for (const event of ['pointerdown', 'keydown', 'mousemove', 'touchstart', 'focus'])
      window.addEventListener(event, this.markActive, { passive: true });
  }

  private detachActivityListeners() {
    for (const event of ['pointerdown', 'keydown', 'mousemove', 'touchstart', 'focus'])
      window.removeEventListener(event, this.markActive);
  }

  private scheduleAway() {
    if (this.awayTimer !== undefined) window.clearTimeout(this.awayTimer);
    this.awayTimer = undefined;
    if (this.presenceMode === 'auto')
      this.awayTimer = window.setTimeout(
        () => this.sendPresence('away'),
        Math.max(0, AWAY_AFTER_MS - (Date.now() - this.lastActivityAt)),
      );
  }

  private readonly handlePresenceModeChange = (event: Event) => {
    this.presenceMode = (event as CustomEvent<PresenceMode>).detail;
    if (this.presenceMode === 'auto') this.lastActivityAt = Date.now();
    this.scheduleAway();
    this.sendPresence(this.resolvedPresence());
  };

  private resolvedPresence() {
    return resolvePresence(this.presenceMode, Date.now() - this.lastActivityAt >= AWAY_AFTER_MS);
  }

  private readonly handleCallActivityChange = () => {
    this.lastActivityAt = Date.now();
    this.scheduleAway();
    this.sendPresence(this.resolvedPresence());
  };

  private sendPresence(status: PresenceStatus) {
    if (this.authenticated && this.socket && this.socket.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify({ type: 'presence', status }));
      this.selfPresenceSubscription?.ready(status);
    }
    this.currentPresence = status;
  }

  private scheduleReconnect() {
    if (this.stopped || this.retryTimer !== undefined) return;
    const delay = Math.min(1_000 * 2 ** this.attempt, MAX_RECONNECT_DELAY_MS);
    this.attempt += 1;
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = undefined;
      void this.connect();
    }, delay);
  }
}
