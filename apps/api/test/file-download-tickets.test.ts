import Fastify from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthenticatedUser } from '../src/auth-service.js';
const mocks = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('../src/db.js', () => ({
  db: { query: mocks.query },
  transaction: (work: (client: unknown) => unknown) => work({ query: mocks.query }),
}));
vi.mock('../src/env.js', () => ({
  publicApiUrl: (path: string) => `https://api.example.test${path}`,
}));
vi.mock('../src/security.js', () => ({
  randomToken: () => 'a'.repeat(43),
  tokenHash: (token: string) => Buffer.from(`hash:${token}`),
}));
import {
  authenticateFileDownload,
  registerFileDownloadTickets,
} from '../src/file-download-tickets.js';
const user = {
  id: '10000000-0000-4000-8000-000000000001',
  sessionId: '20000000-0000-4000-8000-000000000001',
} as AuthenticatedUser;
const messageId = '30000000-0000-4000-8000-000000000001';
const rows = (values: object[] = []) => ({ rows: values, rowCount: values.length });
describe('private file download tickets', () => {
  beforeEach(() => vi.resetAllMocks());
  it('does not issue a ticket for a file outside current chat membership', async () => {
    mocks.query.mockResolvedValueOnce(rows());
    const app = Fastify();
    registerFileDownloadTickets(app, async () => user);
    const response = await app.inject({
      method: 'POST',
      url: `/v1/messages/${messageId}/file-download`,
    });
    expect(response.statusCode).toBe(404);
    expect(mocks.query).toHaveBeenCalledOnce();
    expect(mocks.query.mock.calls[0]?.[0]).toContain('member.left_at IS NULL');
    await app.close();
  });
  it('stores only a hash and binds the capability to the session and one file', async () => {
    mocks.query.mockResolvedValueOnce(rows([{ exists: 1 }])).mockResolvedValue(rows());
    const app = Fastify();
    registerFileDownloadTickets(app, async () => user);
    const response = await app.inject({
      method: 'POST',
      url: `/v1/messages/${messageId}/file-download`,
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('private,no-store');
    expect(response.json().url).toBe(
      `https://api.example.test/v1/messages/${messageId}/file?download=${'a'.repeat(43)}`,
    );
    expect(mocks.query.mock.calls[2]?.[1]).toEqual([
      Buffer.from(`hash:${'a'.repeat(43)}`),
      user.sessionId,
      messageId,
      expect.any(Date),
    ]);
    await app.close();
  });
  it('rejects a revoked or expired ticket and never falls back to somebody else’s session', async () => {
    mocks.query.mockResolvedValueOnce(rows());
    const fallback = vi.fn(async () => user),
      app = Fastify();
    app.get('/v1/messages/:messageId/file', async (request, reply) => {
      const auth = await authenticateFileDownload(request, reply, fallback);
      if (auth) return { userId: auth.id };
    });
    const response = await app.inject({
      url: `/v1/messages/${messageId}/file?download=${'b'.repeat(43)}`,
    });
    expect(response.statusCode).toBe(401);
    expect(fallback).not.toHaveBeenCalled();
    const sql = mocks.query.mock.calls[0]?.[0];
    expect(sql).toContain('ticket.message_id=$2');
    expect(sql).toContain('ticket.expires_at>now()');
    expect(sql).toContain('session.revoked_at IS NULL');
    expect(sql).toContain('users.deleted_at IS NULL');
    await app.close();
  });
});
