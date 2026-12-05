const openSubscriptionEvent = 'trlka:open-subscription-store';

/** A local navigation request, never a checkout or an external browser link. */
export function requestSubscriptionStore() {
  window.dispatchEvent(new Event(openSubscriptionEvent));
}

export function subscribeSubscriptionStoreRequest(listener: () => void) {
  window.addEventListener(openSubscriptionEvent, listener);
  return () => window.removeEventListener(openSubscriptionEvent, listener);
}
