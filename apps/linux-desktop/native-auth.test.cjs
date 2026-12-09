const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const {
  API_BASES,
  MAX_BODY,
  createSessionCoordinator,
  createNativeTransport,
  registerNativeAuthHandlers,
} = require('./native-auth.cjs');

const START = 1_800_000_000_000;
const token = (kind, index) => kind.repeat(63) + index;
const iso = (time) => new Date(time).toISOString();
const session = (index, now = START) => ({
  accessToken: token('a', index),
  refreshToken: token('r', index),
  accessExpiresAt: iso(now + 900_000),
  refreshExpiresAt: iso(now + 30 * 86_400_000),
});
const reply = (status, value) => ({ status, body: Buffer.from(JSON.stringify(value)) });
const rejection = (code, retryable) => (error) =>
  error?.code === code && (retryable === undefined || error.retryable === retryable);
function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function fixture({ recovery = true, timeoutMs = 15000 } = {}) {
  const vault = {
    refresh: token('r', 0),
    pending: null,
    clears: 0,
    failRead: false,
    failWrite: false,
    failPending: false,
    failClear: false,
    readRefresh() {
      if (this.failRead) throw Error();
      return this.refresh;
    },
    writeRefresh(value) {
      if (this.failWrite) throw Error();
      this.refresh = value;
    },
    clearRefresh() {
      if (this.failClear) throw Error();
      this.clears++;
      this.refresh = null;
    },
    readPending() {
      return structuredClone(this.pending);
    },
    writePending(value) {
      if (this.failPending) throw Error();
      this.pending = structuredClone(value);
    },
    clearPending() {
      if (this.failPendingClear) throw Error();
      this.pending = null;
    },
  };
  const clock = {
    now: START,
    monotonicNow: 0,
    utc() {
      return this.now;
    },
    monotonic() {
      return this.monotonicNow;
    },
  };
  const server = {
    recovery,
    generation: 0,
    current: vault.refresh,
    lost: false,
    invalid: false,
    capsStatus: null,
    status: null,
    corrupt: false,
    requests: [],
    cached: null,
    hold: null,
    async execute(request) {
      this.requests.push(structuredClone({ ...request, signal: undefined }));
      if (!request.body) {
        if (this.holdCaps) {
          this.holdCaps.arrived.resolve();
          await this.holdCaps.release.promise;
        }
        return this.capsStatus
          ? reply(this.capsStatus, {})
          : this.recovery
            ? reply(200, {
                refreshRecovery: {
                  version: 1,
                  replayWindowSeconds: 600,
                  attemptIdEncoding: 'base64url-32',
                },
              })
            : reply(404, { code: 'NOT_FOUND' });
      }
      if (this.hold) {
        this.hold.arrived.resolve();
        await this.hold.release.promise;
      }
      if (this.status) return reply(this.status, { code: this.statusCode ?? 'INTERNAL_ERROR' });
      const { refreshToken, refreshAttemptId } = request.body;
      if (this.invalid) return reply(401, { code: 'INVALID_SESSION' });
      if (
        this.cached &&
        refreshToken === this.cached.old &&
        refreshAttemptId === this.cached.attempt
      ) {
        return this.cached.reply;
      }
      if (refreshToken !== this.current) return reply(401, { code: 'INVALID_SESSION' });
      this.generation++;
      const next = session(this.generation, clock.now);
      this.current = next.refreshToken;
      const response = this.corrupt ? reply(200, { wrong: true }) : reply(200, { session: next });
      this.cached = refreshAttemptId
        ? { old: refreshToken, attempt: refreshAttemptId, reply: response }
        : null;
      if (this.lost) {
        this.lost = false;
        throw Error('lost response');
      }
      return response;
    },
    posts() {
      return this.requests.filter((request) => request.body);
    },
  };
  const notices = [];
  const create = () =>
    createSessionCoordinator({
      vault,
      clock,
      transport: (request) => server.execute(request),
      timeoutMs,
      onChanged: (notice) => notices.push(notice),
    });
  const coordinator = create();
  const access = (args = {}) =>
    coordinator.invoke('session_native_access', { apiBase: API_BASES[0], ...args });
  return { vault, clock, server, notices, coordinator, create, access };
}

