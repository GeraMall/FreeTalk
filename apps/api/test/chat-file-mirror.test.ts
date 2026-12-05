import Fastify from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthenticatedUser } from '../src/auth-service.js';
import type { RealtimeChatMessage } from '@freetalk/protocol';
const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  read: vi.fn(),
  mirror: vi.fn(),
  insert: vi.fn(),
  auth: vi.fn(),
  insideTransaction: false,
  planBytes: 1024 ** 3,
  resolveMirror: undefined as undefined | (() => void),
  rejectMirror: undefined as undefined | ((error: Error) => void),
}));
vi.mock('../src/db.js', () => ({
  db: { query: mocks.query },
  transaction: async (work: (client: unknown) => unknown) => {
    mocks.insideTransaction = true;
    try {
      return await work({ query: mocks.query });
    } finally {
      mocks.insideTransaction = false;
    }
  },
}));
vi.mock('../src/env.js', () => ({
  env: {
    CHAT_UPLOAD_STORAGE_DIR: '/private/files',
    CHAT_UPLOAD_REQUIRE_MIRROR: true,
    CHAT_UPLOAD_MIRROR_REQUEST_DIR: '/private/requests',
    CHAT_UPLOAD_MIRROR_RECEIPT_DIR: '/root/receipts',
  },
}));
vi.mock('../src/subscriptions.js', () => ({
  readSubscription: async () => ({ limits: { maxFileBytes: mocks.planBytes } }),
}));
vi.mock('../src/upload-mirror.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/upload-mirror.js')>();
  return { ...original, awaitUploadMirror: mocks.mirror };
});
vi.mock('../src/chat-file-storage.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/chat-file-storage.js')>();
  return {
    ...original,
    ChatFileStorage: class {
      verify = vi.fn(async () => {});
    },
  };
});
import { registerChatFileUploads } from '../src/chat-file-uploads.js';
import { UploadMirrorError } from '../src/upload-mirror.js';
const user = { id: '10000000-0000-4000-8000-000000000001' } as AuthenticatedUser,
  chatId = '20000000-0000-4000-8000-000000000001',
  uploadId = '30000000-0000-4000-8000-000000000001',
  messageId = '40000000-0000-4000-8000-000000000001';
let upload: Record<string, unknown>;
const rows = (items: object[] = []) => ({ rows: items, rowCount: items.length });
function fixture() {
  const app = Fastify();
  registerChatFileUploads(app, {
    requireUser: mocks.auth,
    canUpload: async () => true,
    paced: () => false,
    insertMessage: mocks.insert,
    loadMessage: async () => ({ id: messageId }) as RealtimeChatMessage,
    publish: async () => {},
  });
  return app;
}
describe('mirror-before-publication completion', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.insideTransaction = false;
    mocks.planBytes = 1024 ** 3;
    mocks.auth.mockResolvedValue(user);
    mocks.insert.mockResolvedValue(messageId);
    upload = {
      id: uploadId,
      user_id: user.id,
      chat_id: chatId,
      size: 21 * 1024 * 1024,
      received_size: 21 * 1024 * 1024,
      status: 'active',
      expires_at: new Date(Date.now() + 86400000),
      filename: 'file',
      mime: 'application/octet-stream',
      caption: '',
      reply_to_message_id: null,
      message_id: null,
    };
    mocks.query.mockImplementation(async (sql: string, args: unknown[]) => {
      if (sql.startsWith('SELECT * FROM chat_file_uploads')) return rows([upload]);
      if (sql.includes('SELECT 1 FROM chat_members')) return rows([{ exists: 1 }]);
      if (sql.includes("SET status='complete'")) {
        upload.status = 'complete';
        upload.message_id = args[1];
      }
      return rows();
    });
    mocks.mirror.mockImplementation(() => {
      expect(mocks.insideTransaction).toBe(false);
      return new Promise<void>((resolve, reject) => {
        mocks.resolveMirror = resolve;
        mocks.rejectMirror = reject;
      });
    });
  });
  it('releases the row lock during replication and publishes only after a receipt and fresh authentication', async () => {
    const app = fixture(),
      pending = app.inject({
        method: 'POST',
        url: `/v1/chats/${chatId}/file-uploads/${uploadId}/complete`,
      });
    await vi.waitFor(() => expect(mocks.mirror).toHaveBeenCalled());
    expect(mocks.insert).not.toHaveBeenCalled();
    mocks.resolveMirror!();
    const response = await pending;
    expect(response.statusCode, response.body).toBe(201);
    expect(mocks.auth).toHaveBeenCalledTimes(2);
    expect(mocks.insert).toHaveBeenCalledOnce();
    await app.close();
  });
  it('returns503 without a file message when mirroring is unavailable', async () => {
    const app = fixture(),
      pending = app.inject({
        method: 'POST',
        url: `/v1/chats/${chatId}/file-uploads/${uploadId}/complete`,
      });
    await vi.waitFor(() => expect(mocks.mirror).toHaveBeenCalled());
    mocks.rejectMirror!(new UploadMirrorError());
    const response = await pending;
    expect(response.statusCode).toBe(503);
    expect(mocks.insert).not.toHaveBeenCalled();
    expect(upload.status).toBe('active');
    await app.close();
  });
  it('rechecks the plan after replication and refuses a revoked oversized upload', async () => {
    const app = fixture(),
      pending = app.inject({
        method: 'POST',
        url: `/v1/chats/${chatId}/file-uploads/${uploadId}/complete`,
      });
    await vi.waitFor(() => expect(mocks.mirror).toHaveBeenCalled());
    mocks.planBytes = 20 * 1024 * 1024;
    mocks.resolveMirror!();
    const response = await pending;
    expect(response.statusCode).toBe(413);
    expect(mocks.insert).not.toHaveBeenCalled();
    await app.close();
  });
});
