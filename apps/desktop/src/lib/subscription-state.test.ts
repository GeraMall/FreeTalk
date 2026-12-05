import { afterEach, describe, expect, it } from 'vitest';
import { PLAN_LIMITS, type AccountSubscription } from '@freetalk/protocol';
import {
  currentFileLimit,
  limitScreenQuality,
  subscriptionIsPlus,
  subscriptionState,
} from './subscription-state';

export function subscriptionFixture(plan: 'basic' | 'plus' = 'plus'): AccountSubscription {
  return {
    subscription: {
      plan,
      displayName: plan === 'plus' ? 'Trlka Plus' : 'Basic',
      expiresAt: plan === 'plus' ? new Date(Date.now() + 86_400_000).toISOString() : null,
      source: plan === 'plus' ? 'admin' : 'none',
      status: 'active',
    },
    limits: { ...PLAN_LIMITS[plan] },
    offer: { name: 'Trlka Plus', priceRub: 199, period: 'month', checkoutAvailable: false },
    uploads: { chunkBytes: 8_388_608, resumableAvailable: true },
  };
}

afterEach(() => subscriptionState.set({ status: 'unavailable' }));
describe('account plan limits', () => {
  it('clamps an old saved 2K/60 preference for Basic without changing camera settings', () => {
    subscriptionState.set({ status: 'ready', value: subscriptionFixture('basic') });
    expect(
      limitScreenQuality({
        screenResolution: '1440p',
        screenFrameRate: 60,
        screenContentMode: 'text',
        cameraDeviceId: 'camera-a',
      }),
    ).toEqual({
      screenResolution: '720p',
      screenFrameRate: 30,
      screenContentMode: 'text',
      cameraDeviceId: 'camera-a',
    });
    expect(currentFileLimit()).toBe(20 * 1024 ** 2);
  });
  it('removes expired Plus privileges even before the next API refresh', () => {
    const value = subscriptionFixture();
    value.subscription.expiresAt = new Date(Date.now() - 1).toISOString();
    subscriptionState.set({ status: 'ready', value });
    expect(subscriptionIsPlus(value)).toBe(false);
    expect(
      limitScreenQuality({
        screenResolution: '1440p',
        screenFrameRate: 60,
        screenContentMode: 'video',
      }).screenResolution,
    ).toBe('720p');
    expect(currentFileLimit()).toBe(20 * 1024 ** 2);
  });
  it('preserves supported full quality for a current Plus account', () => {
    subscriptionState.set({ status: 'ready', value: subscriptionFixture() });
    expect(
      limitScreenQuality({
        screenResolution: '1440p',
        screenFrameRate: 60,
        screenContentMode: 'balanced',
      }),
    ).toEqual({ screenResolution: '1440p', screenFrameRate: 60, screenContentMode: 'balanced' });
    expect(currentFileLimit()).toBe(1024 ** 3);
  });
  it('keeps an explicitly granted lifetime plan without inventing a distant expiry', () => {
    const value = subscriptionFixture();
    value.subscription.expiresAt = null;
    value.subscription.lifetime = true;
    subscriptionState.set({ status: 'ready', value });
    expect(subscriptionIsPlus(value, Date.now() + 365 * 100 * 86_400_000)).toBe(true);
    expect(currentFileLimit()).toBe(1024 ** 3);
  });
  it('keeps existing capabilities when talking to an older server', () => {
    expect(
      limitScreenQuality({
        screenResolution: '1440p',
        screenFrameRate: 60,
        screenContentMode: 'text',
      }).screenFrameRate,
    ).toBe(60);
    expect(currentFileLimit()).toBe(30 * 1024 ** 2);
  });
});