test('two simultaneous restores share one rotation and cache', async () => {
  const f = fixture();
  const state = await f.coordinator.invoke('session_native_state');
  const values = await Promise.all(
    Array.from({ length: 8 }, () => f.access({ expectedEpoch: state.epoch })),
  );
  assert.equal(f.server.posts().length, 1);
  assert.equal(f.server.generation, 1);
  assert(values.every((value) => value.accessToken === values[0].accessToken));
  assert.equal(f.vault.refresh, token('r', 1));
});

test('stale access 401 reuses the newer cached credential', async () => {
  const f = fixture();
  const first = await f.access();
  const next = await f.access({
    expectedEpoch: first.epoch,
    rejectedAccessToken: first.accessToken,
  });
  const stale = await f.access({
    expectedEpoch: first.epoch,
    rejectedAccessToken: first.accessToken,
  });
  assert.equal(next.accessToken, stale.accessToken);
  assert.equal(f.server.posts().length, 2);
});

test('lost committed V1 response recovers identical operation after process restart', async () => {
  const f = fixture();
  f.server.lost = true;
  await assert.rejects(f.access(), rejection('REFRESH_UNCERTAIN', true));
  const pending = structuredClone(f.vault.pending);
  const restarted = f.create();
  const result = await restarted.invoke('session_native_access', { apiBase: API_BASES[0] });
  assert.equal(result.accessToken, token('a', 1));
  assert.equal(f.server.generation, 1);
  assert.equal(f.server.posts().length, 2);
  assert.deepEqual(f.server.posts()[0].body, f.server.posts()[1].body);
  assert.match(pending.operation.attemptId, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(Buffer.from(pending.operation.attemptId, 'base64url').length, 32);
  assert.equal(f.vault.pending, null);
});

test('queued V1 caller can recover the same failed operation without creating another', async () => {
  const f = fixture();
  f.server.lost = true;
  const results = await Promise.allSettled([f.access(), f.access()]);
  assert.equal(results[0].reason.code, 'REFRESH_UNCERTAIN');
  assert.equal(results[1].status, 'fulfilled');
  assert.equal(f.server.generation, 1);
  assert.deepEqual(f.server.posts()[0].body, f.server.posts()[1].body);
});

test('legacy ambiguous POST blocks queued callers, restart, and a later capability upgrade', async () => {
  const f = fixture({ recovery: false });
  f.server.lost = true;
  const results = await Promise.allSettled([f.access(), f.access()]);
  assert(results.every((result) => rejection('REFRESH_UNCERTAIN', false)(result.reason)));
  assert.equal(f.vault.pending.operation.kind, 'legacyNonReplayable');
  f.server.recovery = true;
  f.clock.now += 1_000_000;
  await assert.rejects(
    f.create().invoke('session_native_access', { apiBase: API_BASES[1] }),
    rejection('REFRESH_UNCERTAIN', false),
  );
  assert.equal(f.server.requests.length, 2); // One capability read, one POST, nothing else.
  assert.equal(f.vault.clears, 0);
});

test('successful legacy rotation replaces original credential and removes marker', async () => {
  const f = fixture({ recovery: false });
  await f.access();
  assert.equal(f.vault.refresh, token('r', 1));
  assert.equal(f.vault.pending, null);
  assert.equal(f.server.posts()[0].body.refreshAttemptId, undefined);
});

test('same pending operation may recover only on another exact trusted V1 HA base', async () => {
  const f = fixture();
  f.server.lost = true;
  await assert.rejects(f.access(), rejection('REFRESH_UNCERTAIN'));
  await f.access({ apiBase: API_BASES[1] });
  assert.equal(f.server.generation, 1);
  assert.equal(f.server.posts()[1].apiBase, API_BASES[1]);
  assert.deepEqual(f.server.posts()[0].body, f.server.posts()[1].body);
});

test('a rolled-back legacy node never receives a pending V1 POST', async () => {
  const f = fixture();
  f.server.lost = true;
  await assert.rejects(f.access(), rejection('REFRESH_UNCERTAIN'));
  f.server.recovery = false;
  await assert.rejects(f.access({ apiBase: API_BASES[1] }), rejection('REFRESH_UNCERTAIN', true));
  assert.equal(f.server.posts().length, 1);
  assert.equal(f.vault.clears, 0);
});

for (const delta of [600_000, 600_001, -1]) {
  test(`recovery deadline is absolute and rejects unsafe age ${delta}`, async () => {
    const f = fixture();
    f.server.lost = true;
    await assert.rejects(f.access(), rejection('REFRESH_UNCERTAIN'));
    const pending = structuredClone(f.vault.pending);
    f.clock.now += delta;
    await assert.rejects(f.access(), rejection('REFRESH_UNCERTAIN', false));
    assert.equal(f.server.posts().length, 1);
    assert.deepEqual(f.vault.pending, pending);
    assert.equal(f.vault.clears, 0);
  });
}

test('unavailable capability never sends a POST or loses the credential', async () => {
  const f = fixture();
  f.server.capsStatus = 503;
  await assert.rejects(f.access(), rejection('SERVER_UNAVAILABLE', true));
  assert.equal(f.server.posts().length, 0);
  assert.equal(f.vault.pending, null);
  assert.equal(f.vault.refresh, token('r', 0));
});

test('pending writer failure prevents any POST', async () => {
  for (const recovery of [false, true]) {
    const f = fixture({ recovery });
    f.vault.failPending = true;
    await assert.rejects(f.access(), rejection('STORAGE_FAILED'));
    assert.equal(f.server.posts().length, 0);
    assert.equal(f.vault.refresh, token('r', 0));
  }
});

test('new refresh write failure retains recoverable record and cannot publish access', async () => {
  const f = fixture();
  f.vault.failWrite = true;
  await assert.rejects(f.access(), rejection('STORAGE_FAILED', true));
  assert.equal(f.vault.refresh, token('r', 0));
  assert(f.vault.pending);
  f.vault.failWrite = false;
  await f.access();
  assert.equal(f.server.generation, 1);
  assert.equal(f.vault.refresh, token('r', 1));
});

test('pending cleanup failure after success does not replay a stale operation', async () => {
  const f = fixture();
  f.vault.failPendingClear = true;
  const first = await f.access();
  assert.equal(f.vault.pending.refreshToken, token('r', 0));
  await f.access({ rejectedAccessToken: first.accessToken });
  assert.equal(f.server.generation, 2);
  assert.equal(f.server.posts()[1].body.refreshToken, token('r', 1));
});

test('only a current captured INVALID_SESSION 401 clears the vault', async () => {
  for (const [status, code] of [
    [500, 'INTERNAL_ERROR'],
    [403, 'FORBIDDEN'],
    [401, 'OTHER'],
  ]) {
    const f = fixture();
    f.server.status = status;
    f.server.statusCode = code;
    await assert.rejects(f.access(), rejection('REFRESH_UNCERTAIN'));
    assert.equal(f.vault.clears, 0);
  }
  const f = fixture();
  f.server.invalid = true;
  await assert.rejects(f.access(), rejection('UNAUTHORIZED'));
  assert.equal(f.vault.clears, 1);
  assert.equal(f.vault.pending, null);
});

test('a failed vault clear is reported and never claims successful logout', async () => {
  const f = fixture();
  const state = await f.coordinator.invoke('session_native_state');
  f.vault.failClear = true;
  await assert.rejects(
    f.coordinator.invoke('session_native_clear', { expectedEpoch: state.epoch }),
    rejection('STORAGE_FAILED'),
  );
  assert.equal(f.vault.refresh, token('r', 0));
  assert.equal((await f.coordinator.invoke('session_native_state')).hasSession, false);
  await assert.rejects(f.access(), rejection('UNAUTHORIZED'));
});

for (const invalid of [false, true]) {
  test(`late ${invalid ? '401' : 'success'} cannot clear or restore over a new explicit login`, async () => {
    const f = fixture();
    f.server.hold = { arrived: deferred(), release: deferred() };
    const old = await f.coordinator.invoke('session_native_state');
    const pending = f.access({ expectedEpoch: old.epoch });
    await f.server.hold.arrived.promise;
    const intent = await f.coordinator.invoke('session_native_begin_login', {
      expectedEpoch: old.epoch,
    });
    const committed = await f.coordinator.invoke('session_native_commit_login', {
      expectedEpoch: intent.epoch,
      session: session(9),
      userId: 'new-account',
    });
    assert.equal(committed.userId, 'new-account');
    f.server.invalid = invalid;
    f.server.hold.release.resolve();
    await assert.rejects(pending, rejection('SESSION_CHANGED'));
    assert.equal(f.vault.refresh, token('r', 9));
    assert.equal(f.vault.clears, 0);
    await assert.rejects(f.access({ expectedEpoch: old.epoch }), rejection('SESSION_CHANGED'));
    assert.equal((await f.access({ expectedEpoch: committed.epoch })).accessToken, token('a', 9));
  });
}

test('login and logout remain immediate while a refresh request is blocked', async () => {
  const f = fixture();
  f.server.hold = { arrived: deferred(), release: deferred() };
  const old = await f.coordinator.invoke('session_native_state');
  const pending = f.access({ expectedEpoch: old.epoch });
  await f.server.hold.arrived.promise;
  const cleared = await f.coordinator.invoke('session_native_clear', { expectedEpoch: old.epoch });
  assert.equal(cleared.hasSession, false);
  f.server.hold.release.resolve();
  await assert.rejects(pending, rejection('SESSION_CHANGED'));
  assert.equal(f.vault.refresh, null);
});

test('account change during capability fetch prevents the old POST entirely', async () => {
  const f = fixture();
  f.server.holdCaps = { arrived: deferred(), release: deferred() };
  const old = await f.coordinator.invoke('session_native_state');
  const pending = f.access({ expectedEpoch: old.epoch });
  await f.server.holdCaps.arrived.promise;
  await f.coordinator.invoke('session_native_begin_login', { expectedEpoch: old.epoch });
  f.server.holdCaps.release.resolve();
  await assert.rejects(pending, rejection('SESSION_CHANGED'));
  assert.equal(f.server.posts().length, 0);
});

test('external credential change and stale revision cleanup cannot adopt another account', async () => {
  const f = fixture();
  const old = await f.access();
  await f.access({ rejectedAccessToken: old.accessToken });
  await assert.rejects(
    f.coordinator.invoke('session_native_clear', {
      expectedEpoch: old.epoch,
      expectedRevision: old.revision,
    }),
    rejection('SESSION_CHANGED'),
  );
  f.vault.refresh = token('r', 9);
  await assert.rejects(f.access({ expectedEpoch: old.epoch }), rejection('SESSION_CHANGED'));
  assert.equal(f.vault.refresh, token('r', 9));
  assert.equal(f.vault.clears, 0);
});

test('identity binding rejects cross-account reuse and stale revisions', async () => {
  const f = fixture();
  const access = await f.access();
  const args = {
    expectedEpoch: access.epoch,
    expectedRevision: access.revision,
    userId: 'account1',
  };
  await f.coordinator.invoke('session_native_bind_user', args);
  assert.equal((await f.access()).userId, 'account1');
  await assert.rejects(
    f.coordinator.invoke('session_native_bind_user', { ...args, userId: 'account2' }),
    rejection('SESSION_CHANGED'),
  );
});

test('UTC expiry and independent monotonic deadlines both invalidate cached access', async () => {
  for (const mode of ['utc', 'monotonic']) {
    const f = fixture();
    await f.access();
    if (mode === 'utc') f.clock.now += 870_001;
    else f.clock.monotonicNow += 840_001;
    await f.access();
    assert.equal(f.server.posts().length, 2);
  }
});

for (const recovery of [false, true]) {
  test(`deadline preserves durable ${recovery ? 'V1' : 'legacy'} pending and prevents late commit`, async () => {
    const f = fixture({ recovery, timeoutMs: 15 });
    f.server.hold = { arrived: deferred(), release: deferred() };
    const pending = f.access();
    await f.server.hold.arrived.promise;
    await assert.rejects(pending, rejection('REFRESH_UNCERTAIN', recovery));
    assert(f.vault.pending);
    f.server.hold.release.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(f.vault.refresh, token('r', 0));
    if (!recovery) {
      await assert.rejects(
        f.create().invoke('session_native_access', { apiBase: API_BASES[0] }),
        rejection('REFRESH_UNCERTAIN', false),
      );
      assert.equal(f.server.posts().length, 1);
    }
  });
}

test('explicit new login resolves a legacy uncertain marker without clearing the new account', async () => {
  const f = fixture({ recovery: false });
  f.server.lost = true;
  await assert.rejects(f.access(), rejection('REFRESH_UNCERTAIN', false));
  const intent = await f.coordinator.invoke('session_native_begin_login');
  await f.coordinator.invoke('session_native_commit_login', {
    expectedEpoch: intent.epoch,
    session: session(9),
    userId: 'new-account',
  });
  assert.equal(f.vault.pending, null);
  assert.equal((await f.access()).accessToken, token('a', 9));
});

test('invalid arguments and corrupt pending records fail before POST', async () => {
  const f = fixture();
  for (const apiBase of [
    'http://127.0.0.1/api',
    API_BASES[0] + '/',
    API_BASES[0] + '.evil',
    'https://trlka.com/api',
  ]) {
    await assert.rejects(f.access({ apiBase }), rejection('INVALID_ARGUMENT'));
  }
  await assert.rejects(f.coordinator.invoke('__proto__'), rejection('INVALID_ARGUMENT'));
  f.vault.pending = {
    schema: 1,
    refreshToken: f.vault.refresh,
    apiBase: 'https://evil.test',
    createdAtMs: START,
    operation: { kind: 'recoveryV1', attemptId: 'A'.repeat(43), replayWindowSeconds: 600 },
  };
  await assert.rejects(f.access(), rejection('STORAGE_FAILED'));
  assert.equal(f.server.posts().length, 0);
});

test('IPC rejects an untrusted sender before invoking the coordinator and preserves structured errors', async () => {
  const f = fixture();
  const handlers = new Map();
  registerNativeAuthHandlers({
    ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    isTrusted: (event) => event.trusted === true,
    coordinator: f.coordinator,
  });
  const handler = handlers.get('trlka:session-invoke');
  assert.equal(
    (await handler({}, 'session_native_access', { apiBase: API_BASES[0] })).error.code,
    'FORBIDDEN',
  );
  assert.equal(f.server.requests.length, 0);
  const state = await handler({ trusted: true }, 'session_native_state');
  assert.equal(state.ok, true);
  const invalid = await handler({ trusted: true }, 'session_native_clear', {
    expectedEpoch: state.value.epoch + 1,
  });
  assert.deepEqual(invalid, {
    ok: false,
    error: {
      code: 'SESSION_CHANGED',
      message: 'Сеанс изменился.',
      status: 409,
      retryable: false,
    },
  });
});

test('epoch notifications contain metadata only and no credential or identity', async () => {
  const f = fixture();
  const state = await f.coordinator.invoke('session_native_state');
  const intent = await f.coordinator.invoke('session_native_begin_login', {
    expectedEpoch: state.epoch,
  });
  await f.coordinator.invoke('session_native_commit_login', {
    expectedEpoch: intent.epoch,
    session: session(9),
    userId: 'new-account',
  });
  assert(f.notices.length >= 3);
  assert(f.notices.every((notice) => Object.keys(notice).sort().join(',') === 'epoch,revision'));
  assert(!JSON.stringify(f.notices).includes('account'));
});

test('native transport sends once, follows no redirect and bounds response bodies', async () => {
  for (const status of [200, 302]) {
    const requests = [];
    const transport = createNativeTransport({
      request(url, options, callback) {
        requests.push({ url, options });
        const req = new EventEmitter();
        req.destroy = () => {};
        req.end = () =>
          setImmediate(() => {
            const response = new PassThrough();
            response.statusCode = status;
            response.headers = { location: 'https://evil.test/' };
            callback(response);
            response.end('{}');
          });
        return req;
      },
    });
    const result = await transport({
      apiBase: API_BASES[0],
      path: '/v1/auth/refresh',
      body: { refreshToken: token('r', 0) },
    });
    assert.equal(result.status, status);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].options.agent, false);
    assert.equal(requests[0].options.rejectUnauthorized, undefined);
    assert.equal(requests[0].options.headers.Authorization, undefined);
  }
  let calls = 0;
  const bounded = createNativeTransport({
    request(_url, _options, callback) {
      calls++;
      const req = new EventEmitter();
      req.destroy = () => {};
      req.end = () =>
        setImmediate(() => {
          const response = new PassThrough();
          response.statusCode = 200;
          response.headers = {};
          callback(response);
          response.end(Buffer.alloc(MAX_BODY + 1));
        });
      return req;
    },
  });
  await assert.rejects(bounded({ apiBase: API_BASES[0], path: '/v1/auth/session-capabilities' }));
  assert.equal(calls, 1);
  await assert.rejects(
    bounded({ apiBase: 'https://evil.test', path: '/v1/auth/refresh', body: {} }),
  );
  assert.equal(calls, 1);
});
