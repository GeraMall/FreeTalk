// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ChatRealtimeServerMessage,
  RoomActivity,
  RoomActivityAction,
  ServerMessage,
} from '@freetalk/protocol';
import { App } from './App';
import type { HomeSidebarState } from './components/HomeView';
import { requestSubscriptionStore } from './lib/subscription-navigation';
import { NativeSessionError } from './lib/native-auth-session';

const harness = vi.hoisted(() => ({
  mobile: false,
  mac: false,
  sdkUserId: undefined as string | undefined,
  nativeStart: vi.fn(),
  nativeStop: vi.fn(),
  nativeResolve: vi.fn(),
  reconnect: vi.fn(),
  nativeAction: undefined as
    undefined | ((action: { invitationId: string; action: 'open' | 'accept' | 'decline' }) => void),
  nativeResume: undefined as undefined | ((reason: 'wake' | 'unlock' | 'activated') => void),
  home: undefined as
    | undefined
    | {
        onJoinRoom(code: string, chatId?: string): void;
        onLogout?(): void;
        page?: string;
        onActiveChatChange?(id: string): void;
        onSidebarStateChange?(state: HomeSidebarState): void;
      },
  room: undefined as
    | undefined
    | {
        activity?: RoomActivity;
        activityUnlocked?: boolean;
        conversationHidden?: boolean;
        conversation?: boolean;
        onOpenConversationChat?(): void;
        onTabletVisibilityChange?(visible: boolean): void;
        onActivity?(action: RoomActivityAction): void;
      },
  send: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
  token: vi.fn(),
  request: vi.fn(),
  ring: vi.fn(),
  stopRing: vi.fn(),
  invalidate: undefined as ((previousUserId?: string) => void) | undefined,
  logout: vi.fn(),
  restore: vi.fn(),
  canRestart: vi.fn(),
  restart: vi.fn(),
  clearImages: vi.fn(),
  realtime: [] as Array<{ event(message: ChatRealtimeServerMessage): void; ready(): void }>,
  clients: [] as Array<{ message(message: ServerMessage): Promise<void>; close(): void }>,
}));
vi.mock('./lib/api-client', async (original) => ({
  ...(await original<typeof import('./lib/api-client')>()),
  accountClient: {
    get user() {
      return harness.sdkUserId ? { id: harness.sdkUserId } : undefined;
    },
    restore: harness.restore,
    request: harness.request,
    realtimeAccessToken: harness.token,
    logout: harness.logout,
    canRestartSavedLogin: harness.canRestart,
    restartSavedLogin: harness.restart,
    subscribeSessionInvalidation: (listener: (previousUserId?: string) => void) => {
      harness.invalidate = listener;
      return () => {
        if (harness.invalidate === listener) harness.invalidate = undefined;
      };
    },
  },
}));
vi.mock('./lib/account-media-cache', () => ({
  setActiveAccountMediaScope: vi.fn(),
  collectAccountMediaUrls: () => [],
  warmAccountMediaCache: async () => {},
  clearAccountMediaCache: async () => {},
}));
vi.mock('./lib/chat-image-cache', () => ({ clearChatImageCache: harness.clearImages }));
vi.mock('./lib/mobile-layout', () => ({ useMobileLayout: () => harness.mobile }));
vi.mock('./lib/macos-background-calls', () => ({
  isMacDesktop: () => harness.mac,
  MacBackgroundCalls: class {
    managed = false;
    async start(
      _userId: string,
      _settings: unknown,
      action: typeof harness.nativeAction,
      resume: typeof harness.nativeResume,
    ) {
      harness.nativeStart();
      harness.nativeAction = action;
      harness.nativeResume = resume;
      this.managed = harness.mac;
      return this.managed;
    }
    update() {}
    resolve = harness.nativeResolve;
    stop() {
      this.managed = false;
      harness.nativeStop();
    }
  },
}));
vi.mock('./lib/chat-realtime', () => ({
  ChatRealtimeClient: class {
    connected = true;
    constructor(
      event: (message: ChatRealtimeServerMessage) => void,
      _presence: unknown,
      ready: () => void,
    ) {
      harness.realtime.push({ event, ready });
    }
    start() {}
    stop() {}
    reconnect = harness.reconnect;
  },
}));
vi.mock('./lib/incoming-call-ringtone', () => ({
  IncomingCallRingtone: class {
    start = harness.ring;
    stop = harness.stopRing;
  },
}));
vi.mock('./lib/service-chat', () => ({
  startServiceDelivery: () => () => {},
  queueCallTimeoutNotice: vi.fn(),
}));
vi.mock('./lib/updater', () => ({
  currentVersion: async () => '0.4.0-beta.196',
  checkForUpdate: async () => ({ kind: 'idle' }),
  installPendingUpdate: async () => {},
}));
vi.mock('./lib/audio-manager', () => ({
  AudioManager: class {
    static listDevices = async () => ({ inputs: [], outputs: [], cameras: [] });
    start = harness.start;
    stop = harness.stop;
    setMuted() {}
    setPushToTalkPressed() {}
    setTypingSuppressed() {}
    getStream() {
      return { getTracks: () => [], getAudioTracks: () => [] };
    }
  },
  monitorRemoteSpeaking: () => () => {},
}));
vi.mock('./lib/video-manager', () => ({
  ScreenCaptureCancelledError: class extends Error {},
  VideoManager: class {
    dispose() {}
    getTracks() {
      return {};
    }
  },
}));
vi.mock('./lib/peer-manager', () => ({
  PeerManager: class {
    closeAll() {}
    ensure() {}
    collectTelemetry = async () => [];
  },
}));
vi.mock('./lib/signaling-client', () => ({
  SignalingClient: class {
    constructor(
      _url: string,
      public message: (message: ServerMessage) => Promise<void>,
      private state: (value: string) => void,
    ) {
      harness.clients.push(this);
    }
    connect() {
      this.state('connecting');
    }
    send = harness.send;
    close() {
      this.state('offline');
    }
  },
}));
vi.mock('./lib/notification-sounds', async (original) => ({
  ...(await original<typeof import('./lib/notification-sounds')>()),
  NotificationSounds: class {
    prepare = async () => {};
    stop() {}
  },
}));
vi.mock('./components/HomeView', () => ({
  HomeView: (props: NonNullable<typeof harness.home>) => {
    harness.home = props;
    return <main data-testid="home" />;
  },
}));
vi.mock('./components/AccountSidebar', () => ({
  AccountSidebar: () => <aside data-testid="sidebar" />,
}));
vi.mock('./components/RoomView', () => ({
  RoomView: (props: NonNullable<typeof harness.room> & { onLeave(): void }) => {
    harness.room = props;
    return (
      <section data-testid="call">
        <button onClick={props.onLeave}>Leave test call</button>
      </section>
    );
  },
}));
vi.mock('./components/SettingsPanel', () => ({ SettingsPanel: () => null }));
vi.mock('./components/WelcomeScreen', () => ({
  WelcomeScreen: () => <main data-testid="welcome" />,
}));
vi.mock('./components/BrowserNotificationPrompt', () => ({
  BrowserNotificationPrompt: () => <div data-testid="notifications" />,
}));

