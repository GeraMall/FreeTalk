// Main-process session ownership. Credentials and pending operations never appear in events/logs.
const https = require('node:https');
const { randomBytes } = require('node:crypto');
const { performance } = require('node:perf_hooks');

const API_BASES = Object.freeze([
  'https://freetalk.185-225-201-129.sslip.io/api',
  'https://freetalk.191-44-38-60.sslip.io/api',
]);
const MAX_BODY = 64 * 1024;
const ERRORS = Object.freeze({
  SESSION_CHANGED: ['Сеанс изменился.', 409, false],
  STORAGE_FAILED: ['Не удалось сохранить защищённый сеанс.', 503, false],
  SERVER_UNAVAILABLE: ['Сервер временно недоступен.', 503, true],
  REFRESH_UNCERTAIN: ['Не удалось подтвердить восстановление сеанса.', 503, false],
  UNAUTHORIZED: ['Требуется повторный вход.', 401, false],
  INVALID_ARGUMENT: ['Некорректные параметры сеанса.', 400, false],
  FORBIDDEN: ['Недопустимое окно приложения.', 403, false],
});
function authError(code, retryable) {
  const [message, status, retry] = ERRORS[code];
  return { code, message, status, retryable: retryable ?? retry };
}
function validCounter(value) {
  return Number.isSafeInteger(value) && value >= 0;
}
function validToken(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{32,256}$/.test(value);
}
function validAttempt(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(value);
}
function validateUser(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) {
    throw authError('INVALID_ARGUMENT');
  }
}
function parseTime(value) {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)
  ) {
    throw authError('INVALID_ARGUMENT');
  }
  const parsed = Date.parse(value);
  if (!validCounter(parsed)) throw authError('INVALID_ARGUMENT');
  return parsed;
}
function validateTokens(value) {
  if (
    !value ||
    !validToken(value.accessToken) ||
    !validToken(value.refreshToken) ||
    parseTime(value.refreshExpiresAt) < parseTime(value.accessExpiresAt)
  ) {
    throw authError('INVALID_ARGUMENT');
  }
}
function jsonBody(response) {
  if (!response || !Buffer.isBuffer(response.body) || response.body.length > MAX_BODY)
    throw Error();
  return JSON.parse(response.body.toString('utf8'));
}
function recoveryCapability(response) {
  if (response?.status === 404) return null;
  try {
    if (response.status !== 200) throw Error();
    const recovery = jsonBody(response).refreshRecovery;
    if (
      recovery?.version !== 1 ||
      recovery.attemptIdEncoding !== 'base64url-32' ||
      !Number.isInteger(recovery.replayWindowSeconds) ||
      recovery.replayWindowSeconds < 1 ||
      recovery.replayWindowSeconds > 600
    )
      throw Error();
    return recovery.replayWindowSeconds;
  } catch {
    throw authError('SERVER_UNAVAILABLE');
  }
}

// Exactly one request: Node https.request performs no redirect, generic HTTP retry or cache lookup.
function createNativeTransport({ request = https.request } = {}) {
  return ({ apiBase, path, body, signal }) =>
    new Promise((resolve, reject) => {
      if (
        !API_BASES.includes(apiBase) ||
        !['/v1/auth/session-capabilities', '/v1/auth/refresh'].includes(path) ||
        (path.endsWith('session-capabilities') ? body !== undefined : body === undefined)
      ) {
        reject(Error());
        return;
      }
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      if (bytes?.length > MAX_BODY || signal?.aborted) return reject(Error());
      let settled = false;
      let connectTimer;
      const finish = (error, result) => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        clearTimeout(deadline);
        if (error) reject(Error());
        else resolve(result);
      };
      const deadline = setTimeout(() => {
        finish(true);
        req.destroy();
      }, 15_000);
      let req;
      try {
        req = request(
          apiBase + path,
          {
            method: bytes ? 'POST' : 'GET',
            agent: false,
            signal,
            headers: bytes
              ? {
                  'Content-Type': 'application/json',
                  'Content-Length': bytes.length,
                  'Cache-Control': 'no-store',
                }
              : { 'Cache-Control': 'no-store' },
            // No rejectUnauthorized/CA override: use the platform's normal authenticated TLS.
          },
          (response) => {
            if (Number(response.headers['content-length']) > MAX_BODY) {
              finish(true);
              response.destroy();
              return;
            }
            const chunks = [];
            let size = 0;
            response.on('data', (chunk) => {
              size += chunk.length;
              if (size > MAX_BODY) {
                finish(true);
                response.destroy();
                return;
              }
              chunks.push(chunk);
            });
            response.once('end', () =>
              finish(false, { status: response.statusCode, body: Buffer.concat(chunks) }),
            );
            response.once('error', () => finish(true));
            response.once('aborted', () => finish(true));
          },
        );
        req.once('socket', (socket) => {
          connectTimer = setTimeout(() => {
            finish(true);
            req.destroy();
          }, 5_000);
          socket.once('secureConnect', () => clearTimeout(connectTimer));
        });
        req.once('error', () => finish(true));
        req.end(bytes);
      } catch {
        finish(true);
      }
    });
}

