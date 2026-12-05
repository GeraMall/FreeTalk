import { z } from 'zod';
import { transaction } from './db.js';

export const EXISTING_USERS_LIFETIME_CAMPAIGN = 'existing-users-lifetime-v1';
export const lifetimeSnapshotSchema = z
  .object({
    schemaVersion: z.literal(1),
    campaign: z.literal(EXISTING_USERS_LIFETIME_CAMPAIGN),
    actorId: z.string().uuid(),
    cutoffAt: z.string().datetime(),
    userIds: z
      .array(z.string().uuid())
      .max(100_000)
      .refine((ids) => new Set(ids).size === ids.length, 'Snapshot contains duplicate accounts'),
  })
  .strict();
export type LifetimeSnapshot = z.infer<typeof lifetimeSnapshotSchema>;

/** Read-only snapshot: no invitation, payment, grant or account is created. */
export async function snapshotLifetimeRecipients(actorId: string): Promise<LifetimeSnapshot> {
  z.string().uuid().parse(actorId);
  return transaction(async (client) => {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const actor = await client.query(
      "SELECT id FROM users WHERE id=$1 AND role='admin' AND deleted_at IS NULL",
      [actorId],
    );
    if (!actor.rowCount) throw new Error('Verified administrator is required');
    const cutoff = await client.query<{ cutoff_at: string }>(
      `SELECT to_char(transaction_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') cutoff_at`,
    );
    // Unverified registered accounts are included; deleted accounts are excluded.
    const users = await client.query<{ id: string }>(
      'SELECT id FROM users WHERE deleted_at IS NULL ORDER BY id',
    );
    return lifetimeSnapshotSchema.parse({
      schemaVersion: 1,
      campaign: EXISTING_USERS_LIFETIME_CAMPAIGN,
      actorId,
      cutoffAt: cutoff.rows[0]!.cutoff_at,
      userIds: users.rows.map((user) => user.id),
    });
  });
}

/** Applies exactly the owner-reviewed IDs once. Later registrations are never selected. */
export async function applyLifetimeRecipients(
  input: LifetimeSnapshot,
  snapshotSHA256: string,
  reason: string,
) {
  const snapshot = lifetimeSnapshotSchema.parse(input);
  z.string()
    .regex(/^[0-9a-f]{64}$/)
    .parse(snapshotSHA256);
  z.string().trim().min(5).max(500).parse(reason);
  if (Date.parse(snapshot.cutoffAt) > Date.now() + 60_000)
    throw new Error('Snapshot cutoff cannot be in the future');
  return transaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('trlka-existing-users-lifetime'))");
    const actor = await client.query(
      "SELECT id FROM users WHERE id=$1 AND role='admin' AND deleted_at IS NULL FOR SHARE",
      [snapshot.actorId],
    );
    if (!actor.rowCount) throw new Error('Snapshot actor is no longer a verified administrator');
    const existing = await client.query<{
      id: string;
      snapshot_sha256: string;
      user_count: number;
    }>('SELECT id,snapshot_sha256,user_count FROM subscription_grant_batches WHERE campaign=$1', [
      snapshot.campaign,
    ]);
    const batch = existing.rows[0];
    if (batch) {
      if (batch.snapshot_sha256 !== snapshotSHA256)
        throw new Error(
          'Lifetime campaign already applied to another snapshot; refusing to enroll new accounts',
        );
      return {
        status: 'already-applied' as const,
        batchId: batch.id,
        granted: batch.user_count,
        snapshotCount: snapshot.userIds.length,
      };
    }
    const recipients = await client.query<{ id: string }>(
      `SELECT id FROM users WHERE id=ANY($1::uuid[]) AND deleted_at IS NULL AND created_at<=$2::timestamptz ORDER BY id FOR UPDATE`,
      [snapshot.userIds, snapshot.cutoffAt],
    );
    const ids = recipients.rows.map((row) => row.id);
    const created = await client.query<{ id: string }>(
      `INSERT INTO subscription_grant_batches(campaign,snapshot_sha256,actor_id,cutoff_at,user_count,reason) VALUES($1,$2,$3,$4,$5,$6) RETURNING id`,
      [snapshot.campaign, snapshotSHA256, snapshot.actorId, snapshot.cutoffAt, ids.length, reason],
    );
    const batchId = created.rows[0]!.id;
    await client.query(
      `INSERT INTO user_subscriptions(user_id,expires_at,lifetime,granted_by,reason)
      SELECT user_id,NULL,true,$2,$3 FROM unnest($1::uuid[]) user_id
      ON CONFLICT(user_id) DO UPDATE SET expires_at=NULL,lifetime=true,granted_by=EXCLUDED.granted_by,reason=EXCLUDED.reason,revoked_at=NULL,updated_at=now()`,
      [ids, snapshot.actorId, reason],
    );
    await client.query(
      `INSERT INTO subscription_audit(user_id,actor_id,action,expires_at,lifetime,reason,batch_id)
      SELECT user_id,$2,'grant',NULL,true,$3,$4 FROM unnest($1::uuid[]) user_id`,
      [ids, snapshot.actorId, reason, batchId],
    );
    return {
      status: 'applied' as const,
      batchId,
      granted: ids.length,
      snapshotCount: snapshot.userIds.length,
      skippedDeletedOrUnavailable: snapshot.userIds.length - ids.length,
    };
  });
}
