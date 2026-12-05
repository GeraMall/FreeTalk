// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PLAN_LIMITS, type AccountSubscription } from '@freetalk/protocol';
import { accountClient } from './api-client';
import { useAccountSubscription } from './subscription';
import { currentFileLimit, subscriptionState } from './subscription-state';
import { signalSubscriptionRefresh } from './subscription-events';

function fixture(plus = false): AccountSubscription {
  return {
    subscription: {
      plan: plus ? 'plus' : 'basic',
      displayName: plus ? 'Trlka Plus' : 'Basic',
      status: 'active',
      source: plus ? 'admin' : 'none',
      expiresAt: plus ? new Date(Date.now() + 1000).toISOString() : null,
    },
    limits: { ...PLAN_LIMITS[plus ? 'plus' : 'basic'] },
    offer: { name: 'Trlka Plus', priceRub: 199, period: 'month', checkoutAvailable: false },
    uploads: { chunkBytes: 8388608, resumableAvailable: true },
  };
}
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  subscriptionState.set({ status: 'unavailable' });
});
describe('subscription synchronization', () => {
  it('coalesces connection notifications and does not poll every minute', async () => {
    vi.useFakeTimers();
    const request = vi.spyOn(accountClient, 'request').mockResolvedValue(fixture());
    renderHook(() => useAccountSubscription('account-a'));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(request).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(request).toHaveBeenCalledTimes(1);
    act(() => {
      signalSubscriptionRefresh();
      signalSubscriptionRefresh();
      signalSubscriptionRefresh();
    });
    await act(() => vi.advanceTimersByTimeAsync(251));
    expect(request).toHaveBeenCalledTimes(2);
  });
  it('drops expired privileges while offline without entering a retry loop', async () => {
    vi.useFakeTimers();
    const request = vi
      .spyOn(accountClient, 'request')
      .mockResolvedValueOnce(fixture(true))
      .mockRejectedValue(new TypeError('offline'));
    renderHook(() => useAccountSubscription('account-a'));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(currentFileLimit()).toBe(1024 ** 3);
    await act(() => vi.advanceTimersByTimeAsync(1021));
    expect(currentFileLimit()).toBe(20 * 1024 ** 2);
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(request).toHaveBeenCalledTimes(2);
  });
});
