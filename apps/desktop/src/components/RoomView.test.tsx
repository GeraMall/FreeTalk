// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import { cloneElement, useState } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  Participant,
  RoomChatMessage,
  RoomActivity,
  RoomActivityAction,
} from '@freetalk/protocol';
import { defaultSettings } from '../lib/settings';
import { RoomView, type RemoteVideoUiState, type WaitingCallParticipant } from './RoomView';
import { accountClient } from '../lib/api-client';
import { ACCOUNT_PRESENCE_EVENT } from '../lib/presence-activity';

const selfId = '11111111-1111-4111-8111-111111111111';
const peerId = '22222222-2222-4222-8222-222222222222';
const participants: Participant[] = [
  { id: selfId, name: 'Гера', muted: false, isOwner: true, connectedAt: 1 },
  { id: peerId, name: 'Друг', muted: false, isOwner: false, connectedAt: 2 },
];
function videoStream(settings: MediaTrackSettings = {}) {
  const track = Object.assign(new EventTarget(), {
    readyState: 'live',
    getSettings: () => settings,
  });
  return Object.assign(new EventTarget(), {
    getVideoTracks: () => [track],
  }) as unknown as MediaStream;
}
const stream = videoStream();
const { invokeMock, listenMock, isWindowFullscreenMock, setWindowFullscreenMock } = vi.hoisted(
  () => ({
    invokeMock: vi.fn(),
    listenMock: vi.fn(),
    isWindowFullscreenMock: vi.fn(),
    setWindowFullscreenMock: vi.fn(),
  }),
);

vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));
vi.mock('@tauri-apps/api/event', () => ({ listen: listenMock }));
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    isFullscreen: isWindowFullscreenMock,
    setFullscreen: setWindowFullscreenMock,
  }),
}));