beforeEach(() => {
  harness.mobile = false;
  harness.mac = false;
  harness.sdkUserId = undefined;
  harness.nativeAction = undefined;
  harness.nativeResume = undefined;
  harness.nativeStart.mockReset();
  harness.nativeStop.mockReset();
  harness.nativeResolve.mockReset();
  harness.reconnect.mockReset();
  harness.invalidate = undefined;
  harness.logout.mockReset().mockResolvedValue(undefined);
  harness.clearImages.mockReset().mockResolvedValue(undefined);
  harness.restart.mockReset().mockResolvedValue(undefined);
  harness.canRestart.mockReset().mockReturnValue(false);
  harness.restore.mockReset().mockResolvedValue({
    id: '11111111-1111-4111-8111-111111111111',
    displayName: 'QA',
    username: 'qa',
    email: 'qa@example.invalid',
    emailVerified: true,
    canAccessStore: false,
    avatarUrl: null,
    registeredAt: '2026-01-01T00:00:00Z',
  });
  harness.home = undefined;
  harness.room = undefined;
  harness.send.mockReset().mockReturnValue(true);
  harness.clients = [];
  harness.realtime = [];
  harness.ring.mockReset().mockResolvedValue(undefined);
  harness.stopRing.mockReset();
  harness.start.mockReset().mockResolvedValue(undefined);
  harness.stop.mockReset();
  harness.token.mockReset().mockResolvedValue('test-token');
  harness.request.mockReset().mockResolvedValue({ chats: [], friends: [], calls: [] });
  localStorage.clear();
  sessionStorage.clear();
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: new EventTarget(),
  });
});

