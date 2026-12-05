import { registerAppearance } from './appearance.js';
import { apiRequestLogSerializer } from './request-log.js';
import { activePlusBadgeSQL } from './plus-badge.js';
import { readSubscription, registerSubscriptions } from './subscriptions.js';
import { pruneChatFileUploads } from './chat-file-uploads.js';
import { registerChatInteractions } from './chat-interactions.js';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import websocket from '@fastify/websocket';
import { z, ZodError } from 'zod';
import {
  authenticate,
  authenticateAccessToken,
  issueSession,
  publicUser,
  recordSecurityEvent,
  rotateSession,
  type UserRow,
} from './auth-service.js';
import { db, transaction } from './db.js';
import { env, publicApiUrl, publicAvatarUrl } from './env.js';
import { sendVerification } from './mailer.js';
import { registerPasswordResetRoutes } from './password-reset.js';
import { completeEmailVerification } from './email-verification.js';
import { accountLoginLimited } from './login-throttle.js';
import { publishChatEvent, registerSocialRoutes } from './social-routes.js';
import { registerAndroidPush, startAndroidPush } from './android-push.js';
import { chatRealtimeHub } from './chat-realtime.js';
import { safeImageDimensions } from './image-dimensions.js';
import { registerAdminRoutes } from './admin-routes.js';
import { startInfrastructureSampler } from './infrastructure-metrics.js';
import { registerApiMetrics } from './api-metrics.js';
import { API_VERSION } from './app-version.js';
import { presenceAudience } from './presence-audience.js';
import { startCallReconciliation } from './call-reconciliation.js';
import { ensureCallRoomScope, readCallRoomAccess } from './call-room-access.js';
import { registerMobileBetaRoutes } from './mobile-beta.js';
import { registerPasskeyRoutes } from './passkeys.js';
import { registerQrLoginRoutes } from './qr-login.js';
import { registerWebPush, startWebPush } from './web-push.js';
import { configureAppleVoip, registerAppleVoip } from './apple-voip.js';
import { resolveUnavailableCallInvitations } from './call-invitation-state.js';
import { readPendingCallInvitations } from './pending-call-invitations.js';
import {
  registerServiceChat,
  startSupportDelivery,
  ensureBirthDateNotice,
} from './service-chat.js';
import {
  chatRealtimeClientMessageSchema,
  LEGACY_REGISTRATION_LEGAL_VERSION,
  REGISTRATION_LEGAL_VERSION,
  registrationLegalDocuments,
} from '@freetalk/protocol';
import {
  displayNameSchema,
  emailSchema,
  hashIp,
  hashPassword,
  passwordSchema,
  randomVerificationCode,
  secureSecretEqual,
  tokenHash,
  usernameSchema,
  verifyCaptcha,
  verifyPassword,
} from './security.js';

const app = Fastify({
  logger: {
    serializers: { req: apiRequestLogSerializer },
    redact: {
      paths: [
        'req.remoteAddress',
        'req.remotePort',
        'req.headers.authorization',
        'req.headers.cookie',
        'req.headers["x-freetalk-internal-secret"]',
      ],
      censor: '[REDACTED]',
    },
  },
  bodyLimit: 64 * 1024,
  trustProxy: ['127.0.0.1', '::1'],
});
registerApiMetrics(app);
await app.register(websocket, {
  options: { maxPayload: 8 * 1024, perMessageDeflate: false },
});

const allowedOrigins = env.ALLOWED_ORIGIN.split(',').map((value) => value.trim());
await app.register(cors, {
  origin: allowedOrigins,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
  exposedHeaders: ['Retry-After'],
});
await app.register(rateLimit, { max: 120, timeWindow: '1 minute' });
await app.register(multipart, {
  // Chat images are reduced by the desktop client. Generic chat attachments
  // are accepted up to 30 MB and are validated again by their route.
  limits: { files: 2, fileSize: 30 * 1024 * 1024, fields: 2 },
});

app.setErrorHandler((error, _request, reply) => {
  if (
    typeof error === 'object' &&
    error !== null &&
    'statusCode' in error &&
    error.statusCode === 429
  )
    return reply
      .code(429)
      .send({ code: 'RATE_LIMITED', message: 'Слишком много попыток. Попробуйте позже.' });
  if (error instanceof ZodError)
    return reply.code(400).send({ code: 'INVALID_INPUT', message: error.issues[0]?.message });
  if (
    typeof error === 'object' &&
    error !== null &&
    (('code' in error && error.code === 'FST_ERR_CTP_BODY_TOO_LARGE') ||
      ('statusCode' in error && error.statusCode === 413))
  )
    return reply
      .code(413)
      .send({ code: 'PAYLOAD_TOO_LARGE', message: 'Размер запроса превышает допустимый' });
  if (typeof error === 'object' && error !== null && 'code' in error && error.code === '23505')
    return reply.code(409).send({ code: 'ALREADY_EXISTS', message: 'Значение уже используется' });
  app.log.error(error);
  return reply.code(500).send({ code: 'INTERNAL_ERROR', message: 'Внутренняя ошибка' });
});

const birthNoticeUsers = new Set<string>();
async function requireUser(request: FastifyRequest, reply: FastifyReply) {
  const user = await authenticate(request);
  if (!user) {
    reply.code(401).send({ code: 'UNAUTHORIZED', message: 'Требуется вход' });
    return null;
  }
  if (!user.email_verified_at) {
    reply.code(403).send({ code: 'EMAIL_NOT_VERIFIED', message: 'Подтвердите почту' });
    return null;
  }
  if (!birthNoticeUsers.has(user.id)) {
    birthNoticeUsers.add(user.id);
    if (birthNoticeUsers.size > 5000)
      birthNoticeUsers.delete(birthNoticeUsers.values().next().value!);
    try {
      await ensureBirthDateNotice(user.id);
    } catch {
      birthNoticeUsers.delete(user.id);
      app.log.warn('Birth date reminder temporarily unavailable');
    }
  }
  return user;
}

