import { connectionDiagnostics } from './connection-diagnostics';
import { configureMacScreenCapture, waitForMacScreenFrame } from './macos-screen-quality';
import { usesMacDesktop } from './window-chrome';
import { limitScreenQuality } from './subscription-state';
import {
  defaultVideoPreferences,
  normalizeVideoPreferences,
  screenCaptureConstraints,
  screenSenderPreferences,
  type VideoPreferences,
  type ScreenQuality,
} from './video-quality';
import { startNativeMacScreenAudio, stopNativeMacScreenAudio } from './macos-screen-audio';
import {
  startNativeWindowsScreen,
  usesNativeWindowsCapture,
  type NativeScreenCapture,
  cancelNativeScreenSelection,
} from './windows-screen';
import {
  createCameraEffectCapture,
  type CameraBackgroundSettings,
  type CameraEffectCapture,
} from './camera-background';

export type LocalVideoSource = 'none' | 'camera' | 'screen';
export type VideoMediaSource = Exclude<LocalVideoSource, 'none'>;

export interface LocalVideoState {
  cameraEnabled: boolean;
  screenEnabled: boolean;
  screenAudioEnabled: boolean;
  source: LocalVideoSource;
  previewStream?: MediaStream;
  cameraStream?: MediaStream;
  screenStream?: MediaStream;
}

type PublishVideo = (
  track: MediaStreamTrack | null,
  source: VideoMediaSource,
  stream?: MediaStream,
) => Promise<void>;

export class ScreenCaptureCancelledError extends Error {}

export function cameraConstraints(deviceId = ''): MediaTrackConstraints {
  const android = typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent);
  return {
    ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
    ...(!deviceId && android ? { facingMode: { ideal: 'user' } } : {}),
    width: { ideal: android ? 1280 : 1920 },
    height: { ideal: android ? 720 : 1080 },
    frameRate: { ideal: android ? 30 : 60, max: android ? 30 : 60 },
  };
}

export class VideoManager {
  private cameraTrack?: MediaStreamTrack;
  private cameraCapture?: CameraEffectCapture;
  private screenTrack?: MediaStreamTrack;
  private screenStream?: MediaStream;
  private nativeScreenAudio = false;
  private nativeWindowsScreen?: NativeScreenCapture;
  private pendingMacScreen?: { stream: MediaStream; controller: AbortController };
  private operationQueue = Promise.resolve();
  private disposed = false;
  private preferences: VideoPreferences;
  private cameraBackground: CameraBackgroundSettings;

  constructor(
    private readonly publish: PublishVideo,
    private readonly onState: (state: LocalVideoState) => void,
    private readonly onError: (message: string) => void = () => undefined,
    private readonly onNotice: (message: string) => void = () => undefined,
    preferences: VideoPreferences = defaultVideoPreferences(),
    cameraBackground: CameraBackgroundSettings = { mode: 'none', dataUrl: '' },
    private readonly onScreenQuality: (quality: ScreenQuality) => void = () => undefined,
  ) {
    this.preferences = limitScreenQuality(normalizeVideoPreferences(preferences));
    this.cameraBackground = cameraBackground;
  }

  toggleCamera() {
    return this.enqueue(() => (this.cameraTrack ? this.stopCamera() : this.startCamera()));
  }

  toggleScreen(includeAudio = true) {
    return this.enqueue(() =>
      this.screenTrack ? this.stopScreen() : this.startScreen(includeAudio),
    );
  }

  setPreferences(preferences: VideoPreferences) {
    this.preferences = limitScreenQuality(normalizeVideoPreferences(preferences));
  }

  refreshPlanLimits() {
    const next = limitScreenQuality(this.preferences);
    if (
      next.screenResolution === this.preferences.screenResolution &&
      next.screenFrameRate === this.preferences.screenFrameRate
    )
      return;
    this.preferences = next;
    if (this.screenTrack)
      void this.enqueue(async () => {
        await this.stopScreen();
        this.onNotice('Тариф изменился. Запустите демонстрацию снова с доступным качеством.');
      });
  }

  setCameraDevice(deviceId: string) {
    return this.enqueue(async () => {
      this.preferences = { ...this.preferences, cameraDeviceId: deviceId };
      if (!this.cameraTrack) return;
      await this.replaceCamera();
    });
  }

  setCameraBackground(settings: CameraBackgroundSettings) {
    return this.enqueue(async () => {
      this.cameraBackground = settings;
      if (this.cameraTrack) await this.replaceCamera();
    });
  }

  getCurrent() {
    const track = this.screenTrack ?? this.cameraTrack ?? null;
    return { track, source: this.source() };
  }

