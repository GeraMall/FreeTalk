// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { NativeAccessSnapshot } from './native-auth-session';

const bridge = vi.hoisted(() => ({
  invoke: vi.fn(),
  listeners: new Set<() => void>(),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: bridge.invoke }));
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (_name: string, callback: () => void) => {
    bridge.listeners.add(callback);
    return () => bridge.listeners.delete(callback);
  }),
}));
vi.hoisted(() => vi.stubEnv('VITE_API_URL', 'http://127.0.0.1:8790'));

import { AccountClient } from './api-client';
import { NativeSessionBinding } from './native-auth-session';

const user = (id = 'account-a') => ({
  id,
  displayName: id,
  username: id,
  email: `${id}@example.invalid`,
  emailVerified: true,
  avatarUrl: null,
  registeredAt: '2026-01-01T00:00:00Z',
});
const session = (id: string) => ({
  accessToken: `access-${id}`,
  refreshToken: `refresh-${id}`,
  accessExpiresAt: new Date(Date.now() + 900_000).toISOString(),
  refreshExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
});
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** A native RPC contract fake. Native transport/recovery itself is covered by Rust regressions. */
class Coordinator {
  epoch = 0;
  revision = 0;
  vault = 'refresh-account-a';
  userId = 'account-a';
  snapshot?: NativeAccessSnapshot;
  refreshes = 0;
  deliverEvents = true;
  failure?: string;
  clearFailure = false;
  delayClearAck?: ReturnType<typeof deferred<unknown>>;
  changed() {
    if (this.deliverEvents) bridge.listeners.forEach((listener) => listener());
  }
  state() {
    return { epoch: this.epoch, revision: this.revision, hasSession: !!this.vault };
  }
  reject(code: string, status = 409): never {
    throw { code, status, retryable: false, epoch: this.epoch, revision: this.revision };
  }
  async invoke(command: string, args: Record<string, unknown>) {
    if (command.startsWith('secure_session_'))
      throw new Error('Legacy credential RPC must not run');
    if (command === 'session_native_state') return this.state();
    if (command === 'session_native_begin_login') {
      if (args.expectedEpoch !== undefined && args.expectedEpoch !== this.epoch)
        this.reject('SESSION_CHANGED');
      this.epoch++;
      this.snapshot = undefined;
      this.changed();
      return this.state();
    }
    if (args.expectedEpoch !== this.epoch) this.reject('SESSION_CHANGED');
    if (command === 'session_native_access') {
      if (this.failure) this.reject(this.failure, 503);
      if (!this.vault) this.reject('UNAUTHORIZED', 401);
      if (!this.snapshot || args.rejectedAccessToken === this.snapshot.accessToken) {
        this.refreshes++;
        this.revision++;
        this.vault = `refresh-${this.userId}-${this.refreshes}`;
        const payload = session(`${this.userId}-${this.refreshes}`);
        this.snapshot = {
          accessToken: payload.accessToken,
          accessExpiresAt: payload.accessExpiresAt,
          refreshExpiresAt: payload.refreshExpiresAt,
          epoch: this.epoch,
          revision: this.revision,
          userId: this.userId,
        };
      }
      return { ...this.snapshot };
    }
    if (command === 'session_native_commit_login') {
      const payload = args.session as ReturnType<typeof session>;
      this.vault = payload.refreshToken;
      this.userId = args.userId as string;
      this.epoch++;
      this.revision++;
      this.snapshot = {
        accessToken: payload.accessToken,
        accessExpiresAt: payload.accessExpiresAt,
        refreshExpiresAt: payload.refreshExpiresAt,
        epoch: this.epoch,
        revision: this.revision,
        userId: this.userId,
      };
      this.changed();
      return { ...this.snapshot };
    }
    if (command === 'session_native_bind_user') {
      if (args.expectedRevision !== this.revision || args.userId !== this.userId)
        this.reject('SESSION_CHANGED');
      return this.state();
    }
    if (command === 'session_native_clear') {
      if (args.expectedRevision !== undefined && args.expectedRevision !== this.revision)
        this.reject('SESSION_CHANGED');
      if (this.clearFailure) this.reject('STORAGE_FAILED', 503);
      this.vault = '';
      this.snapshot = undefined;
      this.epoch++;
      this.revision++;
      this.changed();
      const result = this.state();
      if (this.delayClearAck) {
        await this.delayClearAck.promise;
      }
      return result;
    }
    throw new Error(`Unexpected RPC ${command}`);
  }
}

