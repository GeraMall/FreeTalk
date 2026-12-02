import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const query = vi.hoisted(() => vi.fn());
vi.mock('../src/db.js', () => ({
  db: { query },
  transaction: async (work: (client: { query: typeof query }) => unknown) => work({ query }),
}));
vi.mock('../src/env.js', () => ({
  env: {},
  publicApiUrl: (path: string) => `https://api.example.test${path}`,
}));
import { readPendingCallInvitations } from '../src/pending-call-invitations.js';
import { liveInvitationSql } from '../src/call-invitation-state.js';
import { registerSocialRoutes } from '../src/social-routes.js';

const user = '11111111-1111-4111-8111-111111111111';
const caller = '22222222-2222-4222-8222-222222222222';
const invitation = '33333333-3333-4333-8333-333333333333';
const room = 'ABCDEFGHJKLM';
const result = (rows: object[] = []) => ({ rows, rowCount: rows.length });
let app: ReturnType<typeof Fastify> | undefined;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  query.mockReset();
  query.mockResolvedValue(result());
});
afterEach(async () => {
  await app?.close();
  app = undefined;
  vi.clearAllTimers();
  vi.useRealTimers();
});
function setup(authenticated: boolean) {
  app = Fastify();
  registerSocialRoutes(app, async (_request, reply) => {
    if (!authenticated) {
      reply.code(401).send({ code: 'UNAUTHORIZED' });
      return null;
    }
    return { id: user } as never;
  });
  // Route registration performs existing global expiry maintenance once.
  query.mockClear();
  return app;
}

describe('pending incoming-call recovery', () => {
  it('requires authentication before querying any invitation', async () => {
    const response = await setup(false).inject({ method: 'GET', url: '/v1/me/call-invitations' });
    expect(response.statusCode).toBe(401);
    expect(query).not.toHaveBeenCalled();
  });

  it('returns an authoritative private snapshot scoped only to the authenticated recipient', async () => {
    const expires = new Date(Date.now() + 30_000);
    query.mockImplementation(async (sql: string) =>
      sql.startsWith('SELECT pending.*')
        ? result([
            {
              id: invitation,
              room_id: room,
              inviter_id: caller,
              display_name: 'Алексей',
              has_avatar: true,
              expires_at: expires,
            },
          ])
        : result(),
    );
    const response = await setup(true).inject({ method: 'GET', url: '/v1/me/call-invitations' });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('private, no-store');
    expect(response.json()).toEqual({
      invitations: [
        {
          type: 'incoming-call',
          invitationId: invitation,
          roomId: room,
          inviter: {
            id: caller,
            displayName: 'Алексей',
            avatarUrl: `https://api.example.test/v1/users/${caller}/avatar`,
          },
          expiresAt: expires.toISOString(),
        },
      ],
    });
    expect(query.mock.calls[0]?.[1]).toEqual([null, null, user]);
    const [sql, parameters] = query.mock.calls.find(([text]) =>
      text.startsWith('SELECT pending.*'),
    )!;
    expect(parameters).toEqual([user]);
    expect(sql).toContain("invitation.invitee_id=$1 AND invitation.status='pending'");
    expect(sql).toContain(liveInvitationSql);
    expect(sql).toContain('LIMIT 8');
    expect(sql).toContain('ORDER BY pending.created_at,pending.id');
  });

  it('returns an empty snapshot after cancellation, expiry or acceptance removed live pending invitations', async () => {
    expect(await readPendingCallInvitations(user)).toEqual([]);
    expect(query.mock.calls).toHaveLength(2);
    const cleanup = query.mock.calls[0]![0] as string;
    expect(cleanup).toContain("status='missed'");
    expect(cleanup).toContain(liveInvitationSql);
  });
});
