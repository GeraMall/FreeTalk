import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import type { AuthenticatedUser } from './auth-service.js';
import { db, transaction } from './db.js';
import { env, publicApiUrl } from './env.js';
import {
  AppleVoipProvider,
  APPLE_VOIP_TOPIC,
  type ApplePushEnvironment,
  type IncomingAppleCall,
} from './apple-voip-provider.js';
import { liveInvitationSql } from './call-invitation-state.js';

type RequireUser = (
  request: FastifyRequest,
  reply: FastifyReply,
) => Promise<AuthenticatedUser | null>;
const tokenSchema = z
  .string()
  .regex(/^(?:[a-fA-F0-9]{2}){16,256}$/)
  .transform((value) => value.toLowerCase());
const deviceSchema = z
  .object({ token: tokenSchema, environment: z.enum(['sandbox', 'production']) })
  .strict();
let provider: AppleVoipProvider | undefined;

export function configureAppleVoip(app: FastifyInstance) {
  if (!env.APNS_TEAM_ID || !env.APNS_KEY_ID || !env.APNS_PRIVATE_KEY_PATH) return;
  let privateKey: string;
  try {
    privateKey = readFileSync(env.APNS_PRIVATE_KEY_PATH, 'utf8');
  } catch {
    throw new Error('Apple VoIP signing key could not be loaded');
  }
  provider = new AppleVoipProvider({
    teamId: env.APNS_TEAM_ID,
    keyId: env.APNS_KEY_ID,
    privateKey,
    topic: env.APNS_VOIP_TOPIC ?? APPLE_VOIP_TOPIC,
  });
  app.addHook('onClose', async () => {
    provider?.close();
    provider = undefined;
  });
}

export function registerAppleVoip(app: FastifyInstance, requireUser: RequireUser) {
  app.put(
    '/v1/me/apple-voip-device',
    { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const user = await requireUser(request, reply);
      if (!user) return;
      const input = deviceSchema.parse(request.body);
      const registered = await transaction(async (client) => {
        // Serialize rebinding one physical token across two account sessions.
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
          `apple-voip:${input.environment}:${input.token}`,
        ]);
        const active = await client.query(
          'SELECT id FROM sessions WHERE id=$1 AND user_id=$2 AND revoked_at IS NULL AND refresh_expires_at>now() FOR UPDATE',
          [user.sessionId, user.id],
        );
        if (!active.rowCount) return false;
        await client.query(
          'DELETE FROM apple_voip_devices WHERE token=$1 AND environment=$2 AND session_id<>$3',
          [input.token, input.environment, user.sessionId],
        );
        await client.query(
          `INSERT INTO apple_voip_devices(session_id,token,environment) VALUES($1,$2,$3)
           ON CONFLICT(session_id) DO UPDATE SET token=EXCLUDED.token,environment=EXCLUDED.environment,
             registered_at=now(),generation=CASE
               WHEN apple_voip_devices.token=EXCLUDED.token AND apple_voip_devices.environment=EXCLUDED.environment
               THEN apple_voip_devices.generation ELSE gen_random_uuid() END`,
          [user.sessionId, input.token, input.environment],
        );
        return true;
      });
      if (!registered) return reply.code(401).send({ code: 'UNAUTHORIZED' });
      return { ok: true, enabled: Boolean(provider) };
    },
  );
  app.delete('/v1/me/apple-voip-device', async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const input = z
      .object({ token: tokenSchema.optional() })
      .strict()
      .parse(request.body ?? {});
    await db.query(
      'DELETE FROM apple_voip_devices WHERE session_id=$1 AND ($2::text IS NULL OR token=$2::text)',
      [user.sessionId, input.token ?? null],
    );
    return { ok: true };
  });
}

type Delivery = {
  device_id: string;
  token: string;
  environment: ApplePushEnvironment;
  generation: string;
  registered_at: string;
  invitation_id: string;
  invitee_id: string;
  room_id: string;
  inviter_id: string;
  display_name: string;
  has_avatar: boolean;
  expires_at: Date;
};