function createSessionCoordinator({
  vault,
  transport = createNativeTransport(),
  clock = { utc: Date.now, monotonic: () => performance.now() },
  attemptId = () => randomBytes(32).toString('base64url'),
  timeoutMs = 15_000,
  onChanged = () => {},
}) {
  const state = {
    epoch: 0,
    revision: 0,
    observedRefresh: null,
    cache: null,
    userId: null,
    signedOut: false,
  };
  let refreshGate = Promise.resolve();
  const storage = (operation) => {
    try {
      return operation();
    } catch {
      throw authError('STORAGE_FAILED');
    }
  };
  const ignorePendingClear = () => {
    try {
      vault.clearPending();
    } catch {
      /* Stale records cannot match a different credential. */
    }
  };
  function syncVault() {
    const current = storage(() => vault.readRefresh());
    if (current !== null && !validToken(current)) throw authError('STORAGE_FAILED');
    if (current !== state.observedRefresh) {
      state.observedRefresh = current;
      state.epoch += 1;
      state.revision += 1;
      state.cache = null;
      state.userId = null;
      state.signedOut = false;
    }
    return current;
  }
  const publicState = () => ({
    epoch: state.epoch,
    revision: state.revision,
    hasSession: state.observedRefresh !== null && !state.signedOut,
  });
  function expectedEpoch(value, optional = false) {
    if (optional && value == null) return;
    if (!validCounter(value)) throw authError('INVALID_ARGUMENT');
    if (value !== state.epoch) throw authError('SESSION_CHANGED');
  }
  function cacheSession(session) {
    const snapshot = {
      epoch: state.epoch,
      revision: state.revision,
      userId: state.userId,
      accessToken: session.accessToken,
      accessExpiresAt: session.accessExpiresAt,
      refreshExpiresAt: session.refreshExpiresAt,
    };
    state.cache = {
      snapshot,
      utcDeadline: parseTime(session.accessExpiresAt) - 30_000,
      monotonicDeadline: clock.monotonic() + 14 * 60_000,
    };
    return { ...snapshot };
  }
  function checkCapture(capture) {
    const current = syncVault();
    if (
      state.epoch !== capture.epoch ||
      state.revision !== capture.revision ||
      current !== capture.refresh
    ) {
      throw authError('SESSION_CHANGED');
    }
  }
  function capture(expected, rejected) {
    const current = syncVault();
    expectedEpoch(expected, true);
    if (current === null || state.signedOut) throw authError('UNAUTHORIZED');
    if (
      state.cache &&
      state.cache.utcDeadline > clock.utc() &&
      state.cache.monotonicDeadline > clock.monotonic() &&
      rejected !== state.cache.snapshot.accessToken
    )
      return { cached: { ...state.cache.snapshot } };
    return { epoch: state.epoch, revision: state.revision, refresh: current, userId: state.userId };
  }
  function validatePending(pending) {
    if (
      pending?.schema !== 1 ||
      !validToken(pending.refreshToken) ||
      !API_BASES.includes(pending.apiBase) ||
      !validCounter(pending.createdAtMs)
    )
      throw authError('STORAGE_FAILED');
    const operation = pending.operation;
    if (operation?.kind === 'legacyNonReplayable') return;
    if (
      operation?.kind !== 'recoveryV1' ||
      !validAttempt(operation.attemptId) ||
      !Number.isInteger(operation.replayWindowSeconds) ||
      operation.replayWindowSeconds < 1 ||
      operation.replayWindowSeconds > 600
    )
      throw authError('STORAGE_FAILED');
  }
  async function networkAccess(apiBase, captured, operationState, signal) {
    checkCapture(captured);
    let prior = storage(() => vault.readPending());
    if (prior && prior.refreshToken !== captured.refresh) {
      ignorePendingClear();
      prior = null;
    }
    if (prior) {
      validatePending(prior);
      if (prior.operation.kind === 'legacyNonReplayable')
        throw authError('REFRESH_UNCERTAIN', false);
    }
    let reply;
    try {
      reply = await transport({ apiBase, path: '/v1/auth/session-capabilities', signal });
    } catch {
      throw authError('SERVER_UNAVAILABLE');
    }
    if (signal.aborted) throw authError('SERVER_UNAVAILABLE');
    const window = recoveryCapability(reply);
    checkCapture(captured);
    let pending = prior;
    if (prior) {
      const age = clock.utc() - prior.createdAtMs;
      if (age < 0 || age >= prior.operation.replayWindowSeconds * 1000) {
        throw authError('REFRESH_UNCERTAIN', false);
      }
      if (window === null) throw authError('REFRESH_UNCERTAIN', true);
    } else {
      let operation = { kind: 'legacyNonReplayable' };
      if (window !== null) {
        let secret;
        try {
          secret = attemptId();
        } catch {
          throw authError('STORAGE_FAILED');
        }
        if (!validAttempt(secret)) throw authError('STORAGE_FAILED');
        operation = { kind: 'recoveryV1', attemptId: secret, replayWindowSeconds: window };
      }
      pending = {
        schema: 1,
        refreshToken: captured.refresh,
        apiBase,
        createdAtMs: clock.utc(),
        operation,
      };
      storage(() => vault.writePending(pending)); // Must finish durably before the first POST.
    }
    const replayable = pending.operation.kind === 'recoveryV1';
    operationState.started = true;
    operationState.recoverable = replayable;
    const body = { refreshToken: captured.refresh };
    if (replayable) body.refreshAttemptId = pending.operation.attemptId;
    try {
      reply = await transport({ apiBase, path: '/v1/auth/refresh', body, signal });
    } catch {
      throw authError('REFRESH_UNCERTAIN', replayable);
    }
    if (signal.aborted) throw authError('REFRESH_UNCERTAIN', replayable);
    checkCapture(captured);
    let parsed;
    try {
      parsed = jsonBody(reply);
    } catch {
      throw authError('REFRESH_UNCERTAIN', replayable);
    }
    if (reply.status === 401 && parsed?.code === 'INVALID_SESSION') {
      state.epoch += 1;
      state.cache = null;
      state.userId = null;
      state.signedOut = true;
      storage(() => vault.clearRefresh());
      state.observedRefresh = null;
      state.revision += 1;
      ignorePendingClear();
      throw authError('UNAUTHORIZED');
    }
    if (reply.status !== 200) throw authError('REFRESH_UNCERTAIN', replayable);
    try {
      validateTokens(parsed?.session);
    } catch {
      throw authError('REFRESH_UNCERTAIN', replayable);
    }
    try {
      vault.writeRefresh(parsed.session.refreshToken);
    } catch {
      throw authError('STORAGE_FAILED', replayable);
    }
    state.observedRefresh = parsed.session.refreshToken;
    state.revision += 1;
    state.signedOut = false;
    state.userId = captured.userId;
    ignorePendingClear();
    return cacheSession(parsed.session);
  }
  async function access(args) {
    const { apiBase, expectedEpoch: expected, rejectedAccessToken } = args;
    if (
      !API_BASES.includes(apiBase) ||
      (rejectedAccessToken != null && !validToken(rejectedAccessToken))
    ) {
      throw authError('INVALID_ARGUMENT');
    }
    const work = refreshGate.then(async () => {
      const captured = capture(expected, rejectedAccessToken);
      if (captured.cached) return captured.cached;
      const progress = { started: false, recoverable: false };
      const controller = new AbortController();
      let timer;
      const timedOut = new Promise((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(
            authError(
              progress.started ? 'REFRESH_UNCERTAIN' : 'SERVER_UNAVAILABLE',
              progress.started ? progress.recoverable : true,
            ),
          );
        }, timeoutMs);
      });
      try {
        return await Promise.race([
          networkAccess(apiBase, captured, progress, controller.signal),
          timedOut,
        ]);
      } catch (error) {
        throw { ...error, epoch: captured.epoch, revision: captured.revision };
      } finally {
        clearTimeout(timer);
      }
    });
    refreshGate = work.catch(() => undefined);
    return work;
  }
  function clearOwned(args) {
    syncVault();
    expectedEpoch(args.expectedEpoch);
    if (
      args.expectedRevision != null &&
      (!validCounter(args.expectedRevision) || args.expectedRevision !== state.revision)
    ) {
      throw authError('SESSION_CHANGED');
    }
    state.epoch += 1;
    state.cache = null;
    state.userId = null;
    state.signedOut = true;
    storage(() => vault.clearRefresh());
    state.observedRefresh = null;
    state.revision += 1;
    ignorePendingClear();
    return publicState();
  }
  const commands = {
    session_native_state: () => {
      syncVault();
      return publicState();
    },
    session_native_access: access,
    session_native_begin_login: (args) => {
      syncVault();
      expectedEpoch(args.expectedEpoch, true);
      state.epoch += 1;
      state.cache = null;
      state.userId = null;
      return publicState();
    },
    session_native_commit_login: (args) => {
      validateTokens(args.session);
      validateUser(args.userId);
      syncVault();
      expectedEpoch(args.expectedEpoch);
      storage(() => vault.writeRefresh(args.session.refreshToken));
      state.epoch += 1;
      state.revision += 1;
      state.observedRefresh = args.session.refreshToken;
      state.cache = null;
      state.userId = args.userId;
      state.signedOut = false;
      ignorePendingClear();
      return cacheSession(args.session);
    },
    session_native_bind_user: (args) => {
      validateUser(args.userId);
      syncVault();
      expectedEpoch(args.expectedEpoch);
      if (
        !validCounter(args.expectedRevision) ||
        state.revision !== args.expectedRevision ||
        (state.userId !== null && state.userId !== args.userId)
      )
        throw authError('SESSION_CHANGED');
      state.userId = args.userId;
      if (state.cache) state.cache.snapshot.userId = args.userId;
      return publicState();
    },
    session_native_clear: clearOwned,
  };
  async function notify(operation) {
    const before = state.epoch;
    try {
      return await operation();
    } finally {
      if (state.epoch !== before) {
        try {
          onChanged({ epoch: state.epoch, revision: state.revision });
        } catch {
          /* UI may have closed. */
        }
      }
    }
  }
  return {
    invoke(command, args = {}) {
      if (
        !Object.hasOwn(commands, command) ||
        !args ||
        typeof args !== 'object' ||
        Array.isArray(args)
      ) {
        return Promise.reject(authError('INVALID_ARGUMENT'));
      }
      return notify(() => commands[command](args));
    },
    legacyRead: () => notify(() => syncVault()),
    legacySave: (value) =>
      notify(() => {
        if (!validToken(value)) throw authError('INVALID_ARGUMENT');
        storage(() => vault.writeRefresh(value));
        state.epoch += 1;
        state.revision += 1;
        state.observedRefresh = value;
        state.cache = null;
        state.userId = null;
        state.signedOut = false;
        ignorePendingClear();
      }),
    legacyClear: () =>
      notify(() => {
        syncVault();
        return clearOwned({ expectedEpoch: state.epoch });
      }),
  };
}

function registerNativeAuthHandlers({ ipcMain, isTrusted, coordinator }) {
  ipcMain.handle('trlka:session-invoke', async (event, command, args) => {
    if (!isTrusted(event)) return { ok: false, error: authError('FORBIDDEN') };
    try {
      return { ok: true, value: await coordinator.invoke(command, args) };
    } catch (error) {
      const safe = error && Object.hasOwn(ERRORS, error.code) ? error : authError('STORAGE_FAILED');
      return { ok: false, error: safe };
    }
  });
}

module.exports = {
  API_BASES,
  MAX_BODY,
  authError,
  createNativeTransport,
  createSessionCoordinator,
  registerNativeAuthHandlers,
};
