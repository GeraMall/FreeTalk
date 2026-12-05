import { useEffect, useSyncExternalStore } from 'react';
import { accountSubscriptionSchema } from '@freetalk/protocol';
import { accountClient } from './api-client';
import { subscriptionState } from './subscription-state';
import { SUBSCRIPTION_REFRESH_EVENT } from './subscription-events';

let generation = 0;
let request: Promise<void> | undefined;
let requestController: AbortController | undefined;

export function refreshSubscription() {
  const before = subscriptionState.get();
  if (!before.accountId) return Promise.resolve();
  if (request) return request;
  const revision = generation;
  const controller = new AbortController();
  requestController = controller;
  const timeout = window.setTimeout(() => controller.abort(), 15_000);
  const pending = accountClient
    .request<unknown>('/v1/me/subscription', { signal: controller.signal })
    .then((result) => {
      const value = accountSubscriptionSchema.parse(result);
      if (revision === generation)
        subscriptionState.set({
          ...subscriptionState.get(),
          accountId: before.accountId,
          status: 'ready',
          value,
        });
    })
    .catch(() => {
      if (revision === generation)
        subscriptionState.set(
          before.value
            ? { ...before, status: 'ready' }
            : { ...subscriptionState.get(), accountId: before.accountId, status: 'unavailable' },
        );
    })
    .finally(() => {
      window.clearTimeout(timeout);
      if (requestController === controller) requestController = undefined;
      if (request === pending) request = undefined;
    });
  request = pending;
  return pending;
}

export function useAccountSubscription(accountId?: string) {
  const observed = useSyncExternalStore(subscriptionState.subscribe, subscriptionState.get);
  useEffect(() => {
    generation++;
    requestController?.abort();
    request = undefined;
    subscriptionState.set({ accountId, status: accountId ? 'loading' : 'unavailable' });
    if (!accountId) return;
    void refreshSubscription();
    const refresh = () => {
      if (document.visibilityState !== 'hidden') void refreshSubscription();
    };
    let queuedRefresh: number | undefined;
    const changed = () => {
      if (queuedRefresh !== undefined) window.clearTimeout(queuedRefresh);
      queuedRefresh = window.setTimeout(() => void refreshSubscription(), 250);
    };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener(SUBSCRIPTION_REFRESH_EVENT, changed);
    return () => {
      generation++;
      requestController?.abort();
      request = undefined;
      subscriptionState.set({ status: 'unavailable' });
      if (queuedRefresh !== undefined) window.clearTimeout(queuedRefresh);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener(SUBSCRIPTION_REFRESH_EVENT, changed);
    };
  }, [accountId]);
  useEffect(() => {
    const value = observed.value;
    if (
      !accountId ||
      observed.accountId !== accountId ||
      value?.subscription.lifetime ||
      !value?.subscription.expiresAt
    )
      return;
    const expires = Date.parse(value.subscription.expiresAt);
    let timer: number | undefined;
    const schedule = () => {
      const remaining = expires - Date.now();
      if (remaining <= 0) {
        // Wake subscribers at the exact deadline even when the network is down.
        subscriptionState.set({ ...subscriptionState.get() });
        void refreshSubscription();
      } else timer = window.setTimeout(schedule, Math.min(remaining + 20, 2_147_000_000));
    };
    schedule();
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [accountId, observed.accountId, observed.value]);
}

export function useSubscription() {
  return useSyncExternalStore(subscriptionState.subscribe, subscriptionState.get);
}
