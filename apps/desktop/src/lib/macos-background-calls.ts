import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import type { LocalSettings } from './settings';

export interface MacCallNotificationStatus {
  supported: boolean;
  managed: boolean;
  authorization: 'unknown' | 'not-determined' | 'denied' | 'authorized' | 'provisional';
}
export interface MacIncomingCallAction {
  invitationId: string;
  action: 'accept' | 'decline' | 'open';
}
export type MacCallResumeReason = 'wake' | 'unlock' | 'activated';
type CallSoundSettings = Pick<LocalSettings, 'incomingCallSound' | 'outputVolume'>;
const unavailable: MacCallNotificationStatus = {
  supported: false,
  managed: false,
  authorization: 'unknown',
};
const invitationUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isMacDesktop() {
  return '__TAURI_INTERNALS__' in window && /Mac/i.test(navigator.platform || navigator.userAgent);
}

/** Coordinates account lifetime only. Native code owns receipt, sound and expiry. */
export class MacBackgroundCalls {
  managed = false;
  private generation = 0;
  private account?: string;
  private initialized = false;
  private settings?: CallSoundSettings;
  private listeners: UnlistenFn[] = [];
  private commands: Promise<unknown> = Promise.resolve();
  private permissionPending = false;
  private authorization: MacCallNotificationStatus['authorization'] = 'unknown';

  async start(
    userId: string,
    settings: CallSoundSettings,
    onAction: (action: MacIncomingCallAction) => void,
    onResume: (reason: MacCallResumeReason) => void,
  ) {
    this.stop();
    const generation = ++this.generation;
    this.account = userId;
    this.settings = settings;
    if (!isMacDesktop()) return false;
    try {
      const installedResults = await Promise.allSettled([
        listen<MacIncomingCallAction>('macos-incoming-call-action', ({ payload }) => {
          if (
            generation !== this.generation ||
            this.account !== userId ||
            !invitationUUID.test(payload?.invitationId) ||
            !['accept', 'decline', 'open'].includes(payload?.action)
          )
            return;
          onAction({ ...payload, invitationId: payload.invitationId.toLowerCase() });
        }),
        listen<{ reason: string }>('macos-call-notifications-resume', ({ payload }) => {
          if (
            generation !== this.generation ||
            this.account !== userId ||
            !['wake', 'unlock', 'activated'].includes(payload?.reason)
          )
            return;
          void this.requestPermissionIfForeground(generation);
          onResume(payload.reason as MacCallResumeReason);
        }),
      ]);
      const installed = installedResults.flatMap((result) =>
        result.status === 'fulfilled' ? [result.value] : [],
      );
      if (installedResults.some((result) => result.status === 'rejected')) {
        installed.forEach((stop) => stop());
        throw new Error('Native call listeners unavailable');
      }
      if (generation !== this.generation) {
        installed.forEach((stop) => stop());
        return false;
      }
      this.listeners = installed;
      this.initialized = true;
      const status = await this.configure(generation);
      if (generation !== this.generation) return false;
      this.managed = status.managed && status.supported;
      this.authorization = status.authorization;
      if (this.managed) {
        // The app may already be active before WKWebView first obtains focus.
        const foreground = () => void this.requestPermissionIfForeground(generation);
        window.addEventListener('focus', foreground);
        document.addEventListener('visibilitychange', foreground);
        document.addEventListener('pointerdown', foreground);
        this.listeners.push(() => {
          window.removeEventListener('focus', foreground);
          document.removeEventListener('visibilitychange', foreground);
          document.removeEventListener('pointerdown', foreground);
        });
      }
      void this.requestPermissionIfForeground(generation);
      return this.managed;
    } catch {
      if (generation === this.generation) {
        this.managed = false;
        this.listeners.forEach((stop) => stop());
        this.listeners = [];
        this.initialized = false;
      }
      return false;
    }
  }

  update(settings: CallSoundSettings) {
    this.settings = settings;
    if (!this.initialized || !this.account) return;
    const generation = this.generation;
    void this.configure(generation)
      .then((status) => {
        if (generation === this.generation) this.managed = status.supported && status.managed;
      })
      .catch(() => undefined);
  }

  resolve(invitationId: string) {
    if (!isMacDesktop() || !invitationUUID.test(invitationId)) return;
    void invoke('macos_call_notifications_resolve', {
      invitationId: invitationId.toLowerCase(),
    }).catch(() => undefined);
  }

  stop() {
    this.generation += 1;
    this.managed = false;
    this.permissionPending = false;
    this.listeners.forEach((stop) => stop());
    this.listeners = [];
    this.initialized = false;
    const hadAccount = Boolean(this.account);
    this.account = undefined;
    if (hadAccount && isMacDesktop()) {
      this.commands = this.commands
        .catch(() => undefined)
        .then(() =>
          invoke('macos_call_notifications_configure', {
            userId: null,
            soundEnabled: false,
            volume: 0,
          }),
        )
        .catch(() => undefined);
    }
  }

  private configure(generation: number): Promise<MacCallNotificationStatus> {
    const operation = this.commands
      .catch(() => undefined)
      .then(() => {
        if (generation !== this.generation || !this.account || !this.settings) return unavailable;
        return invoke<MacCallNotificationStatus>('macos_call_notifications_configure', {
          userId: this.account,
          soundEnabled: this.settings.incomingCallSound !== false,
          volume: Math.min(1, Math.max(0, this.settings.outputVolume)),
        });
      });
    this.commands = operation;
    return operation;
  }

  private async requestPermissionIfForeground(generation: number) {
    if (
      generation !== this.generation ||
      !this.account ||
      this.permissionPending ||
      document.visibilityState !== 'visible' ||
      !document.hasFocus() ||
      ['authorized', 'provisional', 'denied'].includes(this.authorization)
    )
      return;
    this.permissionPending = true;
    try {
      const status = await invoke<MacCallNotificationStatus>(
        'macos_call_notifications_permission',
        { request: true },
      );
      if (generation === this.generation) this.authorization = status.authorization;
    } catch {
      /* Notification permissions do not block native ringing or account transport. */
    } finally {
      if (generation === this.generation) this.permissionPending = false;
    }
  }
}
