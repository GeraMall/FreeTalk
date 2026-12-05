import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { limitScreenQuality } from './subscription-state';
import { selectNativeScreen, type NativeScreenSource } from './native-screen-picker';
export { cancelNativeScreenSelection } from './native-screen-picker';
import { screenEncodingProfile, type VideoPreferences, type ScreenQuality } from './video-quality';
import { connectionDiagnostics } from './connection-diagnostics';

export const NATIVE_SCREEN_CHANNEL = 'trlka-native-screen-v1';
type Signal =
  | { kind: 'offer' | 'answer'; sdp: string }
  | { kind: 'ice'; candidate: RTCIceCandidateInit }
  | { kind: 'stop' }
  | { kind: 'restart' }
  | { kind: 'ready' };
interface IceEvent {
  sessionId: string;
  peerId: string;
  candidate: string;
  mid: string;
  mline: number;
}
interface LifecycleEvent {
  sessionId: string;
  reason: string;
}
export interface NativeScreenCapture {
  includeAudio: boolean;
  quality?: ScreenQuality;
  stream: MediaStream;
  stop(): Promise<void>;
}
let active: NativeScreenSession | undefined;

export function usesNativeWindowsCapture() {
  return '__TAURI_INTERNALS__' in window && /Windows/i.test(navigator.userAgent);
}
export function isNativeScreenTrack(track: MediaStreamTrack | null | undefined) {
  return Boolean(track && active?.stream.getVideoTracks().includes(track));
}

export async function startNativeWindowsScreen(
  preferences: VideoPreferences,
  audio: boolean,
  notice: (message: string) => void,
): Promise<NativeScreenCapture> {
  await active?.stop();
  const sources = await invoke<NativeScreenSource[]>('windows_screen_sources');
  const source = await selectNativeScreen(sources, audio, preferences);
  const quality = limitScreenQuality({ ...preferences, ...source.quality });
  const session = new NativeScreenSession(notice);
  try {
    await session.start(source, quality, source.includeAudio);
    active = session;
    return {
      includeAudio: source.includeAudio,
      quality,
      stream: session.stream,
      stop: () => session.stop(),
    };
  } catch (error) {
    await session.stop();
    throw error;
  }
}

function iceServersForNative(servers: RTCIceServer[]) {
  return servers.map((server) => ({
    urls: typeof server.urls === 'string' ? [server.urls] : server.urls,
    username: server.username,
    credential: typeof server.credential === 'string' ? server.credential : undefined,
  }));
}

class NativeScreenSession {
  servers: RTCIceServer[] = [];
  id = '';
  stream = new MediaStream();
  private disposed = false;
  private unlisten: (() => void)[] = [];
  private iceHandlers = new Map<string, (candidate: RTCIceCandidateInit) => void>();
  private peerQueues = new Map<string, Promise<void>>();
  private preview?: ScreenReceiver;
  private closers = new Set<() => void>();
  private statsTimer?: ReturnType<typeof setInterval>;
  private statsPending = false;
  private previousCapture?: { elapsedMs: number; frames: number };
  constructor(private readonly notice: (message: string) => void) {}

