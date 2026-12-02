// Real PostgreSQL + HTTP API contract test. Never connects to a production DB.
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';

const root = fileURLToPath(new URL('../../', import.meta.url));
const database = new URL(process.env.DATABASE_URL ?? '');
assert(['127.0.0.1', 'localhost'].includes(database.hostname), 'Lab requires a local database');
assert.equal(database.pathname, '/trlka_voip_lab', 'Lab requires a dedicated disposable database');
assert.equal(process.env.NODE_ENV, 'test');
const require = createRequire(new URL('../../apps/api/package.json', import.meta.url));
const { Pool } = require('pg');
const { WebSocket } = createRequire(require.resolve('@fastify/websocket'))('ws');
// Workspace exports point to TS source for Vite/Vitest. The lab starts plain
// Node against compiled API output, so resolve the compiled workspace packages
// as the packaged production API does. Only this disposable CI checkout changes.
const { buildSync } = require('esbuild');
buildSync({
  entryPoints: [fileURLToPath(new URL('../../packages/config/src/index.ts', import.meta.url))],
  outfile: fileURLToPath(new URL('../../packages/config/dist/index.js', import.meta.url)),
  platform: 'node',
  format: 'esm',
  target: 'node22',
});
for (const name of ['config', 'protocol']) {
  const directory = new URL(`../../packages/${name}/`, import.meta.url);
  assert(existsSync(new URL('dist/index.js', directory)), `Build ${name} before the lab`);
  const file = new URL('package.json', directory);
  const packaged = JSON.parse(readFileSync(file));
  assert.equal(packaged.exports, './src/index.ts');
  packaged.exports = './dist/index.js';
  writeFileSync(file, JSON.stringify(packaged, null, 2) + '\n');
}
const pool = new Pool({ connectionString: database.toString() });
const hash = (token) =>
  createHash('sha256').update(process.env.TOKEN_PEPPER).update('\0').update(token).digest();
const output = new URL('../../outputs/apple-voip-lab/', import.meta.url);
mkdirSync(output, { recursive: true });
const checks = [];
const sessions = [];
const users = [];
const sockets = [];
let child;
let deliveryDB;
let log = '';
const base = 'http://127.0.0.1:18791';

async function http(method, path, session, body, expected = 200) {
  const response = await fetch(base + path, {
    method,
    headers: {
      ...(session ? { authorization: `Bearer ${session.token}` } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(8_000),
  });
  const payload = await response.json();
  assert.equal(response.status, expected, `${method} ${path}: ${JSON.stringify(payload)}`);
  return payload;
}

async function session(userID) {
  const token = randomBytes(32).toString('base64url');
  const {
    rows: [created],
  } = await pool.query(
    `INSERT INTO sessions(user_id,access_token_hash,refresh_token_hash,access_expires_at,refresh_expires_at)
     VALUES($1,$2,$3,now()+interval '1 hour',now()+interval '1 day') RETURNING id`,
    [userID, hash(token), hash(randomBytes(48).toString('hex'))],
  );
  const value = { id: created.id, token, userID };
  sessions.push(value);
  return value;
}

async function participantEvent(event, roomId, session, displayName) {
  const response = await fetch(base + '/v1/internal/call-event', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-freetalk-internal-secret': process.env.INTERNAL_SIGNALING_SECRET,
    },
    body: JSON.stringify({ event, roomId, userId: session.userID, displayName }),
    signal: AbortSignal.timeout(8_000),
  });
  assert.equal(response.status, 200, `Internal participant ${event} failed`);
}

