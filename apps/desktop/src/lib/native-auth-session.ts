import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { t } from './app-language';

export interface NativeSessionContext {
  epoch: number;
  revision: number;
}
export interface NativeSessionState extends NativeSessionContext {
  hasSession: boolean;
}
export interface NativeAccessSnapshot extends NativeSessionContext {
  accessToken: string;
  accessExpiresAt: string;
  refreshExpiresAt: string;
  userId?: string | null;
}
export interface NativeLoginSession {
  accessToken: string;
  refreshToken: string;
  accessExpiresAt: string;
  refreshExpiresAt: string;
}

const messages: Record<string, string> = {
  UNAUTHORIZED: 'Требуется повторный вход',
  SESSION_CHANGED: 'Сеанс изменился. Повторите действие.',
  SERVER_UNAVAILABLE: 'Сервер временно недоступен. Повторите подключение.',
  REFRESH_UNCERTAIN: 'Не удалось подтвердить вход. Войдите заново.',
  STORAGE_FAILED: 'Не удалось получить доступ к сохранённому входу. Повторите попытку.',
  INVALID_ARGUMENT: 'Не удалось восстановить вход. Повторите подключение.',
  FORBIDDEN: 'Не удалось восстановить вход. Повторите подключение.',
};

export class NativeSessionError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number,
    public readonly retryable = false,
    public readonly context?: NativeSessionContext,
  ) {
    super(t(messages[code] ?? messages.STORAGE_FAILED));
    this.name = 'NativeSessionError';
  }
}

export function usesNativeSessionCoordinator() {
  return (
    Boolean(linuxSession() || '__TAURI_INTERNALS__' in window) &&
    !/Android|iPhone|iPad/i.test(navigator.userAgent)
  );
}

interface LinuxNativeSession {
  invoke(command: string, args: Record<string, unknown>): Promise<unknown>;
  onChanged(callback: () => void): () => void;
}
function linuxSession(): LinuxNativeSession | undefined {
  const bridge = (
    window as Window & { trlkaLinuxDesktop?: { session?: Partial<LinuxNativeSession> } }
  ).trlkaLinuxDesktop?.session;
  return typeof bridge?.invoke === 'function' && typeof bridge.onChanged === 'function'
    ? (bridge as LinuxNativeSession)
    : undefined;
}

function changed(): never {
  throw new NativeSessionError('SESSION_CHANGED', 409);
}

function context(value: unknown): NativeSessionContext {
  if (!value || typeof value !== 'object') throw new NativeSessionError('STORAGE_FAILED', 503);
  const entry = value as Record<string, unknown>;
  if (
    !Number.isSafeInteger(entry.epoch) ||
    Number(entry.epoch) < 0 ||
    !Number.isSafeInteger(entry.revision) ||
    Number(entry.revision) < 0
  )
    throw new NativeSessionError('STORAGE_FAILED', 503);
  return { epoch: entry.epoch as number, revision: entry.revision as number };
}

function state(value: unknown): NativeSessionState {
  const stamp = context(value);
  const hasSession = (value as Record<string, unknown>).hasSession;
  if (typeof hasSession !== 'boolean') throw new NativeSessionError('STORAGE_FAILED', 503);
  return { ...stamp, hasSession };
}

function access(value: unknown): NativeAccessSnapshot {
  const stamp = context(value);
  const entry = value as Record<string, unknown>;
  if (
    typeof entry.accessToken !== 'string' ||
    !entry.accessToken ||
    entry.accessToken.length > 65536 ||
    typeof entry.accessExpiresAt !== 'string' ||
    !Number.isFinite(Date.parse(entry.accessExpiresAt)) ||
    typeof entry.refreshExpiresAt !== 'string' ||
    !Number.isFinite(Date.parse(entry.refreshExpiresAt)) ||
    (entry.userId != null && (typeof entry.userId !== 'string' || !entry.userId))
  )
    throw new NativeSessionError('STORAGE_FAILED', 503);
  return {
    ...stamp,
    accessToken: entry.accessToken,
    accessExpiresAt: entry.accessExpiresAt,
    refreshExpiresAt: entry.refreshExpiresAt,
    userId: entry.userId as string | null | undefined,
  };
}

