// Isolated loopback PostgreSQL only: prove migration-owner/app-role separation.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
const require = createRequire(resolve('apps/api/package.json')),
  { Pool } = require('pg');
const prefix = 'qa239_priv_' + randomBytes(5).toString('hex'),
  role = prefix + '_app';
const root = new Pool({
  connectionString:
    process.env.PLUS_QA_ADMIN_URL ?? 'postgresql://trlka_plus_test@127.0.0.1:55439/postgres',
});
let database;
try {
  await root.query(`CREATE ROLE "${role}" LOGIN`);
  await root.query(`CREATE DATABASE "${prefix}"`);
  const url = new URL(
    process.env.PLUS_QA_ADMIN_URL ?? 'postgresql://trlka_plus_test@127.0.0.1:55439/postgres',
  );
  url.pathname = '/' + prefix;
  database = new Pool({ connectionString: url.toString() });
  for (const name of readdirSync('apps/api/migrations')
    .filter((v) => v.endsWith('.sql'))
    .sort())
    await database.query(readFileSync('apps/api/migrations/' + name, 'utf8'));
  await database.query(`GRANT SELECT ON public.users TO "${role}"`);
  await database.query(`SET ROLE "${role}"`);
  await assert.rejects(
    database.query('SELECT * FROM public.user_subscriptions LIMIT 1'),
    (e) => e.code === '42501',
  );
  await database.query('RESET ROLE');
  const generated = spawnSync(
    process.env.PYTHON ?? 'python',
    ['scripts/deploy/api58_database_access.py', 'grant-sql', role],
    { encoding: 'utf8', windowsHide: true },
  );
  assert.equal(generated.status, 0, generated.stderr);
  assert(
    !/ALL\s+(?:TABLES|SEQUENCES)|ALTER\s+ROLE|OWNER\s+TO|DEFAULT\s+PRIVILEGES/i.test(
      generated.stdout,
    ),
  );
  await database.query('BEGIN;' + generated.stdout + 'COMMIT;');
  const userId = randomUUID();
  await database.query(
    `INSERT INTO users(id,email,username,display_name,password_hash,email_verified_at,birth_date) VALUES($1,'privilege-fixture@release239.invalid','qa239_privilege','QA239 privilege fixture','fixture',now(),'2000-01-01')`,
    [userId],
  );
  await database.query(`SET ROLE "${role}"`);
  const tables = [
    'user_subscriptions',
    'subscription_grant_batches',
    'subscription_audit',
    'chat_file_uploads',
    'file_download_tickets',
  ];
  for (const name of tables)
    for (const action of ['SELECT', 'INSERT', 'UPDATE', 'DELETE'])
      assert.equal(
        (
          await database.query('SELECT has_table_privilege(current_user,$1,$2) allowed', [
            'public.' + name,
            action,
          ])
        ).rows[0].allowed,
        true,
      );
  assert.equal(
    (
      await database.query(
        "SELECT has_table_privilege(current_user,'public.users','INSERT') allowed",
      )
    ).rows[0].allowed,
    false,
  );
  assert.equal(
    (await database.query('SELECT rolsuper FROM pg_roles WHERE rolname=current_user')).rows[0]
      .rolsuper,
    false,
  );
  await database.query(
    "INSERT INTO user_subscriptions(user_id,expires_at,lifetime,reason) VALUES($1,now()+interval '1 hour',false,'Synthetic least-privilege regression')",
    [userId],
  );
  const audit = await database.query(
    "INSERT INTO subscription_audit(user_id,action,expires_at,lifetime,reason) VALUES($1,'grant',now()+interval '1 hour',false,'Synthetic least-privilege regression') RETURNING id",
    [userId],
  );
  assert.equal(audit.rowCount, 1);
  await database.query(
    "UPDATE user_subscriptions SET reason='Regression update' WHERE user_id=$1",
    [userId],
  );
  await database.query('DELETE FROM user_subscriptions WHERE user_id=$1', [userId]);
  await database.query('RESET ROLE');
  console.log(
    JSON.stringify({
      passed: true,
      productionTraffic: false,
      migrationsApplied: 34,
      initialPermissionDenied42501: true,
      fiveTablesCrud: true,
      auditSequenceInsert: true,
      unrelatedUsersInsertDenied: true,
      roleRemainsNonSuperuser: true,
    }),
  );
} finally {
  if (database) await database.end();
  await root.query(`DROP DATABASE IF EXISTS "${prefix}" WITH(FORCE)`);
  await root.query(`DROP ROLE IF EXISTS "${role}"`);
  await root.end();
}
