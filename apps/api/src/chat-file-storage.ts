import { constants, createReadStream } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, rm, statfs } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { FILE_UPLOAD_CHUNK_BYTES } from '@freetalk/protocol';

export class UploadStorageError extends Error {
  constructor(public code: string) {
    super(code);
  }
}

/** Private, immutable-on-finalize chunks. Callers own authorization and the DB row lock. */
export class ChatFileStorage {
  private root: string;
  constructor(directory: string) {
    if (!isAbsolute(directory)) throw new Error('CHAT_UPLOAD_STORAGE_DIR must be absolute');
    this.root = resolve(directory);
  }
  private directory(id: string) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))
      throw new UploadStorageError('INVALID_STORAGE_KEY');
    return join(this.root, id);
  }
  async initialize() {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const info = await lstat(this.root);
    if (!info.isDirectory() || info.isSymbolicLink())
      throw new UploadStorageError('UNSAFE_STORAGE_DIRECTORY');
  }
  async reserve(id: string, bytes: number) {
    await this.initialize();
    const space = await statfs(this.root);
    // Keep 1 GiB available for logs, the database and normal operation.
    if (Number(space.bavail) * Number(space.bsize) < bytes + 1024 ** 3)
      throw new UploadStorageError('UPLOAD_STORAGE_FULL');
    await mkdir(this.directory(id), { mode: 0o700 });
  }
  private async checkedDirectory(id: string) {
    const directory = this.directory(id);
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink())
      throw new UploadStorageError('UNSAFE_STORAGE_DIRECTORY');
    return directory;
  }
  async writeChunk(
    id: string,
    offset: number,
    expected: number,
    source: AsyncIterable<Buffer | Uint8Array | string>,
  ) {
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset % FILE_UPLOAD_CHUNK_BYTES !== 0 ||
      expected < 1 ||
      expected > FILE_UPLOAD_CHUNK_BYTES
    )
      throw new UploadStorageError('INVALID_CHUNK');
    const directory = await this.checkedDirectory(id);
    const temporary = join(directory, `${offset}-${randomUUID()}.tmp`);
    const handle = await open(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      0o600,
    );
    let size = 0;
    try {
      for await (const value of source) {
        const buffer = Buffer.isBuffer(value) ? value : Buffer.from(value);
        size += buffer.byteLength;
        if (size > expected) throw new UploadStorageError('CHUNK_TOO_LARGE');
        let written = 0;
        while (written < buffer.byteLength) {
          const result = await handle.write(buffer, written, buffer.byteLength - written);
          if (!result.bytesWritten) throw new UploadStorageError('UPLOAD_WRITE_FAILED');
          written += result.bytesWritten;
        }
      }
      if (size !== expected) throw new UploadStorageError('INCOMPLETE_CHUNK');
      await handle.sync();
      await handle.close();
      await rename(temporary, join(directory, `${offset}.part`));
      // Persist the name before a database offset can commit (Linux production).
      if (process.platform !== 'win32') {
        const parent = await open(directory, 'r');
        try {
          await parent.sync();
        } finally {
          await parent.close();
        }
      }
      return size;
    } finally {
      await handle.close().catch(() => {});
      await rm(temporary, { force: true });
    }
  }
  async verify(id: string, size: number) {
    const directory = await this.checkedDirectory(id);
    for (let offset = 0; offset < size; offset += FILE_UPLOAD_CHUNK_BYTES) {
      const chunk = await lstat(join(directory, `${offset}.part`));
      if (
        !chunk.isFile() ||
        chunk.isSymbolicLink() ||
        chunk.size !== Math.min(FILE_UPLOAD_CHUNK_BYTES, size - offset)
      )
        throw new UploadStorageError('UPLOAD_STORAGE_INCOMPLETE');
    }
  }
  async *read(id: string, size: number, start = 0, end = size - 1) {
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      end < start ||
      end >= size
    )
      throw new UploadStorageError('INVALID_RANGE');
    const directory = await this.checkedDirectory(id);
    for (
      let offset = Math.floor(start / FILE_UPLOAD_CHUNK_BYTES) * FILE_UPLOAD_CHUNK_BYTES;
      offset <= end;
      offset += FILE_UPLOAD_CHUNK_BYTES
    ) {
      const path = join(directory, `${offset}.part`);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink())
        throw new UploadStorageError('UNSAFE_STORAGE_FILE');
      const stream = createReadStream(path, {
        start: Math.max(0, start - offset),
        end: Math.min(FILE_UPLOAD_CHUNK_BYTES - 1, end - offset),
        highWaterMark: 64 * 1024,
      });
      for await (const chunk of stream) yield chunk as Buffer;
    }
  }
  async remove(id: string) {
    const directory = this.directory(id);
    try {
      await this.checkedDirectory(id);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    await rm(directory, { recursive: true, force: true });
  }
  async removeTemporaryChunks(id: string) {
    const directory = await this.checkedDirectory(id);
    for (const name of await readdir(directory))
      if (/^\d+-[0-9a-f-]+\.tmp$/.test(name)) await rm(join(directory, name), { force: true });
  }
  async listUploadIds(after = '', limit = 50) {
    await this.initialize();
    return (await readdir(this.root, { withFileTypes: true }))
      .filter(
        (entry) =>
          entry.isDirectory() &&
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(entry.name) &&
          entry.name > after,
      )
      .map((entry) => entry.name)
      .sort()
      .slice(0, limit);
  }
}

export function parseDownloadRange(header: string | undefined, size: number) {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2])) return false;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  return Number.isSafeInteger(start) &&
    Number.isSafeInteger(end) &&
    start >= 0 &&
    start <= end &&
    start < size
    ? { start, end }
    : false;
}