registerSubscriptions(app, requireUser);

async function publishProfileUpdate(userId: string) {
  const recipients = await db.query<{ user_id: string }>(
    `SELECT $1::uuid AS user_id
     UNION SELECT CASE WHEN user_low_id=$1 THEN user_high_id ELSE user_low_id END
       FROM friendships WHERE user_low_id=$1 OR user_high_id=$1
     UNION SELECT members.user_id FROM chat_members self
       JOIN chat_members members ON members.chat_id=self.chat_id AND members.left_at IS NULL
       WHERE self.user_id=$1 AND self.left_at IS NULL`,
    [userId],
  );
  chatRealtimeHub.publish(
    recipients.rows.map((recipient) => recipient.user_id),
    { type: 'profile-updated', userId },
  );
}

async function publishPresenceUpdate(
  userId: string,
  status: 'online' | 'away' | 'dnd' | 'offline',
) {
  chatRealtimeHub.publish(await presenceAudience(userId), {
    type: 'presence-updated',
    userId,
    status,
  });
}

chatRealtimeHub.onPresenceChanged((userId, status) => {
  void db
    .query(
      `INSERT INTO analytics_user_presence(user_id,status,updated_at) VALUES($1,$2,now())
       ON CONFLICT(user_id) DO UPDATE SET status=EXCLUDED.status,updated_at=now()`,
      [userId, status],
    )
    .catch((error) => app.log.warn({ err: error, userId }, 'Failed to persist presence'));
  void publishPresenceUpdate(userId, status).catch((error) =>
    app.log.warn({ err: error, userId }, 'Failed to publish presence update'),
  );
});

app.get('/v1/chats/realtime', { websocket: true }, (socket, request) => {
  const origin = request.headers.origin;
  if (origin && !allowedOrigins.includes(origin)) {
    socket.close(4403, 'Origin is not allowed');
    return;
  }

  let authenticated = false;
  let authenticationStarted = false;
  let authenticatedUserId: string | undefined;
  let authenticatedSessionId: string | undefined;
  let removeFromHub: (() => void) | undefined;
  let heartbeatAlive = true;
  const authenticationTimeout = setTimeout(() => {
    if (!authenticated) socket.close(4401, 'Authentication timeout');
  }, 5_000);
  authenticationTimeout.unref();

  const heartbeat = setInterval(() => {
    if (!heartbeatAlive) {
      socket.terminate();
      return;
    }
    heartbeatAlive = false;
    socket.ping();
    if (authenticatedSessionId) {
      void db
        .query(
          'SELECT 1 FROM sessions WHERE id=$1 AND revoked_at IS NULL AND refresh_expires_at>now()',
          [authenticatedSessionId],
        )
        .then((result) => {
          if (!result.rowCount && socket.readyState === 1) socket.close(4401, 'Session ended');
        })
        .catch((error: unknown) =>
          app.log.warn({ err: error }, 'Could not validate realtime session'),
        );
    }
  }, 30_000);
  heartbeat.unref();
  socket.on('pong', () => {
    heartbeatAlive = true;
  });

  socket.on('message', (data, isBinary) => {
    if (isBinary) {
      socket.close(1008, 'Unexpected message');
      return;
    }
    if (authenticated) {
      try {
        const input = chatRealtimeClientMessageSchema.parse(JSON.parse(data.toString()));
        if (input.type !== 'presence' || !authenticatedUserId)
          throw new Error('Unexpected message');
        chatRealtimeHub.setPresence(authenticatedUserId, socket, input.status);
      } catch {
        socket.close(1008, 'Invalid message');
      }
      return;
    }
    if (authenticationStarted) {
      socket.close(1008, 'Unexpected message');
      return;
    }
    authenticationStarted = true;
    void (async () => {
      try {
        const input = chatRealtimeClientMessageSchema.parse(JSON.parse(data.toString()));
        if (input.type !== 'authenticate') throw new Error('Authentication required');
        const user = await authenticateAccessToken(input.token);
        if (!user || !user.email_verified_at) {
          socket.close(4401, 'Unauthorized');
          return;
        }
        if (socket.readyState !== 1) return;
        authenticated = true;
        authenticatedUserId = user.id;
        authenticatedSessionId = user.sessionId;
        clearTimeout(authenticationTimeout);
        removeFromHub = chatRealtimeHub.add(user.id, socket);
        try {
          socket.send(JSON.stringify({ type: 'ready' }));
        } catch {
          removeFromHub();
          removeFromHub = undefined;
          authenticated = false;
          authenticatedUserId = undefined;
          socket.close(1011, 'Ready message failed');
        }
        if (authenticated)
          void chatRealtimeHub
            .replayPending(user.id, socket, () => readPendingCallInvitations(user.id))
            .catch((error: unknown) =>
              app.log.warn({ err: error }, 'Incoming-call recovery failed'),
            );
      } catch {
        socket.close(1008, 'Invalid authentication');
      }
    })();
  });

  socket.once('close', () => {
    clearTimeout(authenticationTimeout);
    clearInterval(heartbeat);
    removeFromHub?.();
  });
  socket.once('error', (error) => {
    app.log.warn({ err: error }, 'Chat realtime socket error');
  });
});

