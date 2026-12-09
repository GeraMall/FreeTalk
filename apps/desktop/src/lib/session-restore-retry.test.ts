// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AccountClient, RetryableSessionRestoreError } from './api-client';
import { serverEndpoints } from './server-endpoints';

vi.hoisted(() => vi.stubEnv('VITE_API_URL', 'http://127.0.0.1:8790'));
beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const session = () =>
  new Response(
    JSON.stringify({
      session: {
        accessToken: 'test-access',
        refreshToken: 'new-test-refresh',
        accessExpiresAt: new Date(Date.now() + 120_000).toISOString(),
        refreshExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      },
    }),
  );

it('marks a failed health preflight safe without sending a refresh POST', async () => {
  localStorage.setItem('trlka.browser.refresh-token', 'test-refresh');
  vi.spyOn(serverEndpoints, 'ready').mockRejectedValueOnce(new TypeError('Failed to fetch'));
  const fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);
  await expect(new AccountClient().restore()).rejects.toMatchObject({
    name: 'RetryableSessionRestoreError',
    stage: 'preflight',
  });
  expect(fetcher).not.toHaveBeenCalled();
  expect(localStorage.getItem('trlka.browser.refresh-token')).toBe('test-refresh');
});

it.each(['transport', 'server'])(
  'never marks an ambiguous refresh POST %s failure as safe to replay',
  async (kind) => {
    localStorage.setItem('trlka.browser.refresh-token', 'test-refresh');
    const fetcher = vi.fn();
    if (kind === 'transport') fetcher.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    else fetcher.mockResolvedValueOnce(new Response('{}', { status: 503 }));
    vi.stubGlobal('fetch', fetcher);
    const error = await new AccountClient().restore().catch((caught: unknown) => caught);
    expect(error).not.toBeInstanceOf(RetryableSessionRestoreError);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0][1].method).toBe('POST');
    expect(localStorage.getItem('trlka.browser.refresh-token')).toBe('test-refresh');
  },
);

it('keeps a profile failure manual and preserves the original refresh flow on that later attempt', async () => {
  localStorage.setItem('trlka.browser.refresh-token', 'old-test-refresh');
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(session())
    .mockRejectedValueOnce(new TypeError('Failed to fetch'))
    .mockResolvedValueOnce(session())
    .mockResolvedValueOnce(new Response(JSON.stringify({ user: { id: 'test-account' } })));
  vi.stubGlobal('fetch', fetcher);
  const client = new AccountClient();
  const error = await client.restore().catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(TypeError);
  expect(error).not.toBeInstanceOf(RetryableSessionRestoreError);
  expect(localStorage.getItem('trlka.browser.refresh-token')).toBe('new-test-refresh');
  await expect(client.restore()).resolves.toMatchObject({ id: 'test-account' });
  expect(fetcher.mock.calls.map(([, init]) => init.method ?? 'GET')).toEqual([
    'POST',
    'GET',
    'POST',
    'GET',
  ]);
  expect(JSON.parse(fetcher.mock.calls[2][1].body).refreshToken).toBe('new-test-refresh');
});

it.each([401, 403])(
  'does not disguise a profile HTTP%s rejection as a retryable outage',
  async (status) => {
    localStorage.setItem('trlka.browser.refresh-token', 'old-test-refresh');
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(session())
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 'UNAUTHORIZED' }), { status }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 'UNAUTHORIZED' }), { status }));
    vi.stubGlobal('fetch', fetcher);
    await expect(new AccountClient().restore()).resolves.toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(status === 401 ? 3 : 2);
    expect(localStorage.getItem('trlka.browser.refresh-token')).toBeNull();
  },
);

it('preserves the existing one-refresh recovery when another window invalidates the access token', async () => {
  localStorage.setItem('trlka.browser.refresh-token', 'old-test-refresh');
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(session())
    .mockResolvedValueOnce(new Response(JSON.stringify({ code: 'UNAUTHORIZED' }), { status: 401 }))
    .mockResolvedValueOnce(session())
    .mockResolvedValueOnce(new Response(JSON.stringify({ user: { id: 'test-account' } })));
  vi.stubGlobal('fetch', fetcher);
  await expect(new AccountClient().restore()).resolves.toMatchObject({ id: 'test-account' });
  expect(fetcher.mock.calls.map(([, init]) => init.method ?? 'GET')).toEqual([
    'POST',
    'GET',
    'POST',
    'GET',
  ]);
  expect(localStorage.getItem('trlka.browser.refresh-token')).toBe('new-test-refresh');
});