let coordinator: Coordinator;
let http: ReturnType<typeof vi.fn>;
beforeEach(() => {
  vi.stubGlobal('__TAURI_INTERNALS__', {});
  bridge.listeners.clear();
  bridge.invoke.mockReset();
  coordinator = new Coordinator();
  bridge.invoke.mockImplementation((command, args = {}) => coordinator.invoke(command, args));
  http = vi.fn(async (url: string) => {
    if (url.endsWith('/v1/me')) return json({ user: user(coordinator.userId) });
    if (url.endsWith('/v1/auth/login'))
      return json({ user: user('account-b'), session: session('account-b') });
    if (url.endsWith('/v1/auth/logout')) return json({ ok: true });
    throw new Error(`Unexpected HTTP ${url}`);
  });
  vi.stubGlobal('fetch', http);
});
afterEach(() => {
  bridge.listeners.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('shares one native access snapshot across the main and placeholder clients without legacy writes', async () => {
  const main = new AccountClient(),
    placeholder = new AccountClient();
  await expect(Promise.all([main.restore(), placeholder.restore()])).resolves.toHaveLength(2);
  expect(main.user?.id).toBe('account-a');
  expect(placeholder.user?.id).toBe('account-a');
  expect(coordinator.refreshes).toBe(1);
  expect(http.mock.calls.every(([url]) => !String(url).includes('/auth/refresh'))).toBe(true);
  expect(
    bridge.invoke.mock.calls.some(([command]) => String(command).startsWith('secure_session_')),
  ).toBe(false);
});

it('accepts its own begin/commit events before IPC acknowledgement and uses the returned second epoch', async () => {
  const client = new AccountClient();
  await expect(client.login('b', 'synthetic-password')).resolves.toMatchObject({ id: 'account-b' });
  expect(coordinator.epoch).toBe(2);
  expect(client.user?.id).toBe('account-b');
  expect(await client.realtimeAccessToken()).toBe('access-account-b');
  const begin =
    bridge.invoke.mock.invocationCallOrder[
      bridge.invoke.mock.calls.findIndex(([name]) => name === 'session_native_begin_login')
    ];
  expect(begin).toBeLessThan(http.mock.invocationCallOrder[0]);
});

it('ignores a delayed old event-state acknowledgement after a newer local commit', async () => {
  const invalidated = vi.fn();
  const binding = new NativeSessionBinding(invalidated);
  await binding.bootstrap();
  const oldState = coordinator.state();
  const delayed = deferred<unknown>();
  bridge.invoke.mockImplementationOnce(() => delayed.promise);
  coordinator.changed();
  const beginning = binding.beginLogin(0);
  await vi.waitFor(() => expect(coordinator.epoch).toBe(1));
  const committing = binding.commitLogin(1, session('account-b'), 'account-b');
  await vi.waitFor(() => expect(coordinator.epoch).toBe(2));
  delayed.resolve(oldState);
  await beginning;
  await expect(committing).resolves.toMatchObject({ epoch: 2, userId: 'account-b' });
  expect(invalidated).not.toHaveBeenCalled();
  await expect(binding.current()).resolves.toMatchObject({ epoch: 2 });
  binding.dispose();
});

it('clears only old local UI after another window switches accounts and rejects delayed old responses', async () => {
  const main = new AccountClient(),
    other = new AccountClient();
  await main.restore();
  const old = deferred<Response>();
  http.mockImplementationOnce(() => old.promise);
  const pending = main.request('/v1/old-profile').catch((error: unknown) => error);
  await vi.waitFor(() => expect(http).toHaveBeenCalledTimes(2));
  const invalidated = vi.fn();
  main.subscribeSessionInvalidation(invalidated);
  await other.login('b', 'synthetic-password');
  await vi.waitFor(() => expect(invalidated).toHaveBeenCalled());
  old.resolve(json({ code: 'UNAUTHORIZED' }, 403));
  expect(await pending).toMatchObject({ code: 'SESSION_CHANGED' });
  expect(main.user).toBeUndefined();
  expect(other.user?.id).toBe('account-b');
  expect(coordinator.vault).toBe('refresh-account-b');
  expect(bridge.invoke.mock.calls.filter(([name]) => name === 'session_native_clear')).toHaveLength(
    0,
  );
  await expect(main.restore()).rejects.toMatchObject({ code: 'SESSION_CHANGED' });
});

it('cannot erase a newer same-epoch rotation using a delayed profile403', async () => {
  coordinator.deliverEvents = false;
  const first = new AccountClient();
  const slow = deferred<Response>();
  http.mockImplementationOnce(() => slow.promise);
  const restoring = first.restore().catch((error: unknown) => error);
  await vi.waitFor(() => expect(http).toHaveBeenCalledOnce());
  const other = new AccountClient();
  await other.restore();
  http
    .mockResolvedValueOnce(json({ code: 'UNAUTHORIZED' }, 401))
    .mockResolvedValueOnce(json({ ok: true }));
  await other.request('/v1/force-refresh');
  expect(coordinator.revision).toBe(2);
  const currentVault = coordinator.vault;
  slow.resolve(json({ code: 'FORBIDDEN' }, 403));
  expect(await restoring).toMatchObject({ code: 'SESSION_CHANGED' });
  expect(coordinator.vault).toBe(currentVault);
  const clear = bridge.invoke.mock.calls.find(([name]) => name === 'session_native_clear');
  expect(clear?.[1]).toMatchObject({ expectedEpoch: 0, expectedRevision: 1 });
});

it('invalidates a fresh placeholder that bootstrapped the old account during a pending login', async () => {
  const main = new AccountClient();
  await main.restore();
  const loginReply = deferred<Response>();
  http.mockImplementationOnce(() => loginReply.promise);
  const signingIn = main.login('b', 'synthetic-password');
  await vi.waitFor(() => expect(coordinator.epoch).toBe(1));
  const placeholder = new AccountClient();
  await placeholder.restore();
  expect(placeholder.user?.id).toBe('account-a');
  loginReply.resolve(json({ user: user('account-b'), session: session('account-b') }));
  await signingIn;
  await vi.waitFor(() => expect(placeholder.user).toBeUndefined());
  await expect(placeholder.restore()).rejects.toMatchObject({ code: 'SESSION_CHANGED' });
  expect(main.user?.id).toBe('account-b');
  expect(coordinator.vault).toBe('refresh-account-b');
});

it('keeps pending QR polls read-only and rejects an approved old QR after another login', async () => {
  http.mockImplementationOnce(async () =>
    json({ challenge: 'challenge', pollToken: 'poll', expiresIn: 60 }),
  );
  const qr = new AccountClient();
  const signal = new AbortController().signal;
  await qr.startQrLogin(signal);
  http.mockResolvedValueOnce(json({ status: 'pending' }));
  await expect(qr.redeemQrLogin('poll', signal)).resolves.toMatchObject({ status: 'pending' });
  expect(coordinator.epoch).toBe(0);
  expect(bridge.invoke.mock.calls.some(([name]) => name === 'session_native_begin_login')).toBe(
    false,
  );
  const oldReply = deferred<Response>();
  http.mockImplementationOnce(() => oldReply.promise);
  const redeeming = qr.redeemQrLogin('poll', signal).catch((error: unknown) => error);
  await vi.waitFor(() => expect(http).toHaveBeenCalledTimes(3));
  const other = new AccountClient();
  await other.login('b', 'synthetic-password');
  oldReply.resolve(
    json({ status: 'approved', user: user('account-a'), session: session('account-a') }),
  );
  expect(await redeeming).toMatchObject({ code: 'SESSION_CHANGED' });
  expect(coordinator.vault).toBe('refresh-account-b');
  expect(qr.user).toBeUndefined();
});

it('does not let a late passkey result overwrite another window login', async () => {
  http.mockResolvedValueOnce(json({ state: 'fixture-passkey', options: {} }));
  const passkey = new AccountClient();
  await passkey.startPasskeyLogin();
  expect(coordinator.epoch).toBe(0);
  const lateReply = deferred<Response>();
  http.mockImplementationOnce(() => lateReply.promise);
  const finishing = passkey
    .finishPasskeyLogin('fixture-passkey', {} as never)
    .catch((error: unknown) => error);
  await vi.waitFor(() => expect(http).toHaveBeenCalledTimes(2));
  await new AccountClient().login('b', 'synthetic-password');
  lateReply.resolve(json({ user: user('account-a'), session: session('account-a') }));
  expect(await finishing).toMatchObject({ code: 'SESSION_CHANGED' });
  expect(passkey.user).toBeUndefined();
  expect(coordinator.vault).toBe('refresh-account-b');
});

it('preserves credentials after an uncertain refresh and refuses a stale re-login button after recovery', async () => {
  coordinator.failure = 'REFRESH_UNCERTAIN';
  const client = new AccountClient();
  const failure = await client.restore().catch((error: unknown) => error);
  expect(client.canRestartSavedLogin(failure)).toBe(true);
  expect(coordinator.vault).toBe('refresh-account-a');
  coordinator.failure = undefined;
  await new AccountClient().restore();
  const current = coordinator.vault;
  await expect(client.restartSavedLogin(failure)).rejects.toMatchObject({
    code: 'SESSION_CHANGED',
  });
  expect(coordinator.vault).toBe(current);
});

it('keeps the OS credential when a user-requested re-login cannot delete a locked vault', async () => {
  coordinator.failure = 'REFRESH_UNCERTAIN';
  const client = new AccountClient();
  const failure = await client.restore().catch((error: unknown) => error);
  coordinator.clearFailure = true;
  await expect(client.restartSavedLogin(failure)).rejects.toMatchObject({ code: 'STORAGE_FAILED' });
  expect(coordinator.vault).toBe('refresh-account-a');
});

it('does not roll back a successful newer local login when an older logout acknowledgement is delayed', async () => {
  const client = new AccountClient();
  await client.restore();
  coordinator.delayClearAck = deferred();
  const leaving = client.logout().catch((error: unknown) => error);
  await vi.waitFor(() => expect(coordinator.vault).toBe(''));
  await client.login('b', 'synthetic-password');
  coordinator.delayClearAck.resolve(undefined);
  expect(await leaving).toMatchObject({ code: 'SESSION_CHANGED' });
  expect(client.user?.id).toBe('account-b');
  expect(coordinator.vault).toBe('refresh-account-b');
});

it.each(['SERVER_UNAVAILABLE', 'STORAGE_FAILED'])(
  'never clears or replays legacy refresh for native %s',
  async (code) => {
    coordinator.failure = code;
    const client = new AccountClient();
    await expect(client.restore()).rejects.toMatchObject({ code });
    expect(coordinator.vault).toBe('refresh-account-a');
    expect(http).not.toHaveBeenCalled();
    expect(bridge.invoke.mock.calls.some(([name]) => name === 'session_native_clear')).toBe(false);
  },
);

it('rebinds a reused placeholder only through an explicit matching new-call epoch', async () => {
  const main = new AccountClient(),
    placeholder = new AccountClient();
  await Promise.all([main.restore(), placeholder.restore()]);
  await main.login('b', 'synthetic-password');
  await vi.waitFor(() => expect(placeholder.user).toBeUndefined());
  await expect(placeholder.restore()).rejects.toMatchObject({ code: 'SESSION_CHANGED' });
  await placeholder.resetNativeView(2);
  await expect(placeholder.restore()).resolves.toMatchObject({ id: 'account-b' });
  expect(coordinator.vault).toBe('refresh-account-b');
  expect(bridge.invoke.mock.calls.some(([name]) => name === 'session_native_clear')).toBe(false);
});

it('refuses a delayed new-call owner after another login and keeps its new credential intact', async () => {
  const main = new AccountClient(),
    placeholder = new AccountClient();
  await main.login('b', 'synthetic-password');
  const epoch = await main.callOwnerEpoch();
  await main.login('b', 'synthetic-password');
  const current = coordinator.vault;
  await expect(placeholder.resetNativeView(epoch)).rejects.toMatchObject({
    code: 'SESSION_CHANGED',
  });
  await expect(placeholder.restore()).rejects.toMatchObject({ code: 'SESSION_CHANGED' });
  expect(placeholder.user).toBeUndefined();
  expect(coordinator.vault).toBe(current);
});

it('permits a guest call owner at epoch zero without refreshing or storing a login', async () => {
  coordinator.vault = '';
  const guest = new AccountClient();
  expect(await guest.callOwnerEpoch()).toBe(0);
  await guest.resetNativeView(0);
  expect(await guest.restore()).toBeNull();
  expect(coordinator.refreshes).toBe(0);
  expect(http).not.toHaveBeenCalled();
});

it('uses the Linux IPC envelope and preserves typed failures without touching legacy credentials', async () => {
  vi.unstubAllGlobals();
  vi.stubGlobal('fetch', http);
  const linuxInvoke = vi.fn(async (command: string, args: Record<string, unknown>) => {
    try {
      return { ok: true, value: await coordinator.invoke(command, args) };
    } catch (error) {
      return { ok: false, error };
    }
  });
  vi.stubGlobal('trlkaLinuxDesktop', {
    session: {
      invoke: linuxInvoke,
      onChanged: (callback: () => void) => {
        bridge.listeners.add(callback);
        return () => bridge.listeners.delete(callback);
      },
    },
  });
  const linux = new AccountClient();
  await expect(linux.restore()).resolves.toMatchObject({ id: 'account-a' });
  expect(linuxInvoke).toHaveBeenCalledWith(
    'session_native_access',
    expect.objectContaining({ expectedEpoch: 0 }),
  );
  expect(bridge.invoke).not.toHaveBeenCalled();
  coordinator.failure = 'STORAGE_FAILED';
  await expect(linux.request('/v1/me')).rejects.toMatchObject({ code: 'STORAGE_FAILED' });
  expect(coordinator.vault).toContain('refresh-account-a');
});