  getTracks() {
    return {
      camera: this.cameraTrack ?? null,
      screen: this.screenTrack ?? null,
      screenStream: this.screenStream,
    };
  }

  dispose() {
    this.disposed = true;
    if (this.pendingMacScreen) {
      this.pendingMacScreen.controller.abort();
      this.stopStream(this.pendingMacScreen.stream);
      this.pendingMacScreen = undefined;
    }
    cancelNativeScreenSelection();
    void this.nativeWindowsScreen?.stop();
    this.nativeWindowsScreen = undefined;
    this.stopStream(this.screenStream);
    this.cameraCapture?.dispose();
    this.screenTrack = undefined;
    this.screenStream = undefined;
    this.cameraTrack = undefined;
    this.cameraCapture = undefined;
    if (this.nativeScreenAudio) void stopNativeMacScreenAudio();
    this.nativeScreenAudio = false;
    this.emitState();
  }

  private async startCamera() {
    if (this.disposed) return;
    connectionDiagnostics.record('camera-capture:start');
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: cameraConstraints(this.preferences.cameraDeviceId),
      });
    } catch (error) {
      connectionDiagnostics.record('camera-capture:error', undefined, {
        errorName: error instanceof DOMException ? error.name : 'unknown',
      });
      throw new Error(cameraErrorMessage(error));
    }
    const sourceTrack = stream.getVideoTracks()[0];
    if (!sourceTrack) {
      stream.getTracks().forEach((item) => item.stop());
      throw new Error('Камера не вернула видеопоток. Проверьте подключение устройства.');
    }
    let capture: CameraEffectCapture;
    try {
      capture = await createCameraEffectCapture(stream, this.cameraBackground);
    } catch (error) {
      stream.getTracks().forEach((item) => item.stop());
      throw error;
    }
    const track = capture.stream.getVideoTracks()[0];
    if (!track) {
      capture.dispose();
      throw new Error('Камера не вернула видеопоток. Проверьте подключение устройства.');
    }
    if (this.disposed) {
      capture.dispose();
      return;
    }
    this.cameraTrack = track;
    this.cameraCapture = capture;
    track.contentHint = 'motion';
    track.onended = () => {
      void this.enqueue(async () => {
        if (this.cameraTrack !== track) return;
        this.cameraTrack = undefined;
        this.cameraCapture = undefined;
        capture.dispose();
        connectionDiagnostics.record('camera-track:ended');
        await this.publish(null, 'camera');
        this.emitState();
        this.onError(
          'Камера была отключена или перестала быть доступна. Голосовая связь сохранена.',
        );
      });
    };
    if (sourceTrack !== track) sourceTrack.onended = track.onended;
    connectionDiagnostics.record('camera-capture:ready', undefined, videoTrackDetails(track));
    await this.publish(track, 'camera');
    this.emitState();
  }

  private async stopCamera() {
    const track = this.cameraTrack;
    const capture = this.cameraCapture;
    this.cameraTrack = undefined;
    this.cameraCapture = undefined;
    await this.publish(null, 'camera');
    if (capture) capture.dispose();
    else this.detachAndStop(track);
    connectionDiagnostics.record('camera-capture:stopped');
    this.emitState();
  }

  private async replaceCamera() {
    const previous = this.cameraTrack;
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: cameraConstraints(this.preferences.cameraDeviceId),
      });
    } catch (error) {
      throw new Error(cameraErrorMessage(error));
    }
    const sourceTrack = stream.getVideoTracks()[0];
    if (!sourceTrack) {
      this.stopStream(stream);
      throw new Error('Выбранная камера не вернула видеопоток.');
    }
    let capture: CameraEffectCapture;
    try {
      capture = await createCameraEffectCapture(stream, this.cameraBackground);
    } catch (error) {
      this.stopStream(stream);
      throw error;
    }
    const replacement = capture.stream.getVideoTracks()[0];
    if (!replacement) {
      capture.dispose();
      throw new Error('Не удалось создать видеодорожку камеры.');
    }
    replacement.contentHint = 'motion';
    replacement.onended = () => {
      void this.enqueue(async () => {
        if (this.cameraTrack !== replacement) return;
        this.cameraTrack = undefined;
        this.cameraCapture = undefined;
        capture.dispose();
        await this.publish(null, 'camera');
        this.emitState();
      });
    };
    if (sourceTrack !== replacement) sourceTrack.onended = replacement.onended;
    const previousCapture = this.cameraCapture;
    this.cameraTrack = replacement;
    this.cameraCapture = capture;
    await this.publish(replacement, 'camera');
    if (previousCapture) previousCapture.dispose();
    else this.detachAndStop(previous);
    connectionDiagnostics.record(
      'camera-device:switched',
      undefined,
      videoTrackDetails(replacement),
    );
    this.emitState();
  }

  private async startScreen(includeAudio: boolean) {
    if (this.disposed) return;
    this.preferences = limitScreenQuality(this.preferences);
    connectionDiagnostics.record('screen-capture:start');
    const macOS = /Macintosh|Mac OS X/i.test(navigator.userAgent);
    const macDesktop = usesMacDesktop();
    let stream: MediaStream;
    try {
      if (usesNativeWindowsCapture()) {
        this.nativeWindowsScreen = await startNativeWindowsScreen(
          this.preferences,
          includeAudio,
          this.onNotice,
        );
        includeAudio = this.nativeWindowsScreen.includeAudio;
        if (!this.disposed && this.nativeWindowsScreen.quality) {
          this.preferences = { ...this.preferences, ...this.nativeWindowsScreen.quality };
          this.onScreenQuality(this.nativeWindowsScreen.quality);
        }
        stream = this.nativeWindowsScreen.stream;
      } else
        stream = await navigator.mediaDevices.getDisplayMedia({
          audio: includeAudio
            ? macOS
              ? true
              : {
                  autoGainControl: false,
                  echoCancellation: false,
                  noiseSuppression: false,
                  channelCount: { ideal: 2 },
                  restrictOwnAudio: true,
                }
            : false,
          video: macDesktop ? true : screenCaptureConstraints(this.preferences),
          selfBrowserSurface: 'exclude',
          systemAudio: includeAudio ? 'include' : 'exclude',
          windowAudio: includeAudio ? 'window' : 'exclude',
        } as DisplayMediaStreamOptions);
    } catch (error) {
      connectionDiagnostics.record('screen-capture:error', undefined, {
        errorName: error instanceof DOMException ? error.name : 'unknown',
      });
      if (error instanceof DOMException && error.name === 'NotAllowedError')
        throw new ScreenCaptureCancelledError(screenErrorMessage(error));
      throw new Error(screenErrorMessage(error));
    }
    const track = stream.getVideoTracks()[0];
    if (!track) {
      stream.getTracks().forEach((item) => item.stop());
      throw new Error('Не удалось получить изображение выбранного экрана или окна.');
    }
    if (this.disposed) {
      await this.nativeWindowsScreen?.stop();
      this.nativeWindowsScreen = undefined;
      stream.getTracks().forEach((item) => item.stop());
      return;
    }
    if (!includeAudio) {
      stream.getAudioTracks().forEach((item) => {
        item.stop();
        stream.removeTrack(item);
      });
    }
    if (macDesktop) {
      const controller = new AbortController();
      this.pendingMacScreen = { stream, controller };
      let ready = false;
      try {
        // WebKit can report placeholder dimensions until the first captured frame.
        const frame = await waitForMacScreenFrame(track, controller.signal);
        if (controller.signal.aborted) return;
        connectionDiagnostics.record('screen-capture:first-frame', undefined, frame);
        if (frame.status !== 'frame')
          throw new Error('Не удалось получить изображение. Выберите экран или окно ещё раз.');
        await configureMacScreenCapture(track, this.preferences);
        if (controller.signal.aborted) return;
        if (track.readyState === 'ended')
          throw new Error('Захват экрана завершился. Выберите экран или окно ещё раз.');
        ready = true;
      } finally {
        if (!ready && !controller.signal.aborted) this.stopStream(stream);
        this.pendingMacScreen = undefined;
      }
    }
    this.screenTrack = track;
    this.screenStream = stream;
    stream.onremovetrack = () => {
      if (this.screenStream === stream) this.emitState();
    };
    const screenMode = screenSenderPreferences(this.preferences).screenContentMode;
    track.contentHint = screenMode === 'text' ? 'detail' : screenMode === 'video' ? 'motion' : '';
    let audioTrack = stream.getAudioTracks()[0];
    if (includeAudio && macOS && !audioTrack) {
      try {
        audioTrack = await startNativeMacScreenAudio();
        if (macDesktop && this.disposed) {
          audioTrack.stop();
          await stopNativeMacScreenAudio();
          return;
        }
        stream.addTrack(audioTrack);
        this.nativeScreenAudio = true;
      } catch (error) {
        connectionDiagnostics.record('screen-audio-native:error', undefined, {
          error: error instanceof Error ? error.message : 'unknown',
        });
      }
    }
    if (macDesktop && this.disposed) return;
    if (audioTrack) audioTrack.contentHint = 'music';
    track.onended = () => {
      void this.enqueue(() => this.finishScreen(track, false));
    };
    connectionDiagnostics.record('screen-capture:ready', undefined, {
      captureBackend: this.nativeWindowsScreen ? 'windows-native' : 'browser',
      ...videoTrackDetails(track),
      audioIncluded: Boolean(audioTrack),
      audioTrackId: audioTrack?.id ?? 'none',
      displaySurface: track.getSettings().displaySurface ?? 'unknown',
    });
    if (includeAudio && !audioTrack) {
      this.onNotice(
        macOS
          ? 'macOS не запустила нативный захват системного звука. Установите macOS 13 или новее и повторно разрешите Trlka запись экрана и системного аудио.'
          : 'Экран включён, но система не предоставила аудиодорожку. В системном окне выберите экран или окно с включённой передачей звука.',
      );
    }
    try {
      await this.publish(track, 'screen', stream);
    } catch (error) {
      await this.finishScreen(track, true).catch(() => undefined);
      throw error;
    }
    this.emitState();
  }

  private stopScreen() {
    return this.finishScreen(this.screenTrack, true);
  }

  private async finishScreen(track: MediaStreamTrack | undefined, stopTrack: boolean) {
    if (!track || this.screenTrack !== track) return;
    const stream = this.screenStream;
    const nativeWindowsScreen = this.nativeWindowsScreen;
    this.nativeWindowsScreen = undefined;
    const nativeScreenAudio = this.nativeScreenAudio;
    this.screenTrack = undefined;
    this.screenStream = undefined;
    this.nativeScreenAudio = false;
    track.onended = null;
    const stopTracks = () => {
      if (stopTrack) this.stopStream(stream);
      else stream?.getAudioTracks().forEach((item) => item.stop());
    };
    const macDesktop = usesMacDesktop();
    if (macDesktop) {
      if (stream) stream.onremovetrack = null;
      stopTracks();
    }
    try {
      await this.publish(null, 'screen');
    } finally {
      await nativeWindowsScreen?.stop();
      if (!macDesktop) stopTracks();
      if (nativeScreenAudio) await stopNativeMacScreenAudio();
      this.emitState();
    }
    connectionDiagnostics.record('screen-capture:stopped', undefined, {
      initiatedBy: stopTrack ? 'app' : 'system',
      cameraPreserved: Boolean(this.cameraTrack),
    });
  }

  private source(): LocalVideoSource {
    if (this.screenTrack) return 'screen';
    if (this.cameraTrack) return 'camera';
    return 'none';
  }

  private emitState() {
    const current = this.screenTrack ?? this.cameraTrack;
    this.onState({
      cameraEnabled: Boolean(this.cameraTrack),
      screenEnabled: Boolean(this.screenTrack),
      screenAudioEnabled: Boolean(this.screenStream?.getAudioTracks().length),
      source: this.source(),
      previewStream: current ? new MediaStream([current]) : undefined,
      cameraStream: this.cameraTrack ? new MediaStream([this.cameraTrack]) : undefined,
      screenStream: this.screenTrack ? this.screenStream : undefined,
    });
  }

  private detachAndStop(track: MediaStreamTrack | undefined) {
    if (!track) return;
    track.onended = null;
    track.stop();
  }

  private stopStream(stream: MediaStream | undefined) {
    stream?.getTracks().forEach((track) => {
      track.onended = null;
      track.stop();
    });
  }

  private enqueue<T>(operation: () => Promise<T>) {
    const pending = this.operationQueue.then(operation);
    this.operationQueue = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }
}

