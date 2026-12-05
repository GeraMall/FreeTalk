import { PLAN_LIMITS, type AccountSubscription, type PlanLimits } from '@freetalk/protocol';
import type { ScreenQuality } from './video-quality';

export interface SubscriptionState {
  accountId?: string;
  status: 'loading' | 'ready' | 'unavailable';
  value?: AccountSubscription;
  roomLimits?: PlanLimits;
}

let state: SubscriptionState = { status: 'unavailable' };
const listeners = new Set<() => void>();
export const subscriptionState = {
  get: () => state,
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  set(next: SubscriptionState) {
    state = next;
    for (const listener of listeners) listener();
  },
};

export function subscriptionIsPlus(value?: AccountSubscription, now = Date.now()) {
  return Boolean(
    value?.subscription.plan === 'plus' &&
    (value.subscription.lifetime === true ||
      (value.subscription.expiresAt && Date.parse(value.subscription.expiresAt) > now)),
  );
}

export function currentPlanLimits() {
  const value = state.value;
  if (state.status !== 'ready' || !value) return state.roomLimits;
  // Expiry is checked at use time, even if a background tab has not refreshed yet.
  return subscriptionIsPlus(value) ? PLAN_LIMITS.plus : PLAN_LIMITS.basic;
}

export function setRoomPlanLimits(roomLimits?: PlanLimits) {
  subscriptionState.set({ ...state, roomLimits });
}

export function limitScreenQuality<T extends ScreenQuality>(quality: T): T {
  const limits = currentPlanLimits();
  if (!limits) return quality; // An older API keeps its existing capabilities.
  return {
    ...quality,
    screenResolution:
      limits.maxScreenHeight < 1080
        ? '720p'
        : limits.maxScreenHeight < 1440 && quality.screenResolution === '1440p'
          ? '1080p'
          : quality.screenResolution,
    screenFrameRate: Math.min(quality.screenFrameRate, limits.maxScreenFps) as T['screenFrameRate'],
  };
}

export function currentFileLimit() {
  return currentPlanLimits()?.maxFileBytes ?? 30 * 1024 * 1024;
}

export function fileLimitLabel(bytes: number) {
  return bytes >= 1024 ** 3 ? '1 ГБ' : `${Math.floor(bytes / 1024 ** 2)} МБ`;
}
