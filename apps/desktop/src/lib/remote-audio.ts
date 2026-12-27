import { monitorRemoteSpeaking } from './audio-manager';
import { connectionDiagnostics } from './connection-diagnostics';
import { usesMacDesktop } from './window-chrome';

function usesSystemCallAudio() {
  return (
    usesMacDesktop() ||
    (!('__TAURI_INTERNALS__' in window) &&
      (/iPhone|iPad|iPod/i.test(navigator.userAgent) ||
        (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)))
  );
}

type AudioSessionNavigator = Navigator & {
  audioSession?: {
    type: 'auto' | 'playback' | 'transient' | 'transient-solo' | 'ambient' | 'play-and-record';
  };
};

function setConferenceAudioSession(active: boolean) {
  if (usesSystemCallAudio()) return;
  const audioSession = (navigator as AudioSessionNavigator).audioSession;
  if (!audioSession) return;
  try {
    // Safari controls the physical iPhone route itself, but explicitly marking
    // the session prevents it from drifting into a low-volume ambient mode.
    audioSession.type = active ? 'play-and-record' : 'auto';
  } catch {
    // Older WebKit builds expose a read-only/partial implementation.
  }
}

export class RemoteAudio {
  private readonly elements = new Map<string, HTMLAudioElement>();
  private readonly monitors = new Map<string, () => void>();
  private readonly peerVolumes = new Map<string, number>();
  private readonly mutedPeers = new Set<string>();
  private readonly recoveryTimers = new Map<string, number>();
  private readonly blockedPeers = new Set<string>();
  private readonly trackListeners = new Map<string, () => void>();
  private stopRecoveryListeners?: () => void;
  private masterVolume = 0.85;
  private ducking = 1;

  constructor(private readonly onSpeaking?: (peerId: string, speaking: boolean) => void) {}

  async attach(
    peerId: string,
    stream: MediaStream,
    volume: number,
    muted: boolean,
    outputDeviceId: string,
    receiver?: RTCRtpReceiver,
  ) {
    setConferenceAudioSession(true);
    let audio = this.elements.get(peerId);
    if (!audio) {
      audio = new Audio();
      audio.autoplay = true;
      audio.setAttribute('playsinline', '');
      // Keep live media attached to the document for WebKit's media lifecycle.
      audio.hidden = true;
      document.body.append(audio);
      audio.addEventListener('pause', () => this.scheduleRecovery(peerId, audio!));
      audio.addEventListener('stalled', () => this.scheduleRecovery(peerId, audio!));
      this.elements.set(peerId, audio);
      this.listenForRecovery();
    }
    if (audio.srcObject !== stream) audio.srcObject = stream;
    this.trackListeners.get(peerId)?.();
    const recover = () => this.resume(peerId, audio!);
    const tracks = stream.getAudioTracks();
    tracks.forEach((track) => track.addEventListener('unmute', recover));
    stream.addEventListener('addtrack', recover);
    this.trackListeners.set(peerId, () => {
      tracks.forEach((track) => track.removeEventListener('unmute', recover));
      stream.removeEventListener('addtrack', recover);
    });
    this.peerVolumes.set(peerId, volume);
    if (muted) this.mutedPeers.add(peerId);
    else this.mutedPeers.delete(peerId);
    this.applyVolume(peerId, audio);
    await this.setSink(audio, outputDeviceId);
    if (this.elements.get(peerId) !== audio || audio.srcObject !== stream) return;
    this.resume(peerId, audio);
    if (this.elements.get(peerId) !== audio || audio.srcObject !== stream) return;
    if (this.onSpeaking) {
      this.monitors.get(peerId)?.();
      const onSpeaking = (speaking: boolean) => this.onSpeaking?.(peerId, speaking);
      if (!usesSystemCallAudio()) {
        this.monitors.set(peerId, monitorRemoteSpeaking(stream, onSpeaking));
      } else if (receiver?.getSynchronizationSources) {
        // On WebKit, read the receiver's RTP audio level without opening another
        // Web Audio graph on the same track that Safari is playing.
        let previous = false;
        const timer = window.setInterval(() => {
          const now = performance.now();
          const speaking = receiver
            .getSynchronizationSources()
            .some((source) => now - source.timestamp < 350 && (source.audioLevel ?? 0) > 0.035);
          if (speaking !== previous) onSpeaking(speaking);
          previous = speaking;
        }, 150);
        this.monitors.set(peerId, () => {
          window.clearInterval(timer);
          if (previous) onSpeaking(false);
        });
      }
    }
  }

  setVolume(peerId: string, volume: number) {
    this.peerVolumes.set(peerId, volume);
    const audio = this.elements.get(peerId);
    if (audio) this.applyVolume(peerId, audio);
  }
  setMasterVolume(volume: number) {
    this.masterVolume = volume;
    this.refreshVolumes();
  }
  setDucking(active: boolean, level: number) {
    this.ducking = active ? level : 1;
    this.refreshVolumes();
  }
  setMuted(peerId: string, muted: boolean) {
    if (muted) this.mutedPeers.add(peerId);
    else this.mutedPeers.delete(peerId);
    const audio = this.elements.get(peerId);
    if (audio) this.applyVolume(peerId, audio);
  }
  async setOutput(deviceId: string) {
    await Promise.all([...this.elements.values()].map((audio) => this.setSink(audio, deviceId)));
  }
  supportsOutputSelection() {
    return !usesSystemCallAudio() && 'setSinkId' in HTMLMediaElement.prototype;
  }

