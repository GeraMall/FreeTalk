// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const harness = vi.hoisted(() => ({
  events: new Map<string, (event: { payload?: { authEpoch?: number } }) => void>(),
  invalidated: undefined as ((id?: string) => void) | undefined,
  restore: vi.fn(),
  reset: vi.fn(),
  logout: vi.fn(),
  mounted: new Set<string>(),
  epoch: 0,
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (name: string, callback: (event: { payload?: { authEpoch?: number } }) => void) => {
    harness.events.set(name, callback);
    return () => {
      harness.events.delete(name);
    };
  },
}));
vi.mock('../lib/api-client', () => ({
  accountClient: {
    restore: harness.restore,
    resetNativeView: harness.reset,
    logout: harness.logout,
    subscribeSessionInvalidation: (callback: (id?: string) => void) => {
      harness.invalidated = callback;
      return () => {
        harness.invalidated = undefined;
      };
    },
  },
}));
vi.mock('./HomeView', async () => {
  const { useEffect } = await import('react');
  return {
    HomeView: ({ user }: { user: { id: string } }) => {
      useEffect(() => {
        harness.mounted.add(user.id);
        return () => {
          harness.mounted.delete(user.id);
        };
      }, [user.id]);
      return <main data-testid="account-home">{user.id}</main>;
    },
  };
});
vi.mock('./AccountSidebar', () => ({ AccountSidebar: () => <aside /> }));
vi.mock('../lib/account-view-cache', () => ({ clearAccountView: vi.fn() }));
vi.mock('../lib/chat-image-cache', () => ({ clearChatImageCache: vi.fn(async () => {}) }));
import { CallPopoutPlaceholder } from './CallPopoutPlaceholder';

beforeEach(() => {
  harness.events.clear();
  harness.mounted.clear();
  harness.epoch = 0;
  harness.invalidated = undefined;
  harness.restore.mockReset().mockResolvedValue({ id: 'old-account', displayName: 'Old account' });
  harness.reset.mockReset().mockImplementation(async (epoch: number) => {
    expect(harness.mounted.size).toBe(0);
    if (epoch !== harness.epoch) throw new Error('SESSION_CHANGED');
  });
  harness.logout.mockReset();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
const show = (epoch: number) =>
  act(() => harness.events.get('call-placeholder-shown')!({ payload: { authEpoch: epoch } }));
async function mountOld() {
  const page = render(<CallPopoutPlaceholder />);
  await waitFor(() => expect(harness.events.has('call-placeholder-shown')).toBe(true));
  show(0);
  await page.findByText('old-account');
  return page;
}

it('unmounts old UI after an epoch change without adopting another account or clearing its vault', async () => {
  const page = await mountOld();
  harness.epoch = 2;
  harness.restore.mockResolvedValue({ id: 'new-account', displayName: 'New account' });
  act(() => harness.invalidated!('old-account'));
  await waitFor(() => expect(page.queryByTestId('account-home')).toBeNull());
  expect(harness.restore).toHaveBeenCalledTimes(1);
  expect(harness.logout).not.toHaveBeenCalled();
});

it('opens the next account only after a trusted new-call boundary fully unmounts the previous view', async () => {
  const page = await mountOld();
  harness.epoch = 2;
  harness.restore.mockResolvedValue({ id: 'new-account', displayName: 'New account' });
  show(2);
  await page.findByText('new-account');
  expect(page.queryByText('old-account')).toBeNull();
  expect(harness.reset).toHaveBeenLastCalledWith(2);
  expect(harness.logout).not.toHaveBeenCalled();
});

it('fails closed for a missing or stale shown epoch after a third account logs in', async () => {
  const page = await mountOld();
  harness.epoch = 4;
  harness.restore.mockResolvedValue({ id: 'third-account' });
  act(() => harness.events.get('call-placeholder-shown')!({}));
  expect(harness.reset).toHaveBeenCalledTimes(1);
  show(2);
  await waitFor(() => expect(harness.reset).toHaveBeenLastCalledWith(2));
  expect(page.queryByTestId('account-home')).toBeNull();
  expect(harness.restore).toHaveBeenCalledTimes(1);
});

it('does not reveal a late boundary acknowledgement after the native placeholder was hidden', async () => {
  const page = render(<CallPopoutPlaceholder />);
  await waitFor(() => expect(harness.events.has('call-placeholder-shown')).toBe(true));
  let complete!: () => void;
  harness.reset.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        complete = resolve;
      }),
  );
  show(0);
  act(() => harness.events.get('call-placeholder-hidden')!({}));
  await act(async () => complete());
  expect(page.queryByTestId('account-home')).toBeNull();
  expect(harness.restore).not.toHaveBeenCalled();
});

it('revalidates even a repeated shown epoch before revealing a reused view', async () => {
  const page = await mountOld();
  harness.epoch = 4;
  // The epoch-change hint is delayed, and the old native shown event arrives again.
  show(0);
  await waitFor(() => expect(harness.reset).toHaveBeenCalledTimes(2));
  expect(page.queryByTestId('account-home')).toBeNull();
  expect(harness.restore).toHaveBeenCalledTimes(1);
});

it('accepts the guest epoch zero without manufacturing an account or clearing credentials', async () => {
  harness.restore.mockResolvedValue(undefined);
  const page = render(<CallPopoutPlaceholder />);
  await waitFor(() => expect(harness.events.has('call-placeholder-shown')).toBe(true));
  show(0);
  await waitFor(() => expect(harness.restore).toHaveBeenCalledOnce());
  expect(page.queryByTestId('account-home')).toBeNull();
  expect(harness.logout).not.toHaveBeenCalled();
});