async function rpc(command: string, args: Record<string, unknown> = {}): Promise<unknown> {
  try {
    const linux = linuxSession();
    if (!linux) return await invoke(command, args);
    const envelope = await linux.invoke(command, args);
    if (!envelope || typeof envelope !== 'object')
      throw new NativeSessionError('STORAGE_FAILED', 503);
    const response = envelope as Record<string, unknown>;
    if (response.ok === true) return response.value;
    if (response.ok === false) throw response.error;
    throw new NativeSessionError('STORAGE_FAILED', 503);
  } catch (caught) {
    if (caught instanceof NativeSessionError) throw caught;
    // Native failures expose only a fixed code, never a credential or an arbitrary OS message.
    if (caught && typeof caught === 'object') {
      const error = caught as Record<string, unknown>;
      if (
        typeof error.code === 'string' &&
        Object.hasOwn(messages, error.code) &&
        Number.isInteger(error.status)
      ) {
        const captured =
          Number.isSafeInteger(error.epoch) &&
          Number(error.epoch) >= 0 &&
          Number.isSafeInteger(error.revision) &&
          Number(error.revision) >= 0
            ? context(error)
            : undefined;
        throw new NativeSessionError(
          error.code,
          Number(error.status),
          error.retryable === true,
          captured,
        );
      }
    }
    throw new NativeSessionError('STORAGE_FAILED', 503);
  }
}

/** One WebView's binding to the native process session. Epoch changes never adopt another user. */
export class NativeSessionBinding {
  private bound?: NativeSessionContext;
  private identity?: string;
  private snapshot?: NativeAccessSnapshot;
  private invalidated = false;
  private intent?: number;
  private mutations = 0;
  private queuedEvent = false;
  private eventCheck?: Promise<void>;
  private listening?: Promise<void>;
  private unlisten?: () => void;
  private disposed = false;

  constructor(
    private readonly onInvalidated: () => void,
    expectedEpoch?: number,
  ) {
    if (expectedEpoch !== undefined) this.bound = { epoch: expectedEpoch, revision: 0 };
  }

  get captured() {
    return this.bound && { ...this.bound };
  }
  get logoutCaptured() {
    return this.intent !== undefined
      ? { epoch: this.intent, revision: this.bound?.revision ?? 0 }
      : this.captured;
  }

  private async ensureListener() {
    const callback = () => {
      this.queuedEvent = true;
      void this.checkEvent().catch(() => undefined);
    };
    this.listening ??= Promise.resolve()
      .then(() => {
        const linux = linuxSession();
        return linux ? linux.onChanged(callback) : listen('session-native-changed', callback);
      })
      .then((stop) => {
        if (this.disposed) stop();
        else this.unlisten = stop;
      })
      .catch(() => {
        throw new NativeSessionError('STORAGE_FAILED', 503);
      });
    await this.listening;
    if (this.disposed) changed();
  }

  private async checkEvent() {
    if (this.disposed || this.mutations || !this.queuedEvent) return;
    if (this.eventCheck) return this.eventCheck;
    const check = (async () => {
      while (this.queuedEvent && !this.mutations && !this.disposed) {
        this.queuedEvent = false;
        // The event is only a hint. A forged or delayed event cannot change the binding.
        const current = state(await rpc('session_native_state'));
        if (this.mutations) {
          this.queuedEvent = true;
          return;
        }
        // IPC acknowledgements can arrive out of order after a newer local mutation.
        if (this.bound && current.epoch < this.bound.epoch) continue;
        if (this.intent !== undefined && current.epoch <= this.intent) continue;
        if (this.bound && current.epoch !== this.bound.epoch) this.invalidate();
      }
    })().finally(() => {
      if (this.eventCheck === check) this.eventCheck = undefined;
    });
    this.eventCheck = check;
    return check;
  }

  private invalidate() {
    if (this.disposed || this.invalidated) return;
    this.invalidated = true;
    this.snapshot = undefined;
    this.intent = undefined;
    this.onInvalidated();
  }

  private async mutate<T>(operation: () => Promise<T>): Promise<T> {
    this.mutations++;
    try {
      return await operation();
    } finally {
      this.mutations--;
      await this.checkEvent().catch(() => undefined);
    }
  }

  async bootstrap() {
    await this.ensureListener();
    if (this.invalidated || this.intent !== undefined) changed();
    const current = state(await rpc('session_native_state'));
    if (this.disposed || this.invalidated) changed();
    if (this.bound && current.epoch !== this.bound.epoch) {
      this.invalidate();
      changed();
    }
    this.bound ??= context(current);
    return current;
  }

