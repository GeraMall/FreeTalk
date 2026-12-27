// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RemoteAudio } from './remote-audio';
import { monitorRemoteSpeaking } from './audio-manager';

vi.mock('./audio-manager', () => ({ monitorRemoteSpeaking: vi.fn(() => vi.fn()) }));
vi.mock('./connection-diagnostics', () => ({ connectionDiagnostics: { record: vi.fn() } }));

class TestStream extends EventTarget {
  readonly track = new EventTarget();
  getAudioTracks() {
    return [this.track];
  }
}

describe('remote call audio playback recovery', () => {
  let remote: RemoteAudio;
  let play: ReturnType<typeof vi.spyOn>;
  let stream: MediaStream;
  const attach = () => remote.attach('peer', stream, 0.6, false, '');

  beforeEach(() => {
    vi.useFakeTimers();
    remote = new RemoteAudio();
    stream = new TestStream() as unknown as MediaStream;
    play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
  });
  afterEach(() => {
    remote.closeAll();
    vi.restoreAllMocks();
    vi.mocked(monitorRemoteSpeaking).mockClear();
    vi.useRealTimers();
    document.body.replaceChildren();
  });

  it.each(['iPhone', 'Macintosh'])(
    'uses system playback on %s and reads speaking from RTP',
    async (platform) => {
      vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(platform);
      if (platform === 'Macintosh') vi.stubGlobal('__TAURI_INTERNALS__', {});
      const onSpeaking = vi.fn();
      remote = new RemoteAudio(onSpeaking);
      const setSinkId = vi.fn();
      Object.defineProperty(HTMLMediaElement.prototype, 'setSinkId', {
        value: setSinkId,
        configurable: true,
      });
      try {
        const receiver = {
          getSynchronizationSources: () => [{ timestamp: performance.now(), audioLevel: 0.1 }],
        } as unknown as RTCRtpReceiver;
        await remote.attach('peer', stream, 1, false, 'saved-device', receiver);
        expect(setSinkId).not.toHaveBeenCalled();
        expect(monitorRemoteSpeaking).not.toHaveBeenCalled();
        expect(play).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(150);
        expect(onSpeaking).toHaveBeenCalledWith('peer', true);
        remote.setMasterVolume(0);
        expect(document.querySelector('audio')!.muted).toBe(true);
        remote.setMuted('peer', true);
        remote.setMasterVolume(1);
        expect(document.querySelector('audio')!.muted).toBe(true);
      } finally {
        Reflect.deleteProperty(HTMLMediaElement.prototype, 'setSinkId');
        vi.unstubAllGlobals();
      }
    },
  );

  it('keeps an inline live element in the document with the selected volume', async () => {
    await attach();
    const audio = document.querySelector('audio')!;
    expect(audio.srcObject).toBe(stream);
    expect(audio.hasAttribute('playsinline')).toBe(true);
    expect(audio.hidden).toBe(true);
    expect(audio.volume).toBeCloseTo(0.51);
    expect(audio.muted).toBe(false);
  });

  it('retries blocked autoplay synchronously on a touch, without timer polling', async () => {
    play.mockRejectedValueOnce(new DOMException('Gesture required', 'NotAllowedError'));
    await attach();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(play).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new Event('touchend'));
    expect(play).toHaveBeenCalledTimes(2);
    remote.setMuted('peer', true);
    window.dispatchEvent(new Event('pointerdown'));
    expect(document.querySelector('audio')!.muted).toBe(true);
  });

  it('recovers when returning to the page or receiving an unmuted track', async () => {
    await attach();
    window.dispatchEvent(new Event('pageshow'));
    document.dispatchEvent(new Event('visibilitychange'));
    (stream as unknown as TestStream).track.dispatchEvent(new Event('unmute'));
    expect(play).toHaveBeenCalledTimes(4);
  });

  it('does not wait for pending WebKit playback before completing track attachment', async () => {
    play.mockReturnValue(new Promise<void>(() => undefined));
    await attach();
    expect(document.querySelector('audio')!.srcObject).toBe(stream);
  });

  it('removes playback and recovery handlers on leave, and works on the next call', async () => {
    await attach();
    const audio = document.querySelector('audio')!;
    audio.dispatchEvent(new Event('pause'));
    remote.closeAll();
    window.dispatchEvent(new Event('touchend'));
    (stream as unknown as TestStream).track.dispatchEvent(new Event('unmute'));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(play).toHaveBeenCalledTimes(1);
    expect(document.querySelector('audio')).toBeNull();
    expect(audio.srcObject).toBeNull();
    await attach();
    window.dispatchEvent(new Event('touchend'));
    expect(play).toHaveBeenCalledTimes(3);
  });

  it('ignores a late playback rejection from a removed peer', async () => {
    let reject!: (error: Error) => void;
    play.mockReturnValueOnce(
      new Promise<void>((_, fail) => {
        reject = fail;
      }),
    );
    await attach();
    remote.remove('peer');
    reject(new Error('Stopped'));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(play).toHaveBeenCalledTimes(1);
  });

  it('does not resume audio or monitoring after leaving while output selection is pending', async () => {
    let release!: () => void;
    const selected = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sink = vi.fn(() => selected);
    Object.defineProperty(HTMLMediaElement.prototype, 'setSinkId', {
      value: sink,
      configurable: true,
    });
    remote = new RemoteAudio(vi.fn());
    try {
      const attaching = remote.attach('peer', stream, 1, false, 'speakers');
      remote.closeAll();
      release();
      await attaching;
      expect(play).not.toHaveBeenCalled();
      expect(monitorRemoteSpeaking).not.toHaveBeenCalled();
      expect(document.querySelector('audio')).toBeNull();
    } finally {
      Reflect.deleteProperty(HTMLMediaElement.prototype, 'setSinkId');
    }
  });

  it('stops monitoring on leave and does not recreate it after pending playback resolves', async () => {
    let release!: () => void;
    play.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    remote = new RemoteAudio(vi.fn());
    await attach();
    const stop = vi.mocked(monitorRemoteSpeaking).mock.results[0].value;
    remote.closeAll();
    release();
    await Promise.resolve();
    expect(monitorRemoteSpeaking).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(document.querySelector('audio')).toBeNull();
  });
});