  async start(source: NativeScreenSource, preferences: VideoPreferences, audio: boolean) {
    this.unlisten.push(
      await listen<IceEvent>('windows-screen-ice', ({ payload }) => {
        if (payload.sessionId === this.id)
          this.iceHandlers.get(payload.peerId)?.({
            candidate: payload.candidate,
            sdpMid: payload.mid,
            sdpMLineIndex: payload.mline,
          });
      }),
    );
    this.unlisten.push(
      await listen<LifecycleEvent>('windows-screen-ended', ({ payload }) => {
        if (payload.sessionId !== this.id) return;
        this.notice(payload.reason);
        const track = this.stream.getVideoTracks()[0];
        // stop() does not fire ended, so explicitly notify VideoManager first.
        track?.dispatchEvent(new Event('ended'));
        void this.stop();
      }),
    );
    this.unlisten.push(
      await listen<LifecycleEvent>('windows-screen-audio-error', ({ payload }) => {
        if (payload.sessionId === this.id) {
          for (const track of this.stream.getAudioTracks()) {
            this.stream.removeTrack(track);
            track.stop();
            this.stream.dispatchEvent(new Event('removetrack'));
          }
          this.notice('Экран передаётся, но Windows не запустила звук. ' + payload.reason);
        }
      }),
    );
    const sizes = { '720p': [1280, 720], '1080p': [1920, 1080], '1440p': [2560, 1440] } as const;
    const [width, height] = sizes[preferences.screenResolution];
    this.id = await invoke<string>('windows_screen_start', {
      options: {
        sourceId: source.id,
        kind: source.kind,
        fps: preferences.screenFrameRate,
        width,
        height,
        bitrate: screenEncodingProfile(preferences).maxBitrate,
        audio,
      },
    });
    let readyResolve!: () => void;
    const ready = new Promise<void>((resolve) => {
      readyResolve = resolve;
    });
    this.preview = new ScreenReceiver(
      [],
      async (message) => {
        await this.acceptSignal('preview', message);
      },
      (stream, track) => {
        this.stream = stream;
        if (track.kind === 'video') readyResolve();
      },
      () => {
        this.notice('Локальный видеопоток демонстрации прерван. Запустите демонстрацию повторно.');
        this.stream.getVideoTracks()[0]?.dispatchEvent(new Event('ended'));
        void this.stop();
      },
    );
    this.iceHandlers.set('preview', (candidate) => {
      void this.preview?.receive({ kind: 'ice', candidate }).catch(() => undefined);
    });
    const sdp = await invoke<string>('windows_screen_offer', {
      sessionId: this.id,
      peerId: 'preview',
      iceServers: [],
    });
    await this.preview.receive({ kind: 'offer', sdp });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        ready,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('Нативная демонстрация не вернула видеопоток')),
            12_000,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    if (this.disposed) throw new Error('Демонстрация остановлена');
    connectionDiagnostics.record('native-screen:started', undefined, {
      kind: source.kind,
      requestedFps: preferences.screenFrameRate,
      width,
      height,
      audio,
    });
    this.statsTimer = setInterval(() => void this.pollStats(), 2_000);
  }

  private async pollStats() {
    if (this.disposed || this.statsPending) return;
    this.statsPending = true;
    try {
      const snapshot = await invoke<{
        capture: { elapsedMs: number; frames: number; processingMs: number; requestedFps: number };
        senders: Array<Record<string, string | number | boolean | null>>;
        routes: Array<Record<string, string | number | boolean | null>>;
      }>('windows_screen_stats', { sessionId: this.id });
      if (this.disposed) return;
      const previous = this.previousCapture;
      const elapsed = snapshot.capture.elapsedMs - (previous?.elapsedMs ?? 0);
      const fps =
        elapsed > 0 ? ((snapshot.capture.frames - (previous?.frames ?? 0)) * 1000) / elapsed : 0;
      connectionDiagnostics.record('native-screen:capture-sample', undefined, {
        ...snapshot.capture,
        fps,
      });
      this.previousCapture = snapshot.capture;
      for (const sender of snapshot.senders)
        connectionDiagnostics.record('native-screen:sender-sample', undefined, sender);
      for (const route of snapshot.routes)
        connectionDiagnostics.record('native-screen:route-sample', undefined, route);
    } catch {
      /* capture may have ended while the stats request was in flight */
    } finally {
      this.statsPending = false;
    }
  }

  async addIce(peerId: string, candidate: RTCIceCandidateInit) {
    await invoke('windows_screen_ice', {
      sessionId: this.id,
      peerId,
      candidate: candidate.candidate || '',
      mid: candidate.sdpMid || '0',
      mline: candidate.sdpMLineIndex || 0,
    });
  }

  private acceptSignal(peerId: string, message: Signal) {
    const operation = (this.peerQueues.get(peerId) || Promise.resolve()).then(async () => {
      if (this.disposed) return;
      if (peerId === 'preview' && message.kind === 'restart')
        throw new Error('Local preview interrupted');
      if (message.kind === 'answer')
        await invoke('windows_screen_answer', { sessionId: this.id, peerId, sdp: message.sdp });
      else if (message.kind === 'ice') await this.addIce(peerId, message.candidate);
    });
    this.peerQueues.set(
      peerId,
      operation.catch(() => undefined),
    );
    return operation;
  }

  attach(
    peerId: string,
    channel: RTCDataChannel,
    servers: RTCIceServer[],
    onUnsupported: () => void,
  ) {
    this.servers = servers;
    let closed = false;
    let offered = false;
    let starting = false;
    let restarts = 0;
    let negotiation = Promise.resolve();
    let compatibilityTimer: ReturnType<typeof setTimeout> | undefined;
    const pending: RTCIceCandidateInit[] = [];
    const key = `peer-${peerId}`;
    const send = (message: Signal) => {
      if (!closed && channel.readyState === 'open') channel.send(JSON.stringify(message));
    };
    this.iceHandlers.set(key, (candidate) => {
      if (offered) send({ kind: 'ice', candidate });
      else pending.push(candidate);
    });
    const close = () => {
      if (closed) return;
      send({ kind: 'stop' });
      closed = true;
      clearTimeout(compatibilityTimer);
      this.iceHandlers.delete(key);
      this.closers.delete(close);
      channel.close();
      void invoke('windows_screen_close_peer', { sessionId: this.id, peerId: key }).catch(
        () => undefined,
      );
    };
    const fallback = () => {
      if (closed || this.disposed) return;
      close();
      void invoke('windows_screen_require_compatibility', { sessionId: this.id })
        .catch(() => undefined)
        .then(() => {
          if (!this.disposed) onUnsupported();
        });
    };
    this.closers.add(close);
    channel.onmessage = ({ data }) => {
      const message = parseSignal(data);
      if (!message || closed) return;
      negotiation = negotiation
        .then(async () => {
          if (closed) return;
          if (message.kind === 'ready' && !starting) {
            clearTimeout(compatibilityTimer);
            starting = true;
            {
              const sdp = await invoke<string>('windows_screen_offer', {
                sessionId: this.id,
                peerId: key,
                iceServers: iceServersForNative(servers),
              });
              if (closed) return;
              send({ kind: 'offer', sdp });
              offered = true;
              pending.splice(0).forEach((candidate) => send({ kind: 'ice', candidate }));
            }
          } else if (message.kind === 'restart' && starting && restarts < 3) {
            restarts += 1;
            offered = false;
            const sdp = await invoke<string>('windows_screen_restart_peer', {
              sessionId: this.id,
              peerId: key,
              iceServers: iceServersForNative(this.servers),
            });
            send({ kind: 'offer', sdp });
            offered = true;
            pending.splice(0).forEach((candidate) => send({ kind: 'ice', candidate }));
          } else if (message.kind === 'answer') {
            await this.acceptSignal(key, message);
          } else if (message.kind === 'ice') {
            await this.acceptSignal(key, message);
          }
        })
        .catch((error) => {
          this.notice('Не удалось восстановить демонстрацию: ' + String(error));
          close();
        });
    };
    channel.onopen = () => {
      compatibilityTimer = setTimeout(() => {
        if (!starting) fallback();
      }, 2_500);
    };
    if (channel.readyState === 'open') channel.onopen(new Event('open'));
    channel.onclose = fallback;
    return close;
  }

  async stop() {
    if (this.disposed) return;
    this.disposed = true;
    clearInterval(this.statsTimer);
    if (active === this) active = undefined;
    for (const close of [...this.closers]) close();
    this.preview?.close();
    this.stream.getTracks().forEach((track) => track.stop());
    this.unlisten.splice(0).forEach((unlisten) => unlisten());
    if (this.id) await invoke('windows_screen_stop', { sessionId: this.id }).catch(() => undefined);
  }
}

