import type { LocalSettings } from './settings';

// Public audio follows the document base in both /app/ hosting and desktop.
export const INCOMING_CALL_RINGTONE_URL = './sounds/incoming-call.wav';

type RingtoneSettings = Pick<LocalSettings, 'outputDeviceId' | 'outputVolume'> &
  Partial<Pick<LocalSettings, 'incomingCallSound'>>;

export class IncomingCallRingtone {
  private audio?: HTMLAudioElement;
  private stopRetry?: () => void;

  constructor(
    private readonly createAudio: () => HTMLAudioElement = () =>
      new Audio(INCOMING_CALL_RINGTONE_URL),
  ) {}

  async start(settings: RingtoneSettings) {
    this.stop();
    if (settings.incomingCallSound === false) return;
    const audio = this.createAudio();
    audio.preload = 'auto';
    audio.loop = true;
    audio.volume = Math.min(1, Math.max(0, settings.outputVolume));
    this.audio = audio;
    if (settings.outputDeviceId && 'setSinkId' in audio)
      await (audio as HTMLAudioElement & { setSinkId(id: string): Promise<void> })
        .setSinkId(settings.outputDeviceId)
        .catch(() => undefined);
    if (this.audio !== audio) return;
    await this.play(audio);
  }

  private async play(audio: HTMLAudioElement) {
    if (this.audio !== audio) return;
    try {
      await audio.play();
      if (this.audio !== audio) {
        audio.pause();
        audio.currentTime = 0;
      } else {
        this.stopRetry?.();
        this.stopRetry = undefined;
      }
    } catch {
      if (this.audio !== audio || this.stopRetry || typeof window === 'undefined') return;
      // A blocked autoplay attempt must not silence the whole remaining call.
      const retry = () => {
        this.stopRetry?.();
        this.stopRetry = undefined;
        void this.play(audio);
      };
      window.addEventListener('pointerdown', retry);
      window.addEventListener('keydown', retry);
      this.stopRetry = () => {
        window.removeEventListener('pointerdown', retry);
        window.removeEventListener('keydown', retry);
      };
    }
  }

  stop() {
    this.stopRetry?.();
    this.stopRetry = undefined;
    if (!this.audio) return;
    this.audio.pause();
    this.audio.currentTime = 0;
    this.audio = undefined;
  }
}
