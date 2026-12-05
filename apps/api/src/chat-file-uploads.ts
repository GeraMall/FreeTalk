import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { FILE_UPLOAD_CHUNK_BYTES, type RealtimeChatMessage } from '@freetalk/protocol';
import type { AuthenticatedUser } from './auth-service.js';
import { db, transaction } from './db.js';
import { env } from './env.js';
import { ChatFileStorage, UploadStorageError, parseDownloadRange } from './chat-file-storage.js';
import { readSubscription } from './subscriptions.js';
import { awaitUploadMirror, UploadMirrorError } from './upload-mirror.js';

interface Upload {
  id: string;
  user_id: string;
  chat_id: string;
  filename: string;
  mime: string;
  size: number;
  received_size: number;
  expires_at: Date;
  caption: string;
  reply_to_message_id: string | null;
  status: 'active' | 'complete';
  message_id: string | null;
}
interface Hooks {
  requireUser: (request: FastifyRequest, reply: FastifyReply) => Promise<AuthenticatedUser | null>;
  canUpload: (chatId: string, userId: string, client?: PoolClient) => Promise<boolean>;
  paced: (reply: FastifyReply, chatId: string, userId: string) => boolean;
  insertMessage: (
    client: PoolClient,
    input: {
      chatId: string;
      senderId: string;
      kind: 'file';
      body: string;
      metadata: Record<string, unknown>;
      replyToMessageId?: string;
    },
  ) => Promise<string | undefined>;
  loadMessage: (messageId: string) => Promise<RealtimeChatMessage | undefined>;
  publish: (chatId: string, message: RealtimeChatMessage) => Promise<void>;
}
const paramsSchema = z.object({ chatId: z.string().uuid(), uploadId: z.string().uuid() });
// Match the HA snapshot MAX_ROWS bound, including pending and completed reservations.
const CHAT_UPLOAD_STORAGE_MAX_ROWS = 10_000;
const storage = env.CHAT_UPLOAD_STORAGE_DIR
  ? new ChatFileStorage(env.CHAT_UPLOAD_STORAGE_DIR)
  : undefined;
const status = (upload: Upload) => ({
  id: upload.id,
  size: upload.size,
  offset: upload.received_size,
  expiresAt: upload.expires_at.toISOString(),
});
function errorReply(reply: FastifyReply, error: unknown) {
  if (error instanceof UploadMirrorError)
    return reply.code(503).send({ code: 'UPLOAD_MIRROR_UNAVAILABLE' });
  if (error instanceof UploadStorageError)
    return reply.code(error.code === 'UPLOAD_STORAGE_FULL' ? 507 : 400).send({ code: error.code });
  throw error;
}
function fileName(value: string) {
  return (
    [...value]
      .map((character) => {
        const code = character.charCodeAt(0);
        return code < 32 || code === 127 || character === '/' || character === '\\'
          ? '_'
          : character;
      })
      .join('')
      .trim()
      .slice(0, 255) || 'file'
  );
}
function fileMime(value: string) {
  return /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/i.test(value)
    ? value
    : 'application/octet-stream';
}

