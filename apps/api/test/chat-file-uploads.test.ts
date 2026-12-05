import Fastify from 'fastify';
import { mkdir, rm } from 'node:fs/promises';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthenticatedUser } from '../src/auth-service.js';
import type { RealtimeChatMessage } from '@freetalk/protocol';
import { FILE_UPLOAD_CHUNK_BYTES } from '@freetalk/protocol';

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  entitlement: vi.fn(),
  root: `${process.cwd()}/outputs/upload-http-${Date.now()}`,
  canUpload: vi.fn(),
  publish: vi.fn(),
  insert: vi.fn(),
}));
vi.mock('../src/env.js', () => ({
  env: { CHAT_UPLOAD_STORAGE_DIR: mocks.root, CHAT_UPLOAD_STORAGE_MAX_BYTES: 10 * 1024 ** 3 },
}));
vi.mock('../src/db.js', () => ({
  db: { query: mocks.query },
  transaction: (work: (client: unknown) => unknown) => work({ query: mocks.query }),
}));
vi.mock('../src/subscriptions.js', () => ({ readSubscription: mocks.entitlement }));
import { registerChatFileUploads } from '../src/chat-file-uploads.js';

const user = { id: '10000000-0000-4000-8000-000000000001' } as AuthenticatedUser;
const chatId = '20000000-0000-4000-8000-000000000001',
  uploadId = '30000000-0000-4000-8000-000000000001',
  messageId = '40000000-0000-4000-8000-000000000001';
