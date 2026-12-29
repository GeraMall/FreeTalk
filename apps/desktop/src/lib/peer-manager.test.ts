// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PeerManager } from './peer-manager';

class FakePeerConnection {
  static instances: FakePeerConnection[] = [];

  connectionState: RTCPeerConnectionState = 'new';
  iceConnectionState: RTCIceConnectionState = 'new';
  iceGatheringState: RTCIceGatheringState = 'new';
  signalingState: RTCSignalingState = 'stable';
  remoteDescription: RTCSessionDescription | null = null;
  localDescription: RTCSessionDescription | null = null;
  onconnectionstatechange: ((event: Event) => void) | null = null;
  onicecandidate: RTCPeerConnection['onicecandidate'] = null;
  onnegotiationneeded: RTCPeerConnection['onnegotiationneeded'] = null;
  ontrack: RTCPeerConnection['ontrack'] = null;
  oniceconnectionstatechange: RTCPeerConnection['oniceconnectionstatechange'] = null;
  onicegatheringstatechange: RTCPeerConnection['onicegatheringstatechange'] = null;
  onicecandidateerror: RTCPeerConnection['onicecandidateerror'] = null;
  stats = new Map<string, Record<string, unknown>>();
  restartIce = vi.fn();
  addIceCandidate = vi.fn(async () => undefined);
  setRemoteDescription = vi.fn(async (description: RTCSessionDescriptionInit) => {
    this.remoteDescription = description as RTCSessionDescription;
  });
  setLocalDescription = vi.fn(async () => {
    this.localDescription = { type: 'answer', sdp: 'answer-sdp' } as RTCSessionDescription;
  });
  setConfiguration = vi.fn((configuration: RTCConfiguration) => {
    this.configuration = configuration;
  });

  constructor(private configuration: RTCConfiguration) {
    FakePeerConnection.instances.push(this);
  }

  getConfiguration() {
    return this.configuration;
  }

  async getStats() {
    return this.stats as unknown as RTCStatsReport;
  }

  addTrack() {
    return {
      getParameters: () => ({ encodings: [] }),
      setParameters: () => Promise.resolve(),
    } as unknown as RTCRtpSender;
  }

  getTransceivers() {
    return [];
  }

  close() {
    this.connectionState = 'closed';
    this.signalingState = 'closed';
  }
}

function manager() {
  const stream = { getAudioTracks: () => [] } as unknown as MediaStream;
  return new PeerManager('286d39ef-61af-4aca-84b8-47f78b0f554a', [], stream, vi.fn(), {
    onTrack: vi.fn(),
    onState: vi.fn(),
  });
}