  async captureEpoch() {
    await this.ensureListener();
    const result = state(await rpc('session_native_state'));
    if (this.disposed) changed();
    return result.epoch;
  }

  async current(expected = this.bound) {
    if (!expected || this.invalidated || this.disposed) changed();
    const current = state(await rpc('session_native_state'));
    if (this.disposed || this.invalidated) changed();
    if (this.bound?.epoch !== expected.epoch) changed();
    if (current.epoch !== expected.epoch || !current.hasSession) {
      this.invalidate();
      changed();
    }
    return current;
  }

  async getAccess(apiBase: string, rejectedAccessToken?: string) {
    await this.ensureListener();
    if (!this.bound) await this.bootstrap();
    if (this.invalidated || this.intent !== undefined) changed();
    const expected = this.bound!;
    let next: NativeAccessSnapshot;
    try {
      next = access(
        await rpc('session_native_access', {
          apiBase,
          expectedEpoch: expected.epoch,
          rejectedAccessToken,
        }),
      );
    } catch (error) {
      if (
        error instanceof NativeSessionError &&
        error.code === 'SESSION_CHANGED' &&
        this.bound?.epoch === expected.epoch
      )
        this.invalidate();
      throw error;
    }
    if (
      this.disposed ||
      this.invalidated ||
      this.bound?.epoch !== expected.epoch ||
      next.epoch !== expected.epoch
    )
      changed();
    if (this.identity && next.userId && this.identity !== next.userId) {
      this.invalidate();
      changed();
    }
    if (!this.snapshot || next.revision >= this.snapshot.revision) {
      this.bound = context(next);
      this.snapshot = next;
    }
    return this.snapshot!;
  }

  async bindUser(userId: string) {
    if (!this.bound || this.invalidated) changed();
    if (this.identity && this.identity !== userId) {
      this.invalidate();
      changed();
    }
    if (this.snapshot?.userId && this.snapshot.userId !== userId) {
      this.invalidate();
      changed();
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const expected = await this.current();
      try {
        await rpc('session_native_bind_user', {
          expectedEpoch: expected.epoch,
          expectedRevision: expected.revision,
          userId,
        });
        await this.current(expected);
        this.identity = userId;
        return;
      } catch (error) {
        if (!(error instanceof NativeSessionError && error.code === 'SESSION_CHANGED') || attempt)
          throw error;
        await this.current(expected);
      }
    }
  }

  async beginLogin(expectedEpoch?: number) {
    await this.ensureListener();
    return this.mutate(async () => {
      const result = state(await rpc('session_native_begin_login', { expectedEpoch }));
      if (this.disposed) changed();
      if (
        (this.intent !== undefined && result.epoch < this.intent) ||
        (this.bound && result.epoch < this.bound.epoch)
      )
        changed();
      this.intent = result.epoch;
      return result;
    });
  }

  async commitLogin(expectedEpoch: number, session: NativeLoginSession, userId: string) {
    return this.mutate(async () => {
      const next = access(
        await rpc('session_native_commit_login', { expectedEpoch, session, userId }),
      );
      if (this.disposed) changed();
      if (this.intent !== expectedEpoch || (this.bound && next.epoch < this.bound.epoch)) changed();
      if (next.userId && next.userId !== userId) changed();
      this.bound = context(next);
      this.identity = userId;
      this.snapshot = next;
      this.invalidated = false;
      this.intent = undefined;
      return next;
    });
  }

  async finishIntent(expectedEpoch: number) {
    if (this.intent !== expectedEpoch) return;
    this.intent = undefined;
    this.queuedEvent = true;
    await this.checkEvent();
  }

  async clear(expected: NativeSessionContext, compareRevision: boolean) {
    await this.ensureListener();
    return this.mutate(async () => {
      const result = state(
        await rpc('session_native_clear', {
          expectedEpoch: expected.epoch,
          expectedRevision: compareRevision ? expected.revision : undefined,
        }),
      );
      if (this.disposed) changed();
      if (!this.bound || result.epoch >= this.bound.epoch) {
        this.bound = context(result);
        this.snapshot = undefined;
        this.identity = undefined;
        this.intent = undefined;
        this.invalidated = false;
      }
      return result;
    });
  }

  dispose() {
    this.disposed = true;
    this.unlisten?.();
  }
}
