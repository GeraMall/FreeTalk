import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { ZodError } from 'zod';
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
import {
  deliverAppleIncomingCall,
  pruneAppleVoipState,
  registerAppleVoip,
} from '../src/apple-voip.js';
import { resolveUnavailableCallInvitations } from '../src/call-invitation-state.js';
import { chatRealtimeHub } from '../src/chat-realtime.js';

const user = '11111111-1111-4111-8111-111111111111';
const session = '22222222-2222-4222-8222-222222222222';
const invitation = '33333333-3333-4333-8333-333333333333';
const device = '44444444-4444-4444-8444-444444444444';
const generation = '55555555-5555-4555-8555-555555555555';
const token = 'ab'.repeat(32);
const result = (rows: object[] = []) => ({ rows, rowCount: rows.length });
let app: ReturnType<typeof Fastify>;
beforeEach(() => {
  query.mockReset();
  query.mockResolvedValue(result());
});
afterEach(async () => {
  await app?.close();
  vi.restoreAllMocks();
});
function setup(authenticated = true) {
  app = Fastify();
  app.setErrorHandler((error: unknown, _request: FastifyRequest, reply: FastifyReply) =>
    reply.code(error instanceof ZodError ? 400 : 500).send({ code: 'INVALID_INPUT' }),
  );
  registerAppleVoip(app, async (_request, reply) => {
    if (!authenticated) {
      reply.code(401).send({ code: 'UNAUTHORIZED' });
      return null;
    }
    return { id: user, sessionId: session } as never;
  });
}
const row = () => ({
  device_id: device,
  generation,
  registered_at: '2026-11-29 18:00:00.123456+00',
  token,
  environment: 'sandbox',
  invitation_id: invitation,
  invitee_id: user,
  room_id: 'ABCDEFGHJKLM',
  inviter_id: '66666666-6666-4666-8666-666666666666',
  display_name: 'Алексей',
  has_avatar: false,
  expires_at: new Date(Date.now() + 30_000),
});

describe('Apple device registration', () => {
  it('requires authenticated session for registration and deletion', async () => {
    setup(false);
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: '/v1/me/apple-voip-device',
          payload: { token, environment: 'sandbox' },
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (await app.inject({ method: 'DELETE', url: '/v1/me/apple-voip-device' })).statusCode,
    ).toBe(401);
    expect(query).not.toHaveBeenCalled();
  });
  it('rejects unknown environments and caller-supplied session ownership', async () => {
    setup();
    for (const payload of [
      { token, environment: 'other' },
      { token: 'a', environment: 'sandbox' },
      { token, environment: 'sandbox', sessionId: 'another' },
    ])
      expect(
        (await app.inject({ method: 'PUT', url: '/v1/me/apple-voip-device', payload })).statusCode,
      ).toBe(400);
    expect(query).not.toHaveBeenCalled();
  });
  it('stores normalized variable-length tokens bound only to an active authenticated session', async () => {
    setup();
    query.mockImplementation(async (sql: string) =>
      sql.startsWith('SELECT id FROM sessions') ? result([{}]) : result(),
    );
    const response = await app.inject({
      method: 'PUT',
      url: '/v1/me/apple-voip-device',
      payload: { token: 'CD'.repeat(40), environment: 'production' },
    });
    expect(response.json()).toEqual({ ok: true, enabled: false });
    expect(query.mock.calls).toContainEqual([
      expect.stringContaining('INSERT INTO apple_voip_devices'),
      [session, 'cd'.repeat(40), 'production'],
    ]);
    expect(query.mock.calls).toContainEqual([
      expect.stringContaining('DELETE FROM apple_voip_devices'),
      ['cd'.repeat(40), 'production', session],
    ]);
  });
  it('does not register a session revoked between authentication and the transaction', async () => {
    setup();
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: '/v1/me/apple-voip-device',
          payload: { token, environment: 'sandbox' },
        })
      ).statusCode,
    ).toBe(401);
    expect(query.mock.calls.some(([sql]) => sql.includes('INSERT INTO apple_voip_devices'))).toBe(
      false,
    );
  });
  it('supports exact-token invalidation without deleting another session or a replacement token', async () => {
    setup();
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: '/v1/me/apple-voip-device',
          payload: { token: token.toUpperCase() },
        })
      ).json(),
    ).toEqual({ ok: true });
    expect(query.mock.calls).toEqual([
      [expect.stringContaining('WHERE session_id=$1'), [session, token]],
    ]);
  });
});

