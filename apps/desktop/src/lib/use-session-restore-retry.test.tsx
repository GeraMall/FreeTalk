// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ApiError, RetryableSessionRestoreError } from './api-client';
import { useSessionRestoreRetry } from './use-session-restore-retry';

let online = true;
let visibility: DocumentVisibilityState = 'visible';
const failure = () =>
  new RetryableSessionRestoreError('preflight', new TypeError('Failed to fetch'));
type State = { failed: boolean; busy: boolean; error: unknown };
const failed = (): State => ({ failed: true, busy: false, error: failure() });
const busy: State = { failed: false, busy: true, error: undefined };
const ready: State = { failed: false, busy: false, error: undefined };

beforeEach(() => {
  vi.useFakeTimers();
  online = true;
  visibility = 'visible';
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => online);
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function harness(initial = failed()) {
  const retry = vi.fn(() => true);
  const view = renderHook((state: State) => useSessionRestoreRetry({ ...state, retry }), {
    initialProps: initial,
  });
  return {
    ...view,
    retry,
    failAgain() {
      view.rerender(busy);
      view.rerender(failed());
    },
  };
}

it('backs off only after a completed safe failure and never overlaps an unresolved attempt', () => {
  const view = harness();
  act(() => vi.advanceTimersByTime(4_999));
  expect(view.retry).not.toHaveBeenCalled();
  act(() => vi.advanceTimersByTime(1));
  expect(view.retry).toHaveBeenCalledTimes(1);
  act(() => {
    window.dispatchEvent(new Event('online'));
    vi.advanceTimersByTime(60_000);
    view.result.current();
  });
  expect(view.retry).toHaveBeenCalledTimes(1);
  view.failAgain();
  act(() => vi.advanceTimersByTime(9_999));
  expect(view.retry).toHaveBeenCalledTimes(1);
  act(() => vi.advanceTimersByTime(1));
  expect(view.retry).toHaveBeenCalledTimes(2);
});

it('pauses hidden and offline windows and resumes only while visible and online', () => {
  const view = harness();
  act(() => {
    visibility = 'hidden';
    document.dispatchEvent(new Event('visibilitychange'));
    vi.advanceTimersByTime(60_000);
    window.dispatchEvent(new Event('online'));
  });
  expect(view.retry).not.toHaveBeenCalled();
  act(() => {
    online = false;
    visibility = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
    vi.advanceTimersByTime(60_000);
  });
  expect(view.retry).not.toHaveBeenCalled();
  act(() => {
    online = true;
    window.dispatchEvent(new Event('online'));
  });
  expect(view.retry).toHaveBeenCalledTimes(1);
});

it('caps automatic attempts at eight and lets an immediate manual retry start a new budget', () => {
  const view = harness();
  for (const [index, delay] of [
    5_000, 10_000, 20_000, 40_000, 60_000, 60_000, 60_000, 60_000,
  ].entries()) {
    act(() => vi.advanceTimersByTime(delay));
    expect(view.retry).toHaveBeenCalledTimes(index + 1);
    view.failAgain();
  }
  act(() => {
    vi.advanceTimersByTime(600_000);
    window.dispatchEvent(new Event('online'));
    document.dispatchEvent(new Event('visibilitychange'));
  });
  expect(view.retry).toHaveBeenCalledTimes(8);
  act(() => view.result.current());
  expect(view.retry).toHaveBeenCalledTimes(9);
  view.failAgain();
  act(() => vi.advanceTimersByTime(5_000));
  expect(view.retry).toHaveBeenCalledTimes(10);
});

it.each([
  new TypeError('Failed to fetch'),
  new ApiError('UNAUTHORIZED', 'Rejected', 401),
  new ApiError('UNAVAILABLE', 'Ambiguous refresh POST', 503),
  new ApiError('SESSION_CHANGED', 'Account changed', 409),
  'secure_session_get failed',
])(
  'does not automatically retry an unclassified, authentication, storage or ambiguous refresh failure (%s)',
  (error) => {
    const view = harness({ failed: true, busy: false, error });
    act(() => {
      vi.advanceTimersByTime(600_000);
      window.dispatchEvent(new Event('online'));
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(view.retry).not.toHaveBeenCalled();
    act(() => view.result.current());
    expect(view.retry).toHaveBeenCalledTimes(1);
  },
);

it('cancels a queued retry after success or disposal', () => {
  const healthy = harness();
  healthy.rerender(ready);
  act(() => vi.advanceTimersByTime(60_000));
  expect(healthy.retry).not.toHaveBeenCalled();
  healthy.unmount();
  const disposed = harness();
  disposed.unmount();
  act(() => {
    window.dispatchEvent(new Event('online'));
    document.dispatchEvent(new Event('visibilitychange'));
    vi.advanceTimersByTime(60_000);
  });
  expect(disposed.retry).not.toHaveBeenCalled();
});
