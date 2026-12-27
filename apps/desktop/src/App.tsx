import { applyInterfaceTheme, interfaceTheme } from './lib/interface-theme';
import { AppToast } from './components/AppToast';
import { useSoloCallTimeout } from './lib/use-solo-call-timeout';
import { clearAccountView } from './lib/account-view-cache';
import { mergeParticipantAudioState } from '@freetalk/protocol';
import { useCallAudioControls } from './lib/call-audio-controls';
import { t } from './lib/app-language';
import { subscribeSubscriptionStoreRequest } from './lib/subscription-navigation';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import { ChevronLeft, PhoneCall } from 'lucide-react';
import { invoke } from '@tauri-apps/api/core';
import { DEFAULT_ICE_SERVERS, ROOM_MAX_PARTICIPANTS } from '@freetalk/config';
import type {
  ClientMessage,
  Participant,
  Reaction,
  RoomActivity,
  RoomActivityAction,
  RoomChatMessage,
  RoomChatAction,
  ServerMessage,
} from '@freetalk/protocol';
import { AudioManager } from './lib/audio-manager';
import { connectionDiagnostics } from './lib/connection-diagnostics';
import { hasTurnServer } from './lib/ice-config';
import {
  DEFAULT_INVITE_BASE_URL,
  parseRoomInviteQuery,
  roomInviteUrl,
  subscribeToRoomDeepLinks,
} from './lib/deep-link';
import { NotificationSounds, ParticipantNotificationTracker } from './lib/notification-sounds';
import { PeerManager } from './lib/peer-manager';
import { RemoteAudio } from './lib/remote-audio';
import { playMicrophoneToggleSound } from './lib/microphone-sounds';
import { generateRoomCode, parseRoomCode } from './lib/room-code';
import {
  CHAT_TEXT_BASE_SCALE,
  defaultSettings,
  loadSettings,
  saveSettings,
  type LocalSettings,
} from './lib/settings';
import { nextProfileChangeHistory } from './lib/profile';
import { SignalingClient, type SignalingState } from './lib/signaling-client';
import { ChatRealtimeClient } from './lib/chat-realtime';
import { emitChatInteraction } from './lib/chat-interactions';
import { markVoiceActivity, setCallActive } from './lib/presence-activity';
import { queueCallTimeoutNotice, startServiceDelivery } from './lib/service-chat';
import { IncomingCallRingtone } from './lib/incoming-call-ringtone';
import { IncomingCallState } from './lib/incoming-call-state';
import {
  isMacDesktop,
  MacBackgroundCalls,
  type MacCallResumeReason,
  type MacIncomingCallAction,
} from './lib/macos-background-calls';
import { pendingCallInvitation } from './lib/pending-call-invitation';
import {
  VideoManager,
  ScreenCaptureCancelledError,
  type LocalVideoState,
  type VideoMediaSource,
} from './lib/video-manager';
import type { VideoPreferences } from './lib/video-quality';
import {
  checkForUpdate,
  currentVersion,
  installPendingUpdate,
  type UpdateStatus,
} from './lib/updater';
import {
  RoomView,
  type PeerUiState,
  type RemoteVideoUiState,
  type WaitingCallParticipant,
} from './components/RoomView';
import { SettingsPanel, type SettingsTab } from './components/SettingsPanel';
import { IncomingCallDialog, type IncomingCallInvitation } from './components/IncomingCallDialog';
import { WelcomeScreen } from './components/WelcomeScreen';
import { HomeView, type HomeSidebarState } from './components/HomeView';
import {
  AccountSidebar,
  type AccountDestination,
  type AccountPage,
} from './components/AccountSidebar';
import { accountClient, ApiError, type AccountUser } from './lib/api-client';
import { NativeSessionError } from './lib/native-auth-session';
import { useAccountSubscription, useSubscription } from './lib/subscription';
import { setRoomPlanLimits } from './lib/subscription-state';
import { planLimitsSchema } from '@freetalk/protocol';
import { clearChatImageCache } from './lib/chat-image-cache';
import {
  clearAccountMediaCache,
  collectAccountMediaUrls,
  setActiveAccountMediaScope,
  warmAccountMediaCache,
} from './lib/account-media-cache';
import {
  ACCOUNT_SIDEBAR_MAX_WIDTH,
  ACCOUNT_SIDEBAR_MIN_WIDTH,
  useAccountSidebarWidth,
} from './lib/account-sidebar-width';
import mascot from './assets/freetalk-mascot.png';
import { playRecordingStartNotification } from './lib/recording-start-sound';
import { publishActivityPointer } from './lib/activity-pointers';
import { ScreenRecorder, type ScreenRecordingState } from './lib/screen-recorder';
import { calculateSignalStrength } from './lib/network-quality';
import { uploadRoomChatFile } from './lib/room-chat-files';
import type { CallDockState } from './components/CallDock';
import type { ChatCallContext } from './components/ChatCallWaiting';
import { BrowserNotificationPrompt } from './components/BrowserNotificationPrompt';
import { MobileNavigation } from './components/MobileNavigation';
import { clampConversationCallHeight } from './lib/conversation-call-lifecycle';
import {
  clearBrowserActiveCall,
  readBrowserActiveCall,
  saveBrowserActiveCall,
} from './lib/active-call-resume';
import { useMobileLayout } from './lib/mobile-layout';
import { useSessionRestoreRetry } from './lib/use-session-restore-retry';
const signalingUrl = import.meta.env.VITE_SIGNALING_URL || 'ws://127.0.0.1:8787/ws';
const inviteBaseUrl = import.meta.env.VITE_INVITE_BASE_URL || DEFAULT_INVITE_BASE_URL;
const NO_LOCAL_VIDEO: LocalVideoState = {
  cameraEnabled: false,
  screenEnabled: false,
  screenAudioEnabled: false,
  source: 'none',
};

function pinConversationToBottom(workspace: HTMLElement) {
  const messages = workspace.querySelector<HTMLElement>('.message-scroll-container');
  if (messages) messages.scrollTop = messages.scrollHeight;
}

function closeIncomingCallNotification(invitationId: string) {
  navigator.serviceWorker?.controller?.postMessage({
    type: 'trlka-incoming-call-resolved',
    invitationId,
  });
}

interface EnterRoomOptions {
  camera?: boolean;
  chatId?: string;
  room?: string;
  authToken?: string;
  displayName?: string;
  guest?: boolean;
  resume?: boolean;
  resumeRecreateAttempted?: boolean;
}

function processingSettings(settings: LocalSettings) {
  return {
    transmissionMode: settings.transmissionMode,
    vadThreshold: settings.vadThreshold,
    noiseSuppression: settings.noiseSuppression,
    autoGainControl: settings.autoGainControl,
    echoCancellation: settings.echoCancellation,
    comfortNoise: settings.comfortNoise,
  };
}

function videoPreferences(settings: LocalSettings): VideoPreferences {
  return {
    cameraDeviceId: settings.cameraDeviceId,
    screenResolution: settings.screenResolution,
    screenFrameRate: settings.screenFrameRate,
    screenContentMode: settings.screenContentMode,
    screenAudioByDefault: settings.screenAudioByDefault,
    screenAdaptiveQuality: settings.screenAdaptiveQuality,
  };
}

function storedIdentity(key: string) {
  const existing = sessionStorage.getItem(key);
  if (existing) return existing;
  const value = crypto.randomUUID();
  sessionStorage.setItem(key, value);
  return value;
}

function telemetryPlatform():
  'windows' | 'macos-arm64' | 'macos-x64' | 'linux' | 'web' | 'android' | 'ios' | 'unknown' {
  const value = navigator.userAgent.toLowerCase();
  if (value.includes('windows')) return 'windows';
  if (value.includes('android')) return 'android';
  if (value.includes('iphone') || value.includes('ipad')) return 'ios';
  if (value.includes('mac')) return value.includes('arm64') ? 'macos-arm64' : 'macos-x64';
  if (value.includes('linux')) return 'linux';
  return typeof window !== 'undefined' ? 'web' : 'unknown';
}

async function warmInitialAccountMedia(user: AccountUser) {
  setActiveAccountMediaScope(user.id);
  const results = await Promise.allSettled([
    accountClient.request('/v1/chats'),
    accountClient.request('/v1/friends'),
    accountClient.request('/v1/history'),
  ]);
  const payloads = results.flatMap((result) =>
    result.status === 'fulfilled' ? [result.value] : [],
  );
  await warmAccountMediaCache(user.id, collectAccountMediaUrls(user, ...payloads));
}