  getRecordingStreams() {
    return [...this.elements.values()].flatMap((audio) => {
      if (audio.muted || !(audio.srcObject instanceof MediaStream)) return [];
      return audio.srcObject.getAudioTracks().some((track) => track.readyState === 'live')
        ? [audio.srcObject]
        : [];
    });
  }

  remove(peerId: string) {
    const recoveryTimer = this.recoveryTimers.get(peerId);
    if (recoveryTimer) window.clearTimeout(recoveryTimer);
    this.recoveryTimers.delete(peerId);
    this.monitors.get(peerId)?.();
    this.monitors.delete(peerId);
    this.trackListeners.get(peerId)?.();
    this.trackListeners.delete(peerId);
    this.blockedPeers.delete(peerId);
    const audio = this.elements.get(peerId);
    this.elements.delete(peerId);
    if (audio) {
      audio.srcObject = null;
      audio.pause();
      audio.remove();
    }
    this.peerVolumes.delete(peerId);
    this.mutedPeers.delete(peerId);
    if (!this.elements.size) {
      this.stopRecoveryListeners?.();
      this.stopRecoveryListeners = undefined;
    }
  }
  closeAll() {
    for (const peerId of [...this.elements.keys()]) this.remove(peerId);
    setConferenceAudioSession(false);
  }

  private async setSink(audio: HTMLAudioElement, deviceId: string) {
    if (!usesSystemCallAudio() && deviceId && 'setSinkId' in audio)
      await (audio as HTMLAudioElement & { setSinkId(id: string): Promise<void> })
        .setSinkId(deviceId)
        .catch(() => undefined);
  }

  private refreshVolumes() {
    for (const [peerId, audio] of this.elements) this.applyVolume(peerId, audio);
  }

  private applyVolume(peerId: string, audio: HTMLAudioElement) {
    audio.volume = Math.min(
      1,
      (this.peerVolumes.get(peerId) ?? 1) * this.masterVolume * this.ducking,
    );
    audio.muted =
      this.mutedPeers.has(peerId) || this.masterVolume === 0 || this.peerVolumes.get(peerId) === 0;
  }

  recordPlaybackState() {
    for (const [peerId, audio] of this.elements) {
      const stream = audio.srcObject;
      const track = stream instanceof MediaStream ? stream.getAudioTracks()[0] : undefined;
      connectionDiagnostics.record('remote-audio-playback:state', peerId, {
        paused: audio.paused,
        blocked: this.blockedPeers.has(peerId),
        muted: audio.muted,
        readyState: audio.readyState,
        trackState: track?.readyState ?? 'missing',
        trackMuted: track?.muted ?? false,
        systemCallAudio: usesSystemCallAudio(),
      });
    }
  }

  private scheduleRecovery(peerId: string, audio: HTMLAudioElement) {
    if (
      this.elements.get(peerId) !== audio ||
      !audio.srcObject ||
      this.blockedPeers.has(peerId) ||
      this.recoveryTimers.has(peerId)
    )
      return;
    this.recoveryTimers.set(
      peerId,
      window.setTimeout(() => {
        this.recoveryTimers.delete(peerId);
        if (this.elements.get(peerId) !== audio || !audio.srcObject || !audio.paused) return;
        connectionDiagnostics.record('remote-audio-playback:resume', peerId);
        this.resume(peerId, audio);
      }, 500),
    );
  }

  private resume(peerId: string, audio: HTMLAudioElement) {
    if (this.elements.get(peerId) !== audio || !audio.srcObject) return;
    const stream = audio.srcObject;
    // Call play synchronously inside the gesture handler. Awaiting a sink switch
    // or a timer first loses Safari's user activation and leaves calls silent.
    void audio
      .play()
      .then(() => {
        if (this.elements.get(peerId) !== audio || audio.srcObject !== stream) return;
        this.blockedPeers.delete(peerId);
      })
      .catch((error: unknown) => {
        if (this.elements.get(peerId) !== audio || audio.srcObject !== stream) return;
        const name =
          error instanceof Error || error instanceof DOMException ? error.name : 'unknown';
        connectionDiagnostics.record('remote-audio-playback:blocked', peerId, { name });
        if (name === 'NotAllowedError') {
          // A timer cannot grant autoplay permission. Wait for a real gesture.
          this.blockedPeers.add(peerId);
        } else {
          this.scheduleRecovery(peerId, audio);
        }
      });
  }

  private listenForRecovery() {
    if (this.stopRecoveryListeners) return;
    const resume = () => {
      if (document.visibilityState === 'hidden') return;
      setConferenceAudioSession(true);
      for (const [peerId, audio] of this.elements) {
        if (audio.paused || this.blockedPeers.has(peerId)) this.resume(peerId, audio);
      }
    };
    const gestures = ['pointerdown', 'touchend', 'keydown'] as const;
    const lifecycle = ['focus', 'pageshow'] as const;
    gestures.forEach((event) => window.addEventListener(event, resume, true));
    lifecycle.forEach((event) => window.addEventListener(event, resume));
    document.addEventListener('visibilitychange', resume);
    this.stopRecoveryListeners = () => {
      gestures.forEach((event) => window.removeEventListener(event, resume, true));
      lifecycle.forEach((event) => window.removeEventListener(event, resume));
      document.removeEventListener('visibilitychange', resume);
    };
  }
}
