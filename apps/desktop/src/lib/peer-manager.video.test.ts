// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PeerManager } from './peer-manager';
import { usesMacDesktop } from './window-chrome';
import { attachNativeScreenSender, isNativeScreenTrack } from './windows-screen';
vi.mock('./windows-screen', () => ({
  NATIVE_SCREEN_CHANNEL: 'trlka-native-screen-v1',
  attachNativeScreenSender: vi.fn(() => vi.fn()),
  isNativeScreenTrack: vi.fn(() => false),
  receiveNativeScreen: vi.fn(() => vi.fn()),
  updateNativeScreenIceServers: vi.fn(),
}));
vi.mock('./window-chrome', async (original) => ({
  ...(await original<typeof import('./window-chrome')>()),
  usesMacDesktop: vi.fn(() => false),
}));

class FakeSender {
  replaceTrack = vi.fn(async (track: MediaStreamTrack | null) => {
    this.track = track;
  });
  setParameters = vi.fn(async () => undefined);
  setStreams = vi.fn();
  constructor(public track: MediaStreamTrack | null) {}
  getParameters() {
    return { encodings: [] } as unknown as RTCRtpSendParameters;
  }
}

class FakeDataChannel {
  label = 'freetalk-video-state-v1';
  readyState: RTCDataChannelState = 'open';
  onopen: RTCDataChannel['onopen'] = null;
  onclose: RTCDataChannel['onclose'] = null;
  onmessage: RTCDataChannel['onmessage'] = null;
  send = vi.fn();
  close = vi.fn();
}

class VideoPeerConnection {
  static instances: VideoPeerConnection[] = [];
  connectionState: RTCPeerConnectionState = 'connected';
  signalingState: RTCSignalingState = 'stable';
  iceConnectionState: RTCIceConnectionState = 'connected';
  iceGatheringState: RTCIceGatheringState = 'complete';
  remoteDescription: RTCSessionDescription | null = null;
  localDescription: RTCSessionDescription | null = null;
  onconnectionstatechange: RTCPeerConnection['onconnectionstatechange'] = null;
  onicecandidate: RTCPeerConnection['onicecandidate'] = null;
  onicegatheringstatechange: RTCPeerConnection['onicegatheringstatechange'] = null;
  onicecandidateerror: RTCPeerConnection['onicecandidateerror'] = null;
  oniceconnectionstatechange: RTCPeerConnection['oniceconnectionstatechange'] = null;
  onnegotiationneeded: RTCPeerConnection['onnegotiationneeded'] = null;
  ontrack: RTCPeerConnection['ontrack'] = null;
  ondatachannel: RTCPeerConnection['ondatachannel'] = null;
  readonly senders: FakeSender[] = [];
  readonly transceivers: Array<{ mid: string; sender: FakeSender }> = [];
  readonly channels: FakeDataChannel[] = [];
  stats = new Map<string, RTCStats>();

  constructor(private configuration: RTCConfiguration) {
    VideoPeerConnection.instances.push(this);
  }
  addTrack(track: MediaStreamTrack) {
    const sender = new FakeSender(track);
    this.senders.push(sender);
    return sender as unknown as RTCRtpSender;
  }
  addTransceiver(track: MediaStreamTrack) {
    const sender = new FakeSender(track);
    const transceiver = { mid: `video-${this.transceivers.length}`, sender };
    this.senders.push(sender);
    this.transceivers.push(transceiver);
    return transceiver as unknown as RTCRtpTransceiver;
  }
  getSenders() {
    return this.senders as unknown as RTCRtpSender[];
  }
  createDataChannel() {
    const channel = new FakeDataChannel();
    this.channels.push(channel);
    return channel as unknown as RTCDataChannel;
  }
  getTransceivers() {
    return this.transceivers as unknown as RTCRtpTransceiver[];
  }
  getConfiguration() {
    return this.configuration;
  }
  setConfiguration(configuration: RTCConfiguration) {
    this.configuration = configuration;
  }
  async setLocalDescription() {}
  async setRemoteDescription(description: RTCSessionDescriptionInit) {
    this.remoteDescription = description as RTCSessionDescription;
  }
  async addIceCandidate() {}
  restartIce() {}
  async getStats() {
    return this.stats;
  }
  close() {
    this.connectionState = 'closed';
    this.signalingState = 'closed';
  }
}