app.get('/health', async () => {
  await db.query('SELECT 1');
  return { ok: true, service: 'freetalk-api', version: API_VERSION };
});

app.post(
  '/v1/auth/register',
  { config: { rateLimit: { max: 5, timeWindow: '1 hour' } } },
  async (request, reply) => {
    const input = z
      .object({
        email: emailSchema,
        username: usernameSchema,
        displayName: z.preprocess(
          (value) => (typeof value === 'string' && !value.trim() ? undefined : value),
          displayNameSchema.optional(),
        ),
        password: passwordSchema,
        birthDate: z.iso
          .date()
          .refine((date) => date >= '1900-01-01' && date <= new Date().toISOString().slice(0, 10)),
        acceptedTerms: z.literal(true),
        acceptedPrivacy: z.literal(true),
        legalVersion: z.literal(REGISTRATION_LEGAL_VERSION).optional(),
        captchaToken: z.string().max(4096).optional(),
      })
      .parse(request.body);
    const recent = await db.query<{ count: string }>(
      `SELECT count(*) FROM security_events
       WHERE event_type='registration.created' AND ip_hash=$1 AND created_at > now()-interval '1 hour'`,
      [hashIp(request.ip)],
    );
    if (Number(recent.rows[0]?.count ?? 0) >= 2) {
      if (!input.captchaToken || !(await verifyCaptcha(input.captchaToken, request.ip)))
        return reply.code(403).send({ code: 'CAPTCHA_REQUIRED', message: 'Пройдите CAPTCHA' });
    }
    const passwordHash = await hashPassword(input.password);
    const verificationToken = randomVerificationCode();
    const verificationId = randomUUID();
    const user = await transaction(async (client) => {
      const created = await client.query<UserRow>(
        `INSERT INTO users(email,username,display_name,password_hash,birth_date)
         VALUES($1,$2,$3,$4,$5) RETURNING *`,
        [
          input.email,
          input.username,
          input.displayName ?? input.username,
          passwordHash,
          input.birthDate,
        ],
      );
      const row = created.rows[0]!;
      await client.query(
        `INSERT INTO terms_acceptance(user_id,terms_version,privacy_version) VALUES($1,$2,$3)`,
        [
          row.id,
          input.legalVersion ?? LEGACY_REGISTRATION_LEGAL_VERSION,
          input.legalVersion ?? LEGACY_REGISTRATION_LEGAL_VERSION,
        ],
      );
      await client.query(
        `INSERT INTO email_verifications(id,user_id,token_hash,expires_at)
         VALUES($1,$2,$3,now()+interval '30 minutes')`,
        [verificationId, row.id, tokenHash(`${verificationId}:${verificationToken}`)],
      );
      return row;
    });
    await recordSecurityEvent(request, 'registration.created', user.id);
    await sendVerification(user.email, verificationToken);
    return reply.code(201).send({ user: publicUser(user), verificationRequired: true });
  },
);

app.post(
  '/v1/auth/login',
  { config: { rateLimit: { max: 15, timeWindow: '15 minutes' } } },
  async (request, reply) => {
    const input = z
      .object({
        login: z.string().trim().min(3).max(254),
        password: z.string().max(256),
        captchaToken: z.string().max(4096).optional(),
      })
      .parse(request.body);
    const login = input.login.replace(/^@/, '').toLowerCase();
    const failed = await db.query<{ count: string }>(
      `SELECT count(*) FROM security_events
       WHERE event_type IN ('login.failed','mobile_beta.login_failed')
         AND ip_hash=$1 AND created_at > now()-interval '15 minutes'`,
      [hashIp(request.ip)],
    );
    const failedCount = Number(failed.rows[0]?.count ?? 0);
    if (failedCount >= 10)
      return reply.code(429).send({ code: 'LOGIN_RATE_LIMITED', message: 'Попробуйте позже' });
    if (
      failedCount >= 3 &&
      (!input.captchaToken || !(await verifyCaptcha(input.captchaToken, request.ip)))
    )
      return reply.code(403).send({ code: 'CAPTCHA_REQUIRED', message: 'Пройдите CAPTCHA' });
    const found = await db.query<UserRow>(
      `SELECT users.*,${activePlusBadgeSQL('users.id')} AS has_plus FROM users WHERE (email=$1 OR username=$1) AND deleted_at IS NULL`,
      [login],
    );
    const user = found.rows[0];
    if (user && (await accountLoginLimited(user.id)))
      return reply.code(429).send({ code: 'LOGIN_RATE_LIMITED', message: 'Попробуйте позже' });
    if (!user || !(await verifyPassword(user.password_hash, input.password))) {
      await recordSecurityEvent(request, 'login.failed', user?.id);
      return reply.code(401).send({ code: 'INVALID_CREDENTIALS', message: 'Неверные данные' });
    }
    if (!user.email_verified_at)
      return reply.code(403).send({ code: 'EMAIL_NOT_VERIFIED', message: 'Подтвердите почту' });
    const session = await transaction((client) => issueSession(client, user.id, request));
    await recordSecurityEvent(request, 'login.succeeded', user.id);
    return { user: publicUser(user), session };
  },
);

app.post('/v1/auth/refresh', async (request, reply) => {
  const { refreshToken } = z
    .object({ refreshToken: z.string().min(32).max(256) })
    .parse(request.body);
  const session = await rotateSession(refreshToken, request);
  if (!session)
    return reply.code(401).send({ code: 'INVALID_SESSION', message: 'Сессия завершена' });
  return { session };
});

