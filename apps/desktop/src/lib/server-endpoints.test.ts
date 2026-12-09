import { expect, it, vi } from 'vitest';
import { ServerEndpoints } from './server-endpoints';

const health = () => new Response(JSON.stringify({ ok: true, service: 'freetalk-api' }));
it('selects the reserve when the primary is unreachable without sending credentials to probes', async () => {
  const fetcher = vi
    .fn()
    .mockRejectedValueOnce(new TypeError('offline'))
    .mockResolvedValueOnce(health());
  const pool = new ServerEndpoints(['https://main.test/api', 'https://reserve.test/api'], fetcher);
  expect(await pool.ready()).toBe('https://reserve.test/api');
  expect(fetcher.mock.calls.every(([, init]) => !init.headers)).toBe(true);
  expect(fetcher.mock.calls[1][1]).toMatchObject({ credentials: 'omit', redirect: 'error' });
});
it('rejects empty or unrelated 200 pages and reuses a recent successful health check', async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(new Response('')).mockResolvedValueOnce(health());
  const pool = new ServerEndpoints(['https://main.test/api', 'https://reserve.test/api'], fetcher);
  await Promise.all([pool.ready(), pool.ready(), pool.ready()]);
  await pool.ready();
  expect(fetcher).toHaveBeenCalledTimes(2);
});
it('retries a failed GET once on the alternate endpoint', async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(health())
    .mockRejectedValueOnce(new TypeError('offline'))
    .mockResolvedValueOnce(health())
    .mockResolvedValueOnce(new Response('messages'));
  const pool = new ServerEndpoints(['https://main.test/api', 'https://reserve.test/api'], fetcher);
  expect(await (await pool.fetch('/v1/chats')).text()).toBe('messages');
  expect(fetcher.mock.calls.at(-1)?.[0]).toBe('https://reserve.test/api/v1/chats');
});
it.each(['POST', 'PATCH', 'DELETE'])('does not replay an ambiguous %s request', async (method) => {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(health())
    .mockRejectedValueOnce(new TypeError('lost response'));
  const pool = new ServerEndpoints(['https://main.test/api', 'https://reserve.test/api'], fetcher);
  await expect(pool.fetch('/v1/messages', { method, body: 'hello' })).rejects.toThrow(
    'lost response',
  );
  expect(fetcher).toHaveBeenCalledTimes(2);
});
it('preserves HTTP errors and does not treat authentication failure as node failure', async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(health())
    .mockResolvedValueOnce(new Response('', { status: 401 }));
  const pool = new ServerEndpoints(['https://main.test/api', 'https://reserve.test/api'], fetcher);
  expect((await pool.fetch('/v1/me')).status).toBe(401);
  expect(pool.current).toBe('https://main.test/api');
  expect(pool.availabilitySnapshot()).toBe('online');
});

it('reports offline only after both health probes fail and online after recovery', async () => {
  const fetcher = vi.fn().mockRejectedValue(new TypeError('offline'));
  const pool = new ServerEndpoints(['https://main.test/api', 'https://reserve.test/api'], fetcher);
  const states: string[] = [];
  pool.subscribeAvailability(() => states.push(pool.availabilitySnapshot()));
  expect(pool.availabilitySnapshot()).toBe('checking');
  await expect(pool.ready()).rejects.toThrow('offline');
  expect(pool.availabilitySnapshot()).toBe('offline');
  fetcher.mockResolvedValueOnce(health());
  await pool.ready();
  expect(states).toEqual(['offline', 'checking', 'online']);
});

it('keeps verified availability while a routine health refresh is pending', async () => {
  let now = 0;
  let finish!: (response: Response) => void;
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(health())
    .mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    );
  const pool = new ServerEndpoints(
    ['https://main.test/api', 'https://reserve.test/api'],
    fetcher,
    () => now,
  );
  await pool.ready();
  now = 20_000;
  const recheck = pool.ready();
  expect(pool.availabilitySnapshot()).toBe('online');
  finish(health());
  await recheck;
  expect(pool.availabilitySnapshot()).toBe('online');
});

it('does not retain a healthy badge when the subsequent authenticated request fails', async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(health())
    .mockResolvedValueOnce(new Response('', { status: 503 }));
  const pool = new ServerEndpoints(['https://main.test/api', 'https://reserve.test/api'], fetcher);
  expect((await pool.fetch('/v1/auth/refresh', { method: 'POST' })).status).toBe(503);
  expect(pool.availabilitySnapshot()).toBe('offline');
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('reports failure of the fallback request rather than leaving its successful probe online', async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(health())
    .mockRejectedValueOnce(new TypeError('first request failed'))
    .mockResolvedValueOnce(health())
    .mockRejectedValueOnce(new TypeError('fallback request failed'));
  const pool = new ServerEndpoints(['https://main.test/api', 'https://reserve.test/api'], fetcher);
  await expect(pool.fetch('/v1/me')).rejects.toThrow('fallback request failed');
  expect(pool.availabilitySnapshot()).toBe('offline');
  expect(fetcher).toHaveBeenCalledTimes(4);
});

it('does not classify a caller cancellation as a server outage', async () => {
  const controller = new AbortController();
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(health())
    .mockImplementationOnce(() => {
      controller.abort();
      throw new DOMException('Cancelled', 'AbortError');
    });
  const pool = new ServerEndpoints(['https://main.test/api', 'https://reserve.test/api'], fetcher);
  await expect(pool.fetch('/v1/me', { signal: controller.signal })).rejects.toMatchObject({
    name: 'AbortError',
  });
  expect(pool.availabilitySnapshot()).toBe('online');
});
