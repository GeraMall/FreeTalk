import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import type { AuthenticatedUser } from './auth-service.js';
import { db, transaction } from './db.js';
import { publicApiUrl } from './env.js';
import { chatRealtimeHub } from './chat-realtime.js';
import { randomToken, tokenHash, usernameSchema } from './security.js';
import { safeImageDimensions } from './image-dimensions.js';
import { canDeleteChatMessage, canPinChatMessage, type ChatMemberRole } from './message-policy.js';
import { inspectRemoteGif } from './remote-gif.js';
import { registerGifLibraryRoutes, accessibleGif, privateGif } from './gif-library.js';
import { resolveLinkPreview, resolvePreviewImage } from './link-preview.js';
import { sendIncomingCallPush } from './web-push.js';
import { deliverAppleIncomingCall, pruneAppleVoipState } from './apple-voip.js';
import { liveInvitationSql, resolveUnavailableCallInvitations } from './call-invitation-state.js';
import { readPendingCallInvitations } from './pending-call-invitations.js';
import { readSubscription } from './subscriptions.js';
import { activePlusBadgeSQL } from './plus-badge.js';
import { GifTransferBudget } from './gif-limits.js';
import { registerChatFileUploads, sendStoredChatFile } from './chat-file-uploads.js';
import { authenticateFileDownload, registerFileDownloadTickets } from './file-download-tickets.js';
import { registerChatCollections } from './chat-collections.js';
import { ensureCallRoomScope, readCallRoomAccess } from './call-room-access.js';
import {
  CHAT_MESSAGE_MAX_LENGTH,
  CHAT_MESSAGE_REACTION_LIMIT,
  ROOM_MAX_PARTICIPANTS,
} from '@freetalk/config';
import {
  ChatSendPacer,
  chatGifMetadataSchema,
  chatReactionEmojiSchema,
  type ChatMessageReactionSummary,
  type ChatMessageReply,
  type ChatRealtimeServerMessage,
  type RealtimeChatMessage,
} from '@freetalk/protocol';

type RequireUser = (
  request: FastifyRequest,
  reply: FastifyReply,
) => Promise<AuthenticatedUser | null>;

const uuid = z.string().uuid();
const chatIdParams = z.object({ chatId: uuid });
const avatarPositionSchema = z.object({
  positionX: z.coerce.number().int().min(0).max(100),
  positionY: z.coerce.number().int().min(0).max(100),
  scale: z.coerce.number().int().min(100).max(250),
});
const chatSendPacer = new ChatSendPacer();
const callRoomParams = z.object({
  roomId: z.string().regex(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{12}$/),
});
const callInvitationParams = z.object({ invitationId: uuid });
const CALL_INVITATION_TTL_MS = 30_000;
const ABANDONED_CONVERSATION_CALL_MS = 5 * 60_000;
const MAX_CHAT_FILE_BYTES = 30 * 1024 * 1024;
// Legacy multipart clients buffer small attachments. Keep their aggregate memory bounded.
const legacyFileUploads = new GifTransferBudget(60 * 1024 * 1024, 2);
const imageUploads = new GifTransferBudget(12 * 1024 * 1024, 2);

function safeAttachmentName(value: string | undefined) {
  const cleaned = [...(value ?? 'file')]
    .map((character) => {
      const code = character.charCodeAt(0);
      return code < 32 || code === 127 || character === '\\' || character === '/' ? '_' : character;
    })
    .join('')
    .trim()
    .slice(0, 255);
  return cleaned || 'file';
}