app.post(
  '/v1/auth/resend-verification',
  { config: { rateLimit: { max: 3, timeWindow: '1 hour' } } },
  async (request) => {
    const { email } = z.object({ email: emailSchema }).parse(request.body);
    const result = await db.query<UserRow>(
      'SELECT * FROM users WHERE email=$1 AND email_verified_at IS NULL AND deleted_at IS NULL',
      [email],
    );
    const user = result.rows[0];
    if (user) {
      const token = randomVerificationCode();
      const verificationId = randomUUID();
      const issued = await transaction(async (client) => {
        await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [user.id]);
        const recent = await client.query<{ count: string }>(
          `SELECT count(*) FROM email_verifications WHERE user_id=$1
           AND created_at>now()-interval '1 hour'`,
          [user.id],
        );
        if (Number(recent.rows[0]?.count ?? 0) >= 4) return false;
        await client.query(
          `UPDATE email_verifications SET used_at=now()
           WHERE user_id=$1 AND used_at IS NULL`,
          [user.id],
        );
        await client.query(
          `INSERT INTO email_verifications(id,user_id,token_hash,expires_at)
           VALUES($1,$2,$3,now()+interval '30 minutes')`,
          [verificationId, user.id, tokenHash(`${verificationId}:${token}`)],
        );
        return true;
      });
      if (issued) await sendVerification(user.email, token);
    }
    return { message: 'Если подтверждение требуется, новое письмо отправлено.' };
  },
);

app.post('/v1/auth/logout', async (request, reply) => {
  const user = await authenticate(request);
  if (user) await db.query('UPDATE sessions SET revoked_at=now() WHERE id=$1', [user.sessionId]);
  return reply.code(204).send();
});

app.post(
  '/v1/auth/verify-email',
  { config: { rateLimit: { max: 10, timeWindow: '15 minutes' } } },
  async (request, reply) => {
    const input = z
      .union([
        z.object({ email: emailSchema, code: z.string().regex(/^\d{6}$/) }),
        z.object({ token: z.string().min(32).max(256) }),
      ])
      .parse(request.body);
    const verified = await completeEmailVerification(input, request);
    if (!verified)
      return reply.code(400).send({ code: 'INVALID_TOKEN', message: 'Код неверный или истёк' });
    return { verified: true, user: publicUser(verified.user), session: verified.session };
  },
);

registerPasswordResetRoutes(app);

registerAppearance(app, requireUser);
registerChatInteractions(app, requireUser);

app.get('/v1/me', async (request, reply) => {
  const user = await requireUser(request, reply);
  return user ? { user: publicUser(user) } : undefined;
});

app.get('/v1/me/sessions', async (request, reply) => {
  const user = await requireUser(request, reply);
  if (!user) return;
  const result = await db.query<{
    id: string;
    user_agent: string | null;
    created_at: Date;
    last_used_at: Date;
    refresh_expires_at: Date;
  }>(
    `SELECT id,user_agent,created_at,last_used_at,refresh_expires_at
     FROM sessions
     WHERE user_id=$1 AND revoked_at IS NULL AND refresh_expires_at>now()
     ORDER BY (id=$2) DESC,last_used_at DESC`,
    [user.id, user.sessionId],
  );
  return {
    sessions: result.rows.map((session) => ({
      id: session.id,
      current: session.id === user.sessionId,
      userAgent: session.user_agent ?? '',
      createdAt: session.created_at.toISOString(),
      lastActiveAt: session.last_used_at.toISOString(),
      expiresAt: session.refresh_expires_at.toISOString(),
    })),
  };
});

app.delete('/v1/me/sessions/:id', async (request, reply) => {
  const user = await requireUser(request, reply);
  if (!user) return;
  const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
  if (id.toLowerCase() === user.sessionId) {
    return reply
      .code(409)
      .send({ code: 'CURRENT_SESSION', message: 'Используйте выход из аккаунта.' });
  }
  await db.query(
    'UPDATE sessions SET revoked_at=now() WHERE user_id=$1 AND id=$2 AND id<>$3 AND revoked_at IS NULL',
    [user.id, id, user.sessionId],
  );
  return reply.code(204).send();
});

app.patch('/v1/me', async (request, reply) => {
  const user = await requireUser(request, reply);
  if (!user) return;
  const input = z
    .object({
      displayName: displayNameSchema.optional(),
      username: usernameSchema.optional(),
      bio: z.string().trim().max(200).nullable().optional(),
    })
    .parse(request.body);
  if (input.username && input.username !== user.username) {
    if (
      user.username_changed_at &&
      Date.now() - user.username_changed_at.getTime() < 30 * 86400_000
    )
      return reply
        .code(429)
        .send({ code: 'USERNAME_RATE_LIMITED', message: 'Имя можно менять раз в 30 дней' });
  }
  const result = await db.query<UserRow>(
    `UPDATE users SET display_name=COALESCE($1,display_name), username=COALESCE($2,username),
     bio=CASE WHEN $3::boolean THEN $4 ELSE bio END,
     username_changed_at=CASE WHEN $2 IS NULL THEN username_changed_at ELSE now() END, updated_at=now()
     WHERE id=$5 RETURNING *,${activePlusBadgeSQL('users.id')} AS has_plus`,
    [
      input.displayName ?? null,
      input.username ?? null,
      input.bio !== undefined,
      input.bio ?? null,
      user.id,
    ],
  );
  await publishProfileUpdate(user.id);
  return { user: publicUser(result.rows[0]!) };
});