function track(kind: 'audio' | 'video', id: string) {
  return {
    kind,
    id,
    getSettings: () => ({}),
    stop: vi.fn(),
  } as unknown as MediaStreamTrack;
}

class FakeStream {
  readonly id = crypto.randomUUID();
  constructor(private readonly tracks: MediaStreamTrack[]) {}
  getAudioTracks() {
    return this.tracks.filter((item) => item.kind === 'audio');
  }
  getTracks() {
    return this.tracks;
  }
  getVideoTracks() {
    return this.tracks.filter((item) => item.kind === 'video');
  }
}

describe('PeerManager video sender lifecycle', () => {
  beforeEach(() => {
    vi.mocked(usesMacDesktop).mockReturnValue(false);
    VideoPeerConnection.instances = [];
    vi.mocked(isNativeScreenTrack).mockReturnValue(false);
    vi.mocked(attachNativeScreenSender).mockClear();
    vi.stubGlobal('RTCPeerConnection', VideoPeerConnection);
    vi.stubGlobal('RTCRtpReceiver', { getCapabilities: () => ({ codecs: [] }) });
    vi.stubGlobal('MediaStream', FakeStream);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('sends native screens directly without re-encoding their preview in the WebView', async () => {
    const audio = track('audio', 'voice');
    const manager = new PeerManager(
      'self',
      [],
      new FakeStream([audio]) as unknown as MediaStream,
      vi.fn(),
      { onTrack: vi.fn(), onState: vi.fn() },
    );
    manager.ensure('peer');
    const screen = track('video', 'native-preview');
    vi.mocked(isNativeScreenTrack).mockImplementation((candidate) => candidate === screen);
    const stream = new FakeStream([
      screen,
      track('audio', 'native-screen-audio'),
    ]) as unknown as MediaStream;
    await manager.setVideoTrack(screen, 'screen', stream);
    expect(attachNativeScreenSender).toHaveBeenCalledOnce();
    expect(VideoPeerConnection.instances[0]!.senders.map((sender) => sender.track)).toEqual([
      audio,
    ]);
    await manager.setVideoTrack(null, 'screen');
    const close = vi.mocked(attachNativeScreenSender).mock.results[0]!.value;
    expect(close).toHaveBeenCalledOnce();
    manager.closeAll();
  });

  it('preserves audio and reuses one camera transceiver across repeated toggles', async () => {
    const audio = track('audio', 'audio');
    const manager = new PeerManager(
      '286d39ef-61af-4aca-84b8-47f78b0f554a',
      [],
      new FakeStream([audio]) as unknown as MediaStream,
      vi.fn(),
      { onTrack: vi.fn(), onState: vi.fn() },
    );
    manager.ensure('386d39ef-61af-4aca-84b8-47f78b0f554b');
    const connection = VideoPeerConnection.instances[0]!;

    for (let index = 0; index < 5; index += 1) {
      await manager.setVideoTrack(track('video', `camera-${index}`), 'camera');
      await manager.setVideoTrack(null, 'camera');
    }

    expect(connection.senders.filter((sender) => sender.track?.kind === 'audio')).toHaveLength(1);
    expect(connection.senders).toHaveLength(2);
    expect(connection.channels).toHaveLength(1);
    expect(connection.senders[1]!.replaceTrack).toHaveBeenCalledTimes(9);
    expect(connection.signalingState).toBe('stable');
  });

  it('keeps independent camera and screen senders active simultaneously', async () => {
    const manager = new PeerManager(
      '286d39ef-61af-4aca-84b8-47f78b0f554a',
      [],
      new FakeStream([]) as unknown as MediaStream,
      vi.fn(),
      { onTrack: vi.fn(), onState: vi.fn() },
    );
    manager.ensure('386d39ef-61af-4aca-84b8-47f78b0f554b');
    const camera = track('video', 'camera');
    const screen = track('video', 'screen');

    await manager.setVideoTrack(camera, 'camera');
    await manager.setVideoTrack(screen, 'screen');
    const connection = VideoPeerConnection.instances[0]!;
    expect(connection.transceivers).toHaveLength(2);
    expect(connection.transceivers.map(({ sender }) => sender.track)).toEqual([camera, screen]);
    expect(connection.transceivers[0]!.sender.setParameters).toHaveBeenLastCalledWith(
      expect.objectContaining({
        degradationPreference: 'maintain-framerate',
        encodings: [
          expect.objectContaining({
            maxBitrate: 1_500_000,
            maxFramerate: 30,
            priority: 'medium',
          }),
        ],
      }),
    );
    expect(connection.transceivers[1]!.sender.setParameters).toHaveBeenLastCalledWith(
      expect.objectContaining({
        degradationPreference: 'balanced',
        encodings: [
          expect.objectContaining({
            maxBitrate: 6_000_000,
            maxFramerate: 30,
            priority: 'high',
          }),
        ],
      }),
    );

    for (let index = 0; index < 5; index += 1) {
      await manager.setVideoTrack(null, 'screen');
      expect(connection.transceivers[0]!.sender.track).toBe(camera);
      expect(connection.transceivers[1]!.sender.track).toBeNull();
      expect(connection.transceivers[0]!.sender.setParameters).toHaveBeenLastCalledWith(
        expect.objectContaining({
          encodings: [expect.objectContaining({ maxBitrate: 3_500_000, maxFramerate: 60 })],
        }),
      );
      await manager.setVideoTrack(track('video', `screen-${index}`), 'screen');
    }
    expect(connection.transceivers).toHaveLength(2);
  });

  it('applies a selected 2K 60 FPS screen profile to every peer sender', async () => {
    const manager = new PeerManager(
      '286d39ef-61af-4aca-84b8-47f78b0f554a',
      [],
      new FakeStream([]) as unknown as MediaStream,
      vi.fn(),
      { onTrack: vi.fn(), onState: vi.fn() },
    );
    manager.ensure('386d39ef-61af-4aca-84b8-47f78b0f554b');
    await manager.setVideoTrack(track('video', 'screen'), 'screen');
    manager.setVideoPreferences({
      cameraDeviceId: '',
      screenResolution: '1440p',
      screenFrameRate: 60,
      screenContentMode: 'text',
      screenAudioByDefault: true,
      screenAdaptiveQuality: true,
    });

    expect(
      VideoPeerConnection.instances[0]!.transceivers[0]!.sender.setParameters,
    ).toHaveBeenLastCalledWith(
      expect.objectContaining({
        degradationPreference: 'maintain-resolution',
        encodings: [
          expect.objectContaining({
            maxBitrate: 14_000_000,
            maxFramerate: 60,
            scaleResolutionDownBy: 1,
          }),
        ],
      }),
    );
  });

  it.each(['text', 'balanced', 'video'] as const)(
    'preserves Mac screen resolution in %s mode without changing camera or Windows policy',
    async (screenContentMode) => {
      vi.mocked(usesMacDesktop).mockReturnValue(true);
      const manager = new PeerManager(
        'self',
        [],
        new FakeStream([]) as unknown as MediaStream,
        vi.fn(),
        { onTrack: vi.fn(), onState: vi.fn() },
        {
          cameraDeviceId: '',
          screenResolution: '1080p',
          screenFrameRate: 60,
          screenContentMode,
          screenAudioByDefault: true,
          screenAdaptiveQuality: true,
        },
      );
      manager.ensure('peer');
      await manager.setVideoTrack(track('video', 'camera'), 'camera');
      await manager.setVideoTrack(track('video', 'screen'), 'screen');
      const [camera, screen] = VideoPeerConnection.instances[0]!.transceivers;
      expect(screen!.sender.setParameters).toHaveBeenLastCalledWith(
        expect.objectContaining({
          degradationPreference: 'maintain-resolution',
          encodings: [
            expect.objectContaining({
              maxBitrate: 9_000_000,
              maxFramerate: 60,
              scaleResolutionDownBy: 1,
            }),
          ],
        }),
      );
      expect(camera!.sender.setParameters).toHaveBeenLastCalledWith(
        expect.objectContaining({
          degradationPreference: 'maintain-framerate',
        }),
      );
      manager.closeAll();
    },
  );

  it.each([true, false])(
    'retries a rejected Mac screen profile after SDP and reconnect, with adaptive quality %s',
    async (screenAdaptiveQuality) => {
      vi.mocked(usesMacDesktop).mockReturnValue(true);
      const manager = new PeerManager(
        'self',
        [],
        new FakeStream([]) as unknown as MediaStream,
        vi.fn(),
        { onTrack: vi.fn(), onState: vi.fn() },
        {
          cameraDeviceId: '',
          screenResolution: '1080p',
          screenFrameRate: 60,
          screenContentMode: 'video',
          screenAudioByDefault: true,
          screenAdaptiveQuality,
        },
      );
      const connection = manager.ensure('peer') as unknown as VideoPeerConnection;
      let negotiated = false;
      // Reject the initial sender configuration, as WebKit can before SDP.
      const create = connection.addTransceiver.bind(connection);
      vi.spyOn(connection, 'addTransceiver').mockImplementation((video) => {
        const transceiver = create(video);
        const sender = transceiver.sender as unknown as FakeSender;
        sender.setParameters.mockImplementation(async () => {
          if (!negotiated) throw new DOMException('Encoding not negotiated', 'InvalidStateError');
        });
        vi.spyOn(sender, 'getParameters').mockImplementation(
          () =>
            ({
              encodings: negotiated ? [{ rid: 'screen' }] : [],
              transactionId: negotiated ? 'negotiated' : 'initial',
            }) as RTCRtpSendParameters,
        );
        return transceiver;
      });
      await manager.setVideoTrack(track('video', 'screen'), 'screen');
      const sender = connection.transceivers[0]!.sender;
      const attempts = sender.setParameters.mock.calls.length;
      connection.signalingState = 'have-local-offer';
      vi.spyOn(connection, 'setRemoteDescription').mockImplementation(async (description) => {
        connection.remoteDescription = description as RTCSessionDescription;
        connection.signalingState = 'stable';
        negotiated = true;
      });
      await manager.handle({
        type: 'answer',
        from: 'peer',
        description: { type: 'answer', sdp: 'v=0' },
      });
      expect(sender.setParameters.mock.calls.length).toBeGreaterThan(attempts);
      expect(sender.setParameters).toHaveBeenLastCalledWith(
        expect.objectContaining({
          transactionId: 'negotiated',
          degradationPreference: 'maintain-resolution',
          encodings: [
            expect.objectContaining({
              rid: 'screen',
              maxBitrate: 9_000_000,
              maxFramerate: 60,
              scaleResolutionDownBy: 1,
            }),
          ],
        }),
      );
      sender.setParameters.mockClear();
      connection.onconnectionstatechange?.call(
        connection as unknown as RTCPeerConnection,
        new Event('connectionstatechange'),
      );
      expect(sender.setParameters).toHaveBeenCalledOnce();
      manager.closeAll();
    },
  );

  it('automatically reduces only the congested peer screen sender', async () => {
    vi.useFakeTimers();
    const manager = new PeerManager(
      '286d39ef-61af-4aca-84b8-47f78b0f554a',
      [],
      new FakeStream([]) as unknown as MediaStream,
      vi.fn(),
      { onTrack: vi.fn(), onState: vi.fn() },
    );
    manager.ensure('386d39ef-61af-4aca-84b8-47f78b0f554b');
    const connection = VideoPeerConnection.instances[0]!;
    await manager.setVideoTrack(track('video', 'screen'), 'screen');
    connection.stats = new Map([
      [
        'screen-outbound',
        {
          id: 'screen-outbound',
          type: 'outbound-rtp',
          timestamp: 1,
          kind: 'video',
          mid: 'video-0',
          qualityLimitationReason: 'bandwidth',
        } as RTCStats,
      ],
      [
        'selected-pair',
        {
          id: 'selected-pair',
          type: 'candidate-pair',
          timestamp: 1,
          state: 'succeeded',
          nominated: true,
          availableOutgoingBitrate: 2_000_000,
          currentRoundTripTime: 0.42,
        } as RTCStats,
      ],
      [
        'remote-screen',
        {
          id: 'remote-screen',
          type: 'remote-inbound-rtp',
          timestamp: 1,
          kind: 'video',
          localId: 'screen-outbound',
          fractionLost: 0.08,
        } as RTCStats,
      ],
    ]);

    await vi.advanceTimersByTimeAsync(1_000);

    expect(connection.transceivers[0]!.sender.setParameters).toHaveBeenLastCalledWith(
      expect.objectContaining({
        encodings: [
          expect.objectContaining({
            maxBitrate: 3_720_000,
            maxFramerate: 27,
            scaleResolutionDownBy: 1.25,
          }),
        ],
      }),
    );
    manager.closeAll();
    vi.useRealTimers();
  });

  it('adds the current screen source to a participant joining later', async () => {
    const manager = new PeerManager(
      '286d39ef-61af-4aca-84b8-47f78b0f554a',
      [],
      new FakeStream([]) as unknown as MediaStream,
      vi.fn(),
      { onTrack: vi.fn(), onState: vi.fn() },
    );
    const screen = track('video', 'screen');
    await manager.setVideoTrack(screen, 'screen');
    manager.ensure('386d39ef-61af-4aca-84b8-47f78b0f554b');

    expect(VideoPeerConnection.instances[0]!.senders[0]!.track).toBe(screen);
    expect(VideoPeerConnection.instances[0]!.channels).toHaveLength(1);
  });

  it('sends all active video sources to a participant joining later and answers sync requests', async () => {
    const manager = new PeerManager(
      '286d39ef-61af-4aca-84b8-47f78b0f554a',
      [],
      new FakeStream([]) as unknown as MediaStream,
      vi.fn(),
      { onTrack: vi.fn(), onState: vi.fn() },
    );
    const camera = track('video', 'camera-already-active');
    const screen = track('video', 'screen-already-active');
    await manager.setVideoTrack(camera, 'camera');
    await manager.setVideoTrack(screen, 'screen');

    manager.ensure('386d39ef-61af-4aca-84b8-47f78b0f554b');
    const channel = VideoPeerConnection.instances[0]!.channels[0]!;
    const sentStates = channel.send.mock.calls
      .map(([value]) => JSON.parse(String(value)) as Record<string, unknown>)
      .filter((value) => value.sources) as Array<{
      sources: Record<string, { active: boolean; trackId: string | null }>;
    }>;

    expect(sentStates.at(-1)?.sources.camera).toMatchObject({
      active: true,
      trackId: camera.id,
    });
    expect(sentStates.at(-1)?.sources.screen).toMatchObject({
      active: true,
      trackId: screen.id,
    });

    const statesBeforeRequest = sentStates.length;
    const onSyncRequest = channel.onmessage as ((event: MessageEvent) => void) | null;
    onSyncRequest?.({
      data: JSON.stringify({ version: 2, request: 'video-state' }),
    } as MessageEvent);
    const statesAfterRequest = channel.send.mock.calls.filter(([value]) => {
      try {
        return Boolean((JSON.parse(String(value)) as { sources?: unknown }).sources);
      } catch {
        return false;
      }
    });
    expect(statesAfterRequest).toHaveLength(statesBeforeRequest + 1);
  });

  it('maps an already received remote video track by track id after a late state sync', () => {
    const onVideoTrack = vi.fn();
    const manager = new PeerManager(
      '286d39ef-61af-4aca-84b8-47f78b0f554a',
      [],
      new FakeStream([]) as unknown as MediaStream,
      vi.fn(),
      { onTrack: vi.fn(), onState: vi.fn(), onVideoTrack, onVideoState: vi.fn() },
    );
    manager.ensure('386d39ef-61af-4aca-84b8-47f78b0f554b');
    const connection = VideoPeerConnection.instances[0]!;
    const remoteScreen = track('video', 'late-remote-screen');
    const remoteStream = new FakeStream([remoteScreen]) as unknown as MediaStream;
    const onRemoteTrack = connection.ontrack as ((event: RTCTrackEvent) => void) | null;
    onRemoteTrack?.({
      track: remoteScreen,
      streams: [remoteStream],
      transceiver: { mid: null },
    } as unknown as RTCTrackEvent);

    const incomingChannel = new FakeDataChannel();
    const onDataChannel = connection.ondatachannel as ((event: RTCDataChannelEvent) => void) | null;
    onDataChannel?.({ channel: incomingChannel } as unknown as RTCDataChannelEvent);
    const onStateSync = incomingChannel.onmessage as ((event: MessageEvent) => void) | null;
    onStateSync?.({
      data: JSON.stringify({
        version: 2,
        sources: {
          camera: { active: false, mid: null, trackId: null },
          screen: { active: true, mid: null, trackId: remoteScreen.id },
        },
      }),
    } as MessageEvent);

    expect(onVideoTrack).toHaveBeenCalledWith(
      expect.any(String),
      'screen',
      remoteStream,
      remoteScreen,
    );
  });

  it('sends captured system audio in the same screen stream and reuses its sender', async () => {
    const manager = new PeerManager(
      '286d39ef-61af-4aca-84b8-47f78b0f554a',
      [],
      new FakeStream([]) as unknown as MediaStream,
      vi.fn(),
      { onTrack: vi.fn(), onState: vi.fn() },
    );
    manager.ensure('386d39ef-61af-4aca-84b8-47f78b0f554b');
    const screen = track('video', 'screen');
    const systemAudio = track('audio', 'system-audio');
    const screenStream = new FakeStream([screen, systemAudio]) as unknown as MediaStream;

    await manager.setVideoTrack(screen, 'screen', screenStream);
    const connection = VideoPeerConnection.instances[0]!;
    expect(connection.transceivers.map(({ sender }) => sender.track)).toEqual([
      screen,
      systemAudio,
    ]);
    expect(connection.transceivers[1]!.sender.setParameters).toHaveBeenCalledWith(
      expect.objectContaining({
        encodings: [expect.objectContaining({ maxBitrate: 160_000, priority: 'medium' })],
      }),
    );

    await manager.setVideoTrack(null, 'screen');
    expect(connection.transceivers[0]!.sender.track).toBeNull();
    expect(connection.transceivers[1]!.sender.track).toBeNull();

    const restartedScreen = track('video', 'screen-restarted');
    const restartedAudio = track('audio', 'system-audio-restarted');
    const restartedStream = new FakeStream([
      restartedScreen,
      restartedAudio,
    ]) as unknown as MediaStream;
    await manager.setVideoTrack(restartedScreen, 'screen', restartedStream);

    expect(connection.transceivers).toHaveLength(2);
    expect(connection.transceivers[0]!.sender.track).toBe(restartedScreen);
    expect(connection.transceivers[1]!.sender.track).toBe(restartedAudio);
    expect(connection.transceivers[0]!.sender.setStreams).toHaveBeenLastCalledWith(restartedStream);
    expect(connection.transceivers[1]!.sender.setStreams).toHaveBeenLastCalledWith(restartedStream);
  });

  it('keeps microphone replacement bound to the voice sender while screen audio is active', async () => {
    const voice = track('audio', 'voice');
    const manager = new PeerManager(
      '286d39ef-61af-4aca-84b8-47f78b0f554a',
      [],
      new FakeStream([voice]) as unknown as MediaStream,
      vi.fn(),
      { onTrack: vi.fn(), onState: vi.fn() },
    );
    manager.ensure('386d39ef-61af-4aca-84b8-47f78b0f554b');
    const connection = VideoPeerConnection.instances[0]!;
    const screen = track('video', 'screen');
    const systemAudio = track('audio', 'system-audio');
    await manager.setVideoTrack(
      screen,
      'screen',
      new FakeStream([screen, systemAudio]) as unknown as MediaStream,
    );
    const voiceSender = connection.senders[0]!;
    const screenAudioSender = connection.transceivers[1]!.sender;
    connection.senders.reverse();

    const replacement = track('audio', 'replacement-voice');
    await manager.replaceAudioTrack(replacement);

    expect(voiceSender.replaceTrack).toHaveBeenCalledWith(replacement);
    expect(screenAudioSender.replaceTrack).not.toHaveBeenCalledWith(replacement);
  });

  it('attaches a microphone after joining a room without initial permission', async () => {
    const manager = new PeerManager(
      '286d39ef-61af-4aca-84b8-47f78b0f554a',
      [],
      new FakeStream([]) as unknown as MediaStream,
      vi.fn(),
      { onTrack: vi.fn(), onState: vi.fn() },
    );
    manager.ensure('386d39ef-61af-4aca-84b8-47f78b0f554b');
    const connection = VideoPeerConnection.instances[0]!;
    const microphone = track('audio', 'late-microphone');
    const stream = new FakeStream([microphone]) as unknown as MediaStream;

    await manager.replaceAudioTrack(microphone, stream);

    expect(connection.senders).toHaveLength(1);
    expect(connection.senders[0]!.track).toBe(microphone);
  });

  it('identifies screen audio by its transceiver even before its stream contains video', () => {
    const voice = track('audio', 'voice');
    const onTrack = vi.fn();
    const onScreenAudioTrack = vi.fn();
    const manager = new PeerManager(
      '286d39ef-61af-4aca-84b8-47f78b0f554a',
      [],
      new FakeStream([voice]) as unknown as MediaStream,
      vi.fn(),
      { onTrack, onState: vi.fn(), onScreenAudioTrack },
    );
    manager.ensure('386d39ef-61af-4aca-84b8-47f78b0f554b');
    const connection = VideoPeerConnection.instances[0]!;
    const onRemoteTrack = connection.ontrack as ((event: RTCTrackEvent) => void) | null;
    const remoteVoice = track('audio', 'remote-voice');
    const remoteScreenAudio = track('audio', 'remote-system-audio');
    const voiceStream = new FakeStream([remoteVoice]) as unknown as MediaStream;
    const voiceReceiver = { track: remoteVoice };
    const incompleteScreenStream = new FakeStream([remoteScreenAudio]) as unknown as MediaStream;

    onRemoteTrack?.({
      track: remoteVoice,
      streams: [voiceStream],
      transceiver: { sender: connection.senders[0], receiver: voiceReceiver, mid: 'voice' },
    } as unknown as RTCTrackEvent);
    onRemoteTrack?.({
      track: remoteScreenAudio,
      streams: [incompleteScreenStream],
      transceiver: { sender: new FakeSender(null), mid: 'screen-audio' },
    } as unknown as RTCTrackEvent);

    expect(onTrack).toHaveBeenCalledOnce();
    expect(onTrack).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(MediaStream),
      voiceReceiver,
    );
    expect((onTrack.mock.calls[0]![1] as MediaStream).getAudioTracks()).toEqual([remoteVoice]);
    expect(onScreenAudioTrack).toHaveBeenCalledOnce();
    expect(onScreenAudioTrack).toHaveBeenCalledWith(expect.any(String), expect.any(MediaStream));
    expect((onScreenAudioTrack.mock.calls[0]![1] as MediaStream).getAudioTracks()).toEqual([
      remoteScreenAudio,
    ]);
  });

  it('does not replace the voice stream when remote screen audio arrives', () => {
    const onTrack = vi.fn();
    const onScreenAudioTrack = vi.fn();
    const manager = new PeerManager(
      '286d39ef-61af-4aca-84b8-47f78b0f554a',
      [],
      new FakeStream([]) as unknown as MediaStream,
      vi.fn(),
      { onTrack, onState: vi.fn(), onScreenAudioTrack },
    );
    manager.ensure('386d39ef-61af-4aca-84b8-47f78b0f554b');
    const connection = VideoPeerConnection.instances[0]!;
    const screen = track('video', 'remote-screen');
    const systemAudio = track('audio', 'remote-system-audio');
    const screenStream = new FakeStream([screen, systemAudio]) as unknown as MediaStream;

    const onRemoteTrack = connection.ontrack as ((event: RTCTrackEvent) => void) | null;
    onRemoteTrack?.({
      track: systemAudio,
      streams: [screenStream],
      transceiver: { mid: 'screen-audio' },
    } as unknown as RTCTrackEvent);

    expect(onTrack).not.toHaveBeenCalled();
    expect(onScreenAudioTrack).toHaveBeenCalledOnce();
    expect((onScreenAudioTrack.mock.calls[0]![1] as MediaStream).getAudioTracks()).toEqual([
      systemAudio,
    ]);
  });

  it('reports remote video tracks and validated camera/screen state metadata', () => {
    const onVideoTrack = vi.fn();
    const onVideoState = vi.fn();
    const manager = new PeerManager(
      '286d39ef-61af-4aca-84b8-47f78b0f554a',
      [],
      new FakeStream([]) as unknown as MediaStream,
      vi.fn(),
      { onTrack: vi.fn(), onState: vi.fn(), onVideoTrack, onVideoState },
    );
    manager.ensure('386d39ef-61af-4aca-84b8-47f78b0f554b');
    const connection = VideoPeerConnection.instances[0]!;
    const camera = track('video', 'remote-camera');
    const screen = track('video', 'remote-screen');
    const cameraStream = new FakeStream([camera]) as unknown as MediaStream;
    const screenStream = new FakeStream([screen]) as unknown as MediaStream;

    const onTrack = connection.ontrack as ((event: RTCTrackEvent) => void) | null;
    onTrack?.({
      track: camera,
      streams: [cameraStream],
      transceiver: { mid: 'remote-camera' },
    } as unknown as RTCTrackEvent);
    onTrack?.({
      track: screen,
      streams: [screenStream],
      transceiver: { mid: 'remote-screen' },
    } as unknown as RTCTrackEvent);
    const channel = new FakeDataChannel();
    const onDataChannel = connection.ondatachannel as ((event: RTCDataChannelEvent) => void) | null;
    onDataChannel?.({ channel } as unknown as RTCDataChannelEvent);
    const onMessage = channel.onmessage as ((event: MessageEvent) => void) | null;
    onMessage?.({
      data: JSON.stringify({
        version: 2,
        sources: {
          camera: { active: true, mid: 'remote-camera', trackId: 'remote-camera' },
          screen: { active: true, mid: 'remote-screen', trackId: 'remote-screen' },
        },
      }),
    } as MessageEvent);

    expect(onVideoTrack).toHaveBeenCalledWith(expect.any(String), 'camera', cameraStream, camera);
    expect(onVideoTrack).toHaveBeenCalledWith(expect.any(String), 'screen', screenStream, screen);
    expect(onVideoState).toHaveBeenCalledWith(expect.any(String), 'camera', true);
    expect(onVideoState).toHaveBeenCalledWith(expect.any(String), 'screen', true);
  });
});
