// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { INCOMING_CALL_RINGTONE_URL, IncomingCallRingtone } from './incoming-call-ringtone';

function audioHarness() {
  return {
    preload: '',
    loop: false,
    volume: 0,
    currentTime: 12,
    play: vi.fn().mockResolvedValue(undefined),
    pause: vi.fn(),
    setSinkId: vi.fn().mockResolvedValue(undefined),
  };
}

describe('incoming call ringtone', () => {
  it('uses the bundled custom ringtone', () => {
    expect(new URL(INCOMING_CALL_RINGTONE_URL, 'https://trlka.com/app/').pathname).toBe(
      '/app/sounds/incoming-call.wav',
    );
    expect(new URL(INCOMING_CALL_RINGTONE_URL, 'https://tauri.localhost/').pathname).toBe(
      '/sounds/incoming-call.wav',
    );
  });

  it('loops on the selected output at the configured volume', async () => {
    const audio = audioHarness();
    const ringtone = new IncomingCallRingtone(() => audio as unknown as HTMLAudioElement);

    await ringtone.start({ outputDeviceId: 'headphones', outputVolume: 0.64 });

    expect(audio.preload).toBe('auto');
    expect(audio.loop).toBe(true);
    expect(audio.volume).toBe(0.64);
    expect(audio.setSinkId).toHaveBeenCalledWith('headphones');
    expect(audio.play).toHaveBeenCalledOnce();
  });

  it('stops and rewinds the ringtone', async () => {
    const audio = audioHarness();
    const ringtone = new IncomingCallRingtone(() => audio as unknown as HTMLAudioElement);
    await ringtone.start({ outputDeviceId: '', outputVolume: 1 });

    ringtone.stop();

    expect(audio.pause).toHaveBeenCalledOnce();
    expect(audio.currentTime).toBe(0);
  });

  it('does not start a resolved call after a delayed audio-device selection', async () => {
    const audio = audioHarness();
    let selected!: () => void;
    audio.setSinkId.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          selected = resolve;
        }),
    );
    const ringtone = new IncomingCallRingtone(() => audio as unknown as HTMLAudioElement);
    const starting = ringtone.start({ outputDeviceId: 'headphones', outputVolume: 1 });
    ringtone.stop();
    selected();
    await starting;
    expect(audio.play).not.toHaveBeenCalled();
  });

  it('retries blocked autoplay on interaction and removes the retry after cancellation', async () => {
    const audio = audioHarness();
    audio.play.mockRejectedValueOnce(new DOMException('Gesture required', 'NotAllowedError'));
    const ringtone = new IncomingCallRingtone(() => audio as unknown as HTMLAudioElement);
    await ringtone.start({ outputDeviceId: '', outputVolume: 1 });
    window.dispatchEvent(new Event('pointerdown'));
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(2));
    ringtone.stop();
    window.dispatchEvent(new Event('keydown'));
    expect(audio.play).toHaveBeenCalledTimes(2);
  });

  it('never resumes blocked playback after the call has ended', async () => {
    const audio = audioHarness();
    audio.play.mockRejectedValue(new DOMException('Gesture required', 'NotAllowedError'));
    const ringtone = new IncomingCallRingtone(() => audio as unknown as HTMLAudioElement);
    await ringtone.start({ outputDeviceId: '', outputVolume: 1 });
    ringtone.stop();
    window.dispatchEvent(new Event('pointerdown'));
    expect(audio.play).toHaveBeenCalledOnce();
  });
});
