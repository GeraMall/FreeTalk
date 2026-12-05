import { createServer, type IncomingMessage } from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import {
  CLIENT_STALE_AFTER_MS,
  MAX_SIGNAL_BYTES,
  RATE_LIMIT_MESSAGES,
  RATE_LIMIT_WINDOW_MS,
} from '@freetalk/config';
import { parseClientMessage, type ServerMessage } from '@freetalk/protocol';
import { WebSocketServer, type WebSocket } from 'ws';
import { RoomError, RoomManager, type PeerConnection } from './room-manager.js';
import { RoomChatFiles } from './room-chat-files.js';
import { getIceConfig } from './turn.js';
import { refreshActivePlusBadges } from './plus-badge-refresh.js';
import {
  assertAuthorizationConfigured,
  authorizeRoom,
  getRegisteredProfile,
  recordCallEvent,
  recordTelemetry,
  type RoomAuthorization,
} from './authorization.js';

assertAuthorizationConfigured();

// Warm the external fallback before anyone joins, without delaying startup or
// room admission when our independent relay is configured.
if (process.env.LOCAL_TURN_URLS) void getIceConfig().catch(() => undefined);

const port = Number(process.env.PORT ?? 8787);
const allowedOrigin = process.env.ALLOWED_ORIGIN ?? '*';
const manager = new RoomManager();
let refreshingBadges = false;
const plusBadgeTimer = setInterval(() => {
  if (refreshingBadges) return;
  refreshingBadges = true;
  void refreshActivePlusBadges(manager)
    .catch(() => console.warn('Plus badge refresh failed; retaining the last known badges'))
    .finally(() => {
      refreshingBadges = false;
    });
}, 60_000).unref();
const roomFiles = new RoomChatFiles(
  (token) => manager.roomChatAccess(token),
  (room) => manager.roomSize(room) > 0,
);
const fileCleanup = setInterval(() => roomFiles.prune(), 30_000);
fileCleanup.unref();
const metadata = new WeakMap<
  WebSocket,
  {
    roomId?: string;
    clientId?: string;
    timestamps: number[];
    clientConnectionId: string;
    serverConnectionId: string;
    guestExpiryTimer?: NodeJS.Timeout;
    authorization?: Extract<RoomAuthorization, { allowed: true }>;
    displayName?: string;
    lastTelemetryAt?: number;
    joining?: boolean;
  }
>();
const upgradeMetadata = new WeakMap<
  IncomingMessage,
  { clientConnectionId: string; serverConnectionId: string }
>();

export const httpServer = createServer(async (request, response) => {
  if (await roomFiles.handle(request, response, allowedOrigin)) return;
  if (request.url === '/internal/active-rooms') {
    const supplied = request.headers['x-freetalk-internal-secret'];
    const expected = process.env.INTERNAL_SIGNALING_SECRET;
    if (
      typeof supplied !== 'string' ||
      !expected ||
      Buffer.byteLength(supplied) !== Buffer.byteLength(expected) ||
      !timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))
    ) {
      response.writeHead(401);
      response.end();
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    const roomIds = manager.activeRoomIds();
    response.end(
      JSON.stringify({
        roomIds,
        roomSizes: Object.fromEntries(roomIds.map((id) => [id, manager.roomSize(id)])),
      }),
    );
    return;
  }
  if (request.url === '/health') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ ok: true, service: 'freetalk-signaling', version: '0.1.22' }));
    return;
  }
  response.writeHead(404, { 'content-type': 'application/json' });
  response.end(JSON.stringify({ error: 'not found' }));
});

const sockets = new WebSocketServer({
  noServer: true,
  maxPayload: MAX_SIGNAL_BYTES,
  perMessageDeflate: false,
});

