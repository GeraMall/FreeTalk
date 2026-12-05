// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { accountClient } from './api-client';
import {
  revealChatDownload,
  saveChatDownload,
  supportsDesktopChatDownloads,
  type DesktopChatDownloads,
} from './chat-downloads';

const user = {
  id: 'download-self',
  email: 'self@example.test',
  username: 'self',
  displayName: 'Self',
  emailVerified: true,
  avatarUrl: null,
  registeredAt: new Date().toISOString(),
};
const originalUser = accountClient.user;
const originalBridge = Object.getOwnPropertyDescriptor(window, 'trlkaLinuxDesktop');
afterEach(() => {
  accountClient.user = originalUser;
  vi.restoreAllMocks();
  if (originalBridge) Object.defineProperty(window, 'trlkaLinuxDesktop', originalBridge);
  else Reflect.deleteProperty(window, 'trlkaLinuxDesktop');
});
function host() {
  accountClient.user = user;
  const bridge: DesktopChatDownloads = {
    begin: vi.fn().mockResolvedValue(undefined),
    append: vi.fn().mockResolvedValue(undefined),
    finish: vi.fn().mockResolvedValue(undefined),
    abort: vi.fn().mockResolvedValue(undefined),
    reveal: vi.fn().mockResolvedValue(undefined),
  };
  Object.defineProperty(window, 'trlkaLinuxDesktop', {
    configurable: true,
    value: { downloads: bridge },
  });
  return bridge;
}
const options = (messageId: string) => ({
  accountId: user.id,
  messageId,
  filename: 'report.pdf',
  size: 3,
  onProgress: vi.fn(),
});

it('shares a download across chat remounts and reveals only its completed opaque receipt', async () => {
  const bridge = host();
  let finish!: () => void;
  const wait = new Promise<void>((resolve) => {
    finish = resolve;
  });
  vi.spyOn(accountClient, 'streamChatFile').mockImplementation(
    async (_id, _size, write, progress) => {
      await write(new Uint8Array([1, 2, 3]));
      progress?.({ received: 3, total: 3, bytesPerSecond: 3 });
      await wait;
    },
  );
  const first = options('deduplicated');
  const a = saveChatDownload(first),
    b = saveChatDownload(options('deduplicated'));
  await vi.waitFor(() => expect(bridge.append).toHaveBeenCalledOnce());
  await expect(revealChatDownload(user.id, first.messageId)).rejects.toThrow();
  finish();
  await Promise.all([a, b]);
  expect(bridge.begin).toHaveBeenCalledOnce();
  expect(bridge.finish).toHaveBeenCalledOnce();
  expect(bridge.abort).not.toHaveBeenCalled();
  await revealChatDownload(user.id, first.messageId);
  const id = vi.mocked(bridge.begin).mock.calls[0]![0];
  expect(id).toMatch(/^[0-9a-f-]{36}$/i);
  expect(bridge.reveal).toHaveBeenCalledExactlyOnceWith(id);
  accountClient.user = { ...user, id: 'another-account' };
  await expect(revealChatDownload(user.id, first.messageId)).rejects.toThrow();
  expect(bridge.reveal).toHaveBeenCalledOnce();
});

it.each(['stream', 'finish'] as const)(
  'never exposes an unfinished file if %s fails',
  async (phase) => {
    const bridge = host();
    const failure = new Error('Disk or network failure');
    vi.spyOn(accountClient, 'streamChatFile').mockImplementation(async () => {
      if (phase === 'stream') throw failure;
    });
    if (phase === 'finish') vi.mocked(bridge.finish).mockRejectedValue(failure);
    const input = options('failed-' + phase);
    await expect(saveChatDownload(input)).rejects.toThrow(failure);
    expect(bridge.abort).toHaveBeenCalledOnce();
    await expect(revealChatDownload(user.id, input.messageId)).rejects.toThrow();
    expect(bridge.reveal).not.toHaveBeenCalled();
  },
);

it('does not offer native file locations in an ordinary browser or accept invalid sizes', async () => {
  Reflect.deleteProperty(window, 'trlkaLinuxDesktop');
  expect(supportsDesktopChatDownloads()).toBe(false);
  const bridge = host();
  await expect(saveChatDownload({ ...options('invalid'), size: 1024 ** 3 + 1 })).rejects.toThrow();
  expect(bridge.begin).not.toHaveBeenCalled();
});

it.each(['../CONIN$.pdf', 'CON .txt', 'LPT¹.log', 'Отчёт'.repeat(50) + '.pdf'])(
  'uses a portable bounded filename without passing paths to native storage: %s',
  async (filename) => {
    const bridge = host();
    vi.spyOn(accountClient, 'streamChatFile').mockResolvedValue(undefined);
    await saveChatDownload({ ...options('portable-' + filename), filename });
    const saved = vi.mocked(bridge.begin).mock.calls[0]![1];
    expect(saved).not.toMatch(/[\\/<>:"|?*]/);
    expect(Array.from(saved).some((letter) => letter.codePointAt(0)! < 32)).toBe(false);
    expect(new TextEncoder().encode(saved).length).toBeLessThanOrEqual(180);
    expect(saved).toMatch(/\.(pdf|txt|log)$/);
    expect(saved.split('.')[0]!.trimEnd()).not.toMatch(/^(conin\$|con|lpt¹)$/i);
  },
);
