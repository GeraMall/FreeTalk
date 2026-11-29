// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const invoke = vi.hoisted(() => vi.fn());
const listen = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen }));
import { MacBackgroundCalls } from './macos-background-calls';
const user = '11111111-1111-4111-8111-111111111111';
const id = '22222222-2222-4222-8222-222222222222';
const status = { supported: true, managed: true, authorization: 'authorized' };
let listeners: Map<string, (event: { payload: unknown }) => void>;
let stops: ReturnType<typeof vi.fn>[];
beforeEach(() => {
  vi.stubGlobal('__TAURI_INTERNALS__', {});
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  invoke.mockReset();
  invoke.mockResolvedValue(status);
  listen.mockReset();
  listeners = new Map();
  stops = [];
  listen.mockImplementation(async (name, callback) => {
    listeners.set(name, callback);
    const stop = vi.fn();
    stops.push(stop);
    return stop;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('installs native action listeners before enabling a user account and updates sound settings', async () => {
  const calls = new MacBackgroundCalls();
  await calls.start(user, { incomingCallSound: true, outputVolume: 0.7 }, vi.fn(), vi.fn());
  expect(listen.mock.invocationCallOrder[1]).toBeLessThan(invoke.mock.invocationCallOrder[0]);
  expect(calls.managed).toBe(true);
  calls.update({ incomingCallSound: false, outputVolume: 3 });
  await vi.waitFor(() =>
    expect(invoke).toHaveBeenLastCalledWith('macos_call_notifications_configure', {
      userId: user,
      soundEnabled: false,
      volume: 1,
    }),
  );
  calls.stop();
  await vi.waitFor(() =>
    expect(invoke).toHaveBeenLastCalledWith('macos_call_notifications_configure', {
      userId: null,
      soundEnabled: false,
      volume: 0,
    }),
  );
  expect(stops.every((stop) => stop.mock.calls.length === 1)).toBe(true);
});

it('ignores malformed actions and callbacks captured before logout', async () => {
  const calls = new MacBackgroundCalls(),
    action = vi.fn(),
    resume = vi.fn();
  await calls.start(user, { incomingCallSound: true, outputVolume: 1 }, action, resume);
  const callback = listeners.get('macos-incoming-call-action')!;
  callback({ payload: { invitationId: '../room', action: 'accept' } });
  callback({ payload: { invitationId: id, action: 'unknown' } });
  expect(action).not.toHaveBeenCalled();
  callback({ payload: { invitationId: id, action: 'accept' } });
  expect(action).toHaveBeenCalledWith({ invitationId: id, action: 'accept' });
  calls.stop();
  callback({ payload: { invitationId: id, action: 'decline' } });
  listeners.get('macos-call-notifications-resume')!({ payload: { reason: 'unlock' } });
  expect(action).toHaveBeenCalledTimes(1);
  expect(resume).not.toHaveBeenCalled();
});

it('does not enable a stale account when its native configure finishes after logout', async () => {
  let complete!: (value: typeof status) => void;
  invoke.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  );
  const calls = new MacBackgroundCalls();
  const started = calls.start(user, { incomingCallSound: true, outputVolume: 1 }, vi.fn(), vi.fn());
  await vi.waitFor(() => expect(complete).toBeTypeOf('function'));
  calls.stop();
  complete(status);
  expect(await started).toBe(false);
  expect(calls.managed).toBe(false);
  await vi.waitFor(() =>
    expect(invoke).toHaveBeenLastCalledWith('macos_call_notifications_configure', {
      userId: null,
      soundEnabled: false,
      volume: 0,
    }),
  );
});

it('does not prompt while hidden and retries permission after a foreground activation', async () => {
  invoke.mockResolvedValue({ ...status, authorization: 'not-determined' });
  const focus = vi.mocked(document.hasFocus);
  focus.mockReturnValue(false);
  const calls = new MacBackgroundCalls();
  await calls.start(user, { incomingCallSound: true, outputVolume: 1 }, vi.fn(), vi.fn());
  expect(invoke).toHaveBeenCalledTimes(1);
  focus.mockReturnValue(true);
  listeners.get('macos-call-notifications-resume')!({ payload: { reason: 'activated' } });
  await vi.waitFor(() =>
    expect(invoke).toHaveBeenCalledWith('macos_call_notifications_permission', { request: true }),
  );
  calls.stop();
});

it('preserves native resume reasons so activation does not replace a live incoming socket', async () => {
  const calls = new MacBackgroundCalls();
  const resume = vi.fn();
  await calls.start(user, { incomingCallSound: true, outputVolume: 1 }, vi.fn(), resume);
  const callback = listeners.get('macos-call-notifications-resume')!;
  for (const reason of ['activated', 'unlock', 'wake']) {
    callback({ payload: { reason } });
    expect(resume).toHaveBeenLastCalledWith(reason);
  }
  callback({ payload: { reason: 'unknown' } });
  expect(resume).toHaveBeenCalledTimes(3);
  calls.stop();
});

it('requests consent on first renderer focus even if native app activation occurred before startup', async () => {
  invoke.mockResolvedValue({ ...status, authorization: 'not-determined' });
  const focus = vi.mocked(document.hasFocus);
  focus.mockReturnValue(false);
  const calls = new MacBackgroundCalls();
  await calls.start(user, { incomingCallSound: true, outputVolume: 1 }, vi.fn(), vi.fn());
  expect(invoke).toHaveBeenCalledTimes(1);
  focus.mockReturnValue(true);
  document.dispatchEvent(new Event('pointerdown'));
  await vi.waitFor(() =>
    expect(invoke).toHaveBeenCalledWith('macos_call_notifications_permission', { request: true }),
  );
  calls.stop();
  await vi.waitFor(() =>
    expect(invoke).toHaveBeenLastCalledWith('macos_call_notifications_configure', {
      userId: null,
      soundEnabled: false,
      volume: 0,
    }),
  );
  invoke.mockClear();
  window.dispatchEvent(new Event('focus'));
  document.dispatchEvent(new Event('pointerdown'));
  expect(invoke).not.toHaveBeenCalled();
});

it('cleans up a partially installed listener if the other native listener fails', async () => {
  const stop = vi.fn();
  listen
    .mockReset()
    .mockResolvedValueOnce(stop)
    .mockRejectedValueOnce(new Error('bridge unavailable'));
  const calls = new MacBackgroundCalls();
  expect(
    await calls.start(user, { incomingCallSound: true, outputVolume: 1 }, vi.fn(), vi.fn()),
  ).toBe(false);
  expect(stop).toHaveBeenCalledOnce();
  expect(invoke).not.toHaveBeenCalled();
});

it('leaves other platforms and browsers on their existing call path', async () => {
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32');
  const calls = new MacBackgroundCalls();
  expect(
    await calls.start(user, { incomingCallSound: true, outputVolume: 1 }, vi.fn(), vi.fn()),
  ).toBe(false);
  calls.stop();
  expect(invoke).not.toHaveBeenCalled();
  expect(listen).not.toHaveBeenCalled();
});