app.post('/v1/me/change-password', async (request, reply) => {
  const user = await requireUser(request, reply);
  if (!user) return;
  const input = z
    .object({ currentPassword: z.string().max(256), newPassword: passwordSchema })
    .parse(request.body);
  if (!(await verifyPassword(user.password_hash, input.currentPassword)))
    return reply.code(403).send({ code: 'INVALID_PASSWORD', message: 'Неверный пароль' });
  await transaction(async (client) => {
    await client.query('UPDATE users SET password_hash=$1,updated_at=now() WHERE id=$2', [
      await hashPassword(input.newPassword),
      user.id,
    ]);
    await client.query(
      'UPDATE sessions SET revoked_at=now() WHERE user_id=$1 AND id<>$2 AND revoked_at IS NULL',
      [user.id, user.sessionId],
    );
  });
  return { changed: true };
});

app.delete('/v1/me', async (request, reply) => {
  const user = await requireUser(request, reply);
  if (!user) return;
  const { password } = z
    .object({ password: z.string().max(256), confirmation: z.literal('УДАЛИТЬ') })
    .parse(request.body);
  if (!(await verifyPassword(user.password_hash, password)))
    return reply.code(403).send({ code: 'INVALID_PASSWORD', message: 'Неверный пароль' });
  await transaction(async (client) => {
    await client.query('DELETE FROM passkeys WHERE user_id=$1', [user.id]);
    await client.query('UPDATE sessions SET revoked_at=now() WHERE user_id=$1', [user.id]);
    await client.query('DELETE FROM friendships WHERE user_low_id=$1 OR user_high_id=$1', [
      user.id,
    ]);
    await client.query('DELETE FROM friend_requests WHERE sender_id=$1 OR recipient_id=$1', [
      user.id,
    ]);
    await client.query('DELETE FROM blocks WHERE blocker_id=$1 OR blocked_id=$1', [user.id]);
    await client.query(
      `UPDATE users SET email=$1,username=$2,display_name='Удалённый пользователь',avatar_data=NULL,
       avatar_mime=NULL,cover_data=NULL,cover_mime=NULL,bio=NULL,password_hash='deleted',
       birth_date=NULL,deleted_at=now(),updated_at=now() WHERE id=$3`,
      [`deleted-${user.id}@invalid.local`, `deleted-${user.id}`, user.id],
    );
  });
  return reply.code(204).send();
});

app.get('/v1/users/:id/avatar', async (request, reply) => {
  const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
  const result = await db.query<{ avatar_mime: string; avatar_data: Buffer }>(
    'SELECT avatar_mime,avatar_data FROM users WHERE id=$1 AND avatar_data IS NOT NULL AND deleted_at IS NULL',
    [id],
  );
  const avatar = result.rows[0];
  if (!avatar) return reply.code(404).send({ code: 'NOT_FOUND' });
  return reply
    .header('content-type', avatar.avatar_mime)
    .header('x-content-type-options', 'nosniff')
    .header('content-security-policy', "default-src 'none'; sandbox")
    .header('referrer-policy', 'no-referrer')
    .header('cache-control', 'public,max-age=300')
    .send(avatar.avatar_data);
});

app.post('/v1/me/avatar', async (request, reply) => {
  const user = await requireUser(request, reply);
  if (!user) return;
  const file = await request.file();
  if (!file || !['image/png', 'image/jpeg', 'image/webp'].includes(file.mimetype))
    return reply.code(400).send({ code: 'INVALID_IMAGE', message: 'Допустимы PNG, JPEG и WebP' });
  const bytes = await file.toBuffer();
  const signatures = [
    bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
    bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff,
    bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP',
  ];
  if (!signatures.some(Boolean))
    return reply.code(400).send({ code: 'INVALID_IMAGE', message: 'Некорректный файл' });
  const dimensions = safeImageDimensions(bytes);
  if (
    !dimensions.width ||
    !dimensions.height ||
    dimensions.width > 4096 ||
    dimensions.height > 4096 ||
    dimensions.width < 64 ||
    dimensions.height < 64
  )
    return reply
      .code(400)
      .send({ code: 'INVALID_IMAGE_SIZE', message: 'Размер изображения: от 64×64 до 4096×4096' });
  await db.query('UPDATE users SET avatar_mime=$1,avatar_data=$2,updated_at=now() WHERE id=$3', [
    file.mimetype,
    bytes,
    user.id,
  ]);
  await publishProfileUpdate(user.id);
  return { avatarUrl: publicApiUrl(`/v1/users/${user.id}/avatar`) };
});

app.delete('/v1/me/avatar', async (request, reply) => {
  const user = await requireUser(request, reply);
  if (!user) return;
  await db.query(
    'UPDATE users SET avatar_mime=NULL,avatar_data=NULL,updated_at=now() WHERE id=$1',
    [user.id],
  );
  await publishProfileUpdate(user.id);
  return reply.code(204).send();
});

app.get('/v1/users/:id/cover', async (request, reply) => {
  const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
  const result = await db.query<{ cover_mime: string; cover_data: Buffer }>(
    'SELECT cover_mime,cover_data FROM users WHERE id=$1 AND cover_data IS NOT NULL AND deleted_at IS NULL',
    [id],
  );
  const cover = result.rows[0];
  if (!cover) return reply.code(404).send({ code: 'NOT_FOUND' });
  return reply
    .header('content-type', cover.cover_mime)
    .header('x-content-type-options', 'nosniff')
    .header('content-security-policy', "default-src 'none'; sandbox")
    .header('referrer-policy', 'no-referrer')
    .header('cache-control', 'public,max-age=300')
    .send(cover.cover_data);
});