describe('PeerManager ICE recovery', () => {
  beforeEach(() => {
    FakePeerConnection.instances = [];
    vi.stubGlobal('RTCPeerConnection', FakePeerConnection);
    vi.stubGlobal('RTCRtpReceiver', { getCapabilities: () => ({ codecs: [] }) });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('restarts ICE when short-lived TURN credentials arrive after peer creation', () => {
    const peers = manager();
    peers.ensure('386d39ef-61af-4aca-84b8-47f78b0f554b');
    const connection = FakePeerConnection.instances[0]!;
    const iceServers: RTCIceServer[] = [
      {
        urls: 'turns:turn.example.test:443?transport=tcp',
        username: 'temporary-user',
        credential: 'temporary-password',
      },
    ];

    peers.updateIceServers(iceServers);

    expect(connection.setConfiguration).toHaveBeenCalledWith(
      expect.objectContaining({ iceServers }),
    );
    expect(connection.restartIce).toHaveBeenCalledOnce();
  });

  it('does not restart ICE for a repeated identical configuration', () => {
    const peers = manager();
    peers.ensure('386d39ef-61af-4aca-84b8-47f78b0f554b');
    const connection = FakePeerConnection.instances[0]!;

    peers.updateIceServers([]);

    expect(connection.setConfiguration).not.toHaveBeenCalled();
    expect(connection.restartIce).not.toHaveBeenCalled();
  });

  it('retries a stalled connection through TURN once, without starting a new peer', () => {
    vi.useFakeTimers();
    const peers = manager();
    peers.updateIceServers([{ urls: 'turns:turn.example.test:443?transport=tcp' }]);
    const id = '386d39ef-61af-4aca-84b8-47f78b0f554b';
    peers.ensure(id);
    const connection = FakePeerConnection.instances[0]!;
    connection.iceConnectionState = 'checking';
    connection.onicecandidate?.call(
      connection as unknown as RTCPeerConnection,
      {
        candidate: { type: 'relay', candidate: 'candidate:1 1 udp 1 192.0.2.1 30000 typ relay' },
      } as RTCPeerConnectionIceEvent,
    );
    connection.oniceconnectionstatechange?.call(
      connection as unknown as RTCPeerConnection,
      new Event('iceconnectionstatechange'),
    );
    vi.advanceTimersByTime(4000);
    expect(connection.getConfiguration().iceTransportPolicy).toBe('relay');
    connection.oniceconnectionstatechange?.call(
      connection as unknown as RTCPeerConnection,
      new Event('iceconnectionstatechange'),
    );
    vi.advanceTimersByTime(10000);
    expect(connection.restartIce).toHaveBeenCalledOnce();
    expect(FakePeerConnection.instances).toHaveLength(1);
    peers.remove(id);
  });

  it('limits automatic ICE restarts after a failed connection', () => {
    vi.useFakeTimers();
    const peers = manager();
    peers.ensure('386d39ef-61af-4aca-84b8-47f78b0f554b');
    const connection = FakePeerConnection.instances[0]!;
    connection.connectionState = 'failed';

    for (const delay of [1_000, 3_000, 7_000]) {
      connection.onconnectionstatechange?.(new Event('connectionstatechange'));
      vi.advanceTimersByTime(delay);
    }
    connection.onconnectionstatechange?.(new Event('connectionstatechange'));
    vi.advanceTimersByTime(30_000);

    expect(connection.restartIce).toHaveBeenCalledTimes(3);
  });

  it('replaces only the rejoining peer when its SDP session changes after video negotiation', async () => {
    const peers = manager();
    const id = '386d39ef-61af-4aca-84b8-47f78b0f554b';
    const other = '486d39ef-61af-4aca-84b8-47f78b0f554c';
    const unaffected = peers.ensure(other);
    const original = peers.ensure(id);
    const offer = (session: string, version: number, media: string[]) =>
      peers.handle({
        type: 'offer',
        from: id,
        description: {
          type: 'offer',
          sdp: [
            'v=0',
            `o=- ${session} ${version} IN IP4 127.0.0.1`,
            ...media.map((kind) => `m=${kind} 9 UDP/TLS/RTP/SAVPF 96`),
          ].join('\r\n'),
        },
      });
    // Distinguish large session IDs even if they round to the same JS number.
    await offer('8123456789012345670', 1, ['audio', 'application']);
    await offer('8123456789012345670', 2, ['audio', 'application', 'video']);
    expect(peers.ensure(id)).toBe(original);

    await offer('8123456789012345671', 1, ['audio', 'video', 'application']);
    const replacement = peers.ensure(id);
    expect(original.signalingState).toBe('closed');
    expect(replacement).not.toBe(original);
    expect(replacement.remoteDescription?.sdp).toContain('8123456789012345671');
    expect(replacement.localDescription?.type).toBe('answer');
    expect(peers.ensure(other)).toBe(unaffected);
    peers.closeAll();
  });

  it('queues an ICE candidate until the remote SDP is available', async () => {
    const peers = manager();
    const peerId = '386d39ef-61af-4aca-84b8-47f78b0f554b';
    const candidate = {
      candidate: 'candidate:1 1 udp 1 203.0.113.1 3478 typ relay',
      sdpMid: '0',
      sdpMLineIndex: 0,
    };

    await peers.handle({ type: 'ice-candidate', from: peerId, candidate });
    const connection = FakePeerConnection.instances[0]!;
    expect(connection.addIceCandidate).not.toHaveBeenCalled();

    await peers.handle({
      type: 'offer',
      from: peerId,
      description: { type: 'offer', sdp: 'offer-sdp' },
    });

    expect(connection.setRemoteDescription).toHaveBeenCalledOnce();
    expect(connection.addIceCandidate).toHaveBeenCalledWith(candidate);
    expect(connection.setRemoteDescription.mock.invocationCallOrder[0]).toBeLessThan(
      connection.addIceCandidate.mock.invocationCallOrder[0]!,
    );
  });

  it('ignores a late duplicate answer after the peer is already stable', async () => {
    const peers = manager();
    const peerId = '386d39ef-61af-4aca-84b8-47f78b0f554b';
    peers.ensure(peerId);
    const connection = FakePeerConnection.instances[0]!;
    connection.signalingState = 'stable';

    await expect(
      peers.handle({
        type: 'answer',
        from: peerId,
        description: { type: 'answer', sdp: 'late-answer-sdp' },
      }),
    ).resolves.toBeUndefined();

    expect(connection.setRemoteDescription).not.toHaveBeenCalled();
  });

  it.each([
    ['relay', 'turn'],
    ['srflx', 'direct'],
  ] as const)(
    'classifies only the selected %s candidate pair as %s',
    async (candidateType, expected) => {
      const peers = manager();
      const peerId = '386d39ef-61af-4aca-84b8-47f78b0f554b';
      peers.ensure(peerId);
      const connection = FakePeerConnection.instances[0]!;
      connection.connectionState = 'connected';
      connection.iceConnectionState = 'completed';
      connection.stats = new Map([
        ['transport', { id: 'transport', type: 'transport', selectedCandidatePairId: 'pair' }],
        [
          'pair',
          {
            id: 'pair',
            type: 'candidate-pair',
            state: 'succeeded',
            nominated: true,
            localCandidateId: 'local',
            remoteCandidateId: 'remote',
            bytesSent: 100,
            bytesReceived: 200,
          },
        ],
        ['local', { id: 'local', type: 'local-candidate', candidateType, protocol: 'udp' }],
        ['remote', { id: 'remote', type: 'remote-candidate', candidateType: 'host' }],
      ]);

      const [sample] = await peers.collectTelemetry();
      expect(sample).toMatchObject({
        peerId,
        connectionType: expected,
        localCandidateType: candidateType,
      });
    },
  );
});