describe('incoming call presentation', () => {
  const incoming = (
    id = '44444444-4444-4444-8444-444444444444',
    name = 'Друг',
    remaining = 30_000,
  ) => ({
    type: 'incoming-call' as const,
    invitationId: id,
    roomId: 'ABCDEFGH2345',
    inviter: { id: '55555555-5555-4555-8555-555555555555', displayName: name, avatarUrl: null },
    expiresAt: new Date(Date.now() + remaining).toISOString(),
  });

  it('restores a pending incoming card and ringtone after realtime authentication', async () => {
    const invitation = incoming();
    harness.request.mockImplementation(async (path: string) =>
      path === '/v1/me/call-invitations'
        ? { invitations: [invitation] }
        : { chats: [], friends: [], calls: [] },
    );
    const page = render(<App />);
    await page.findByTestId('home');
    await waitFor(() => expect(harness.realtime).toHaveLength(1));
    act(() => harness.realtime[0]!.ready());
    await page.findByRole('dialog', { name: 'Друг' });
    expect(harness.ring).toHaveBeenCalledOnce();
    act(() => harness.realtime[0]!.event(invitation));
    expect(harness.ring).toHaveBeenCalledOnce();
    fireEvent.click(page.getByRole('button', { name: 'Отклонить звонок' }));
    await waitFor(() => expect(page.queryByRole('dialog')).toBeNull());
    expect(harness.request).toHaveBeenCalledWith(
      `/v1/call-invitations/${invitation.invitationId}/respond`,
      expect.objectContaining({ method: 'POST' }),
    );
    act(() => harness.realtime[0]!.event(invitation));
    expect(page.queryByRole('dialog')).toBeNull();
  });

  it('does not hide a live call with an older empty HTTP snapshot', async () => {
    let complete!: (value: { invitations: unknown[] }) => void;
    harness.request.mockImplementation(async (path: string) =>
      path === '/v1/me/call-invitations'
        ? new Promise((resolve) => {
            complete = resolve;
          })
        : { chats: [], friends: [], calls: [] },
    );
    const page = render(<App />);
    await page.findByTestId('home');
    await waitFor(() => expect(harness.realtime).toHaveLength(1));
    act(() => harness.realtime[0]!.ready());
    await waitFor(() => expect(complete).toBeTypeOf('function'));
    act(() => harness.realtime[0]!.event(incoming()));
    await page.findByRole('dialog', { name: 'Друг' });
    await act(async () => complete({ invitations: [] }));
    expect(page.getByRole('dialog', { name: 'Друг' })).toBeTruthy();
  });

  it('preserves the newest incoming call when a previous call resolves late', async () => {
    const page = render(<App />);
    await page.findByTestId('home');
    await waitFor(() => expect(harness.realtime).toHaveLength(1));
    const first = incoming(undefined, 'Первый', 20_000);
    const second = incoming('66666666-6666-4666-8666-666666666666', 'Второй');
    act(() => harness.realtime[0]!.event(first));
    act(() => harness.realtime[0]!.event(second));
    act(() =>
      harness.realtime[0]!.event({
        type: 'call-invitation-resolved',
        invitationId: first.invitationId,
        status: 'missed',
      }),
    );
    expect(page.getByRole('dialog', { name: 'Второй' })).toBeTruthy();
    expect(harness.ring).toHaveBeenCalledTimes(2);
  });

  it('restores the Mac card from a snapshot while native code remains the only ringtone owner', async () => {
    harness.mac = true;
    const invitation = incoming();
    harness.request.mockImplementation(async (path: string) =>
      path === '/v1/me/call-invitations'
        ? { invitations: [invitation] }
        : { chats: [], friends: [], calls: [] },
    );
    const page = render(<App />);
    await page.findByTestId('home');
    await waitFor(() => expect(harness.nativeStart).toHaveBeenCalledOnce());
    act(() => harness.realtime[0]!.ready());
    await page.findByRole('dialog', { name: 'Друг' });
    expect(harness.ring).not.toHaveBeenCalled();
    act(() =>
      harness.realtime[0]!.event({
        type: 'call-invitation-resolved',
        invitationId: invitation.invitationId,
        status: 'missed',
      }),
    );
    expect(page.queryByRole('dialog')).toBeNull();
    expect(harness.nativeResolve).toHaveBeenCalledWith(invitation.invitationId);
  });

  it('validates the SDK account and live invitation before accepting a native Mac action', async () => {
    harness.mac = true;
    harness.sdkUserId = '11111111-1111-4111-8111-111111111111';
    const invitation = incoming();
    harness.request.mockImplementation(async (path: string) => {
      if (path.endsWith('/respond'))
        return { invitation: { roomId: invitation.roomId, status: 'accepted' } };
      if (path === `/v1/call-invitations/${invitation.invitationId}`)
        return {
          invitation: {
            ...invitation,
            id: invitation.invitationId,
            callUUID: invitation.invitationId,
            recipientId: harness.sdkUserId,
            status: 'pending',
          },
        };
      return { invitations: [], chats: [], friends: [], calls: [] };
    });
    const page = render(<App />);
    await page.findByTestId('home');
    await waitFor(() => expect(harness.nativeAction).toBeTypeOf('function'));
    act(() => harness.nativeAction!({ invitationId: invitation.invitationId, action: 'accept' }));
    await waitFor(() => expect(harness.clients).toHaveLength(1));
    expect(harness.request).toHaveBeenCalledWith(`/v1/call-invitations/${invitation.invitationId}`);
    expect(harness.request).toHaveBeenCalledWith(
      `/v1/call-invitations/${invitation.invitationId}/respond`,
      expect.objectContaining({ method: 'POST' }),
    );
    expect(harness.ring).not.toHaveBeenCalled();
    expect(harness.nativeResolve).toHaveBeenCalledWith(invitation.invitationId);
  });

  it('rejects a native action when the SDK no longer owns the rendered account', async () => {
    harness.mac = true;
    const invitation = incoming();
    const page = render(<App />);
    await page.findByTestId('home');
    await waitFor(() => expect(harness.nativeAction).toBeTypeOf('function'));
    await act(async () =>
      harness.nativeAction!({ invitationId: invitation.invitationId, action: 'accept' }),
    );
    expect(harness.clients).toHaveLength(0);
    expect(harness.request.mock.calls.some(([path]) => String(path).endsWith('/respond'))).toBe(
      false,
    );
    expect(harness.nativeResolve).toHaveBeenCalledWith(invitation.invitationId);
  });

  it('stops Mac background calls and rejects an old native accept result after the auth epoch changes', async () => {
    harness.mac = true;
    harness.sdkUserId = '11111111-1111-4111-8111-111111111111';
    const invitation = incoming();
    let finishLookup!: (value: unknown) => void;
    harness.request.mockImplementation((path: string) =>
      path === `/v1/call-invitations/${invitation.invitationId}`
        ? new Promise((resolve) => {
            finishLookup = resolve;
          })
        : Promise.resolve({ invitations: [], chats: [], friends: [], calls: [] }),
    );
    const page = render(<App />);
    await page.findByTestId('home');
    await waitFor(() => expect(harness.nativeAction).toBeTypeOf('function'));
    act(() => harness.nativeAction!({ invitationId: invitation.invitationId, action: 'accept' }));
    await waitFor(() => expect(finishLookup).toBeTypeOf('function'));
    const stops = harness.nativeStop.mock.calls.length;
    act(() => harness.invalidate!(harness.sdkUserId));
    await page.findByTestId('welcome');
    expect(harness.nativeStop.mock.calls.length).toBeGreaterThan(stops);
    await act(async () =>
      finishLookup({
        invitation: {
          ...invitation,
          id: invitation.invitationId,
          callUUID: invitation.invitationId,
          recipientId: harness.sdkUserId,
          status: 'pending',
        },
      }),
    );
    expect(harness.clients).toHaveLength(0);
    expect(harness.request.mock.calls.some(([path]) => String(path).endsWith('/respond'))).toBe(
      false,
    );
    expect(harness.logout).not.toHaveBeenCalled();
  });

  it('reconciles native unlock without replacing a live socket and reconnects on actual wake', async () => {
    harness.mac = true;
    const invitation = incoming();
    harness.request.mockImplementation(async (path: string) =>
      path === '/v1/me/call-invitations'
        ? { invitations: [invitation] }
        : { chats: [], friends: [], calls: [] },
    );
    const page = render(<App />);
    await page.findByTestId('home');
    await waitFor(() => expect(harness.nativeResume).toBeTypeOf('function'));
    act(() => harness.nativeResume!('unlock'));
    await page.findByRole('dialog', { name: 'Друг' });
    expect(harness.reconnect).not.toHaveBeenCalled();
    act(() => harness.nativeResume!('wake'));
    expect(harness.reconnect).toHaveBeenCalledOnce();
    expect(harness.ring).not.toHaveBeenCalled();
  });
});
afterEach(() => {
  window.dispatchEvent(new Event('beforeunload'));
  cleanup();
  vi.restoreAllMocks();
});

