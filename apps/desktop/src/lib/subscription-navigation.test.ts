// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import {
  requestSubscriptionStore,
  subscribeSubscriptionStoreRequest,
} from './subscription-navigation';

it('only notifies mounted listeners and never queues navigation for a later account', () => {
  requestSubscriptionStore();
  const first = vi.fn(),
    stop = subscribeSubscriptionStoreRequest(first);
  expect(first).not.toHaveBeenCalled();
  requestSubscriptionStore();
  expect(first).toHaveBeenCalledOnce();
  stop();
  requestSubscriptionStore();
  expect(first).toHaveBeenCalledOnce();
  const next = vi.fn(),
    dispose = subscribeSubscriptionStoreRequest(next);
  expect(next).not.toHaveBeenCalled();
  dispose();
});