const base = `/v1/chats/${chatId}/file-uploads`;
let upload: Record<string, unknown> | undefined;
let usage: { active: number; reserved: string; total: number };
const rows = (values: object[] = []) => ({ rows: values, rowCount: values.length });
function appFor(actor = user) {
  const app = Fastify();
  registerChatFileUploads(app, {
    requireUser: async () => actor,
    canUpload: mocks.canUpload,
    paced: () => false,
    insertMessage: mocks.insert,
    loadMessage: async () => ({ id: messageId }) as RealtimeChatMessage,
    publish: mocks.publish,
  });
  return app;
}
describe('resumable file HTTP authorization and lifecycle', () => {
  beforeEach(async () => {
    vi.resetAllMocks();
    upload = undefined;
    usage = { active: 0, reserved: '0', total: 0 };
    await rm(mocks.root, { recursive: true, force: true });
    await mkdir(mocks.root, { recursive: true });
    mocks.canUpload.mockResolvedValue(true);
    mocks.entitlement.mockResolvedValue({ limits: { maxFileBytes: 20 * 1024 * 1024 } });
    mocks.insert.mockResolvedValue(messageId);
    mocks.query.mockImplementation(async (sql: string, args: unknown[] = []) => {
      if (sql.includes('pg_advisory_xact_lock')) return rows();
      if (sql.includes('count(*) FILTER')) return rows([usage]);
      if (sql.includes('INSERT INTO chat_file_uploads')) {
        upload = {
          id: uploadId,
          user_id: args[0],
          chat_id: args[1],
          filename: args[2],
          mime: args[3],
          size: args[4],
          caption: args[5],
          reply_to_message_id: args[6],
          received_size: 0,
          status: 'active',
          message_id: null,
          expires_at: new Date(Date.now() + 86400000),
        };
        return rows([upload]);
      }
      if (sql.startsWith('SELECT * FROM chat_file_uploads'))
        return upload &&
          args[0] === upload.id &&
          args[1] === upload.user_id &&
          args[2] === upload.chat_id
          ? rows([upload])
          : rows();
      if (sql.includes('received_size=received_size+')) {
        upload!.received_size = Number(upload!.received_size) + Number(args[1]);
        return rows([upload!]);
      }
      if (sql.includes('SELECT 1 FROM chat_members')) return rows([{ exists: 1 }]);
      if (sql.includes("SET status='complete'")) {
        upload!.status = 'complete';
        upload!.message_id = args[1];
        return rows();
      }
      if (sql.startsWith('DELETE FROM chat_file_uploads')) {
        upload = undefined;
        return rows();
      }
      return rows();
    });
  });
  afterAll(async () => rm(mocks.root, { recursive: true, force: true }));
  it('refuses an oversized file before allocating storage or a database upload', async () => {
    const app = appFor();
    const response = await app.inject({
      method: 'POST',
      url: base,
      payload: { filename: 'large.bin', size: 20 * 1024 * 1024 + 1 },
    });
    expect(response.statusCode).toBe(413);
    expect(mocks.query).not.toHaveBeenCalled();
    await app.close();
  });
  it.each([
    [9_999, 201],
    [10_000, 507],
    [10_001, 507],
  ])('bounds HA metadata admission at %i existing reservations', async (total, expected) => {
    usage.total = total;
    const app = appFor();
    const response = await app.inject({
      method: 'POST',
      url: base,
      payload: { filename: 'tiny.bin', size: 1 },
    });
    expect(response.statusCode, response.body).toBe(expected);
    const queries = mocks.query.mock.calls.map(([sql]) => sql as string);
    expect(queries[0]).toContain("pg_advisory_xact_lock(hashtext('trlka-chat-file-storage'))");
    expect(queries[1]).toContain('count(*)::int total');
    expect(queries.some((sql) => sql.includes('INSERT INTO chat_file_uploads'))).toBe(
      expected === 201,
    );
    if (expected === 507) {
      expect(response.json()).toEqual({ code: 'UPLOAD_STORAGE_FULL' });
      expect(upload).toBeUndefined();
    }
    await app.close();
  });
  it('streams chunks, resumes by offset and finalizes one message despite retries', async () => {
    const app = appFor();
    const started = await app.inject({
      method: 'POST',
      url: base,
      payload: { filename: 'file.bin', size: FILE_UPLOAD_CHUNK_BYTES + 3 },
    });
    expect(started.statusCode).toBe(201);
    const chunk = await app.inject({
      method: 'PUT',
      url: `${base}/${uploadId}?offset=0`,
      headers: { 'content-type': 'application/octet-stream' },
      payload: Buffer.alloc(FILE_UPLOAD_CHUNK_BYTES, 23),
    });
    expect(chunk.statusCode, chunk.body).toBe(200);
    expect(chunk.json().upload.offset).toBe(FILE_UPLOAD_CHUNK_BYTES);
    const wrongOffset = await app.inject({
      method: 'PUT',
      url: `${base}/${uploadId}?offset=0`,
      headers: { 'content-type': 'application/octet-stream' },
      payload: Buffer.from('end'),
    });
    expect(wrongOffset.statusCode).toBe(409);
    expect(wrongOffset.json().offset).toBe(FILE_UPLOAD_CHUNK_BYTES);
    const resumed = await app.inject({ method: 'GET', url: `${base}/${uploadId}` });
    expect(resumed.json().upload.offset).toBe(FILE_UPLOAD_CHUNK_BYTES);
    const tail = await app.inject({
      method: 'PUT',
      url: `${base}/${uploadId}?offset=${FILE_UPLOAD_CHUNK_BYTES}`,
      headers: { 'content-type': 'application/octet-stream' },
      payload: Buffer.from('end'),
    });
    expect(tail.statusCode, tail.body).toBe(200);
    const complete = await app.inject({ method: 'POST', url: `${base}/${uploadId}/complete` });
    expect(complete.statusCode, complete.body).toBe(201);
    const repeated = await app.inject({ method: 'POST', url: `${base}/${uploadId}/complete` });
    expect(repeated.statusCode, repeated.body).toBe(200);
    expect(mocks.insert).toHaveBeenCalledOnce();
    expect(mocks.publish).toHaveBeenCalledOnce();
    await app.close();
  });
  it('binds the upload to the creating account and original chat', async () => {
    const first = appFor();
    await first.inject({ method: 'POST', url: base, payload: { filename: 'file.bin', size: 3 } });
    const other = appFor({ ...user, id: '10000000-0000-4000-8000-000000000002' });
    const response = await other.inject({
      method: 'PUT',
      url: `${base}/${uploadId}?offset=0`,
      headers: { 'content-type': 'application/octet-stream' },
      payload: Buffer.from('end'),
    });
    expect(response.statusCode).toBe(404);
    expect(upload!.received_size).toBe(0);
    await first.close();
    await other.close();
  });
  it('blocks finalization if membership was removed or a Plus grant expired', async () => {
    mocks.entitlement.mockResolvedValue({ limits: { maxFileBytes: 1024 ** 3 } });
    const app = appFor();
    await app.inject({
      method: 'POST',
      url: base,
      payload: { filename: 'file.bin', size: 21 * 1024 * 1024 },
    });
    mocks.entitlement.mockResolvedValue({ limits: { maxFileBytes: 20 * 1024 * 1024 } });
    const chunk = await app.inject({
      method: 'PUT',
      url: `${base}/${uploadId}?offset=0`,
      headers: { 'content-type': 'application/octet-stream' },
      payload: Buffer.alloc(FILE_UPLOAD_CHUNK_BYTES),
    });
    expect(chunk.statusCode).toBe(413);
    mocks.canUpload.mockResolvedValue(false);
    const complete = await app.inject({ method: 'POST', url: `${base}/${uploadId}/complete` });
    expect(complete.statusCode).toBe(403);
    expect(mocks.insert).not.toHaveBeenCalled();
    await app.close();
  });
  it('cancels pending storage and does not allow finalizing an incomplete upload', async () => {
    const app = appFor();
    await app.inject({ method: 'POST', url: base, payload: { filename: 'file.bin', size: 3 } });
    const incomplete = await app.inject({ method: 'POST', url: `${base}/${uploadId}/complete` });
    expect(incomplete.statusCode).toBe(409);
    expect((await app.inject({ method: 'DELETE', url: `${base}/${uploadId}` })).statusCode).toBe(
      204,
    );
    expect(upload).toBeUndefined();
    expect(mocks.insert).not.toHaveBeenCalled();
    await app.close();
  });
});
