import { useEffect, useSyncExternalStore } from 'react';
import { accountSubscriptionSchema } from '@freetalk/protocol';
import { accountClient } from './api-client';
import { subscriptionState } from './subscription-state';

let generation = 0;
let request: Promise<void> | undefined;

export function refreshSubscription() {
  const before = subscriptionState.get();
  if (!before.accountId) return Promise.resolve();
  if (request) return request;
  const revision = generation;
  const pending = accountClient
    .request<unknown>('/v1/me/subscription')
    .then((result) => {
      const value = accountSubscriptionSchema.parse(result);
      if (revision === generation)
        subscriptionState.set({ accountId: before.accountId, status: 'ready', value });
    })
    .catch(() => {
      if (revision === generation)
        subscriptionState.set(
          before.value
            ? { ...before, status: 'ready' }
            : { accountId: before.accountId, status: 'unavailable' },
        );
    })
    .finally(() => {
      if (request === pending) request = undefined;
    });
  request = pending;
  return pending;
}

export function useAccountSubscription(accountId?: string) {
  useEffect(() => {
    generation++;
    request = undefined;
    subscriptionState.set({ accountId, status: accountId ? 'loading' : 'unavailable' });
    if (!accountId) return;
    void refreshSubscription();
    const refresh = () => {
      if (document.visibilityState !== 'hidden') void refreshSubscription();
    };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    // Also remove expired privileges while the user keeps the app open.
    const timer = window.setInterval(refresh, 60_000);
    return () => {
      generation++;
      request = undefined;
      subscriptionState.set({ status: 'unavailable' });
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [accountId]);
}

export function useSubscription() {
  return useSyncExternalStore(subscriptionState.subscribe, subscriptionState.get);
}