export function App() {
  const mobileLayout = useMobileLayout();
  const [settings, setSettings] = useState(loadSettings);
  const [accountUser, setAccountUser] = useState<AccountUser>();
  const accountViewGeneration = useRef(0);
  useAccountSubscription(accountUser?.id);
  const subscription = useSubscription();
  useEffect(() => interfaceTheme.connect(accountUser?.id), [accountUser?.id]);
  const [accountReady, setAccountReady] = useState(false);
  const [restoreFailed, setRestoreFailed] = useState(false);
  const [restoreAttempt, setRestoreAttempt] = useState(0);
  const restoreFailedRef = useRef(false);
  const [restoreError, setRestoreError] = useState<unknown>();
  const retrySavedSession = useCallback(() => {
    if (!restoreFailedRef.current) return false;
    restoreFailedRef.current = false;
    setRestoreAttempt((attempt) => attempt + 1);
    return true;
  }, []);
  const retryRestoreManually = useSessionRestoreRetry({
    failed: restoreFailed,
    busy: !accountReady,
    error: restoreError,
    retry: retrySavedSession,
  });
  const [authBusy, setAuthBusy] = useState(false);
  const [captchaRequired, setCaptchaRequired] = useState(false);
  const [guestMode, setGuestMode] = useState(false);
  const [lockedFeatureOpen, setLockedFeatureOpen] = useState(false);
  const [name, setName] = useState(settings.displayName);
  const [roomId, setRoomId] = useState<string>();
  useLayoutEffect(() => {
    document.documentElement.dataset.authScreen = String(!accountUser && !roomId);
    applyInterfaceTheme();
    return () => {
      delete document.documentElement.dataset.authScreen;
    };
  }, [accountUser, roomId]);
  const [callChatId, setCallChatId] = useState<string>();
  const callChatRef = useRef<string | undefined>(undefined);
  const pendingChatRing = useRef(false);
  const pendingChatRingAttempts = useRef(0);
  const [callTitle, setCallTitle] = useState('Комната Trlka');
  const { muted, deafened, setMuted, setDeafened } = useCallAudioControls();
  const callAudioStateRef = useRef({ muted, deafened });
  callAudioStateRef.current = { muted, deafened };
  const audioActionVersion = useRef(0);
  const [callToolbarTarget, setCallToolbarTarget] = useState<HTMLDivElement | null>(null);
  const [preferredConversationHidden, setConversationHidden] = useState(false);
  const [activityTabletVisible, setActivityTabletVisible] = useState(false);
  // The tablet temporarily covers chat; it must not change the user's layout choice.
  const conversationHidden = preferredConversationHidden || activityTabletVisible;
  const [mobileCallMinimized, setMobileCallMinimized] = useState(false);
  const [callExiting, setCallExiting] = useState(false);
  const [dismissedWaitingParticipantIds, setDismissedWaitingParticipantIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [cameraPreviewRequest, setCameraPreviewRequest] = useState(0);
  const [roomDestination, setRoomDestination] = useState<AccountDestination>('room');
  const [roomActiveChatId, setRoomActiveChatId] = useState<string>();
  const [roomSidebarState, setRoomSidebarState] = useState<HomeSidebarState>();
  const [participants, setParticipants] = useState<Participant[]>([]);
  const [peerState, setPeerState] = useState<PeerUiState>({});
  const [localSpeaking, setLocalSpeaking] = useState(false);
  const [inputLevel, setInputLevel] = useState(0);
  const [signalState, setSignalState] = useState<SignalingState>('offline');
  const [signalStrength, setSignalStrength] = useState(100);
  const [signalPing, setSignalPing] = useState(0);
  const [reconnectAttempt, setReconnectAttempt] = useState(0);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsTab>('audio');
  const [joining, setJoining] = useState(false);
  const [inviteCopied, setInviteCopied] = useState(false);
  const [pendingInviteRoom, setPendingInviteRoom] = useState(() =>
    parseRoomInviteQuery(window.location.search),
  );
  const [devices, setDevices] = useState<{
    inputs: MediaDeviceInfo[];
    outputs: MediaDeviceInfo[];
    cameras: MediaDeviceInfo[];
  }>({ inputs: [], outputs: [], cameras: [] });
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus>({ kind: 'idle' });
  const [appVersion, setAppVersion] = useState('0.4.0-beta.1');
  const [turnAvailable, setTurnAvailable] = useState(false);
  const [localVideo, setLocalVideo] = useState<LocalVideoState>(NO_LOCAL_VIDEO);
  const [remoteVideos, setRemoteVideos] = useState<RemoteVideoUiState>({});
  const [videoBusy, setVideoBusy] = useState(false);
  const [roomChatMessages, setRoomChatMessages] = useState<RoomChatMessage[]>([]);
  const [roomChatEnhanced, setRoomChatEnhanced] = useState(false);
  const [roomChatToken, setRoomChatToken] = useState<string>();
  const [roomActivity, setRoomActivity] = useState<RoomActivity>();
  const [screenFocusMode, setScreenFocusMode] = useState(false);
  const [screenRecording, setScreenRecording] = useState<ScreenRecordingState>({ phase: 'idle' });
  const [recordingBannerMessage, setRecordingBannerMessage] = useState('');
  const [incomingCall, setIncomingCall] = useState<IncomingCallInvitation>();
  const [incomingCallSeconds, setIncomingCallSeconds] = useState(30);
  const [incomingCallBusy, setIncomingCallBusy] = useState(false);
  const {
    width: roomSidebarWidth,
    startResize: startRoomSidebarResize,
    resize: resizeRoomSidebar,
    finishResize: finishRoomSidebarResize,
    resizeWithKeyboard: resizeRoomSidebarWithKeyboard,
    resetWidth: resetRoomSidebarWidth,
  } = useAccountSidebarWidth();

  const openSettings = useCallback((tab: SettingsTab = 'audio') => {
    setSettingsInitialTab(tab);
    setSettingsOpen(true);
  }, []);
  const subscriptionNavigationAccount = accountUser?.id;
  useEffect(
    () =>
      subscribeSubscriptionStoreRequest(() => {
        if (!subscriptionNavigationAccount) return;
        setSettingsOpen(false);
        setScreenFocusMode(false);
        if (roomId) {
          setRoomDestination('store');
          setMobileCallMinimized(true);
        }
        if (document.fullscreenElement && typeof document.exitFullscreen === 'function')
          void document.exitFullscreen().catch(() => undefined);
      }),
    [subscriptionNavigationAccount, roomId],
  );
  const [roomStartedAt, setRoomStartedAt] = useState(0);
  const [reactions, setReactions] = useState<
    Array<{ id: string; participantId: string; reaction: Reaction }>
  >([]);
  const selfId = useRef(storedIdentity('freetalk.clientId'));
  const sessionId = useRef(storedIdentity('freetalk.sessionId'));
  const audio = useRef<AudioManager | undefined>(undefined);
  const video = useRef<VideoManager | undefined>(undefined);
  const screenRecorder = useRef<ScreenRecorder | undefined>(undefined);
  const remoteVideoStreams = useRef(
    new Map<string, Partial<Record<VideoMediaSource, MediaStream>>>(),
  );
  const peers = useRef<PeerManager | undefined>(undefined);
  useEffect(() => {
    video.current?.refreshPlanLimits?.();
    peers.current?.setVideoPreferences(videoPreferences(settingsRef.current));
  }, [subscription]);
  const signaling = useRef<SignalingClient | undefined>(undefined);
  const currentIceServers = useRef<RTCIceServer[]>(DEFAULT_ICE_SERVERS);
  const notificationSounds = useRef(new NotificationSounds());
  const incomingCallRingtone = useRef(new IncomingCallRingtone());
  const incomingCallRef = useRef<IncomingCallInvitation | undefined>(undefined);
  const incomingCallState = useRef<IncomingCallState | undefined>(undefined);
  const macBackgroundCalls = useRef(new MacBackgroundCalls());
  const incomingRealtime = useRef<ChatRealtimeClient | undefined>(undefined);
  const incomingResponse = useRef<object | undefined>(undefined);
  const nativeCallAction = useRef<(action: MacIncomingCallAction) => void>(() => undefined);
  const nativeCallResume = useRef<(reason: MacCallResumeReason) => void>(() => undefined);
  const lastNativeResume = useRef(0);
  const nativeCallEpoch = useRef(0);
  const nativeCallReconcile = useRef<() => void>(() => undefined);
  const incomingAccountId = accountUser?.id;
  const incomingAccountRef = useRef(incomingAccountId);
  incomingAccountRef.current = incomingAccountId;
  const settingsRef = useRef(settings);
  const updateCallBusy = useRef(false);
  updateCallBusy.current = Boolean(
    roomId ||
    joining ||
    incomingCall ||
    pendingInviteRoom ||
    callExiting ||
    screenRecording.phase !== 'idle',
  );
  const participantNotifications = useRef(new ParticipantNotificationTracker());
  const typingTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const moderationPending = useRef<{ id: string; name: string } | undefined>(undefined);
  const listeningDiagnostics = useRef(new Set<string>());
  const pendingRoomId = useRef<string | undefined>(undefined);
  const callGeneration = useRef(0);
  const enterRoomRef = useRef<(create: boolean, options?: EnterRoomOptions) => Promise<void>>(
    async () => undefined,
  );
  const joinedRoom = useRef(false);
  useEffect(() => {
    setCallActive(Boolean(roomId));
    return () => setCallActive(false);
  }, [roomId]);
  useEffect(() => {
    if (!roomId || !localSpeaking) return;
    markVoiceActivity();
    const timer = window.setInterval(markVoiceActivity, 15_000);
    return () => window.clearInterval(timer);
  }, [roomId, localSpeaking]);
  const browserResumeAttempted = useRef(false);
  const browserResume = useRef<
    { roomId: string; chatId?: string; recreateAttempted: boolean } | undefined
  >(undefined);
  const conversationPeerJoined = useRef(false);
  const awaitingRejoin = useRef(false);
  const joinTimer = useRef<number | undefined>(undefined);
  const callExitTimer = useRef<number | undefined>(undefined);
  const reactionTimers = useRef(new Map<string, number>());
  const recordingCompatibilityErrorUntil = useRef(0);
  const guestWarningTimer = useRef<number | undefined>(undefined);
  const telemetryTimer = useRef<number | undefined>(undefined);
  const remoteAudio = useRef(
    new RemoteAudio((peerId, speaking) =>
      setPeerState((old) => ({
        ...old,
        [peerId]: {
          connection: old[peerId]?.connection ?? 'new',
          speaking,
          hasAudio: old[peerId]?.hasAudio ?? false,
        },
      })),
    ),
  );
  const remoteScreenAudio = useRef(new RemoteAudio());

  const updateSettings = useCallback((patch: Partial<LocalSettings>) => {
    setSettings((current) => {
      const next = { ...current, ...patch, participantCardDecoration: 'none' as const };
      saveSettings(next);
      return next;
    });
  }, []);
  settingsRef.current = settings;
  incomingCallRef.current = incomingCall;

  useEffect(() => {
    if (!roomId || !callChatId) setMobileCallMinimized(false);
  }, [callChatId, roomId]);

  useEffect(() => {
    const root = document.documentElement;
    root.style.setProperty(
      '--ft-chat-text-scale',
      String(settings.chatTextScale * CHAT_TEXT_BASE_SCALE),
    );
    root.style.setProperty(
      '--ft-chat-wallpaper',
      settings.chatWallpaperDataUrl ? `url("${settings.chatWallpaperDataUrl}")` : 'none',
    );
    root.style.setProperty('--ft-chat-wallpaper-size', settings.chatWallpaperFit);
    root.dataset.chatMessageStyle = settings.chatMessageStyle;
  }, [
    settings.chatMessageStyle,
    settings.chatTextScale,
    settings.chatWallpaperDataUrl,
    settings.chatWallpaperFit,
  ]);

  useEffect(() => {
    let disposed = false;
    const viewGeneration = accountViewGeneration.current;
    restoreFailedRef.current = false;
    setAccountReady(false);
    setRestoreFailed(false);
    setRestoreError(undefined);
    void accountClient
      .restore()
      .then(async (user) => {
        if (disposed || accountViewGeneration.current !== viewGeneration) return;
        if (user) {
          await warmInitialAccountMedia(user);
          if (disposed || accountViewGeneration.current !== viewGeneration) return;
          setAccountUser(user);
          setName(user.displayName);
          updateSettings({
            displayName: user.displayName,
            avatarDataUrl: user.avatarUrl ?? '',
          });
        }
        if (!user) setActiveAccountMediaScope(undefined);
        setAccountReady(true);
      })
      .catch((caught: unknown) => {
        if (disposed || accountViewGeneration.current !== viewGeneration) return;
        restoreFailedRef.current = true;
        setRestoreError(caught);
        setRestoreFailed(true);
        setAccountReady(true);
      });
    return () => {
      disposed = true;
    };
  }, [updateSettings, restoreAttempt]);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let disposed = false;
    void subscribeToRoomDeepLinks((code) => {
      setPendingInviteRoom(code);
      setNotice(`Открыто приглашение в комнату ${code}`);
    }, inviteBaseUrl)
      .then((stop) => {
        if (disposed) stop();
        else unlisten = stop;
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    const ringtone = incomingCallRingtone.current;
    const nativeCalls = macBackgroundCalls.current;
    nativeCallEpoch.current += 1;
    const epoch = nativeCallEpoch.current;
    let disposed = false;
    incomingCallRef.current = undefined;
    setIncomingCall(undefined);
    setIncomingCallBusy(false);
    incomingResponse.current = undefined;
    if (!incomingAccountId) {
      nativeCalls.stop();
      ringtone.stop();
      return;
    }
    let reconciling = false;
    const state = new IncomingCallState((invitation) => {
      if (
        disposed ||
        incomingAccountRef.current !== incomingAccountId ||
        nativeCallEpoch.current !== epoch
      )
        return;
      if (invitation && invitation.roomId === pendingRoomId.current) {
        state.resolve(invitation.invitationId);
        return;
      }
      const previous = incomingCallRef.current;
      incomingCallRef.current = invitation;
      setIncomingCall(invitation);
      setIncomingCallBusy(false);
      if (previous && previous.invitationId !== invitation?.invitationId)
        nativeCalls.resolve(previous.invitationId);
      if (invitation) {
        if (nativeCalls.managed) ringtone.stop();
        else void ringtone.start(settingsRef.current);
      } else {
        ringtone.stop();
        if (previous) closeIncomingCallNotification(previous.invitationId);
      }
    });
    incomingCallState.current = state;
    const reconcile = async () => {
      if (disposed || reconciling) return;
      reconciling = true;
      const revision = state.snapshotRevision;
      try {
        const result = await accountClient.request<{ invitations: unknown[] }>(
          '/v1/me/call-invitations',
        );
        if (
          !disposed &&
          incomingAccountRef.current === incomingAccountId &&
          nativeCallEpoch.current === epoch &&
          Array.isArray(result.invitations)
        )
          state.reconcile(result.invitations, revision);
      } catch {
        // A transport failure does not cancel a still-live incoming invitation.
      } finally {
        reconciling = false;
      }
    };
    const reconcileNative = () => void reconcile();
    nativeCallReconcile.current = reconcileNative;
    const realtime = new ChatRealtimeClient(
      (event) => {
        if (event.type === 'incoming-call' || event.type === 'call-invitation-resolved') {
          if (
            event.type === 'call-invitation-resolved' ||
            Date.parse(event.expiresAt) <= Date.now()
          )
            nativeCalls.resolve(event.invitationId);
          state.receive(event);
        }
        if (
          event.type === 'call-invitation-resolved' &&
          (event.status === 'declined' || event.status === 'missed') &&
          event.roomId === pendingRoomId.current &&
          event.inviteeId
        ) {
          setDismissedWaitingParticipantIds((current) => {
            const next = new Set(current);
            next.add(event.inviteeId!);
            return next;
          });
        }
      },
      undefined,
      () => void reconcile(),
    );
    const resume = () => {
      if (document.visibilityState === 'visible') void reconcile();
    };
    window.addEventListener('focus', resume);
    window.addEventListener('pageshow', resume);
    document.addEventListener('visibilitychange', resume);
    const recovery = window.setInterval(() => {
      if (!realtime.connected) resume();
    }, 5_000);
    incomingRealtime.current = realtime;
    if (isMacDesktop()) {
      void nativeCalls
        .start(
          incomingAccountId,
          settingsRef.current,
          (action) => nativeCallAction.current(action),
          (reason) => nativeCallResume.current(reason),
        )
        .then((managed) => {
          if (disposed || nativeCallEpoch.current !== epoch) return;
          if (managed) ringtone.stop();
          realtime.start();
        });
    } else realtime.start();
    return () => {
      disposed = true;
      nativeCallEpoch.current += 1;
      state.stop();
      if (incomingCallState.current === state) incomingCallState.current = undefined;
      if (nativeCallReconcile.current === reconcileNative)
        nativeCallReconcile.current = () => undefined;
      realtime.stop();
      nativeCalls.stop();
      if (incomingRealtime.current === realtime) incomingRealtime.current = undefined;
      incomingResponse.current = undefined;
      ringtone.stop();
      window.clearInterval(recovery);
      window.removeEventListener('focus', resume);
      window.removeEventListener('pageshow', resume);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [incomingAccountId]);

  useEffect(() => {
    macBackgroundCalls.current.update({
      incomingCallSound: settings.incomingCallSound,
      outputVolume: settings.outputVolume,
    });
  }, [settings.incomingCallSound, settings.outputVolume]);

  useEffect(() => {
    if (!incomingCall) return;
    const updateCountdown = () => {
      const seconds = Math.max(
        0,
        Math.ceil((Date.parse(incomingCall.expiresAt) - Date.now()) / 1_000),
      );
      setIncomingCallSeconds(seconds);
      if (seconds === 0) {
        incomingCallRingtone.current.stop();
        macBackgroundCalls.current.resolve(incomingCall.invitationId);
        incomingCallState.current?.resolve(incomingCall.invitationId);
        setIncomingCall(undefined);
      }
    };
    updateCountdown();
    const timer = window.setInterval(updateCountdown, 250);
    return () => window.clearInterval(timer);
  }, [incomingCall]);

  const cleanup = useCallback(() => {
    setRoomPlanLimits(undefined);
    pendingChatRing.current = false;
    pendingChatRingAttempts.current = 0;
    callGeneration.current++;
    audioActionVersion.current++;
    if (callExitTimer.current) window.clearTimeout(callExitTimer.current);
    callExitTimer.current = undefined;
    if (joinTimer.current) window.clearTimeout(joinTimer.current);
    joinTimer.current = undefined;
    if (telemetryTimer.current) window.clearInterval(telemetryTimer.current);
    telemetryTimer.current = undefined;
    pendingRoomId.current = undefined;
    joinedRoom.current = false;
    conversationPeerJoined.current = false;
    awaitingRejoin.current = false;
    signaling.current?.close();
    signaling.current = undefined;
    peers.current?.closeAll();
    peers.current = undefined;
    video.current?.dispose();
    video.current = undefined;
    if (screenRecorder.current) {
      const recorder = screenRecorder.current;
      screenRecorder.current = undefined;
      void recorder.stop().catch(() => undefined);
    }
    audio.current?.stop();
    audio.current = undefined;
    remoteAudio.current.closeAll();
    remoteScreenAudio.current.closeAll();
    notificationSounds.current.stop();
    participantNotifications.current.clear();
    listeningDiagnostics.current.clear();
    remoteVideoStreams.current.clear();
    currentIceServers.current = DEFAULT_ICE_SERVERS;
    for (const timer of reactionTimers.current.values()) window.clearTimeout(timer);
    if (guestWarningTimer.current) window.clearTimeout(guestWarningTimer.current);
    guestWarningTimer.current = undefined;
    reactionTimers.current.clear();
    setRoomActivity(undefined);
    setActivityTabletVisible(false);
    setRoomId(undefined);
    setRoomDestination('room');
    setParticipants([]);
    setPeerState({});
    setSignalState('offline');
    setSignalStrength(0);
    setSignalPing(0);
    setJoining(false);
    setTurnAvailable(false);
    setLocalVideo(NO_LOCAL_VIDEO);
    setRemoteVideos({});
    setVideoBusy(false);
    setRoomStartedAt(0);
    setReactions([]);
    setRoomChatMessages([]);
    setRoomChatToken(undefined);
    setDismissedWaitingParticipantIds(new Set());
    setScreenFocusMode(false);
    setRecordingBannerMessage('');
    setCallExiting(false);
  }, []);

  const leaveCall = useCallback(() => {
    if (callExitTimer.current) return;
    browserResume.current = undefined;
    clearBrowserActiveCall();
    setCallExiting(true);
    callExitTimer.current = window.setTimeout(cleanup, 220);
  }, [cleanup]);

  useEffect(
    () =>
      accountClient.subscribeSessionInvalidation((previousUserId) => {
        accountViewGeneration.current++;
        nativeCallEpoch.current += 1;
        macBackgroundCalls.current.stop();
        incomingCallRef.current = undefined;
        incomingCallState.current?.stop();
        incomingResponse.current = undefined;
        incomingCallRingtone.current.stop();
        setIncomingCall(undefined);
        browserResume.current = undefined;
        clearBrowserActiveCall();
        cleanup();
        callChatRef.current = undefined;
        setCallChatId(undefined);
        pendingChatRing.current = false;
        if (previousUserId) {
          clearAccountView(previousUserId);
          void clearChatImageCache(previousUserId).catch(() => undefined);
        }
        setActiveAccountMediaScope(undefined);
        setAccountUser(undefined);
        setGuestMode(false);
        restoreFailedRef.current = false;
        setRestoreFailed(false);
        setRestoreError(undefined);
        setAccountReady(true);
        setError('');
        setNotice('');
      }),
    [cleanup],
  );

  useEffect(() => (accountUser?.id ? startServiceDelivery() : undefined), [accountUser?.id]);

  useEffect(() => {
    remoteAudio.current.setMasterVolume(deafened ? 0 : settings.outputVolume);
    remoteScreenAudio.current.setMasterVolume(deafened ? 0 : settings.outputVolume);
  }, [settings.outputVolume, deafened]);

  useEffect(() => {
    remoteAudio.current.setDucking(
      settings.echoDucking && localSpeaking,
      settings.echoDuckingLevel,
    );
  }, [localSpeaking, settings.echoDucking, settings.echoDuckingLevel]);

  useEffect(() => {
    void currentVersion().then((version) => setAppVersion(version));
  }, []);

  useEffect(() => {
    if (!settings.autoUpdate) return;
    let disposed = false,
      busy = false,
      nextCheck = 0;
    let candidate: UpdateStatus | undefined;
    const poll = async () => {
      if (disposed || busy || updateCallBusy.current || pendingRoomId.current) return;
      busy = true;
      try {
        if (Date.now() >= nextCheck) {
          nextCheck = Date.now() + 30 * 60 * 1000;
          candidate = await checkForUpdate();
          if (disposed) return;
          setUpdateStatus(candidate);
        }
        if (candidate?.kind === 'available' && !disposed) {
          const installed = await installPendingUpdate(
            (status) => {
              candidate = status;
              if (!disposed) setUpdateStatus(status);
            },
            () =>
              !disposed &&
              settingsRef.current.autoUpdate &&
              !updateCallBusy.current &&
              !pendingRoomId.current,
          );
          if (installed) candidate = undefined;
        }
      } catch {
        candidate = undefined;
        if (!disposed)
          setUpdateStatus({ kind: 'error', message: 'Не удалось установить обновление.' });
      } finally {
        busy = false;
      }
    };
    const timer = window.setTimeout(() => void poll(), 2500);
    const interval = window.setInterval(() => void poll(), 15000);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      window.clearInterval(interval);
    };
  }, [settings.autoUpdate]);

  useEffect(() => {
    const leave = () => {
      callGeneration.current++;
      signaling.current?.close();
      peers.current?.closeAll();
      video.current?.dispose();
      audio.current?.stop();
      remoteAudio.current.closeAll();
      remoteScreenAudio.current.closeAll();
      notificationSounds.current.stop();
    };
    window.addEventListener('beforeunload', leave);
    return () => window.removeEventListener('beforeunload', leave);
  }, []);

  useEffect(() => {
    // NetworkInformation.change also fires when WebView merely updates its
    // estimated RTT/downlink. Reconnecting on that signal caused a complete
    // room rejoin roughly every 35 seconds on otherwise healthy calls.
    const recoverAfterNetworkReturn = () => signaling.current?.reconnectNow('online');
    window.addEventListener('online', recoverAfterNetworkReturn);
    return () => window.removeEventListener('online', recoverAfterNetworkReturn);
  }, []);

  useEffect(() => {
    if (!roomId || '__TAURI_INTERNALS__' in window) return;

    let wakeLock: WakeLockSentinel | undefined;
    let disposed = false;
    const setMediaSessionActive = (active: boolean) => {
      if (!('mediaSession' in navigator)) return;
      try {
        navigator.mediaSession.playbackState = active ? 'playing' : 'none';
      } catch {
        // Older Safari releases expose Media Session but reject this setter.
      }
    };
    const activateBrowserCall = () => {
      if (document.visibilityState !== 'visible') return;
      setMediaSessionActive(true);
      if ('wakeLock' in navigator && (!wakeLock || wakeLock.released)) {
        void navigator.wakeLock
          .request('screen')
          .then((sentinel) => {
            if (disposed) void sentinel.release();
            else wakeLock = sentinel;
          })
          .catch(() => {});
      }
    };
    const resumeBrowserCall = () => {
      if (document.visibilityState !== 'visible') return;
      signaling.current?.recoverAfterResume();
      activateBrowserCall();
    };

    if ('mediaSession' in navigator) {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: 'Звонок Trlka',
        artist: 'Разговор продолжается',
      });
      setMediaSessionActive(true);
    }
    // Activating the call screen must not interrupt its initial create-room
    // handshake. Network return already has one independent online listener.
    activateBrowserCall();
    document.addEventListener('visibilitychange', resumeBrowserCall);
    window.addEventListener('pageshow', resumeBrowserCall);

    return () => {
      disposed = true;
      document.removeEventListener('visibilitychange', resumeBrowserCall);
      window.removeEventListener('pageshow', resumeBrowserCall);
      if (wakeLock) void wakeLock.release();
      if ('mediaSession' in navigator) {
        setMediaSessionActive(false);
        navigator.mediaSession.metadata = null;
      }
    };
  }, [roomId]);

  useEffect(() => {
    const targetIsEditable = (target: EventTarget | null) =>
      target instanceof HTMLElement &&
      (target.matches('input, textarea, select') || target.isContentEditable);
    const down = (event: KeyboardEvent) => {
      if (
        settings.transmissionMode !== 'push-to-talk' ||
        event.code !== settings.pushToTalkKey ||
        event.repeat ||
        targetIsEditable(event.target)
      ) {
        if (settings.typingAttenuation && targetIsEditable(event.target)) {
          audio.current?.setTypingSuppressed(true);
          if (typingTimer.current) clearTimeout(typingTimer.current);
          typingTimer.current = setTimeout(() => audio.current?.setTypingSuppressed(false), 180);
        }
        return;
      }
      event.preventDefault();
      audio.current?.setPushToTalkPressed(true);
    };
    const up = (event: KeyboardEvent) => {
      if (settings.transmissionMode !== 'push-to-talk' || event.code !== settings.pushToTalkKey)
        return;
      event.preventDefault();
      audio.current?.setPushToTalkPressed(false);
    };
    const blur = () => {
      audio.current?.setPushToTalkPressed(false);
      audio.current?.setTypingSuppressed(false);
    };
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    window.addEventListener('blur', blur);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
      window.removeEventListener('blur', blur);
      if (typingTimer.current) clearTimeout(typingTimer.current);
    };
  }, [settings.pushToTalkKey, settings.transmissionMode, settings.typingAttenuation]);

  const refreshDevices = useCallback(async () => {
    try {
      setDevices(await AudioManager.listDevices());
    } catch {
      /* permission is requested on join */
    }
  }, []);
  useEffect(() => {
    void refreshDevices();
    navigator.mediaDevices?.addEventListener('devicechange', refreshDevices);
    return () => navigator.mediaDevices?.removeEventListener('devicechange', refreshDevices);
  }, [refreshDevices]);

  useEffect(() => {
    for (const [peerId, state] of Object.entries(peerState)) {
      if (
        state.connection === 'connected' &&
        state.hasAudio &&
        !listeningDiagnostics.current.has(peerId)
      ) {
        listeningDiagnostics.current.add(peerId);
        connectionDiagnostics.record('ui-listening', peerId);
      }
    }
  }, [peerState]);

  const handleServerMessage = useCallback(
    async (message: ServerMessage, isCurrent: () => boolean) => {
      if (!isCurrent()) return;
      if (message.type === 'error') {
        if (
          message.code === 'INVALID_MESSAGE' &&
          Date.now() < recordingCompatibilityErrorUntil.current
        ) {
          recordingCompatibilityErrorUntil.current = 0;
          return;
        }
        setJoining(false);
        const interruptedResume = browserResume.current;
        if (
          message.fatal &&
          message.code === 'ROOM_NOT_FOUND' &&
          interruptedResume &&
          !interruptedResume.recreateAttempted
        ) {
          browserResume.current = { ...interruptedResume, recreateAttempted: true };
          cleanup();
          setNotice('Восстанавливаем комнату…');
          void enterRoomRef.current(true, {
            room: interruptedResume.roomId,
            chatId: interruptedResume.chatId,
            resume: true,
            resumeRecreateAttempted: true,
          });
          return;
        }
        if (message.fatal) {
          browserResume.current = undefined;
          clearBrowserActiveCall();
          cleanup();
        }
        setError(
          message.code === 'ROOM_NOT_FOUND' ? 'Комнаты больше не существует' : message.message,
        );
        return;
      }
      if (message.type === 'ice-config') {
        currentIceServers.current = message.iceServers;
        setTurnAvailable(hasTurnServer(message.iceServers));
        // During a signaling rejoin the next joined-room message replaces all
        // peer connections. Restarting the old peer here creates a ghost offer
        // whose late answer can be delivered to the replacement connection.
        if (!awaitingRejoin.current) peers.current?.updateIceServers(message.iceServers);
        return;
      }
      if (message.type === 'joined-room') {
        const roomLimits = planLimitsSchema.safeParse(
          'planLimits' in message ? message.planLimits : undefined,
        );
        setRoomPlanLimits(roomLimits.success ? roomLimits.data : undefined);
        awaitingRejoin.current = false;
        joinedRoom.current = true;
        signaling.current?.send({ type: 'mute-changed', ...callAudioStateRef.current });
        if (joinTimer.current) window.clearTimeout(joinTimer.current);
        joinTimer.current = undefined;
        if (pendingRoomId.current) setRoomId(pendingRoomId.current);
        setRoomDestination(callChatRef.current ? 'chats' : 'room');
        setJoining(false);
        setParticipants(message.participants);
        if (message.participants.some((participant) => participant.id !== selfId.current))
          conversationPeerJoined.current = true;
        setRoomChatMessages(message.roomChatMessages ?? []);
        setRoomChatEnhanced(message.roomChatVersion === 2);
        setRoomChatToken(message.roomChatToken);
        setRoomActivity(message.activity);
        setRoomStartedAt(message.roomStartedAt ?? Date.now());
        if (accountUser && pendingRoomId.current) {
          saveBrowserActiveCall({
            roomId: pendingRoomId.current,
            chatId: callChatRef.current,
            accountId: accountUser.id,
            savedAt: Date.now(),
          });
        }
        browserResume.current = undefined;
        participantNotifications.current.reset(
          message.participants.map((participant) => participant.id),
        );
        const previousPeers = peers.current;
        peers.current = undefined;
        previousPeers?.closeAll();
        setPeerState({});
        remoteAudio.current.closeAll();
        remoteScreenAudio.current.closeAll();
        remoteVideoStreams.current.clear();
        setRemoteVideos({});
        // Android may enter the room before microphone permission is granted.
        // An empty stream still lets signaling, chat and receive-only WebRTC start;
        // the microphone track is attached later when the user unmutes.
        const localStream = audio.current?.getStream() ?? new MediaStream();
        const peerManager: PeerManager = new PeerManager(
          selfId.current,
          currentIceServers.current,
          localStream,
          (signal) => {
            if (!isCurrent() || peers.current !== peerManager) return;
            const { from: _from, ...clientSignal } = signal;
            void _from;
            signaling.current?.send(clientSignal as ClientMessage);
          },
          {
            onTrack: (peerId, stream, receiver) => {
              if (!isCurrent() || peers.current !== peerManager) return;
              setPeerState((old) => ({
                ...old,
                [peerId]: {
                  connection: old[peerId]?.connection ?? 'new',
                  speaking: old[peerId]?.speaking ?? false,
                  hasAudio: true,
                },
              }));
              connectionDiagnostics.record('remote-audio-attach:start', peerId);
              void remoteAudio.current
                .attach(
                  peerId,
                  stream,
                  settingsRef.current.peerVolumes[peerId] ?? 1,
                  settingsRef.current.mutedPeers[peerId] ?? false,
                  settingsRef.current.outputDeviceId,
                  receiver,
                )
                .then(() => connectionDiagnostics.record('remote-audio-attach:end', peerId))
                .catch(() => connectionDiagnostics.record('remote-audio-attach:error', peerId));
            },
            onScreenAudioTrack: (peerId, stream) => {
              if (!isCurrent() || peers.current !== peerManager) return;
              connectionDiagnostics.record('remote-screen-audio-attach:start', peerId);
              void remoteScreenAudio.current
                .attach(
                  peerId,
                  stream,
                  settingsRef.current.screenVolumes[peerId] ?? 1,
                  settingsRef.current.mutedPeers[peerId] ?? false,
                  settingsRef.current.outputDeviceId,
                )
                .then(() => connectionDiagnostics.record('remote-screen-audio-attach:end', peerId))
                .catch(() =>
                  connectionDiagnostics.record('remote-screen-audio-attach:error', peerId),
                );
            },
            onVideoTrack: (peerId, source, stream) => {
              if (!isCurrent() || peers.current !== peerManager) return;
              const streams = remoteVideoStreams.current.get(peerId) ?? {};
              streams[source] = stream;
              remoteVideoStreams.current.set(peerId, streams);
              setRemoteVideos((old) => ({
                ...old,
                [peerId]: {
                  ...old[peerId],
                  [source]: stream,
                },
              }));
            },
            onVideoState: (peerId, source, active) => {
              if (!isCurrent() || peers.current !== peerManager) return;
              if (source === 'screen' && !active) remoteScreenAudio.current.remove(peerId);
              setRemoteVideos((old) => ({
                ...old,
                [peerId]: {
                  ...old[peerId],
                  [source]: active ? remoteVideoStreams.current.get(peerId)?.[source] : undefined,
                },
              }));
            },
            onState: (peerId, connection) => {
              if (!isCurrent() || peers.current !== peerManager) return;
              setPeerState((old) => ({
                ...old,
                [peerId]: {
                  connection,
                  speaking: old[peerId]?.speaking ?? false,
                  hasAudio: old[peerId]?.hasAudio ?? false,
                },
              }));
            },
          },
          videoPreferences(settings),
        );
        peers.current = peerManager;
        const currentVideo = video.current?.getTracks();
        if (currentVideo?.camera) void peerManager.setVideoTrack(currentVideo.camera, 'camera');
        if (currentVideo?.screen)
          void peerManager.setVideoTrack(currentVideo.screen, 'screen', currentVideo.screenStream);
        for (const participant of message.participants)
          if (participant.id !== selfId.current) peerManager.ensure(participant.id);
        if (telemetryTimer.current) window.clearInterval(telemetryTimer.current);
        const reportTelemetry = async () => {
          if (!isCurrent() || peers.current !== peerManager) return;
          const connections = await peerManager.collectTelemetry();
          if (!isCurrent() || peers.current !== peerManager || !joinedRoom.current) return;
          setSignalStrength(calculateSignalStrength(connections));
          signaling.current?.send({
            type: 'telemetry-report',
            report: {
              eventVersion: 1,
              timestamp: Date.now(),
              clientVersion: __FREETALK_APP_VERSION__,
              platform: telemetryPlatform(),
              sessionId: sessionId.current,
              connections,
              events: connectionDiagnostics.drainTelemetryEvents(),
            },
          });
        };
        void reportTelemetry();
        telemetryTimer.current = window.setInterval(() => void reportTelemetry(), 10_000);
        return;
      }
      if (message.type === 'participant-joined') {
        if (message.participant.id !== selfId.current) conversationPeerJoined.current = true;
        const shouldNotify = participantNotifications.current.joined(
          message.participant.id,
          selfId.current,
        );
        setParticipants((old) => [
          ...old.filter((item) => item.id !== message.participant.id),
          message.participant,
        ]);
        peers.current?.ensure(message.participant.id);
        if (shouldNotify && settings.participantJoinedSound)
          void notificationSounds.current.playJoined();
        return;
      }
      if (message.type === 'participant-updated') {
        setParticipants((old) =>
          old.map((participant) =>
            participant.id === message.participant.id ? message.participant : participant,
          ),
        );
        return;
      }
      if (message.type === 'activity-pointer') {
        publishActivityPointer(message);
        return;
      }
      if (message.type === 'activity-state') {
        setRoomActivity((previous) =>
          !previous || previous.revision <= message.activity.revision ? message.activity : previous,
        );
        return;
      }
      if (message.type === 'reaction') {
        setReactions((old) => [...old.filter((item) => item.id !== message.id), message]);
        const existing = reactionTimers.current.get(message.id);
        if (existing) window.clearTimeout(existing);
        reactionTimers.current.set(
          message.id,
          window.setTimeout(() => {
            setReactions((old) => old.filter((item) => item.id !== message.id));
            reactionTimers.current.delete(message.id);
          }, 2_850),
        );
        return;
      }
      if (message.type === 'room-chat-message') {
        emitChatInteraction({
          type: 'chat-typing',
          chatId: 'room',
          userId: message.message.participantId,
          name: '',
          expiresAt: 0,
        });
        setRoomChatMessages((old) =>
          [...old.filter((item) => item.id !== message.message.id), message.message].slice(-200),
        );
        return;
      }
      if (message.type === 'room-chat-updated') {
        setRoomChatMessages((old) =>
          old.map((item) => (item.id === message.message.id ? message.message : item)),
        );
        return;
      }
      if (message.type === 'room-chat-typing') {
        emitChatInteraction({
          type: 'chat-typing',
          chatId: 'room',
          userId: message.participantId,
          name: message.name,
          expiresAt: message.expiresAt,
        });
        return;
      }
      if (message.type === 'recording-started') {
        setRecordingBannerMessage(
          message.participantId === selfId.current
            ? 'Запись экрана началась и сохраняется локально'
            : `${message.participantName} начал(а) запись экрана`,
        );
        if (message.participantId !== selfId.current && settings.recordingStartSound)
          void playRecordingStartNotification(settings);
        return;
      }
      if (message.type === 'participant-left') {
        emitChatInteraction({
          type: 'chat-typing',
          chatId: 'room',
          userId: message.participantId,
          name: '',
          expiresAt: 0,
        });
        const shouldNotify = participantNotifications.current.disconnected(
          message.participantId,
          selfId.current,
        );
        setParticipants((old) => old.filter((item) => item.id !== message.participantId));
        peers.current?.remove(message.participantId);
        remoteAudio.current.remove(message.participantId);
        remoteScreenAudio.current.remove(message.participantId);
        remoteVideoStreams.current.delete(message.participantId);
        setRemoteVideos((old) => {
          const next = { ...old };
          delete next[message.participantId];
          return next;
        });
        if (shouldNotify && settings.participantDisconnectedSound)
          void notificationSounds.current.playDisconnected();
        return;
      }
      if (message.type === 'participants') {
        if (message.participants.some((participant) => participant.id !== selfId.current))
          conversationPeerJoined.current = true;
        setParticipants(message.participants);
        participantNotifications.current.reset(
          message.participants.map((participant) => participant.id),
        );
        return;
      }
      if (message.type === 'mute-changed') {
        setParticipants((old) =>
          old.map((item) =>
            item.id === message.participantId
              ? { ...item, ...mergeParticipantAudioState(item, message) }
              : item,
          ),
        );
        if (message.muted && moderationPending.current?.id === message.participantId) {
          setNotice(`Микрофон ${moderationPending.current.name} выключен`);
          moderationPending.current = undefined;
        }
        return;
      }
      if (message.type === 'force-mute') {
        audioActionVersion.current++;
        setMuted(true);
        audio.current?.setMuted(true);
        setNotice('Вам выключили микрофон');
        return;
      }
      if (message.type === 'owner-changed') {
        setParticipants((old) =>
          old.map((participant) => ({
            ...participant,
            isOwner: participant.id === message.ownerId,
          })),
        );
        if (message.ownerId === selfId.current) setNotice('Вы получили управление участниками');
        return;
      }
      if (
        message.type === 'offer' ||
        message.type === 'answer' ||
        message.type === 'ice-candidate'
      ) {
        try {
          await peers.current?.handle(message);
        } catch {
          if (isCurrent())
            setError(
              'Не удалось согласовать прямое медиасоединение. Возможно, сети требуется TURN.',
            );
        }
      }
      if (message.type === 'room-closed' || message.type === 'participant-disconnected') {
        setError(message.reason);
        browserResume.current = undefined;
        clearBrowserActiveCall();
        cleanup();
      }
    },
    [accountUser, cleanup, settings, setMuted],
  );

  const enterRoom = async (create: boolean, options: EnterRoomOptions = {}) => {
    const cleanName = (options.displayName ?? accountUser?.displayName ?? name).trim();
    if (
      !cleanName ||
      cleanName.length > 32 ||
      cleanName.includes('<') ||
      cleanName.includes('>') ||
      [...cleanName].some((character) => character.charCodeAt(0) < 32)
    ) {
      setError('Введите имя от 1 до 32 символов без < и >.');
      return;
    }
    const code = create ? (options.room ?? generateRoomCode()) : parseRoomCode(options.room ?? '');
    if (!code) {
      setError('Введите корректный 12-символьный код или ссылку-приглашение.');
      return;
    }
    // This ref is set before the first await. Two clicks or a late response from
    // an unmounted chat cannot create competing microphones/sockets for one call.
    if (pendingRoomId.current) {
      if (pendingRoomId.current === code) {
        setConversationHidden(false);
        setRoomDestination(callChatRef.current ? 'chats' : 'room');
        if (callChatRef.current) void roomSidebarState?.openChat(callChatRef.current);
      } else setNotice('Сначала завершите текущий звонок');
      return;
    }
    const generation = ++callGeneration.current;
    const isCurrent = () => callGeneration.current === generation;
    if (options.resume) {
      browserResume.current = {
        roomId: code,
        chatId: options.chatId,
        recreateAttempted: Boolean(options.resumeRecreateAttempted),
      };
    }
    conversationPeerJoined.current = !create;
    joinedRoom.current = false;
    pendingChatRing.current = create && Boolean(options.chatId);
    pendingChatRingAttempts.current = 0;
    callChatRef.current = options.chatId;
    setCallChatId(options.chatId);
    setConversationHidden(false);
    setError('');
    setNotice('');
    const bufferStartedAt = Date.now();
    const destinationConversation = options.chatId
      ? roomSidebarState?.chats.find((chat) => chat.id === options.chatId)
      : undefined;
    pendingRoomId.current = code;
    // Render the first call frame as connecting, before microphone/authorization work.
    setSignalState('connecting');
    setSignalStrength(0);
    setSignalPing(0);
    setRoomId(code);
    setRoomStartedAt(bufferStartedAt);
    setRoomDestination(options.chatId ? 'chats' : 'room');
    setCallExiting(false);
    setDismissedWaitingParticipantIds(new Set());
    setParticipants([
      {
        id: selfId.current,
        accountId: accountUser?.id,
        name: cleanName,
        avatar: accountUser?.avatarUrl ?? (settings.avatarDataUrl || undefined),
        cardStyle: settings.participantCardStyle,
        cardDecoration: 'none',
        muted,
        deafened,
        isOwner:
          destinationConversation?.type === 'direct'
            ? false
            : destinationConversation?.type === 'group'
              ? destinationConversation.currentUserRole === 'owner'
              : create,
        connectedAt: bufferStartedAt,
      },
    ]);
    connectionDiagnostics.startSession({
      action: create ? 'create-room' : 'join-room',
      roomId: code,
      peerId: selfId.current,
    });
    void notificationSounds.current.prepare(settings.outputDeviceId);
    setJoining(true);
    try {
      const manager = new AudioManager(
        (speaking) => {
          if (isCurrent()) setLocalSpeaking(speaking);
        },
        (level) => {
          if (isCurrent()) setInputLevel(level);
        },
        processingSettings(settings),
      );
      try {
        await manager.start(settings.inputDeviceId);
        if (!isCurrent()) {
          manager.stop();
          return;
        }
        manager.setMuted(muted);
        audio.current = manager;
      } catch (microphoneError) {
        manager.stop();
        if (!isCurrent()) return;
        const canResumeWithoutMicrophone = options.resume && telemetryPlatform() === 'ios';
        if (telemetryPlatform() !== 'android' && !canResumeWithoutMicrophone) throw microphoneError;
        audio.current = undefined;
        setMuted(true);
        setNotice(
          options.resume
            ? 'Звонок восстановлен без микрофона. Нажмите микрофон, чтобы включить его.'
            : 'Комната откроется без микрофона. Разрешите доступ при его включении.',
        );
      }
      video.current = new VideoManager(
        async (track, source, stream) => {
          if (!isCurrent()) return;
          await peers.current?.setVideoTrack(track, source, stream);
        },
        (state) => {
          if (isCurrent()) setLocalVideo(state);
        },
        (message) => {
          if (isCurrent()) setError(message);
        },
        (message) => {
          if (isCurrent()) setNotice(message);
        },
        videoPreferences(settings),
        {
          mode: settings.cameraBackgroundMode,
          dataUrl: settings.cameraBackgroundDataUrl,
        },
        (quality) => {
          if (!isCurrent()) return;
          updateSettings(quality);
          peers.current?.setVideoPreferences({
            ...videoPreferences(settingsRef.current),
            ...quality,
          });
        },
      );
      await refreshDevices();
      if (!isCurrent()) return;
      updateSettings({ displayName: cleanName });
      setName(cleanName);
      joinedRoom.current = false;
      const roomAuthToken =
        options.authToken ?? (accountUser ? await accountClient.realtimeAccessToken() : undefined);
      if (!isCurrent()) return;
      const client: SignalingClient = new SignalingClient(
        signalingUrl,
        (message) =>
          handleServerMessage(message, () => isCurrent() && signaling.current === client),
        (state, attempt) => {
          if (!isCurrent() || signaling.current !== client) return;
          if (state === 'reconnecting') awaitingRejoin.current = true;
          setSignalState(state);
          if (state === 'offline' || state === 'reconnecting') setSignalStrength(0);
          if (state === 'offline' || state === 'reconnecting') setSignalPing(0);
          else if (state === 'connecting') setSignalStrength(55);
          else setSignalStrength(100);
          setReconnectAttempt(attempt ?? 0);
          if (state === 'reconnecting')
            setNotice(
              navigator.onLine
                ? 'Восстанавливаем соединение с сервером…'
                : 'Нет интернета — ждём подключения…',
            );
          else if (state === 'connected') setNotice('');
          else if (state === 'offline' && joinedRoom.current) {
            setError('Соединение с сервером потеряно. Выйдите из комнаты и подключитесь снова.');
          }
        },
        options.authToken || !accountUser ? undefined : () => accountClient.realtimeAccessToken(),
        (ping) => {
          if (isCurrent() && signaling.current === client) setSignalPing(ping);
        },
      );
      signaling.current = client;
      client.connect({
        type: create ? 'create-room' : 'join-room',
        roomId: code,
        clientId: selfId.current,
        sessionId: sessionId.current,
        authToken: roomAuthToken,
        name: cleanName,
        avatar: accountUser
          ? (accountUser.avatarUrl ?? undefined)
          : settings.avatarDataUrl || undefined,
        cardStyle: settings.participantCardStyle,
        cardDecoration: 'none',
      });
      if (options.camera && !options.guest) {
        const manager = video.current;
        void manager.toggleCamera().catch(() => {
          if (video.current === manager) setError('Не удалось включить камеру');
        });
      }
      setGuestMode(Boolean(options.guest));
      if (options.guest) {
        guestWarningTimer.current = window.setTimeout(
          () => setNotice('Осталось 5 минут. Зарегистрируйтесь, чтобы общаться без ограничений.'),
          25 * 60_000,
        );
      }
      joinTimer.current = window.setTimeout(() => {
        if (!isCurrent() || signaling.current !== client) return;
        if (joinedRoom.current) return;
        if (options.resume) {
          browserResume.current = undefined;
          clearBrowserActiveCall();
        }
        cleanup();
        setError('Сервер голосовых комнат недоступен. Проверьте интернет или адрес сигналинга.');
      }, 20_000);
    } catch (caught) {
      if (!isCurrent()) return;
      setJoining(false);
      setError(caught instanceof Error ? caught.message : 'Не удалось войти в комнату');
      if (options.resume) {
        browserResume.current = undefined;
        clearBrowserActiveCall();
      }
      cleanup();
    }
  };
  enterRoomRef.current = enterRoom;

  useEffect(() => {
    if (
      browserResumeAttempted.current ||
      !accountReady ||
      !accountUser ||
      roomId ||
      joining ||
      pendingInviteRoom
    )
      return;
    browserResumeAttempted.current = true;
    const activeCall = readBrowserActiveCall(accountUser.id);
    if (!activeCall) return;
    setNotice('Возвращаем вас в звонок…');
    void enterRoomRef.current(false, {
      room: activeCall.roomId,
      chatId: activeCall.chatId,
      resume: true,
    });
  }, [accountReady, accountUser, joining, pendingInviteRoom, roomId]);

  useEffect(() => {
    if (!pendingInviteRoom || !accountReady || joining) return;
    if (roomId) {
      if (roomId !== pendingInviteRoom)
        setNotice('Сначала выйдите из текущей комнаты, затем откройте приглашение ещё раз');
      setPendingInviteRoom(undefined);
      return;
    }
    if (!accountUser) return;
    const code = pendingInviteRoom;
    setPendingInviteRoom(undefined);
    void enterRoomRef.current(false, { room: code });
  }, [accountReady, accountUser, joining, pendingInviteRoom, roomId]);

  useEffect(() => {
    if (!roomId || !accountUser) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        const result = await accountClient.request<{
          call: ChatCallContext & { memberIds: string[] };
        }>(`/v1/calls/${roomId}/context`);
        if (disposed) return;
        setCallTitle(result.call.title || 'Комната Trlka');
        const authoritativeStartedAt = Date.parse(result.call.startedAt);
        if (Number.isFinite(authoritativeStartedAt)) setRoomStartedAt(authoritativeStartedAt);
        const authoritativeChatId = result.call.chatId ?? undefined;
        if (authoritativeChatId !== callChatRef.current) {
          callChatRef.current = authoritativeChatId;
          setCallChatId(authoritativeChatId);
          setRoomDestination(authoritativeChatId ? 'chats' : 'room');
        }
        if (pendingChatRing.current) {
          const userIds = result.call.memberIds
            .filter(
              (id) =>
                id !== accountUser.id &&
                !result.call.participants.some((person) => person.userId === id),
            )
            .slice(0, 7);
          if (userIds.length) {
            pendingChatRingAttempts.current += 1;
            try {
              await accountClient.request(`/v1/calls/${roomId}/invitations`, {
                method: 'POST',
                body: JSON.stringify({ userIds }),
              });
              if (!disposed) pendingChatRing.current = false;
            } catch {
              if (!disposed && pendingChatRingAttempts.current >= 3) {
                pendingChatRing.current = false;
                setNotice('Не удалось отправить вызов. Собеседники могут присоединиться из чата.');
              }
            }
          } else pendingChatRing.current = false;
        }
      } catch {
        /* The signaling service may still be registering the room. */
      }
      if (!disposed) timer = setTimeout(() => void refresh(), 4000);
    };
    void refresh();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [roomId, accountUser]);

  useSoloCallTimeout({
    roomId,
    joined: joinedRoom.current,
    joining,
    selfId: selfId.current,
    participantIds: participants.map((person) => person.id),
    connected: signalState === 'connected' && !awaitingRejoin.current,
    onTimeout: () => {
      const accountId = accountUser?.id;
      clearBrowserActiveCall();
      cleanup();
      if (accountId && roomId) queueCallTimeoutNotice(accountId, roomId);
      setNotice('Звонок завершён: вы были одни более 5 минут. Уведомление — в чате TRLKA.');
    },
  });

  useEffect(() => {
    audio.current?.setMuted(muted);
    if (muted) setLocalSpeaking(false);
    if (roomId) signaling.current?.send({ type: 'mute-changed', muted, deafened });
  }, [roomId, muted, deafened]);

  const toggleMute = async () => {
    const actionVersion = ++audioActionVersion.current;
    const next = !muted;
    if (!roomId) {
      setMuted(next);
      return;
    }
    if (!next && !audio.current) {
      setError('');
      let startingManager: AudioManager | undefined;
      try {
        const manager = new AudioManager(
          setLocalSpeaking,
          setInputLevel,
          processingSettings(settings),
        );
        startingManager = manager;
        manager.setMuted(true);
        const stream = await manager.start(settings.inputDeviceId);
        if (actionVersion !== audioActionVersion.current) {
          manager.stop();
          return;
        }
        audio.current = manager;
        const track = stream.getAudioTracks()[0];
        if (track) await peers.current?.replaceAudioTrack(track, stream);
        if (actionVersion !== audioActionVersion.current) {
          manager.setMuted(true);
          return;
        }
      } catch (caught) {
        startingManager?.stop();
        if (audio.current === startingManager) audio.current = undefined;
        if (actionVersion !== audioActionVersion.current) return;
        setError(caught instanceof Error ? caught.message : 'Не удалось включить микрофон');
        return;
      }
    }
    setMuted(next);
    audio.current?.setMuted(next);
    void playMicrophoneToggleSound(next, settings);
  };

  const toggleDeafen = () => {
    audioActionVersion.current++;
    if (!deafened) {
      audio.current?.setMuted(true);
      setLocalSpeaking(false);
    }
    setDeafened(!deafened);
  };

  const sendRoomChatMessage = (text: string, replyTo?: string) => {
    const cleanText = text.trim();
    if (!cleanText || cleanText.length > 2_000) return false;
    const sent = signaling.current?.send({
      type: 'room-chat-message',
      id: crypto.randomUUID(),
      text: cleanText,
      replyTo,
    });
    if (!sent) setError('Не удалось отправить сообщение в комнату');
    return Boolean(sent);
  };
  const sendRoomChatFile = async (file: File, caption: string, replyTo?: string) => {
    if (!roomChatToken) throw new Error('Переподключитесь к комнате для отправки файлов');
    const generation = callGeneration.current;
    const attachment = await uploadRoomChatFile(file, roomChatToken);
    if (callGeneration.current !== generation || !joinedRoom.current) return false;
    return Boolean(
      signaling.current?.send({
        type: 'room-chat-message',
        id: crypto.randomUUID(),
        text: caption.trim() || attachment.name,
        attachmentId: attachment.id,
        replyTo,
      }),
    );
  };

  const runVideoAction = async (action: 'camera' | 'screen') => {
    if (guestMode) {
      setLockedFeatureOpen(true);
      return;
    }
    if (!video.current || videoBusy) return;
    setError('');
    setVideoBusy(true);
    try {
      if (action === 'camera') await video.current.toggleCamera();
      else await video.current.toggleScreen(settings.screenAudioByDefault);
    } catch (caught) {
      if (caught instanceof ScreenCaptureCancelledError) setNotice(caught.message);
      else
        setError(caught instanceof Error ? caught.message : 'Не удалось изменить источник видео');
    } finally {
      setVideoBusy(false);
    }
  };

  const toggleScreenRecording = async () => {
    if (screenRecording.phase === 'saving') return;
    setError('');
    if (screenRecording.phase === 'recording') {
      try {
        const path = await screenRecorder.current?.stop();
        if (path) setNotice(`Запись сохранена: ${path}`);
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : 'Не удалось сохранить запись');
      }
      return;
    }
    try {
      const recorder =
        screenRecorder.current ??
        (screenRecorder.current = new ScreenRecorder((state) => setScreenRecording(state)));
      const destination = await recorder.start({
        settings,
        sharedScreenStream: localVideo.screenStream,
        audioStreams: [
          audio.current?.getStream(),
          ...remoteAudio.current.getRecordingStreams(),
          ...remoteScreenAudio.current.getRecordingStreams(),
        ].filter((stream): stream is MediaStream => Boolean(stream)),
        participantNames: participants.map((participant) => participant.name),
      });
      if (
        destination &&
        !settings.recordingAskDirectory &&
        destination.directory !== settings.recordingDirectory &&
        settings.recordingDirectory
      ) {
        updateSettings({ recordingDirectory: destination.directory });
      }
      setRecordingBannerMessage('Запись экрана началась и сохраняется локально');
      if (settings.recordingStartSound) await playRecordingStartNotification(settings);
      recordingCompatibilityErrorUntil.current = Date.now() + 5_000;
      signaling.current?.send({ type: 'recording-started' });
    } catch (caught) {
      if (caught instanceof DOMException && caught.name === 'AbortError') return;
      setError(caught instanceof Error ? caught.message : 'Не удалось начать запись экрана');
    }
  };

  const completeAccountLogin = async (user: AccountUser) => {
    const viewGeneration = ++accountViewGeneration.current;
    await warmInitialAccountMedia(user);
    if (accountViewGeneration.current !== viewGeneration)
      throw new NativeSessionError('SESSION_CHANGED', 409);
    setAccountUser(user);
    setName(user.displayName);
    updateSettings({ displayName: user.displayName, avatarDataUrl: user.avatarUrl ?? '' });
    setGuestMode(false);
    setCaptchaRequired(false);
  };

  const loginAccount = async (login: string, password: string, captchaToken?: string) => {
    setAuthBusy(true);
    setError('');
    try {
      const user = await accountClient.login(login, password, captchaToken);
      await completeAccountLogin(user);
    } catch (caught) {
      if (caught instanceof ApiError && caught.code === 'CAPTCHA_REQUIRED')
        setCaptchaRequired(true);
      setError(caught instanceof Error ? caught.message : 'Не удалось войти');
    } finally {
      setAuthBusy(false);
    }
  };

  const registerAccount = async (input: Parameters<typeof accountClient.register>[0]) => {
    setAuthBusy(true);
    setError('');
    try {
      await accountClient.register(input);
      setNotice('Код подтверждения отправлен на почту');
      return true;
    } catch (caught) {
      if (caught instanceof ApiError && caught.code === 'CAPTCHA_REQUIRED')
        setCaptchaRequired(true);
      setError(caught instanceof Error ? caught.message : 'Не удалось создать аккаунт');
      return false;
    } finally {
      setAuthBusy(false);
    }
  };

  const resendVerificationAccount = async (email: string) => {
    setAuthBusy(true);
    setError('');
    try {
      await accountClient.resendVerification(email);
      setNotice('Новый код отправлен. Он действует 30 минут.');
      return true;
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Не удалось отправить письмо');
      return false;
    } finally {
      setAuthBusy(false);
    }
  };

  const verifyEmailAccount = async (email: string, code: string) => {
    setAuthBusy(true);
    setError('');
    try {
      const user = await accountClient.verifyEmail(email, code);
      await completeAccountLogin(user);
      setNotice('Почта подтверждена. Добро пожаловать в Trlka!');
      return true;
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Код неверный или истёк');
      return false;
    } finally {
      setAuthBusy(false);
    }
  };

  const logoutAccount = async () => {
    const viewGeneration = ++accountViewGeneration.current;
    nativeCallEpoch.current += 1;
    macBackgroundCalls.current.stop();
    incomingCallState.current?.stop();
    incomingResponse.current = undefined;
    incomingCallRingtone.current.stop();
    incomingCallRef.current = undefined;
    setIncomingCall(undefined);
    browserResume.current = undefined;
    clearBrowserActiveCall();
    cleanup();
    callChatRef.current = undefined;
    setCallChatId(undefined);
    pendingChatRing.current = false;
    if (accountUser) {
      clearAccountView(accountUser.id);
      // Bind logout to this user intent before any asynchronous cache cleanup can finish.
      void clearChatImageCache(accountUser.id).catch(() => undefined);
    }
    try {
      await accountClient.logout();
    } catch (caught) {
      if (accountViewGeneration.current === viewGeneration)
        setError(caught instanceof Error ? caught.message : 'Не удалось выйти из аккаунта');
      return;
    }
    if (accountViewGeneration.current !== viewGeneration) return;
    setActiveAccountMediaScope(undefined);
    setAccountUser(undefined);
    setGuestMode(false);
    setNotice('Вы вышли из аккаунта');
  };

  const restartSavedLogin = async () => {
    const failed = restoreError;
    setAuthBusy(true);
    try {
      await accountClient.restartSavedLogin(failed);
    } catch (caught) {
      if (caught instanceof NativeSessionError && caught.code === 'SESSION_CHANGED')
        retryRestoreManually();
      setError(caught instanceof Error ? caught.message : 'Не удалось выйти из аккаунта');
    } finally {
      setAuthBusy(false);
    }
  };

  const copyInvite = async () => {
    if (!roomId) return;
    try {
      await navigator.clipboard.writeText(roomInviteUrl(roomId, inviteBaseUrl));
      setNotice('Ссылка-приглашение скопирована');
      setInviteCopied(true);
      window.setTimeout(() => setInviteCopied(false), 1800);
    } catch {
      setNotice(`Код комнаты: ${roomId}`);
    }
  };

  const inviteFriendsToCall = async (userIds: string[]) => {
    if (!roomId || !accountUser || !userIds.length) return false;
    try {
      setDismissedWaitingParticipantIds((current) => {
        const next = new Set(current);
        for (const userId of userIds) next.delete(userId);
        return next;
      });
      await accountClient.request(`/v1/calls/${roomId}/invitations`, {
        method: 'POST',
        body: JSON.stringify({ userIds }),
      });
      setNotice(
        userIds.length === 1
          ? 'Приглашение в звонок отправлено'
          : `Приглашения отправлены: ${userIds.length}`,
      );
      return true;
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Не удалось пригласить друзей');
      return false;
    }
  };

  const respondToIncomingCall = async (
    action: 'accept' | 'decline',
    selected?: IncomingCallInvitation,
  ) => {
    const invitation = selected ?? incomingCallRef.current;
    const userId = incomingAccountRef.current;
    const epoch = nativeCallEpoch.current;
    if (!invitation || !userId || incomingResponse.current) return;
    const operation = {};
    incomingResponse.current = operation;
    incomingCallRingtone.current.stop();
    macBackgroundCalls.current.resolve(invitation.invitationId);
    setIncomingCallBusy(true);
    try {
      if (isMacDesktop() && !(await pendingCallInvitation(invitation.invitationId, userId))) {
        if (nativeCallEpoch.current !== epoch || incomingAccountRef.current !== userId) return;
        incomingCallState.current?.resolve(invitation.invitationId);
        return;
      }
      if (
        nativeCallEpoch.current !== epoch ||
        incomingAccountRef.current !== userId ||
        incomingResponse.current !== operation
      )
        return;
      const result = await accountClient.request<{
        invitation: { roomId: string; chatId?: string; status: 'accepted' | 'declined' };
      }>(`/v1/call-invitations/${invitation.invitationId}/respond`, {
        method: 'POST',
        body: JSON.stringify({ action }),
      });
      if (
        nativeCallEpoch.current !== epoch ||
        incomingAccountRef.current !== userId ||
        incomingResponse.current !== operation
      )
        return;
      incomingCallRingtone.current.stop();
      incomingCallState.current?.resolve(invitation.invitationId);
      closeIncomingCallNotification(invitation.invitationId);
      if (incomingCallRef.current?.invitationId === invitation.invitationId)
        setIncomingCall(undefined);
      if (action === 'accept') {
        if (pendingRoomId.current === result.invitation.roomId) return;
        if (roomId) {
          browserResume.current = undefined;
          clearBrowserActiveCall();
          cleanup();
        }
        await enterRoomRef.current(false, {
          room: result.invitation.roomId,
          chatId: result.invitation.chatId,
        });
      }
    } catch (caught) {
      if (
        nativeCallEpoch.current !== epoch ||
        incomingAccountRef.current !== userId ||
        incomingResponse.current !== operation
      )
        return;
      incomingCallRingtone.current.stop();
      incomingCallState.current?.resolve(invitation.invitationId);
      if (incomingCallRef.current?.invitationId === invitation.invitationId)
        setIncomingCall(undefined);
      setError(caught instanceof Error ? caught.message : 'Приглашение больше недоступно');
    } finally {
      if (incomingResponse.current === operation) {
        incomingResponse.current = undefined;
        setIncomingCallBusy(false);
      }
    }
  };

  nativeCallAction.current = (event) => {
    const userId = incomingAccountRef.current;
    const epoch = nativeCallEpoch.current;
    if (!userId || incomingResponse.current) return;
    const current = incomingCallRef.current;
    if (current && current.invitationId !== event.invitationId) {
      macBackgroundCalls.current.resolve(event.invitationId);
      return;
    }
    void pendingCallInvitation(event.invitationId, userId)
      .then((invitation) => {
        if (incomingAccountRef.current !== userId || nativeCallEpoch.current !== epoch) return;
        const latest = incomingCallRef.current;
        if (latest && latest.invitationId !== event.invitationId) return;
        if (!invitation) {
          macBackgroundCalls.current.resolve(event.invitationId);
          incomingCallState.current?.resolve(event.invitationId);
          return;
        }
        incomingCallState.current?.receive({ type: 'incoming-call', ...invitation });
        if (event.action !== 'open') void respondToIncomingCall(event.action, invitation);
      })
      .catch(() => {
        if (incomingAccountRef.current === userId && nativeCallEpoch.current === epoch)
          setError(
            'Не удалось проверить входящий вызов. Проверьте соединение и попробуйте ещё раз.',
          );
      });
  };

  nativeCallResume.current = (reason) => {
    const userId = incomingAccountRef.current;
    if (!userId || (reason !== 'wake' && Date.now() - lastNativeResume.current < 1_000)) return;
    lastNativeResume.current = Date.now();
    if (reason === 'wake') incomingRealtime.current?.reconnect();
    nativeCallReconcile.current();
  };

  const selectInput = async (deviceId: string) => {
    updateSettings({ inputDeviceId: deviceId });
    try {
      const stream = await audio.current?.switchInput(deviceId, processingSettings(settings));
      const track = stream?.getAudioTracks()[0];
      if (track) await peers.current?.replaceAudioTrack(track);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Не удалось переключить микрофон');
    }
  };

  const changeAudioSettings = async (patch: Partial<LocalSettings>, restart: boolean) => {
    const next = { ...settings, ...patch };
    updateSettings(patch);
    if (patch.participantCardStyle !== undefined) {
      const appearance = {
        cardStyle: next.participantCardStyle,
        cardDecoration: 'none' as const,
      };
      if (roomId) signaling.current?.send({ type: 'update-card-appearance', ...appearance });
      setParticipants((current) =>
        current.map((participant) =>
          participant.id === selfId.current ? { ...participant, ...appearance } : participant,
        ),
      );
    }
    if (!audio.current) return;
    try {
      if (restart) {
        const stream = await audio.current.switchInput(
          next.inputDeviceId,
          processingSettings(next),
        );
        const track = stream.getAudioTracks()[0];
        if (track) await peers.current?.replaceAudioTrack(track);
        audio.current.setMuted(muted);
      } else {
        audio.current.setSettings(processingSettings(next));
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Не удалось применить аудионастройки');
    }
  };

  const changeVideoSettings = async (patch: Partial<LocalSettings>) => {
    const next = { ...settings, ...patch };
    updateSettings(patch);
    const preferences = videoPreferences(next);
    video.current?.setPreferences(preferences);
    peers.current?.setVideoPreferences(preferences);
  };

  const selectCamera = async (deviceId: string) => {
    const next = { ...settings, cameraDeviceId: deviceId };
    updateSettings({ cameraDeviceId: deviceId });
    video.current?.setPreferences(videoPreferences(next));
    try {
      await video.current?.setCameraDevice(deviceId);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Не удалось переключить камеру');
    }
  };

  const selectCameraBackground = (
    deviceId: string,
    mode: LocalSettings['cameraBackgroundMode'],
    dataUrl: string,
    previewAlways: boolean,
  ) => {
    const next = {
      ...settings,
      cameraDeviceId: deviceId,
      cameraBackgroundMode: mode,
      cameraBackgroundDataUrl: dataUrl,
      cameraPreviewAlways: previewAlways,
    };
    updateSettings({
      cameraDeviceId: deviceId,
      cameraBackgroundMode: mode,
      cameraBackgroundDataUrl: dataUrl,
      cameraPreviewAlways: previewAlways,
    });
    video.current?.setPreferences(videoPreferences(next));
    void video.current
      ?.setCameraBackground({ mode, dataUrl })
      .catch((caught) =>
        setError(caught instanceof Error ? caught.message : 'Не удалось применить фон камеры'),
      );
  };

  const runUpdateCheck = async () => {
    if (updateStatus.kind === 'checking' || updateStatus.kind === 'downloading') return;
    setUpdateStatus({ kind: 'checking' });
    setUpdateStatus(await checkForUpdate());
  };

  const installUpdate = async () => {
    try {
      const installed = await installPendingUpdate(
        setUpdateStatus,
        () => !updateCallBusy.current && !pendingRoomId.current,
      );
      if (!installed)
        setNotice('Обновление загружено. Установите его после завершения звонка или записи.');
    } catch (caught) {
      setUpdateStatus({
        kind: 'error',
        message: caught instanceof Error ? caught.message : 'Не удалось установить обновление.',
      });
    }
  };

  const moderationMute = (participantId: string, participantName: string) => {
    moderationPending.current = { id: participantId, name: participantName };
    const sent = signaling.current?.send({
      type: 'moderation-mute',
      targetParticipantId: participantId,
    });
    if (!sent) {
      moderationPending.current = undefined;
      setError('Не удалось выключить микрофон участника');
    }
  };

  const resetAudioSettings = () => {
    const reset = {
      ...defaultSettings(),
      displayName: settings.displayName,
      avatarDataUrl: settings.avatarDataUrl,
      profileChangeTimestamps: settings.profileChangeTimestamps,
    };
    void changeAudioSettings(reset, true);
    video.current?.setPreferences(videoPreferences(reset));
    peers.current?.setVideoPreferences(videoPreferences(reset));
    setNotice('Настройки сброшены');
  };
  const saveProfile = async (
    displayName: string,
    avatarDataUrl: string,
    username: string | undefined,
    bio: string,
    coverDataUrl: string,
  ) => {
    if (
      displayName === settings.displayName &&
      avatarDataUrl === (accountUser?.avatarUrl ?? settings.avatarDataUrl) &&
      (!username || username === accountUser?.username) &&
      bio === (accountUser?.bio ?? '') &&
      coverDataUrl === (accountUser?.coverUrl ?? '')
    )
      return;
    const history = nextProfileChangeHistory(settings.profileChangeTimestamps);
    if (!history) throw new Error('Профиль можно изменить не более пяти раз за пять часов.');
    let savedAccountUser = accountUser;
    if (accountUser) {
      const updated = await accountClient.updateProfile({
        displayName,
        ...(username && username !== accountUser.username ? { username } : {}),
        bio: bio.trim() || null,
      });
      let mediaChanged = false;
      if (avatarDataUrl !== (accountUser.avatarUrl ?? '')) {
        if (avatarDataUrl) await accountClient.uploadAvatar(avatarDataUrl);
        else await accountClient.deleteAvatar();
        mediaChanged = true;
      }
      if (coverDataUrl !== (accountUser.coverUrl ?? '')) {
        if (coverDataUrl) await accountClient.uploadCover(coverDataUrl);
        else await accountClient.deleteCover();
        mediaChanged = true;
      }
      savedAccountUser = mediaChanged ? await accountClient.getMe() : updated;
      await warmAccountMediaCache(
        savedAccountUser.id,
        collectAccountMediaUrls(savedAccountUser),
        4_000,
      );
      setAccountUser(savedAccountUser);
    }
    const savedAvatar = savedAccountUser?.avatarUrl ?? avatarDataUrl;
    if (roomId) {
      const sent = signaling.current?.send({
        type: 'update-profile',
        name: displayName,
        avatar: savedAvatar || undefined,
      });
      if (!sent) throw new Error('Нет соединения с сервером. Попробуйте ещё раз.');
    }
    updateSettings({ displayName, avatarDataUrl: savedAvatar, profileChangeTimestamps: history });
    setName(displayName);
    setParticipants((old) =>
      old.map((participant) =>
        participant.id === selfId.current
          ? { ...participant, name: displayName, avatar: savedAvatar || undefined }
          : participant,
      ),
    );
  };

  const sendActivity = (action: RoomActivityAction) => {
    if (!roomActivity || awaitingRejoin.current) return;
    signaling.current?.send({ type: 'activity-action', revision: roomActivity.revision, action });
  };

  const sendReaction = (reaction: Reaction) => {
    const sent = signaling.current?.send({ type: 'reaction', id: crypto.randomUUID(), reaction });
    if (!sent) setNotice('Не удалось отправить реакцию');
  };

  const selectOutput = async (deviceId: string) => {
    updateSettings({ outputDeviceId: deviceId });
    await Promise.all([
      remoteAudio.current.setOutput(deviceId),
      remoteScreenAudio.current.setOutput(deviceId),
      notificationSounds.current.setOutput(deviceId),
    ]);
  };
  const setPeerVolume = (peerId: string, value: number) => {
    const peerVolumes = { ...settings.peerVolumes, [peerId]: value };
    updateSettings({ peerVolumes });
    remoteAudio.current.setVolume(peerId, value);
  };
  const setScreenVolume = (peerId: string, value: number) => {
    updateSettings({ screenVolumes: { ...settings.screenVolumes, [peerId]: value } });
    remoteScreenAudio.current.setVolume(peerId, value);
  };
  const togglePeerMute = (peerId: string) => {
    const value = !(settings.mutedPeers[peerId] ?? false);
    const mutedPeers = { ...settings.mutedPeers, [peerId]: value };
    updateSettings({ mutedPeers });
    remoteAudio.current.setMuted(peerId, value);
    remoteScreenAudio.current.setMuted(peerId, value);
  };
  const saveConnectionDiagnostics = async () => {
    if (roomId && document.documentElement.classList.contains('mac-desktop-app')) {
      connectionDiagnostics.record('call-layout', undefined, {
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        participants: participants.length,
        chatHidden: conversationHidden,
        screenFocus: screenFocusMode,
      });
      for (const selector of [
        '.account-room-workspace',
        '.room-view-slot',
        '.room-shell',
        '.room-body-layout',
        '.room-main',
        '.participant-card',
        '.screen-stage-shell',
        '.account-page-slot',
      ]) {
        const element = document.querySelector(selector);
        if (!element) {
          connectionDiagnostics.record('call-layout:element', undefined, {
            selector,
            present: false,
          });
          continue;
        }
        const { x, y, width, height } = element.getBoundingClientRect();
        const { display, visibility, opacity } = getComputedStyle(element);
        connectionDiagnostics.record('call-layout:element', undefined, {
          selector,
          x: Math.round(x),
          y: Math.round(y),
          width: Math.round(width),
          height: Math.round(height),
          scrollTop: Math.round(element.scrollTop),
          display,
          visibility,
          opacity,
        });
      }
    }
    return invoke<string>('save_connection_diagnostics', {
      contents: connectionDiagnostics.toText(),
    });
  };

  const settingsPanel = settingsOpen ? (
    <SettingsPanel
      initialTab={settingsInitialTab}
      settings={settings}
      devices={devices}
      inputLevel={inputLevel}
      appVersion={appVersion}
      updateStatus={updateStatus}
      turnAvailable={turnAvailable}
      outputSupported={remoteAudio.current.supportsOutputSelection()}
      accountUser={accountUser}
      guestMode={guestMode}
      onClose={() => setSettingsOpen(false)}
      onInput={(value) => void selectInput(value)}
      onOutput={(value) => void selectOutput(value)}
      onCamera={(value) => void selectCamera(value)}
      onSetting={(patch, restart) => void changeAudioSettings(patch, restart)}
      onVideoSetting={(patch) => void changeVideoSettings(patch)}
      onKey={(value) => updateSettings({ pushToTalkKey: value })}
      onReset={resetAudioSettings}
      onCheckUpdate={() => void runUpdateCheck()}
      onInstallUpdate={() => void installUpdate()}
      onSaveDiagnostics={saveConnectionDiagnostics}
      onSaveProfile={saveProfile}
      onAccountLogout={() => void logoutAccount()}
      onDeleteAccount={async (password) => {
        await accountClient.deleteAccount(password);
        if (accountUser)
          await Promise.all([
            clearChatImageCache(accountUser.id),
            clearAccountMediaCache(accountUser.id),
          ]);
        browserResume.current = undefined;
        clearBrowserActiveCall();
        setActiveAccountMediaScope(undefined);
        cleanup();
        setAccountUser(undefined);
        setSettingsOpen(false);
        setNotice('Аккаунт удалён');
      }}
      onChangePassword={async (currentPassword, newPassword) => {
        await accountClient.changePassword(currentPassword, newPassword);
        setNotice('Пароль изменён, остальные сессии завершены');
      }}
      onClearChatCache={async () => {
        if (accountUser)
          await Promise.all([
            clearChatImageCache(accountUser.id),
            clearAccountMediaCache(accountUser.id),
          ]);
        setNotice('Кэш изображений очищен');
      }}
    />
  ) : null;
  const browserNotificationPrompt = accountUser ? (
    <BrowserNotificationPrompt key={`notifications:${accountUser.id}`} />
  ) : null;

  const callConversation = roomSidebarState?.chats.find((chat) => chat.id === callChatId);
  // Every account call uses the same focused mobile experience. Previously
  // this depended on chat metadata and only covered direct calls, which left
  // group chats and standalone rooms in the desktop split layout on phones.
  const mobileFocusedCall = mobileLayout && Boolean(roomId) && Boolean(accountUser);
  const mobileGroupCall = mobileFocusedCall && callConversation?.type !== 'direct';
  const mobileCallQuality =
    signalState === 'offline'
      ? 'bad'
      : signalState !== 'connected' || signalStrength <= 0
        ? 'connecting'
        : signalStrength < 35
          ? 'bad'
          : signalStrength < 70
            ? 'fair'
            : 'good';
  const conversationWorkspaceActive = Boolean(
    callChatId && roomDestination === 'chats' && roomActiveChatId === callChatId,
  );
  const waitingCallParticipants: WaitingCallParticipant[] = callConversation
    ? callConversation.members
        .filter(
          (member) =>
            member.id !== accountUser?.id &&
            !dismissedWaitingParticipantIds.has(member.id) &&
            !participants.some((participant) => participant.accountId === member.id),
        )
        .slice(0, ROOM_MAX_PARTICIPANTS - 1)
        .map((member) => ({
          id: member.id,
          displayName: member.displayName,
          avatarUrl: member.avatarUrl,
        }))
    : [];
  const callDock: CallDockState = {
    active: Boolean(roomId),
    muted,
    deafened,
    strength: signalState === 'connected' ? signalStrength : 0,
    pingMs: signalState === 'connected' ? signalPing : 0,
    title:
      callConversation?.type === 'direct'
        ? callConversation.members
            .filter((member) => member.id !== accountUser?.id)
            .map((member) => member.displayName)
            .join(', ')
        : callChatId
          ? callTitle
          : participants
              .filter((person) => person.id !== selfId.current)
              .map((person) => person.name)
              .join(', ') || 'Ожидаем участников',
    camera: localVideo.cameraEnabled,
    screen: localVideo.screenEnabled,
    noiseSuppression: settings.noiseSuppression,
    busy: videoBusy,
    inputs: devices.inputs,
    outputs: devices.outputs,
    inputId: settings.inputDeviceId,
    outputId: settings.outputDeviceId,
    onMute: () => void toggleMute(),
    onDeafen: toggleDeafen,
    onCamera: () => {
      if (!localVideo.cameraEnabled && settings.cameraPreviewAlways) {
        setRoomDestination(callChatId ? 'chats' : 'room');
        if (callChatId) void roomSidebarState?.openChat(callChatId);
        setCameraPreviewRequest((value) => value + 1);
      } else void runVideoAction('camera');
    },
    onScreen: () => void runVideoAction('screen'),
    onNoise: () => void changeAudioSettings({ noiseSuppression: !settings.noiseSuppression }, true),
    onLeave: leaveCall,
    onOpen: () => {
      if (mobileFocusedCall) {
        setMobileCallMinimized(false);
        return;
      }
      setRoomDestination(callChatId ? 'chats' : 'room');
      if (callChatId) void roomSidebarState?.openChat(callChatId);
    },
    onReaction: sendReaction,
    onInput: (id) => void selectInput(id),
    onOutput: (id) => void selectOutput(id),
    onDevices: () => void refreshDevices(),
  };

  const incomingCallOverlay = incomingCall ? (
    <IncomingCallDialog
      invitation={incomingCall}
      secondsLeft={incomingCallSeconds}
      busy={incomingCallBusy}
      onAccept={() => void respondToIncomingCall('accept')}
      onDecline={() => void respondToIncomingCall('decline')}
    />
  ) : null;

  if (!roomId) {
    return (
      <>
        {!accountReady ? (
          <main className="account-loading" aria-label={t('Восстанавливаем сессию')}>
            <img className="account-loading-mascot" src={mascot} alt="" aria-hidden="true" />
          </main>
        ) : restoreFailed ? (
          <main className="browser-platform-gate">
            <section className="browser-platform-card" role="alert">
              <h1>
                {t(
                  restoreError instanceof NativeSessionError
                    ? 'Не удалось восстановить вход'
                    : 'Нет соединения с сервером',
                )}
              </h1>
              <p>
                {restoreError instanceof NativeSessionError
                  ? restoreError.message
                  : t('Ваш вход сохранён. Проверьте интернет и повторите подключение.')}
              </p>
              {error && (
                <p className="browser-platform-error" role="alert">
                  {t(error)}
                </p>
              )}
              <div className="browser-platform-form">
                <button type="button" onClick={retryRestoreManually} disabled={authBusy}>
                  {t('Повторить подключение')}
                </button>
                {accountClient.canRestartSavedLogin(restoreError) && (
                  <button
                    type="button"
                    className="browser-platform-text-action"
                    disabled={authBusy}
                    onClick={() => void restartSavedLogin()}
                  >
                    {t('Войти заново')}
                  </button>
                )}
              </div>
            </section>
          </main>
        ) : accountUser ? (
          <HomeView
            key={`home:${accountUser.id}`}
            callDock={callDock}
            initialChatId={callChatId}
            user={accountUser}
            busy={joining}
            error={error}
            onClearError={() => setError('')}
            onCreateRoom={(code, chatId, camera) =>
              void enterRoom(true, { room: code, chatId, camera })
            }
            onJoinRoom={(code, chatId, camera) =>
              void enterRoom(false, { room: code, chatId, camera })
            }
            onSettings={(tab) => openSettings(tab)}
            onLogout={() => void logoutAccount()}
            updateStatus={updateStatus}
            onInstallUpdate={() => void installUpdate()}
          />
        ) : (
          <WelcomeScreen
            error={error}
            busy={authBusy || joining}
            captchaRequired={captchaRequired}
            updateStatus={updateStatus}
            onLogin={(login, password, captcha) => void loginAccount(login, password, captcha)}
            onQrLogin={completeAccountLogin}
            onRegister={registerAccount}
            onResendVerification={resendVerificationAccount}
            onVerifyEmail={verifyEmailAccount}
            onForgotPassword={async (email) => {
              setError('');
              try {
                const result = await accountClient.forgotPassword(email);
                setNotice(result.message);
                return true;
              } catch (caught) {
                setError(caught instanceof Error ? caught.message : 'Не удалось отправить письмо');
                return false;
              }
            }}
            onResetPassword={(token, password, email) =>
              void accountClient
                .resetPassword(token, password, email)
                .then(() => setNotice('Пароль изменён. Теперь войдите с новым паролем.'))
                .catch((caught: unknown) =>
                  setError(caught instanceof Error ? caught.message : 'Не удалось изменить пароль'),
                )
            }
            onSettings={() => openSettings()}
          />
        )}
        {settingsPanel}
        {browserNotificationPrompt}
        {incomingCallOverlay}
        <AppToast message={notice} onClose={() => setNotice('')} />
      </>
    );
  }

  const roomView = (
    <RoomView
      onDeafen={toggleDeafen}
      conversation={Boolean(callChatId)}
      conversationType={callConversation?.type}
      conversationHidden={conversationHidden || mobileFocusedCall}
      onCallToolbarTarget={
        conversationWorkspaceActive && !mobileLayout ? setCallToolbarTarget : undefined
      }
      onConversationToggle={() => setConversationHidden((value) => !value)}
      onOpenConversationChat={
        mobileFocusedCall && callChatId
          ? () => {
              setMobileCallMinimized(true);
              setConversationHidden(false);
              setRoomDestination('chats');
              void roomSidebarState?.openChat(callChatId);
            }
          : undefined
      }
      cameraPreviewRequest={cameraPreviewRequest}
      embedded={Boolean(accountUser)}
      viewerId={accountUser?.id}
      roomId={roomId}
      participants={participants}
      waitingParticipants={waitingCallParticipants}
      selfId={selfId.current}
      peerState={peerState}
      localSpeaking={localSpeaking}
      localVideo={localVideo}
      remoteVideos={remoteVideos}
      videoBusy={videoBusy}
      muted={muted}
      roomStartedAt={roomStartedAt}
      reactions={reactions}
      roomChatMessages={roomChatMessages}
      roomChatToken={roomChatToken}
      onRoomChatFile={sendRoomChatFile}
      onRoomChatAction={
        roomChatEnhanced
          ? (action: RoomChatAction) => {
              signaling.current?.send({ type: 'room-chat-action', action });
            }
          : undefined
      }
      activity={roomActivity}
      onTabletVisibilityChange={setActivityTabletVisible}
      activityUnlocked={Boolean(accountUser)}
      onActivity={sendActivity}
      screenFocusMode={screenFocusMode}
      settings={settings}
      signalingState={signalState}
      signalStrength={signalStrength}
      reconnectAttempt={reconnectAttempt}
      inviteCopied={inviteCopied}
      turnAvailable={turnAvailable}
      recordingState={screenRecording}
      recordingBannerMessage={recordingBannerMessage}
      devices={devices}
      friends={roomSidebarState?.friends ?? []}
      onCopyInvite={() =>
        callChatId
          ? setNotice('Добавьте друга через приглашение — личный звонок продолжится в группе')
          : void copyInvite()
      }
      onInviteFriends={inviteFriendsToCall}
      deafened={deafened}
      onMute={toggleMute}
      onCamera={() => void runVideoAction('camera')}
      onInputDevice={(deviceId) => void selectInput(deviceId)}
      onOutputDevice={(deviceId) => void selectOutput(deviceId)}
      onCameraDevice={(deviceId) => void selectCamera(deviceId)}
      onCameraBackground={selectCameraBackground}
      onScreen={() => void runVideoAction('screen')}
      onReaction={sendReaction}
      onRoomChatSend={sendRoomChatMessage}
      onScreenFocusChange={setScreenFocusMode}
      onSettings={() => openSettings()}
      onRecording={() => void toggleScreenRecording()}
      onRecordingBannerClose={() => setRecordingBannerMessage('')}
      onLeave={leaveCall}
      onPeerVolume={setPeerVolume}
      onScreenVolume={setScreenVolume}
      onPeerMute={togglePeerMute}
      onModerationMute={moderationMute}
    />
  );

  return (
    <>
      {accountUser ? (
        <main
          className={`account-shell account-shell-with-chat-sidebar room-account-shell${mobileLayout ? ' mobile-account-shell' : ''} ${screenFocusMode ? 'screen-focus-active' : ''}${callExiting ? ' call-transition-leaving' : ''}`}
          style={
            {
              '--account-sidebar-width': `${roomSidebarWidth}px`,
              '--account-sidebar-center-offset': `${roomSidebarWidth / 2}px`,
            } as CSSProperties
          }
        >
          <AccountSidebar
            callDock={callDock}
            user={accountUser}
            activePage={roomDestination}
            roomActive
            readingChatId={roomDestination === 'chats' ? roomActiveChatId : undefined}
            chats={roomSidebarState?.chats ?? []}
            friends={roomSidebarState?.friends ?? []}
            chatsLoading={roomSidebarState?.chatsLoading ?? true}
            updateStatus={updateStatus}
            onNavigate={(destination) =>
              destination === 'room' && callChatId
                ? callDock.onOpen()
                : setRoomDestination(destination)
            }
            onOpenChat={(chatId) => roomSidebarState?.openChat(chatId)}
            onOpenSavedChat={() => roomSidebarState?.openSavedChat()}
            onArchiveChat={(chatId, archived) => roomSidebarState?.archiveChat(chatId, archived)}
            onManageChat={(chatId, action) => roomSidebarState?.manageChat(chatId, action)}
            onCreateGroup={(title, memberIds) =>
              roomSidebarState?.createGroup(title, memberIds) ?? Promise.resolve(false)
            }
            onInstallUpdate={() => void installUpdate()}
            onSettings={(tab) => openSettings(tab)}
            onLogout={() => void logoutAccount()}
          />
          <div
            className="account-sidebar-resizer"
            role="separator"
            aria-label={t('Изменить ширину боковой панели')}
            aria-orientation="vertical"
            aria-valuemin={ACCOUNT_SIDEBAR_MIN_WIDTH}
            aria-valuemax={ACCOUNT_SIDEBAR_MAX_WIDTH}
            aria-valuenow={Math.round(roomSidebarWidth)}
            tabIndex={0}
            onDoubleClick={resetRoomSidebarWidth}
            onPointerDown={startRoomSidebarResize}
            onPointerMove={resizeRoomSidebar}
            onPointerUp={finishRoomSidebarResize}
            onPointerCancel={finishRoomSidebarResize}
            onKeyDown={resizeRoomSidebarWithKeyboard}
          />
          <section
            className={`account-room-workspace${conversationWorkspaceActive && !mobileFocusedCall ? ` conversation-call-workspace${conversationHidden ? ' conversation-hidden' : ''}` : ''}${mobileFocusedCall ? ` mobile-conversation-call-workspace${mobileGroupCall ? ' mobile-group-call-workspace' : ' mobile-direct-call-workspace'} ${mobileCallMinimized ? 'call-minimized' : 'call-expanded'}` : ''}`}
          >
            {mobileFocusedCall && mobileCallMinimized ? (
              <button
                type="button"
                className="mobile-call-return-button"
                data-quality={mobileCallQuality}
                aria-label={
                  mobileCallQuality === 'connecting'
                    ? t('Перейти к звонку. Подключение')
                    : t('Перейти к звонку. Качество связи: {p0}', {
                        p0:
                          mobileCallQuality === 'good'
                            ? 'хорошее'
                            : mobileCallQuality === 'fair'
                              ? 'среднее'
                              : 'плохое',
                      })
                }
                onClick={() => setMobileCallMinimized(false)}
              >
                <PhoneCall />
                <span>{t('Перейти к звонку')}</span>
              </button>
            ) : null}
            <div
              className={`room-view-slot ${mobileFocusedCall ? (mobileCallMinimized ? 'is-hidden' : '') : roomDestination === 'room' || conversationWorkspaceActive ? '' : 'is-hidden'}`}
            >
              {mobileFocusedCall && !mobileCallMinimized ? (
                <button
                  type="button"
                  className="mobile-call-minimize-button"
                  aria-label={t('Свернуть звонок')}
                  onClick={() => {
                    setMobileCallMinimized(true);
                    setRoomDestination(callChatId ? 'chats' : 'home');
                    if (callChatId) void roomSidebarState?.openChat(callChatId);
                  }}
                >
                  <ChevronLeft />
                </button>
              ) : null}
              {roomView}
            </div>
            {callChatId &&
              roomDestination === 'chats' &&
              roomActiveChatId === callChatId &&
              !mobileFocusedCall &&
              !conversationHidden && (
                <div
                  className="conversation-call-resizer"
                  role="separator"
                  aria-label={t('Изменить высоту звонка')}
                  aria-orientation="horizontal"
                  tabIndex={0}
                  onPointerDown={(event) => {
                    event.currentTarget.setPointerCapture(event.pointerId);
                    const workspace = event.currentTarget.parentElement;
                    workspace?.classList.add('is-resizing-call');
                    if (workspace) pinConversationToBottom(workspace);
                    event.preventDefault();
                  }}
                  onPointerMove={(event) => {
                    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
                    const workspace = event.currentTarget.parentElement!;
                    const bounds = workspace.getBoundingClientRect();
                    workspace.style.setProperty(
                      '--conversation-call-height',
                      `${clampConversationCallHeight(event.clientY - bounds.top, bounds.height)}px`,
                    );
                    pinConversationToBottom(workspace);
                  }}
                  onPointerUp={(event) => {
                    if (event.currentTarget.hasPointerCapture(event.pointerId))
                      event.currentTarget.releasePointerCapture(event.pointerId);
                    event.currentTarget.parentElement?.classList.remove('is-resizing-call');
                  }}
                  onPointerCancel={(event) => {
                    event.currentTarget.parentElement?.classList.remove('is-resizing-call');
                  }}
                  onKeyDown={(event) => {
                    if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return;
                    event.preventDefault();
                    const workspace = event.currentTarget.parentElement!;
                    const height = workspace.firstElementChild!.getBoundingClientRect().height;
                    workspace.style.setProperty(
                      '--conversation-call-height',
                      `${clampConversationCallHeight(
                        height + (event.key === 'ArrowUp' ? -30 : 30),
                        workspace.clientHeight,
                      )}px`,
                    );
                    pinConversationToBottom(workspace);
                  }}
                >
                  <span />
                </div>
              )}
            <div
              className={`account-page-slot ${roomDestination === 'room' || (mobileFocusedCall && !mobileCallMinimized) ? 'is-hidden' : ''}`}
            >
              <HomeView
                key={`call-home:${accountUser.id}`}
                initialChatId={callChatId}
                joinedChatId={callChatId}
                callToolbarTarget={
                  conversationWorkspaceActive && !mobileLayout ? callToolbarTarget : null
                }
                onRevealCallChat={() => setConversationHidden(false)}
                joinedRoomId={roomId}
                embedded
                page={roomDestination === 'room' ? 'home' : (roomDestination as AccountPage)}
                user={accountUser}
                busy={joining}
                error={error}
                onClearError={() => setError('')}
                onPageChange={setRoomDestination}
                onActiveChatChange={setRoomActiveChatId}
                onSidebarStateChange={setRoomSidebarState}
                onCreateRoom={() => {
                  setNotice('Вы уже находитесь в звонке');
                  setRoomDestination('room');
                }}
                onJoinRoom={(code, _chatId, camera) => {
                  if (code === roomId) {
                    callDock.onOpen();
                    if (camera && !localVideo.cameraEnabled) void runVideoAction('camera');
                  } else setNotice('Сначала завершите текущий звонок');
                }}
                onSettings={(tab) => openSettings(tab)}
                onLogout={() => void logoutAccount()}
              />
            </div>
          </section>
          {mobileFocusedCall && mobileCallMinimized ? (
            <MobileNavigation
              activePage={roomDestination === 'room' ? 'home' : roomDestination}
              storeUnlocked={accountUser.canAccessStore}
              onNavigate={(page) => {
                setRoomDestination(page);
                if (page !== 'chats') setRoomActiveChatId(undefined);
              }}
            />
          ) : null}
        </main>
      ) : (
        roomView
      )}
      {settingsPanel}
      {browserNotificationPrompt}
      {incomingCallOverlay}
      <AppToast
        message={error || notice}
        error={Boolean(error)}
        onClose={() => {
          setError('');
          setNotice('');
        }}
      />
      {lockedFeatureOpen && (
        <div
          className="modal-backdrop locked-feature-backdrop"
          onMouseDown={() => setLockedFeatureOpen(false)}
        >
          <section
            className="locked-feature-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="locked-feature-title"
            onMouseDown={(event) => event.stopPropagation()}
          >
            <h2 id="locked-feature-title">{t('Эта функция доступна после регистрации')}</h2>
            <p>
              {t(
                'Создайте аккаунт, чтобы включать камеру и демонстрацию экрана без гостевых ограничений.',
              )}
            </p>
            <div>
              <button className="secondary" onClick={() => setLockedFeatureOpen(false)}>
                {t('Остаться в комнате')}
              </button>
              <button
                className="primary"
                onClick={() => {
                  setLockedFeatureOpen(false);
                  cleanup();
                }}
              >
                {t('Создать аккаунт')}
              </button>
            </div>
          </section>
        </div>
      )}
    </>
  );
}
