import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { FILE_UPLOAD_CHUNK_BYTES } from '@freetalk/protocol';
import { ChatFileStorage, parseDownloadRange } from '../src/chat-file-storage.js';

const id = '10000000-0000-4000-8000-000000000001';
let root: string, storage: ChatFileStorage;
async function* buffers(...items: Buffer[]) {
  for (const item of items) yield item;
}
describe('bounded private chat file chunks', () => {
  beforeEach(async () => {
    const output = resolve('outputs');
    await mkdir(output, { recursive: true });
    root = await mkdtemp(join(output, 'upload-storage-test-'));
    storage = new ChatFileStorage(root);
    await storage.reserve(id, FILE_UPLOAD_CHUNK_BYTES + 3);
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });
  it('streams exact chunks, checks completion and reads a range crossing a chunk boundary', async () => {
    const full = Buffer.alloc(FILE_UPLOAD_CHUNK_BYTES, 17);
    await storage.writeChunk(
      id,
      0,
      FILE_UPLOAD_CHUNK_BYTES,
      buffers(full.subarray(0, 1024), full.subarray(1024)),
    );
    await expect(storage.verify(id, FILE_UPLOAD_CHUNK_BYTES + 3)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await storage.writeChunk(id, FILE_UPLOAD_CHUNK_BYTES, 3, buffers(Buffer.from([21, 22, 23])));
    await storage.verify(id, FILE_UPLOAD_CHUNK_BYTES + 3);
    const result: Buffer[] = [];
    for await (const chunk of storage.read(
      id,
      FILE_UPLOAD_CHUNK_BYTES + 3,
      FILE_UPLOAD_CHUNK_BYTES - 2,
      FILE_UPLOAD_CHUNK_BYTES + 1,
    ))
      result.push(chunk);
    expect(Buffer.concat(result)).toEqual(Buffer.from([17, 17, 21, 22]));
  });
  it('rejects an oversized stream without keeping a partial chunk', async () => {
    await expect(
      storage.writeChunk(id, 0, 3, buffers(Buffer.from('123'), Buffer.from('4'))),
    ).rejects.toMatchObject({ code: 'CHUNK_TOO_LARGE' });
    expect(await readdir(join(root, id))).toEqual([]);
  });
  it('rejects incomplete chunks and invalid offsets without publishing any bytes', async () => {
    await expect(storage.writeChunk(id, 0, 3, buffers(Buffer.from('12')))).rejects.toMatchObject({
      code: 'INCOMPLETE_CHUNK',
    });
    await expect(storage.writeChunk(id, 1, 3, buffers(Buffer.from('123')))).rejects.toMatchObject({
      code: 'INVALID_CHUNK',
    });
    expect(await readdir(join(root, id))).toEqual([]);
  });
  it('rejects caller-controlled paths and relative storage directories', async () => {
    expect(() => new ChatFileStorage('../public')).toThrow('must be absolute');
    await expect(storage.reserve('../../other', 10)).rejects.toMatchObject({
      code: 'INVALID_STORAGE_KEY',
    });
  });
  it('cancels private chunks and tolerates repeated cancellation', async () => {
    await storage.writeChunk(id, 0, 3, buffers(Buffer.from('123')));
    await storage.remove(id);
    await storage.remove(id);
    expect(await readdir(root)).toEqual([]);
  });
  it('lists only upload directories in bounded cursor order for orphan cleanup', async () => {
    const second = '20000000-0000-4000-8000-000000000001';
    await storage.reserve(second, 3);
    await mkdir(join(root, 'unrelated-directory'));
    expect(await storage.listUploadIds('', 1)).toEqual([id]);
    expect(await storage.listUploadIds(id, 50)).toEqual([second]);
  });
});
describe('single range downloads', () => {
  it('supports complete, open-ended and suffix ranges', () => {
    expect(parseDownloadRange(undefined, 10)).toBeNull();
    expect(parseDownloadRange('bytes=2-5', 10)).toEqual({ start: 2, end: 5 });
    expect(parseDownloadRange('bytes=8-', 10)).toEqual({ start: 8, end: 9 });
    expect(parseDownloadRange('bytes=-3', 10)).toEqual({ start: 7, end: 9 });
  });
  it('rejects empty, multiple, unsatisfiable and zero-suffix ranges', () => {
    for (const input of ['bytes=-', 'bytes=20-', 'bytes=2-1', 'bytes=0-1,4-5', 'bytes=-0'])
      expect(parseDownloadRange(input, 10)).toBe(false);
  });
});