beforeAll(() => {
  Object.defineProperty(HTMLMediaElement.prototype, 'play', {
    configurable: true,
    value: vi.fn().mockResolvedValue(undefined),
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

beforeEach(() => {
  vi.spyOn(accountClient, 'callOwnerEpoch').mockResolvedValue(7);
  invokeMock.mockReset().mockResolvedValue(undefined);
  listenMock.mockReset().mockResolvedValue(vi.fn());
  isWindowFullscreenMock.mockReset().mockResolvedValue(false);
  setWindowFullscreenMock.mockReset().mockResolvedValue(undefined);
  const previewTrack = { stop: vi.fn() } as unknown as MediaStreamTrack;
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: vi.fn().mockResolvedValue({
        getVideoTracks: () => [previewTrack],
        getTracks: () => [previewTrack],
      } as unknown as MediaStream),
    },
  });
});

function view(
  localSource: 'none' | 'camera' | 'screen' | 'both' = 'none',
  remoteVideos: RemoteVideoUiState = {},
  remoteSpeaking = false,
  onScreen = vi.fn(),
  onReaction = vi.fn(),
  onScreenVolume = vi.fn(),
  handlers: {
    onMute?: () => void;
    muted?: boolean;
    deafened?: boolean;
    onCamera?: () => void;
    onInputDevice?: (deviceId: string) => void;
    onOutputDevice?: (deviceId: string) => void;
    onCameraDevice?: (deviceId: string) => void;
    onCameraBackground?: (
      deviceId: string,
      mode: 'none' | 'blur' | 'custom',
      dataUrl: string,
      previewAlways: boolean,
    ) => void;
    devices?: { inputs: MediaDeviceInfo[]; outputs: MediaDeviceInfo[]; cameras: MediaDeviceInfo[] };
    onSettings?: () => void;
    onLeave?: () => void;
    onRoomChatSend?: (text: string) => boolean;
    onScreenFocusChange?: (active: boolean) => void;
    roomChatMessages?: RoomChatMessage[];
    screenFocusMode?: boolean;
    recordingState?: { phase: 'idle' | 'recording' | 'saving'; path?: string; startedAt?: number };
    recordingBannerMessage?: string;
    onRecording?: () => void;
    onRecordingBannerClose?: () => void;
    viewerId?: string;
    participants?: Participant[];
    reactions?: Array<{ id: string; participantId: string; reaction: '😂' }>;
    participantCardStyle?: 'classic' | 'avatar-glass';
    conversation?: boolean;
    conversationType?: 'direct' | 'group';
    conversationHidden?: boolean;
    embedded?: boolean;
    onConversationToggle?: () => void;
    onOpenConversationChat?: () => void;
    waitingParticipants?: WaitingCallParticipant[];
    roomStartedAt?: number;
    mirrorSelfVideo?: boolean;
    signalingState?: 'connecting' | 'connected' | 'reconnecting' | 'offline';
    signalStrength?: number;
    activity?: RoomActivity;
    activityUnlocked?: boolean;
    onActivity?: (action: RoomActivityAction) => void;
    onTabletVisibilityChange?: (visible: boolean) => void;
  } = {},
) {
  return (
    <RoomView
      conversation={handlers.conversation}
      conversationType={handlers.conversationType}
      embedded={handlers.embedded}
      conversationHidden={handlers.conversationHidden}
      onConversationToggle={handlers.onConversationToggle}
      onOpenConversationChat={handlers.onOpenConversationChat}
      viewerId={handlers.viewerId}
      roomId="ABCDEF123456"
      selfId={selfId}
      participants={handlers.participants ?? participants}
      waitingParticipants={handlers.waitingParticipants}
      peerState={{
        [peerId]: { connection: 'connected', speaking: remoteSpeaking, hasAudio: true },
      }}
      localSpeaking={false}
      localVideo={{
        source: localSource === 'both' ? 'screen' : localSource,
        cameraEnabled: localSource === 'camera' || localSource === 'both',
        screenEnabled: localSource === 'screen' || localSource === 'both',
        screenAudioEnabled: localSource === 'screen' || localSource === 'both',
        previewStream: localSource === 'none' ? undefined : stream,
        cameraStream: localSource === 'camera' || localSource === 'both' ? stream : undefined,
        screenStream: localSource === 'screen' || localSource === 'both' ? stream : undefined,
      }}
      remoteVideos={remoteVideos}
      videoBusy={false}
      muted={handlers.muted ?? false}
      deafened={handlers.deafened ?? false}
      roomStartedAt={handlers.roomStartedAt ?? Date.now() - 65_000}
      reactions={handlers.reactions ?? []}
      roomChatMessages={handlers.roomChatMessages ?? []}
      activity={handlers.activity}
      activityUnlocked={handlers.activityUnlocked}
      onActivity={handlers.onActivity}
      onTabletVisibilityChange={handlers.onTabletVisibilityChange}
      screenFocusMode={handlers.screenFocusMode ?? false}
      signalingState={handlers.signalingState ?? 'connected'}
      signalStrength={handlers.signalStrength}
      reconnectAttempt={0}
      settings={{
        ...defaultSettings(),
        participantCardStyle: handlers.participantCardStyle ?? 'classic',
        mirrorSelfVideo: handlers.mirrorSelfVideo ?? true,
      }}
      inviteCopied={false}
      turnAvailable
      recordingState={handlers.recordingState ?? { phase: 'idle' }}
      recordingBannerMessage={handlers.recordingBannerMessage ?? ''}
      devices={handlers.devices ?? { inputs: [], outputs: [], cameras: [] }}
      onCopyInvite={vi.fn()}
      onMute={handlers.onMute ?? vi.fn()}
      onCamera={handlers.onCamera ?? vi.fn()}
      onInputDevice={handlers.onInputDevice ?? vi.fn()}
      onOutputDevice={handlers.onOutputDevice ?? vi.fn()}
      onCameraDevice={handlers.onCameraDevice ?? vi.fn()}
      onCameraBackground={handlers.onCameraBackground ?? vi.fn()}
      onScreen={onScreen}
      onReaction={onReaction}
      onRoomChatSend={handlers.onRoomChatSend ?? vi.fn(() => true)}
      onScreenFocusChange={handlers.onScreenFocusChange ?? vi.fn()}
      onSettings={handlers.onSettings ?? vi.fn()}
      onRecording={handlers.onRecording ?? vi.fn()}
      onRecordingBannerClose={handlers.onRecordingBannerClose ?? vi.fn()}
      onLeave={handlers.onLeave ?? vi.fn()}
      onPeerVolume={vi.fn()}
      onScreenVolume={onScreenVolume}
      onPeerMute={vi.fn()}
      onModerationMute={vi.fn()}
    />
  );
}

describe('RoomView media layouts', () => {
  it('returns to compact voice geometry and dismisses focus when the final camera ends', () => {
    const camera = videoStream();
    const page = render(view('none', { [peerId]: { camera } }));
    fireEvent.click(page.container.querySelector('.camera-tile')!);
    expect(page.container.querySelector('.camera-focus-overlay')).toBeTruthy();
    act(() => {
      Object.defineProperty(camera.getVideoTracks()[0], 'readyState', { value: 'ended' });
      camera.getVideoTracks()[0]!.dispatchEvent(new Event('ended'));
    });
    expect(page.container.querySelector('.camera-focus-overlay')).toBeNull();
    expect(page.container.querySelector('.participants-grid')?.getAttribute('data-mode')).toBe(
      'audio',
    );
    expect(page.container.querySelector('.camera-tile')).toBeNull();
  });

  it('uses the phone camera stage and keeps the existing chat handler during video', () => {
    const previous = window.matchMedia;
    window.matchMedia = vi
      .fn()
      .mockReturnValue({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() });
    try {
      const openChat = vi.fn();
      const page = render(
        view('camera', { [peerId]: { camera: stream } }, false, vi.fn(), vi.fn(), vi.fn(), {
          conversation: true,
          conversationType: 'direct',
          onOpenConversationChat: openChat,
        }),
      );
      expect(
        page.container
          .querySelector('.mobile-video-person.main')
          ?.getAttribute('data-participant-id'),
      ).toBe(peerId);
      fireEvent.click(page.container.querySelector('.mobile-conversation-chat-button')!);
      expect(openChat).toHaveBeenCalledOnce();
    } finally {
      window.matchMedia = previous;
    }
  });

  it('shows the called person while waiting instead of the caller avatar on a phone', () => {
    const previous = window.matchMedia;
    window.matchMedia = vi
      .fn()
      .mockReturnValue({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() });
    try {
      const page = render(
        view('none', {}, false, vi.fn(), vi.fn(), vi.fn(), {
          conversation: true,
          conversationType: 'direct',
          participants: [participants[0]!],
          waitingParticipants: [{ id: 'waiting', displayName: 'Ожидаемый собеседник' }],
        }),
      );
      expect(page.container.querySelector('.mobile-voice-stage')?.textContent).toContain(
        'Ожидаемый собеседник',
      );
      expect(page.container.querySelector('.mobile-voice-stage')?.textContent).not.toContain(
        'Гера',
      );
    } finally {
      window.matchMedia = previous;
    }
  });

  it.each(['direct', 'group'] as const)(
    'opens the existing %s conversation from a phone call without leaving the call',
    (conversationType) => {
      const openChat = vi.fn();
      const leave = vi.fn();
      const roomSend = vi.fn(() => true);
      const page = render(
        view('none', {}, false, vi.fn(), vi.fn(), vi.fn(), {
          conversation: true,
          conversationType,
          onOpenConversationChat: openChat,
          onLeave: leave,
          onRoomChatSend: roomSend,
        }),
      );
      fireEvent.click(page.container.querySelector('.mobile-conversation-chat-button')!);
      expect(openChat).toHaveBeenCalledTimes(1);
      expect(leave).not.toHaveBeenCalled();
      expect(roomSend).not.toHaveBeenCalled();
      expect(page.container.querySelector('.room-chat-panel')).toBeNull();
    },
  );

  it.each([false, true])(
    'restores chat visibility when closing a tablet (initially hidden: %s)',
    (initialHidden) => {
      function Harness({ open = true }: { open?: boolean }) {
        const [hidden, setHidden] = useState(initialHidden);
        return view('none', {}, false, vi.fn(), vi.fn(), vi.fn(), {
          conversation: true,
          conversationHidden: hidden,
          onConversationToggle: () => setHidden((value) => !value),
          activity: { open, revision: 1, region: 'RU', startedBy: peerId, sessionId: peerId },
        });
      }
      const page = render(<Harness />);
      fireEvent.click(page.getByRole('button', { name: 'Присоединиться' }));
      expect(page.container.querySelector('.conversation-chat-hidden')).not.toBeNull();
      fireEvent.click(page.getByRole('button', { name: 'Свернуть планшет' }));
      expect(Boolean(page.container.querySelector('.conversation-chat-hidden'))).toBe(
        initialHidden,
      );
      fireEvent.click(page.getByRole('button', { name: 'Присоединиться' }));
      expect(page.container.querySelector('.conversation-chat-hidden')).not.toBeNull();
      page.rerender(<Harness open={false} />);
      expect(Boolean(page.container.querySelector('.conversation-chat-hidden'))).toBe(
        initialHidden,
      );
    },
  );

  it('shows an invitation first, hides chat on joining, and lets a viewer minimize without ending the shared game', () => {
    const hide = vi.fn(),
      send = vi.fn();
    const activity: RoomActivity = {
      open: true,
      revision: 1,
      region: 'RU',
      startedBy: peerId,
      sessionId: peerId,
    };
    const result = render(
      view('none', {}, false, vi.fn(), vi.fn(), vi.fn(), {
        activity,
        onActivity: send,
        conversation: true,
        onConversationToggle: hide,
      }),
    );
    expect(result.queryByText('Сервисы доставки')).toBeNull();
    expect(result.getByText('Друг приглашает играть вместе')).toBeTruthy();
    expect(result.queryByLabelText('Общий планшет')).toBeNull();
    fireEvent.click(result.getByRole('button', { name: 'Присоединиться' }));
    expect(hide).not.toHaveBeenCalled();
    expect(result.getByLabelText('Общий планшет')).toBeTruthy();
    expect(result.queryByRole('button', { name: 'Завершить для всех' })).toBeNull();
    fireEvent.click(result.getByRole('button', { name: 'Шахматы' }));
    expect(send).toHaveBeenCalledWith({ kind: 'table-open', game: 'chess', edition: 3 });
    fireEvent.click(result.getByRole('button', { name: 'Свернуть планшет' }));
    expect(result.queryByLabelText('Общий планшет')).toBeNull();
    expect(send).not.toHaveBeenCalledWith({ kind: 'close' });
  });

  it('reports tablet visibility without overwriting chat preference, including owner close and later game updates', () => {
    const visible = vi.fn();
    const toggle = vi.fn();
    const activity: RoomActivity = {
      open: true,
      revision: 1,
      region: 'RU',
      startedBy: selfId,
      sessionId: peerId,
    };
    const draw = (state: RoomActivity) =>
      view('none', {}, false, vi.fn(), vi.fn(), vi.fn(), {
        activity: state,
        conversation: true,
        onConversationToggle: toggle,
        onTabletVisibilityChange: visible,
      });
    const page = render(draw(activity));
    expect(page.getByLabelText('Общий планшет')).toBeTruthy();
    expect(visible).toHaveBeenLastCalledWith(true);
    fireEvent.click(page.getByRole('button', { name: 'Свернуть планшет' }));
    expect(visible).toHaveBeenLastCalledWith(false);
    expect(page.container.querySelector('.conversation-chat-hidden')).toBeNull();
    page.rerender(draw({ ...activity, revision: 2 }));
    expect(page.queryByLabelText('Общий планшет')).toBeNull();
    expect(toggle).not.toHaveBeenCalled();
    fireEvent.click(page.getByRole('button', { name: 'Присоединиться' }));
    page.unmount();
    expect(visible).toHaveBeenLastCalledWith(false);
  });

  it('matches camera card geometry classes when an invitation appears beside video participants', () => {
    const page = render(
      view('camera', {}, false, vi.fn(), vi.fn(), vi.fn(), {
        activity: { open: true, revision: 1, region: 'RU', startedBy: peerId, sessionId: peerId },
      }),
    );
    expect(page.container.querySelector('.activity-invitation.camera-tile')).not.toBeNull();
    expect(page.container.querySelector('.activity-invitation.audio-tile')).toBeNull();
  });

  it('keeps server disconnection distinct from local offline and shows connection startup honestly', () => {
    const result = render(
      view('none', {}, false, vi.fn(), vi.fn(), vi.fn(), {
        signalingState: 'connecting',
        signalStrength: 55,
      }),
    );
    expect(result.getByText('Подключение…')).toBeTruthy();
    expect(result.queryByText('Сигнал плохой')).toBeNull();
    result.rerender(
      view('none', {}, false, vi.fn(), vi.fn(), vi.fn(), { signalingState: 'offline' }),
    );
    expect(result.getByText('Связь с сервером прервана')).toBeTruthy();
    expect(result.queryByText('Нет интернета')).toBeNull();
  });

  it('renders call reactions outside the clipped conversation pane and removes them on exit', () => {
    const result = render(
      view('none', {}, false, vi.fn(), vi.fn(), vi.fn(), {
        conversation: true,
        reactions: [{ id: 'burst-1', participantId: peerId, reaction: '😂' }],
      }),
    );
    const layer = document.body.querySelector('.reaction-burst-layer')!;
    expect(layer.parentElement).toBe(document.body);
    expect(result.container.contains(layer)).toBe(false);
    expect(layer.textContent).toContain('😂Друг');
    result.unmount();
    expect(document.body.querySelector('.reaction-burst-layer')).toBeNull();
  });

  it('shows headphone and mic status to other participants and clears both after unmuting', () => {
    const people = [{ ...participants[1]!, muted: true, deafened: true }];
    const result = render(
      view('none', {}, true, vi.fn(), vi.fn(), vi.fn(), { participants: people }),
    );
    expect(result.getByLabelText('Микрофон выключен')).toBeTruthy();
    expect(result.getByLabelText('Наушники выключены')).toBeTruthy();
    expect(result.queryByText('Говорит')).toBeNull();
    result.rerender(
      view('none', {}, true, vi.fn(), vi.fn(), vi.fn(), {
        participants: [{ ...people[0]!, muted: false, deafened: false }],
      }),
    );
    expect(result.queryByText('Микрофон выключен')).toBeNull();
    expect(result.queryByText('Наушники выключены')).toBeNull();
    expect(result.getByText('Говорит')).toBeTruthy();
  });

  it('reflects own headphone controls immediately before the server echoes them', () => {
    const result = render(
      view('none', {}, false, vi.fn(), vi.fn(), vi.fn(), {
        participants: [participants[0]!],
        muted: true,
        deafened: true,
      }),
    );
    expect(result.getByLabelText('Наушники выключены')).toBeTruthy();
    expect(result.getByLabelText('Микрофон выключен')).toBeTruthy();
  });

  it('does not subscribe to native window events in a browser', () => {
    render(view());
    expect(listenMock).not.toHaveBeenCalled();
  });

  it('shows account presence on a call card and applies realtime changes without reopening it', async () => {
    const accountId = '33333333-3333-4333-8333-333333333333';
    const request = vi
      .spyOn(accountClient, 'request')
      .mockResolvedValue({ profile: { presence: 'dnd' } });
    try {
      const result = render(
        view('none', {}, false, vi.fn(), vi.fn(), vi.fn(), {
          viewerId: selfId,
          participants: [{ ...participants[1]!, accountId }],
        }),
      );
      await waitFor(() =>
        expect(
          result.container.querySelector('.participant-avatar')?.getAttribute('data-presence'),
        ).toBe('dnd'),
      );
      expect(result.getByText('Не беспокоить')).toBeTruthy();
      act(() =>
        window.dispatchEvent(
          new CustomEvent(ACCOUNT_PRESENCE_EVENT, {
            detail: { userId: accountId, status: 'away' },
          }),
        ),
      );
      expect(
        result.container.querySelector('.participant-avatar')?.getAttribute('data-presence'),
      ).toBe('away');
      expect(result.getByText('Нет на месте')).toBeTruthy();
      result.rerender(
        view('none', {}, true, vi.fn(), vi.fn(), vi.fn(), {
          viewerId: selfId,
          participants: [{ ...participants[1]!, accountId }],
        }),
      );
      expect(result.getByText('Говорит')).toBeTruthy();
      expect(result.queryByText('Нет на месте')).toBeNull();
      expect(
        result.container.querySelector('.participant-avatar')?.getAttribute('data-presence'),
      ).toBe('online');
      vi.useFakeTimers();
      result.rerender(
        view('none', {}, false, vi.fn(), vi.fn(), vi.fn(), {
          viewerId: selfId,
          participants: [{ ...participants[1]!, accountId }],
        }),
      );
      expect(
        result.container.querySelector('.participant-avatar')?.getAttribute('data-presence'),
      ).toBe('online');
      act(() => vi.advanceTimersByTime(299_999));
      expect(
        result.container.querySelector('.participant-avatar')?.getAttribute('data-presence'),
      ).toBe('online');
      act(() => vi.advanceTimersByTime(1));
      expect(
        result.container.querySelector('.participant-avatar')?.getAttribute('data-presence'),
      ).toBe('away');
      expect(result.getByText('Нет на месте')).toBeTruthy();
    } finally {
      vi.useRealTimers();
      request.mockRestore();
    }
  });
  it('opens a registered participant profile from an avatar, but not over active video', () => {
    const registeredParticipants: Participant[] = [
      participants[0]!,
      {
        ...participants[1]!,
        accountId: '33333333-3333-4333-8333-333333333333',
        avatar: 'https://example.com/friend.webp',
      },
    ];
    const audio = render(
      view('none', {}, false, vi.fn(), vi.fn(), vi.fn(), {
        viewerId: '44444444-4444-4444-8444-444444444444',
        participants: registeredParticipants,
        participantCardStyle: 'avatar-glass',
      }),
    );
    expect(audio.container.querySelector('.participant-card.avatar-glass')).toBeTruthy();
    expect(audio.container.querySelector('.participant-card-ambient img')).toBeTruthy();
    fireEvent.click(audio.getByRole('button', { name: 'Открыть полный профиль Друг' }));
    expect(audio.getByRole('dialog', { name: 'Профиль Друг' })).toBeTruthy();
    audio.unmount();

    const video = render(
      view('none', { [peerId]: { camera: stream } }, false, vi.fn(), vi.fn(), vi.fn(), {
        viewerId: '44444444-4444-4444-8444-444444444444',
        participants: registeredParticipants,
      }),
    );
    expect(video.queryByRole('button', { name: 'Открыть полный профиль Друг' })).toBeNull();
  });

  it('uses compact audio cards without technical TURN copy', () => {
    const { container, queryByText } = render(view());
    expect(container.querySelector('.room-mode-audio')).not.toBeNull();
    expect(container.querySelectorAll('.participant-card.audio-tile')).toHaveLength(2);
    expect(queryByText(/TURN резерв/)).toBeNull();
  });

  it('renders shared glass styles but ignores retired participant decorations', () => {
    const styledParticipants: Participant[] = [
      {
        ...participants[0]!,
        avatar: 'https://example.com/self.webp',
        cardStyle: 'classic',
        cardDecoration: 'none',
      },
      {
        ...participants[1]!,
        avatar: 'https://example.com/friend.webp',
        cardStyle: 'avatar-glass',
        cardDecoration: 'japan',
      },
    ];
    const { getByText } = render(
      view('none', {}, false, vi.fn(), vi.fn(), vi.fn(), { participants: styledParticipants }),
    );
    const selfCard = getByText('Гера').closest('.participant-card');
    const friendCard = getByText('Друг').closest('.participant-card');

    expect(selfCard?.classList.contains('avatar-glass')).toBe(false);
    expect(friendCard?.classList.contains('avatar-glass')).toBe(true);
    expect(friendCard?.querySelector('.participant-card-decoration')).toBeNull();
  });

  it('turns a participant card itself into the camera surface', () => {
    const { container } = render(view('camera'));
    expect(container.querySelector('.room-mode-camera')).not.toBeNull();
    expect(
      container.querySelector('.participant-card.camera-tile > .participant-video'),
    ).not.toBeNull();
    expect(container.textContent).not.toContain('Ваша камера');
  });

  it('uses a primary stage and secondary participant strip for screen sharing', () => {
    const { container, getByText } = render(view('none', { [peerId]: { screen: stream } }));
    expect(container.querySelector('.room-mode-presentation .screen-stage')).not.toBeNull();
    expect(container.querySelectorAll('.participant-strip .participant-card')).toHaveLength(2);
    expect(getByText('Демонстрация экрана')).not.toBeNull();
    expect(container.querySelector('.participants-grid')).toBeNull();
  });

  it('does not detach the active screen stream when speaking state changes', () => {
    const { getByLabelText, rerender } = render(
      view('none', { [peerId]: { screen: stream } }, false),
    );
    const video = getByLabelText('Экран Друг') as HTMLVideoElement;
    let current = video.srcObject;
    const assignments: Array<MediaProvider | null> = [];
    Object.defineProperty(video, 'srcObject', {
      configurable: true,
      get: () => current,
      set: (value: MediaProvider | null) => {
        current = value;
        assignments.push(value);
      },
    });

    rerender(view('none', { [peerId]: { screen: stream } }, true));

    expect(getByLabelText('Экран Друг')).toBe(video);
    expect(assignments).toEqual([]);
  });

  it('expands a screen share past the mobile chat workspace and collapses the same video', () => {
    const mediaQuery = vi.fn().mockReturnValue({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal('matchMedia', mediaQuery);
    try {
      const { getByLabelText, getByRole, container, unmount } = render(
        view('none', { [peerId]: { screen: stream } }, false, vi.fn(), vi.fn(), vi.fn(), {
          embedded: true,
          conversation: true,
        }),
      );
      const video = getByLabelText('Экран Друг');
      fireEvent.click(getByRole('button', { name: 'Развернуть демонстрацию экрана' }));

      expect(container.querySelector('.media-viewport-fullscreen-shell')).not.toBeNull();
      expect(container.querySelector('.media-workspace-fullscreen-shell')).toBeNull();
      expect(getByLabelText('Экран Друг')).toBe(video);

      const collapse = getByRole('button', { name: 'Свернуть демонстрацию экрана' });
      expect(document.activeElement).toBe(collapse);
      fireEvent.keyDown(collapse, { key: 'Escape' });

      expect(container.querySelector('.media-fullscreen-shell')).toBeNull();
      expect(getByLabelText('Экран Друг')).toBe(video);
      unmount();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps screen video muted because dedicated audio playback handles screen sound', () => {
    const remote = render(view('none', { [peerId]: { screen: stream } }));
    const remoteScreen = remote.getByLabelText('Экран Друг') as HTMLVideoElement;
    expect(remoteScreen.muted).toBe(true);
    expect(remoteScreen.volume).toBe(0);
    remote.unmount();

    const local = render(view('screen'));
    expect((local.getByLabelText('Экран Гера') as HTMLVideoElement).muted).toBe(true);
  });

  it('lets the listener adjust screen-share audio independently', () => {
    const onScreenVolume = vi.fn();
    const onPeerVolume = vi.fn();
    const { getByLabelText } = render(
      cloneElement(
        view('none', { [peerId]: { screen: stream } }, false, vi.fn(), vi.fn(), onScreenVolume),
        { onPeerVolume },
      ),
    );
    fireEvent.change(getByLabelText('Громкость Друг'), { target: { value: '0.65' } });
    expect(onPeerVolume).toHaveBeenCalledWith(peerId, 0.65);
    expect(onScreenVolume).not.toHaveBeenCalled();
    const slider = getByLabelText('Громкость демонстрации Друг');
    fireEvent.change(slider, { target: { value: '0.4' } });
    expect(onScreenVolume).toHaveBeenCalledWith(peerId, 0.4);
  });

  it('keeps the active screen control label compact', () => {
    const { getByRole } = render(view('screen'));
    expect(getByRole('button', { name: 'Остановить демонстрацию экрана' })).not.toBeNull();
  });

  it('opens the native screen chooser immediately without an intermediate dialog', () => {
    const onScreen = vi.fn();
    const { getByRole } = render(view('none', {}, false, onScreen));
    fireEvent.click(getByRole('button', { name: 'Демонстрация экрана' }));
    expect(onScreen).toHaveBeenCalledOnce();
  });

  it('centers call actions in islands and exposes fullscreen and popout controls', () => {
    const { container, getByRole } = render(view());
    expect(container.querySelectorAll('.voice-dock .dock-island')).toHaveLength(2);
    expect(container.querySelectorAll('.dock-split-control.device-on')).toHaveLength(1);
    expect(container.querySelectorAll('.dock-split-control.device-off')).toHaveLength(1);
    expect(getByRole('button', { name: 'Открыть звонок во весь экран' })).not.toBeNull();
    expect(getByRole('button', { name: 'Открыть звонок в отдельном окне' })).not.toBeNull();
    expect(container.querySelector('.connection-pill')?.textContent).toContain('Сигнал отличный');
    expect(container.querySelector('.connection-pill b')).toBeNull();
  });

  it('shows a neutral connecting state until the first connection-quality sample arrives', () => {
    const { container } = render(
      view('none', {}, false, vi.fn(), vi.fn(), vi.fn(), {
        signalingState: 'connected',
        signalStrength: 0,
      }),
    );
    const status = container.querySelector('.connection-pill');
    expect(status?.textContent).toContain('Подключение');
    expect(status?.getAttribute('data-quality')).toBe('connecting');
  });

  it('uses compact call actions beside chat and restores standard controls when chat is hidden', () => {
    const onConversationToggle = vi.fn();
    const compact = render(
      view('none', {}, false, vi.fn(), vi.fn(), vi.fn(), {
        conversation: true,
        conversationHidden: false,
        onConversationToggle,
      }),
    );
    expect(compact.container.querySelector('.conversation-call-compact')).not.toBeNull();
    expect(compact.container.querySelector('.call-view-controls')?.children).toHaveLength(2);
    expect(compact.container.querySelector('.conversation-chat-hide')?.textContent).toContain(
      'Скрыть чат',
    );
    fireEvent.click(compact.getByRole('button', { name: 'Скрыть чат' }));
    expect(onConversationToggle).toHaveBeenCalledOnce();
    compact.unmount();

    const expanded = render(
      view('none', {}, false, vi.fn(), vi.fn(), vi.fn(), {
        conversation: true,
        conversationHidden: true,
        onConversationToggle,
      }),
    );
    expect(expanded.container.querySelector('.conversation-call-compact')).toBeNull();
    expect(expanded.container.querySelector('.conversation-chat-hidden')).not.toBeNull();
    expect(expanded.container.querySelector('.call-view-controls')?.children).toHaveLength(2);
    expect(
      expanded
        .getByRole('button', { name: 'Показать чат' })
        .classList.contains('conversation-chat-hide'),
    ).toBe(true);
    expect(expanded.container.querySelector('.voice-dock .room-chat-control')).toBeNull();
  });

  it('shows missing conversation members as pulsing waiting cards for 30 seconds', () => {
    vi.useFakeTimers();
    try {
      const roomStartedAt = Date.now();
      const { container, getByLabelText, queryByLabelText } = render(
        view('none', {}, false, vi.fn(), vi.fn(), vi.fn(), {
          conversation: true,
          participants: [participants[0]!],
          roomStartedAt,
          waitingParticipants: [
            {
              id: '33333333-3333-4333-8333-333333333333',
              displayName: 'Ожидаемый друг',
              avatarUrl: 'https://example.com/waiting.webp',
            },
          ],
        }),
      );

      expect(getByLabelText('Ожидаемый друг — ожидаем подключения')).not.toBeNull();
      expect(container.querySelector('.connection-pill')?.textContent).toContain('Подключение');
      expect(container.querySelector('.call-timer')?.textContent).toContain('Ожидание');
      expect(container.querySelector('.waiting-participant-card')).not.toBeNull();
      expect(
        container.querySelector('.waiting-participant-card .participant-avatar'),
      ).not.toBeNull();
      act(() => vi.advanceTimersByTime(29_999));
      expect(queryByLabelText('Ожидаемый друг — ожидаем подключения')).not.toBeNull();
      act(() => vi.advanceTimersByTime(1));
      expect(queryByLabelText('Ожидаемый друг — ожидаем подключения')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows call controls on entry and reveals them again on pointer movement', () => {
    vi.useFakeTimers();
    try {
      const { container } = render(view());
      const room = container.querySelector<HTMLElement>('.room-shell');
      expect(room?.classList.contains('call-controls-visible')).toBe(true);
      act(() => vi.advanceTimersByTime(3500));
      expect(room?.classList.contains('call-controls-visible')).toBe(false);

      fireEvent.pointerMove(room!);
      expect(room?.classList.contains('call-controls-visible')).toBe(true);

      act(() => vi.advanceTimersByTime(999));
      expect(room?.classList.contains('call-controls-visible')).toBe(true);
      act(() => vi.advanceTimersByTime(2));
      expect(room?.classList.contains('call-controls-visible')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses an isolated viewport layer for the whole call', async () => {
    const { container, getByRole } = render(view());

    fireEvent.click(getByRole('button', { name: 'Открыть звонок во весь экран' }));
    await waitFor(() =>
      expect(container.querySelector('.room-shell.call-fullscreen')).not.toBeNull(),
    );
    expect(setWindowFullscreenMock).toHaveBeenCalledWith(true);
    isWindowFullscreenMock.mockResolvedValue(true);
    fireEvent.click(getByRole('button', { name: 'Выйти из полноэкранного режима' }));
    await waitFor(() => expect(container.querySelector('.room-shell.call-fullscreen')).toBeNull());
    expect(setWindowFullscreenMock).toHaveBeenLastCalledWith(false);
  });

  it('moves the active call to a native window and can restore it', async () => {
    const { findByRole, getByRole } = render(view());

    fireEvent.click(getByRole('button', { name: 'Открыть звонок в отдельном окне' }));

    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('call_popout_open', { expectedAuthEpoch: 7 }),
    );
    fireEvent.click(await findByRole('button', { name: 'Вернуть звонок в основное окно' }));
    expect(invokeMock).toHaveBeenCalledWith('call_popout_restore');
  });

  it('toggles fullscreen on the detached native call window only', async () => {
    const { findByRole, getByRole } = render(view());

    fireEvent.click(getByRole('button', { name: 'Открыть звонок в отдельном окне' }));
    fireEvent.click(await findByRole('button', { name: 'Открыть звонок во весь экран' }));

    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('call_popout_set_fullscreen', {
        fullscreen: true,
      }),
    );
    expect(setWindowFullscreenMock).not.toHaveBeenCalled();

    fireEvent.click(await findByRole('button', { name: 'Выйти из полноэкранного режима' }));
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('call_popout_set_fullscreen', {
        fullscreen: false,
      }),
    );
  });

  it('quickly selects microphone, output, and camera devices from dock arrows', () => {
    const onInputDevice = vi.fn();
    const onOutputDevice = vi.fn();
    const onCameraDevice = vi.fn();
    const mediaDevice = (kind: MediaDeviceKind, deviceId: string, label: string) =>
      ({ kind, deviceId, label, groupId: 'group', toJSON: () => ({}) }) as MediaDeviceInfo;
    const { getByRole, queryByRole } = render(
      view('none', {}, false, vi.fn(), vi.fn(), vi.fn(), {
        devices: {
          inputs: [mediaDevice('audioinput', 'mic-1', 'Микрофон USB')],
          outputs: [mediaDevice('audiooutput', 'speaker-1', 'Наушники USB')],
          cameras: [mediaDevice('videoinput', 'camera-1', 'Камера USB')],
        },
        onInputDevice,
        onOutputDevice,
        onCameraDevice,
      }),
    );

    fireEvent.click(getByRole('button', { name: 'Выбрать аудиоустройство' }));
    fireEvent.click(getByRole('menuitemradio', { name: 'Микрофон USB' }));
    expect(onInputDevice).toHaveBeenCalledWith('mic-1');

    fireEvent.click(getByRole('button', { name: 'Выбрать аудиоустройство' }));
    fireEvent.click(getByRole('menuitemradio', { name: 'Наушники USB' }));
    expect(onOutputDevice).toHaveBeenCalledWith('speaker-1');

    fireEvent.click(getByRole('button', { name: 'Выбрать камеру' }));
    expect(queryByRole('menuitemradio', { name: 'Камера USB' })).toBeNull();
    fireEvent.click(getByRole('button', { name: 'Системная камера' }));
    fireEvent.click(getByRole('menuitemradio', { name: 'Камера USB' }));
    expect(onCameraDevice).toHaveBeenCalledWith('camera-1');
  });

  it('closes the camera device menu when clicking outside it', () => {
    const { getByRole, queryByRole } = render(view());
    fireEvent.click(getByRole('button', { name: 'Выбрать камеру' }));
    expect(getByRole('menu', { name: 'Камера' })).not.toBeNull();
    fireEvent.mouseDown(document.body);
    expect(queryByRole('menu', { name: 'Камера' })).toBeNull();
  });

  it('opens the same camera preview from the camera device menu', () => {
    const { getByRole, getByText } = render(view());
    fireEvent.click(getByRole('button', { name: 'Выбрать камеру' }));
    fireEvent.click(getByRole('button', { name: 'Предпросмотр камеры' }));
    expect(getByRole('dialog', { name: 'Готовы к видеочату?' })).not.toBeNull();
    expect(getByText('Пусто')).not.toBeNull();
    expect(getByText('Размытие')).not.toBeNull();
    expect(getByText('Свой фон')).not.toBeNull();
    fireEvent.click(getByRole('button', { name: 'Закрыть предпросмотр' }));
  });

  it('selects a camera from the styled preview menu', () => {
    const camera = {
      deviceId: 'camera-1',
      groupId: 'group-1',
      kind: 'videoinput',
      label: 'Камера USB',
      toJSON: () => ({}),
    } as MediaDeviceInfo;
    const { getByRole } = render(
      view('none', {}, false, vi.fn(), vi.fn(), vi.fn(), {
        devices: { inputs: [], outputs: [], cameras: [camera] },
      }),
    );

    fireEvent.click(getByRole('button', { name: 'Выбрать камеру' }));
    fireEvent.click(getByRole('button', { name: 'Предпросмотр камеры' }));
    fireEvent.click(getByRole('button', { name: /Выбрать камеру\. Системная камера/ }));
    fireEvent.click(getByRole('option', { name: /Камера USB/ }));

    expect(getByRole('button', { name: /Выбрать камеру\. Камера USB/ })).toBeTruthy();
  });

  it('shows creator recording controls and a dismissible start banner', () => {
    const onRecording = vi.fn();
    const onRecordingBannerClose = vi.fn();
    const { getByRole, getByText } = render(
      view('none', {}, false, vi.fn(), vi.fn(), vi.fn(), {
        recordingState: { phase: 'recording', startedAt: Date.now() },
        recordingBannerMessage: 'Гера начал(а) запись экрана',
        onRecording,
        onRecordingBannerClose,
      }),
    );
    fireEvent.click(getByRole('button', { name: 'Остановить запись экрана' }));
    expect(onRecording).toHaveBeenCalledOnce();
    expect(getByText('Гера начал(а) запись экрана')).not.toBeNull();
    fireEvent.click(getByRole('button', { name: 'ОК' }));
    expect(onRecordingBannerClose).toHaveBeenCalledOnce();
  });

  it('hides ownership and moderation in direct calls while keeping equal recording access', () => {
    const { queryByText, getByRole, queryByRole } = render(
      view('none', {}, false, vi.fn(), vi.fn(), vi.fn(), {
        conversation: true,
        conversationType: 'direct',
      }),
    );
    expect(queryByText(/Создатель/)).toBeNull();
    expect(getByRole('button', { name: 'Начать запись экрана' })).not.toBeNull();
    const trigger = getByRole('button', { name: 'Действия для Друг' });
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue(
      DOMRect.fromRect({ x: 150, y: 100, width: 30, height: 28 }),
    );
    fireEvent.click(trigger);
    const drawer = getByRole('dialog', { name: 'Управление участником Друг' });
    expect(drawer.style.top).toBe('136px');
    expect(drawer.dataset.side).toBe('below');
    vi.mocked(trigger.getBoundingClientRect).mockReturnValue(
      DOMRect.fromRect({ x: 150, y: window.innerHeight - 25, width: 30, height: 25 }),
    );
    fireEvent(window, new Event('resize'));
    expect(drawer.dataset.side).toBe('above');
    vi.spyOn(trigger.closest('.participant-card')!, 'getBoundingClientRect').mockReturnValue(
      DOMRect.fromRect({ x: 110, y: 80, width: 210, height: 150 }),
    );
    Object.defineProperty(drawer, 'offsetWidth', { configurable: true, value: 224 });
    fireEvent(window, new Event('resize'));
    expect(drawer.dataset.side).toBe('right');
    expect(drawer.style.left).toBe('328px');
    expect(drawer.closest('.participant-card')).toBeNull();
    expect(queryByRole('menuitem', { name: 'Выключить микрофон' })).toBeNull();
    fireEvent.mouseDown(document.body);
    expect(queryByRole('dialog', { name: 'Управление участником Друг' })).toBeNull();
    fireEvent.click(getByRole('button', { name: 'Действия для Друг' }));
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(queryByRole('dialog', { name: 'Управление участником Друг' })).toBeNull();
  });

  it('labels only the owner in a group call and keeps owner moderation', () => {
    const { getByText, getByRole } = render(
      view('none', {}, false, vi.fn(), vi.fn(), vi.fn(), {
        conversation: true,
        conversationType: 'group',
      }),
    );
    expect(getByText('Создатель группы')).not.toBeNull();
    fireEvent.click(getByRole('button', { name: 'Действия для Друг' }));
    expect(getByRole('menuitem', { name: 'Выключить микрофон' })).not.toBeNull();
  });

  it('shows the call timer and sends one of five reactions', () => {
    const onReaction = vi.fn();
    const { getByRole, getByLabelText } = render(view('none', {}, false, vi.fn(), onReaction));
    expect(getByLabelText(/Длительность звонка 01:05/)).not.toBeNull();
    fireEvent.click(getByRole('button', { name: 'Отправить реакцию' }));
    expect(getByRole('menu', { name: 'Реакции' }).querySelectorAll('button')).toHaveLength(5);
    fireEvent.click(getByRole('menuitem', { name: 'Отправить реакцию 🎉' }));
    expect(onReaction).toHaveBeenCalledWith('🎉');
  });

  it('keeps the original conversation duration after reconnecting to an existing room', () => {
    const { getByLabelText } = render(
      view('none', {}, false, vi.fn(), vi.fn(), vi.fn(), {
        conversation: true,
        roomStartedAt: Date.now() - 20 * 60_000,
      }),
    );
    expect(getByLabelText(/Длительность звонка 20:0[01]/)).not.toBeNull();
  });

  it('portals camera preview over the complete workspace while keeping the sidebar outside', async () => {
    const rect = { left: 260, top: 30, width: 900, height: 700 } as DOMRect;
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    const result = render(
      <main>
        <aside>Navigation</aside>
        <section className="account-room-workspace">
          {view('none', {}, false, vi.fn(), vi.fn(), vi.fn(), {
            embedded: true,
            conversation: true,
            conversationHidden: true,
          })}
        </section>
      </main>,
    );
    const workspace = result.container.querySelector('.account-room-workspace')!;
    vi.spyOn(workspace, 'getBoundingClientRect').mockReturnValue(rect);
    fireEvent.click(result.getByRole('button', { name: 'Включить камеру' }));
    const dialog = result.getByRole('dialog', { name: 'Готовы к видеочату?' });
    expect(result.container.contains(dialog)).toBe(false);
    expect(dialog.parentElement?.parentElement).toBe(document.body);
    expect(dialog.parentElement?.style.left).toBe('260px');
    expect(dialog.parentElement?.style.width).toBe('900px');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(result.queryByRole('dialog', { name: 'Готовы к видеочату?' })).toBeNull();
    vi.unstubAllGlobals();
  });

  it('keeps all existing call-control handlers wired through camera preview', async () => {
    const handlers = {
      onMute: vi.fn(),
      onCamera: vi.fn(),
      onSettings: vi.fn(),
      onLeave: vi.fn(),
    };
    const { getByRole } = render(view('none', {}, false, vi.fn(), vi.fn(), vi.fn(), handlers));
    fireEvent.click(getByRole('button', { name: 'Выключить микрофон' }));
    fireEvent.click(getByRole('button', { name: 'Включить камеру' }));
    const preview = getByRole('dialog', { name: 'Готовы к видеочату?' });
    const enableCamera = within(preview).getByText('Включить камеру').closest('button')!;
    await waitFor(() => expect((enableCamera as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(enableCamera);
    fireEvent.click(getByRole('button', { name: 'Настройки аудио и устройств' }));
    fireEvent.click(getByRole('button', { name: 'Выйти из комнаты' }));
    expect(handlers.onMute).toHaveBeenCalledOnce();
    expect(handlers.onCamera).toHaveBeenCalledOnce();
    expect(handlers.onSettings).toHaveBeenCalledOnce();
    expect(handlers.onLeave).toHaveBeenCalledOnce();
  });

  it('provides concise phone labels for every visible call action', () => {
    const { container, getByRole } = render(view());
    const labels = Array.from(container.querySelectorAll('.dock-mobile-label')).map((label) =>
      label.textContent?.trim(),
    );

    expect(labels).toEqual([
      'Микрофон',
      'Камера',
      'Активность',
      'Ещё',
      'Экран',
      'Запись',
      'Реакции',
      'Чат',
      'Настройки',
      'Выйти',
    ]);

    const more = getByRole('button', { name: 'Показать ещё' });
    fireEvent.click(more);
    expect(more.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('.voice-dock')?.classList.contains('mobile-actions-open')).toBe(
      true,
    );
    fireEvent.click(getByRole('button', { name: 'Скрыть дополнительные действия' }));
    expect(container.querySelector('.voice-dock')?.classList.contains('mobile-actions-open')).toBe(
      false,
    );
  });

  it('shows Activity on entry and only shows a hint for locked accounts', () => {
    const { container, getByText } = render(view());
    const dock = container.querySelector('.voice-dock')!;
    expect(dock.closest('.room-shell')?.classList.contains('call-controls-visible')).toBe(true);
    fireEvent.click(dock.querySelector('.activity-control-desktop')!);
    expect(getByText('Скоро').getAttribute('role')).toBe('status');
  });

  it('opens the ephemeral room chat and sends a message', () => {
    const onRoomChatSend = vi.fn(() => true);
    const { container, getByRole, getByLabelText, queryByLabelText } = render(
      view('none', {}, false, vi.fn(), vi.fn(), vi.fn(), { onRoomChatSend }),
    );
    fireEvent.click(getByRole('button', { name: 'Чат комнаты' }));
    const composer = getByLabelText('Сообщение в чат комнаты');
    fireEvent.change(composer, { target: { value: 'Привет комнате' } });
    fireEvent.keyDown(composer, { key: 'Enter' });
    expect(onRoomChatSend).toHaveBeenCalledWith('Привет комнате');
    fireEvent.click(getByRole('button', { name: 'Чат комнаты' }));
    const panel = container.querySelector('.room-chat-panel') as HTMLElement;
    expect(panel.classList.contains('closing')).toBe(true);
    fireEvent.animationEnd(panel);
    expect(queryByLabelText('Сообщение в чат комнаты')).toBeNull();
  });

  it('counts remote room messages while closed and clears the badge when chat opens', () => {
    const { rerender, getByRole, getByText, queryByText } = render(view());
    rerender(
      view('none', {}, false, vi.fn(), vi.fn(), vi.fn(), {
        roomChatMessages: [
          {
            id: '33333333-3333-4333-8333-333333333333',
            participantId: peerId,
            senderName: 'Друг',
            text: 'Новое сообщение',
            timestamp: Date.now(),
          },
          {
            id: '44444444-4444-4444-8444-444444444444',
            participantId: peerId,
            senderName: 'Друг',
            text: 'Ещё одно сообщение',
            timestamp: Date.now() + 1,
          },
        ],
      }),
    );
    expect(getByText('2').classList.contains('room-chat-badge')).toBe(true);
    fireEvent.click(getByRole('button', { name: 'Чат комнаты, непрочитанных сообщений: 2' }));
    expect(queryByText('2')).toBeNull();
  });

  it('does not count own room messages as unread', () => {
    const { rerender, queryByText } = render(view());
    rerender(
      view('none', {}, false, vi.fn(), vi.fn(), vi.fn(), {
        roomChatMessages: [
          {
            id: '55555555-5555-4555-8555-555555555555',
            participantId: selfId,
            senderName: 'Я',
            text: 'Моё сообщение',
            timestamp: Date.now(),
          },
        ],
      }),
    );
    expect(queryByText('1')).toBeNull();
  });

  it('keeps screen sharing on the stage and lets the participant strip collapse', () => {
    const onScreenFocusChange = vi.fn();
    const { container, getByRole, queryByRole } = render(
      view('none', { [peerId]: { screen: stream } }, false, vi.fn(), vi.fn(), vi.fn(), {
        onScreenFocusChange,
      }),
    );
    expect(queryByRole('button', { name: 'Раскрыть демонстрацию экрана Друг' })).toBeNull();
    expect(container.querySelector('.presentation-participants.visible')).not.toBeNull();
    const participantToggle = getByRole('button', { name: 'Скрыть участников' });
    fireEvent.mouseDown(participantToggle.querySelector('svg')!, { button: 0 });
    expect(container.querySelector('.presentation-participants.collapsed')).not.toBeNull();
    fireEvent.mouseDown(getByRole('button', { name: 'Показать участников' }), { button: 0 });
    expect(container.querySelector('.presentation-participants.visible')).not.toBeNull();
    expect(
      container.querySelector('.room-shell > .room-session-meta .room-security'),
    ).not.toBeNull();
    expect(container.querySelector('.room-shell > .room-session-meta .call-timer')).not.toBeNull();
    expect(
      container.querySelector('.voice-dock .presentation-participants-dock-toggle'),
    ).not.toBeNull();
    expect(container.querySelector('.presentation-participants-toggle')).toBeNull();
    expect(container.querySelector('.participants-heading h1')?.textContent).toBe('Участники');
    expect(container.querySelector('.room-shell.has-presentation')).not.toBeNull();
    expect(onScreenFocusChange).not.toHaveBeenCalled();
  });

  it('toggles the shared screen from both the familiar surface click and explicit control', async () => {
    const { getByLabelText, getByRole } = render(view('none', { [peerId]: { screen: stream } }));
    const screen = getByLabelText('Экран Друг');
    const stage = screen.closest('.screen-stage');
    const stageShell = screen.closest('.screen-stage-shell');

    fireEvent.click(screen);
    await waitFor(() =>
      expect(stage?.classList.contains('screen-stage-window-fullscreen')).toBe(true),
    );
    fireEvent.click(screen);
    await waitFor(() =>
      expect(stage?.classList.contains('screen-stage-window-fullscreen')).toBe(false),
    );
    fireEvent.click(getByRole('button', { name: 'Развернуть демонстрацию экрана' }));
    await waitFor(() =>
      expect(stage?.classList.contains('screen-stage-window-fullscreen')).toBe(true),
    );
    expect(stageShell?.classList.contains('media-fullscreen-shell')).toBe(true);
    fireEvent.click(getByRole('button', { name: 'Свернуть демонстрацию экрана' }));
    await waitFor(() =>
      expect(stage?.classList.contains('screen-stage-window-fullscreen')).toBe(false),
    );
    expect(stageShell?.classList.contains('media-fullscreen-shell')).toBe(false);
  });

  it('keeps the account sidebar visible for media expansion until the whole call is fullscreen', async () => {
    const { container, getByLabelText, getByRole } = render(
      view('none', { [peerId]: { screen: stream } }, false, vi.fn(), vi.fn(), vi.fn(), {
        embedded: true,
      }),
    );
    const screen = getByLabelText('Экран Друг');
    const stageShell = screen.closest('.screen-stage-shell');

    fireEvent.click(screen);
    expect(stageShell?.classList.contains('media-workspace-fullscreen-shell')).toBe(true);

    fireEvent.click(getByRole('button', { name: 'Открыть звонок во весь экран' }));
    await waitFor(() =>
      expect(container.querySelector('.room-shell.call-fullscreen')).not.toBeNull(),
    );
    expect(stageShell?.classList.contains('media-fullscreen-shell')).toBe(true);
    expect(stageShell?.classList.contains('media-workspace-fullscreen-shell')).toBe(false);
  });

  it('uses the entire detached window when expanding a shared screen', async () => {
    const { getByLabelText, getByRole } = render(
      view('none', { [peerId]: { screen: stream } }, false, vi.fn(), vi.fn(), vi.fn(), {
        embedded: true,
      }),
    );

    fireEvent.click(getByRole('button', { name: 'Открыть звонок в отдельном окне' }));
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('call_popout_open', { expectedAuthEpoch: 7 }),
    );
    fireEvent.click(getByLabelText('Экран Друг'));

    const stageShell = getByLabelText('Экран Друг').closest('.screen-stage-shell');
    expect(stageShell?.classList.contains('media-fullscreen-shell')).toBe(true);
    expect(stageShell?.classList.contains('media-workspace-fullscreen-shell')).toBe(false);
  });

  it('keeps the share visible before the stage is measured and exposes playback recovery', () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    try {
      const { container, getByRole } = render(view('screen'));
      const stage = container.querySelector<HTMLElement>('.screen-stage-shell')!;
      const video = stage.querySelector('video')!;
      expect(stage.style.width).toBe('');
      expect(stage.style.height).toBe('');
      expect(stage.querySelector('.screen-stage-waiting')).not.toBeNull();
      fireEvent.error(video);
      expect(getByRole('button', { name: 'Повторить подключение' })).not.toBeNull();
      fireEvent.playing(video);
      expect(stage.querySelector('.screen-stage-waiting')).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('shows screen as the stage and keeps the camera in the participant strip', () => {
    const { container } = render(view('both'));
    const stageShell = container.querySelector<HTMLElement>('.screen-stage-shell');
    const stage = container.querySelector<HTMLElement>('.screen-stage');
    const screenVideo = stage?.querySelector('video');
    expect(stage).not.toBeNull();
    expect(container.querySelector('.participant-strip .camera-tile')).not.toBeNull();
    expect(container.querySelectorAll('video')).toHaveLength(2);
    Object.defineProperties(screenVideo!, {
      videoWidth: { configurable: true, value: 1600 },
      videoHeight: { configurable: true, value: 1000 },
    });
    fireEvent.loadedMetadata(screenVideo!);
    expect(stageShell?.style.getPropertyValue('--screen-aspect-ratio')).toBe('1.6');
    expect(stage?.querySelector('.screen-stage-title')).toBeNull();
    expect(stageShell?.querySelector('.screen-stage-toolbar')).not.toBeNull();
    expect(stageShell?.querySelector('.screen-stage-creator .creator-badge')).not.toBeNull();
  });

  it('opens a camera outside the participant strip and closes it by click or Escape', async () => {
    const { container, getByLabelText } = render(view('screen', { [peerId]: { camera: stream } }));
    const compactCamera = container.querySelector('.participant-strip .compact-tile.camera-tile');
    expect(compactCamera).not.toBeNull();
    expect(compactCamera?.querySelector('.video-fullscreen')).toBeNull();
    expect(compactCamera?.querySelector('.participant-menu-button')).not.toBeNull();

    fireEvent.click(getByLabelText('Камера Друг'));
    const overlay = await waitFor(() =>
      expect(container.querySelector('.camera-focus-overlay')).not.toBeNull(),
    ).then(() => container.querySelector('.camera-focus-overlay'));
    expect(compactCamera?.classList.contains('camera-tile-window-fullscreen')).toBe(false);
    fireEvent.click(within(overlay as HTMLElement).getByLabelText('Камера Друг'));
    expect(container.querySelector('.camera-focus-overlay')).not.toBeNull();
    fireEvent.click(overlay!);
    await waitFor(() => expect(container.querySelector('.camera-focus-overlay')).toBeNull());

    fireEvent.click(getByLabelText('Камера Друг'));
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(container.querySelector('.camera-focus-overlay')).toBeNull());
  });

  it('keeps the account sidebar visible when expanding a camera in the embedded call', () => {
    const { container, getByLabelText } = render(
      view('none', { [peerId]: { camera: stream } }, false, vi.fn(), vi.fn(), vi.fn(), {
        embedded: true,
      }),
    );
    fireEvent.click(getByLabelText('Камера Друг'));
    expect(
      container.querySelector('.camera-focus-overlay.media-workspace-fullscreen-shell'),
    ).not.toBeNull();
  });

  it('shows screen-share resolution and frame rate next to the expand control', async () => {
    const qualityStream = videoStream({ width: 1920, height: 1080, frameRate: 30 });
    const { getByLabelText } = render(view('none', { [peerId]: { screen: qualityStream } }));
    await waitFor(() =>
      expect(getByLabelText('Параметры демонстрации экрана').textContent).toBe(
        '1920×1080 · 30 FPS',
      ),
    );
  });

  it('mirrors camera video in tiles', () => {
    const { container } = render(view('camera'));
    expect(container.querySelectorAll('video.mirrored')).toHaveLength(1);
  });

  it('does not mirror a remote participant camera', () => {
    const { getByLabelText } = render(view('none', { [peerId]: { camera: stream } }));
    expect(getByLabelText('Камера Друг').classList.contains('mirrored')).toBe(false);
  });

  it('can disable mirroring for the local camera preview', () => {
    const { getByLabelText } = render(
      view('camera', {}, false, vi.fn(), vi.fn(), vi.fn(), { mirrorSelfVideo: false }),
    );
    expect(getByLabelText('Камера Гера').classList.contains('mirrored')).toBe(false);
  });

  it('splits the stage when two screens are shared', () => {
    const remoteScreen = videoStream();
    const { container, getByLabelText, queryByRole } = render(
      view('both', { [peerId]: { camera: stream, screen: remoteScreen } }),
    );
    expect(getByLabelText('Экран Гера')).not.toBeNull();
    expect(getByLabelText('Экран Друг')).not.toBeNull();
    expect(container.querySelector('.presentation-stage-grid')?.getAttribute('data-count')).toBe(
      '2',
    );
    expect(container.querySelectorAll('.presentation-stage-grid .screen-stage-shell')).toHaveLength(
      2,
    );
    expect(queryByRole('button', { name: 'Показать экран Друг' })).toBeNull();
  });
});
