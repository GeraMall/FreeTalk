import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import {
  FILE_UPLOAD_CHUNK_BYTES,
  PLAN_LIMITS,
  TRLKA_PLUS_PRICE_RUB,
  type AccountSubscription,
} from '@freetalk/protocol';
import type { AuthenticatedUser } from './auth-service.js';
import { db, transaction } from './db.js';
import { env } from './env.js';

type RequireUser = (
  request: FastifyRequest,
  reply: FastifyReply,
) => Promise<AuthenticatedUser | null>;

export async function readSubscription(
  userId: string,
  client: Pick<PoolClient, 'query'> = db,
): Promise<AccountSubscription> {
  const result = await client.query<{ expires_at: Date }>(
    `SELECT expires_at FROM user_subscriptions
     WHERE user_id=$1 AND revoked_at IS NULL AND expires_at>now()`,
    [userId],
  );
  const expiry = result.rows[0]?.expires_at;
  const plan = expiry ? 'plus' : 'basic';
  return {
    subscription: {
      plan,
      displayName: expiry ? 'Trlka Plus' : 'Basic',
      expiresAt: expiry?.toISOString() ?? null,
      source: expiry ? 'admin' : 'none',
      status: 'active',
    },
    limits: { ...PLAN_LIMITS[plan] },
    offer: {
      name: 'Trlka Plus',
      priceRub: TRLKA_PLUS_PRICE_RUB,
      period: 'month',
      checkoutAvailable: false,
    },
    uploads: {
      chunkBytes: FILE_UPLOAD_CHUNK_BYTES,
      resumableAvailable: Boolean(env.CHAT_UPLOAD_STORAGE_DIR),
    },
  };
}

export function registerSubscriptions(app: FastifyInstance, requireUser: RequireUser) {
  app.get('/v1/me/subscription', async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    return reply.header('cache-control', 'private,no-store').send(await readSubscription(user.id));
  });

  app.put(
    '/v1/admin/users/:userId/subscription',
    { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const actor = await requireUser(request, reply);
      if (!actor) return;
      if (actor.role !== 'admin') return reply.code(403).send({ code: 'ADMIN_REQUIRED' });
      const { userId } = z.object({ userId: z.string().uuid() }).parse(request.params);
      const input = z
        .discriminatedUnion('plan', [
          z.object({ plan: z.literal('basic'), reason: z.string().trim().min(5).max(500) }),
          z.object({
            plan: z.literal('plus'),
            reason: z.string().trim().min(5).max(500),
            expiresAt: z.string().datetime(),
          }),
        ])
        .parse(request.body);
      const expiry = input.plan === 'plus' ? new Date(input.expiresAt) : null;
      if (
        expiry &&
        (expiry.getTime() <= Date.now() + 60_000 ||
          expiry.getTime() > Date.now() + 366 * 86_400_000)
      )
        return reply
          .code(400)
          .send({
            code: 'INVALID_SUBSCRIPTION_EXPIRY',
            message: 'Срок должен быть от одной минуты до 366 дней',
          });
      const found = await transaction(async (client) => {
        const target = await client.query(
          'SELECT id FROM users WHERE id=$1 AND deleted_at IS NULL FOR UPDATE',
          [userId],
        );
        if (!target.rowCount) return false;
        if (expiry)
          await client.query(
            `INSERT INTO user_subscriptions(user_id,expires_at,granted_by,reason)
        VALUES($1,$2,$3,$4) ON CONFLICT(user_id) DO UPDATE SET expires_at=EXCLUDED.expires_at,granted_by=EXCLUDED.granted_by,reason=EXCLUDED.reason,revoked_at=NULL,updated_at=now()`,
            [userId, expiry, actor.id, input.reason],
          );
        else
          await client.query(
            'UPDATE user_subscriptions SET revoked_at=now(),updated_at=now() WHERE user_id=$1',
            [userId],
          );
        await client.query(
          'INSERT INTO subscription_audit(user_id,actor_id,action,expires_at,reason) VALUES($1,$2,$3,$4,$5)',
          [userId, actor.id, expiry ? 'grant' : 'revoke', expiry, input.reason],
        );
        return true;
      });
      if (!found) return reply.code(404).send({ code: 'USER_NOT_FOUND' });
      return reply.header('cache-control', 'private,no-store').send(await readSubscription(userId));
    },
  );
}
