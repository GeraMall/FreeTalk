import { beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
const mocks = vi.hoisted(() => ({
  receipt: undefined as object | undefined,
  owner: 0,
  mode: 0o100644,
  write: vi.fn(),
  open: vi.fn(),
}));
vi.mock('node:fs/promises', () => ({
  lstat: vi.fn(async () => ({
    isDirectory: () => true,
    isSymbolicLink: () => false,
    uid: 0,
    mode: 0o40755,
  })),
  mkdir: vi.fn(),
  writeFile: mocks.write,
  open: mocks.open,
}));
import { awaitUploadMirror } from '../src/upload-mirror.js';
const id = '10000000-0000-4000-8000-000000000001',
  paths = { requestDirectory: '/private/requests', receiptDirectory: '/root-owned/receipts' };
const receipt = () => ({
  version: 1,
  uploadId: id,
  size: 42,
  sha256: 'a'.repeat(64),
  mirroredAt: new Date().toISOString(),
});
describe('root-owned mirror receipt', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.receipt = undefined;
    mocks.owner = 0;
    mocks.mode = 0o100644;
    mocks.write.mockResolvedValue(undefined);
    mocks.open.mockImplementation(async () => {
      if (!mocks.receipt) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return {
        stat: async () => ({ isFile: () => true, uid: mocks.owner, mode: mocks.mode, size: 200 }),
        readFile: async () => JSON.stringify(mocks.receipt),
        close: async () => {},
      };
    });
  });
  it('accepts only a matching root-owned recent receipt without queueing again', async () => {
    mocks.receipt = receipt();
    await awaitUploadMirror(paths, id, 42);
    expect(mocks.write).not.toHaveBeenCalled();
  });
  it('queues just a validated UUID and waits for the trusted receipt', async () => {
    mocks.write.mockImplementation(async () => {
      mocks.receipt = receipt();
    });
    await awaitUploadMirror(paths, id, 42, { timeoutMs: 30, pollMs: 1 });
    expect(mocks.write).toHaveBeenCalledWith(
      join(paths.requestDirectory, id + '.request'),
      JSON.stringify({ uploadId: id }) + '\n',
      { flag: 'wx', mode: 0o600 },
    );
  });
  it('rejects a forged API-owned or writable receipt', async () => {
    mocks.receipt = receipt();
    mocks.owner = 999;
    await expect(awaitUploadMirror(paths, id, 42)).rejects.toThrow('UPLOAD_MIRROR_UNAVAILABLE');
    mocks.owner = 0;
    mocks.mode = 0o100666;
    await expect(awaitUploadMirror(paths, id, 42)).rejects.toThrow('UPLOAD_MIRROR_UNAVAILABLE');
  });
  it('rejects another upload or size and does not publish on a bounded timeout', async () => {
    mocks.receipt = { ...receipt(), size: 43 };
    await expect(awaitUploadMirror(paths, id, 42)).rejects.toThrow('UPLOAD_MIRROR_UNAVAILABLE');
    mocks.receipt = undefined;
    await expect(awaitUploadMirror(paths, id, 42, { timeoutMs: 5, pollMs: 1 })).rejects.toThrow(
      'UPLOAD_MIRROR_UNAVAILABLE',
    );
  });
  it('does not queue work for an aborted HTTP request', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(awaitUploadMirror(paths, id, 42, { signal: controller.signal })).rejects.toThrow(
      'UPLOAD_MIRROR_UNAVAILABLE',
    );
    expect(mocks.write).not.toHaveBeenCalled();
  });
});
