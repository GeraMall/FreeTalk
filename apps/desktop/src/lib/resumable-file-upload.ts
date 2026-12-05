import { FILE_UPLOAD_CHUNK_BYTES, fileUploadStatusSchema } from '@freetalk/protocol';

type Request = <T>(path: string, init?: RequestInit) => Promise<T>;

export async function uploadFileResumable<T>(
  request: Request,
  chatId: string,
  file: File,
  caption: string,
  replyToMessageId: string | undefined,
  assertSession: () => void,
  onProgress?: (sent: number, total: number) => void,
) {
  const base = `/v1/chats/${encodeURIComponent(chatId)}/file-uploads`;
  assertSession();
  const created = await request<{ upload: unknown; chunkBytes: number }>(base, {
    method: 'POST',
    body: JSON.stringify({
      filename: file.name,
      mime: file.type || 'application/octet-stream',
      size: file.size,
      caption,
      replyToMessageId,
    }),
  });
  const initial = fileUploadStatusSchema.parse(created.upload);
  if (
    created.chunkBytes !== FILE_UPLOAD_CHUNK_BYTES ||
    initial.size !== file.size ||
    initial.offset !== 0
  )
    throw new Error('Сервер вернул некорректные параметры загрузки.');
  const path = `${base}/${encodeURIComponent(initial.id)}`;
  let offset = 0;
  try {
    while (offset < file.size) {
      const end = Math.min(file.size, offset + FILE_UPLOAD_CHUNK_BYTES);
      let sent = false;
      for (let attempt = 0; attempt < 3 && !sent; attempt++) {
        assertSession();
        try {
          const response = await request<{ upload: unknown }>(`${path}?offset=${offset}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: file.slice(offset, end),
          });
          const status = fileUploadStatusSchema.parse(response.upload);
          if (status.id !== initial.id || status.size !== file.size || status.offset !== end)
            throw new Error('Сервер не подтвердил загруженную часть файла.');
          sent = true;
        } catch (error) {
          assertSession();
          const statusCode = (error as { status?: number })?.status;
          if (statusCode && statusCode < 500 && statusCode !== 409) throw error;
          // A lost HTTP response may follow a successful write. Ask for the
          // authoritative offset before retrying; never append a chunk twice.
          const response = await request<{ upload: unknown }>(path);
          const status = fileUploadStatusSchema.parse(response.upload);
          if (status.id !== initial.id || status.size !== file.size) throw error;
          if (status.offset === end) sent = true;
          else if (status.offset !== offset || attempt === 2) throw error;
        }
      }
      if (!sent) throw new Error('Не удалось загрузить часть файла. Повторите отправку.');
      offset = end;
      onProgress?.(offset, file.size);
    }
    assertSession();
    // Completion is idempotent: a lost response can safely be requested again.
    for (let attempt = 0; ; attempt++) {
      try {
        return await request<{ message: T }>(`${path}/complete`, { method: 'POST' });
      } catch (error) {
        assertSession();
        const status = (error as { status?: number })?.status;
        if (attempt >= 2 || (status && status < 500)) throw error;
      }
    }
  } catch (error) {
    try {
      assertSession();
      await request(path, { method: 'DELETE' });
    } catch {
      /* Expired sessions and offline uploads are reclaimed by the server. */
    }
    throw error;
  }
}