export function attachNativeScreenSender(
  peerId: string,
  channel: RTCDataChannel,
  servers: RTCIceServer[],
  onUnsupported: () => void,
) {
  return active?.attach(peerId, channel, servers, onUnsupported) ?? (() => channel.close());
}

export function updateNativeScreenIceServers(servers: RTCIceServer[]) {
  if (active) active.servers = servers;
}

export function receiveNativeScreen(
  channel: RTCDataChannel,
  servers: RTCIceServer[],
  onTrack: (stream: MediaStream, track: MediaStreamTrack) => void,
  onStop: () => void,
) {
  const receiver = new ScreenReceiver(
    servers,
    async (message) => {
      if (channel.readyState === 'open') channel.send(JSON.stringify(message));
    },
    onTrack,
    () => close(),
    usesNativeWindowsCapture(),
  );
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    receiver.close();
    channel.close();
    onStop();
  };
  channel.onmessage = ({ data }) => {
    const message = parseSignal(data);
    if (!message) return;
    if (message.kind === 'stop') close();
    else void receiver.receive(message).catch(close);
  };
  channel.onopen = () => channel.send(JSON.stringify({ kind: 'ready' }));
  channel.onclose = close;
  if (channel.readyState === 'open') channel.onopen(new Event('open'));
  return close;
}

