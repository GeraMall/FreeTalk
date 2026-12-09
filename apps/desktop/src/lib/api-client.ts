import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
} from '@simplewebauthn/browser';
import { invoke } from '@tauri-apps/api/core';
import { dataUrlToBlob } from './profile';
import { currentApiAsset, knownApiBase, serverEndpoints } from './server-endpoints';
import { accountSubscriptionSchema } from '@freetalk/protocol';
import { uploadFileResumable } from './resumable-file-upload';
import {
  NativeSessionBinding,
  NativeSessionError,
  usesNativeSessionCoordinator,
  type NativeAccessSnapshot,
  type NativeSessionContext,
} from './native-auth-session';

export function protectedGifAssetId(sourceUrl: string) {
  try {
    const source = new URL(sourceUrl),
      base = new URL(`${knownApiBase(sourceUrl) ?? serverEndpoints.current}/`);
    if (
      source.origin !== base.origin ||
      (source.search && source.search !== '?variant=thumbnail') ||
      source.hash ||
      source.username ||
      source.password
    )
      return undefined;
    const prefix = `${base.pathname}v1/gifs/assets/`;
    if (!source.pathname.startsWith(prefix)) return undefined;
    const id = source.pathname.slice(prefix.length);
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
      ? id
      : undefined;
  } catch {
    return undefined;
  }
}

export function accountRealtimeUrl() {
  const url = new URL(`${serverEndpoints.current}/v1/chats/realtime`);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}

export interface AccountUser {
  id: string;
  hasPlus?: boolean;
  email: string;
  username: string;
  displayName: string;
  emailVerified: boolean;
  canAccessStore?: boolean;
  avatarUrl: string | null;
  coverUrl?: string | null;
  bio?: string | null;
  registeredAt: string;
}

/** Reserved frontend contract for phone binding once the account API supports it. */
export interface AccountPhoneBinding {
  phoneNumber: string | null;
  verified: boolean;
}

export interface AccountSession {
  id: string;
  current: boolean;
  userAgent: string;
  createdAt: string;
  lastActiveAt: string;
  expiresAt: string;
}

export interface BrowserPushSubscription {
  endpoint: string;
  expirationTime?: number | null;
  keys: { p256dh: string; auth: string };
}

interface SessionPayload {
  accessToken: string;
  refreshToken: string;
  accessExpiresAt: string;
  refreshExpiresAt: string;
}
interface AuthenticationAttempt {
  generation: number;
  nativeEpoch?: number;
}
interface DeferredAuthentication {
  generation: number;
  epoch: number;
}

export class ApiError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** Only a failed preflight, before a refresh mutation was sent, can resume automatically. */
export class RetryableSessionRestoreError extends Error {
  constructor(
    public readonly stage: 'preflight',
    public readonly cause: unknown,
  ) {
    super(
      cause instanceof Error ? cause.message : 'Соединение временно недоступно. Вход сохранён.',
    );
    this.name = 'RetryableSessionRestoreError';
  }
}

const BROWSER_REFRESH_TOKEN_KEY = 'trlka.browser.refresh-token';

function isTauri() {
  return '__TAURI_INTERNALS__' in window;
}

async function storeRefreshToken(token?: string) {
  const linuxSession = window.trlkaLinuxDesktop?.session;
  if (linuxSession) {
    if (token) await linuxSession.save(token);
    else await linuxSession.clear();
  } else if (isTauri()) {
    if (token) await invoke('secure_session_set', { refreshToken: token });
    else await invoke('secure_session_clear');
  } else {
    try {
      if (token) {
        window.localStorage.setItem(BROWSER_REFRESH_TOKEN_KEY, token);
        window.sessionStorage.removeItem(BROWSER_REFRESH_TOKEN_KEY);
      } else {
        window.localStorage.removeItem(BROWSER_REFRESH_TOKEN_KEY);
        window.sessionStorage.removeItem(BROWSER_REFRESH_TOKEN_KEY);
      }
    } catch {
      // Private browsing modes can deny storage. The active access token still works
      // until this page is reloaded.
    }
  }
}

async function readRefreshToken() {
  if (window.trlkaLinuxDesktop) return window.trlkaLinuxDesktop.session.read();
  if (isTauri()) return await invoke<string | null>('secure_session_get');
  try {
    const persisted = window.localStorage.getItem(BROWSER_REFRESH_TOKEN_KEY);
    if (persisted) return persisted;
    const legacy = window.sessionStorage.getItem(BROWSER_REFRESH_TOKEN_KEY);
    if (legacy) {
      window.localStorage.setItem(BROWSER_REFRESH_TOKEN_KEY, legacy);
      window.sessionStorage.removeItem(BROWSER_REFRESH_TOKEN_KEY);
    }
    return legacy;
  } catch {
    return null;
  }
}

async function decode<T>(response: Response): Promise<T> {
  if (response.status === 204) return undefined as T;
  const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok)
    throw new ApiError(
      typeof payload.code === 'string' ? payload.code : 'REQUEST_FAILED',
      typeof payload.message === 'string' ? payload.message : 'Ошибка сервера',
      response.status,
      payload,
    );
  return rewriteApiAssets(payload) as T;
}

function rewriteApiAssets(value: unknown, key = ''): unknown {
  if (
    typeof value === 'string' &&
    ['url', 'avatarUrl', 'coverUrl', 'thumbnailUrl', 'downloadUrl'].includes(key)
  )
    return currentApiAsset(value);
  if (Array.isArray(value)) return value.map((entry) => rewriteApiAssets(entry));
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([name, entry]) => [name, rewriteApiAssets(entry, name)]),
    );
  return value;
}

