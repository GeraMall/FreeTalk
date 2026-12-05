// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { AccountClient } from './api-client';

vi.hoisted(() => vi.stubEnv('VITE_API_URL', 'http://127.0.0.1:8790'));
afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
});

async function loggedIn(
  response: Response | ((url: string, init: RequestInit) => Promise<Response>),
) {
  const client = new AccountClient();
  const fetcher = vi.fn().mockResolvedValueOnce(
    new Response(
      JSON.stringify({
        user: { id: 'stream-self' },
        session: {
          accessToken: 'access',
          refreshToken: 'refresh',
          accessExpiresAt: new Date(Date.now() + 600_000).toISOString(),
          refreshExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        },
      }),
    ),
  );
  if (typeof response === 'function') fetcher.mockImplementationOnce(response);
  else fetcher.mockResolvedValueOnce(response);
  fetcher.mockResolvedValue(new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', fetcher);
  await client.login('test', 'Password123');
  return { client, fetcher };
}
function response(bytes: Uint8Array, declared?: number) {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
    {
      headers: declared === undefined ? {} : { 'content-length': String(declared) },
    },
  );
}

it('streams bounded chunks with disk backpressure and exact completion progress', async () => {
  const size = 3 * 256 * 1024 + 17;
  const { client } = await loggedIn(response(new Uint8Array(size).fill(7), size));
  let resume!: () => void;
  const disk = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const write = vi
    .fn()
    .mockImplementationOnce(() => disk)
    .mockResolvedValue(undefined);
  const progress = vi.fn();
  const download = client.streamChatFile('file', size, write, progress);
  await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
  expect(write.mock.calls[0]![0].byteLength).toBe(256 * 1024);
  resume();
  await download;
  expect(write.mock.calls.map((call) => call[0].byteLength)).toEqual([
    256 * 1024,
    256 * 1024,
    256 * 1024,
    17,
  ]);
  expect(progress.mock.calls.at(-1)![0]).toMatchObject({ received: size, total: size });
});

it('rejects a truncated stream after the bytes that were actually received', async () => {
  const { client } = await loggedIn(response(new Uint8Array([1, 2, 3]), 5));
  const write = vi.fn().mockResolvedValue(undefined);
  await expect(client.streamChatFile('file', 5, write)).rejects.toThrow('incomplete');
  expect(write).toHaveBeenCalledOnce();
});

it.each([true, false])(
  'rejects an oversized response before writing it (declared=%s)',
  async (declared) => {
    const { client } = await loggedIn(
      response(new Uint8Array([1, 2, 3]), declared ? 3 : undefined),
    );
    const write = vi.fn();
    await expect(client.streamChatFile('file', 2, write)).rejects.toThrow();
    expect(write).not.toHaveBeenCalled();
  },
);

it('stops a pending streamed download when the account logs out', async () => {
  let signal: AbortSignal | undefined;
  const { client } = await loggedIn(async (_url, init) => {
    signal = init.signal as AbortSignal;
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          signal!.addEventListener(
            'abort',
            () => controller.error(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        },
      }),
    );
  });
  const write = vi.fn();
  const download = client.streamChatFile('private-file', 3, write);
  const failed = expect(download).rejects.toMatchObject({ name: 'AbortError' });
  await vi.waitFor(() => expect(signal).toBeDefined());
  await client.logout();
  await failed;
  expect(signal!.aborted).toBe(true);
  expect(write).not.toHaveBeenCalled();
});

it('stops reading and cancels the stream when the disk writer fails', async () => {
  const cancel = vi.fn();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3]));
    },
    cancel,
  });
  const { client } = await loggedIn(new Response(stream));
  await expect(
    client.streamChatFile('file', 3, vi.fn().mockRejectedValue(new Error('Disk full'))),
  ).rejects.toThrow('Disk full');
  expect(cancel).toHaveBeenCalledOnce();
});
