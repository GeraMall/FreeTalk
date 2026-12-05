import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AuthenticatedUser, UserRow } from './auth-service.js';
import { db, transaction } from './db.js';
import { publicApiUrl } from './env.js';
import { randomToken, tokenHash } from './security.js';

type RequireUser = (
  request: FastifyRequest,
  reply: FastifyReply,
) => Promise<AuthenticatedUser | null>;
const TICKET_TTL_MS = 15 * 60_000;

export function registerFileDownloadTickets(app: FastifyInstance, requireUser: RequireUser) {
  app.post(
    '/v1/messages/:messageId/file-download',
    { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const user = await requireUser(request, reply);
      if (!user) return;
      const { messageId } = z.object({ messageId: z.string().uuid() }).parse(request.params);
      const token = randomToken(32),
        expiresAt = new Date(Date.now() + TICKET_TTL_MS);
      const created = await transaction(async (client) => {
        const file = await client.query(
          `SELECT 1 FROM message_files file JOIN messages message ON message.id=file.message_id
        JOIN chat_members member ON member.chat_id=message.chat_id AND member.user_id=$2 AND member.left_at IS NULL
        WHERE message.id=$1 AND (message.expires_at IS NULL OR message.expires_at>now())`,
          [messageId, user.id],
        );
        if (!file.rowCount) return false;
        await client.query('DELETE FROM file_download_tickets WHERE expires_at<=now()');
        await client.query(
          'INSERT INTO file_download_tickets(token_hash,session_id,message_id,expires_at) VALUES($1,$2,$3,$4)',
          [tokenHash(token), user.sessionId, messageId, expiresAt],
        );
        return true;
      });
      if (!created) return reply.code(404).send({ code: 'FILE_NOT_FOUND' });
      return reply
        .header('cache-control', 'private,no-store')
        .send({
          url: publicApiUrl(`/v1/messages/${messageId}/file?download=${encodeURIComponent(token)}`),
          expiresAt: expiresAt.toISOString(),
        });
    },
  );
}

/** A URL capability is limited to one file and revalidates its owning session on every request. */
export async function authenticateFileDownload(
  request: FastifyRequest,
  reply: FastifyReply,
  requireUser: RequireUser,
) {
  const query = z
    .object({ download: z.string().min(32).max(256).optional() })
    .safeParse(request.query);
  if (!query.success) {
    reply.code(401).send({ code: 'INVALID_DOWNLOAD_TICKET' });
    return null;
  }
  if (!query.data.download) return requireUser(request, reply);
  const { messageId } = z.object({ messageId: z.string().uuid() }).parse(request.params);
  const result = await db.query<UserRow & { session_id: string }>(
    `SELECT users.*,session.id session_id
    FROM file_download_tickets ticket JOIN sessions session ON session.id=ticket.session_id
    JOIN users ON users.id=session.user_id
    WHERE ticket.token_hash=$1 AND ticket.message_id=$2 AND ticket.expires_at>now()
      AND session.revoked_at IS NULL AND session.refresh_expires_at>now()
      AND users.deleted_at IS NULL AND users.email_verified_at IS NOT NULL`,
    [tokenHash(query.data.download), messageId],
  );
  const row = result.rows[0];
  if (!row) {
    reply
      .code(401)
      .header('cache-control', 'private,no-store')
      .send({ code: 'DOWNLOAD_TICKET_EXPIRED' });
    return null;
  }
  return { ...row, sessionId: row.session_id };
}