export function registerChatFileUploads(app: FastifyInstance, hooks: Hooks) {
  // Encapsulation keeps this streaming parser away from existing JSON/multipart routes.
  app.register(async (scope) => {
    scope.addContentTypeParser('application/octet-stream', (_request, payload, done) =>
      done(null, payload),
    );

    scope.post(
      '/v1/chats/:chatId/file-uploads',
      { config: { rateLimit: { max: 12, timeWindow: '1 minute' } } },
      async (request, reply) => {
        const user = await hooks.requireUser(request, reply);
        if (!user) return;
        const { chatId } = z.object({ chatId: z.string().uuid() }).parse(request.params);
        if (!(await hooks.canUpload(chatId, user.id)))
          return reply.code(403).send({ code: 'UPLOAD_NOT_ALLOWED' });
        const input = z
          .object({
            filename: z.string().min(1).max(255),
            mime: z.string().min(1).max(255).default('application/octet-stream'),
            size: z
              .number()
              .int()
              .positive()
              .max(1024 ** 3),
            caption: z.string().trim().max(1000).default(''),
            replyToMessageId: z.string().uuid().optional(),
          })
          .parse(request.body);
        const entitlement = await readSubscription(user.id);
        if (input.size > entitlement.limits.maxFileBytes)
          return reply
            .code(413)
            .send({ code: 'FILE_TOO_LARGE', maxFileBytes: entitlement.limits.maxFileBytes });
        if (!storage) return reply.code(503).send({ code: 'UPLOAD_STORAGE_UNAVAILABLE' });
        let reserved: string | undefined;
        try {
          const result = await transaction(async (client) => {
            await client.query("SELECT pg_advisory_xact_lock(hashtext('trlka-chat-file-storage'))");
            const usage = await client.query<{ active: number; reserved: string; total: number }>(
              `SELECT
            count(*) FILTER(WHERE user_id=$1 AND status='active' AND expires_at>now())::int active,
            count(*)::int total,
            COALESCE(sum(size),0)::text reserved FROM chat_file_uploads`,
              [user.id],
            );
            if ((usage.rows[0]?.active ?? 0) >= 2)
              return { error: 'UPLOAD_CONCURRENCY_LIMIT' } as const;
            if (
              (usage.rows[0]?.total ?? 0) >= CHAT_UPLOAD_STORAGE_MAX_ROWS ||
              Number(usage.rows[0]?.reserved ?? 0) + input.size > env.CHAT_UPLOAD_STORAGE_MAX_BYTES
            )
              return { error: 'UPLOAD_STORAGE_FULL' } as const;
            const created = await client.query<Upload>(
              `INSERT INTO chat_file_uploads(user_id,chat_id,filename,mime,size,caption,reply_to_message_id)
            VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
              [
                user.id,
                chatId,
                fileName(input.filename),
                fileMime(input.mime),
                input.size,
                input.caption,
                input.replyToMessageId ?? null,
              ],
            );
            const upload = created.rows[0]!;
            await storage!.reserve(upload.id, input.size);
            reserved = upload.id;
            return { upload: status(upload), chunkBytes: FILE_UPLOAD_CHUNK_BYTES };
          });
          if ('error' in result)
            return reply
              .code(result.error === 'UPLOAD_STORAGE_FULL' ? 507 : 429)
              .send({ code: result.error });
          return reply.code(201).send(result);
        } catch (error) {
          if (reserved) await storage.remove(reserved).catch(() => {});
          return errorReply(reply, error);
        }
      },
    );

    scope.get('/v1/chats/:chatId/file-uploads/:uploadId', async (request, reply) => {
      const user = await hooks.requireUser(request, reply);
      if (!user) return;
      const { chatId, uploadId } = paramsSchema.parse(request.params);
      if (!(await hooks.canUpload(chatId, user.id)))
        return reply.code(403).send({ code: 'UPLOAD_NOT_ALLOWED' });
      const result = await db.query<Upload>(
        "SELECT * FROM chat_file_uploads WHERE id=$1 AND user_id=$2 AND chat_id=$3 AND status='active' AND expires_at>now()",
        [uploadId, user.id, chatId],
      );
      if (!result.rows[0]) return reply.code(404).send({ code: 'UPLOAD_NOT_FOUND' });
      return reply
        .header('cache-control', 'private,no-store')
        .send({ upload: status(result.rows[0]), chunkBytes: FILE_UPLOAD_CHUNK_BYTES });
    });

    scope.put(
      '/v1/chats/:chatId/file-uploads/:uploadId',
      {
        bodyLimit: FILE_UPLOAD_CHUNK_BYTES,
        config: { rateLimit: { max: 180, timeWindow: '1 minute' } },
      },
      async (request, reply) => {
        const user = await hooks.requireUser(request, reply);
        if (!user) return;
        const { chatId, uploadId } = paramsSchema.parse(request.params);
        const { offset } = z
          .object({
            offset: z.coerce
              .number()
              .int()
              .min(0)
              .max(1024 ** 3),
          })
          .parse(request.query);
        if (!storage) return reply.code(503).send({ code: 'UPLOAD_STORAGE_UNAVAILABLE' });
        if (!(await hooks.canUpload(chatId, user.id)))
          return reply.code(403).send({ code: 'UPLOAD_NOT_ALLOWED' });
        if (!(request.body instanceof Readable))
          return reply.code(415).send({ code: 'BINARY_CHUNK_REQUIRED' });
        // A total deadline also bounds peers that trickle bytes to avoid idle timeouts.
        const deadline = setTimeout(
          () => request.raw.destroy(new Error('Chunk upload timed out')),
          60_000,
        );
        deadline.unref();
        try {
          const result = await transaction(async (client) => {
            const found = await client.query<Upload>(
              "SELECT * FROM chat_file_uploads WHERE id=$1 AND user_id=$2 AND chat_id=$3 AND status='active' AND expires_at>now() FOR UPDATE",
              [uploadId, user.id, chatId],
            );
            const upload = found.rows[0];
            if (!upload) return { error: 'UPLOAD_NOT_FOUND', status: 404 } as const;
            if (upload.received_size !== offset)
              return {
                error: 'UPLOAD_OFFSET_MISMATCH',
                status: 409,
                offset: upload.received_size,
              } as const;
            if (upload.size > (await readSubscription(user.id, client)).limits.maxFileBytes)
              return { error: 'FILE_TOO_LARGE', status: 413 } as const;
            const expected = Math.min(FILE_UPLOAD_CHUNK_BYTES, upload.size - offset);
            if (expected < 1) return { error: 'UPLOAD_ALREADY_RECEIVED', status: 409 } as const;
            const length = request.headers['content-length'];
            if (length !== undefined && Number(length) !== expected)
              return { error: 'INVALID_CHUNK_LENGTH', status: 400 } as const;
            await storage!.writeChunk(uploadId, offset, expected, request.body as Readable);
            const updated = await client.query<Upload>(
              'UPDATE chat_file_uploads SET received_size=received_size+$2 WHERE id=$1 RETURNING *',
              [uploadId, expected],
            );
            return { upload: status(updated.rows[0]!) };
          });
          if ('error' in result)
            return reply.code(result.status ?? 500).send({
              code: result.error,
              ...('offset' in result ? { offset: result.offset } : {}),
            });
          return result;
        } catch (error) {
          return errorReply(reply, error);
        } finally {
          clearTimeout(deadline);
        }
      },
    );

    scope.post(
      '/v1/chats/:chatId/file-uploads/:uploadId/complete',
      { config: { rateLimit: { max: 12, timeWindow: '1 minute' } } },
      async (request, reply) => {
        const user = await hooks.requireUser(request, reply);
        if (!user) return;
        const { chatId, uploadId } = paramsSchema.parse(request.params);
        if (!storage) return reply.code(503).send({ code: 'UPLOAD_STORAGE_UNAVAILABLE' });
        if (!(await hooks.canUpload(chatId, user.id)))
          return reply.code(403).send({ code: 'UPLOAD_NOT_ALLOWED' });
        try {
          if (env.CHAT_UPLOAD_REQUIRE_MIRROR) {
            const preparation = await transaction(async (client) => {
              const found = await client.query<Upload>(
                'SELECT * FROM chat_file_uploads WHERE id=$1 AND user_id=$2 AND chat_id=$3 FOR UPDATE',
                [uploadId, user.id, chatId],
              );
              const upload = found.rows[0];
              if (!upload) return { error: 'UPLOAD_NOT_FOUND', status: 404 } as const;
              if (upload.status === 'complete') return { alreadyComplete: true } as const;
              if (upload.expires_at.getTime() <= Date.now())
                return { error: 'UPLOAD_EXPIRED', status: 410 } as const;
              if (upload.received_size !== upload.size)
                return { error: 'UPLOAD_INCOMPLETE', status: 409 } as const;
              if (upload.size > (await readSubscription(user.id, client)).limits.maxFileBytes)
                return { error: 'FILE_TOO_LARGE', status: 413 } as const;
              if (!(await hooks.canUpload(chatId, user.id, client)))
                return { error: 'UPLOAD_NOT_ALLOWED', status: 403 } as const;
              await storage!.verify(upload.id, upload.size);
              return { uploadId: upload.id, size: upload.size };
            });
            if ('error' in preparation)
              return reply.code(preparation.status ?? 500).send({ code: preparation.error });
            if (!('alreadyComplete' in preparation)) {
              const controller = new AbortController(),
                onClose = () => controller.abort();
              reply.raw.once('close', onClose);
              if (reply.raw.destroyed) controller.abort();
              try {
                await awaitUploadMirror(
                  {
                    requestDirectory: env.CHAT_UPLOAD_MIRROR_REQUEST_DIR!,
                    receiptDirectory: env.CHAT_UPLOAD_MIRROR_RECEIPT_DIR!,
                  },
                  preparation.uploadId,
                  preparation.size,
                  { signal: controller.signal },
                );
              } finally {
                reply.raw.removeListener('close', onClose);
              }
              const currentUser = await hooks.requireUser(request, reply);
              if (!currentUser) return;
              if (currentUser.id !== user.id)
                return reply.code(403).send({ code: 'UPLOAD_NOT_ALLOWED' });
            }
          }
          const result = await transaction(async (client) => {
            const found = await client.query<Upload>(
              'SELECT * FROM chat_file_uploads WHERE id=$1 AND user_id=$2 AND chat_id=$3 FOR UPDATE',
              [uploadId, user.id, chatId],
            );
            const upload = found.rows[0];
            if (!upload) return { error: 'UPLOAD_NOT_FOUND', status: 404 } as const;
            if (upload.status === 'complete')
              return upload.message_id
                ? { messageId: upload.message_id, duplicate: true }
                : ({ error: 'UPLOAD_NOT_FOUND', status: 404 } as const);
            if (upload.expires_at.getTime() <= Date.now())
              return { error: 'UPLOAD_EXPIRED', status: 410 } as const;
            if (upload.received_size !== upload.size)
              return { error: 'UPLOAD_INCOMPLETE', status: 409 } as const;
            if (upload.size > (await readSubscription(user.id, client)).limits.maxFileBytes)
              return { error: 'FILE_TOO_LARGE', status: 413 } as const;
            if (hooks.paced(reply, chatId, user.id))
              return { error: 'CHAT_SEND_PACED', status: 429 } as const;
            // Recheck membership at commit, including revocation while the upload was running.
            const member = await client.query(
              'SELECT 1 FROM chat_members WHERE chat_id=$1 AND user_id=$2 AND left_at IS NULL FOR SHARE',
              [chatId, user.id],
            );
            if (!member.rowCount || !(await hooks.canUpload(chatId, user.id, client)))
              return { error: 'UPLOAD_NOT_ALLOWED', status: 403 } as const;
            await storage!.verify(uploadId, upload.size);
            const messageId = await hooks.insertMessage(client, {
              chatId,
              senderId: user.id,
              kind: 'file',
              body: upload.caption,
              metadata: { filename: upload.filename, mime: upload.mime, size: upload.size },
              replyToMessageId: upload.reply_to_message_id ?? undefined,
            });
            if (!messageId) return { error: 'REPLY_MESSAGE_NOT_FOUND', status: 404 } as const;
            await client.query(
              'INSERT INTO message_files(message_id,filename,mime,size,data,storage_key) VALUES($1,$2,$3,$4,NULL,$5)',
              [messageId, upload.filename, upload.mime, upload.size, uploadId],
            );
            await client.query(
              "UPDATE chat_file_uploads SET status='complete',message_id=$2 WHERE id=$1",
              [uploadId, messageId],
            );
            return { messageId, duplicate: false };
          });
          if ('error' in result) {
            if (!reply.sent) return reply.code(result.status ?? 500).send({ code: result.error });
            return;
          }
          const message = await hooks.loadMessage(result.messageId);
          if (!message) return reply.code(404).send({ code: 'FILE_NOT_FOUND' });
          if (!result.duplicate) await hooks.publish(chatId, message);
          return reply.code(result.duplicate ? 200 : 201).send({ message });
        } catch (error) {
          return errorReply(reply, error);
        }
      },
    );

    scope.delete('/v1/chats/:chatId/file-uploads/:uploadId', async (request, reply) => {
      const user = await hooks.requireUser(request, reply);
      if (!user) return;
      const { chatId, uploadId } = paramsSchema.parse(request.params);
      // Keep the row locked through removal so a parallel chunk cannot recreate cancelled data.
      await transaction(async (client) => {
        const found = await client.query<Upload>(
          "SELECT * FROM chat_file_uploads WHERE id=$1 AND user_id=$2 AND chat_id=$3 AND status='active' FOR UPDATE",
          [uploadId, user.id, chatId],
        );
        if (!found.rowCount) return;
        if (storage) await storage.remove(uploadId);
        await client.query('DELETE FROM chat_file_uploads WHERE id=$1', [uploadId]);
      });
      return reply.code(204).send();
    });
  });
}

/** Authentication and chat membership must have been checked by the caller. */
export async function sendStoredChatFile(
  request: FastifyRequest,
  reply: FastifyReply,
  key: string,
  size: number,
) {
  if (!storage) return reply.code(503).send({ code: 'UPLOAD_STORAGE_UNAVAILABLE' });
  try {
    await storage.verify(key, size);
    const range = parseDownloadRange(request.headers.range, size);
    if (range === false) return reply.code(416).header('content-range', `bytes */${size}`).send();
    const start = range?.start ?? 0,
      end = range?.end ?? size - 1;
    if (range) reply.code(206).header('content-range', `bytes ${start}-${end}/${size}`);
    return reply
      .header('accept-ranges', 'bytes')
      .header('content-length', end - start + 1)
      .send(Readable.from(storage.read(key, size, start, end)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return reply.code(503).send({ code: 'UPLOAD_STORAGE_UNAVAILABLE' });
    throw error;
  }
}

let orphanScanAfter = '';
export async function pruneChatFileUploads() {
  if (!storage) return;
  // Bounded batches. Completed files remain until their message is removed/expired.
  for (let count = 0; count < 50; count++) {
    const removed = await transaction(async (client) => {
      const candidate = await client.query<{
        id: string;
      }>(`SELECT upload.id FROM chat_file_uploads upload WHERE
        (upload.status='active' AND (upload.expires_at<now() OR NOT EXISTS(SELECT 1 FROM users owner WHERE owner.id=upload.user_id AND owner.deleted_at IS NULL))) OR
        (upload.status='complete' AND NOT EXISTS(SELECT 1 FROM message_files file JOIN messages message ON message.id=file.message_id WHERE file.storage_key=upload.id AND (message.expires_at IS NULL OR message.expires_at>now())))
        ORDER BY upload.created_at LIMIT 1 FOR UPDATE OF upload SKIP LOCKED`);
      const id = candidate.rows[0]?.id;
      if (!id) return false;
      // Expired messages may still reference the file until regular message retention cleanup.
      await client.query('DELETE FROM message_files WHERE storage_key=$1', [id]);
      await storage.remove(id);
      await client.query('DELETE FROM chat_file_uploads WHERE id=$1', [id]);
      return true;
    });
    if (!removed) break;
  }
  // Cascading deletion of a chat/account can remove its metadata before the file cleaner sees it.
  // Serialize against upload creation, whose uncommitted DB row must never look like an orphan.
  await transaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('trlka-chat-file-storage'))");
    const ids = await storage.listUploadIds(orphanScanAfter, 50);
    if (!ids.length) {
      orphanScanAfter = '';
      return;
    }
    for (const id of ids) {
      const row = await client.query('SELECT 1 FROM chat_file_uploads WHERE id=$1', [id]);
      if (!row.rowCount) await storage.remove(id);
      orphanScanAfter = id;
    }
  });
}
