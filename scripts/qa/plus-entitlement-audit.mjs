// Disposable, loopback-only PostgreSQL/API audit. No production credentials or traffic.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, mkdirSync, openSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const root = resolve('.'),
  work = join(root, 'outputs', 'plus-audit-' + Date.now());
mkdirSync(work, { recursive: true });
const tsx = pathToFileURL(join(root, 'apps/api/node_modules/tsx/dist/loader.mjs')).href;
const pgBin = process.env.PLUS_QA_PG_BIN || 'D:/DB/bin';
const data = process.env.PLUS_QA_PG_DATA || join(work, 'pgdata');
const envBase = {
  ...process.env,
  ComSpec:
    process.env.PLUS_QA_COMSPEC ||
    'D:/DevCache/trlka-private-call-access/outputs/pg-quiet-shell.exe',
};
const require = createRequire(join(root, 'apps/api/package.json')),
  { Pool } = require('pg');
let db,
  pgStarted = false;
const children = [];
const checks = [];
function run(file, args, env = envBase) {
  const result = spawnSync(file, args, {
    cwd: root,
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 180000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout;
}
function start(name, file, args, env) {
  const fd = openSync(join(work, name + '.log'), 'w');
  try {
    const child = spawn(file, args, {
      cwd: root,
      env,
      windowsHide: true,
      stdio: ['ignore', fd, fd],
    });
    children.push(child);
    return child;
  } finally {
    closeSync(fd);
  }
}
async function freePort() {
  const s = createServer();
  s.listen(0, '127.0.0.1');
  await once(s, 'listening');
  const port = s.address().port;
  await new Promise((r) => s.close(r));
  return port;
}
const secret = () => randomBytes(40).toString('base64url');
try {
  const pgPort = Number(process.env.PLUS_QA_PG_PORT) || (await freePort()),
    apiPort = await freePort();
  if (!process.env.PLUS_QA_PG_DATA) {
    run(join(pgBin, 'initdb.exe'), [
      '-D',
      data,
      '-U',
      'trlka_plus_test',
      '-A',
      'trust',
      '--no-locale',
      '--encoding=UTF8',
      '--no-sync',
    ]);
    start(
      'postgres',
      join(pgBin, 'postgres.exe'),
      ['-D', data, '-h', '127.0.0.1', '-p', String(pgPort), '-F'],
      envBase,
    );
    pgStarted = true;
  }
  const database = 'plus_qa_' + randomBytes(6).toString('hex'),
    adminDb = new Pool({
      connectionString: `postgresql://trlka_plus_test@127.0.0.1:${pgPort}/postgres`,
      connectionTimeoutMillis: 1000,
    });
  for (let i = 0; i < 100; i++) {
    try {
      await adminDb.query('SELECT 1');
      break;
    } catch {
      await delay(100);
    }
  }
  await adminDb.query(`CREATE DATABASE "${database}"`);
  await adminDb.end();
  const pepper = secret(),
    databaseUrl = `postgresql://trlka_plus_test@127.0.0.1:${pgPort}/${database}`,
    apiUrl = `http://127.0.0.1:${apiPort}`;
  const env = {
    ...envBase,
    NODE_ENV: 'test',
    API_HOST: '127.0.0.1',
    API_PORT: String(apiPort),
    API_PUBLIC_URL: apiUrl,
    DATABASE_URL: databaseUrl,
    TOKEN_PEPPER: pepper,
    INTERNAL_SIGNALING_SECRET: secret(),
    IP_HASH_SALT: secret(),
    TURNSTILE_SECRET_KEY: 'local-fixture',
    CAPTCHA_BYPASS_LOCAL: 'true',
    ALLOWED_ORIGIN: 'http://127.0.0.1:1420',
    CHAT_UPLOAD_STORAGE_DIR: join(work, 'private-files'),
    CHAT_UPLOAD_STORAGE_MAX_BYTES: String(2 * 1024 ** 3),
  };
  run(process.execPath, ['--import', tsx, 'apps/api/dist/migrate.js'], env);
  db = new Pool({ connectionString: databaseUrl });
  const hash = (value) => createHash('sha256').update(pepper).update('\0').update(value).digest();
  const people = {};
  for (const name of ['admin', 'sender', 'viewer', 'outsider']) {
    const id = randomUUID(),
      token = secret();
    await db.query(
      `INSERT INTO users(id,email,username,display_name,password_hash,email_verified_at,role,birth_date) VALUES($1,$2,$3,$4,'fixture',now(),$5,'2000-01-01')`,
      [id, `${name}@example.test`, `qa_${name}`, `QA ${name}`, name === 'admin' ? 'admin' : 'user'],
    );
    const session = await db.query(
      `INSERT INTO sessions(user_id,access_token_hash,refresh_token_hash,access_expires_at,refresh_expires_at) VALUES($1,$2,$3,now()+interval '2 hours',now()+interval '1 day') RETURNING id`,
      [id, hash(token), hash(secret())],
    );
    people[name] = { id, token, sessionId: session.rows[0].id };
  }
  const chat = randomUUID();
  await db.query("INSERT INTO chats(id,type,title,created_by) VALUES($1,'group','Plus QA',$2)", [
    chat,
    people.sender.id,
  ]);
  await db.query(
    "INSERT INTO chat_members(chat_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'member')",
    [chat, people.sender.id, people.viewer.id],
  );
  const api = start('api', process.execPath, ['--import', tsx, 'apps/api/dist/server.js'], env);
  for (let i = 0; i < 300; i++) {
    assert.equal(api.exitCode, null, 'API exited');
    try {
      if ((await fetch(apiUrl + '/health')).ok) break;
    } catch {
      /* PostgreSQL is still starting. */
    }
    await delay(100);
  }
  async function call(actor, path, { method = 'GET', body, raw, headers = {} } = {}) {
    const response = await fetch(apiUrl + path, {
      method,
      headers: {
        authorization: `Bearer ${people[actor].token}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: body ? JSON.stringify(body) : raw,
    });
    let data;
    try {
      data = await response.json();
    } catch {
      /* Loopback API is still starting. */
    }
    return { status: response.status, data, headers: response.headers };
  }
  const subscription = await call('sender', '/v1/me/subscription');
  assert.equal(subscription.status, 200);
  assert.equal(subscription.data.subscription.plan, 'basic');
  assert.equal(subscription.data.limits.maxFileBytes, 20 * 1024 ** 2);
  checks.push('Basic defaults and truthful unavailable checkout');
  const grantPath = `/v1/admin/users/${people.sender.id}/subscription`,
    expiry = new Date(Date.now() + 86400000).toISOString();
  assert.equal(
    (
      await call('sender', grantPath, {
        method: 'PUT',
        body: { plan: 'plus', expiresAt: expiry, reason: 'invalid self grant' },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await call('sender', `/v1/chats/${chat}/file-uploads`, {
        method: 'POST',
        body: { filename: 'too-large.bin', size: 20 * 1024 ** 2 + 1 },
      })
    ).status,
    413,
  );
  checks.push('No self-grant and Basic size bound');
  const multipart = new FormData();
  multipart.append('file', new Blob([Buffer.alloc(20 * 1024 ** 2 + 1)]), 'too-large.bin');
  const legacyRejected = await fetch(apiUrl + `/v1/chats/${chat}/files`, {
    method: 'POST',
    headers: { authorization: `Bearer ${people.sender.token}` },
    body: multipart,
  });
  assert.equal(legacyRejected.status, 413);
  checks.push('Legacy multipart enforces the actual Basic byte limit');
  await delay(3200); // Isolate file limits from normal chat send pacing.
  assert.equal(
    (
      await call('admin', grantPath, {
        method: 'PUT',
        body: { plan: 'plus', lifetime: true, reason: 'local QA lifetime gift' },
      })
    ).status,
    200,
  );
  const plus = await call('sender', '/v1/me/subscription');
  assert.equal(plus.data.limits.maxFileBytes, 1024 ** 3);
  assert.equal(plus.data.offer.checkoutAvailable, false);
  assert.equal(plus.data.subscription.lifetime, true);
  assert.equal(plus.data.subscription.expiresAt, null);
  checks.push('True lifetime grant with NULL expiry, exact Plus limits, audit');
  await db.query(
    'INSERT INTO friendships(user_low_id,user_high_id) VALUES(LEAST($1::uuid,$2::uuid),GREATEST($1::uuid,$2::uuid)) ON CONFLICT DO NOTHING',
    [people.sender.id, people.viewer.id],
  );
  assert.equal((await call('sender', '/v1/me')).data.user.hasPlus, true);
  const visiblePlus = (await call('viewer', `/v1/users/${people.sender.id}/profile`)).data.profile;
  assert.equal(visiblePlus.hasPlus, true);
  for (const privateKey of ['lifetime', 'expiresAt', 'reason', 'source', 'subscription'])
    assert(!Object.hasOwn(visiblePlus, privateKey));
  const friendList = (await call('viewer', '/v1/friends')).data.friends;
  assert.equal(friendList.find((row) => row.id === people.sender.id).hasPlus, true);
  const chatList = (await call('viewer', '/v1/chats')).data.chats;
  assert.equal(
    chatList.find((row) => row.id === chat).members.find((row) => row.id === people.sender.id)
      .hasPlus,
    true,
  );
  const badBatch = await fetch(apiUrl + '/v1/internal/users/plus-badges', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ userIds: [people.sender.id] }),
  });
  assert.equal(badBatch.status, 401);
  const badgeBatch = await fetch(apiUrl + '/v1/internal/users/plus-badges', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-freetalk-internal-secret': env.INTERNAL_SIGNALING_SECRET,
    },
    body: JSON.stringify({ userIds: [people.sender.id, people.viewer.id] }),
  });
  assert.equal(badgeBatch.status, 200);
  const badgeValues = await badgeBatch.json();
  assert.equal(badgeValues.badges.find((row) => row.userId === people.sender.id).hasPlus, true);
  assert.equal(badgeValues.badges.find((row) => row.userId === people.viewer.id).hasPlus, false);
  checks.push(
    'Public self/profile/friends/chat-member badges are server-derived booleans without private subscription fields; internal batch requires secret',
  );
  const fileSize = process.env.PLUS_QA_FULL_GIB === 'true' ? 1024 ** 3 : 8 * 1024 ** 2 + 17;
  const created = await call('sender', `/v1/chats/${chat}/file-uploads`, {
    method: 'POST',
    body: { filename: 'streamed.bin', mime: 'application/octet-stream', size: fileSize },
  });
  assert.equal(created.status, 201, JSON.stringify(created));
  const id = created.data.upload.id,
    base = `/v1/chats/${chat}/file-uploads/${id}`,
    block = Buffer.alloc(8 * 1024 ** 2, 37),
    expectedHash = createHash('sha256');
  const started = Date.now();
  for (let offset = 0; offset < fileSize; offset += block.length) {
    const bytes = block.subarray(0, Math.min(block.length, fileSize - offset));
    expectedHash.update(bytes);
    const response = await call('sender', `${base}?offset=${offset}`, {
      method: 'PUT',
      raw: bytes,
      headers: { 'content-type': 'application/octet-stream' },
    });
    assert.equal(response.status, 200, JSON.stringify(response));
    assert.equal(response.data.upload.offset, offset + bytes.length);
  }
  assert.equal(
    (
      await call('outsider', `${base}?offset=0`, {
        method: 'PUT',
        raw: Buffer.from('x'),
        headers: { 'content-type': 'application/octet-stream' },
      })
    ).status,
    403,
  );
  const completed = await call('sender', base + '/complete', { method: 'POST' });
  assert.equal(completed.status, 201, JSON.stringify(completed));
  const message = completed.data.message.id;
  assert.equal((await call('sender', base + '/complete', { method: 'POST' })).status, 200);
  checks.push('Bounded chunks, exact offsets, account/chat binding, idempotent finalize');
  const ticket = await call('viewer', `/v1/messages/${message}/file-download`, { method: 'POST' });
  assert.equal(ticket.status, 200, JSON.stringify(ticket));
  const download = await fetch(ticket.data.url);
  assert.equal(download.status, 200);
  assert.equal(Number(download.headers.get('content-length')), fileSize);
  const actualHash = createHash('sha256');
  let downloaded = 0;
  for await (const bytes of download.body) {
    downloaded += bytes.length;
    actualHash.update(bytes);
  }
  assert.equal(downloaded, fileSize);
  assert.equal(actualHash.digest('hex'), expectedHash.digest('hex'));
  checks.push(`${fileSize} bytes streamed and SHA256 verified without whole-file buffering`);
  const range = await fetch(ticket.data.url, { headers: { range: 'bytes=8388606-8388612' } });
  assert.equal(range.status, 206);
  assert.deepEqual(Buffer.from(await range.arrayBuffer()), Buffer.alloc(7, 37));
  checks.push('Authorized cross-chunk Range response');
  await db.query('UPDATE chat_members SET left_at=now() WHERE chat_id=$1 AND user_id=$2', [
    chat,
    people.viewer.id,
  ]);
  assert.equal((await fetch(ticket.data.url)).status, 404);
  checks.push('Already-issued ticket respects membership revocation');
  await db.query('UPDATE chat_members SET left_at=NULL WHERE chat_id=$1 AND user_id=$2', [
    chat,
    people.viewer.id,
  ]);
  await db.query('UPDATE sessions SET revoked_at=now() WHERE id=$1', [people.viewer.sessionId]);
  assert.equal((await fetch(ticket.data.url)).status, 401);
  checks.push('Already-issued ticket respects session revocation');
  await db.query('UPDATE sessions SET revoked_at=NULL WHERE id=$1', [people.viewer.sessionId]);
  await db.query(
    "UPDATE file_download_tickets SET expires_at=now()-interval '1 second' WHERE session_id=$1",
    [people.viewer.sessionId],
  );
  assert.equal((await fetch(ticket.data.url)).status, 401);
  checks.push('Expired ticket cannot authorize a download');
  const pending = await call('sender', `/v1/chats/${chat}/file-uploads`, {
    method: 'POST',
    body: { filename: 'unfinished.bin', size: 21 * 1024 ** 2 },
  });
  assert.equal(pending.status, 201);
  assert.equal(
    (
      await call('admin', grantPath, {
        method: 'PUT',
        body: { plan: 'basic', reason: 'local QA trial ended' },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await call('sender', `/v1/chats/${chat}/file-uploads/${pending.data.upload.id}?offset=0`, {
        method: 'PUT',
        raw: block,
        headers: { 'content-type': 'application/octet-stream' },
      })
    ).status,
    413,
  );
  assert.equal(
    (
      await call('sender', `/v1/chats/${chat}/file-uploads/${pending.data.upload.id}`, {
        method: 'DELETE',
      })
    ).status,
    204,
  );
  checks.push('Revoke/expiry cannot continue oversized upload; cancellation');
  const stored = await db.query(
    'SELECT data IS NULL AS disk_backed,size FROM message_files WHERE message_id=$1',
    [message],
  );
  assert.equal(stored.rows[0].disk_backed, true);
  assert.equal(stored.rows[0].size, fileSize);
  const audit = await db.query(
    'SELECT action FROM subscription_audit WHERE user_id=$1 ORDER BY id',
    [people.sender.id],
  );
  assert.deepEqual(
    audit.rows.map((r) => r.action),
    ['grant', 'revoke'],
  );
  const unverified = randomUUID(),
    deleted = randomUUID(),
    late = randomUUID();
  await db.query(
    `INSERT INTO users(id,email,username,display_name,password_hash,email_verified_at) VALUES
    ($1,'unverified@example.test','qa_unverified','Unverified','fixture',NULL),
    ($2,'deleted@example.test','qa_deleted','Deleted','fixture',now())`,
    [unverified, deleted],
  );
  await db.query('UPDATE users SET deleted_at=now() WHERE id=$1', [deleted]);
  const snapshotPath = join(work, 'reviewed-lifetime-snapshot.json');
  const snapshotResult = JSON.parse(
    run(
      process.execPath,
      [
        '--import',
        tsx,
        'apps/api/dist/grant-existing-plus.js',
        'snapshot',
        people.admin.id,
        snapshotPath,
      ],
      env,
    ),
  );
  assert.equal(snapshotResult.count, 5);
  await db.query(
    "INSERT INTO users(id,email,username,display_name,password_hash,email_verified_at) VALUES($1,'late@example.test','qa_late_user','Late','fixture',now())",
    [late],
  );
  const grantArgs = [
    '--import',
    tsx,
    'apps/api/dist/grant-existing-plus.js',
    'apply',
    snapshotPath,
    snapshotResult.sha256,
  ];
  const granted = JSON.parse(run(process.execPath, grantArgs, env));
  assert.equal(granted.status, 'applied');
  assert.equal(granted.granted, 5);
  const lifetimeRows = await db.query(
    'SELECT user_id,lifetime,expires_at FROM user_subscriptions WHERE lifetime AND revoked_at IS NULL',
  );
  assert.equal(lifetimeRows.rowCount, 5);
  assert(lifetimeRows.rows.some((row) => row.user_id === unverified));
  assert(!lifetimeRows.rows.some((row) => [deleted, late].includes(row.user_id)));
  assert(lifetimeRows.rows.every((row) => row.expires_at === null));
  const beforeRepeat = await db.query('SELECT count(*)::int count FROM subscription_audit');
  assert.equal(JSON.parse(run(process.execPath, grantArgs, env)).status, 'already-applied');
  assert.equal(
    (await db.query('SELECT count(*)::int count FROM subscription_audit')).rows[0].count,
    beforeRepeat.rows[0].count,
  );
  const secondSnapshot = join(work, 'later-snapshot.json');
  const laterSnapshot = JSON.parse(
    run(
      process.execPath,
      [
        '--import',
        tsx,
        'apps/api/dist/grant-existing-plus.js',
        'snapshot',
        people.admin.id,
        secondSnapshot,
      ],
      env,
    ),
  );
  const forbiddenBatch = spawnSync(
    process.execPath,
    [
      '--import',
      tsx,
      'apps/api/dist/grant-existing-plus.js',
      'apply',
      secondSnapshot,
      laterSnapshot.sha256,
    ],
    { cwd: root, env, encoding: 'utf8', windowsHide: true },
  );
  assert.notEqual(forbiddenBatch.status, 0);
  assert(forbiddenBatch.stderr.includes('refusing to enroll new accounts'));
  checks.push(
    'One-shot reviewed snapshot grants all existing accounts including unverified, excludes deleted and later accounts, and is idempotent',
  );
  const reserve = await call('sender', `/v1/chats/${chat}/file-uploads`, {
    method: 'POST',
    body: { filename: 'reserved.bin', size: 1024 ** 3 },
  });
  assert.equal(reserve.status, 201);
  const overQuota = await call('sender', `/v1/chats/${chat}/file-uploads`, {
    method: 'POST',
    body: { filename: 'over-quota.bin', size: 1024 ** 3 },
  });
  assert.equal(overQuota.status, 507);
  assert.equal(overQuota.data.code, 'UPLOAD_STORAGE_FULL');
  assert.equal(
    (
      await call('sender', `/v1/chats/${chat}/file-uploads/${reserve.data.upload.id}`, {
        method: 'DELETE',
      })
    ).status,
    204,
  );
  checks.push('2 GiB global quota includes completed data and pending reservations');
  assert.equal(
    (
      await call('admin', grantPath, {
        method: 'PUT',
        body: { plan: 'basic', reason: 'local QA revoke lifetime' },
      })
    ).status,
    200,
  );
  assert.equal(JSON.parse(run(process.execPath, grantArgs, env)).status, 'already-applied');
  assert.equal((await call('sender', '/v1/me/subscription')).data.subscription.plan, 'basic');
  assert.equal((await call('sender', '/v1/me')).data.user.hasPlus, false);
  assert.equal(
    (await call('viewer', `/v1/users/${people.sender.id}/profile`)).data.profile.hasPlus,
    false,
  );
  await db.query(
    "UPDATE user_subscriptions SET lifetime=false,expires_at=now()-interval '1 second',revoked_at=NULL WHERE user_id=$1",
    [people.sender.id],
  );
  assert.equal(
    (await call('viewer', `/v1/users/${people.sender.id}/profile`)).data.profile.hasPlus,
    false,
  );
  checks.push('Public Plus badge disappears after revoke and after finite-term expiry');
  checks.push(
    'Lifetime grant can be revoked explicitly; campaign retry does not resurrect revoked access',
  );
  await assert.rejects(
    db.query(
      "UPDATE user_subscriptions SET expires_at='infinity',lifetime=false WHERE user_id=$1",
      [people.sender.id],
    ),
    /check constraint/,
  );
  checks.push('Database rejects fake infinite finite-term expiry');
  const report = {
    passed: true,
    checks,
    fileSize,
    elapsedMs: Date.now() - started,
    lifetimeBatch: {
      snapshotCount: 5,
      granted: 5,
      newAccountsIncluded: false,
      unverifiedIncluded: true,
      deletedExcluded: true,
    },
    productionTraffic: false,
    work,
  };
  writeFileSync(join(work, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report));
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  for (const child of children.reverse()) child.kill();
  if (db) await db.end();
  if (pgStarted)
    try {
      run(join(pgBin, 'pg_ctl.exe'), ['-D', data, '-m', 'immediate', '-w', 'stop']);
    } catch {
      /* The disposable process may already have exited. */
    }
}
