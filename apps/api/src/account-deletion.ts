import { randomBytes } from 'node:crypto';
import type { PoolClient } from 'pg';

export function deletedAccountIdentity() {
  // Both unique fields use an unpredictable value within the existing 5..24 format.
  const username = 'del_' + randomBytes(10).toString('hex');
  return { username, email: `${username}@deleted.invalid` };
}

export async function anonymizeDeletedAccount(
  client: PoolClient,
  userId: string,
  identity = deletedAccountIdentity,
) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const value = identity();
    await client.query('SAVEPOINT deleted_account_identity');
    try {
      await client.query(
        `UPDATE users SET email=$1,username=$2,display_name='Удалённый пользователь',avatar_data=NULL,
         avatar_mime=NULL,cover_data=NULL,cover_mime=NULL,bio=NULL,password_hash='deleted',
         birth_date=NULL,deleted_at=now(),updated_at=now() WHERE id=$3`,
        [value.email, value.username, userId],
      );
      await client.query('RELEASE SAVEPOINT deleted_account_identity');
      return;
    } catch (error) {
      await client.query('ROLLBACK TO SAVEPOINT deleted_account_identity');
      await client.query('RELEASE SAVEPOINT deleted_account_identity');
      if (!(error && typeof error === 'object' && 'code' in error && error.code === '23505'))
        throw error;
    }
  }
  throw new Error('ACCOUNT_DELETION_IDENTITY_ALLOCATION_FAILED');
}