export interface FileDownloadProgress {
  received: number;
  total?: number;
  bytesPerSecond: number;
}
export class AccountClient {
  private readonly fileTransfers = new Set<AbortController>();
  private sessionGeneration = 0;
  private refreshInFlight?: Promise<void>;
  private restoreInFlight?: Promise<AccountUser | null>;
  private sessionWrites: Promise<void> = Promise.resolve();
  private readonly fileDownloads = new Map<
    string,
    {
      promise: Promise<Blob>;
      listeners: Set<(progress: FileDownloadProgress) => void>;
      progress?: FileDownloadProgress;
    }
  >();
  private accessToken?: string;
  private accessExpiresAt = 0;
  private readonly chatHistoryRequests = new Map<string, Promise<unknown>>();
  user?: AccountUser;
  private nativeSession?: NativeSessionBinding;
  private readonly nativeInvalidationListeners = new Set<(previousUserId?: string) => void>();
  private readonly nativeResponseContexts = new WeakMap<Response, NativeSessionContext>();
  private readonly nativeFailureContexts = new WeakMap<object, NativeSessionContext>();
  private readonly qrNativeAttempts = new Map<string, DeferredAuthentication>();
  private readonly passkeyNativeAttempts = new Map<string, DeferredAuthentication>();

  subscribeSessionInvalidation = (listener: (previousUserId?: string) => void) => {
    this.nativeInvalidationListeners.add(listener);
    return () => {
      this.nativeInvalidationListeners.delete(listener);
    };
  };

  private nativeBinding() {
    if (!usesNativeSessionCoordinator()) return undefined;
    this.nativeSession ??= new NativeSessionBinding(() => this.clearLocalNativeSession());
    return this.nativeSession;
  }

  private clearLocalNativeSession() {
    const previousUserId = this.user?.id;
    this.beginSession();
    this.accessToken = undefined;
    this.accessExpiresAt = 0;
    this.user = undefined;
    this.nativeInvalidationListeners.forEach((listener) => listener(previousUserId));
  }

  private adoptNativeAccess(snapshot: NativeAccessSnapshot, generation: number) {
    this.assertSession(generation);
    this.accessToken = snapshot.accessToken;
    this.accessExpiresAt = Date.parse(snapshot.accessExpiresAt);
  }

  private async beginAuthentication(expectedNativeEpoch?: number): Promise<AuthenticationAttempt> {
    const generation = this.beginSession();
    const native = this.nativeBinding();
    if (!native) return { generation };
    // Explicit account replacement stops the old UI locally; OS credentials stay until CAS commit.
    const previousUserId = this.user?.id;
    this.accessToken = undefined;
    this.accessExpiresAt = 0;
    this.user = undefined;
    if (previousUserId)
      this.nativeInvalidationListeners.forEach((listener) => listener(previousUserId));
    const expected = expectedNativeEpoch ?? (await native.captureEpoch());
    this.assertSession(generation);
    const intent = await native.beginLogin(expected);
    try {
      this.assertSession(generation);
    } catch (error) {
      await native.finishIntent(intent.epoch);
      throw error;
    }
    return { generation, nativeEpoch: intent.epoch };
  }

  private async finishAuthentication(attempt: AuthenticationAttempt) {
    if (attempt.nativeEpoch !== undefined)
      await this.nativeSession?.finishIntent(attempt.nativeEpoch);
  }

  canRestartSavedLogin(error: unknown) {
    return (
      error instanceof NativeSessionError &&
      error.code === 'REFRESH_UNCERTAIN' &&
      this.nativeFailureContexts.has(error)
    );
  }

  async restartSavedLogin(error: unknown) {
    if (!this.canRestartSavedLogin(error)) throw new NativeSessionError('SESSION_CHANGED', 409);
    const expected = this.nativeFailureContexts.get(error as object)!;
    const generation = this.sessionGeneration;
    const native = this.nativeBinding()!;
    await native.clear(expected, true);
    this.assertSession(generation);
    this.clearLocalNativeSession();
  }

  async callOwnerEpoch() {
    const native = this.nativeBinding();
    if (!native) throw new NativeSessionError('FORBIDDEN', 403);
    return (await native.bootstrap()).epoch;
  }

  /** Only a trusted new-call owner event may create a fresh, fully cleared placeholder view. */
  async resetNativeView(expectedEpoch: number) {
    if (
      !usesNativeSessionCoordinator() ||
      !Number.isSafeInteger(expectedEpoch) ||
      expectedEpoch < 0
    )
      throw new NativeSessionError('INVALID_ARGUMENT', 400);
    const generation = this.beginSession();
    this.accessToken = undefined;
    this.accessExpiresAt = 0;
    this.user = undefined;
    this.nativeSession?.dispose();
    const native = new NativeSessionBinding(() => this.clearLocalNativeSession(), expectedEpoch);
    this.nativeSession = native;
    const result = await native.bootstrap();
    this.assertSession(generation);
    return result;
  }

  get authenticated() {
    return Boolean(this.user && this.accessToken);
  }

  get signalingToken() {
    return this.accessToken;
  }

  async realtimeAccessToken() {
    const generation = this.sessionGeneration;
    if (!this.accessToken) throw new ApiError('UNAUTHORIZED', 'Требуется вход', 401);
    const native = this.nativeBinding();
    if (native) {
      this.adoptNativeAccess(await native.getAccess(await serverEndpoints.ready()), generation);
      await native.current();
      this.assertSession(generation);
      return this.accessToken!;
    }
    if (Date.now() >= this.accessExpiresAt - 30_000) {
      const refreshToken = await readRefreshToken();
      this.assertSession(generation);
      if (!refreshToken) throw new ApiError('UNAUTHORIZED', 'Требуется повторный вход', 401);
      await this.refreshOnce(refreshToken, generation);
    }
    this.assertSession(generation);
    return this.accessToken!;
  }