function attachmentDisposition(filename: string) {
  const fallback = filename.replace(/[^\x20-\x7e]|["\\]/g, '_').slice(0, 120) || 'file';
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

async function expireAbandonedConversationCalls(chatId: string) {
  const messages = await db.query<{
    id: string;
    chat_id: string;
    metadata: Record<string, unknown>;
  }>(
    `WITH stale_sessions AS (
       UPDATE call_sessions session SET ended_at=now()
       WHERE session.chat_id=$1 AND session.ended_at IS NULL
         AND session.started_at<=now()-($2::int * interval '1 millisecond')
         AND GREATEST(
           session.started_at,
           COALESCE((
             SELECT max(recent.left_at) FROM call_participants recent
             WHERE recent.call_id=session.id
           ),session.started_at)
         )<=now()-($2::int * interval '1 millisecond')
         AND (
           SELECT count(DISTINCT COALESCE(participant.user_id::text,participant.anonymous_user_id::text))
           FROM call_participants participant
           WHERE participant.call_id=session.id AND participant.left_at IS NULL
         )<=1
         AND (
           SELECT count(DISTINCT COALESCE(participant.user_id::text,participant.anonymous_user_id::text))
           FROM call_participants participant
           WHERE participant.call_id=session.id
         )<=1
       RETURNING session.id,session.room_id,session.ended_at
     ), left_participants AS (
       UPDATE call_participants participant SET left_at=COALESCE(participant.left_at,stale.ended_at)
       FROM stale_sessions stale WHERE participant.call_id=stale.id
       RETURNING participant.call_id
     )
     UPDATE messages message
     SET metadata=message.metadata || jsonb_build_object(
       'ended',true,
       'endedAt',stale.ended_at
     )
     FROM stale_sessions stale
     WHERE message.kind='call' AND message.metadata->>'roomId'=stale.room_id
     RETURNING message.id,message.chat_id,message.metadata`,
    [chatId, ABANDONED_CONVERSATION_CALL_MS],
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

async function readActiveCall(roomId: string) {
  const result = await db.query<{
    id: string;
    room_id: string;
    chat_id: string | null;
    title: string | null;
    started_at: Date;
  }>(
    `SELECT session.id,session.room_id,session.chat_id,session.started_at,chat.title FROM call_sessions session
     LEFT JOIN chats chat ON chat.id=session.chat_id
     WHERE session.room_id=$1 AND session.ended_at IS NULL
       AND EXISTS (SELECT 1 FROM call_participants p WHERE p.call_id=session.id AND p.left_at IS NULL)
     ORDER BY session.started_at DESC LIMIT 1`,
    [roomId],
  );
  const session = result.rows[0];
  if (!session) return null;
  const participants = await db.query<{
    user_id: string;
    display_name: string;
    has_avatar: boolean;
  }>(
    `SELECT DISTINCT p.user_id,p.display_name,(u.avatar_data IS NOT NULL) AS has_avatar
     FROM call_participants p LEFT JOIN users u ON u.id=p.user_id
     WHERE p.call_id=$1 AND p.left_at IS NULL`,
    [session.id],
  );
  const members = session.chat_id
    ? await db.query<{ user_id: string; display_name: string }>(
        `SELECT m.user_id,u.display_name FROM chat_members m JOIN users u ON u.id=m.user_id
     WHERE m.chat_id=$1 AND m.left_at IS NULL ORDER BY m.joined_at`,
        [session.chat_id],
      )
    : { rows: [] };
  return {
    roomId: session.room_id,
    chatId: session.chat_id,
    startedAt: session.started_at.toISOString(),
    title:
      session.title ||
      members.rows.map((member) => member.display_name).join(', ') ||
      'Комната Trlka',
    memberIds: members.rows.map((member) => member.user_id),
    participants: participants.rows.map((person) => ({
      userId: person.user_id,
      displayName: person.display_name,
      avatarUrl:
        person.user_id && person.has_avatar
          ? publicApiUrl(`/v1/users/${person.user_id}/avatar`)
          : null,
    })),
  };
}

function enforceChatSendPacing(reply: FastifyReply, chatId: string, userId: string) {
  const pacing = chatSendPacer.check(`${chatId}:${userId}`);
  if (!pacing.limited) return false;
  reply.header('retry-after', String(pacing.retryAfterSeconds)).code(429).send({
    code: 'CHAT_SLOW_MODE',
    message: 'Вы отправляете сообщения слишком быстро',
    retryAfterSeconds: pacing.retryAfterSeconds,
  });
  return true;
}
interface ChatMessageRow {
  id: string;
  kind: 'text' | 'system' | 'call' | 'image' | 'file';
  body: string;
  metadata: Record<string, unknown>;
  sender_id: string | null;
  created_at: Date;
  edited_at?: Date | null;
  expires_at: Date | null;
  reply_to?: ChatMessageReply | null;
  reactions?: ChatMessageReactionSummary[];
  pinned_at?: Date | null;
  pinned_by?: string | null;
}

function realtimeMessage(
  row: ChatMessageRow,
  sender?: { username: string; displayName: string; avatarUrl?: string | null },
): RealtimeChatMessage {
  return {
    id: row.id,
    kind: row.kind,
    body: row.body,
    metadata: row.metadata,
    sender_id: row.sender_id,
    username: sender?.username ?? null,
    display_name: sender?.displayName ?? null,
    avatar_url: sender?.avatarUrl ?? null,
    created_at: row.created_at.toISOString(),
    edited_at: row.edited_at?.toISOString() ?? null,
    expires_at: row.expires_at?.toISOString() ?? null,
    reply_to: row.reply_to ?? null,
    reactions: row.reactions ?? [],
    pinned_at: row.pinned_at?.toISOString() ?? null,
    pinned_by: row.pinned_by ?? null,
  };
}

async function loadRealtimeMessage(messageId: string): Promise<RealtimeChatMessage | undefined> {
  const result = await db.query<
    ChatMessageRow & {
      username: string | null;
      display_name: string | null;
      has_avatar: boolean;
      sender_updated_at: Date | null;
    }
  >(
    `SELECT message.id,message.kind,message.body,message.metadata,message.sender_id,
            message.created_at,message.edited_at,message.expires_at,message.pinned_at,message.pinned_by,
            sender.username,sender.display_name,sender.avatar_data IS NOT NULL AS has_avatar,
            sender.updated_at AS sender_updated_at,
            CASE WHEN replied.id IS NULL THEN NULL ELSE jsonb_build_object(
              'id',replied.id,'kind',replied.kind,'body',replied.body,
              'metadata',replied.metadata,'sender_id',replied.sender_id,
              'display_name',replied_sender.display_name
            ) END AS reply_to,
            COALESCE((
              SELECT jsonb_agg(jsonb_build_object(
                'emoji',summary.emoji,'count',summary.reaction_count,'userIds',summary.user_ids
              ) ORDER BY summary.first_created_at)
              FROM (
                SELECT reaction.emoji,count(*)::int AS reaction_count,
                       array_agg(reaction.user_id ORDER BY reaction.created_at) AS user_ids,
                       min(reaction.created_at) AS first_created_at
                FROM message_reactions reaction WHERE reaction.message_id=message.id
                GROUP BY reaction.emoji
              ) summary
            ),'[]'::jsonb) AS reactions
     FROM messages message
     LEFT JOIN users sender ON sender.id=message.sender_id
     LEFT JOIN messages replied ON replied.id=message.reply_to_message_id
       AND (replied.expires_at IS NULL OR replied.expires_at>now())
     LEFT JOIN users replied_sender ON replied_sender.id=replied.sender_id
     WHERE message.id=$1 AND (message.expires_at IS NULL OR message.expires_at>now())`,
    [messageId],
  );
  const row = result.rows[0];
  if (!row) return undefined;
  return realtimeMessage(
    row,
    row.sender_id
      ? {
          username: row.username ?? '',
          displayName: row.display_name ?? '',
          avatarUrl:
            row.has_avatar && row.sender_updated_at
              ? publicApiUrl(
                  `/v1/users/${row.sender_id}/avatar?v=${row.sender_updated_at.getTime()}`,
                )
              : null,
        }
      : undefined,
  );
}

async function loadLatestPinnedMessage(chatId: string): Promise<RealtimeChatMessage | null> {
  const result = await db.query<{ id: string }>(
    `SELECT id FROM messages
     WHERE chat_id=$1 AND pinned_at IS NOT NULL
       AND (expires_at IS NULL OR expires_at>now())
     ORDER BY pinned_at DESC LIMIT 1`,
    [chatId],
  );
  const messageId = result.rows[0]?.id;
  return messageId ? ((await loadRealtimeMessage(messageId)) ?? null) : null;
}

async function reactionSummaries(messageId: string): Promise<ChatMessageReactionSummary[]> {
  const result = await db.query<{ reactions: ChatMessageReactionSummary[] }>(
    `SELECT COALESCE(jsonb_agg(jsonb_build_object(
       'emoji',summary.emoji,'count',summary.reaction_count,'userIds',summary.user_ids
     ) ORDER BY summary.first_created_at),'[]'::jsonb) AS reactions
     FROM (
       SELECT reaction.emoji,count(*)::int AS reaction_count,
              array_agg(reaction.user_id ORDER BY reaction.created_at) AS user_ids,
              min(reaction.created_at) AS first_created_at
       FROM message_reactions reaction WHERE reaction.message_id=$1
       GROUP BY reaction.emoji
     ) summary`,
    [messageId],
  );
  return result.rows[0]?.reactions ?? [];
}

async function insertMessage(
  client: PoolClient,
  input: {
    chatId: string;
    senderId: string;
    kind?: 'text' | 'image' | 'file';
    body: string;
    metadata?: Record<string, unknown>;
    replyToMessageId?: string;
  },
) {
  if (input.replyToMessageId) {
    const target = await client.query(
      `SELECT 1 FROM messages WHERE id=$1 AND chat_id=$2
       AND (expires_at IS NULL OR expires_at>now()) FOR KEY SHARE`,
      [input.replyToMessageId, input.chatId],
    );
    if (!target.rowCount) return undefined;
  }
  const created = await client.query<{ id: string }>(
    `INSERT INTO messages(chat_id,sender_id,kind,body,metadata,reply_to_message_id,expires_at)
     SELECT $1,$2,$3,$4,$5,$6,CASE WHEN chat.retention_hours IS NULL THEN NULL
       ELSE now()+make_interval(hours=>chat.retention_hours) END
     FROM chats chat WHERE chat.id=$1 RETURNING id`,
    [
      input.chatId,
      input.senderId,
      input.kind ?? 'text',
      input.body,
      input.metadata ?? {},
      input.replyToMessageId ?? null,
    ],
  );
  return created.rows[0]?.id;
}

export async function publishChatEvent(chatId: string, event: ChatRealtimeServerMessage) {
  const members = await db.query<{ user_id: string }>(
    'SELECT user_id FROM chat_members WHERE chat_id=$1 AND left_at IS NULL',
    [chatId],
  );
  chatRealtimeHub.publish(
    members.rows.map((member) => member.user_id),
    event,
  );
}

async function isChatMember(
  chatId: string,
  userId: string,
  client: Pick<PoolClient, 'query'> = db,
) {
  const result = await client.query(
    'SELECT 1 FROM chat_members WHERE chat_id=$1 AND user_id=$2 AND left_at IS NULL',
    [chatId, userId],
  );
  return Boolean(result.rowCount);
}

async function isChatAdmin(chatId: string, userId: string) {
  const result = await db.query<{ role: string }>(
    `SELECT role FROM chat_members WHERE chat_id=$1 AND user_id=$2 AND left_at IS NULL`,
    [chatId, userId],
  );
  return ['owner', 'admin'].includes(result.rows[0]?.role ?? '');
}

async function isChatOwner(chatId: string, userId: string) {
  const result = await db.query(
    `SELECT 1 FROM chat_members WHERE chat_id=$1 AND user_id=$2 AND role='owner' AND left_at IS NULL`,
    [chatId, userId],
  );
  return Boolean(result.rowCount);
}

async function canInteractInChat(
  chatId: string,
  userId: string,
  client: Pick<PoolClient, 'query'> = db,
) {
  const result = await client.query<{ allowed: boolean }>(
    `SELECT CASE WHEN c.type<>'direct' THEN true ELSE NOT EXISTS (
       SELECT 1 FROM chat_members other JOIN blocks b ON
       (b.blocker_id=$2 AND b.blocked_id=other.user_id)
       OR (b.blocker_id=other.user_id AND b.blocked_id=$2)
       WHERE other.chat_id=c.id AND other.left_at IS NULL AND other.user_id<>$2
     ) END AS allowed
     FROM chats c WHERE c.id=$1`,
    [chatId, userId],
  );
  return result.rows[0]?.allowed === true;
}

async function ensureDirectChat(client: PoolClient, firstUserId: string, secondUserId: string) {
  const memberIds = [firstUserId, secondUserId].sort();
  const directPairKey = memberIds.join(':');
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [directPairKey]);
  const existing = await client.query<{ id: string }>(
    `SELECT chat.id FROM chats chat
     JOIN chat_members first_member ON first_member.chat_id=chat.id AND first_member.user_id=$1
     JOIN chat_members second_member ON second_member.chat_id=chat.id AND second_member.user_id=$2
     WHERE chat.type='direct'
       AND (SELECT count(*) FROM chat_members member WHERE member.chat_id=chat.id)=2
     ORDER BY chat.created_at LIMIT 1`,
    memberIds,
  );
  if (existing.rows[0]) {
    await client.query('UPDATE chat_members SET left_at=NULL,joined_at=now() WHERE chat_id=$1', [
      existing.rows[0].id,
    ]);
    return { id: existing.rows[0].id, existing: true };
  }
  const created = await client.query<{ id: string }>(
    `INSERT INTO chats(type,title,created_by,retention_hours)
     VALUES('direct',NULL,$1,NULL) RETURNING id`,
    [firstUserId],
  );
  const chatId = created.rows[0]!.id;
  await client.query(
    `INSERT INTO chat_members(chat_id,user_id,role,added_by)
     VALUES($1,$2,'owner',$2),($1,$3,'member',$2)`,
    [chatId, firstUserId, secondUserId],
  );
  return { id: chatId, existing: false };
}

async function expirePendingCallInvitations() {
  await resolveUnavailableCallInvitations();
}

async function isGroupChat(chatId: string) {
  const result = await db.query("SELECT 1 FROM chats WHERE id=$1 AND type='group'", [chatId]);
  return Boolean(result.rowCount);
}

async function isDirectChat(chatId: string) {
  const result = await db.query("SELECT 1 FROM chats WHERE id=$1 AND type='direct'", [chatId]);
  return Boolean(result.rowCount);
}

export function registerSocialRoutes(app: FastifyInstance, requireUser: RequireUser) {
  registerFileDownloadTickets(app, requireUser);
  registerChatFileUploads(app, {
    requireUser,
    canUpload: async (chatId, userId, client) =>
      (await isChatMember(chatId, userId, client)) &&
      (await canInteractInChat(chatId, userId, client)),
    paced: enforceChatSendPacing,
    insertMessage,
    loadMessage: loadRealtimeMessage,
    publish: (chatId, message) =>
      publishChatEvent(chatId, { type: 'message-created', chatId, message }),
  });
  registerChatCollections(app, requireUser);
  registerGifLibraryRoutes(app, requireUser);
  app.get(
    '/v1/link-preview',
    { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const user = await requireUser(request, reply);
      if (!user) return;
      const { url } = z.object({ url: z.string().url().max(2_048) }).parse(request.query);
      return { preview: await resolveLinkPreview(url) };
    },
  );

  app.get(
    '/v1/link-preview/image/:key',
    { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } },
    async (request, reply) => {
      if (!(await requireUser(request, reply))) return;
      const { key } = z.object({ key: z.string().regex(/^[a-f0-9]{64}$/) }).parse(request.params);
      const image = await resolvePreviewImage(key);
      if (!image) return reply.code(404).send();
      return reply
        .header('Content-Type', image.type)
        .header('Cache-Control', 'private, max-age=600')
        .header('X-Content-Type-Options', 'nosniff')
        .send(image.body);
    },
  );

  app.get('/v1/users/search', async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const { username } = z.object({ username: usernameSchema }).parse(request.query);
    const result = await db.query(
      `SELECT id,username,display_name,avatar_data IS NOT NULL AS has_avatar,updated_at,${activePlusBadgeSQL('users.id')} AS has_plus
       FROM users WHERE username=$1 AND id<>$2 AND deleted_at IS NULL`,
      [username, user.id],
    );
    return {
      users: result.rows.map((row) => ({
        id: row.id,
        username: row.username,
        displayName: row.display_name,
        hasPlus: row.has_plus === true,
        avatarUrl: row.has_avatar
          ? publicApiUrl(`/v1/users/${row.id}/avatar?v=${row.updated_at.getTime()}`)
          : null,
        presence: chatRealtimeHub.presence(row.id),
      })),
    };
  });

  app.get('/v1/friends', async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const [friends, pending, blocked] = await Promise.all([
      db.query(
        `SELECT u.id,u.username,u.display_name,u.avatar_data IS NOT NULL AS has_avatar,u.updated_at,${activePlusBadgeSQL('u.id')} AS "hasPlus"
         FROM friendships f JOIN users u ON u.id=CASE WHEN f.user_low_id=$1 THEN f.user_high_id ELSE f.user_low_id END
         WHERE (f.user_low_id=$1 OR f.user_high_id=$1) AND u.deleted_at IS NULL
         ORDER BY lower(u.display_name)`,
        [user.id],
      ),
      db.query(
        `SELECT r.id,r.sender_id,r.recipient_id,r.created_at,u.id AS profile_id,u.username,u.display_name,
         u.avatar_data IS NOT NULL AS has_avatar,u.updated_at,${activePlusBadgeSQL('u.id')} AS "hasPlus"
         FROM friend_requests r JOIN users u ON u.id=CASE WHEN r.sender_id=$1 THEN r.recipient_id ELSE r.sender_id END
         WHERE (r.sender_id=$1 OR r.recipient_id=$1) AND r.status='pending' ORDER BY r.created_at DESC`,
        [user.id],
      ),
      db.query(
        `SELECT u.id,u.username,u.display_name,b.created_at,u.avatar_data IS NOT NULL AS has_avatar,u.updated_at,${activePlusBadgeSQL('u.id')} AS "hasPlus"
         FROM blocks b JOIN users u ON u.id=b.blocked_id
         WHERE b.blocker_id=$1 ORDER BY b.created_at DESC`,
        [user.id],
      ),
    ]);
    return {
      friends: friends.rows.map((row) => ({
        ...row,
        avatarUrl: row.has_avatar
          ? publicApiUrl(`/v1/users/${row.id}/avatar?v=${row.updated_at.getTime()}`)
          : null,
        presence: chatRealtimeHub.presence(row.id),
      })),
      pending: pending.rows.map((row) => ({
        ...row,
        avatarUrl: row.has_avatar
          ? publicApiUrl(`/v1/users/${row.profile_id}/avatar?v=${row.updated_at.getTime()}`)
          : null,
        presence: chatRealtimeHub.presence(row.profile_id),
      })),
      blocked: blocked.rows.map((row) => ({
        ...row,
        avatarUrl: row.has_avatar
          ? publicApiUrl(`/v1/users/${row.id}/avatar?v=${row.updated_at.getTime()}`)
          : null,
        presence: chatRealtimeHub.presence(row.id),
      })),
    };
  });

  app.post(
    '/v1/friends/requests',
    { config: { rateLimit: { max: 12, timeWindow: '1 hour' } } },
    async (request, reply) => {
      const user = await requireUser(request, reply);
      if (!user) return;
      const { username } = z.object({ username: usernameSchema }).parse(request.body);
      const target = await db.query<{ id: string }>(
        'SELECT id FROM users WHERE username=$1 AND deleted_at IS NULL',
        [username],
      );
      const targetId = target.rows[0]?.id;
      if (!targetId) return reply.code(404).send({ code: 'USER_NOT_FOUND' });
      if (targetId === user.id) return reply.code(400).send({ code: 'SELF_REQUEST' });
      const prohibited = await db.query(
        `SELECT 1 FROM blocks WHERE (blocker_id=$1 AND blocked_id=$2) OR (blocker_id=$2 AND blocked_id=$1)
       UNION ALL SELECT 1 FROM friendships WHERE user_low_id=LEAST($1::uuid,$2::uuid) AND user_high_id=GREATEST($1::uuid,$2::uuid)`,
        [user.id, targetId],
      );
      if (prohibited.rowCount) return reply.code(409).send({ code: 'REQUEST_NOT_ALLOWED' });
      const result = await db.query(
        `INSERT INTO friend_requests(sender_id,recipient_id) VALUES($1,$2) RETURNING id,created_at`,
        [user.id, targetId],
      );
      chatRealtimeHub.publish([user.id, targetId], { type: 'friends-updated' });
      return reply.code(201).send({ request: result.rows[0] });
    },
  );

  app.post('/v1/friends/requests/:id/:action', async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const { id, action } = z
      .object({ id: uuid, action: z.enum(['accept', 'decline']) })
      .parse(request.params);
    const resolved = await transaction(async (client) => {
      const found = await client.query<{ sender_id: string; recipient_id: string }>(
        `SELECT sender_id,recipient_id FROM friend_requests
         WHERE id=$1 AND recipient_id=$2 AND status='pending' FOR UPDATE`,
        [id, user.id],
      );
      const row = found.rows[0];
      if (!row) return false;
      await client.query(`UPDATE friend_requests SET status=$1,resolved_at=now() WHERE id=$2`, [
        action === 'accept' ? 'accepted' : 'declined',
        id,
      ]);
      if (action === 'accept')
        await client.query(
          `INSERT INTO friendships(user_low_id,user_high_id)
           VALUES(LEAST($1::uuid,$2::uuid),GREATEST($1::uuid,$2::uuid)) ON CONFLICT DO NOTHING`,
          [row.sender_id, row.recipient_id],
        );
      return row;
    });
    if (resolved)
      chatRealtimeHub.publish([resolved.sender_id, resolved.recipient_id], {
        type: 'friends-updated',
      });
    return resolved ? { status: action } : reply.code(404).send({ code: 'REQUEST_NOT_FOUND' });
  });

  app.delete('/v1/friends/requests/:id', async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const { id } = z.object({ id: uuid }).parse(request.params);
    const cancelled = await db.query<{ recipient_id: string }>(
      `UPDATE friend_requests SET status='cancelled',resolved_at=now()
       WHERE id=$1 AND sender_id=$2 AND status='pending' RETURNING recipient_id`,
      [id, user.id],
    );
    if (!cancelled.rowCount) return reply.code(404).send({ code: 'REQUEST_NOT_FOUND' });
    chatRealtimeHub.publish([user.id, cancelled.rows[0]!.recipient_id], {
      type: 'friends-updated',
    });
    return reply.code(204).send();
  });

  app.delete('/v1/friends/:userId', async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const { userId } = z.object({ userId: uuid }).parse(request.params);
    await db.query(
      `DELETE FROM friendships WHERE user_low_id=LEAST($1::uuid,$2::uuid) AND user_high_id=GREATEST($1::uuid,$2::uuid)`,
      [user.id, userId],
    );
    return reply.code(204).send();
  });

  app.post('/v1/blocks/:userId', async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const { userId } = z.object({ userId: uuid }).parse(request.params);
    if (userId === user.id) return reply.code(400).send({ code: 'SELF_BLOCK' });
    const hiddenChats = await transaction(async (client) => {
      const directChats = await client.query<{ id: string }>(
        `SELECT chat.id FROM chats chat
         JOIN chat_members mine ON mine.chat_id=chat.id AND mine.user_id=$1
         JOIN chat_members theirs ON theirs.chat_id=chat.id AND theirs.user_id=$2
         WHERE chat.type='direct'`,
        [user.id, userId],
      );
      await client.query(
        'INSERT INTO blocks(blocker_id,blocked_id) VALUES($1,$2) ON CONFLICT DO NOTHING',
        [user.id, userId],
      );
      await client.query(
        `DELETE FROM friendships WHERE user_low_id=LEAST($1::uuid,$2::uuid) AND user_high_id=GREATEST($1::uuid,$2::uuid)`,
        [user.id, userId],
      );
      await client.query(
        `UPDATE friend_requests SET status='cancelled',resolved_at=now()
         WHERE status='pending' AND ((sender_id=$1 AND recipient_id=$2) OR (sender_id=$2 AND recipient_id=$1))`,
        [user.id, userId],
      );
      return directChats.rows;
    });
    for (const chat of hiddenChats)
      chatRealtimeHub.publish([user.id, userId], { type: 'chat-removed', chatId: chat.id });
    return reply.code(204).send();
  });

  app.delete('/v1/blocks/:userId', async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const { userId } = z.object({ userId: uuid }).parse(request.params);
    await db.query('DELETE FROM blocks WHERE blocker_id=$1 AND blocked_id=$2', [user.id, userId]);
    return reply.code(204).send();
  });

  app.get('/v1/users/:userId/profile', async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const { userId } = z.object({ userId: uuid }).parse(request.params);
    const visible = await db.query(
      `SELECT 1 WHERE $1::uuid=$2::uuid OR EXISTS (
         SELECT 1 FROM friendships
         WHERE user_low_id=LEAST($1::uuid,$2::uuid)
           AND user_high_id=GREATEST($1::uuid,$2::uuid)
       ) OR EXISTS (
         SELECT 1 FROM friend_requests request
         WHERE request.status='pending'
           AND ((request.sender_id=$1 AND request.recipient_id=$2)
             OR (request.sender_id=$2 AND request.recipient_id=$1))
       ) OR EXISTS (
       SELECT 1 FROM chat_members mine JOIN chat_members theirs ON theirs.chat_id=mine.chat_id
         WHERE mine.user_id=$1 AND theirs.user_id=$2
           AND mine.left_at IS NULL AND theirs.left_at IS NULL
       ) OR EXISTS (
         SELECT 1 FROM call_participants mine
         JOIN call_participants theirs ON theirs.call_id=mine.call_id
         JOIN call_sessions session ON session.id=mine.call_id
         WHERE mine.user_id=$1 AND theirs.user_id=$2
           AND mine.left_at IS NULL AND theirs.left_at IS NULL AND session.ended_at IS NULL
       )`,
      [user.id, userId],
    );
    if (!visible.rowCount) return reply.code(404).send({ code: 'PROFILE_NOT_FOUND' });
    const blocked = await db.query(
      `SELECT 1 FROM blocks WHERE (blocker_id=$1 AND blocked_id=$2)
       OR (blocker_id=$2 AND blocked_id=$1)`,
      [user.id, userId],
    );
    if (blocked.rowCount) return reply.code(403).send({ code: 'BLOCKED_RELATIONSHIP' });
    const profile = await db.query<{
      id: string;
      username: string;
      display_name: string;
      bio: string | null;
      has_avatar: boolean;
      has_cover: boolean;
      has_plus: boolean;
      created_at: Date;
      updated_at: Date;
    }>(
      `SELECT id,username,display_name,bio,avatar_data IS NOT NULL AS has_avatar,
       cover_data IS NOT NULL AS has_cover,created_at,updated_at,${activePlusBadgeSQL('users.id')} AS has_plus
       FROM users WHERE id=$1 AND deleted_at IS NULL`,
      [userId],
    );
    if (!profile.rows[0]) return reply.code(404).send({ code: 'PROFILE_NOT_FOUND' });
    const mutual = await db.query<{
      id: string;
      username: string;
      display_name: string;
      has_avatar: boolean;
      has_plus: boolean;
      updated_at: Date;
    }>(
      `WITH my_friends AS (
         SELECT CASE WHEN user_low_id=$1 THEN user_high_id ELSE user_low_id END AS id
         FROM friendships WHERE user_low_id=$1 OR user_high_id=$1
       ), target_friends AS (
         SELECT CASE WHEN user_low_id=$2 THEN user_high_id ELSE user_low_id END AS id
         FROM friendships WHERE user_low_id=$2 OR user_high_id=$2
       )
       SELECT u.id,u.username,u.display_name,u.avatar_data IS NOT NULL AS has_avatar,u.updated_at,${activePlusBadgeSQL('u.id')} AS has_plus
       FROM my_friends m JOIN target_friends t USING(id) JOIN users u ON u.id=m.id
       WHERE u.deleted_at IS NULL ORDER BY lower(u.display_name)`,
      [user.id, userId],
    );
    const [relationship, commonChats, sharedCalls] = await Promise.all([
      db.query<{ relationship: 'self' | 'friend' | 'incoming' | 'outgoing' | 'none' }>(
        `SELECT CASE
           WHEN $1::uuid=$2::uuid THEN 'self'
           WHEN EXISTS(SELECT 1 FROM friendships
             WHERE user_low_id=LEAST($1::uuid,$2::uuid)
               AND user_high_id=GREATEST($1::uuid,$2::uuid)) THEN 'friend'
           WHEN EXISTS(SELECT 1 FROM friend_requests
             WHERE sender_id=$1 AND recipient_id=$2 AND status='pending') THEN 'outgoing'
           WHEN EXISTS(SELECT 1 FROM friend_requests
             WHERE sender_id=$2 AND recipient_id=$1 AND status='pending') THEN 'incoming'
           ELSE 'none' END AS relationship`,
        [user.id, userId],
      ),
      db.query<{
        id: string;
        type: 'direct' | 'group';
        title: string;
        avatar_url: string | null;
        last_interaction_at: Date | null;
        common_chat_count: number;
      }>(
        `WITH candidates AS (
           SELECT chat.id,chat.type,
            CASE WHEN chat.type='direct' THEN
              CASE WHEN $1::uuid=$2::uuid THEN direct_target.display_name ELSE target.display_name END
              ELSE COALESCE(NULLIF(trim(chat.title),''),'Групповой чат') END AS title,
            CASE
              WHEN chat.type='group' AND chat.avatar_data IS NOT NULL THEN $3::text ||
                '/v1/chats/' || chat.id || '/avatar?v=' ||
                (extract(epoch FROM chat.avatar_updated_at)*1000)::bigint::text
              WHEN chat.type='direct' AND $1::uuid=$2::uuid AND direct_target.has_avatar THEN
                $3::text || '/v1/users/' || direct_target.id || '/avatar?v=' ||
                (extract(epoch FROM direct_target.updated_at)*1000)::bigint::text
              WHEN chat.type='direct' AND $1::uuid<>$2::uuid AND target.avatar_data IS NOT NULL THEN
                $3::text || '/v1/users/' || target.id || '/avatar?v=' ||
                (extract(epoch FROM target.updated_at)*1000)::bigint::text
              ELSE NULL END AS avatar_url,
            latest.created_at AS last_interaction_at,
            COALESCE(latest.created_at,chat.created_at) AS sort_at,
            CASE
              WHEN $1::uuid=$2::uuid AND chat.type='direct' THEN
                'direct:' || COALESCE(direct_target.id::text,chat.id::text)
              ELSE 'chat:' || chat.id::text END AS conversation_key
           FROM chats chat
           JOIN chat_members mine ON mine.chat_id=chat.id AND mine.user_id=$1 AND mine.left_at IS NULL
           JOIN chat_members theirs ON theirs.chat_id=chat.id AND theirs.user_id=$2 AND theirs.left_at IS NULL
           JOIN users target ON target.id=$2 AND target.deleted_at IS NULL
           LEFT JOIN LATERAL (
             SELECT other_user.id,other_user.display_name,
              other_user.avatar_data IS NOT NULL AS has_avatar,other_user.updated_at
             FROM chat_members other_member
             JOIN users other_user ON other_user.id=other_member.user_id AND other_user.deleted_at IS NULL
             WHERE other_member.chat_id=chat.id AND other_member.user_id<>$1
               AND other_member.left_at IS NULL
             ORDER BY other_member.joined_at
             LIMIT 1
           ) direct_target ON chat.type='direct' AND $1::uuid=$2::uuid
           LEFT JOIN LATERAL (
             SELECT message.created_at FROM messages message
             WHERE message.chat_id=chat.id AND (message.expires_at IS NULL OR message.expires_at>now())
             ORDER BY message.created_at DESC LIMIT 1
           ) latest ON true
         ), ranked AS (
           SELECT candidates.*,
            row_number() OVER(PARTITION BY conversation_key ORDER BY sort_at DESC,id) AS duplicate_rank
           FROM candidates
         )
         SELECT id,type,title,avatar_url,last_interaction_at,count(*) OVER()::int AS common_chat_count
         FROM ranked WHERE duplicate_rank=1
         ORDER BY sort_at DESC
         LIMIT 12`,
        [user.id, userId, publicApiUrl('').replace(/\/$/, '')],
      ),
      db.query<{
        call_count: number;
        last_started_at: Date | null;
        last_duration_seconds: number | null;
      }>(
        `WITH shared_calls AS (
           SELECT DISTINCT session.id,session.started_at,session.ended_at
           FROM call_sessions session
           JOIN call_participants mine ON mine.call_id=session.id AND mine.user_id=$1
           JOIN call_participants theirs ON theirs.call_id=session.id AND theirs.user_id=$2
           WHERE $1::uuid<>$2::uuid
         )
         SELECT count(*)::int AS call_count,max(started_at) AS last_started_at,
           (SELECT EXTRACT(EPOCH FROM (COALESCE(ended_at,now())-started_at))::int
            FROM shared_calls ORDER BY started_at DESC LIMIT 1) AS last_duration_seconds
         FROM shared_calls`,
        [user.id, userId],
      ),
    ]);
    const row = profile.rows[0];
    const callSummary = sharedCalls.rows[0];
    return {
      profile: {
        id: row.id,
        username: row.username,
        displayName: row.display_name,
        bio: row.bio,
        hasPlus: row.has_plus === true,
        avatarUrl: row.has_avatar
          ? publicApiUrl(`/v1/users/${row.id}/avatar?v=${row.updated_at.getTime()}`)
          : null,
        coverUrl: row.has_cover
          ? publicApiUrl(`/v1/users/${row.id}/cover?v=${row.updated_at.getTime()}`)
          : null,
        registeredAt: row.created_at.toISOString(),
        presence: chatRealtimeHub.presence(row.id),
        relationship: relationship.rows[0]?.relationship ?? 'none',
        mutualFriendsCount: mutual.rowCount ?? 0,
        mutualFriends: mutual.rows.slice(0, 8).map((friend) => ({
          id: friend.id,
          username: friend.username,
          displayName: friend.display_name,
          hasPlus: friend.has_plus === true,
          avatarUrl: friend.has_avatar
            ? publicApiUrl(`/v1/users/${friend.id}/avatar?v=${friend.updated_at.getTime()}`)
            : null,
          presence: chatRealtimeHub.presence(friend.id),
        })),
        commonChatsCount: commonChats.rows[0]?.common_chat_count ?? 0,
        commonChats: commonChats.rows.slice(0, 6).map((chat) => ({
          id: chat.id,
          type: chat.type,
          title: chat.title,
          avatarUrl: chat.avatar_url,
          lastInteractionAt: chat.last_interaction_at?.toISOString() ?? null,
        })),
        sharedCalls: {
          count: callSummary?.call_count ?? 0,
          lastStartedAt: callSummary?.last_started_at?.toISOString() ?? null,
          lastDurationSeconds: callSummary?.last_duration_seconds ?? null,
        },
      },
    };
  });

  app.get('/v1/chats', async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const chats = await db.query(
      `SELECT c.id,c.type,c.title,c.created_at,c.retention_hours AS "retentionHours",
       c.is_saved AS "isSaved",(self.archived_at IS NOT NULL) AS archived,
       (self.muted_at IS NOT NULL) AS muted,(self.pinned_at IS NOT NULL) AS pinned,
       c.avatar_position_x AS "avatarPositionX",c.avatar_position_y AS "avatarPositionY",
       c.avatar_scale AS "avatarScale",
       CASE WHEN c.avatar_data IS NOT NULL THEN $2::text || '/v1/chats/' || c.id ||
         '/avatar?v=' || (extract(epoch FROM c.avatar_updated_at)*1000)::bigint::text ELSE NULL END AS "avatarUrl",
       self.role AS "currentUserRole",
       (c.type='group' AND EXISTS (
         SELECT 1 FROM call_sessions session
         JOIN call_participants participant ON participant.call_id=session.id
         WHERE session.chat_id=c.id AND session.ended_at IS NULL AND participant.left_at IS NULL
         GROUP BY session.id
         HAVING COUNT(DISTINCT COALESCE(participant.user_id,participant.anonymous_user_id)) >= 2
       )) AS "hasActiveGroupCall",
       latest.body AS "lastMessage",latest.created_at AS "lastMessageAt",latest.kind AS "lastMessageKind",
       COALESCE(json_agg(json_build_object('id',u.id,'username',u.username,'displayName',u.display_name,
         'role',members.role,'hasPlus',${activePlusBadgeSQL('u.id')},
         'avatarUrl',CASE WHEN u.avatar_data IS NOT NULL THEN $2::text || '/v1/users/' || u.id ||
         '/avatar?v=' || (extract(epoch FROM u.updated_at)*1000)::bigint::text ELSE NULL END))
         FILTER (WHERE u.id IS NOT NULL),'[]') AS members
       FROM chat_members self JOIN chats c ON c.id=self.chat_id
       JOIN chat_members members ON members.chat_id=c.id AND members.left_at IS NULL
       JOIN users u ON u.id=members.user_id
       LEFT JOIN LATERAL (
         SELECT m.body,m.created_at,m.kind FROM messages m
         WHERE m.chat_id=c.id AND (m.expires_at IS NULL OR m.expires_at>now())
         ORDER BY m.created_at DESC LIMIT 1
       ) latest ON true
       WHERE self.user_id=$1 AND self.left_at IS NULL
       AND (NOT c.is_saved OR $3::boolean)
       AND (c.type<>'direct' OR NOT EXISTS (
         SELECT 1 FROM chat_members other JOIN blocks b ON
         (b.blocker_id=$1 AND b.blocked_id=other.user_id)
         OR (b.blocker_id=other.user_id AND b.blocked_id=$1)
         WHERE other.chat_id=c.id AND other.left_at IS NULL AND other.user_id<>$1
       ))
       GROUP BY c.id,self.role,self.archived_at,self.muted_at,self.pinned_at,latest.body,latest.created_at,latest.kind
       ORDER BY self.pinned_at DESC NULLS LAST, COALESCE(latest.created_at,c.created_at) DESC`,
      [
        user.id,
        publicApiUrl('').replace(/\/$/, ''),
        request.headers['x-trlka-chat-collections'] === '1',
      ],
    );
    return {
      chats: chats.rows.map((chat) => ({
        ...chat,
        members: (chat.members as Array<Record<string, unknown>>).map((member) => ({
          ...member,
          presence: chatRealtimeHub.presence(String(member.id)),
        })),
      })),
    };
  });

  app.get('/v1/chats/:chatId/avatar', async (request, reply) => {
    const { chatId } = chatIdParams.parse(request.params);
    const result = await db.query<{ avatar_mime: string; avatar_data: Buffer }>(
      `SELECT avatar_mime,avatar_data FROM chats
       WHERE id=$1 AND type='group' AND avatar_data IS NOT NULL`,
      [chatId],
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

  app.patch('/v1/chats/:chatId', async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const { chatId } = chatIdParams.parse(request.params);
    const { title } = z.object({ title: z.string().trim().min(1).max(80) }).parse(request.body);
    if (!(await isGroupChat(chatId))) return reply.code(400).send({ code: 'GROUP_CHAT_REQUIRED' });
    if (!(await isChatAdmin(chatId, user.id)))
      return reply.code(403).send({ code: 'CHAT_ADMIN_REQUIRED' });
    const systemMessage = await transaction(async (client) => {
      const updated = await client.query(
        'UPDATE chats SET title=$1 WHERE id=$2 AND title IS DISTINCT FROM $1 RETURNING id',
        [title, chatId],
      );
      if (!updated.rowCount) return undefined;
      const created = await client.query<ChatMessageRow>(
        `INSERT INTO messages(chat_id,kind,body,metadata,expires_at)
         SELECT $1,'system',$2,$3,CASE WHEN c.retention_hours IS NULL THEN NULL
           ELSE now()+make_interval(hours=>c.retention_hours) END
         FROM chats c WHERE c.id=$1
         RETURNING id,kind,body,metadata,sender_id,created_at,expires_at`,
        [
          chatId,
          `${user.display_name} изменил(а) название группы на «${title}»`,
          { changedBy: user.id, event: 'group-title-updated', title },
        ],
      );
      return realtimeMessage(created.rows[0]!);
    });
    if (!systemMessage) return { title };
    await publishChatEvent(chatId, { type: 'chat-updated', chatId, title });
    await publishChatEvent(chatId, { type: 'message-created', chatId, message: systemMessage });
    return { title };
  });

  app.post('/v1/chats/:chatId/avatar', async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const { chatId } = chatIdParams.parse(request.params);
    const { positionX, positionY, scale } = avatarPositionSchema.parse(request.query);
    if (!(await isGroupChat(chatId))) return reply.code(400).send({ code: 'GROUP_CHAT_REQUIRED' });
    if (!(await isChatAdmin(chatId, user.id)))
      return reply.code(403).send({ code: 'CHAT_ADMIN_REQUIRED' });
    const file = await request.file();
    if (!file || !['image/png', 'image/jpeg', 'image/webp'].includes(file.mimetype))
      return reply.code(400).send({ code: 'INVALID_IMAGE', message: 'Допустимы PNG, JPEG и WebP' });
    const bytes = await file.toBuffer();
    if (bytes.length > 1_572_864)
      return reply
        .code(413)
        .send({ code: 'PAYLOAD_TOO_LARGE', message: 'Аватар должен быть не больше 1,5 МБ' });
    const signatures = [
      bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
      bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff,
      bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP',
    ];
    const dimensions = safeImageDimensions(bytes);
    if (
      !signatures.some(Boolean) ||
      !dimensions.width ||
      !dimensions.height ||
      dimensions.width < 64 ||
      dimensions.height < 64 ||
      dimensions.width > 4096 ||
      dimensions.height > 4096
    )
      return reply.code(400).send({ code: 'INVALID_IMAGE', message: 'Некорректное изображение' });
    const systemMessage = await transaction(async (client) => {
      await client.query(
        `UPDATE chats SET avatar_mime=$1,avatar_data=$2,avatar_position_x=$3,
         avatar_position_y=$4,avatar_scale=$5,avatar_updated_at=now() WHERE id=$6`,
        [file.mimetype, bytes, positionX, positionY, scale, chatId],
      );
      const created = await client.query<ChatMessageRow>(
        `INSERT INTO messages(chat_id,kind,body,metadata,expires_at)
         SELECT $1,'system',$2,$3,CASE WHEN c.retention_hours IS NULL THEN NULL
           ELSE now()+make_interval(hours=>c.retention_hours) END
         FROM chats c WHERE c.id=$1
         RETURNING id,kind,body,metadata,sender_id,created_at,expires_at`,
        [
          chatId,
          `${user.display_name} обновил(а) фотографию группы`,
          { changedBy: user.id, event: 'group-avatar-updated' },
        ],
      );
      return realtimeMessage(created.rows[0]!);
    });
    const avatarUrl = publicApiUrl(`/v1/chats/${chatId}/avatar?v=${Date.now()}`);
    await publishChatEvent(chatId, {
      type: 'chat-updated',
      chatId,
      avatarUrl,
      avatarPositionX: positionX,
      avatarPositionY: positionY,
      avatarScale: scale,
    });
    await publishChatEvent(chatId, { type: 'message-created', chatId, message: systemMessage });
    return {
      avatarUrl,
      avatarPositionX: positionX,
      avatarPositionY: positionY,
      avatarScale: scale,
    };
  });

  app.patch('/v1/chats/:chatId/avatar', async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const { chatId } = chatIdParams.parse(request.params);
    const { positionX, positionY, scale } = avatarPositionSchema.parse(request.body);
    if (!(await isGroupChat(chatId))) return reply.code(400).send({ code: 'GROUP_CHAT_REQUIRED' });
    if (!(await isChatAdmin(chatId, user.id)))
      return reply.code(403).send({ code: 'CHAT_ADMIN_REQUIRED' });
    const updated = await db.query<{ avatar_updated_at: Date }>(
      `UPDATE chats SET avatar_position_x=$1,avatar_position_y=$2,avatar_scale=$3
       WHERE id=$4 AND avatar_data IS NOT NULL RETURNING avatar_updated_at`,
      [positionX, positionY, scale, chatId],
    );
    if (!updated.rows[0]) return reply.code(404).send({ code: 'CHAT_AVATAR_NOT_FOUND' });
    const avatarUrl = publicApiUrl(
      `/v1/chats/${chatId}/avatar?v=${updated.rows[0].avatar_updated_at.getTime()}`,
    );
    await publishChatEvent(chatId, {
      type: 'chat-updated',
      chatId,
      avatarUrl,
      avatarPositionX: positionX,
      avatarPositionY: positionY,
      avatarScale: scale,
    });
    return {
      avatarUrl,
      avatarPositionX: positionX,
      avatarPositionY: positionY,
      avatarScale: scale,
    };
  });

  app.post('/v1/chats', async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const input = z
      .object({
        type: z.enum(['direct', 'group']),
        title: z.string().trim().max(80).optional(),
        memberIds: z.array(uuid).max(49),
      })
      .parse(request.body);
    const memberIds = [...new Set([user.id, ...input.memberIds])];
    if (input.type === 'direct' && memberIds.length !== 2)
      return reply.code(400).send({ code: 'DIRECT_REQUIRES_TWO_MEMBERS' });
    const requestedFriendIds = memberIds.filter((memberId) => memberId !== user.id);
    const acceptedFriends = await db.query<{ id: string }>(
      `SELECT u.id FROM friendships f
       JOIN users u ON u.id=CASE WHEN f.user_low_id=$1 THEN f.user_high_id ELSE f.user_low_id END
       WHERE (f.user_low_id=$1 OR f.user_high_id=$1)
       AND u.id=ANY($2::uuid[]) AND u.deleted_at IS NULL`,
      [user.id, requestedFriendIds],
    );
    if (acceptedFriends.rowCount !== requestedFriendIds.length)
      return reply.code(403).send({ code: 'FRIENDS_ONLY' });
    const blocked = await db.query(
      `SELECT 1 FROM blocks WHERE blocker_id=ANY($1::uuid[]) AND blocked_id=ANY($1::uuid[]) LIMIT 1`,
      [memberIds],
    );
    if (blocked.rowCount) return reply.code(403).send({ code: 'BLOCKED_RELATIONSHIP' });
    const result = await transaction(async (client) => {
      if (input.type === 'direct') {
        const direct = await ensureDirectChat(client, memberIds[0]!, memberIds[1]!);
        return { chat: { id: direct.id }, existing: direct.existing };
      }
      const created = await client.query<{ id: string }>(
        `INSERT INTO chats(type,title,created_by,retention_hours)
         VALUES($1,$2,$3,CASE WHEN $1='direct' THEN NULL ELSE 720 END) RETURNING id`,
        [input.type, input.type === 'group' ? (input.title ?? null) : null, user.id],
      );
      for (const memberId of memberIds)
        await client.query(
          `INSERT INTO chat_members(chat_id,user_id,role,added_by) VALUES($1,$2,$3,$4)`,
          [created.rows[0]!.id, memberId, memberId === user.id ? 'owner' : 'member', user.id],
        );
      return { chat: created.rows[0]!, existing: false };
    });
    return reply.code(result.existing ? 200 : 201).send(result);
  });

  app.delete('/v1/chats/:chatId', async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const { chatId } = chatIdParams.parse(request.params);
    const removed = await transaction(async (client) => {
      const members = await client.query<{ user_id: string; type: string }>(
        `SELECT member.user_id,chat.type FROM chats chat
         JOIN chat_members self ON self.chat_id=chat.id AND self.user_id=$2 AND self.left_at IS NULL
         JOIN chat_members member ON member.chat_id=chat.id
         WHERE chat.id=$1 FOR UPDATE OF chat`,
        [chatId, user.id],
      );
      if (!members.rows[0]) return { status: 'missing' as const, memberIds: [] };
      if (members.rows[0].type !== 'direct')
        return { status: 'not-direct' as const, memberIds: [] };
      const memberIds = members.rows.map((member) => member.user_id);
      await client.query('DELETE FROM chats WHERE id=$1', [chatId]);
      return { status: 'deleted' as const, memberIds };
    });
    if (removed.status === 'missing') return reply.code(404).send({ code: 'CHAT_NOT_FOUND' });
    if (removed.status === 'not-direct')
      return reply.code(400).send({ code: 'DIRECT_CHAT_REQUIRED' });
    chatRealtimeHub.publish(removed.memberIds, { type: 'chat-removed', chatId });
    return reply.code(204).send();
  });

  app.get('/v1/chats/:chatId/messages', async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const { chatId } = chatIdParams.parse(request.params);
    const { before } = z
      .object({ before: z.string().datetime({ offset: true }).optional() })
      .parse(request.query);
    if (!(await isChatMember(chatId, user.id)))
      return reply.code(403).send({ code: 'NOT_CHAT_MEMBER' });
    if (!(await canInteractInChat(chatId, user.id)))
      return reply.code(403).send({ code: 'BLOCKED_RELATIONSHIP' });
    const messages = await db.query<
      ChatMessageRow & {
        username: string | null;
        display_name: string | null;
        has_avatar: boolean;
        updated_at: Date | null;
      }
    >(
      `WITH recent AS (
         SELECT m.id,m.kind,m.body,m.metadata,m.created_at,m.edited_at,m.expires_at,m.sender_id,
                m.reply_to_message_id,m.pinned_at,m.pinned_by
         FROM messages m
         WHERE m.chat_id=$1 AND (m.expires_at IS NULL OR m.expires_at>now())
           AND ($2::timestamptz IS NULL OR m.created_at<$2)
         ORDER BY m.created_at DESC LIMIT 101
       )
       SELECT recent.*,u.username,u.display_name,u.avatar_data IS NOT NULL AS has_avatar,u.updated_at,
              CASE WHEN replied.id IS NULL THEN NULL ELSE jsonb_build_object(
                'id',replied.id,'kind',replied.kind,'body',replied.body,
                'metadata',replied.metadata,'sender_id',replied.sender_id,
                'display_name',replied_sender.display_name
              ) END AS reply_to,
              COALESCE((
                SELECT jsonb_agg(jsonb_build_object(
                  'emoji',summary.emoji,'count',summary.reaction_count,'userIds',summary.user_ids
                ) ORDER BY summary.first_created_at)
                FROM (
                  SELECT reaction.emoji,count(*)::int AS reaction_count,
                         array_agg(reaction.user_id ORDER BY reaction.created_at) AS user_ids,
                         min(reaction.created_at) AS first_created_at
                  FROM message_reactions reaction WHERE reaction.message_id=recent.id
                  GROUP BY reaction.emoji
                ) summary
              ),'[]'::jsonb) AS reactions
       FROM recent LEFT JOIN users u ON u.id=recent.sender_id
       LEFT JOIN messages replied ON replied.id=recent.reply_to_message_id
         AND (replied.expires_at IS NULL OR replied.expires_at>now())
       LEFT JOIN users replied_sender ON replied_sender.id=replied.sender_id
       ORDER BY recent.created_at ASC`,
      [chatId, before ?? null],
    );
    const retention = await db.query<{ retention_hours: number | null }>(
      'SELECT retention_hours FROM chats WHERE id=$1',
      [chatId],
    );
    const pinnedMessage = await loadLatestPinnedMessage(chatId);
    const hasMore = messages.rows.length > 100;
    const visibleMessages = hasMore ? messages.rows.slice(1) : messages.rows;
    return {
      messages: visibleMessages.map((message) =>
        realtimeMessage(
          message,
          message.sender_id
            ? {
                username: message.username ?? '',
                displayName: message.display_name ?? '',
                avatarUrl:
                  message.has_avatar && message.updated_at
                    ? publicApiUrl(
                        `/v1/users/${message.sender_id}/avatar?v=${message.updated_at.getTime()}`,
                      )
                    : null,
              }
            : undefined,
        ),
      ),
      hasMore,
      retentionHours: retention.rows[0]?.retention_hours ?? null,
      pinnedMessage,
    };
  });

  app.post(
    '/v1/chats/:chatId/messages',
    { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const user = await requireUser(request, reply);
      if (!user) return;
      const { chatId } = chatIdParams.parse(request.params);
      const { body, replyToMessageId } = z
        .object({
          body: z.string().trim().min(1).max(CHAT_MESSAGE_MAX_LENGTH),
          replyToMessageId: uuid.optional(),
        })
        .parse(request.body);
      if (!(await isChatMember(chatId, user.id)))
        return reply.code(403).send({ code: 'NOT_CHAT_MEMBER' });
      if (!(await canInteractInChat(chatId, user.id)))
        return reply.code(403).send({ code: 'BLOCKED_RELATIONSHIP' });
      if (enforceChatSendPacing(reply, chatId, user.id)) return;
      const messageId = await transaction((client) =>
        insertMessage(client, { chatId, senderId: user.id, body, replyToMessageId }),
      );
      if (!messageId) return reply.code(404).send({ code: 'REPLY_MESSAGE_NOT_FOUND' });
      const message = await loadRealtimeMessage(messageId);
      if (!message) return reply.code(500).send({ code: 'MESSAGE_CREATE_FAILED' });
      await publishChatEvent(chatId, { type: 'message-created', chatId, message });
      return reply.code(201).send({ message });
    },
  );

  app.post(
    '/v1/chats/:chatId/gifs',
    { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const user = await requireUser(request, reply);
      if (!user) return;
      const { chatId } = chatIdParams.parse(request.params);
      const local = z
        .object({ assetId: uuid.optional(), replyToMessageId: uuid.optional() })
        .parse(request.body);
      if (!(await isChatMember(chatId, user.id)))
        return reply.code(403).send({ code: 'NOT_CHAT_MEMBER' });
      if (!(await canInteractInChat(chatId, user.id)))
        return reply.code(403).send({ code: 'BLOCKED_RELATIONSHIP' });
      if (enforceChatSendPacing(reply, chatId, user.id)) return;
      let gif;
      if (local.assetId) {
        const asset = await accessibleGif(local.assetId, user.id, true);
        if (!asset) return reply.code(404).send({ code: 'GIF_NOT_FOUND' });
        gif = privateGif(asset);
      } else {
        gif = chatGifMetadataSchema.parse(request.body);
        if (gif.attribution.provider === 'Wikimedia Commons') {
          const inspected = await inspectRemoteGif(gif.url);
          if (!inspected.ok)
            return reply.code(400).send({ code: inspected.code, message: inspected.message });
        }
      }
      const { replyToMessageId } = local;
      const messageId = await transaction((client) =>
        insertMessage(client, {
          chatId,
          senderId: user.id,
          body: gif.alt,
          metadata: { gif },
          replyToMessageId,
        }),
      );
      if (!messageId) return reply.code(404).send({ code: 'REPLY_MESSAGE_NOT_FOUND' });
      const message = await loadRealtimeMessage(messageId);
      if (!message) return reply.code(500).send({ code: 'MESSAGE_CREATE_FAILED' });
      await publishChatEvent(chatId, { type: 'message-created', chatId, message });
      return reply.code(201).send({ message });
    },
  );

  app.get('/v1/chats/:chatId/messages/:messageId', async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const { chatId, messageId } = z.object({ chatId: uuid, messageId: uuid }).parse(request.params);
    const context = await db.query(
      `SELECT 1 FROM messages message
       JOIN chat_members member ON member.chat_id=message.chat_id
         AND member.user_id=$2 AND member.left_at IS NULL
       WHERE message.id=$1 AND message.chat_id=$3
         AND (message.expires_at IS NULL OR message.expires_at>now())`,
      [messageId, user.id, chatId],
    );
    if (!context.rowCount) return reply.code(404).send({ code: 'MESSAGE_NOT_FOUND' });
    if (!(await canInteractInChat(chatId, user.id)))
      return reply.code(403).send({ code: 'BLOCKED_RELATIONSHIP' });
    const message = await loadRealtimeMessage(messageId);
    if (!message) return reply.code(404).send({ code: 'MESSAGE_NOT_FOUND' });
    return { message };
  });

  app.patch(
    '/v1/messages/:messageId',
    { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const user = await requireUser(request, reply);
      if (!user) return;
      const { messageId } = z.object({ messageId: uuid }).parse(request.params);
      const { body } = z
        .object({ body: z.string().trim().min(1).max(CHAT_MESSAGE_MAX_LENGTH) })
        .parse(request.body);
      const context = await db.query<{
        chat_id: string;
        sender_id: string | null;
        kind: string;
        metadata: Record<string, unknown>;
      }>(
        `SELECT message.chat_id,message.sender_id,message.kind,message.metadata
         FROM messages message
         JOIN chat_members member ON member.chat_id=message.chat_id
           AND member.user_id=$2 AND member.left_at IS NULL
         WHERE message.id=$1 AND (message.expires_at IS NULL OR message.expires_at>now())`,
        [messageId, user.id],
      );
      const message = context.rows[0];
      if (!message) return reply.code(404).send({ code: 'MESSAGE_NOT_FOUND' });
      if (!(await canInteractInChat(message.chat_id, user.id)))
        return reply.code(403).send({ code: 'BLOCKED_RELATIONSHIP' });
      if (message.sender_id !== user.id)
        return reply.code(403).send({ code: 'MESSAGE_EDIT_FORBIDDEN' });
      if (message.kind !== 'text' || message.metadata?.gif)
        return reply.code(400).send({ code: 'MESSAGE_NOT_EDITABLE' });
      const updated = await db.query<{ body: string; edited_at: Date }>(
        `UPDATE messages SET body=$2,edited_at=now() WHERE id=$1 RETURNING body,edited_at`,
        [messageId, body],
      );
      const edited = updated.rows[0];
      if (!edited) return reply.code(404).send({ code: 'MESSAGE_NOT_FOUND' });
      const editedAt = edited.edited_at.toISOString();
      await publishChatEvent(message.chat_id, {
        type: 'message-updated',
        chatId: message.chat_id,
        messageId,
        body: edited.body,
        editedAt,
      });
      return { body: edited.body, editedAt };
    },
  );

  for (const route of ['reaction', 'reactions'] as const) {
    app.put(
      `/v1/messages/:messageId/${route}`,
      { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } },
      async (request, reply) => {
        const user = await requireUser(request, reply);
        if (!user) return;
        const { messageId } = z.object({ messageId: uuid }).parse(request.params);
        const { emoji, remove } =
          route === 'reaction'
            ? {
                ...z.object({ emoji: chatReactionEmojiSchema.nullable() }).parse(request.body),
                remove: false,
              }
            : z
                .object({ emoji: chatReactionEmojiSchema, remove: z.boolean().default(false) })
                .parse(request.body);
        const context = await db.query<{ chat_id: string }>(
          `SELECT message.chat_id FROM messages message
         JOIN chat_members member ON member.chat_id=message.chat_id
           AND member.user_id=$2 AND member.left_at IS NULL
         WHERE message.id=$1 AND (message.expires_at IS NULL OR message.expires_at>now())`,
          [messageId, user.id],
        );
        const chatId = context.rows[0]?.chat_id;
        if (!chatId) return reply.code(404).send({ code: 'MESSAGE_NOT_FOUND' });
        if (!(await canInteractInChat(chatId, user.id)))
          return reply.code(403).send({ code: 'BLOCKED_RELATIONSHIP' });
        const outcome = await transaction(async (client) => {
          // Serialize all writes for this message, including writes from older clients.
          const locked = await client.query(
            'SELECT id FROM messages WHERE id=$1 AND (expires_at IS NULL OR expires_at>now()) FOR UPDATE',
            [messageId],
          );
          if (!locked.rowCount) return 'missing';

          if (route === 'reaction') {
            await client.query('DELETE FROM message_reactions WHERE message_id=$1 AND user_id=$2', [
              messageId,
              user.id,
            ]);
          } else if (remove) {
            await client.query(
              'DELETE FROM message_reactions WHERE message_id=$1 AND user_id=$2 AND emoji=$3',
              [messageId, user.id, emoji],
            );
            return 'ok';
          }

          if (emoji === null) return 'ok';
          const existing = await client.query<{ emoji: string }>(
            'SELECT emoji FROM message_reactions WHERE message_id=$1 AND user_id=$2',
            [messageId, user.id],
          );
          if (existing.rows.some((reaction) => reaction.emoji === emoji)) return 'ok';
          if (existing.rows.length >= CHAT_MESSAGE_REACTION_LIMIT) return 'limit';
          await client.query(
            'INSERT INTO message_reactions(message_id,user_id,emoji) VALUES($1,$2,$3)',
            [messageId, user.id, emoji],
          );
          return 'ok';
        });
        if (outcome === 'missing') return reply.code(404).send({ code: 'MESSAGE_NOT_FOUND' });
        if (outcome === 'limit') return reply.code(409).send({ code: 'REACTION_LIMIT_REACHED' });
        const reactions = await reactionSummaries(messageId);
        await publishChatEvent(chatId, {
          type: 'message-reactions-updated',
          chatId,
          messageId,
          reactions,
        });
        return { reactions };
      },
    );
  }

  app.put('/v1/messages/:messageId/pin', async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const { messageId } = z.object({ messageId: uuid }).parse(request.params);
    const { pinned } = z.object({ pinned: z.boolean() }).parse(request.body);
    const context = await db.query<{
      chat_id: string;
      type: 'direct' | 'group';
      role: ChatMemberRole;
    }>(
      `SELECT message.chat_id,chat.type,member.role FROM messages message
       JOIN chats chat ON chat.id=message.chat_id
       JOIN chat_members member ON member.chat_id=message.chat_id
         AND member.user_id=$2 AND member.left_at IS NULL
       WHERE message.id=$1 AND (message.expires_at IS NULL OR message.expires_at>now())`,
      [messageId, user.id],
    );
    const message = context.rows[0];
    if (!message) return reply.code(404).send({ code: 'MESSAGE_NOT_FOUND' });
    if (!canPinChatMessage(message.type, message.role))
      return reply.code(403).send({ code: 'CHAT_ADMIN_REQUIRED' });
    if (!(await canInteractInChat(message.chat_id, user.id)))
      return reply.code(403).send({ code: 'BLOCKED_RELATIONSHIP' });
    const updated = await db.query<{ pinned_at: Date | null; pinned_by: string | null }>(
      `UPDATE messages SET pinned_at=CASE WHEN $2 THEN now() ELSE NULL END,
       pinned_by=CASE WHEN $2 THEN $3::uuid ELSE NULL END WHERE id=$1
       RETURNING pinned_at,pinned_by`,
      [messageId, pinned, user.id],
    );
    const pinnedAt = updated.rows[0]?.pinned_at?.toISOString() ?? null;
    const pinnedBy = updated.rows[0]?.pinned_by ?? null;
    const pinnedMessage = await loadLatestPinnedMessage(message.chat_id);
    await publishChatEvent(message.chat_id, {
      type: 'message-pin-updated',
      chatId: message.chat_id,
      messageId,
      pinnedAt,
      pinnedBy,
      pinnedMessage,
    });
    return { pinnedAt, pinnedBy, pinnedMessage };
  });

  app.post(
    '/v1/chats/:chatId/messages/forward',
    { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const user = await requireUser(request, reply);
      if (!user) return;
      const { chatId } = chatIdParams.parse(request.params);
      const { sourceMessageId } = z.object({ sourceMessageId: uuid }).parse(request.body);
      if (!(await isChatMember(chatId, user.id)))
        return reply.code(403).send({ code: 'NOT_CHAT_MEMBER' });
      if (!(await canInteractInChat(chatId, user.id)))
        return reply.code(403).send({ code: 'BLOCKED_RELATIONSHIP' });
      const source = await db.query<{
        id: string;
        chat_id: string;
        kind: 'text' | 'system' | 'call' | 'image' | 'file';
        body: string;
        metadata: Record<string, unknown>;
        username: string | null;
        display_name: string | null;
      }>(
        `SELECT message.id,message.chat_id,message.kind,message.body,message.metadata,
                sender.username,sender.display_name
         FROM messages message
         JOIN chat_members member ON member.chat_id=message.chat_id
           AND member.user_id=$2 AND member.left_at IS NULL
         LEFT JOIN users sender ON sender.id=message.sender_id
         WHERE message.id=$1 AND (message.expires_at IS NULL OR message.expires_at>now())`,
        [sourceMessageId, user.id],
      );
      const original = source.rows[0];
      if (!original) return reply.code(404).send({ code: 'SOURCE_MESSAGE_NOT_FOUND' });
      if (!(await canInteractInChat(original.chat_id, user.id)))
        return reply.code(403).send({ code: 'BLOCKED_RELATIONSHIP' });
      if (!['text', 'image', 'file'].includes(original.kind))
        return reply.code(400).send({ code: 'MESSAGE_NOT_FORWARDABLE' });
      if (enforceChatSendPacing(reply, chatId, user.id)) return;
      const forwardedCandidate = original.metadata?.forwardedFrom;
      const existingForward =
        forwardedCandidate &&
        typeof forwardedCandidate === 'object' &&
        !Array.isArray(forwardedCandidate) &&
        'displayName' in forwardedCandidate &&
        typeof forwardedCandidate.displayName === 'string'
          ? forwardedCandidate
          : undefined;
      const metadata = {
        ...original.metadata,
        forwardedFrom: existingForward ?? {
          displayName: original.display_name ?? 'Trlka',
          username: original.username,
        },
      };
      const messageId = await transaction(async (client) => {
        const createdMessageId = await insertMessage(client, {
          chatId,
          senderId: user.id,
          kind: original.kind as 'text' | 'image' | 'file',
          body: original.body,
          metadata,
        });
        if (!createdMessageId) return undefined;
        if (original.kind === 'image') {
          const copied = await client.query(
            `INSERT INTO message_images(
               message_id,mime,data,width,height,thumbnail_mime,thumbnail_data
             ) SELECT $1,mime,data,width,height,thumbnail_mime,thumbnail_data
               FROM message_images WHERE message_id=$2`,
            [createdMessageId, original.id],
          );
          if (!copied.rowCount) {
            await client.query('DELETE FROM messages WHERE id=$1', [createdMessageId]);
            return undefined;
          }
        }
        if (original.kind === 'file') {
          const copied = await client.query(
            `INSERT INTO message_files(message_id,filename,mime,size,data)
             SELECT $1,filename,mime,size,data FROM message_files WHERE message_id=$2`,
            [createdMessageId, original.id],
          );
          if (!copied.rowCount) {
            await client.query('DELETE FROM messages WHERE id=$1', [createdMessageId]);
            return undefined;
          }
        }
        return createdMessageId;
      });
      if (!messageId) return reply.code(404).send({ code: 'SOURCE_MESSAGE_NOT_FOUND' });
      const message = await loadRealtimeMessage(messageId);
      if (!message) return reply.code(500).send({ code: 'MESSAGE_CREATE_FAILED' });
      await publishChatEvent(chatId, { type: 'message-created', chatId, message });
      return reply.code(201).send({ message });
    },
  );

  app.delete('/v1/messages/:messageId', async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const { messageId } = z.object({ messageId: uuid }).parse(request.params);
    const context = await db.query<{
      chat_id: string;
      sender_id: string | null;
      kind: string;
      type: 'direct' | 'group';
      role: ChatMemberRole;
    }>(
      `SELECT message.chat_id,message.sender_id,message.kind,chat.type,member.role
       FROM messages message JOIN chats chat ON chat.id=message.chat_id
       JOIN chat_members member ON member.chat_id=message.chat_id
         AND member.user_id=$2 AND member.left_at IS NULL
       WHERE message.id=$1 AND (message.expires_at IS NULL OR message.expires_at>now())`,
      [messageId, user.id],
    );
    const message = context.rows[0];
    if (!message) return reply.code(404).send({ code: 'MESSAGE_NOT_FOUND' });
    if (!(await canInteractInChat(message.chat_id, user.id)))
      return reply.code(403).send({ code: 'BLOCKED_RELATIONSHIP' });
    if (message.kind === 'system')
      return reply.code(400).send({ code: 'SYSTEM_MESSAGE_IMMUTABLE' });
    if (
      !canDeleteChatMessage({
        actorId: user.id,
        senderId: message.sender_id,
        kind: message.kind,
        chatType: message.type,
        role: message.role,
      })
    )
      return reply.code(403).send({ code: 'MESSAGE_DELETE_FORBIDDEN' });
    const removed = await db.query<{ chat_id: string }>(
      'DELETE FROM messages WHERE id=$1 RETURNING chat_id',
      [messageId],
    );
    if (!removed.rowCount) return reply.code(404).send({ code: 'MESSAGE_NOT_FOUND' });
    const latest = await db.query<{ id: string }>(
      `SELECT id FROM messages WHERE chat_id=$1 AND (expires_at IS NULL OR expires_at>now())
       ORDER BY created_at DESC LIMIT 1`,
      [message.chat_id],
    );
    const latestMessage = latest.rows[0]
      ? ((await loadRealtimeMessage(latest.rows[0].id)) ?? null)
      : null;
    const pinnedMessage = await loadLatestPinnedMessage(message.chat_id);
    await publishChatEvent(message.chat_id, {
      type: 'message-deleted',
      chatId: message.chat_id,
      messageId,
      latestMessage,
      pinnedMessage,
    });
    return reply.code(204).send();
  });

  app.get('/v1/messages/:messageId/image', async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const { messageId } = z.object({ messageId: uuid }).parse(request.params);
    const { variant } = z
      .object({ variant: z.enum(['full', 'thumbnail']).default('full') })
      .parse(request.query);
    const result = await db.query<{ mime: string; data: Buffer }>(
      `SELECT CASE WHEN $3='thumbnail' THEN COALESCE(image.thumbnail_mime,image.mime)
                   ELSE image.mime END mime,
              CASE WHEN $3='thumbnail' THEN COALESCE(image.thumbnail_data,image.data)
                   ELSE image.data END data
       FROM message_images image
       JOIN messages message ON message.id=image.message_id
       JOIN chat_members member ON member.chat_id=message.chat_id
          AND member.user_id=$2 AND member.left_at IS NULL
       WHERE image.message_id=$1 AND (message.expires_at IS NULL OR message.expires_at>now())`,
      [messageId, user.id, variant],
    );
    const image = result.rows[0];
    if (!image) return reply.code(404).send({ code: 'IMAGE_NOT_FOUND' });
    return reply
      .header('content-type', image.mime)
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'; sandbox")
      .header('referrer-policy', 'no-referrer')
      .header('cache-control', 'private,max-age=300')
      .send(image.data);
  });

  app.get('/v1/messages/:messageId/file', { logLevel: 'silent' }, async (request, reply) => {
    const user = await authenticateFileDownload(request, reply, requireUser);
    if (!user) return;
    const { messageId } = z.object({ messageId: uuid }).parse(request.params);
    const result = await db.query<{
      filename: string;
      mime: string;
      data: Buffer | null;
      storage_key: string | null;
      size: number;
    }>(
      `SELECT attachment.filename,attachment.mime,attachment.data,attachment.storage_key,attachment.size
       FROM message_files attachment
       JOIN messages message ON message.id=attachment.message_id
       JOIN chat_members member ON member.chat_id=message.chat_id
          AND member.user_id=$2 AND member.left_at IS NULL
       WHERE attachment.message_id=$1
         AND (message.expires_at IS NULL OR message.expires_at>now())`,
      [messageId, user.id],
    );
    const file = result.rows[0];
    if (!file) return reply.code(404).send({ code: 'FILE_NOT_FOUND' });
    reply
      .header('content-type', file.mime || 'application/octet-stream')
      .header('content-disposition', attachmentDisposition(file.filename))
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'; sandbox")
      .header('referrer-policy', 'no-referrer')
      .header('cache-control', 'private,no-store');
    if (file.storage_key) return sendStoredChatFile(request, reply, file.storage_key, file.size);
    return reply.send(file.data);
  });

  app.post(
    '/v1/chats/:chatId/images',
    { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const user = await requireUser(request, reply);
      if (!user) return;
      const { chatId } = chatIdParams.parse(request.params);
      const { caption, replyToMessageId } = z
        .object({
          caption: z.string().trim().max(1000).optional(),
          replyToMessageId: uuid.optional(),
        })
        .parse(request.query);
      if (!(await isChatMember(chatId, user.id)))
        return reply.code(403).send({ code: 'NOT_CHAT_MEMBER' });
      if (!(await canInteractInChat(chatId, user.id)))
        return reply.code(403).send({ code: 'BLOCKED_RELATIONSHIP' });
      if (enforceChatSendPacing(reply, chatId, user.id)) return;
      const release = imageUploads.acquire(6 * 1024 * 1024);
      if (!release)
        return reply.code(429).send({
          code: 'UPLOAD_BUSY',
          message: 'Сейчас загружаются другие файлы. Повторите попытку через несколько секунд.',
        });
      try {
        let imageFile: { mime: string; bytes: Buffer } | undefined;
        let thumbnailFile: { mime: string; bytes: Buffer } | undefined;
        for await (const part of request.parts({
          limits: { fileSize: 3 * 1024 * 1024, files: 2, fields: 0 },
        })) {
          if (part.type !== 'file') continue;
          const candidate = { mime: part.mimetype, bytes: await part.toBuffer() };
          if (part.fieldname === 'image') imageFile = candidate;
          if (part.fieldname === 'thumbnail') thumbnailFile = candidate;
        }
        if (!imageFile || !['image/png', 'image/jpeg', 'image/webp'].includes(imageFile.mime))
          return reply.code(400).send({
            code: 'INVALID_IMAGE',
            message: 'Для отправки доступны изображения PNG, JPEG и WebP',
          });
        if (imageFile.bytes.length > 3 * 1024 * 1024)
          return reply.code(413).send({
            code: 'IMAGE_TOO_LARGE',
            message: 'Размер подготовленного изображения превышает 3 МБ',
          });
        if (
          thumbnailFile &&
          (!['image/jpeg', 'image/webp'].includes(thumbnailFile.mime) ||
            thumbnailFile.bytes.length > 256 * 1024)
        )
          return reply.code(400).send({
            code: 'INVALID_IMAGE_THUMBNAIL',
            message: 'Некорректная миниатюра изображения',
          });
        if (thumbnailFile) {
          const thumbnailDimensions = safeImageDimensions(thumbnailFile.bytes);
          if (
            !thumbnailDimensions.width ||
            !thumbnailDimensions.height ||
            thumbnailDimensions.width > 1024 ||
            thumbnailDimensions.height > 1024
          )
            return reply.code(400).send({
              code: 'INVALID_IMAGE_THUMBNAIL',
              message: 'Некорректная миниатюра изображения',
            });
        }
        const bytes = imageFile.bytes;
        const dimensions = safeImageDimensions(bytes);
        if (
          !dimensions.width ||
          !dimensions.height ||
          dimensions.width > 8192 ||
          dimensions.height > 8192
        )
          return reply
            .code(400)
            .send({ code: 'INVALID_IMAGE', message: 'Некорректное изображение' });
        const messageId = await transaction(async (client) => {
          const createdMessageId = await insertMessage(client, {
            chatId,
            senderId: user.id,
            kind: 'image',
            body: caption ?? '',
            metadata: { width: dimensions.width, height: dimensions.height },
            replyToMessageId,
          });
          if (!createdMessageId) return undefined;
          await client.query(
            `INSERT INTO message_images(
             message_id,mime,data,width,height,thumbnail_mime,thumbnail_data
           ) VALUES($1,$2,$3,$4,$5,$6,$7)`,
            [
              createdMessageId,
              imageFile.mime,
              bytes,
              dimensions.width,
              dimensions.height,
              thumbnailFile?.mime ?? null,
              thumbnailFile?.bytes ?? null,
            ],
          );
          return createdMessageId;
        });
        if (!messageId) return reply.code(404).send({ code: 'REPLY_MESSAGE_NOT_FOUND' });
        const created = await loadRealtimeMessage(messageId);
        if (!created) return reply.code(500).send({ code: 'MESSAGE_CREATE_FAILED' });
        await publishChatEvent(chatId, { type: 'message-created', chatId, message: created });
        return reply.code(201).send({ message: created });
      } finally {
        release();
      }
    },
  );

  app.post(
    '/v1/chats/:chatId/files',
    { config: { rateLimit: { max: 12, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const user = await requireUser(request, reply);
      if (!user) return;
      const { chatId } = chatIdParams.parse(request.params);
      const { caption, replyToMessageId } = z
        .object({
          caption: z.string().trim().max(1000).optional(),
          replyToMessageId: uuid.optional(),
        })
        .parse(request.query);
      if (!(await isChatMember(chatId, user.id)))
        return reply.code(403).send({ code: 'NOT_CHAT_MEMBER' });
      if (!(await canInteractInChat(chatId, user.id)))
        return reply.code(403).send({ code: 'BLOCKED_RELATIONSHIP' });
      if (enforceChatSendPacing(reply, chatId, user.id)) return;

      const entitlement = await readSubscription(user.id);
      const fileLimit = Math.min(MAX_CHAT_FILE_BYTES, entitlement.limits.maxFileBytes);
      const release = legacyFileUploads.acquire(fileLimit);
      if (!release)
        return reply.code(429).send({
          code: 'UPLOAD_BUSY',
          message: 'Сейчас загружаются другие файлы. Повторите попытку через несколько секунд.',
        });
      try {
        let attachment: { filename: string; mime: string; bytes: Buffer } | undefined;
        for await (const part of request.parts({
          limits: { fileSize: fileLimit, files: 1, fields: 0 },
        })) {
          if (part.type !== 'file' || part.fieldname !== 'file') continue;
          attachment = {
            filename: safeAttachmentName(part.filename),
            mime: String(part.mimetype || 'application/octet-stream').slice(0, 255),
            bytes: await part.toBuffer(),
          };
        }
        if (!attachment || attachment.bytes.length < 1)
          return reply.code(400).send({ code: 'INVALID_FILE', message: 'Выберите непустой файл' });
        if (attachment.bytes.length > fileLimit)
          return reply.code(413).send({
            code: 'FILE_TOO_LARGE',
            maxFileBytes: entitlement.limits.maxFileBytes,
            message: `Размер файла не должен превышать ${Math.floor(fileLimit / 1024 / 1024)} МБ для этого способа загрузки`,
          });

        const messageId = await transaction(async (client) => {
          const createdMessageId = await insertMessage(client, {
            chatId,
            senderId: user.id,
            kind: 'file',
            body: caption ?? '',
            metadata: {
              filename: attachment.filename,
              mime: attachment.mime,
              size: attachment.bytes.length,
            },
            replyToMessageId,
          });
          if (!createdMessageId) return undefined;
          await client.query(
            `INSERT INTO message_files(message_id,filename,mime,size,data)
           VALUES($1,$2,$3,$4,$5)`,
            [
              createdMessageId,
              attachment.filename,
              attachment.mime,
              attachment.bytes.length,
              attachment.bytes,
            ],
          );
          return createdMessageId;
        });
        if (!messageId) return reply.code(404).send({ code: 'REPLY_MESSAGE_NOT_FOUND' });
        const created = await loadRealtimeMessage(messageId);
        if (!created) return reply.code(500).send({ code: 'MESSAGE_CREATE_FAILED' });
        await publishChatEvent(chatId, { type: 'message-created', chatId, message: created });
        return reply.code(201).send({ message: created });
      } finally {
        release();
      }
    },
  );

  app.post(
    '/v1/chats/:chatId/members',
    { config: { rateLimit: { max: 20, timeWindow: '1 hour' } } },
    async (request, reply) => {
      const user = await requireUser(request, reply);
      if (!user) return;
      const { chatId } = chatIdParams.parse(request.params);
      const { username } = z.object({ username: usernameSchema }).parse(request.body);
      if (!(await isChatAdmin(chatId, user.id)))
        return reply.code(403).send({ code: 'NOT_CHAT_ADMIN' });
      if (!(await isGroupChat(chatId))) return reply.code(400).send({ code: 'GROUP_MEMBERS_ONLY' });
      const added = await transaction(async (client) => {
        const target = await client.query<{ id: string; display_name: string }>(
          'SELECT id,display_name FROM users WHERE username=$1 AND deleted_at IS NULL',
          [username],
        );
        const targetUser = target.rows[0];
        if (!targetUser || targetUser.id === user.id) return null;
        const relationship = await client.query(
          `SELECT 1 FROM friendships WHERE user_low_id=LEAST($1::uuid,$2::uuid)
           AND user_high_id=GREATEST($1::uuid,$2::uuid)`,
          [user.id, targetUser.id],
        );
        const blocked = await client.query(
          `SELECT 1 FROM blocks WHERE (blocker_id=$1 AND blocked_id=$2)
           OR (blocker_id=$2 AND blocked_id=$1)`,
          [user.id, targetUser.id],
        );
        if (!relationship.rowCount || blocked.rowCount) return null;
        await client.query(
          `INSERT INTO chat_members(chat_id,user_id,role,added_by) VALUES($1,$2,'member',$3)
           ON CONFLICT(chat_id,user_id) DO UPDATE SET left_at=NULL,joined_at=now(),added_by=$3`,
          [chatId, targetUser.id, user.id],
        );
        const systemMessage = await client.query<ChatMessageRow>(
          `INSERT INTO messages(chat_id,kind,body,metadata,expires_at)
           SELECT $1,'system',$2,$3,CASE WHEN c.retention_hours IS NULL THEN NULL
             ELSE now()+make_interval(hours=>c.retention_hours) END
           FROM chats c WHERE c.id=$1
           RETURNING id,kind,body,metadata,sender_id,created_at,expires_at`,
          [
            chatId,
            `${user.display_name} добавил ${targetUser.display_name}`,
            { addedBy: user.id, userId: targetUser.id },
          ],
        );
        return { targetUser, message: realtimeMessage(systemMessage.rows[0]!) };
      });
      if (!added) return reply.code(403).send({ code: 'FRIEND_REQUIRED' });
      await publishChatEvent(chatId, { type: 'message-created', chatId, message: added.message });
      return reply.code(201).send({ member: added.targetUser });
    },
  );

  app.delete('/v1/chats/:chatId/members/me', async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const { chatId } = chatIdParams.parse(request.params);
    const membership = await db.query<{ role: string; type: string; member_count: number }>(
      `SELECT self.role,c.type,
       (SELECT count(*)::int FROM chat_members m WHERE m.chat_id=c.id AND m.left_at IS NULL) AS member_count
       FROM chats c JOIN chat_members self ON self.chat_id=c.id
       WHERE c.id=$1 AND self.user_id=$2 AND self.left_at IS NULL`,
      [chatId, user.id],
    );
    const row = membership.rows[0];
    if (!row) return reply.code(404).send({ code: 'CHAT_NOT_FOUND' });
    if (row.type === 'direct')
      return reply
        .code(400)
        .send({ code: 'DIRECT_CHAT_CANNOT_BE_LEFT', message: 'Личный чат нельзя покинуть' });
    if (row.role === 'owner' && row.type === 'group' && row.member_count > 1)
      return reply
        .code(409)
        .send({ code: 'OWNER_TRANSFER_REQUIRED', message: 'Сначала передайте права владельца' });
    await db.query(
      'UPDATE chat_members SET left_at=now() WHERE chat_id=$1 AND user_id=$2 AND left_at IS NULL',
      [chatId, user.id],
    );
    return reply.code(204).send();
  });

  app.post(
    '/v1/chats/:chatId/invites',
    { config: { rateLimit: { max: 10, timeWindow: '1 hour' } } },
    async (request, reply) => {
      const user = await requireUser(request, reply);
      if (!user) return;
      const { chatId } = chatIdParams.parse(request.params);
      const input = z
        .object({
          expiresInHours: z.number().int().min(1).max(720).optional(),
          maxUses: z.number().int().min(1).max(1000).optional(),
        })
        .parse(request.body);
      if (!(await isChatAdmin(chatId, user.id)))
        return reply.code(403).send({ code: 'NOT_CHAT_ADMIN' });
      if (!(await isGroupChat(chatId))) return reply.code(400).send({ code: 'GROUP_INVITES_ONLY' });
      const token = randomToken(32);
      const result = await db.query(
        `INSERT INTO chat_invites(chat_id,token_hash,created_by,expires_at,max_uses)
       VALUES($1,$2,$3,CASE WHEN $4::int IS NULL THEN NULL ELSE now()+make_interval(hours=>$4) END,$5)
       RETURNING id,expires_at,max_uses`,
        [chatId, tokenHash(token), user.id, input.expiresInHours ?? null, input.maxUses ?? null],
      );
      return reply.code(201).send({ invite: { ...result.rows[0], token } });
    },
  );

  app.get('/v1/chat-invites/:token/preview', async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const { token } = z.object({ token: z.string().min(32).max(256) }).parse(request.params);
    const result = await db.query<{
      id: string;
      title: string | null;
      member_count: number;
      has_avatar: boolean;
      avatar_updated_at: Date | null;
      avatar_position_x: number;
      avatar_position_y: number;
      avatar_scale: number;
      is_member: boolean;
    }>(
      `SELECT chat.id,chat.title,chat.avatar_data IS NOT NULL AS has_avatar,
       chat.avatar_updated_at,chat.avatar_position_x,chat.avatar_position_y,chat.avatar_scale,
       count(member.user_id)::int AS member_count,
       EXISTS(SELECT 1 FROM chat_members own WHERE own.chat_id=chat.id
         AND own.user_id=$2 AND own.left_at IS NULL) AS is_member
       FROM chat_invites invite JOIN chats chat ON chat.id=invite.chat_id AND chat.type='group'
       JOIN chat_members member ON member.chat_id=chat.id AND member.left_at IS NULL
       WHERE invite.token_hash=$1 AND invite.revoked_at IS NULL
         AND (invite.expires_at IS NULL OR invite.expires_at>now())
         AND (invite.max_uses IS NULL OR invite.use_count<invite.max_uses OR EXISTS(
           SELECT 1 FROM chat_members own WHERE own.chat_id=chat.id
             AND own.user_id=$2 AND own.left_at IS NULL))
       GROUP BY chat.id
       LIMIT 1`,
      [tokenHash(token), user.id],
    );
    const preview = result.rows[0];
    if (!preview)
      return reply.code(404).send({
        code: 'INVALID_INVITE',
        message: 'Ссылка-приглашение недействительна или устарела',
      });
    return {
      chat: {
        id: preview.id,
        title: preview.title || 'Групповой чат',
        memberCount: preview.member_count,
        avatarUrl: preview.has_avatar
          ? publicApiUrl(
              `/v1/chats/${preview.id}/avatar?v=${preview.avatar_updated_at?.getTime() ?? 0}`,
            )
          : null,
        avatarPositionX: preview.avatar_position_x,
        avatarPositionY: preview.avatar_position_y,
        avatarScale: preview.avatar_scale,
        isMember: preview.is_member,
      },
    };
  });

  app.post('/v1/chat-invites/:token/join', async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const { token } = z.object({ token: z.string().min(32).max(256) }).parse(request.params);
    const joined = await transaction(async (client) => {
      const found = await client.query<{
        id: string;
        chat_id: string;
        max_uses: number | null;
        use_count: number;
      }>(
        `SELECT id,chat_id,max_uses,use_count FROM chat_invites WHERE token_hash=$1 AND revoked_at IS NULL
         AND (expires_at IS NULL OR expires_at>now()) FOR UPDATE`,
        [tokenHash(token)],
      );
      const invite = found.rows[0];
      if (!invite) return null;
      const existingMember = await client.query(
        `SELECT 1 FROM chat_members WHERE chat_id=$1 AND user_id=$2 AND left_at IS NULL`,
        [invite.chat_id, user.id],
      );
      if (existingMember.rowCount) return { chatId: invite.chat_id, message: null };
      if (invite.max_uses !== null && invite.use_count >= invite.max_uses) return null;
      const blocked = await client.query(
        `SELECT 1 FROM chat_members m JOIN blocks b ON
         (b.blocker_id=m.user_id AND b.blocked_id=$1) OR (b.blocker_id=$1 AND b.blocked_id=m.user_id)
         WHERE m.chat_id=$2 AND m.left_at IS NULL LIMIT 1`,
        [user.id, invite.chat_id],
      );
      if (blocked.rowCount) return null;
      await client.query(
        `INSERT INTO chat_members(chat_id,user_id,role) VALUES($1,$2,'member')
         ON CONFLICT(chat_id,user_id) DO UPDATE SET left_at=NULL,joined_at=now()`,
        [invite.chat_id, user.id],
      );
      await client.query('UPDATE chat_invites SET use_count=use_count+1 WHERE id=$1', [invite.id]);
      const systemMessage = await client.query<ChatMessageRow>(
        `INSERT INTO messages(chat_id,kind,body,metadata,expires_at)
         SELECT $1,'system',$2,$3,CASE WHEN c.retention_hours IS NULL THEN NULL
           ELSE now()+make_interval(hours=>c.retention_hours) END
         FROM chats c WHERE c.id=$1
         RETURNING id,kind,body,metadata,sender_id,created_at,expires_at`,
        [invite.chat_id, `${user.display_name} присоединился к чату`, { userId: user.id }],
      );
      return { chatId: invite.chat_id, message: realtimeMessage(systemMessage.rows[0]!) };
    });
    if (!joined) return reply.code(400).send({ code: 'INVALID_INVITE' });
    if (joined.message)
      await publishChatEvent(joined.chatId, {
        type: 'message-created',
        chatId: joined.chatId,
        message: joined.message,
      });
    return { chatId: joined.chatId };
  });

  app.delete('/v1/chats/:chatId/invites/:inviteId', async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const { chatId, inviteId } = z.object({ chatId: uuid, inviteId: uuid }).parse(request.params);
    if (!(await isChatAdmin(chatId, user.id)))
      return reply.code(403).send({ code: 'NOT_CHAT_ADMIN' });
    await db.query('UPDATE chat_invites SET revoked_at=now() WHERE id=$1 AND chat_id=$2', [
      inviteId,
      chatId,
    ]);
    return reply.code(204).send();
  });

  app.patch('/v1/chats/:chatId/retention', async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const { chatId } = chatIdParams.parse(request.params);
    const { retentionHours } = z
      .object({
        retentionHours: z.union([z.literal(24), z.literal(168), z.literal(720), z.null()]),
      })
      .parse(request.body);
    if (!(await isChatOwner(chatId, user.id)))
      return reply.code(403).send({ code: 'NOT_CHAT_OWNER' });
    if (await isDirectChat(chatId))
      return reply.code(400).send({ code: 'DIRECT_CHAT_RETENTION_IS_PERMANENT' });

    await transaction(async (client) => {
      await client.query('UPDATE chats SET retention_hours=$2 WHERE id=$1', [
        chatId,
        retentionHours,
      ]);
      await client.query(
        `UPDATE messages SET expires_at=CASE WHEN $2::int IS NULL THEN NULL
           ELSE created_at+make_interval(hours=>$2) END
         WHERE chat_id=$1 AND (expires_at IS NULL OR expires_at>now())`,
        [chatId, retentionHours],
      );
      await client.query(
        `INSERT INTO analytics_daily_metrics(metric_day,retention_changes)
         VALUES(current_date,1)
         ON CONFLICT(metric_day) DO UPDATE SET retention_changes=analytics_daily_metrics.retention_changes+1`,
      );
    });
    await publishChatEvent(chatId, { type: 'retention-changed', chatId, retentionHours });
    return { retentionHours };
  });

  app.delete('/v1/chats/:chatId/messages', async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const { chatId } = chatIdParams.parse(request.params);
    if (!(await isChatOwner(chatId, user.id)))
      return reply.code(403).send({ code: 'NOT_CHAT_OWNER' });
    const deleted = await db.query('DELETE FROM messages WHERE chat_id=$1', [chatId]);
    await publishChatEvent(chatId, { type: 'history-cleared', chatId });
    return { deleted: deleted.rowCount ?? 0 };
  });

  app.post('/v1/chats/:chatId/history-votes', async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const { chatId } = chatIdParams.parse(request.params);
    if (!(await isChatMember(chatId, user.id)))
      return reply.code(403).send({ code: 'NOT_CHAT_MEMBER' });
    return reply.code(410).send({ code: 'RETENTION_SETTINGS_REQUIRED' });
  });

  app.get('/v1/chats/:chatId/active-call', async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const { chatId } = chatIdParams.parse(request.params);
    if (!(await isChatMember(chatId, user.id)) || !(await canInteractInChat(chatId, user.id)))
      return reply.code(403).send({ code: 'NOT_CHAT_MEMBER' });
    await expireAbandonedConversationCalls(chatId);
    const result = await db.query<{ room_id: string }>(
      `SELECT room_id FROM call_sessions WHERE chat_id=$1 AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1`,
      [chatId],
    );
    return { call: result.rows[0] ? await readActiveCall(result.rows[0].room_id) : null };
  });

  app.get('/v1/calls/:roomId/context', async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const { roomId } = callRoomParams.parse(request.params);
    const call = await readActiveCall(roomId);
    if (
      !call ||
      (!call.participants.some((person) => person.userId === user.id) &&
        !(
          call.chatId &&
          (await isChatMember(call.chatId, user.id)) &&
          (await canInteractInChat(call.chatId, user.id))
        ))
    )
      return reply.code(404).send({ code: 'CALL_NOT_AVAILABLE' });
    return { call };
  });

  app.post('/v1/chats/:chatId/calls', async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const { chatId } = chatIdParams.parse(request.params);
    const { roomId } = z.object({ roomId: z.string().min(8).max(32) }).parse(request.body);
    if (!(await isChatMember(chatId, user.id)))
      return reply.code(403).send({ code: 'NOT_CHAT_MEMBER' });
    if (!(await canInteractInChat(chatId, user.id)))
      return reply.code(403).send({ code: 'BLOCKED_RELATIONSHIP' });
    const saved = await db.query('SELECT 1 FROM chats WHERE id=$1 AND is_saved', [chatId]);
    if (saved.rowCount) return reply.code(400).send({ code: 'SAVED_CHAT_CANNOT_CALL' });
    await expireAbandonedConversationCalls(chatId);
    const callMessage = await transaction(async (client) => {
      const scope = await client.query(
        `INSERT INTO call_room_scopes(room_id,is_private,chat_id) VALUES($1,true,$2)
         ON CONFLICT (room_id) DO NOTHING RETURNING room_id`,
        [roomId, chatId],
      );
      if (!scope.rowCount) return null;
      const inserted = await client.query<ChatMessageRow>(
        `INSERT INTO messages(chat_id,sender_id,kind,body,metadata,expires_at)
         SELECT $1,$2,'call',$3,$4,CASE WHEN c.retention_hours IS NULL THEN NULL
           ELSE now()+make_interval(hours=>c.retention_hours) END
         FROM chats c WHERE c.id=$1
         RETURNING id,kind,body,metadata,sender_id,created_at,expires_at`,
        [chatId, user.id, `${user.display_name} начал звонок`, { roomId }],
      );
      return realtimeMessage(inserted.rows[0]!, {
        username: user.username,
        displayName: user.display_name,
        avatarUrl: user.avatar_data
          ? publicApiUrl(`/v1/users/${user.id}/avatar?v=${user.updated_at.getTime()}`)
          : null,
      });
    });
    if (!callMessage)
      return reply.code(409).send({ code: 'ROOM_EXISTS', message: 'Комната уже существует' });
    await publishChatEvent(chatId, { type: 'message-created', chatId, message: callMessage });
    return reply.code(201).send({ call: { roomId } });
  });

  app.post('/v1/calls/:roomId/invitations', async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const { roomId } = callRoomParams.parse(request.params);
    const { userIds } = z.object({ userIds: z.array(uuid).min(1).max(7) }).parse(request.body);
    const requestedUserIds = [...new Set(userIds)].filter((userId) => userId !== user.id);
    if (!requestedUserIds.length) return reply.code(400).send({ code: 'CALL_INVITEES_REQUIRED' });

    const result = await transaction(async (client) => {
      const call = await client.query<{ id: string; chat_id: string | null }>(
        `SELECT session.id,session.chat_id FROM call_sessions session
         WHERE session.room_id=$1 AND session.ended_at IS NULL
           AND EXISTS (
             SELECT 1 FROM call_participants participant
             WHERE participant.call_id=session.id AND participant.user_id=$2
               AND participant.left_at IS NULL
           )
         ORDER BY session.started_at DESC LIMIT 1 FOR UPDATE`,
        [roomId, user.id],
      );
      const callId = call.rows[0]?.id;
      if (!callId) return { status: 'call-not-active' as const, invitations: [] };

      const active = await client.query<{ user_id: string | null; participant_count: number }>(
        `SELECT user_id,count(*) OVER()::int AS participant_count
         FROM (
           SELECT DISTINCT participant.user_id,participant.anonymous_user_id
           FROM call_participants participant
           WHERE participant.call_id=$1 AND participant.left_at IS NULL
         ) active_participants`,
        [callId],
      );
      const activeAccountIds = new Set(
        active.rows.map((participant) => participant.user_id).filter(Boolean),
      );
      const availableSlots = Math.max(
        0,
        ROOM_MAX_PARTICIPANTS - (active.rows[0]?.participant_count ?? 0),
      );
      if (
        requestedUserIds.length > availableSlots ||
        requestedUserIds.some((userId) => activeAccountIds.has(userId))
      )
        return { status: 'room-capacity' as const, invitations: [] };

      const allowed = await client.query<{ id: string }>(
        `SELECT target.id FROM users target
         WHERE target.id=ANY($2::uuid[]) AND target.deleted_at IS NULL
           AND (EXISTS (SELECT 1 FROM friendships friendship WHERE
             (friendship.user_low_id=$1 AND friendship.user_high_id=target.id) OR
             (friendship.user_high_id=$1 AND friendship.user_low_id=target.id))
             OR EXISTS (SELECT 1 FROM chat_members mine JOIN chat_members theirs ON theirs.chat_id=mine.chat_id
               WHERE mine.chat_id=$3 AND mine.user_id=$1 AND theirs.user_id=target.id
                 AND mine.left_at IS NULL AND theirs.left_at IS NULL))
           AND NOT EXISTS (
             SELECT 1 FROM blocks
             WHERE (blocker_id=$1 AND blocked_id=target.id)
                OR (blocker_id=target.id AND blocked_id=$1)
           )`,
        [user.id, requestedUserIds, call.rows[0]!.chat_id],
      );
      if (allowed.rowCount !== requestedUserIds.length)
        return { status: 'friends-only' as const, invitations: [] };

      let targetChatId = call.rows[0]!.chat_id;
      let movedFromChatId: string | null = null;
      if (targetChatId) {
        const chat = await client.query<{ type: string }>(
          'SELECT type FROM chats WHERE id=$1 FOR UPDATE',
          [targetChatId],
        );
        const members = await client.query<{ user_id: string }>(
          'SELECT user_id FROM chat_members WHERE chat_id=$1 AND left_at IS NULL',
          [targetChatId],
        );
        const allIds = [
          ...new Set([...members.rows.map((member) => member.user_id), ...requestedUserIds]),
        ];
        if (!members.rows.some((member) => member.user_id === user.id))
          return { status: 'friends-only' as const, invitations: [] };
        const newIds = requestedUserIds.filter(
          (id) => !members.rows.some((member) => member.user_id === id),
        );
        if (newIds.length) {
          const blocked = await client.query(
            'SELECT 1 FROM blocks WHERE blocker_id=ANY($1::uuid[]) AND blocked_id=ANY($1::uuid[]) LIMIT 1',
            [allIds],
          );
          if (blocked.rowCount) return { status: 'friends-only' as const, invitations: [] };
          if (chat.rows[0]?.type === 'direct') {
            const names = await client.query<{ display_name: string }>(
              'SELECT display_name FROM users WHERE id=ANY($1::uuid[]) ORDER BY array_position($1::uuid[],id)',
              [allIds],
            );
            const created = await client.query<{ id: string }>(
              `INSERT INTO chats(type,title,created_by,retention_hours) VALUES('group',$1,$2,720) RETURNING id`,
              [
                names.rows
                  .map((person) => person.display_name)
                  .join(', ')
                  .slice(0, 80),
                user.id,
              ],
            );
            movedFromChatId = targetChatId;
            targetChatId = created.rows[0]!.id;
            for (const id of allIds)
              await client.query(
                'INSERT INTO chat_members(chat_id,user_id,role,added_by) VALUES($1,$2,$3,$4)',
                [targetChatId, id, id === user.id ? 'owner' : 'member', user.id],
              );
            await client.query('UPDATE call_sessions SET chat_id=$1 WHERE id=$2', [
              targetChatId,
              callId,
            ]);
            await client.query(
              'UPDATE call_room_scopes SET chat_id=$1 WHERE room_id=$2 AND is_private',
              [targetChatId, roomId],
            );
            await client.query(
              `UPDATE messages SET metadata=metadata || jsonb_build_object('ended',true,'movedToChatId',$3::text)
              WHERE chat_id=$1 AND kind='call' AND metadata->>'roomId'=$2`,
              [movedFromChatId, roomId, targetChatId],
            );
            await client.query(
              `INSERT INTO messages(chat_id,sender_id,kind,body,metadata)
              VALUES($1,$2,'call',$3,$4)`,
              [targetChatId, user.id, `${user.display_name} начал групповой звонок`, { roomId }],
            );
            await client.query(
              `UPDATE call_invitations SET chat_id=$1 WHERE call_id=$2 AND status='pending'`,
              [targetChatId, callId],
            );
          } else {
            for (const id of newIds)
              await client.query(
                `INSERT INTO chat_members(chat_id,user_id,role,added_by) VALUES($1,$2,'member',$3)
              ON CONFLICT(chat_id,user_id) DO UPDATE SET left_at=NULL,joined_at=now()`,
                [targetChatId, id, user.id],
              );
          }
        }
      }

      const invitations: Array<{
        id: string;
        inviteeId: string;
        expiresAt: Date;
      }> = [];
      for (const inviteeId of requestedUserIds) {
        const chatId = targetChatId ?? (await ensureDirectChat(client, user.id, inviteeId)).id;
        const invitation = await client.query<{ id: string; expires_at: Date }>(
          `INSERT INTO call_invitations(call_id,room_id,inviter_id,invitee_id,chat_id,expires_at)
           VALUES($1,$2,$3,$4,$5,now()+interval '30 seconds')
           ON CONFLICT(room_id,invitee_id) WHERE status='pending'
           DO UPDATE SET inviter_id=EXCLUDED.inviter_id,chat_id=EXCLUDED.chat_id,
             call_id=EXCLUDED.call_id,created_at=now(),expires_at=EXCLUDED.expires_at
           RETURNING id,expires_at`,
          [callId, roomId, user.id, inviteeId, chatId],
        );
        invitations.push({
          id: invitation.rows[0]!.id,
          inviteeId,
          expiresAt: invitation.rows[0]!.expires_at,
        });
      }
      return { status: 'created' as const, invitations, chatId: targetChatId, movedFromChatId };
    });

    if (result.status === 'call-not-active')
      return reply
        .code(409)
        .send({ code: 'CALL_NOT_ACTIVE', message: 'Звонок уже завершён или недоступен' });
    if (result.status === 'room-capacity')
      return reply
        .code(409)
        .send({ code: 'ROOM_CAPACITY_EXCEEDED', message: 'В звонке недостаточно свободных мест' });
    if (result.status === 'friends-only')
      return reply
        .code(403)
        .send({ code: 'FRIENDS_ONLY', message: 'В звонок можно приглашать только друзей' });

    if (result.chatId)
      await publishChatEvent(result.chatId, { type: 'chat-updated', chatId: result.chatId });
    if (result.movedFromChatId) {
      const moved = await db.query<{ id: string; metadata: Record<string, unknown> }>(
        `SELECT id,metadata FROM messages WHERE chat_id=$1 AND kind='call' AND metadata->>'roomId'=$2`,
        [result.movedFromChatId, roomId],
      );
      for (const message of moved.rows)
        await publishChatEvent(result.movedFromChatId, {
          type: 'message-updated',
          chatId: result.movedFromChatId,
          messageId: message.id,
          metadata: message.metadata,
        });
    }

    const avatarUrl = user.avatar_data
      ? publicApiUrl(`/v1/users/${user.id}/avatar?v=${user.updated_at.getTime()}`)
      : null;
    for (const invitation of result.invitations) {
      chatRealtimeHub.publish([invitation.inviteeId], {
        type: 'incoming-call',
        invitationId: invitation.id,
        roomId,
        inviter: { id: user.id, displayName: user.display_name, avatarUrl },
        expiresAt: invitation.expiresAt.toISOString(),
      });
      void deliverAppleIncomingCall(invitation.id).catch(() =>
        app.log.warn('Apple incoming-call delivery failed'),
      );
      void sendIncomingCallPush({
        inviteeId: invitation.inviteeId,
        invitationId: invitation.id,
        inviterName: user.display_name,
        roomId,
        expiresAt: invitation.expiresAt,
      });
    }
    return reply.code(201).send({
      chatId: result.chatId,
      invitations: result.invitations.map((invitation) => ({
        id: invitation.id,
        userId: invitation.inviteeId,
        expiresAt: invitation.expiresAt.toISOString(),
      })),
      timeoutSeconds: CALL_INVITATION_TTL_MS / 1_000,
    });
  });

  app.get('/v1/me/call-invitations', async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    reply.header('Cache-Control', 'private, no-store');
    return { invitations: await readPendingCallInvitations(user.id) };
  });

  app.get('/v1/call-invitations/:invitationId', async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const { invitationId } = callInvitationParams.parse(request.params);
    await resolveUnavailableCallInvitations({ invitationId, inviteeId: user.id });
    const result = await db.query<{
      id: string;
      room_id: string;
      chat_id: string;
      invitee_id: string;
      inviter_id: string;
      display_name: string;
      has_avatar: boolean;
      expires_at: Date;
      status: 'pending' | 'accepted' | 'declined' | 'missed';
    }>(
      `SELECT invitation.id,invitation.room_id,invitation.chat_id,invitation.invitee_id,
         invitation.inviter_id,caller.display_name,caller.avatar_data IS NOT NULL AS has_avatar,
         invitation.expires_at,CASE WHEN invitation.status='pending' AND NOT (${liveInvitationSql})
           THEN 'missed' ELSE invitation.status END AS status
       FROM call_invitations invitation JOIN users caller ON caller.id=invitation.inviter_id
       WHERE invitation.id=$1 AND invitation.invitee_id=$2`,
      [invitationId, user.id],
    );
    const invitation = result.rows[0];
    if (!invitation) return reply.code(404).send({ code: 'CALL_INVITATION_NOT_FOUND' });
    reply.header('Cache-Control', 'private, no-store');
    return {
      invitation: {
        id: invitation.id,
        callUUID: invitation.id,
        recipientId: invitation.invitee_id,
        roomId: invitation.room_id,
        chatId: invitation.chat_id,
        status: invitation.status,
        expiresAt: invitation.expires_at.toISOString(),
        inviter: {
          id: invitation.inviter_id,
          displayName: invitation.display_name,
          avatarUrl: invitation.has_avatar
            ? publicApiUrl(`/v1/users/${invitation.inviter_id}/avatar`)
            : null,
        },
      },
    };
  });

  app.post('/v1/call-invitations/:invitationId/respond', async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const { invitationId } = callInvitationParams.parse(request.params);
    const { action } = z.object({ action: z.enum(['accept', 'decline']) }).parse(request.body);
    const status = action === 'accept' ? 'accepted' : 'declined';
    const invitation = await transaction(async (client) => {
      // The internal join/start path takes the same call row lock before writing
      // participants. Re-read on the following statement after waiting, so a
      // completed join cannot be cancelled by a stale connecting-screen action.
      await client.query(
        `SELECT call.id FROM call_sessions call
         JOIN call_invitations invitation ON invitation.call_id=call.id
         WHERE invitation.id=$1 AND invitation.invitee_id=$2 FOR UPDATE OF call`,
        [invitationId, user.id],
      );
      return client.query<{
        room_id: string;
        chat_id: string | null;
        inviter_id: string;
        invitee_id: string;
      }>(
        `UPDATE call_invitations invitation SET status=$1,responded_at=now(),
           accepted_session_id=CASE WHEN $1='accepted' THEN $4::uuid ELSE accepted_session_id END
         WHERE invitation.id=$2 AND invitation.invitee_id=$3 AND (
           (invitation.status='pending' AND (${liveInvitationSql}))
           OR ($1='declined' AND invitation.status='accepted' AND invitation.accepted_session_id=$4::uuid
             AND NOT EXISTS (
               SELECT 1 FROM call_participants participant
               WHERE participant.call_id=invitation.call_id AND participant.user_id=invitation.invitee_id
                 AND participant.left_at IS NULL
             ))
         )
         RETURNING invitation.room_id,invitation.chat_id,invitation.inviter_id,invitation.invitee_id`,
        [status, invitationId, user.id, user.sessionId],
      );
    });
    if (!invitation.rows[0])
      return reply
        .code(409)
        .send({ code: 'CALL_INVITATION_EXPIRED', message: 'Приглашение уже недоступно' });
    chatRealtimeHub.publish([user.id], {
      type: 'call-invitation-resolved',
      invitationId,
      status,
    });
    chatRealtimeHub.publish([invitation.rows[0].inviter_id], {
      type: 'call-invitation-resolved',
      invitationId,
      status,
      roomId: invitation.rows[0].room_id,
      inviteeId: invitation.rows[0].invitee_id,
    });
    return {
      invitation: {
        id: invitationId,
        status,
        roomId: invitation.rows[0].room_id,
        chatId: invitation.rows[0].chat_id ?? undefined,
      },
    };
  });

  app.get('/v1/room-invites/:roomId/preview', async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const { roomId } = z
      .object({ roomId: z.string().regex(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{12}$/) })
      .parse(request.params);
    let access = await readCallRoomAccess(db, roomId, user.id);
    if (!access) {
      await ensureCallRoomScope(db, roomId, false);
      access = await readCallRoomAccess(db, roomId, user.id);
    }
    if (access?.allowed === false) return reply.code(404).send({ code: 'CALL_NOT_AVAILABLE' });
    const result = await db.query<{
      started_at: Date;
      ended_at: Date | null;
      participant_count: number;
    }>(
      `SELECT session.started_at,session.ended_at,
       (SELECT count(*)::int FROM call_participants participant
        WHERE participant.call_id=session.id AND participant.left_at IS NULL) AS participant_count
       FROM call_sessions session
       WHERE session.room_id=$1
       ORDER BY session.started_at DESC
       LIMIT 1`,
      [roomId],
    );
    const session = result.rows[0];
    const active = Boolean(session && !session.ended_at);
    return {
      room: {
        roomId,
        active,
        startedAt: session?.started_at.toISOString() ?? null,
        participantCount: active ? (session?.participant_count ?? 0) : 0,
      },
    };
  });

  app.get('/v1/history', async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;
    const result = await db.query(
      `SELECT c.id,c.room_id,c.room_name,c.started_at,c.ended_at,
       EXTRACT(EPOCH FROM (COALESCE(c.ended_at,now())-c.started_at))::int AS duration_seconds,
       json_agg(json_build_object('displayName',p.display_name,'userId',p.user_id,
         'avatarUrl',CASE WHEN u.avatar_data IS NOT NULL THEN $2::text || '/v1/users/' || u.id ||
         '/avatar?v=' || (extract(epoch FROM u.updated_at)*1000)::bigint::text ELSE NULL END)) AS participants
       FROM call_sessions c
       JOIN LATERAL (
         SELECT DISTINCT ON (COALESCE(cp.user_id::text,cp.anonymous_user_id::text))
           cp.display_name,cp.user_id,cp.anonymous_user_id,cp.joined_at
         FROM call_participants cp WHERE cp.call_id=c.id
         ORDER BY COALESCE(cp.user_id::text,cp.anonymous_user_id::text),cp.joined_at DESC
       ) p ON true
       LEFT JOIN users u ON u.id=p.user_id
       WHERE EXISTS (
         SELECT 1 FROM call_participants self WHERE self.call_id=c.id AND self.user_id=$1
       )
       GROUP BY c.id
       HAVING COUNT(*) >= 2
       ORDER BY c.started_at DESC LIMIT 100`,
      [user.id, publicApiUrl('').replace(/\/$/, '')],
    );
    return { calls: result.rows };
  });

  // Production can call this periodically; the process also performs best-effort cleanup.
  const cleanup = setInterval(() => {
    void pruneAppleVoipState().catch(() => undefined);
    void db
      .query(
        `WITH expired AS (
           SELECT message.id,message.kind,
                  COALESCE(octet_length(image.data),0)+
                  COALESCE(octet_length(image.thumbnail_data),0) image_bytes
           FROM messages message LEFT JOIN message_images image ON image.message_id=message.id
           WHERE message.expires_at<=now()
         ), deleted AS (
           DELETE FROM messages message USING expired
           WHERE message.id=expired.id
           RETURNING expired.kind,expired.image_bytes
         ), totals AS (
           SELECT count(*) messages_expired,
                  count(*) FILTER(WHERE kind='image') image_messages_expired,
                  COALESCE(sum(image_bytes),0) expired_image_bytes
           FROM deleted
         )
         INSERT INTO analytics_daily_metrics(
           metric_day,messages_expired,image_messages_expired,expired_image_bytes
         ) SELECT current_date,messages_expired,image_messages_expired,expired_image_bytes FROM totals
         ON CONFLICT(metric_day) DO UPDATE SET
           messages_expired=analytics_daily_metrics.messages_expired+EXCLUDED.messages_expired,
           image_messages_expired=analytics_daily_metrics.image_messages_expired+EXCLUDED.image_messages_expired,
           expired_image_bytes=analytics_daily_metrics.expired_image_bytes+EXCLUDED.expired_image_bytes`,
      )
      .catch(() => undefined);
  }, 15 * 60_000);
  cleanup.unref();
  const callInvitationCleanup = setInterval(
    () => void expirePendingCallInvitations().catch(() => undefined),
    1_000,
  );
  callInvitationCleanup.unref();
  void expirePendingCallInvitations().catch(() => undefined);
}
