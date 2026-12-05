import Fastify from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthenticatedUser } from '../src/auth-service.js';

const mocks = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('../src/db.js', () => ({
  db: { query: mocks.query },
  transaction: (work: (client: unknown) => unknown) => work({ query: mocks.query }),
}));
vi.mock('../src/env.js', () => ({ env: {} }));
import { readSubscription, registerSubscriptions } from '../src/subscriptions.js';

const id = '10000000-0000-4000-8000-000000000001';
const admin = { id: '20000000-0000-4000-8000-000000000001', role: 'admin' } as AuthenticatedUser;
const rows = (values: object[] = []) => ({ rows: values, rowCount: values.length });

describe('server subscription entitlement', () => {
  beforeEach(() => vi.resetAllMocks());
  it('defaults an account without a valid grant to Basic and never advertises working checkout/storage', async () => {
    mocks.query.mockResolvedValueOnce(rows());
    const result = await readSubscription(id);
    expect(result.subscription).toEqual({
      plan: 'basic',
      displayName: 'Basic',
      expiresAt: null,
      lifetime: false,
      source: 'none',
      status: 'active',
    });
    expect(result.limits).toEqual({
      maxFileBytes: 20 * 1024 * 1024,
      maxScreenWidth: 1280,
      maxScreenHeight: 720,
      maxScreenFps: 30,
    });
    expect(result.offer).toEqual({
      name: 'Trlka Plus',
      priceRub: 199,
      period: 'month',
      checkoutAvailable: false,
    });
    expect(result.uploads.resumableAvailable).toBe(false);
    expect(mocks.query.mock.calls[0]?.[0]).toContain(
      'revoked_at IS NULL AND (lifetime OR expires_at>now())',
    );
  });
  it('returns the current admin grant with bounded maximums', async () => {
    const expiry = new Date(Date.now() + 86400000);
    mocks.query.mockResolvedValueOnce(rows([{ expires_at: expiry }]));
    expect(await readSubscription(id)).toMatchObject({
      subscription: {
        plan: 'plus',
        displayName: 'Trlka Plus',
        expiresAt: expiry.toISOString(),
        source: 'admin',
      },
      limits: {
        maxFileBytes: 1024 ** 3,
        maxScreenWidth: 2560,
        maxScreenHeight: 1440,
        maxScreenFps: 60,
      },
    });
  });
  it('does not allow a regular user to grant their own subscription', async () => {
    const app = Fastify();
    registerSubscriptions(app, async () => ({ ...admin, role: 'user' }));
    const response = await app.inject({
      method: 'PUT',
      url: `/v1/admin/users/${admin.id}/subscription`,
      payload: {
        plan: 'plus',
        expiresAt: new Date(Date.now() + 86400000).toISOString(),
        reason: 'self grant',
      },
    });
    expect(response.statusCode).toBe(403);
    expect(mocks.query).not.toHaveBeenCalled();
    await app.close();
  });
  it('does not accept expired or unbounded admin grants', async () => {
    const app = Fastify();
    registerSubscriptions(app, async () => admin);
    for (const expiry of [Date.now() - 1000, Date.now() + 367 * 86400000]) {
      const response = await app.inject({
        method: 'PUT',
        url: `/v1/admin/users/${id}/subscription`,
        payload: {
          plan: 'plus',
          expiresAt: new Date(expiry).toISOString(),
          reason: 'support trial',
        },
      });
      expect(response.statusCode).toBe(400);
    }
    expect(mocks.query).not.toHaveBeenCalled();
    await app.close();
  });
  it('records the actor, expiry and reason atomically before returning the grant', async () => {
    const expiry = new Date(Date.now() + 86400000);
    mocks.query
      .mockResolvedValueOnce(rows([{ id }]))
      .mockResolvedValueOnce(rows())
      .mockResolvedValueOnce(rows())
      .mockResolvedValueOnce(rows([{ expires_at: expiry }]));
    const app = Fastify();
    registerSubscriptions(app, async () => admin);
    const response = await app.inject({
      method: 'PUT',
      url: `/v1/admin/users/${id}/subscription`,
      payload: { plan: 'plus', expiresAt: expiry.toISOString(), reason: 'support trial' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().subscription.plan).toBe('plus');
    expect(mocks.query.mock.calls[2]).toEqual([
      expect.stringContaining('INSERT INTO subscription_audit'),
      [id, admin.id, 'grant', expiry, false, 'support trial'],
    ]);
    await app.close();
  });
  it('revokes a grant without creating a new paid entitlement', async () => {
    mocks.query
      .mockResolvedValueOnce(rows([{ id }]))
      .mockResolvedValueOnce(rows())
      .mockResolvedValueOnce(rows())
      .mockResolvedValueOnce(rows());
    const app = Fastify();
    registerSubscriptions(app, async () => admin);
    const response = await app.inject({
      method: 'PUT',
      url: `/v1/admin/users/${id}/subscription`,
      payload: { plan: 'basic', reason: 'trial completed' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().subscription.plan).toBe('basic');
    expect(mocks.query.mock.calls[1]?.[0]).toContain('revoked_at=now()');
    expect(mocks.query.mock.calls[2]?.[1]).toEqual([
      id,
      admin.id,
      'revoke',
      null,
      false,
      'trial completed',
    ]);
    await app.close();
  });
  it('grants real lifetime access with no expiry and rejects conflicting expiry input', async () => {
    const app = Fastify();
    registerSubscriptions(app, async () => admin);
    const invalid = await app.inject({
      method: 'PUT',
      url: `/v1/admin/users/${id}/subscription`,
      payload: {
        plan: 'plus',
        lifetime: true,
        expiresAt: new Date(Date.now() + 86400000).toISOString(),
        reason: 'owner lifetime gift',
      },
    });
    expect(invalid.statusCode).toBe(400);
    expect(mocks.query).not.toHaveBeenCalled();
    mocks.query
      .mockResolvedValueOnce(rows([{ id }]))
      .mockResolvedValueOnce(rows())
      .mockResolvedValueOnce(rows())
      .mockResolvedValueOnce(rows([{ expires_at: null, lifetime: true }]));
    const response = await app.inject({
      method: 'PUT',
      url: `/v1/admin/users/${id}/subscription`,
      payload: { plan: 'plus', lifetime: true, reason: 'owner lifetime gift' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().subscription).toMatchObject({
      plan: 'plus',
      expiresAt: null,
      lifetime: true,
      source: 'admin',
    });
    expect(mocks.query.mock.calls[2]?.[1]).toEqual([
      id,
      admin.id,
      'grant',
      null,
      true,
      'owner lifetime gift',
    ]);
    await app.close();
  });
});