async function recordCallEventReliably(input: Parameters<typeof recordCallEvent>[0]) {
  let lastError: unknown;
  for (const delay of [0, 300, 1_200]) {
    if (delay) await new Promise<void>((resolve) => setTimeout(resolve, delay));
    try {
      await recordCallEvent(input);
      return;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

httpServer.on('upgrade', (request, socket, head) => {
  const origin = request.headers.origin;
  if (request.url?.split('?')[0] !== '/ws' || (allowedOrigin !== '*' && origin !== allowedOrigin)) {
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  const url = new URL(request.url, 'http://127.0.0.1');
  const requestedConnectionId = url.searchParams.get('cid') ?? '';
  const connectionInfo = {
    clientConnectionId: /^[0-9a-f-]{36}$/i.test(requestedConnectionId)
      ? requestedConnectionId
      : 'missing-or-invalid',
    serverConnectionId: randomUUID(),
  };
  upgradeMetadata.set(request, connectionInfo);
  sockets.handleUpgrade(request, socket, head, (webSocket) =>
    sockets.emit('connection', webSocket, request),
  );
});

sockets.on('headers', (headers, request) => {
  const info = upgradeMetadata.get(request);
  if (!info) return;
  headers.push(`x-freetalk-server-connection-id: ${info.serverConnectionId}`);
  const location = process.env.SIGNALING_LOCATION;
  headers.push(
    `x-freetalk-edge-colo: ${location === 'VPS-MSK' || location === 'VPS-SPB' ? location : 'VPS'}`,
  );
});

sockets.on('connection', (socket, request) => {
  const connectionInfo = upgradeMetadata.get(request) ?? {
    clientConnectionId: 'missing-or-invalid',
    serverConnectionId: randomUUID(),
  };
  metadata.set(socket, { timestamps: [], ...connectionInfo });
  console.info(
    JSON.stringify({
      event: 'socket.accepted',
      timestamp: new Date().toISOString(),
      ...connectionInfo,
    }),
  );
  const connection: PeerConnection = {
    send: (message) => send(socket, message),
    close: (code, reason) => socket.close(code, reason),
  };
  const joinDeadline = setTimeout(() => {
    if (!metadata.get(socket)?.roomId) socket.terminate();
  }, 30_000);
  joinDeadline.unref();

  socket.on('message', async (data, isBinary) => {
    const meta = metadata.get(socket)!;
    const now = Date.now();
    meta.timestamps = meta.timestamps.filter((time) => now - time < RATE_LIMIT_WINDOW_MS);
    if (isBinary || Buffer.byteLength(data.toString(), 'utf8') > MAX_SIGNAL_BYTES)
      return socket.close(1009, 'Сообщение слишком велико');
    if (meta.timestamps.length >= RATE_LIMIT_MESSAGES)
      return send(socket, {
        type: 'error',
        code: 'RATE_LIMITED',
        message: 'Слишком много сообщений',
        fatal: true,
      });
    meta.timestamps.push(now);

    try {
      const message = parseClientMessage(data.toString());
      if (!(message.type === 'activity-action' && message.action.kind === 'tablet-pointer'))
        logSocketEvent(socket, 'message.received', { messageType: message.type });
      if (message.type === 'create-room' || message.type === 'join-room') {
        if (meta.roomId || meta.joining)
          return send(socket, {
            type: 'error',
            code: 'INVALID_MESSAGE',
            message: 'Вы уже находитесь в комнате',
          });
        meta.joining = true;
        try {
          const authorization = await authorizeRoom(
            message.type === 'create-room' ? 'create' : 'join',
            message.roomId,
            message.authToken,
          );
          if (!authorization.allowed)
            return send(socket, {
              type: 'error',
              code:
                authorization.reason === 'REGISTERED_ONLY'
                  ? 'REGISTERED_ONLY'
                  : authorization.reason === 'GUEST_DAILY_LIMIT'
                    ? 'GUEST_DAILY_LIMIT'
                    : authorization.reason === 'RATE_LIMITED'
                      ? 'RATE_LIMITED'
                      : authorization.reason === 'AUTH_UNAVAILABLE'
                        ? 'INTERNAL_ERROR'
                        : 'AUTH_REQUIRED',
              message:
                authorization.reason === 'REGISTERED_ONLY'
                  ? 'Создавать комнаты могут только зарегистрированные пользователи'
                  : authorization.reason === 'GUEST_DAILY_LIMIT'
                    ? 'Лимит гостя: 2 подключения в сутки, до 3 часов каждое'
                    : authorization.reason === 'RATE_LIMITED'
                      ? 'Слишком много входов. Попробуйте позже'
                      : authorization.reason === 'AUTH_UNAVAILABLE'
                        ? 'Сервер авторизации временно недоступен'
                        : 'Требуется авторизация',
              fatal: true,
            });
          const authorizedName = authorization.displayName ?? message.name;
          const authorizedAvatar =
            authorization.kind === 'registered'
              ? authorization.avatar
              : authorization.kind === 'development'
                ? message.avatar
                : undefined;
          const roomAuthority =
            'callScope' in authorization && authorization.callScope === 'direct'
              ? ({ scope: 'direct' } as const)
              : 'callScope' in authorization && authorization.callScope === 'group'
                ? ({
                    scope: 'group',
                    groupOwnerAccountId:
                      'groupOwnerId' in authorization ? authorization.groupOwnerId : undefined,
                  } as const)
                : ({ scope: 'standalone' } as const);
          let iceConfig: Extract<ServerMessage, { type: 'ice-config' }>;
          try {
            iceConfig = await getIceConfig();
          } catch {
            iceConfig = {
              type: 'ice-config',
              iceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }],
            };
          }
          // The socket may have closed during either network request. Never add
          // a dead connection to a room after its close handler has already run.
          if (socket.readyState !== socket.OPEN) return;
          send(socket, iceConfig);
          connection.canUseActivity =
            authorization.kind === 'registered' || authorization.kind === 'development';
          connection.activityVersion = message.activityVersion;
          connection.pokerSeats = message.pokerSeats;
          connection.tabletVersion = message.tabletVersion;
          connection.pokerFlow = message.pokerFlow;
          connection.propertyRules = message.propertyRules;
          connection.propertyRoll = message.propertyRoll;
          connection.hasPlus = 'hasPlus' in authorization && authorization.hasPlus === true;
          connection.planLimits =
            'planLimits' in authorization ? authorization.planLimits : undefined;
          connection.isAdult =
            authorization.kind === 'development' ||
            ('isAdult' in authorization && authorization.isAdult === true);
          if (message.type === 'create-room')
            manager.create(
              message.roomId,
              message.clientId,
              message.sessionId,
              authorizedName,
              connection,
              authorizedAvatar,
              'userId' in authorization ? authorization.userId : undefined,
              roomAuthority,
              message.cardStyle ?? 'avatar-glass',
              message.cardDecoration ?? 'none',
            );
          else
            manager.join(
              message.roomId,
              message.clientId,
              message.sessionId,
              authorizedName,
              connection,
              authorizedAvatar,
              'userId' in authorization ? authorization.userId : undefined,
              roomAuthority,
              message.cardStyle ?? 'avatar-glass',
              message.cardDecoration ?? 'none',
            );
          meta.roomId = message.roomId;
          clearTimeout(joinDeadline);
          meta.clientId = message.clientId;
          meta.authorization = authorization;
          meta.displayName = authorizedName;
          void recordCallEventReliably({
            event: message.type === 'create-room' ? 'start' : 'join',
            roomId: message.roomId,
            displayName: authorizedName,
            userId: 'userId' in authorization ? authorization.userId : undefined,
            anonymousUserId:
              'anonymousUserId' in authorization ? authorization.anonymousUserId : undefined,
          }).catch((error) => logSocketEvent(socket, 'call-event.error', { error: String(error) }));
          if (authorization.kind === 'guest' && authorization.disconnectAt) {
            const delay = Math.max(0, new Date(authorization.disconnectAt).getTime() - Date.now());
            meta.guestExpiryTimer = setTimeout(() => {
              send(socket, {
                type: 'error',
                code: 'GUEST_SESSION_EXPIRED',
                message:
                  'Гостевая сессия завершена. Зарегистрируйтесь, чтобы общаться без ограничений.',
                fatal: true,
              });
              socket.close(4003, 'Guest session expired');
            }, delay);
            meta.guestExpiryTimer.unref();
          }
          if (message.type === 'create-room')
            send(socket, { type: 'room-created', roomId: message.roomId });
          send(socket, iceConfig);
          return;
        } finally {
          meta.joining = false;
        }
      }
      // Heartbeats can arrive while authorization/ICE configuration is still pending.
      // Answer them without pretending the user attempted a room action.
      if (message.type === 'ping') {
        // A connected voice room can legitimately have no SDP/ICE traffic for hours.
        // Heartbeats are therefore the authoritative liveness signal for RoomManager.
        // Without this touch, removeStale evicts healthy participants after 45 seconds.
        if (meta.roomId && meta.clientId) manager.touch(meta.roomId, meta.clientId);
        send(socket, { type: 'pong', timestamp: message.timestamp });
        return;
      }
      if (!meta.roomId || !meta.clientId)
        return send(socket, {
          type: 'error',
          code: 'NOT_JOINED',
          message: 'Сначала войдите в комнату',
        });
      manager.touch(meta.roomId, meta.clientId);
      switch (message.type) {
        case 'leave-room':
          leaveRoom(meta, connection);
          socket.close(1000, 'Выход');
          break;
        case 'mute-changed':
          manager.setMuted(meta.roomId, meta.clientId, message.muted, message.deafened);
          break;
        case 'update-profile': {
          if (meta.authorization?.kind === 'guest') {
            send(socket, {
              type: 'error',
              code: 'REGISTERED_ONLY',
              message: 'Профиль доступен после регистрации',
            });
            break;
          }
          const registeredProfile =
            meta.authorization && 'userId' in meta.authorization && meta.authorization.userId
              ? await getRegisteredProfile(meta.authorization.userId)
              : null;
          if (registeredProfile) connection.isAdult = registeredProfile.isAdult === true;
          if (
            registeredProfile &&
            meta.authorization &&
            'userId' in meta.authorization &&
            meta.authorization.userId
          )
            manager.refreshPlusBadges(
              new Map([[meta.authorization.userId, registeredProfile.hasPlus === true]]),
            );
          const result = manager.updateProfile(
            meta.roomId,
            meta.clientId,
            registeredProfile?.displayName ?? message.name,
            registeredProfile?.avatar ??
              (meta.authorization?.kind === 'development' ? message.avatar : undefined),
          );
          if (registeredProfile)
            manager.refreshPokerAccess(
              meta.roomId,
              meta.clientId,
              registeredProfile.isAdult === true,
            );
          if (result === 'RATE_LIMITED')
            send(socket, {
              type: 'error',
              code: 'PROFILE_RATE_LIMITED',
              message: 'Профиль можно изменить не более пяти раз за пять часов',
            });
          break;
        }
        case 'update-card-appearance':
          manager.updateCardAppearance(
            meta.roomId,
            meta.clientId,
            message.cardStyle,
            message.cardDecoration,
          );
          break;
        case 'activity-action': {
          if (
            connection.tabletVersion === 3 &&
            message.action.kind === 'game-access' &&
            Date.now() - (connection.lastAgeCheckAt ?? 0) > 5000 &&
            meta.authorization &&
            'userId' in meta.authorization &&
            meta.authorization.userId
          ) {
            connection.lastAgeCheckAt = Date.now();
            const profile = await getRegisteredProfile(meta.authorization.userId);
            connection.isAdult = profile?.isAdult === true;
          }
          manager.updateActivity(meta.roomId, meta.clientId, message.revision, message.action);
          break;
        }
        case 'reaction':
          manager.react(meta.roomId, meta.clientId, message.id, message.reaction);
          break;
        case 'room-chat-message':
          {
            const attachment = message.attachmentId
              ? roomFiles.attachment(message.attachmentId, meta.roomId, meta.clientId)
              : undefined;
            if (message.attachmentId && !attachment) break;
            manager.chat(
              meta.roomId,
              meta.clientId,
              message.id,
              message.text,
              Date.now(),
              attachment,
              message.replyTo,
            );
          }
          break;
        case 'room-chat-action':
          manager.chatAction(meta.roomId, meta.clientId, message.action);
          break;
        case 'recording-started': {
          const result = manager.recordingStarted(meta.roomId, meta.clientId);
          if (result !== 'OK')
            send(socket, {
              type: 'error',
              code: result,
              message:
                result === 'NOT_OWNER'
                  ? 'Только создатель комнаты может начать запись'
                  : 'Комната уже недоступна',
            });
          break;
        }
        case 'moderation-mute': {
          const result = manager.moderationMute(
            meta.roomId,
            meta.clientId,
            message.targetParticipantId,
          );
          if (result !== 'OK')
            send(socket, {
              type: 'error',
              code: result,
              message:
                result === 'NOT_OWNER'
                  ? 'Только создатель комнаты может выключать микрофоны участников'
                  : 'Участник уже отключился',
            });
          break;
        }
        case 'telemetry-report':
          if (meta.lastTelemetryAt && now - meta.lastTelemetryAt < 5_000) break;
          meta.lastTelemetryAt = now;
          message.report.connections = message.report.connections.filter((connection) =>
            manager.hasParticipant(meta.roomId!, connection.peerId),
          );
          void recordTelemetry({
            roomId: meta.roomId,
            reporterClientId: meta.clientId,
            userId:
              meta.authorization && 'userId' in meta.authorization
                ? meta.authorization.userId
                : undefined,
            anonymousUserId:
              meta.authorization && 'anonymousUserId' in meta.authorization
                ? meta.authorization.anonymousUserId
                : undefined,
            report: message.report,
          }).catch((error) => logSocketEvent(socket, 'telemetry.error', { error: String(error) }));
          break;
        case 'offer':
        case 'answer':
        case 'ice-candidate': {
          const payload =
            message.type === 'ice-candidate'
              ? ({ type: message.type, from: meta.clientId, candidate: message.candidate } as const)
              : ({
                  type: message.type,
                  from: meta.clientId,
                  description: message.description,
                } as const);
          if (!manager.relay(meta.roomId, meta.clientId, message.to, payload))
            send(socket, {
              type: 'error',
              code: 'TARGET_NOT_FOUND',
              message: 'Участник уже отключился',
            });
          break;
        }
      }
    } catch (error) {
      if (error instanceof RoomError)
        send(socket, { type: 'error', code: error.code, message: error.message, fatal: true });
      else
        send(socket, { type: 'error', code: 'INVALID_MESSAGE', message: 'Некорректное сообщение' });
    }
  });

  socket.on('close', (code, reason) => {
    clearTimeout(joinDeadline);
    const meta = metadata.get(socket);
    if (meta?.guestExpiryTimer) clearTimeout(meta.guestExpiryTimer);
    console.info(
      JSON.stringify({
        event: 'socket.closed',
        timestamp: new Date().toISOString(),
        clientConnectionId: meta?.clientConnectionId ?? null,
        serverConnectionId: meta?.serverConnectionId ?? null,
        code,
        reason: reason.toString(),
      }),
    );
    if (meta?.roomId && meta.clientId && code === 1000) {
      leaveRoom(meta, connection, 'Выход');
    } else if (meta?.roomId && meta.clientId) {
      // A short grace period lets the same authenticated in-memory session replace
      // this connection. RoomManager ignores this delayed leave after replacement.
      setTimeout(() => leaveRoom(meta, connection, 'Соединение потеряно'), 12_000).unref();
    }
  });

  socket.on('error', (error) => {
    logSocketEvent(socket, 'socket.error', { error: error.message });
  });
});

function leaveRoom(
  meta: NonNullable<ReturnType<typeof metadata.get>>,
  connection: PeerConnection,
  reason?: string,
) {
  if (!meta.roomId || !meta.clientId) return;
  if (!manager.leave(meta.roomId, meta.clientId, connection, reason)) return;
  void recordCallEventReliably({
    event: 'leave',
    roomId: meta.roomId,
    displayName: meta.displayName,
    userId:
      meta.authorization && 'userId' in meta.authorization ? meta.authorization.userId : undefined,
    anonymousUserId:
      meta.authorization && 'anonymousUserId' in meta.authorization
        ? meta.authorization.anonymousUserId
        : undefined,
  }).catch((error) => logSocketEventForMeta(meta, 'call-event.error', { error: String(error) }));
  if (manager.roomSize(meta.roomId) === 0)
    void recordCallEventReliably({ event: 'end', roomId: meta.roomId }).catch((error) =>
      logSocketEventForMeta(meta, 'call-event.error', { error: String(error) }),
    );
}

function logSocketEventForMeta(
  meta: NonNullable<ReturnType<typeof metadata.get>>,
  event: string,
  details: Record<string, unknown>,
) {
  console.info(
    JSON.stringify({
      event,
      timestamp: new Date().toISOString(),
      clientConnectionId: meta.clientConnectionId,
      serverConnectionId: meta.serverConnectionId,
      ...details,
    }),
  );
}

function send(socket: WebSocket, message: ServerMessage) {
  if (socket.readyState === socket.OPEN) {
    socket.send(JSON.stringify(message));
    if (message.type !== 'activity-pointer')
      logSocketEvent(socket, 'message.sent', { messageType: message.type });
  }
}

function logSocketEvent(socket: WebSocket, event: string, details: Record<string, unknown>) {
  const meta = metadata.get(socket);
  console.info(
    JSON.stringify({
      event,
      timestamp: new Date().toISOString(),
      clientConnectionId: meta?.clientConnectionId ?? null,
      serverConnectionId: meta?.serverConnectionId ?? null,
      ...details,
    }),
  );
}

const staleRoomTimer = setInterval(() => {
  for (const roomId of manager.removeStale(CLIENT_STALE_AFTER_MS)) {
    void recordCallEventReliably({ event: 'end', roomId }).catch((error) =>
      console.error('Failed to end stale call', { roomId, error: String(error) }),
    );
  }
}, 15_000).unref();
httpServer.on('close', () => clearInterval(staleRoomTimer));
httpServer.on('close', () => clearInterval(plusBadgeTimer));
const activityTimer = setInterval(() => manager.tickActivities(), 1000).unref();
httpServer.on('close', () => clearInterval(activityTimer));
httpServer.listen(port, '127.0.0.1', () =>
  console.info(`Trlka signaling: ws://127.0.0.1:${port}/ws`),
);
