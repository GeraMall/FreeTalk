export const SUBSCRIPTION_REFRESH_EVENT = 'trlka:subscription-refresh';

export function signalSubscriptionRefresh() {
  window.dispatchEvent(new Event(SUBSCRIPTION_REFRESH_EVENT));
}