describe('Apple incoming delivery lifecycle', () => {
  it('bounds maintenance and retains claims for invitations that are still live', async () => {
    await pruneAppleVoipState();
    expect(query).toHaveBeenCalledTimes(2);
    const [claims, devices] = query.mock.calls.map(([sql]) => sql);
    expect(claims).toContain("delivery.created_at<now()-interval '1 day'");
    expect(claims).toContain('invitation.expires_at<=now()');
    expect(claims).toContain('LIMIT 1000 FOR UPDATE OF delivery SKIP LOCKED');
    expect(devices).toContain('session.refresh_expires_at<=now()');
    expect(devices).toContain('LIMIT 1000 FOR UPDATE OF device,session SKIP LOCKED');
  });
  it('is completely dormant without provider credentials', async () => {
    await deliverAppleIncomingCall(invitation);
    expect(query).not.toHaveBeenCalled();
  });
  it('uses an authoritative claim and checks session/call authority again before transmission', async () => {
    let claimed = false;
    query.mockImplementation(async (sql: string) => {
      if (sql.includes('WITH eligible')) {
        if (claimed) return result();
        claimed = true;
        return result([row()]);
      }
      return result([{}]);
    });
    const send = vi.fn(async (_token, _environment, call, allowed) => {
      expect(await allowed()).toBe(true);
      expect(call).toMatchObject({
        invitationId: invitation,
        callUUID: invitation,
        recipientId: user,
      });
      return { kind: 'sent' as const };
    });
    await deliverAppleIncomingCall(invitation, { send });
    await deliverAppleIncomingCall(invitation, { send });
    expect(send).toHaveBeenCalledOnce();
    const verification = query.mock.calls.find(([sql]) =>
      sql.startsWith('SELECT 1 FROM apple_voip_devices'),
    );
    expect(verification?.[0]).toContain('session.revoked_at IS NULL');
    expect(verification?.[0]).toContain('session.refresh_expires_at>now()');
    expect(verification?.[0]).toContain('blocked.blocker_id');
    expect(verification?.[0]).toContain('caller.deleted_at IS NULL');
    expect(verification?.[1]).toEqual([device, generation, token, 'sandbox', invitation]);
  });
  it('does not authorize a claimed call after logout, expiry, caller exit or a block', async () => {
    query.mockImplementation(async (sql: string) =>
      sql.includes('WITH eligible') ? result([row()]) : result(),
    );
    const send = vi.fn(async (_token, _environment, _call, allowed) => {
      expect(await allowed()).toBe(false);
      return { kind: 'skipped' as const };
    });
    await deliverAppleIncomingCall(invitation, { send });
    expect(send).toHaveBeenCalledOnce();
  });
  it('removes invalid tokens only with matching generation and exact registration timestamp', async () => {
    query.mockImplementation(async (sql: string) =>
      sql.includes('WITH eligible') ? result([row()]) : result(),
    );
    await deliverAppleIncomingCall(invitation, {
      send: vi.fn(async () => ({
        kind: 'rejected' as const,
        status: 410,
        invalidToken: true,
        invalidatedAt: 1_794_000_000_000,
      })),
    });
    const removal = query.mock.calls.find(([sql]) =>
      sql.startsWith('DELETE FROM apple_voip_devices'),
    );
    expect(removal?.[0]).toContain('registered_at=$5');
    expect(removal?.[0]).toContain('registered_at<=to_timestamp');
    expect(removal?.[1]).toEqual([
      device,
      generation,
      token,
      'sandbox',
      '2026-11-29 18:00:00.123456+00',
      1_794_000_000_000,
    ]);
  });
  it('publishes cancellation as authenticated realtime state, never another VoIP push', async () => {
    query.mockResolvedValue(
      result([{ id: invitation, room_id: 'ABCDEFGHJKLM', inviter_id: 'caller', invitee_id: user }]),
    );
    const publish = vi.spyOn(chatRealtimeHub, 'publish');
    expect(await resolveUnavailableCallInvitations({ roomId: 'ABCDEFGHJKLM' })).toBe(1);
    expect(publish).toHaveBeenCalledWith([user], {
      type: 'call-invitation-resolved',
      invitationId: invitation,
      status: 'missed',
    });
    expect(publish).toHaveBeenCalledWith(['caller'], {
      type: 'call-invitation-resolved',
      invitationId: invitation,
      status: 'missed',
      roomId: 'ABCDEFGHJKLM',
      inviteeId: user,
    });
  });
});