  async restore() {
    if (!this.restoreInFlight) {
      const attempt = this.restoreStoredSession().finally(() => {
        if (this.restoreInFlight === attempt) this.restoreInFlight = undefined;
      });
      this.restoreInFlight = attempt;
    }
    return this.restoreInFlight;
  }

  private async restoreStoredSession() {
    const native = this.nativeBinding();
    if (native) return this.restoreNativeSession(native);
    const generation = this.sessionGeneration;
    const refreshToken = await readRefreshToken();
    this.assertSession(generation);
    if (!refreshToken) return null;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 15_000);
    let refreshStarted = false;
    try {
      // A failed probe has sent no refresh mutation and is safe to retry later.
      await serverEndpoints.ready();
      controller.signal.throwIfAborted();
      this.assertSession(generation);
      refreshStarted = true;
      await this.refresh(refreshToken, controller.signal, generation);
      const result = await this.request<{ user: AccountUser }>('/v1/me', {
        signal: controller.signal,
      });
      this.assertSession(generation);
      this.user = result.user;
      return this.user;
    } catch (error) {
      // An outage is not a logout. Only an explicit rejection of the session
      // invalidates its persisted refresh token (including a newly rotated one).
      if (
        generation === this.sessionGeneration &&
        error instanceof ApiError &&
        (error.status === 401 || error.status === 403)
      ) {
        await this.clear();
        return null;
      }
      if (
        generation === this.sessionGeneration &&
        !refreshStarted &&
        (error instanceof Error || error instanceof DOMException) &&
        !(error instanceof ApiError && error.status < 500 && ![408, 429].includes(error.status))
      )
        throw new RetryableSessionRestoreError('preflight', error);
      throw error;
    } finally {
      window.clearTimeout(timeout);
    }
  }

  private async restoreNativeSession(native: NativeSessionBinding) {
    const generation = this.sessionGeneration;
    const initial = await native.bootstrap();
    this.assertSession(generation);
    if (!initial.hasSession) return null;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 15_000);
    let nativeStarted = false;
    let attempted: NativeSessionContext = initial;
    try {
      const apiBase = await serverEndpoints.ready();
      controller.signal.throwIfAborted();
      this.assertSession(generation);
      nativeStarted = true;
      const snapshot = await native.getAccess(apiBase);
      attempted = snapshot;
      this.adoptNativeAccess(snapshot, generation);
      const result = await this.request<{ user: AccountUser }>('/v1/me', {
        signal: controller.signal,
      });
      await native.bindUser(result.user.id);
      this.assertSession(generation);
      this.user = result.user;
      return result.user;
    } catch (error) {
      if (generation !== this.sessionGeneration) throw error;
      const nativeFailure =
        error instanceof NativeSessionError && error.context?.epoch === initial.epoch
          ? error.context
          : undefined;
      const failed =
        error && typeof error === 'object'
          ? (this.nativeFailureContexts.get(error) ?? nativeFailure ?? attempted)
          : attempted;
      if (error && typeof error === 'object') this.nativeFailureContexts.set(error, failed);
      if (
        (error instanceof ApiError && [401, 403].includes(error.status)) ||
        (error instanceof NativeSessionError && error.code === 'UNAUTHORIZED')
      ) {
        await native.clear(failed, true);
        this.assertSession(generation);
        this.clearLocalNativeSession();
        return null;
      }
      if (!nativeStarted && error instanceof Error && !(error instanceof NativeSessionError))
        throw new RetryableSessionRestoreError('preflight', error);
      throw error;
    } finally {
      window.clearTimeout(timeout);
    }
  }

  async webPushPublicKey() {
    return this.request<{ publicKey: string }>('/v1/me/web-push-key');
  }

  async registerWebPushSubscription(subscription: BrowserPushSubscription) {
    return this.request<{ ok: true }>('/v1/me/web-push-subscription', {
      method: 'POST',
      body: JSON.stringify(subscription),
    });
  }

  async register(input: {
    email: string;
    username: string;
    displayName: string;
    password: string;
    birthDate: string;
    acceptedTerms: true;
    acceptedPrivacy: true;
    legalVersion?: string;
    captchaToken?: string;
  }) {
    return this.publicRequest<{ user: AccountUser; verificationRequired: true }>(
      '/v1/auth/register',
      {
        method: 'POST',
        body: JSON.stringify({ ...input, displayName: input.displayName.trim() || input.username }),
      },
    );
  }

  async resendVerification(email: string) {
    return this.publicRequest<{ message: string }>('/v1/auth/resend-verification', {
      method: 'POST',
      body: JSON.stringify({ email }),
    });
  }

  async verifyEmail(email: string, code: string) {
    const attempt = await this.beginAuthentication();
    try {
      const result = await this.publicRequest<{
        verified: true;
        user: AccountUser;
        session: SessionPayload;
      }>('/v1/auth/verify-email', { method: 'POST', body: JSON.stringify({ email, code }) });
      await this.acceptSession(
        result.session,
        attempt.generation,
        attempt.nativeEpoch,
        result.user.id,
      );
      this.user = result.user;
      return result.user;
    } finally {
      await this.finishAuthentication(attempt);
    }
  }

  async login(login: string, password: string, captchaToken?: string) {
    const attempt = await this.beginAuthentication();
    try {
      const result = await this.publicRequest<{ user: AccountUser; session: SessionPayload }>(
        '/v1/auth/login',
        { method: 'POST', body: JSON.stringify({ login, password, captchaToken }) },
      );
      await this.acceptSession(
        result.session,
        attempt.generation,
        attempt.nativeEpoch,
        result.user.id,
      );
      this.user = result.user;
      return result.user;
    } finally {
      await this.finishAuthentication(attempt);
    }
  }

  async startQrLogin(signal: AbortSignal) {
    const native = this.nativeBinding();
    const generation = this.sessionGeneration;
    const epoch = native ? await native.captureEpoch() : undefined;
    const result = await this.publicRequest<{
      challenge: string;
      pollToken: string;
      expiresIn: number;
    }>('/v1/auth/qr/start', { method: 'POST', signal, body: '{}' });
    if (epoch !== undefined) {
      this.assertSession(generation);
      this.qrNativeAttempts.set(result.pollToken, { generation, epoch });
      if (this.qrNativeAttempts.size > 4)
        this.qrNativeAttempts.delete(this.qrNativeAttempts.keys().next().value!);
    }
    return result;
  }

  async redeemQrLogin(pollToken: string, signal: AbortSignal) {
    const generation = this.sessionGeneration;
    const native = this.nativeBinding();
    const deferred = native ? this.qrNativeAttempts.get(pollToken) : undefined;
    if (
      native &&
      (!deferred ||
        deferred.generation !== generation ||
        (await native.captureEpoch()) !== deferred.epoch)
    )
      throw new NativeSessionError('SESSION_CHANGED', 409);
    const result = await this.publicRequest<
      | { status: 'pending' | 'expired' }
      | { status: 'approved'; user: AccountUser; session: SessionPayload }
    >('/v1/auth/qr/redeem', { method: 'POST', signal, body: JSON.stringify({ pollToken }) });
    if (result.status !== 'approved') return result;
    signal.throwIfAborted();
    this.assertSession(generation);
    const attempt = deferred ? await this.beginAuthentication(deferred.epoch) : { generation };
    try {
      await this.acceptSession(
        result.session,
        attempt.generation,
        attempt.nativeEpoch,
        result.user.id,
      );
      this.user = result.user;
      return { status: 'approved', user: result.user } as const;
    } finally {
      await this.finishAuthentication(attempt);
    }
  }

  approveQrLogin(challenge: string) {
    return this.request<{ approved: true }>('/v1/auth/qr/approve', {
      method: 'POST',
      body: JSON.stringify({ challenge }),
    });
  }

  listPasskeys() {
    return this.request<{ keys: { id: string; createdAt: string }[] }>('/v1/me/passkeys');
  }

  deletePasskey(id: string) {
    return this.request<{ deleted: true }>(`/v1/me/passkeys/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  startPasskeyRegistration(password: string) {
    return this.request<{ state: string; options: PublicKeyCredentialCreationOptionsJSON }>(
      '/v1/me/passkeys/start',
      { method: 'POST', body: JSON.stringify({ password }) },
    );
  }

  finishPasskeyRegistration(state: string, response: RegistrationResponseJSON) {
    return this.request<{ created: true }>('/v1/me/passkeys/finish', {
      method: 'POST',
      body: JSON.stringify({ state, response }),
    });
  }

  async startPasskeyLogin(desktopChallenge?: string) {
    const native = this.nativeBinding();
    const generation = this.sessionGeneration;
    const epoch = native ? await native.captureEpoch() : undefined;
    const result = await this.publicRequest<{
      state: string;
      options: PublicKeyCredentialRequestOptionsJSON;
    }>('/v1/auth/passkey/start', { method: 'POST', body: JSON.stringify({ desktopChallenge }) });
    if (epoch !== undefined) {
      this.assertSession(generation);
      this.passkeyNativeAttempts.set(result.state, { generation, epoch });
      if (this.passkeyNativeAttempts.size > 4)
        this.passkeyNativeAttempts.delete(this.passkeyNativeAttempts.keys().next().value!);
    }
    return result;
  }

  async finishPasskeyLogin(state: string, response: AuthenticationResponseJSON) {
    const native = this.nativeBinding();
    const deferred = native ? this.passkeyNativeAttempts.get(state) : undefined;
    if (
      native &&
      (!deferred ||
        deferred.generation !== this.sessionGeneration ||
        (await native.captureEpoch()) !== deferred.epoch)
    )
      throw new NativeSessionError('SESSION_CHANGED', 409);
    const generation = native ? this.sessionGeneration : this.beginSession();
    const result = await this.publicRequest<
      { approved: true } | { user: AccountUser; session: SessionPayload }
    >('/v1/auth/passkey/finish', { method: 'POST', body: JSON.stringify({ state, response }) });
    if ('approved' in result) return;
    this.assertSession(generation);
    const attempt = deferred ? await this.beginAuthentication(deferred.epoch) : { generation };
    try {
      await this.acceptSession(
        result.session,
        attempt.generation,
        attempt.nativeEpoch,
        result.user.id,
      );
      this.user = result.user;
      return result.user;
    } finally {
      await this.finishAuthentication(attempt);
    }
  }

  async mobileBetaLogin(login: string, password: string, key?: string) {
    const attempt = await this.beginAuthentication();
    try {
      const result = await this.publicRequest<{ user: AccountUser; session: SessionPayload }>(
        '/v1/mobile-beta/login',
        { method: 'POST', body: JSON.stringify({ login, password, key: key || undefined }) },
      );
      await this.acceptSession(
        result.session,
        attempt.generation,
        attempt.nativeEpoch,
        result.user.id,
      );
      this.user = result.user;
      return result.user;
    } finally {
      await this.finishAuthentication(attempt);
    }
  }

  async logout() {
    const token = this.accessToken;
    const native = this.nativeBinding();
    if (native) {
      const generation = this.beginSession();
      const expected = native.logoutCaptured;
      if (expected) {
        try {
          await native.clear(expected, false);
        } catch (error) {
          if (!(error instanceof NativeSessionError && error.code === 'SESSION_CHANGED'))
            throw error;
        }
      }
      this.assertSession(generation);
      this.clearLocalNativeSession();
    } else await this.clear();
    if (!token) return;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 10_000);
    try {
      await serverEndpoints.fetch('/v1/auth/logout', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        signal: controller.signal,
      });
    } catch {
      // Local logout must succeed during an outage as well.
    } finally {
      window.clearTimeout(timeout);
    }
  }

  async forgotPassword(email: string) {
    const result = await this.publicRequest<{ message: string }>('/v1/auth/forgot-password', {
      method: 'POST',
      body: JSON.stringify({ email, codeFormat: 'numeric' }),
    });
    return result;
  }

  async resetPassword(token: string, password: string, email: string) {
    return this.publicRequest<{ changed: true }>('/v1/auth/reset-password', {
      method: 'POST',
      body: JSON.stringify({ token, password, email: email.trim().toLowerCase() }),
    });
  }

  async updateProfile(input: { displayName?: string; username?: string; bio?: string | null }) {
    const result = await this.request<{ user: AccountUser }>('/v1/me', {
      method: 'PATCH',
      body: JSON.stringify(input),
    });
    this.user = result.user;
    return result.user;
  }

  async uploadAvatar(dataUrl: string) {
    const blob = dataUrlToBlob(dataUrl);
    const form = new FormData();
    form.append('avatar', blob, `avatar.${blob.type.split('/')[1] || 'webp'}`);
    return this.request<{ avatarUrl: string }>('/v1/me/avatar', { method: 'POST', body: form });
  }

  async getMe() {
    const result = await this.request<{ user: AccountUser }>('/v1/me');
    this.user = result.user;
    return result.user;
  }

  async deleteAvatar() {
    return this.request('/v1/me/avatar', { method: 'DELETE' });
  }

  async uploadCover(dataUrl: string) {
    const blob = dataUrlToBlob(dataUrl);
    const form = new FormData();
    form.append('cover', blob, `cover.${blob.type.split('/')[1] || 'webp'}`);
    return this.request<{ coverUrl: string }>('/v1/me/cover', { method: 'POST', body: form });
  }

  async deleteCover() {
    return this.request('/v1/me/cover', { method: 'DELETE' });
  }

  async updateGroupAvatar(
    chatId: string,
    dataUrl: string | undefined,
    positionX: number,
    positionY: number,
    scale: number,
  ) {
    const path = `/v1/chats/${chatId}/avatar`;
    if (!dataUrl)
      return this.request<{
        avatarUrl: string;
        avatarPositionX: number;
        avatarPositionY: number;
        avatarScale: number;
      }>(path, {
        method: 'PATCH',
        body: JSON.stringify({ positionX, positionY, scale }),
      });
    const blob = dataUrlToBlob(dataUrl);
    const form = new FormData();
    form.append('avatar', blob, `group-avatar.${blob.type.split('/')[1] || 'webp'}`);
    return this.request<{
      avatarUrl: string;
      avatarPositionX: number;
      avatarPositionY: number;
      avatarScale: number;
    }>(`${path}?positionX=${positionX}&positionY=${positionY}&scale=${scale}`, {
      method: 'POST',
      body: form,
    });
  }

  async updateGroupTitle(chatId: string, title: string) {
    return this.request<{ title: string }>(`/v1/chats/${chatId}`, {
      method: 'PATCH',
      body: JSON.stringify({ title }),
    });
  }

  async uploadChatImage<T>(
    chatId: string,
    dataUrl: string,
    caption = '',
    thumbnailDataUrl?: string,
    replyToMessageId?: string,
  ) {
    const blob = dataUrlToBlob(dataUrl);
    const form = new FormData();
    form.append('image', blob, `chat-image.${blob.type.split('/')[1] || 'webp'}`);
    if (thumbnailDataUrl) {
      const thumbnail = dataUrlToBlob(thumbnailDataUrl);
      form.append(
        'thumbnail',
        thumbnail,
        `chat-thumbnail.${thumbnail.type.split('/')[1] || 'webp'}`,
      );
    }
    const query = new URLSearchParams();
    if (caption.trim()) query.set('caption', caption.trim());
    if (replyToMessageId) query.set('replyToMessageId', replyToMessageId);
    const serializedQuery = query.toString();
    const suffix = serializedQuery ? `?${serializedQuery}` : '';
    return this.request<{ message: T }>(`/v1/chats/${chatId}/images${suffix}`, {
      method: 'POST',
      body: form,
    });
  }

  async chatImageBlob(messageId: string, variant: 'full' | 'thumbnail' = 'full') {
    const query = variant === 'thumbnail' ? '?variant=thumbnail' : '';
    const response = await this.authenticatedFetch(`/v1/messages/${messageId}/image${query}`);
    if (!response.ok) return decode<never>(response);
    return response.blob();
  }

  async uploadChatFile<T>(
    chatId: string,
    file: File,
    caption = '',
    replyToMessageId?: string,
    onProgress?: (sent: number, total: number) => void,
  ) {
    const generation = this.sessionGeneration;
    const transfer = new AbortController();
    this.fileTransfers.add(transfer);
    const request = async <Result>(path: string, init: RequestInit = {}): Promise<Result> => {
      this.assertSession(generation);
      const part = new AbortController();
      const cancel = () => part.abort(transfer.signal.reason);
      if (transfer.signal.aborted) cancel();
      else transfer.signal.addEventListener('abort', cancel, { once: true });
      const timeout = window.setTimeout(
        () =>
          part.abort(
            new DOMException(
              'Время ожидания передачи истекло. Повторите отправку.',
              'TimeoutError',
            ),
          ),
        ['POST', 'PUT'].includes(init.method ?? '') ? 180_000 : 30_000,
      );
      try {
        return await this.request<Result>(path, { ...init, signal: part.signal });
      } finally {
        window.clearTimeout(timeout);
        transfer.signal.removeEventListener('abort', cancel);
      }
    };
    try {
      if (file.size > 30 * 1024 * 1024) {
        const policy = accountSubscriptionSchema.parse(await request('/v1/me/subscription'));
        this.assertSession(generation);
        if (file.size > policy.limits.maxFileBytes)
          throw new Error('Размер файла превышает лимит вашего тарифа.');
        if (!policy.uploads.resumableAvailable)
          throw new Error('Загрузка больших файлов пока недоступна. Попробуйте позже.');
        return await uploadFileResumable<T>(
          request,
          chatId,
          file,
          caption,
          replyToMessageId,
          () => this.assertSession(generation),
          onProgress,
        );
      }
      const form = new FormData();
      form.append('file', file, file.name);
      const query = new URLSearchParams();
      if (caption.trim()) query.set('caption', caption.trim());
      if (replyToMessageId) query.set('replyToMessageId', replyToMessageId);
      const serializedQuery = query.toString();
      const suffix = serializedQuery ? `?${serializedQuery}` : '';
      const result = await request<{ message: T }>(`/v1/chats/${chatId}/files${suffix}`, {
        method: 'POST',
        body: form,
      });
      onProgress?.(file.size, file.size);
      return result;
    } finally {
      this.fileTransfers.delete(transfer);
    }
  }

  async linkPreviewImage(key: string) {
    if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('Invalid preview image');
    const response = await this.authenticatedFetch(`/v1/link-preview/image/${key}`);
    if (!response.ok) throw new Error('Preview image unavailable');
    return response.blob();
  }

  async chatFileBlob(messageId: string, onProgress?: (progress: FileDownloadProgress) => void) {
    const generation = this.sessionGeneration;
    const key = `${this.user?.id ?? 'session'}:${messageId}`;
    const existing = this.fileDownloads.get(key);
    if (existing) {
      if (onProgress) {
        existing.listeners.add(onProgress);
        if (existing.progress) onProgress(existing.progress);
      }
      try {
        return await existing.promise;
      } finally {
        if (onProgress) existing.listeners.delete(onProgress);
      }
    }
    const listeners = new Set<(progress: FileDownloadProgress) => void>();
    if (onProgress) listeners.add(onProgress);
    const transfer = {
      listeners,
      progress: undefined as FileDownloadProgress | undefined,
      promise: Promise.resolve(new Blob()),
    };
    const controller = new AbortController();
    this.fileTransfers.add(controller);
    this.fileDownloads.set(key, transfer);
    transfer.promise = (async () => {
      const response = await this.authenticatedFetch(`/v1/messages/${messageId}/file`, {
        signal: controller.signal,
      });
      if (!response.ok) return decode<never>(response);
      const total = Number(response.headers.get('content-length')) || undefined;
      if (total && total > 32 * 1024 * 1024) {
        controller.abort();
        throw new Error('Use the streamed file download');
      }
      const started = performance.now();
      let received = 0;
      let reported = -Infinity;
      const publish = (force = false) => {
        const now = performance.now();
        if (!force && now - reported < 100) return;
        reported = now;
        transfer.progress = {
          received,
          total,
          bytesPerSecond: (received * 1000) / Math.max(1, now - started),
        };
        for (const listener of listeners) listener(transfer.progress);
      };
      publish(true);
      if (!response.body) {
        const blob = await response.blob();
        this.assertSession(generation);
        if (blob.size > 32 * 1024 * 1024) throw new Error('Use the streamed file download');
        received = blob.size;
        publish(true);
        return blob;
      }
      const reader = response.body.getReader();
      const chunks: Uint8Array<ArrayBuffer>[] = [];
      try {
        for (;;) {
          const { done, value } = await reader.read();
          this.assertSession(generation);
          if (done) break;
          if (received + value.byteLength > 32 * 1024 * 1024) {
            controller.abort();
            throw new Error('Use the streamed file download');
          }
          chunks.push(new Uint8Array(value));
          received += value.byteLength;
          publish();
        }
      } finally {
        reader.releaseLock();
      }
      this.assertSession(generation);
      publish(true);
      return new Blob(chunks, {
        type: response.headers.get('content-type') ?? 'application/octet-stream',
      });
    })().finally(() => {
      this.fileTransfers.delete(controller);
      if (this.fileDownloads.get(key) === transfer) this.fileDownloads.delete(key);
      listeners.clear();
    });
    return transfer.promise;
  }

  async streamChatFile(
    messageId: string,
    expectedBytes: number,
    write: (chunk: Uint8Array) => Promise<void>,
    onProgress?: (progress: FileDownloadProgress) => void,
  ) {
    if (!Number.isSafeInteger(expectedBytes) || expectedBytes < 1 || expectedBytes > 1024 ** 3)
      throw new Error('Invalid download size');
    const generation = this.sessionGeneration;
    const controller = new AbortController();
    this.fileTransfers.add(controller);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let received = 0;
    const started = performance.now();
    let reported = -Infinity;
    const touch = () => {
      clearTimeout(timeout);
      timeout = setTimeout(() => controller.abort(), 30_000);
    };
    const publish = (force = false) => {
      const now = performance.now();
      if (!force && now - reported < 100) return;
      reported = now;
      onProgress?.({
        received,
        total: expectedBytes,
        bytesPerSecond: (received * 1000) / Math.max(1, now - started),
      });
    };
    try {
      touch();
      const response = await this.authenticatedFetch(
        `/v1/messages/${encodeURIComponent(messageId)}/file`,
        { signal: controller.signal },
      );
      this.assertSession(generation);
      if (!response.ok) return await decode<never>(response);
      const declared = response.headers.get('content-length');
      if (declared !== null && Number(declared) !== expectedBytes)
        throw new Error('Download size differs from the message');
      if (!response.body) throw new Error('Streamed downloads are unavailable');
      reader = response.body.getReader();
      publish(true);
      for (;;) {
        touch();
        const { done, value } = await reader.read();
        this.assertSession(generation);
        if (controller.signal.aborted) throw new DOMException('Download aborted', 'AbortError');
        if (done) break;
        if (received + value.byteLength > expectedBytes) throw new Error('Download is too large');
        // Bound IPC memory and await each write: a 1 GiB attachment never becomes a Blob.
        for (let offset = 0; offset < value.byteLength; offset += 256 * 1024) {
          this.assertSession(generation);
          if (controller.signal.aborted) throw new DOMException('Download aborted', 'AbortError');
          touch();
          const chunk = value.subarray(offset, Math.min(value.byteLength, offset + 256 * 1024));
          await write(chunk);
          received += chunk.byteLength;
          publish();
        }
      }
      this.assertSession(generation);
      if (received !== expectedBytes) throw new Error('Download is incomplete');
      publish(true);
    } finally {
      clearTimeout(timeout);
      controller.abort();
      await reader?.cancel().catch(() => undefined);
      reader?.releaseLock();
      this.fileTransfers.delete(controller);
    }
  }

  async chatFileDownloadUrl(messageId: string) {
    const controller = new AbortController();
    this.fileTransfers.add(controller);
    const timeout = window.setTimeout(() => controller.abort(), 30_000);
    let ticket: { url: string; expiresAt: string };
    try {
      ticket = await this.request(`/v1/messages/${encodeURIComponent(messageId)}/file-download`, {
        method: 'POST',
        signal: controller.signal,
      });
    } finally {
      window.clearTimeout(timeout);
      this.fileTransfers.delete(controller);
    }
    const base = knownApiBase(ticket.url) ?? serverEndpoints.current;
    const url = new URL(ticket.url, `${base}/`);
    const expected = new URL(`${base}/v1/messages/${encodeURIComponent(messageId)}/file`);
    if (
      url.origin !== expected.origin ||
      url.pathname !== expected.pathname ||
      url.username ||
      url.password ||
      url.hash ||
      [...url.searchParams.keys()].some((key) => key !== 'download') ||
      !url.searchParams.get('download') ||
      !(Date.parse(ticket.expiresAt) > Date.now())
    )
      throw new Error('Сервер вернул некорректную ссылку на файл.');
    return url.toString();
  }

  async chatHistory<T>(chatId: string): Promise<T> {
    const path = `/v1/chats/${chatId}/messages`;
    const userId = this.user?.id;
    if (!userId) return this.request<T>(path);
    const key = `${userId}:${chatId}`;
    const pending = this.chatHistoryRequests.get(key);
    if (pending) return pending as Promise<T>;
    const request = (async () => {
      let response = await this.authenticatedFetch(path);
      if (response.status === 429) {
        const retryAfter = Number(response.headers.get('retry-after')) || 10;
        const delay = Math.min(60, Math.max(1, retryAfter)) * 1000;
        await new Promise<void>((resolve) => setTimeout(resolve, delay));
        if (this.user?.id === userId) response = await this.authenticatedFetch(path);
      }
      return decode<T>(response);
    })().finally(() => {
      if (this.chatHistoryRequests.get(key) === request) this.chatHistoryRequests.delete(key);
    });
    this.chatHistoryRequests.set(key, request);
    return request;
  }

  async gifBlob(assetId: string, variant: 'full' | 'thumbnail' = 'full') {
    if (!/^[0-9a-f-]{36}$/i.test(assetId)) throw new Error('Некорректный GIF');
    for (let attempt = 0; attempt < 3; attempt++) {
      const response = await this.authenticatedFetch(
        `/v1/gifs/assets/${assetId}${variant === 'thumbnail' ? '?variant=thumbnail' : ''}`,
      );
      if (response.status === 429 && attempt < 2) {
        await new Promise((resolve) =>
          setTimeout(
            resolve,
            Math.min(5, Math.max(1, Number(response.headers.get('retry-after')) || 2)) * 1000,
          ),
        );
        continue;
      }
      if (!response.ok) return decode<never>(response);
      return response.blob();
    }
    throw new Error('GIF временно недоступен');
  }

  async deleteAccount(password: string) {
    await this.request('/v1/me', {
      method: 'DELETE',
      body: JSON.stringify({ password, confirmation: 'УДАЛИТЬ' }),
    });
    await this.clear();
  }

  async changePassword(currentPassword: string, newPassword: string) {
    return this.request<{ changed: true }>('/v1/me/change-password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, newPassword }),
    });
  }

  async request<T>(path: string, init: RequestInit = {}, retry = true): Promise<T> {
    const generation = this.sessionGeneration;
    const response = await this.authenticatedFetch(path, init, retry);
    let result: T;
    try {
      result = await decode<T>(response);
    } catch (error) {
      const captured = this.nativeResponseContexts.get(response);
      if (captured && error && typeof error === 'object')
        this.nativeFailureContexts.set(error, captured);
      throw error;
    }
    this.assertSession(generation);
    return result;
  }

  private async authenticatedFetch(
    path: string,
    init: RequestInit = {},
    retry = true,
  ): Promise<Response> {
    const generation = this.sessionGeneration;
    if (!this.accessToken) throw new ApiError('UNAUTHORIZED', 'Требуется вход', 401);
    const native = this.nativeBinding();
    if (native) {
      const snapshot = await native.getAccess(await serverEndpoints.ready());
      this.adoptNativeAccess(snapshot, generation);
      const used = { epoch: snapshot.epoch, revision: snapshot.revision };
      const usedToken = snapshot.accessToken;
      const response = await serverEndpoints.fetch(path, {
        ...init,
        headers: {
          ...(path === '/v1/chats' ? { 'x-trlka-chat-collections': '1' } : {}),
          ...(typeof init.body === 'string' ? { 'content-type': 'application/json' } : {}),
          ...init.headers,
          authorization: `Bearer ${usedToken}`,
        },
      });
      this.assertSession(generation);
      await native.current(used);
      this.assertSession(generation);
      if (response.status === 401 && retry) {
        this.adoptNativeAccess(
          await native.getAccess(await serverEndpoints.ready(), usedToken),
          generation,
        );
        return this.authenticatedFetch(path, init, false);
      }
      this.nativeResponseContexts.set(response, used);
      return response;
    }
    const response = await serverEndpoints.fetch(path, {
      ...init,
      headers: {
        ...(path === '/v1/chats' ? { 'x-trlka-chat-collections': '1' } : {}),
        ...(typeof init.body === 'string' ? { 'content-type': 'application/json' } : {}),
        ...init.headers,
        authorization: `Bearer ${this.accessToken}`,
      },
    });
    this.assertSession(generation);
    if (response.status === 401 && retry) {
      const refreshToken = await readRefreshToken();
      this.assertSession(generation);
      if (refreshToken) {
        await this.refreshOnce(refreshToken, generation);
        this.assertSession(generation);
        return this.authenticatedFetch(path, init, false);
      }
    }
    return response;
  }

  private async publicRequest<T>(path: string, init: RequestInit = {}) {
    return decode<T>(
      await serverEndpoints.fetch(path, {
        ...init,
        headers: { 'content-type': 'application/json', ...init.headers },
      }),
    );
  }

  private refreshOnce(refreshToken: string, generation: number) {
    if (!this.refreshInFlight) {
      const attempt = this.refresh(refreshToken, undefined, generation).finally(() => {
        if (this.refreshInFlight === attempt) this.refreshInFlight = undefined;
      });
      this.refreshInFlight = attempt;
    }
    return this.refreshInFlight;
  }

  private async refresh(
    refreshToken: string,
    signal?: AbortSignal,
    generation = this.sessionGeneration,
  ) {
    const result = await this.publicRequest<{ session: SessionPayload }>('/v1/auth/refresh', {
      method: 'POST',
      body: JSON.stringify({ refreshToken }),
      signal,
    });
    await this.acceptSession(result.session, generation);
  }

  private assertSession(generation: number) {
    if (generation !== this.sessionGeneration) {
      throw new ApiError('SESSION_CHANGED', 'Сеанс изменился. Повторите действие.', 409);
    }
  }

  private beginSession() {
    for (const transfer of this.fileTransfers) transfer.abort();
    this.fileTransfers.clear();
    this.refreshInFlight = undefined;
    this.restoreInFlight = undefined;
    this.chatHistoryRequests.clear();
    this.fileDownloads.clear();
    this.qrNativeAttempts.clear();
    this.passkeyNativeAttempts.clear();
    return ++this.sessionGeneration;
  }

  private persistSession(token: string | undefined, generation: number) {
    if (usesNativeSessionCoordinator()) throw new NativeSessionError('SESSION_CHANGED', 409);
    const write = this.sessionWrites
      .catch(() => undefined)
      .then(async () => {
        if (generation === this.sessionGeneration) await storeRefreshToken(token);
      });
    this.sessionWrites = write;
    return write;
  }

  private async acceptSession(
    session: SessionPayload,
    generation: number,
    nativeEpoch?: number,
    userId?: string,
  ) {
    this.assertSession(generation);
    const native = this.nativeBinding();
    if (native) {
      if (nativeEpoch === undefined || !userId)
        throw new NativeSessionError('SESSION_CHANGED', 409);
      const snapshot = await native.commitLogin(nativeEpoch, session, userId);
      this.assertSession(generation);
      await native.current(snapshot);
      this.adoptNativeAccess(snapshot, generation);
      return;
    }
    this.accessToken = session.accessToken;
    this.accessExpiresAt = new Date(session.accessExpiresAt).getTime();
    await this.persistSession(session.refreshToken, generation);
    this.assertSession(generation);
  }

  private async clear() {
    const native = this.nativeBinding();
    if (native) {
      const expected = native.captured;
      const generation = this.beginSession();
      if (expected) await native.clear(expected, false);
      this.assertSession(generation);
      this.clearLocalNativeSession();
      return;
    }
    const generation = this.beginSession();
    this.accessToken = undefined;
    this.accessExpiresAt = 0;
    this.user = undefined;
    await this.persistSession(undefined, generation);
  }
}

export const accountClient = new AccountClient();
