import { isTauri, invoke } from '@tauri-apps/api/core';
import { useSyncExternalStore } from 'react';
import { accountClient, type FileDownloadProgress } from './api-client';

export interface DesktopChatDownloads {
  begin(downloadId: string, filename: string, expectedBytes: number): Promise<void>;
  append(downloadId: string, bytes: Uint8Array): Promise<void>;
  finish(downloadId: string): Promise<void>;
  abort(downloadId: string): Promise<void>;
  reveal(downloadId: string): Promise<void>;
}

function desktopDownloads(): DesktopChatDownloads | undefined {
  const linux = (
    window as Window & {
      trlkaLinuxDesktop?: { downloads?: DesktopChatDownloads };
    }
  ).trlkaLinuxDesktop?.downloads;
  if (linux) return linux;
  if (!isTauri() || /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent)) return;
  return {
    begin: (downloadId, filename, expectedBytes) =>
      invoke('chat_download_begin', { downloadId, filename, expectedBytes }),
    append: (downloadId, bytes) =>
      invoke('chat_download_append', bytes, { headers: { 'x-trlka-download-id': downloadId } }),
    finish: (downloadId) => invoke('chat_download_finish', { downloadId }),
    abort: (downloadId) => invoke('chat_download_abort', { downloadId }),
    reveal: (downloadId) => invoke('chat_download_reveal', { downloadId }),
  };
}

export function supportsDesktopChatDownloads() {
  return Boolean(desktopDownloads());
}

const receipts = new Map<string, string>();
const listeners = new Set<() => void>();
const pending = new Map<
  string,
  {
    promise: Promise<void>;
    listeners: Set<(progress: FileDownloadProgress) => void>;
    progress?: FileDownloadProgress;
  }
>();
const keyFor = (accountId: string, messageId: string) => `${accountId}:${messageId}`;

function portableFilename(value: string) {
  let filename = Array.from(value.normalize('NFC'), (letter) => {
    const code = letter.codePointAt(0)!;
    return code < 32 ||
      (code >= 127 && code <= 159) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
      ? '_'
      : letter;
  })
    .join('')
    .replace(/[<>:"/\\|?*]/g, '_')
    .trim()
    .replace(/[. ]+$/, '');
  if (!filename || /^\.+$/.test(filename)) filename = 'file';
  const stem = filename.split('.')[0]!.trimEnd();
  if (/^(con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])$/i.test(stem))
    filename = `_${filename}`;
  const encoder = new TextEncoder();
  const dot = filename.lastIndexOf('.');
  const extension =
    dot > 0 && encoder.encode(filename.slice(dot)).length <= 24 ? filename.slice(dot) : '';
  const letters = Array.from(extension ? filename.slice(0, dot) : filename);
  while (encoder.encode(letters.join('') + extension).length > 180) letters.pop();
  return (letters.join('') + extension).replace(/[. ]+$/, '') || 'file';
}

export function useChatDownloadReceipt(accountId: string, messageId: string) {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => receipts.get(keyFor(accountId, messageId)),
    () => undefined,
  );
}

export async function revealChatDownload(accountId: string, messageId: string) {
  const id = receipts.get(keyFor(accountId, messageId));
  const bridge = desktopDownloads();
  if (!id || !bridge || accountClient.user?.id !== accountId)
    throw new Error('Downloaded file is unavailable');
  await bridge.reveal(id);
}

export async function saveChatDownload(options: {
  accountId: string;
  messageId: string;
  filename: string;
  size: number;
  onProgress(progress: FileDownloadProgress): void;
}) {
  const { accountId, messageId, filename, size, onProgress } = options;
  const key = keyFor(accountId, messageId);
  let transfer = pending.get(key);
  if (!transfer) {
    const bridge = desktopDownloads();
    if (!bridge || accountClient.user?.id !== accountId)
      throw new Error('Desktop download is unavailable');
    if (!Number.isSafeInteger(size) || size < 1 || size > 1024 ** 3)
      throw new Error('Invalid download size');
    const id = crypto.randomUUID();
    const created = {
      promise: Promise.resolve(),
      listeners: new Set<(progress: FileDownloadProgress) => void>(),
      progress: undefined as FileDownloadProgress | undefined,
    };
    pending.set(key, created);
    created.promise = (async () => {
      let begun = false;
      let finished = false;
      try {
        await bridge.begin(id, portableFilename(filename), size);
        begun = true;
        if (accountClient.user?.id !== accountId) throw new Error('Account changed');
        await accountClient.streamChatFile(
          messageId,
          size,
          (chunk) => bridge.append(id, chunk),
          (progress) => {
            created.progress = progress;
            for (const notify of created.listeners) notify(progress);
          },
        );
        if (accountClient.user?.id !== accountId) throw new Error('Account changed');
        await bridge.finish(id);
        finished = true;
        if (accountClient.user?.id !== accountId) return;
        receipts.delete(key);
        receipts.set(key, id);
        if (receipts.size > 1000) receipts.delete(receipts.keys().next().value!);
        for (const notify of listeners) notify();
      } catch (error) {
        if (begun && !finished) await bridge.abort(id).catch(() => undefined);
        throw error;
      } finally {
        if (pending.get(key) === created) pending.delete(key);
      }
    })();
    transfer = created;
  }
  transfer.listeners.add(onProgress);
  if (transfer.progress) onProgress(transfer.progress);
  try {
    await transfer.promise;
  } finally {
    transfer.listeners.delete(onProgress);
  }
}