app.post('/v1/me/cover', async (request, reply) => {
  const user = await requireUser(request, reply);
  if (!user) return;
  const file = await request.file();
  if (!file || !['image/png', 'image/jpeg', 'image/webp'].includes(file.mimetype))
    return reply.code(400).send({ code: 'INVALID_IMAGE', message: 'Допустимы PNG, JPEG и WebP' });
  const bytes = await file.toBuffer();
  const signatures = [
    bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
    bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff,
    bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP',
  ];
  if (!signatures.some(Boolean))
    return reply.code(400).send({ code: 'INVALID_IMAGE', message: 'Некорректный файл' });
  const dimensions = safeImageDimensions(bytes);
  if (
    !dimensions.width ||
    !dimensions.height ||
    dimensions.width > 4096 ||
    dimensions.height > 4096 ||
    dimensions.width < 320 ||
    dimensions.height < 120
  )
    return reply
      .code(400)
      .send({ code: 'INVALID_IMAGE_SIZE', message: 'Обложка: от 320×120 до 4096×4096' });
  await db.query('UPDATE users SET cover_mime=$1,cover_data=$2,updated_at=now() WHERE id=$3', [
    file.mimetype,
    bytes,
    user.id,
  ]);
  await publishProfileUpdate(user.id);
  return { coverUrl: publicApiUrl(`/v1/users/${user.id}/cover`) };
});

app.delete('/v1/me/cover', async (request, reply) => {
  const user = await requireUser(request, reply);
  if (!user) return;
  await db.query('UPDATE users SET cover_mime=NULL,cover_data=NULL,updated_at=now() WHERE id=$1', [
    user.id,
  ]);
  await publishProfileUpdate(user.id);
  return reply.code(204).send();
});

// Signaling calls this endpoint over the private server network. Clients cannot assert roles.
app.post(
  '/v1/internal/room-authorize',
  { config: { rateLimit: false } },
  async (request, reply) => {
    const secret = request.headers['x-freetalk-internal-secret'];
    if (typeof secret !== 'string' || !secureSecretEqual(secret, env.INTERNAL_SIGNALING_SECRET))
      return reply.code(401).send({ allowed: false });
    const input = z
      .object({
        action: z.enum(['create', 'join']),
        roomId: z.string().min(8).max(32),
        token: z.string().min(32).max(256),
      })
      .parse(request.body);
    const registered = await transaction(async (client) => {
      const session = await client.query<{
        user_id: string;
        display_name: string;
        has_avatar: boolean;
        can_access_store: boolean;
        is_adult: boolean;
      }>(
        `SELECT s.user_id,u.display_name,u.can_access_store,(u.birth_date IS NOT NULL AND u.birth_date <= (CURRENT_DATE - INTERVAL '18 years')::date) AS is_adult,u.avatar_data IS NOT NULL AS has_avatar
         FROM sessions s JOIN users u ON u.id=s.user_id
         WHERE s.access_token_hash=$1 AND s.revoked_at IS NULL
         AND s.access_expires_at>now() AND u.deleted_at IS NULL`,
        [tokenHash(input.token)],
      );
      const user = session.rows[0];
      if (!user) return null;
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [user.user_id]);
      const eventType =
        input.action === 'create' ? 'room.create.authorized' : 'room.join.authorized';
      const window = input.action === 'create' ? '1 hour' : '1 hour';
      const maximum = input.action === 'create' ? 20 : 120;
      const recent = await client.query<{ count: string }>(
        `SELECT count(*) FROM security_events
         WHERE user_id=$1 AND event_type=$2 AND created_at>now()-$3::interval`,
        [user.user_id, eventType, window],
      );
      if (Number(recent.rows[0]?.count ?? 0) >= maximum) return { limited: true, user } as const;
      await client.query('INSERT INTO security_events(user_id,event_type) VALUES($1,$2)', [
        user.user_id,
        eventType,
      ]);
      let call = await readCallRoomAccess(client, input.roomId, user.user_id);
      if (!call) {
        await ensureCallRoomScope(client, input.roomId, input.action === 'create');
        call = await readCallRoomAccess(client, input.roomId, user.user_id);
      }
      return { limited: false, user, call } as const;
    });
    if (registered?.limited)
      return reply.code(429).send({ allowed: false, reason: 'RATE_LIMITED' });
    if (registered?.call?.allowed === false)
      return reply.code(403).send({ allowed: false, reason: 'ROOM_ACCESS_DENIED' });
    if (registered) {
      const entitlement = await readSubscription(registered.user.user_id);
      return {
        allowed: true,
        kind: 'registered',
        userId: registered.user.user_id,
        displayName: registered.user.display_name,
        canAccessStore: registered.user.can_access_store,
        isAdult: registered.user.is_adult === true,
        avatar: publicAvatarUrl(registered.user.user_id, registered.user.has_avatar),
        callScope: registered.call?.chat_type ?? undefined,
        groupOwnerId: registered.call?.group_owner_id ?? undefined,
        planLimits: entitlement.limits,
        hasPlus: entitlement.subscription.plan === 'plus',
      };
    }
    return reply.code(403).send({ allowed: false, reason: 'REGISTERED_ONLY' });
  },
);