async function realtime(session) {
  const socket = new WebSocket(base.replace('http:', 'ws:') + '/v1/chats/realtime');
  sockets.push(socket);
  const messages = [];
  socket.on('message', (data) => messages.push(JSON.parse(data.toString())));
  await once(socket, 'open');
  socket.send(JSON.stringify({ type: 'authenticate', token: session.token }));
  const waitFor = async (predicate) => {
    const until = Date.now() + 5000;
    while (Date.now() < until) {
      const message = messages.find(predicate);
      if (message) return message;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('Expected realtime message was not delivered');
  };
  await waitFor((message) => message.type === 'ready');
  return { socket, messages, waitFor };
}

try {
  assert.equal((await pool.query('SELECT current_database() name')).rows[0].name, 'trlka_voip_lab');
  assert.equal(
    (await pool.query('SELECT count(*)::int n FROM users')).rows[0].n,
    0,
    'Lab must start empty',
  );
  for (const name of ['caller', 'recipient', 'outsider']) {
    const {
      rows: [user],
    } = await pool.query(
      `INSERT INTO users(email,username,display_name,password_hash,email_verified_at,birth_date)
       VALUES($1,$2,$3,'unusable-test-password',now(),'1990-01-01') RETURNING id`,
      [`${name}@example.test`, `voip_${name}`, name],
    );
    users.push(user.id);
  }
  const [caller, recipient, outsider] = await Promise.all(users.map(session));
  const sibling = await session(recipient.userID);
  child = spawn(process.execPath, ['apps/api/dist/server.js'], {
    cwd: root,
    env: { ...process.env, API_HOST: '127.0.0.1', API_PORT: '18791', API_PUBLIC_URL: base },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const capture = (bytes) => {
    log = (log + bytes.toString()).slice(-128_000);
  };
  child.stdout.on('data', capture);
  child.stderr.on('data', capture);
  let ready = false;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`API exited ${child.exitCode}`);
    try {
      if ((await fetch(base + '/health')).ok) {
        ready = true;
        break;
      }
    } catch {
      /* starting */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert(ready, 'API did not become ready');
  const endpoint = '/v1/me/apple-voip-device';
  const tokenA = 'aa'.repeat(32),
    tokenB = 'bb'.repeat(32),
    tokenC = 'cc'.repeat(32);
  await http('PUT', endpoint, undefined, { token: tokenA, environment: 'sandbox' }, 401);
  await http('PUT', endpoint, recipient, { token: 'invalid', environment: 'sandbox' }, 400);
  await http('PUT', endpoint, recipient, { token: tokenA, environment: 'other' }, 400);
  checks.push('Unauthenticated or invalid device registration rejected');

  const registration = await http('PUT', endpoint, recipient, {
    token: tokenA,
    environment: 'sandbox',
  });
  assert.deepEqual(registration, { ok: true, enabled: false });
  const device = async (id) =>
    (await pool.query('SELECT * FROM apple_voip_devices WHERE session_id=$1', [id])).rows[0];
  const original = await device(recipient.id);
  assert.equal(original.token, tokenA);
  await http('PUT', endpoint, recipient, { token: tokenA, environment: 'sandbox' });
  assert.equal((await device(recipient.id)).generation, original.generation);
  await http('PUT', endpoint, recipient, { token: tokenB, environment: 'sandbox' });
  assert.notEqual((await device(recipient.id)).generation, original.generation);
  await http('DELETE', endpoint, recipient, { token: tokenA });
  assert.equal(
    (await device(recipient.id)).token,
    tokenB,
    'Old token invalidation removed the new registration',
  );
  await http('PUT', endpoint, outsider, { token: tokenB, environment: 'sandbox' });
  assert.equal(await device(recipient.id), undefined);
  assert.equal((await device(outsider.id)).token, tokenB);
  await http('PUT', endpoint, sibling, { token: tokenC, environment: 'production' });
  await http('DELETE', endpoint, recipient);
  assert(
    (await device(outsider.id)) && (await device(sibling.id)),
    'DELETE crossed session boundaries',
  );
  await http('DELETE', endpoint, outsider);
  assert.equal(await device(outsider.id), undefined);
  checks.push(
    'Real SQL registration, stable refresh, rotation, token rebinding and session-scoped deletion',
  );

  const {
    rows: [chat],
  } = await pool.query(`INSERT INTO chats(type,created_by) VALUES('direct',$1) RETURNING id`, [
    caller.userID,
  ]);
  await pool.query(`INSERT INTO chat_members(chat_id,user_id) VALUES($1,$2),($1,$3)`, [
    chat.id,
    caller.userID,
    recipient.userID,
  ]);
  const room = 'ABCDEFGHJKLM';
  const {
    rows: [call],
  } = await pool.query(
    `INSERT INTO call_sessions(room_id,chat_id,created_by) VALUES($1,$2,$3) RETURNING id`,
    [room, chat.id, caller.userID],
  );
  await pool.query('INSERT INTO call_participants(call_id,user_id,display_name) VALUES($1,$2,$3)', [
    call.id,
    caller.userID,
    'caller',
  ]);
  await pool.query('INSERT INTO call_room_scopes(room_id,is_private,chat_id) VALUES($1,true,$2)', [
    room,
    chat.id,
  ]);
  const inviteID = randomUUID();
  await pool.query(
    `INSERT INTO call_invitations(id,call_id,room_id,inviter_id,invitee_id,chat_id,expires_at)
     VALUES($1,$2,$3,$4,$5,$6,now()+interval '1 minute')`,
    [inviteID, call.id, room, caller.userID, recipient.userID, chat.id],
  );
  const path = `/v1/call-invitations/${inviteID}`;
  const recoveryPath = '/v1/me/call-invitations';
  await http('GET', recoveryPath, undefined, undefined, 401);
  assert.deepEqual((await http('GET', recoveryPath, outsider)).invitations, []);
  assert.deepEqual((await http('GET', recoveryPath, caller)).invitations, []);
  const recoveryResponse = await fetch(base + recoveryPath, {
    headers: { authorization: `Bearer ${recipient.token}` },
    signal: AbortSignal.timeout(8000),
  });
  assert.equal(recoveryResponse.status, 200);
  assert.equal(recoveryResponse.headers.get('cache-control'), 'private, no-store');
  const recovered = (await recoveryResponse.json()).invitations;
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].invitationId, inviteID);
  assert.equal(recovered[0].type, 'incoming-call');
  assert.equal(recovered[0].roomId, room);
  assert.equal(recovered[0].inviter.id, caller.userID);
  checks.push(
    'Pending recovery snapshot requires authentication, isolates recipients and is private/no-store',
  );

  const firstRealtime = await realtime(recipient);
  await firstRealtime.waitFor(
    (message) => message.type === 'incoming-call' && message.invitationId === inviteID,
  );
  assert.equal(firstRealtime.messages[0].type, 'ready');
  const secondRealtime = await realtime(sibling);
  await secondRealtime.waitFor(
    (message) => message.type === 'incoming-call' && message.invitationId === inviteID,
  );
  assert.equal(
    firstRealtime.messages.filter((message) => message.type === 'incoming-call').length,
    1,
    'A second socket replay broadcast another ring to the original socket',
  );
  firstRealtime.socket.terminate();
  const reconnected = await realtime(recipient);
  await reconnected.waitFor(
    (message) => message.type === 'incoming-call' && message.invitationId === inviteID,
  );
  checks.push(
    'Real authenticated WebSocket replays only after ready, survives reconnect and does not re-ring sibling devices',
  );
  // Execute the actual delivery/claim SQL with a local transport boundary. No APNs
  // credential or external network is used, and a second event cannot ring twice.
  const { deliverAppleIncomingCall, pruneAppleVoipState } =
    await import('../../apps/api/dist/apple-voip.js');
  deliveryDB = (await import('../../apps/api/dist/db.js')).db;
  let delivered = 0;
  const transport = {
    async send(token, environment, call, stillAuthorized) {
      assert.equal(token, tokenC);
      assert.equal(environment, 'production');
      assert.equal(call.callUUID, inviteID);
      assert.equal(call.recipientId, recipient.userID);
      assert.equal(call.type, 'incoming-call');
      assert.equal(await stillAuthorized(), true);
      delivered += 1;
      return { kind: 'sent', status: 200 };
    },
  };
  await deliverAppleIncomingCall(inviteID, transport);
  await deliverAppleIncomingCall(inviteID, transport);
  assert.equal(delivered, 1, 'The same invitation was delivered twice');
  checks.push('Real delivery SQL selects the right account/device and claims a call only once');
  await http('GET', path, outsider, undefined, 404);
  await http('GET', path, caller, undefined, 404);
  const pending = (await http('GET', path, recipient)).invitation;
  assert.equal(pending.status, 'pending');
  assert.equal(pending.callUUID, inviteID);
  assert.equal(pending.recipientId, recipient.userID);
  assert.equal(pending.roomId, room);
  await http('POST', path + '/respond', outsider, { action: 'accept' }, 409);
  await http('POST', path + '/respond', recipient, { action: 'accept' });
  await reconnected.waitFor(
    (message) => message.type === 'call-invitation-resolved' && message.invitationId === inviteID,
  );
  assert.deepEqual((await http('GET', recoveryPath, recipient)).invitations, []);
  const answeredReconnect = await realtime(recipient);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(
    answeredReconnect.messages.some((message) => message.type === 'incoming-call'),
    false,
  );
  checks.push(
    'Accept resolution reaches realtime and an answered call is absent from HTTP/reconnect recovery',
  );
  assert.equal((await http('GET', path, recipient)).invitation.status, 'accepted');
  await http('POST', path + '/respond', sibling, { action: 'accept' }, 409);
  checks.push('Invite status is recipient-only; successful answer is authoritative and single-use');
  await http('POST', path + '/respond', sibling, { action: 'decline' }, 409);
  await http('POST', path + '/respond', recipient, { action: 'decline' });
  assert.equal((await http('GET', path, recipient)).invitation.status, 'declined');
  assert.deepEqual((await http('GET', recoveryPath, recipient)).invitations, []);
  await pool.query(
    "UPDATE call_invitations SET status='pending',accepted_session_id=NULL WHERE id=$1",
    [inviteID],
  );
  await http('POST', path + '/respond', recipient, { action: 'accept' });
  await participantEvent('join', room, recipient, 'recipient');
  await http('POST', path + '/respond', recipient, { action: 'decline' }, 409);
  await participantEvent('leave', room, recipient, 'recipient');
  checks.push(
    'Only the accepting session can cancel before joining; another device or an already joined call is protected',
  );

  await pool.query(
    "UPDATE call_invitations SET status='pending',expires_at=now()-interval '1 second' WHERE id=$1",
    [inviteID],
  );
  assert.equal((await http('GET', path, recipient)).invitation.status, 'missed');
  assert.deepEqual((await http('GET', recoveryPath, recipient)).invitations, []);
  await http('POST', path + '/respond', recipient, { action: 'accept' }, 409);
  await pool.query(
    "UPDATE call_invitations SET status='pending',expires_at=now()+interval '1 minute' WHERE id=$1",
    [inviteID],
  );
  await pool.query('UPDATE call_participants SET left_at=now() WHERE call_id=$1 AND user_id=$2', [
    call.id,
    caller.userID,
  ]);
  assert.equal((await http('GET', path, recipient)).invitation.status, 'missed');
  assert.deepEqual((await http('GET', recoveryPath, recipient)).invitations, []);
  await http('POST', path + '/respond', recipient, { action: 'accept' }, 409);
  await pool.query('UPDATE call_participants SET left_at=NULL WHERE call_id=$1 AND user_id=$2', [
    call.id,
    caller.userID,
  ]);
  await pool.query(
    "UPDATE call_invitations SET status='pending',expires_at=now()+interval '30 seconds' WHERE id=$1",
    [inviteID],
  );
  await pool.query('INSERT INTO blocks(blocker_id,blocked_id) VALUES($1,$2)', [
    recipient.userID,
    caller.userID,
  ]);
  assert.deepEqual((await http('GET', recoveryPath, recipient)).invitations, []);
  await pool.query('DELETE FROM blocks WHERE blocker_id=$1 AND blocked_id=$2', [
    recipient.userID,
    caller.userID,
  ]);
  await pool.query(
    "UPDATE call_invitations SET status='pending',expires_at=now()+interval '30 seconds' WHERE id=$1",
    [inviteID],
  );
  await pool.query('UPDATE chat_members SET left_at=now() WHERE chat_id=$1 AND user_id=$2', [
    chat.id,
    recipient.userID,
  ]);
  assert.deepEqual((await http('GET', recoveryPath, recipient)).invitations, []);
  await pool.query('UPDATE chat_members SET left_at=NULL WHERE chat_id=$1 AND user_id=$2', [
    chat.id,
    recipient.userID,
  ]);
  checks.push(
    'Recovery excludes declined, expired, abandoned, blocked or removed-member invitations using live authority',
  );
  await pool.query(
    "UPDATE call_invitations SET status='pending',expires_at=now()+interval '30 seconds' WHERE id=$1",
    [inviteID],
  );
  await pool.query('UPDATE call_sessions SET ended_at=now() WHERE id=$1', [call.id]);
  assert.equal((await http('GET', path, recipient)).invitation.status, 'missed');
  assert.deepEqual((await http('GET', recoveryPath, recipient)).invitations, []);
  await http('POST', path + '/respond', recipient, { action: 'accept' }, 409);
  checks.push('Expired or ended calls cannot be answered from a delayed notification');

  await pool.query('UPDATE sessions SET revoked_at=now() WHERE id=$1', [recipient.id]);
  await http('PUT', endpoint, recipient, { token: tokenA, environment: 'sandbox' }, 401);
  await http('GET', path, recipient, undefined, 401);
  await http('GET', recoveryPath, recipient, undefined, 401);
  await pool.query('UPDATE sessions SET revoked_at=now() WHERE id=$1', [sibling.id]);
  assert.equal(
    await device(sibling.id),
    undefined,
    'Revoking a session did not remove its push registration',
  );
  checks.push('Revoked account sessions cannot register devices or inspect calls');
  const expiredDevice = await session(recipient.userID);
  await http('PUT', endpoint, expiredDevice, { token: 'dd'.repeat(32), environment: 'sandbox' });
  const staleDevice = await device(expiredDevice.id);
  await pool.query("UPDATE call_invitations SET expires_at=now()-interval '1 second' WHERE id=$1", [
    inviteID,
  ]);
  await pool.query(
    `INSERT INTO apple_voip_deliveries(invitation_id,device_id,generation,created_at)
     VALUES($1,$2,$3,now()-interval '2 days')`,
    [inviteID, staleDevice.id, staleDevice.generation],
  );
  await pool.query("UPDATE sessions SET refresh_expires_at=now()-interval '1 second' WHERE id=$1", [
    expiredDevice.id,
  ]);
  await pruneAppleVoipState();
  assert.equal(await device(expiredDevice.id), undefined);
  assert.equal(
    (await pool.query('SELECT count(*)::int n FROM apple_voip_deliveries')).rows[0].n,
    0,
  );
  checks.push('Expired registrations and old expired delivery claims are pruned by real SQL');
  writeFileSync(
    new URL('report.json', output),
    JSON.stringify({ ok: true, database: 'isolated PostgreSQL16', checks }, null, 2),
  );
  console.log(JSON.stringify({ ok: true, checks }));
} finally {
  writeFileSync(new URL('api.log', output), log);
  for (const socket of sockets) socket.terminate();
  if (child && child.exitCode === null) {
    child.kill('SIGTERM');
    await once(child, 'exit');
  }
  await pool.end();
  await deliveryDB?.end();
}
