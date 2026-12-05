import type { PoolClient } from 'pg';
import { describe, expect, it, vi } from 'vitest';
vi.mock('../src/env.js', () => ({ env: {} }));
import { anonymizeDeletedAccount, deletedAccountIdentity } from '../src/account-deletion.js';
import { usernameSchema } from '../src/security.js';

describe('account deletion identity under the existing username constraints', () => {
  it('generates an unpredictable valid identity rather than a public UUID-based name', () => {
    const first = deletedAccountIdentity(),
      second = deletedAccountIdentity();
    expect(usernameSchema.safeParse(first.username).success).toBe(true);
    expect(first.username).toHaveLength(24);
    expect(first.email).toBe(`${first.username}@deleted.invalid`);
    expect(second.username).not.toBe(first.username);
    expect(usernameSchema.safeParse('deleted-10000000-0000-4000-8000-000000000001').success).toBe(
      false,
    );
  });
  it('recovers from a unique collision inside a savepoint while keeping the outer deletion atomic', async () => {
    let attempts = 0;
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('UPDATE users') && attempts++ === 0) throw { code: '23505' };
      return { rows: [], rowCount: 1 };
    });
    await anonymizeDeletedAccount(
      { query } as unknown as PoolClient,
      '10000000-0000-4000-8000-000000000001',
    );
    expect(attempts).toBe(2);
    expect(query.mock.calls.map(([sql]) => sql)).toContain(
      'ROLLBACK TO SAVEPOINT deleted_account_identity',
    );
    const updates = query.mock.calls.filter(([sql]) => sql.includes('UPDATE users'));
    expect(updates).toHaveLength(2);
  });
  it('does not swallow a format failure or other database error', async () => {
    const failure = { code: '23514' };
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('UPDATE users')) throw failure;
      return { rows: [], rowCount: 1 };
    });
    await expect(
      anonymizeDeletedAccount(
        { query } as unknown as PoolClient,
        '10000000-0000-4000-8000-000000000001',
      ),
    ).rejects.toBe(failure);
  });
});
