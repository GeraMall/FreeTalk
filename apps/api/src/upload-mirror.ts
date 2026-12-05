import { constants } from 'node:fs';
import { lstat, mkdir, open, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';

export class UploadMirrorError extends Error {
  constructor() {
    super('UPLOAD_MIRROR_UNAVAILABLE');
  }
}
const receiptSchema = z.object({
  version: z.literal(1),
  uploadId: z.string().uuid(),
  size: z
    .number()
    .int()
    .positive()
    .max(1024 ** 3),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  mirroredAt: z.string().datetime(),
});
interface MirrorPaths {
  requestDirectory: string;
  receiptDirectory: string;
}

async function readRootReceipt(paths: MirrorPaths, uploadId: string, size: number) {
  try {
    const directory = await lstat(paths.receiptDirectory);
    if (
      !directory.isDirectory() ||
      directory.isSymbolicLink() ||
      directory.uid !== 0 ||
      (directory.mode & 0o022) !== 0
    )
      throw new UploadMirrorError();
    const handle = await open(
      join(paths.receiptDirectory, uploadId + '.json'),
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o022) !== 0 || stat.size > 4096)
        throw new UploadMirrorError();
      const receipt = receiptSchema.safeParse(
        JSON.parse(await handle.readFile({ encoding: 'utf8' })),
      );
      if (!receipt.success || receipt.data.uploadId !== uploadId || receipt.data.size !== size)
        throw new UploadMirrorError();
      const age = Date.now() - Date.parse(receipt.data.mirroredAt);
      return age >= -30_000 && age <= 10 * 60_000;
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** Root helper owns transfer/SSH/ACK. API can request a UUID and read a root-owned receipt only. */
export async function awaitUploadMirror(
  paths: MirrorPaths,
  uploadId: string,
  size: number,
  options: { signal?: AbortSignal; timeoutMs?: number; pollMs?: number } = {},
) {
  z.string().uuid().parse(uploadId);
  if (
    !isAbsolute(paths.requestDirectory) ||
    !isAbsolute(paths.receiptDirectory) ||
    resolve(paths.requestDirectory) === resolve(paths.receiptDirectory)
  )
    throw new UploadMirrorError();
  const deadline = Date.now() + Math.min(110_000, options.timeoutMs ?? 110_000);
  try {
    if (options.signal?.aborted) throw new UploadMirrorError();
    if (await readRootReceipt(paths, uploadId, size)) return;
    await mkdir(paths.requestDirectory, { recursive: true, mode: 0o700 });
    const directory = await lstat(paths.requestDirectory);
    if (!directory.isDirectory() || directory.isSymbolicLink()) throw new UploadMirrorError();
    try {
      await writeFile(
        join(paths.requestDirectory, uploadId + '.request'),
        JSON.stringify({ uploadId }) + '\n',
        { flag: 'wx', mode: 0o600 },
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    while (Date.now() < deadline) {
      if (options.signal?.aborted) throw new UploadMirrorError();
      if (await readRootReceipt(paths, uploadId, size)) return;
      await delay(Math.min(options.pollMs ?? 500, Math.max(1, deadline - Date.now())), undefined, {
        signal: options.signal,
      });
    }
    throw new UploadMirrorError();
  } catch {
    throw new UploadMirrorError();
  }
}