interface InboundScreenReport extends RTCStats {
  kind?: string;
  mediaType?: string;
  frameWidth?: number;
  frameHeight?: number;
  framesDecoded?: number;
  lastPacketReceivedTimestamp?: number;
}

interface DecodedScreenSample {
  id: string;
  timestamp: number;
  frames: number;
  width: number;
  height: number;
  lastPacketAt: number;
}

export class ScreenReceiver {
  private readonly connection: RTCPeerConnection;
  private readonly pending: RTCIceCandidateInit[] = [];
  private queue = Promise.resolve();
  private stream = new MediaStream();
  private restartTimer: ReturnType<typeof setTimeout> | undefined;
  private restarts = 0;
  private statsTimer?: ReturnType<typeof setInterval>;
  private statsPending = false;
  private videoReceiver?: RTCRtpReceiver;
  private previousDecoded?: DecodedScreenSample;
  constructor(
    servers: RTCIceServer[],
    private readonly send: (message: Signal) => Promise<void>,
    onTrack: (stream: MediaStream, track: MediaStreamTrack) => void,
    private readonly onFailure: () => void = () => undefined,
    sampleVideo = false,
  ) {
    this.connection = new RTCPeerConnection({ iceServers: servers, bundlePolicy: 'max-bundle' });
    this.connection.onicecandidate = ({ candidate }) => {
      if (candidate)
        void send({ kind: 'ice', candidate: candidate.toJSON() }).catch(() => undefined);
    };
    this.connection.ontrack = ({ track, receiver }) => {
      this.stream.addTrack(track);
      if (
        sampleVideo &&
        track.kind === 'video' &&
        this.connection.signalingState !== 'closed' &&
        this.videoReceiver !== receiver
      ) {
        this.videoReceiver = receiver;
        this.previousDecoded = undefined;
        this.statsTimer ??= setInterval(() => void this.pollDecodedVideo(), 2_000);
      }
      onTrack(this.stream, track);
    };
    this.connection.onconnectionstatechange = () => {
      const state = this.connection.connectionState;
      clearTimeout(this.restartTimer);
      if (state === 'disconnected' || state === 'failed')
        this.scheduleRestart(state === 'failed' ? 500 : 3_000);
    };
  }
  private async pollDecodedVideo() {
    const receiver = this.videoReceiver;
    const track = receiver?.track;
    if (!receiver || track?.readyState === 'ended') {
      this.stopVideoStats();
      return;
    }
    if (this.statsPending) return;
    this.statsPending = true;
    try {
      const reports = await receiver.getStats();
      if (receiver !== this.videoReceiver || receiver.track.readyState === 'ended') return;
      let selected: DecodedScreenSample | undefined;
      for (const report of reports.values() as Iterable<InboundScreenReport>) {
        if (report.type !== 'inbound-rtp' || (report.kind ?? report.mediaType) !== 'video')
          continue;
        const { framesDecoded, frameWidth, frameHeight, timestamp } = report;
        if (
          framesDecoded === undefined ||
          !Number.isSafeInteger(framesDecoded) ||
          framesDecoded < 1 ||
          !frameWidth ||
          !frameHeight ||
          !Number.isSafeInteger(frameWidth) ||
          !Number.isSafeInteger(frameHeight) ||
          frameWidth < 1 ||
          frameHeight < 1 ||
          !Number.isFinite(timestamp)
        )
          continue;
        const lastPacketAt = report.lastPacketReceivedTimestamp ?? -Infinity;
        if (!selected || lastPacketAt > selected.lastPacketAt)
          selected = {
            id: report.id,
            timestamp,
            frames: framesDecoded,
            width: frameWidth,
            height: frameHeight,
            lastPacketAt,
          };
      }
      if (!selected) {
        this.previousDecoded = undefined;
        return;
      }
      const { id, timestamp, frames, width, height } = selected;
      const previous = this.previousDecoded;
      const elapsed = timestamp - (previous?.timestamp ?? timestamp);
      const fps =
        previous?.id === id && elapsed > 0 && frames >= previous.frames
          ? Math.round(((frames - previous.frames) * 10_000) / elapsed) / 10
          : null;
      this.previousDecoded = selected;
      connectionDiagnostics.record('native-screen:receiver-sample', undefined, {
        width,
        height,
        framesDecoded: frames,
        fps,
      });
    } catch {
      // Diagnostics must not affect the active share if the browser rejects a sample.
    } finally {
      this.statsPending = false;
    }
  }
  private stopVideoStats() {
    clearInterval(this.statsTimer);
    this.statsTimer = undefined;
    this.videoReceiver = undefined;
    this.previousDecoded = undefined;
  }
  private scheduleRestart(delay: number) {
    this.restartTimer = setTimeout(() => {
      if (
        this.connection.connectionState === 'connected' ||
        this.connection.signalingState === 'closed'
      )
        return;
      if (this.restarts >= 3) {
        this.onFailure();
        return;
      }
      this.restarts += 1;
      void this.send({ kind: 'restart' }).catch(() => this.onFailure());
      this.scheduleRestart(8_000);
    }, delay);
  }
  receive(message: Signal): Promise<void> {
    const operation = this.queue.then(async () => {
      if (this.connection.signalingState === 'closed') return;
      if (message.kind === 'offer') {
        await this.connection.setRemoteDescription({ type: 'offer', sdp: message.sdp });
        for (const candidate of this.pending.splice(0))
          await this.connection.addIceCandidate(candidate);
        const answer = await this.connection.createAnswer();
        await this.connection.setLocalDescription(answer);
        await this.send({ kind: 'answer', sdp: answer.sdp! });
      } else if (message.kind === 'ice') {
        if (this.connection.remoteDescription)
          await this.connection.addIceCandidate(message.candidate);
        else if (this.pending.length < 128) this.pending.push(message.candidate);
      }
    });
    this.queue = operation.catch(() => undefined);
    return operation;
  }
  close() {
    clearTimeout(this.restartTimer);
    this.stopVideoStats();
    this.connection.close();
    this.stream.getTracks().forEach((track) => track.stop());
  }
}

export function parseSignal(raw: unknown): Signal | null {
  if (typeof raw !== 'string' || raw.length > 128_000) return null;
  try {
    const value = JSON.parse(raw);
    if (value?.kind === 'ready' || value?.kind === 'stop' || value?.kind === 'restart')
      return { kind: value.kind };
    if ((value?.kind === 'offer' || value?.kind === 'answer') && typeof value.sdp === 'string')
      return value;
    if (
      value?.kind === 'ice' &&
      typeof value.candidate?.candidate === 'string' &&
      value.candidate.candidate.length < 8192
    )
      return value;
  } catch {
    /* Ignore malformed messages from a remote participant. */
  }
  return null;
}
