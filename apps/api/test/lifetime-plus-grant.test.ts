import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('../src/db.js', () => ({
  transaction: (work: (client: unknown) => unknown) => work({ query: mocks.query }),
}));
import {
  applyLifetimeRecipients,
  EXISTING_USERS_LIFETIME_CAMPAIGN,
  snapshotLifetimeRecipients,
  type LifetimeSnapshot,
} from '../src/lifetime-plus-grant.js';
const actor = '10000000-0000-4000-8000-000000000001',
  first = '20000000-0000-4000-8000-000000000001',
  deleted = '30000000-0000-4000-8000-000000000001',
  batchId = '40000000-0000-4000-8000-000000000001';
const sha = 'a'.repeat(64),
  rows = (items: object[] = []) => ({ rows: items, rowCount: items.length });
const snapshot = (): LifetimeSnapshot => ({
  schemaVersion: 1,
  campaign: EXISTING_USERS_LIFETIME_CAMPAIGN,
  actorId: actor,
  cutoffAt: new Date(Date.now() - 1000).toISOString(),
  userIds: [actor, first, deleted],
});
describe('one-shot existing account lifetime gift', () => {
  beforeEach(() => vi.resetAllMocks());
  it('takes a read-only registered-account snapshot including unverified accounts and excluding deleted accounts', async () => {
    const cutoff = new Date().toISOString();
    mocks.query
      .mockResolvedValueOnce(rows())
      .mockResolvedValueOnce(rows([{ id: actor }]))
      .mockResolvedValueOnce(rows([{ cutoff_at: cutoff }]))
      .mockResolvedValueOnce(rows([{ id: actor }, { id: first }]));
    expect(await snapshotLifetimeRecipients(actor)).toEqual({
      ...snapshot(),
      cutoffAt: cutoff,
      userIds: [actor, first],
    });
    expect(mocks.query.mock.calls[0]?.[0]).toContain('READ ONLY');
    expect(mocks.query.mock.calls[3]?.[0]).toBe(
      'SELECT id FROM users WHERE deleted_at IS NULL ORDER BY id',
    );
    expect(mocks.query.mock.calls.some(([sql]) => /INSERT|UPDATE |DELETE /.test(sql))).toBe(false);
  });
  it('requires a currently authorized administrator before any grant', async () => {
    mocks.query.mockResolvedValueOnce(rows()).mockResolvedValueOnce(rows());
    await expect(applyLifetimeRecipients(snapshot(), sha, 'owner gift')).rejects.toThrow(
      'administrator',
    );
    expect(mocks.query.mock.calls.some(([sql]) => sql.includes('INSERT'))).toBe(false);
  });
  it('grants exactly snapshot IDs still eligible and records null expiry with explicit lifetime audit', async () => {
    mocks.query
      .mockResolvedValueOnce(rows())
      .mockResolvedValueOnce(rows([{ id: actor }]))
      .mockResolvedValueOnce(rows())
      .mockResolvedValueOnce(rows([{ id: actor }, { id: first }]))
      .mockResolvedValueOnce(rows([{ id: batchId }]))
      .mockResolvedValue(rows());
    expect(await applyLifetimeRecipients(snapshot(), sha, 'owner lifetime gift')).toMatchObject({
      status: 'applied',
      granted: 2,
      snapshotCount: 3,
      skippedDeletedOrUnavailable: 1,
    });
    expect(mocks.query.mock.calls[3]?.[1]).toEqual([snapshot().userIds, expect.any(String)]);
    expect(mocks.query.mock.calls[3]?.[0]).toContain('id=ANY($1::uuid[])');
    expect(mocks.query.mock.calls[3]?.[0]).toContain('deleted_at IS NULL');
    expect(mocks.query.mock.calls[5]?.[1]).toEqual([[actor, first], actor, 'owner lifetime gift']);
    expect(mocks.query.mock.calls[5]?.[0]).toContain('expires_at=NULL,lifetime=true');
    expect(mocks.query.mock.calls[6]?.[0]).toContain("'grant',NULL,true");
  });
  it('repeating the approved snapshot creates no new grants or audit records', async () => {
    mocks.query
      .mockResolvedValueOnce(rows())
      .mockResolvedValueOnce(rows([{ id: actor }]))
      .mockResolvedValueOnce(rows([{ id: batchId, snapshot_sha256: sha, user_count: 2 }]));
    expect(await applyLifetimeRecipients(snapshot(), sha, 'owner lifetime gift')).toMatchObject({
      status: 'already-applied',
      granted: 2,
    });
    expect(mocks.query).toHaveBeenCalledTimes(3);
  });
  it('refuses a second snapshot for the campaign so later registrations cannot be enrolled by a rerun', async () => {
    mocks.query
      .mockResolvedValueOnce(rows())
      .mockResolvedValueOnce(rows([{ id: actor }]))
      .mockResolvedValueOnce(
        rows([{ id: batchId, snapshot_sha256: 'b'.repeat(64), user_count: 2 }]),
      );
    await expect(applyLifetimeRecipients(snapshot(), sha, 'owner lifetime gift')).rejects.toThrow(
      'refusing to enroll new accounts',
    );
    expect(mocks.query).toHaveBeenCalledTimes(3);
  });
});