async function refreshCallMessage(roomId: string) {
  const call = await db.query<{
    id: string;
    started_at: Date;
    ended_at: Date | null;
    alone_since: Date | null;
    established: boolean;
  }>(
    `SELECT session.id,session.started_at,session.ended_at,
       CASE WHEN (
         SELECT count(*) FROM call_participants active
         WHERE active.call_id=session.id AND active.left_at IS NULL
       )<=1 THEN GREATEST(
         session.started_at,
         COALESCE((
           SELECT max(recent.left_at) FROM call_participants recent
           WHERE recent.call_id=session.id
         ),session.started_at)
       ) ELSE NULL END AS alone_since,
       (
         SELECT count(DISTINCT COALESCE(participant.user_id::text,participant.anonymous_user_id::text))
         FROM call_participants participant WHERE participant.call_id=session.id
       )>=2 AS established
     FROM call_sessions session
     WHERE session.room_id=$1 ORDER BY session.started_at DESC LIMIT 1`,
    [roomId],
  );
  const session = call.rows[0];
  if (!session) return;

  const participants = await db.query<{
    user_id: string | null;
    display_name: string;
    has_avatar: boolean;
  }>(
    `SELECT participant.user_id,participant.display_name,
            COALESCE(users.avatar_data IS NOT NULL,false) AS has_avatar
     FROM (
       SELECT DISTINCT ON (COALESCE(user_id::text,anonymous_user_id::text))
              user_id,anonymous_user_id,display_name,joined_at
       FROM call_participants
       WHERE call_id=$1 AND ($2::boolean OR left_at IS NULL)
       ORDER BY COALESCE(user_id::text,anonymous_user_id::text),joined_at
     ) participant
     LEFT JOIN users ON users.id=participant.user_id
     ORDER BY participant.joined_at`,
    [session.id, session.ended_at !== null],
  );
  const metadata = {
    ended: session.ended_at !== null,
    startedAt: new Date(session.started_at).toISOString(),
    endedAt: session.ended_at ? new Date(session.ended_at).toISOString() : null,
    aloneSince: session.alone_since ? new Date(session.alone_since).toISOString() : null,
    established: session.established,
    participants: participants.rows.map((participant) => ({
      userId: participant.user_id,
      displayName: participant.display_name,
      avatarUrl: participant.user_id
        ? (publicAvatarUrl(participant.user_id, participant.has_avatar) ?? null)
        : null,
    })),
  };
  const messages = await db.query<{
    id: string;
    chat_id: string;
    metadata: Record<string, unknown>;
  }>(
    `UPDATE messages SET metadata=metadata || $2::jsonb
     WHERE kind='call' AND metadata->>'roomId'=$1 AND NOT (metadata ? 'movedToChatId')
     RETURNING id,chat_id,metadata`,
    [roomId, JSON.stringify(metadata)],
  );
  await Promise.all(
    messages.rows.map((message) =>
      publishChatEvent(message.chat_id, {
        type: 'message-updated',
        chatId: message.chat_id,
        messageId: message.id,
        metadata: message.metadata,
      }),
    ),
  );
}

app.post('/v1/internal/call-event', { config: { rateLimit: false } }, async (request, reply) => {
  const secret = request.headers['x-freetalk-internal-secret'];
  if (typeof secret !== 'string' || !secureSecretEqual(secret, env.INTERNAL_SIGNALING_SECRET))
    return reply.code(401).send({ ok: false });
  const input = z
    .object({
      event: z.enum(['start', 'join', 'leave', 'end']),
      roomId: z.string().min(8).max(32),
      displayName: displayNameSchema.optional(),
      userId: z.string().uuid().optional(),
      anonymousUserId: z.string().uuid().optional(),
    })
    .parse(request.body);
  if (input.event === 'start') {
    if (!input.userId || !input.displayName) return reply.code(400).send({ ok: false });
    await transaction(async (client) => {
      await ensureCallRoomScope(client, input.roomId, true);
      const call = await client.query<{ id: string }>(
        `WITH existing AS (
           SELECT id FROM call_sessions WHERE room_id=$1::text AND ended_at IS NULL
           ORDER BY started_at DESC LIMIT 1 FOR UPDATE
         ), inserted AS (
           INSERT INTO call_sessions(room_id,created_by,chat_id)
           SELECT $1::text,$2,(SELECT chat_id FROM call_room_scopes WHERE room_id=$1::text)
           WHERE NOT EXISTS (SELECT 1 FROM existing)
           RETURNING id
         )
         SELECT id FROM inserted UNION ALL SELECT id FROM existing LIMIT 1`,
        [input.roomId, input.userId],
      );
      await client.query(
        `INSERT INTO call_participants(call_id,user_id,display_name)
         SELECT $1,$2,$3 WHERE NOT EXISTS (
           SELECT 1 FROM call_participants
           WHERE call_id=$1 AND user_id=$2 AND left_at IS NULL
         )`,
        [call.rows[0]!.id, input.userId, input.displayName],
      );
    });
    await refreshCallMessage(input.roomId);
  } else if (input.event === 'join') {
    if ((!input.userId && !input.anonymousUserId) || !input.displayName)
      return reply.code(400).send({ ok: false });
    await db.query(
      `WITH active_call AS (
         SELECT id FROM call_sessions WHERE room_id=$1 AND ended_at IS NULL
         ORDER BY started_at DESC LIMIT 1 FOR UPDATE
       )
       INSERT INTO call_participants(call_id,user_id,anonymous_user_id,display_name)
       SELECT active_call.id,$2,$3,$4 FROM active_call
       WHERE NOT EXISTS (
         SELECT 1 FROM call_participants participant
         WHERE participant.call_id=active_call.id AND participant.left_at IS NULL
           AND (($2::uuid IS NOT NULL AND participant.user_id=$2)
             OR ($3::uuid IS NOT NULL AND participant.anonymous_user_id=$3))
       )`,
      [input.roomId, input.userId ?? null, input.anonymousUserId ?? null, input.displayName],
    );
    await refreshCallMessage(input.roomId);
  } else if (input.event === 'leave') {
    await db.query(
      `UPDATE call_participants SET left_at=now() WHERE call_id=(SELECT id FROM call_sessions
       WHERE room_id=$1 AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1)
       AND (($2::uuid IS NOT NULL AND user_id=$2) OR ($3::uuid IS NOT NULL AND anonymous_user_id=$3))
       AND left_at IS NULL`,
      [input.roomId, input.userId ?? null, input.anonymousUserId ?? null],
    );
    await resolveUnavailableCallInvitations({ roomId: input.roomId });
    await refreshCallMessage(input.roomId);
  } else {
    await transaction(async (client) => {
      await client.query(
        `WITH ended AS (
           UPDATE call_sessions SET ended_at=now() WHERE room_id=$1 AND ended_at IS NULL RETURNING id,ended_at
         ) UPDATE call_participants p SET left_at=ended.ended_at FROM ended
           WHERE p.call_id=ended.id AND p.left_at IS NULL`,
        [input.roomId],
      );
    });
    await resolveUnavailableCallInvitations({ roomId: input.roomId });
    await refreshCallMessage(input.roomId);
  }
  return { ok: true };
});