describe('application call ownership', () => {
  it.each(['STORAGE_FAILED', 'REFRESH_UNCERTAIN'])(
    'shows the safe native %s message without mislabeling it as a network outage',
    async (code) => {
      const error = new NativeSessionError(code, 503);
      harness.restore.mockRejectedValue(error);
      harness.canRestart.mockReturnValue(code === 'REFRESH_UNCERTAIN');
      const page = render(<App />);
      await page.findByText('Не удалось восстановить вход');
      expect(page.getByText(error.message)).toBeTruthy();
      expect(page.queryByText('Нет соединения с сервером')).toBeNull();
      expect(harness.logout).not.toHaveBeenCalled();
    },
  );
  it('captures logout before pending cache cleanup can let a newer account replace its context', async () => {
    let finishCache!: () => void;
    harness.clearImages.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishCache = resolve;
        }),
    );
    const page = render(<App />);
    await page.findByTestId('home');
    act(() => harness.home!.onLogout!());
    // No cache promise has completed: the old account logout must already be bound in the client.
    expect(harness.clearImages).toHaveBeenCalledOnce();
    expect(harness.logout).toHaveBeenCalledOnce();
    await act(async () => finishCache());
    expect(harness.logout).toHaveBeenCalledOnce();
  });
  it('stops old-account media and signaling after native epoch invalidation without clearing the shared login', async () => {
    const page = render(<App />);
    await page.findByTestId('home');
    act(() => harness.home!.onJoinRoom('ABCDEFGH2345', 'old-account-chat'));
    await page.findByTestId('call');
    await waitFor(() => expect(harness.clients).toHaveLength(1));
    const close = vi.spyOn(harness.clients[0]!, 'close');
    act(() => harness.invalidate!('11111111-1111-4111-8111-111111111111'));
    await page.findByTestId('welcome');
    expect(page.queryByTestId('call')).toBeNull();
    expect(page.queryByTestId('home')).toBeNull();
    expect(harness.stop).toHaveBeenCalled();
    expect(close).toHaveBeenCalled();
    expect(harness.logout).not.toHaveBeenCalled();
  });

  it('does not resurrect an old account when its bootstrap completes after another-window logout', async () => {
    let finish!: (value: unknown) => void;
    harness.restore.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const page = render(<App />);
    await waitFor(() => expect(harness.invalidate).toBeTypeOf('function'));
    act(() => harness.invalidate!());
    await page.findByTestId('welcome');
    await act(async () =>
      finish({ id: 'old-account', displayName: 'Old account', avatarUrl: null }),
    );
    expect(page.queryByTestId('home')).toBeNull();
    expect(page.getByTestId('welcome')).toBeTruthy();
    expect(harness.logout).not.toHaveBeenCalled();
  });

  it('does not offer a destructive re-login for an ordinary network failure', async () => {
    harness.restore.mockRejectedValueOnce(new TypeError('Offline'));
    const page = render(<App />);
    await page.findByText('Нет соединения с сервером');
    expect(page.queryByRole('button', { name: 'Войти заново' })).toBeNull();
    expect(harness.logout).not.toHaveBeenCalled();
  });

  it('keeps the recovery screen and shows a vault failure instead of pretending re-login cleared it', async () => {
    harness.restore.mockRejectedValueOnce(new Error('Uncertain'));
    harness.canRestart.mockReturnValue(true);
    harness.restart.mockRejectedValueOnce(
      new Error('Не удалось получить доступ к сохранённому входу. Повторите попытку.'),
    );
    const page = render(<App />);
    fireEvent.click(await page.findByRole('button', { name: 'Войти заново' }));
    await page.findByText('Не удалось получить доступ к сохранённому входу. Повторите попытку.');
    expect(page.queryByTestId('welcome')).toBeNull();
    expect(page.getByText('Нет соединения с сервером')).toBeTruthy();
    expect(harness.logout).not.toHaveBeenCalled();
  });

  it('opens Plus from the call without stopping audio or replacing its signaling session', async () => {
    harness.mobile = true;
    const page = render(<App />);
    await page.findByTestId('home');
    act(() => harness.home!.onJoinRoom('ABCDEFGH2345', 'actual-chat'));
    await page.findByTestId('call');
    await waitFor(() => expect(harness.clients).toHaveLength(1));
    const before = {
      client: harness.clients[0],
      stopped: harness.stop.mock.calls.length,
      started: harness.start.mock.calls.length,
    };
    act(() => requestSubscriptionStore());
    expect(harness.home!.page).toBe('store');
    expect(page.container.querySelector('.account-page-slot.is-hidden')).toBeNull();
    expect(page.getAllByTestId('call')).toHaveLength(1);
    expect(harness.clients).toEqual([before.client]);
    expect(harness.stop).toHaveBeenCalledTimes(before.stopped);
    expect(harness.start).toHaveBeenCalledTimes(before.started);
  });
  it('opens the phone conversation while retaining the active audio and signaling session', async () => {
    harness.mobile = true;
    harness.request.mockImplementation(async (path: string) =>
      path.endsWith('/context')
        ? {
            call: {
              roomId: 'ABCDEFGH2345',
              chatId: 'actual-chat',
              title: 'QA',
              memberIds: [],
              participants: [],
            },
          }
        : { chats: [], friends: [], calls: [] },
    );
    const page = render(<App />);
    await page.findByTestId('home');
    const openChat = vi.fn(async () => {});
    act(() => harness.home!.onJoinRoom('ABCDEFGH2345', 'actual-chat'));
    await waitFor(() => expect(harness.room?.onOpenConversationChat).toBeTypeOf('function'));
    await waitFor(() => expect(harness.clients).toHaveLength(1));
    act(() =>
      harness.home!.onSidebarStateChange!({
        chats: [],
        friends: [],
        chatsLoading: false,
        openChat,
      } as unknown as HomeSidebarState),
    );
    const stopCount = harness.stop.mock.calls.length;
    const client = harness.clients[0];
    act(() => harness.room!.onOpenConversationChat!());
    expect(openChat).toHaveBeenCalledWith('actual-chat');
    expect(
      page.container.querySelector('.mobile-conversation-call-workspace.call-minimized'),
    ).not.toBeNull();
    expect(page.container.querySelector('.account-page-slot.is-hidden')).toBeNull();
    expect(harness.stop).toHaveBeenCalledTimes(stopCount);
    expect(harness.clients).toEqual([client]);
    expect(harness.start).toHaveBeenCalledTimes(1);
  });

  it.each([null, 'actual-chat'])(
    'uses authoritative call context %s instead of the personal chat containing an invitation',
    async (chatId) => {
      harness.request.mockImplementation(async (path: string) =>
        path.endsWith('/context')
          ? {
              call: {
                roomId: 'ABCDEFGH2345',
                chatId,
                title: 'Комната Trlka',
                startedAt: '2026-11-08T00:00:00Z',
                memberIds: [],
                participants: [],
              },
            }
          : { chats: [], friends: [], calls: [] },
      );
      const page = render(<App />);
      await page.findByTestId('home');
      act(() => harness.home!.onJoinRoom('ABCDEFGH2345', 'personal-chat'));
      await waitFor(() => expect(harness.clients).toHaveLength(1));
      await waitFor(() => expect(harness.room!.conversation).toBe(Boolean(chatId)));
    },
  );
  it('delivers shared activity to an ordinary account and preserves preferred chat visibility', async () => {
    const page = render(<App />);
    await page.findByTestId('home');
    act(() => harness.home!.onJoinRoom('ABCDEFGH2345', 'chat'));
    await waitFor(() => expect(harness.clients).toHaveLength(1));
    const client = harness.clients[0]!;
    const activity: RoomActivity = {
      open: true,
      revision: 1,
      region: 'RU',
      startedBy: '22222222-2222-4222-8222-222222222222',
      sessionId: '33333333-3333-4333-8333-333333333333',
    };
    await act(async () => client.message({ type: 'activity-state', activity }));
    expect(harness.room!.activity).toEqual(activity);
    expect(harness.room!.activityUnlocked).toBe(true);
    act(() => harness.room!.onActivity!({ kind: 'game', game: 'chess' }));
    expect(harness.send).toHaveBeenCalledWith({
      type: 'activity-action',
      revision: 1,
      action: { kind: 'game', game: 'chess' },
    });
    expect(harness.room!.conversationHidden).toBe(false);
    for (let cycle = 0; cycle < 2; cycle++) {
      act(() => harness.room!.onTabletVisibilityChange!(true));
      expect(harness.room!.conversationHidden).toBe(true);
      act(() => harness.room!.onTabletVisibilityChange!(false));
      expect(harness.room!.conversationHidden).toBe(false);
    }
  });

  it('cancels pending microphone acquisition without resurrecting a call or duplicating the account screen', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    let acquired!: () => void;
    harness.start.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          acquired = resolve;
        }),
    );
    const page = render(<App />);
    await page.findByTestId('home');
    const join = harness.home!.onJoinRoom;
    act(() => {
      join('ABCDEFGH2345', 'chat');
      join('ABCDEFGH2345', 'chat');
    });
    await page.findByTestId('call');
    expect(harness.start).toHaveBeenCalledOnce();
    fireEvent.click(page.getByRole('button', { name: 'Leave test call' }));
    await waitFor(() => expect(page.queryByTestId('call')).toBeNull());
    await act(async () => acquired());
    expect(harness.stop).toHaveBeenCalledOnce();
    expect(harness.clients).toHaveLength(0);
    expect(page.getAllByTestId('home')).toHaveLength(1);
    expect(page.getAllByTestId('notifications')).toHaveLength(1);
    expect(errors.mock.calls.flat().join(' ')).not.toContain('same key');
  });

  it('ignores a previous authorization result and a retired signaling error after a new call starts', async () => {
    let authorize!: (token: string) => void;
    harness.token.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          authorize = resolve;
        }),
    );
    const page = render(<App />);
    await page.findByTestId('home');
    act(() => harness.home!.onJoinRoom('ABCDEFGH2345', 'first'));
    await waitFor(() => expect(harness.token).toHaveBeenCalledOnce());
    fireEvent.click(page.getByRole('button', { name: 'Leave test call' }));
    await waitFor(() => expect(page.queryByTestId('call')).toBeNull());
    act(() => harness.home!.onJoinRoom('BCDEFGHJ2345', 'second'));
    await waitFor(() => expect(harness.clients).toHaveLength(1));
    await act(async () => authorize('old-token'));
    expect(harness.clients).toHaveLength(1);
    expect(page.getAllByTestId('call')).toHaveLength(1);
    const old = harness.clients[0]!;
    fireEvent.click(page.getByRole('button', { name: 'Leave test call' }));
    await waitFor(() => expect(page.queryByTestId('call')).toBeNull());
    act(() => harness.home!.onJoinRoom('CDEFGHJK2345', 'third'));
    await waitFor(() => expect(harness.clients).toHaveLength(2));
    await act(async () =>
      old.message({ type: 'error', code: 'ROOM_NOT_FOUND', message: 'Retired call', fatal: true }),
    );
    expect(page.getAllByTestId('call')).toHaveLength(1);
    expect(page.queryByText('Retired call')).toBeNull();
  });
});