// The social-route maintenance timer runs this in bounded batches. Old claims
// may only be removed after their invitation has expired, so purging cannot
// make an active call eligible for duplicate delivery.
export async function pruneAppleVoipState() {
  await db.query(`WITH stale AS (
    SELECT delivery.invitation_id,delivery.device_id FROM apple_voip_deliveries delivery
    JOIN call_invitations invitation ON invitation.id=delivery.invitation_id
    WHERE delivery.created_at<now()-interval '1 day' AND invitation.expires_at<=now()
    ORDER BY delivery.created_at LIMIT 1000 FOR UPDATE OF delivery SKIP LOCKED
  ) DELETE FROM apple_voip_deliveries delivery USING stale
    WHERE delivery.invitation_id=stale.invitation_id AND delivery.device_id=stale.device_id`);
  await db.query(`WITH stale AS (
    SELECT device.id FROM apple_voip_devices device
    JOIN sessions session ON session.id=device.session_id
    WHERE session.revoked_at IS NOT NULL OR session.refresh_expires_at<=now()
    ORDER BY device.registered_at LIMIT 1000 FOR UPDATE OF device,session SKIP LOCKED
  ) DELETE FROM apple_voip_devices device USING stale WHERE device.id=stale.id`);
}

export async function deliverAppleIncomingCall(
  invitationId: string,
  transport: Pick<AppleVoipProvider, 'send'> | undefined = provider,
) {
  if (!transport) return;
  // No queue of delayed/retried calls. Claim once, using only current authoritative
  // rows. Session and invitation state are checked again after APNs connects.
  const devices = await db.query<Delivery>(
    `WITH eligible AS (
       SELECT device.id AS device_id,device.token,device.environment,device.generation,
         device.registered_at::text AS registered_at,
         invitation.id AS invitation_id,invitation.invitee_id,invitation.room_id,invitation.inviter_id,
         caller.display_name,caller.avatar_data IS NOT NULL AS has_avatar,invitation.expires_at
       FROM call_invitations invitation
       JOIN users caller ON caller.id=invitation.inviter_id
       JOIN sessions session ON session.user_id=invitation.invitee_id
       JOIN apple_voip_devices device ON device.session_id=session.id
       WHERE invitation.id=$1 AND invitation.status='pending' AND (${liveInvitationSql})
         AND session.revoked_at IS NULL AND session.refresh_expires_at>now()
     ), claimed AS (
       INSERT INTO apple_voip_deliveries(invitation_id,device_id,generation)
       SELECT invitation_id,device_id,generation FROM eligible ON CONFLICT DO NOTHING
       RETURNING invitation_id,device_id
     ) SELECT eligible.* FROM eligible JOIN claimed USING(invitation_id,device_id)`,
    [invitationId],
  );
  await Promise.allSettled(
    devices.rows.map(async (device) => {
      const call: IncomingAppleCall = {
        type: 'incoming-call',
        invitationId: device.invitation_id,
        callUUID: device.invitation_id,
        recipientId: device.invitee_id,
        roomId: device.room_id,
        inviter: {
          id: device.inviter_id,
          displayName: device.display_name,
          avatarUrl: device.has_avatar
            ? publicApiUrl(`/v1/users/${device.inviter_id}/avatar`)
            : null,
        },
        expiresAt: device.expires_at.toISOString(),
      };
      const outcome = await transport.send(device.token, device.environment, call, async () => {
        const active = await db.query(
          `SELECT 1 FROM apple_voip_devices device
         JOIN sessions session ON session.id=device.session_id
         JOIN call_invitations invitation ON invitation.invitee_id=session.user_id
         WHERE device.id=$1 AND device.generation=$2 AND device.token=$3 AND device.environment=$4
           AND session.revoked_at IS NULL AND session.refresh_expires_at>now()
           AND invitation.id=$5 AND invitation.status='pending' AND (${liveInvitationSql})`,
          [device.device_id, device.generation, device.token, device.environment, invitationId],
        );
        return Boolean(active.rowCount);
      });
      if (outcome.invalidToken) {
        // A delayed 410 for the previous registration must not delete a new token.
        await db.query(
          `DELETE FROM apple_voip_devices WHERE id=$1 AND generation=$2 AND token=$3 AND environment=$4
         AND registered_at=$5 AND ($6::double precision IS NULL OR registered_at<=to_timestamp($6::double precision/1000))`,
          [
            device.device_id,
            device.generation,
            device.token,
            device.environment,
            device.registered_at,
            outcome.invalidatedAt ?? null,
          ],
        );
      }
    }),
  );
}