function videoTrackDetails(track: MediaStreamTrack) {
  const settings = track.getSettings();
  return {
    width: settings.width ?? 0,
    height: settings.height ?? 0,
    frameRate: settings.frameRate ?? 0,
    deviceId: settings.deviceId ?? 'unknown',
    trackId: track.id,
  };
}

function cameraErrorMessage(error: unknown) {
  const name = error instanceof DOMException ? error.name : '';
  if (name === 'NotAllowedError' || name === 'SecurityError')
    return 'Доступ к камере запрещён. Разрешите его в настройках конфиденциальности системы.';
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError')
    return 'Камера не найдена. Подключите камеру и попробуйте снова.';
  if (name === 'NotReadableError' || name === 'TrackStartError')
    return 'Камера занята другим приложением или недоступна.';
  if (name === 'OverconstrainedError') return 'Камера не поддерживает выбранный режим видео.';
  return 'Не удалось включить камеру. Проверьте устройство и системные разрешения.';
}

function screenErrorMessage(error: unknown) {
  const name = error instanceof DOMException ? error.name : '';
  if (name === 'NotAllowedError')
    return 'Демонстрация экрана отменена или запрещена системными настройками.';
  if (name === 'NotFoundError') return 'Экран или окно для демонстрации не найдено.';
  if (name === 'NotReadableError') return 'Система не разрешила захват выбранного экрана или окна.';
  return 'Не удалось запустить демонстрацию экрана.';
}
