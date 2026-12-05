import { describe, expect, it, vi } from 'vitest';
import { FILE_UPLOAD_CHUNK_BYTES } from '@freetalk/protocol';
import { uploadFileResumable } from './resumable-file-upload';

const id = '01234567-0123-4123-8123-012345678901';
const bytes = FILE_UPLOAD_CHUNK_BYTES;
const expiresAt = '2030-01-01T00:00:00.000Z';
const file = new File([new Uint8Array(bytes + 7)], 'archive.zip', { type: 'application/zip' });
const upload = (offset: number) => ({
  upload: { id, size: file.size, offset, expiresAt },
  chunkBytes: bytes,
});

describe('bounded resumable uploads', () => {
  it('reconciles a lost response without duplicating the committed chunk', async () => {
    const bodies: number[] = [];
    let offset = 0;
    let lost = false;
    const request = vi.fn(async (path: string, init?: RequestInit): Promise<unknown> => {
      if (init?.method === 'POST' && path.endsWith('file-uploads')) return upload(0);
      if (init?.method === 'PUT') {
        bodies.push((init.body as Blob).size);
        expect(path).toContain(`offset=${offset}`);
        offset += (init.body as Blob).size;
        if (!lost) {
          lost = true;
          throw new TypeError('Connection closed after write');
        }
        return upload(offset);
      }
      if (path.endsWith('/complete')) return { message: { id: 'message' } };
      return upload(offset);
    });
    const progress = vi.fn();
    const result = await uploadFileResumable(
      request as never,
      'chat',
      file,
      'caption',
      undefined,
      () => undefined,
      progress,
    );
    expect(result).toEqual({ message: { id: 'message' } });
    expect(bodies).toEqual([bytes, 7]);
    expect(progress).toHaveBeenLastCalledWith(file.size, file.size);
    expect(request.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(0);
  });
  it('does not complete a denied upload and releases its reservation', async () => {
    const request = vi.fn(async (_path: string, init?: RequestInit): Promise<unknown> => {
      if (init?.method === 'POST') return upload(0);
      if (init?.method === 'DELETE') return undefined;
      throw Object.assign(new Error('Plan expired'), { status: 403 });
    });
    await expect(
      uploadFileResumable(request as never, 'chat', file, '', undefined, () => undefined),
    ).rejects.toThrow('Plan expired');
    expect(request.mock.calls.some(([path]) => path.endsWith('/complete'))).toBe(false);
    expect(request.mock.calls.at(-1)?.[1]?.method).toBe('DELETE');
  });
  it('stops before sending file data when the account changes after upload creation', async () => {
    let current = true;
    const request = vi.fn(async () => {
      current = false;
      return upload(0);
    });
    await expect(
      uploadFileResumable(request as never, 'chat', file, '', undefined, () => {
        if (!current) throw new Error('Session changed');
      }),
    ).rejects.toThrow('Session changed');
    expect(request).toHaveBeenCalledTimes(1);
  });
});