app.get(
  '/v1/internal/users/:id/profile',
  { config: { rateLimit: false } },
  async (request, reply) => {
    const secret = request.headers['x-freetalk-internal-secret'];
    if (typeof secret !== 'string' || !secureSecretEqual(secret, env.INTERNAL_SIGNALING_SECRET))
      return reply.code(401).send({ ok: false });
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const result = await db.query<{
      display_name: string;
      has_avatar: boolean;
      is_adult: boolean;
      has_plus: boolean;
    }>(
      `SELECT display_name,(birth_date IS NOT NULL AND birth_date <= (CURRENT_DATE - INTERVAL '18 years')::date) AS is_adult,avatar_data IS NOT NULL AS has_avatar,${activePlusBadgeSQL('users.id')} AS has_plus
       FROM users WHERE id=$1 AND deleted_at IS NULL`,
      [id],
    );
    if (!result.rows[0]) return reply.code(404).send({ ok: false });
    return {
      displayName: result.rows[0].display_name,
      isAdult: result.rows[0].is_adult === true,
      hasPlus: result.rows[0].has_plus === true,
      avatar: publicAvatarUrl(id, result.rows[0].has_avatar),
    };
  },
);

app.post(
  '/v1/internal/users/plus-badges',
  { config: { rateLimit: false } },
  async (request, reply) => {
    const secret = request.headers['x-freetalk-internal-secret'];
    if (typeof secret !== 'string' || !secureSecretEqual(secret, env.INTERNAL_SIGNALING_SECRET))
      return reply.code(401).send({ ok: false });
    const { userIds } = z
      .object({ userIds: z.array(z.string().uuid()).min(1).max(1000) })
      .parse(request.body);
    const result = await db.query<{ id: string; has_plus: boolean }>(
      `SELECT users.id,${activePlusBadgeSQL('users.id')} AS has_plus FROM users WHERE id=ANY($1::uuid[]) AND deleted_at IS NULL`,
      [[...new Set(userIds)]],
    );
    return reply.header('cache-control', 'private,no-store').send({
      badges: result.rows.map((row) => ({ userId: row.id, hasPlus: row.has_plus === true })),
    });
  },
);

app.post(
  '/v1/internal/subscriptions/refresh',
  { config: { rateLimit: false } },
  async (request, reply) => {
    const secret = request.headers['x-freetalk-internal-secret'];
    if (typeof secret !== 'string' || !secureSecretEqual(secret, env.INTERNAL_SIGNALING_SECRET))
      return reply.code(401).send({ ok: false });
    const { userIds } = z
      .object({ userIds: z.array(z.string().uuid()).min(1).max(1000) })
      .parse(request.body);
    chatRealtimeHub.publish([...new Set(userIds)], { type: 'subscription-changed' });
    return { ok: true };
  },
);

app.post('/v1/guest/join-token', async (_request, reply) =>
  reply.code(410).send({ code: 'GUEST_MODE_DISABLED', message: 'Войдите в аккаунт TRLKA' }),
);

for (const kind of ['terms', 'privacy'] as const) {
  app.get('/v1/legal/' + kind, async () => ({
    version: REGISTRATION_LEGAL_VERSION,
    title: registrationLegalDocuments[kind].title,
    status: 'draft',
    content: registrationLegalDocuments[kind].paragraphs.join('\n\n'),
  }));
}

registerSocialRoutes(app, requireUser);
registerServiceChat(app, requireUser);
startSupportDelivery(app);
registerMobileBetaRoutes(app);
registerQrLoginRoutes(app, requireUser);
registerPasskeyRoutes(app, requireUser);
registerAndroidPush(app, requireUser);
startAndroidPush(app);
registerWebPush(app, requireUser);
configureAppleVoip(app);
registerAppleVoip(app, requireUser);
startWebPush(app);
registerAdminRoutes(app);
startInfrastructureSampler();

const stopCallReconciliation = startCallReconciliation((error) =>
  app.log.error(error, 'Call reconciliation failed'),
);
let pruningFiles = false;
const filePruner = setInterval(() => {
  if (pruningFiles) return;
  pruningFiles = true;
  void pruneChatFileUploads()
    .catch((error) => app.log.error(error, 'File upload cleanup failed'))
    .finally(() => {
      pruningFiles = false;
    });
}, 60_000);
filePruner.unref();
app.addHook('onClose', async () => {
  stopCallReconciliation();
  clearInterval(filePruner);
});
await app.listen({ host: env.API_HOST, port: env.API_PORT });
