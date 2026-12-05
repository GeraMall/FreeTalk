// Real API + migrated disposable loopback database. No production accounts or mail.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
const require = createRequire(resolve('apps/api/package.json')),
  { Pool } = require('pg');
const adminUrl =
  process.env.PLUS_QA_ADMIN_URL ?? 'postgresql://trlka_plus_test@127.0.0.1:55439/postgres';
const database = 'qa239_delete_' + randomBytes(5).toString('hex'),
  admin = new Pool({ connectionString: adminUrl });
const work = resolve('outputs/account-deletion-' + Date.now());
mkdirSync(work, { recursive: true });
let pool, child;
try {
  await admin.query(`CREATE DATABASE "${database}"`);
  const dbUrl = new URL(adminUrl);
  dbUrl.pathname = '/' + database;
  pool = new Pool({ connectionString: dbUrl.toString() });
  for (const name of readdirSync('apps/api/migrations')
    .filter((v) => v.endsWith('.sql'))
    .sort())
    await pool.query(readFileSync('apps/api/migrations/' + name, 'utf8'));
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise((r) => server.close(r));
  const env = {
    ...process.env,
    NODE_ENV: 'test',
    API_HOST: '127.0.0.1',
    API_PORT: String(port),
    API_PUBLIC_URL: `http://127.0.0.1:${port}`,
    DATABASE_URL: dbUrl.toString(),
    TOKEN_PEPPER: randomBytes(32).toString('hex'),
    INTERNAL_SIGNALING_SECRET: randomBytes(32).toString('hex'),
    TURNSTILE_SECRET_KEY: 'fixture-only',
    IP_HASH_SALT: randomBytes(24).toString('hex'),
    EMAIL_DELIVERY_MODE: 'log',
  };
  Object.assign(process.env, env);
  const { hashPassword } = await import(pathToFileURL(resolve('apps/api/dist/security.js')).href);
  const { issueSession } = await import(
    pathToFileURL(resolve('apps/api/dist/auth-service.js')).href
  );
  const runtimeDb = await import(pathToFileURL(resolve('apps/api/dist/db.js')).href);
  const { anonymizeDeletedAccount, deletedAccountIdentity } = await import(
    pathToFileURL(resolve('apps/api/dist/account-deletion.js')).href
  );
  const password = 'DeleteRegression123!' + randomBytes(8).toString('hex'),
    users = [];
  for (let n = 0; n < 2; n++) {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO users(id,email,username,display_name,password_hash,email_verified_at,birth_date) VALUES($1,$2,$3,'Deletion fixture',$4,now(),'2000-01-01')`,
      [id, `delete${n}@fixture.invalid`, `qa239_delete_${n}`, await hashPassword(password)],
    );
    const client = await pool.connect();
    let session;
    try {
      session = await issueSession(client, id, {
        headers: { 'user-agent': 'Deletion-loopback-fixture' },
        ip: '127.0.0.1',
      });
    } finally {
      client.release();
    }
    users.push({ id, session });
  }
  await runtimeDb.db.end();
  const collisionClient = await pool.connect();
  try {
    await collisionClient.query('BEGIN');
    let attempts = 0;
    await anonymizeDeletedAccount(collisionClient, users[0].id, () =>
      attempts++ === 0
        ? { username: 'qa239_delete_1', email: 'delete1@fixture.invalid' }
        : deletedAccountIdentity(),
    );
    assert.equal(attempts, 2);
    assert(
      (await collisionClient.query('SELECT deleted_at FROM users WHERE id=$1', [users[0].id]))
        .rows[0].deleted_at,
    );
    await collisionClient.query('ROLLBACK');
    assert.equal(
      (await collisionClient.query('SELECT deleted_at FROM users WHERE id=$1', [users[0].id]))
        .rows[0].deleted_at,
      null,
    );
  } finally {
    collisionClient.release();
  }
  const observerBefore = (
    await pool.query('SELECT username,password_hash,deleted_at FROM users WHERE id=$1', [
      users[1].id,
    ])
  ).rows[0];
  await assert.rejects(
    pool.query('UPDATE users SET username=$1 WHERE id=$2', ['deleted-' + users[0].id, users[0].id]),
    (error) => error.code === '23514',
  );
  const fd = openSync(work + '/api.log', 'w', 0o600);
  try {
    child = spawn(
      process.execPath,
      [
        '--import',
        pathToFileURL(resolve('apps/api/node_modules/tsx/dist/loader.mjs')).href,
        'apps/api/dist/server.js',
      ],
      {
        env,
        stdio: ['ignore', fd, fd],
        windowsHide: true,
      },
    );
  } finally {
    closeSync(fd);
  }
  for (let n = 0; n < 100; n++) {
    assert.equal(child.exitCode, null, 'Fixture API exited');
    try {
      if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break;
    } catch {
      // The isolated API may still be binding its loopback port.
    }
    await delay(100);
  }
  async function remove(body) {
    return fetch(`http://127.0.0.1:${port}/v1/me`, {
      method: 'DELETE',
      headers: {
        authorization: 'Bearer ' + users[0].session.accessToken,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
  }
  const wrong = await remove({ password: 'WrongPassword123', confirmation: 'УДАЛИТЬ' });
  assert.equal(wrong.status, 403);
  await wrong.arrayBuffer();
  assert.equal(
    (await pool.query('SELECT deleted_at FROM users WHERE id=$1', [users[0].id])).rows[0]
      .deleted_at,
    null,
  );
  const deleted = await remove({ password, confirmation: 'УДАЛИТЬ' });
  assert.equal(deleted.status, 204);
  await deleted.arrayBuffer();
  const row = (
    await pool.query(
      'SELECT username::text,email::text,password_hash,deleted_at FROM users WHERE id=$1',
      [users[0].id],
    )
  ).rows[0];
  assert(row.deleted_at);
  assert.match(row.username, /^[a-z0-9_]{5,24}$/);
  assert.equal(row.username.length, 24);
  assert.equal(row.password_hash, 'deleted');
  assert.equal(row.email, row.username + '@deleted.invalid');
  assert.equal(
    (
      await pool.query(
        'SELECT count(*)::int n FROM sessions WHERE user_id=$1 AND revoked_at IS NULL',
        [users[0].id],
      )
    ).rows[0].n,
    0,
  );
  assert.deepEqual(
    (
      await pool.query('SELECT username,password_hash,deleted_at FROM users WHERE id=$1', [
        users[1].id,
      ])
    ).rows[0],
    observerBefore,
  );
  const oldSession = await fetch(`http://127.0.0.1:${port}/v1/me`, {
    headers: { authorization: 'Bearer ' + users[0].session.accessToken },
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(oldSession.status, 401);
  await oldSession.arrayBuffer();
  console.log(
    JSON.stringify({
      passed: true,
      productionTraffic: false,
      legacyIdentityRejected23514: true,
      actualUniqueCollisionRetry: true,
      outerRollbackAtomicity: true,
      wrongPasswordDenied403: true,
      normalDelete204: true,
      tombstoneMeetsExistingConstraints: true,
      ownSessionsRevoked: true,
      otherAccountUnchanged: true,
      oldSessionDenied401: true,
    }),
  );
} finally {
  if (child && child.exitCode === null) {
    child.kill();
    await once(child, 'exit').catch(() => {});
  }
  if (pool) await pool.end();
  await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH(FORCE)`);
  await admin.end();
}
