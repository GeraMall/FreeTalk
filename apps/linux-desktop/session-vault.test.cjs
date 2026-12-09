const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomBytes, createCipheriv, createDecipheriv } = require('node:crypto');
const { createSessionVault } = require('./session-vault.cjs');

// Test-only cipher: exercise disk format/atomicity without accessing any user's OS keyring.
function fixture(t) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'trlka-vault242-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(userData)), path.resolve(os.tmpdir()));
    assert(path.basename(userData).startsWith('trlka-vault242-'));
    fs.rmSync(userData, { recursive: true, force: true });
  });
  const key = randomBytes(32);
  const safeStorage = {
    backend: 'gnome_libsecret',
    available: true,
    getSelectedStorageBackend() {
      return this.backend;
    },
    isEncryptionAvailable() {
      return this.available;
    },
    encryptString(value) {
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, nonce);
      const bytes = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      return Buffer.concat([nonce, cipher.getAuthTag(), bytes]);
    },
    decryptString(bytes) {
      const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
      cipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString('utf8');
    },
  };
  const directory = path.join(userData, 'session');
  const refreshFile = path.join(directory, 'refresh-token.encrypted');
  const pendingFile = path.join(directory, 'refresh-pending-v1.encrypted');
  const create = () => createSessionVault({ userData, safeStorage });
  return { userData, safeStorage, directory, refreshFile, pendingFile, create, vault: create() };
}

test('published beta240 encrypted refresh file is read unchanged with the same safeStorage entry', (t) => {
  const f = fixture(t);
  const token = 'r'.repeat(64);
  fs.mkdirSync(f.directory, { mode: 0o700 });
  const ciphertext = f.safeStorage.encryptString(token);
  fs.writeFileSync(f.refreshFile, ciphertext, { mode: 0o600 });
  assert.equal(f.vault.readRefresh(), token);
  assert.deepEqual(fs.readFileSync(f.refreshFile), ciphertext);
  assert.equal(f.vault.readPending(), null);
  assert.deepEqual(fs.readdirSync(f.directory), ['refresh-token.encrypted']);
});

test('refresh and pending survive restart encrypted; only owned files are cleared', (t) => {
  const f = fixture(t);
  const token = 'r'.repeat(64);
  const pending = {
    schema: 1,
    refreshToken: token,
    apiBase: 'https://example.test/api',
    createdAtMs: 1800000000000,
    operation: { kind: 'recoveryV1', attemptId: 'A'.repeat(43), replayWindowSeconds: 600 },
  };
  f.vault.writeRefresh(token);
  f.vault.writePending(pending);
  fs.writeFileSync(path.join(f.directory, 'keep.txt'), 'unrelated');
  for (const file of [f.refreshFile, f.pendingFile]) {
    const bytes = fs.readFileSync(file);
    assert(!bytes.includes(Buffer.from(token)));
    assert(!bytes.includes(Buffer.from(pending.operation.attemptId)));
    if (process.platform === 'linux') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
  assert.equal(f.create().readRefresh(), token);
  assert.deepEqual(f.create().readPending(), pending);
  assert(!fs.readdirSync(f.directory).some((name) => name.endsWith('.tmp')));
  f.vault.clearRefresh();
  f.vault.clearPending();
  assert.deepEqual(fs.readdirSync(f.directory), ['keep.txt']);
});

test('basic_text, unknown backend and unavailable OS encryption never write plaintext', (t) => {
  const f = fixture(t);
  for (const backend of ['basic_text', 'unknown']) {
    f.safeStorage.backend = backend;
    assert.throws(() => f.vault.writeRefresh('r'.repeat(64)));
    assert.throws(() => f.vault.writePending({ secret: 's'.repeat(43) }));
    assert(!fs.existsSync(f.directory));
  }
  f.safeStorage.backend = 'gnome_libsecret';
  f.safeStorage.available = false;
  assert.throws(() => f.vault.writeRefresh('r'.repeat(64)));
});

test('keyring unavailable and corrupt ciphertext preserve existing refresh instead of claiming no session', (t) => {
  const f = fixture(t);
  f.vault.writeRefresh('r'.repeat(64));
  const original = fs.readFileSync(f.refreshFile);
  f.safeStorage.available = false;
  assert.throws(() => f.vault.readRefresh());
  assert.deepEqual(fs.readFileSync(f.refreshFile), original);
  f.safeStorage.available = true;
  const corrupt = Buffer.from(original);
  corrupt[corrupt.length - 1] ^= 1;
  fs.writeFileSync(f.refreshFile, corrupt);
  assert.throws(() => f.vault.readRefresh());
  assert.deepEqual(fs.readFileSync(f.refreshFile), corrupt);
});

test('failed encryption cannot replace a working credential or leave a temporary file', (t) => {
  const f = fixture(t);
  f.vault.writeRefresh('r'.repeat(64));
  const original = fs.readFileSync(f.refreshFile);
  f.safeStorage.encryptString = () => {
    throw Error();
  };
  assert.throws(() => f.vault.writeRefresh('s'.repeat(64)));
  assert.deepEqual(fs.readFileSync(f.refreshFile), original);
  assert.deepEqual(fs.readdirSync(f.directory), ['refresh-token.encrypted']);
});

test('only a missing credential file is absent; coded downstream failures preserve ciphertext', (t) => {
  const f = fixture(t);
  assert.equal(f.vault.readRefresh(), null);
  f.vault.writeRefresh('r'.repeat(64));
  const original = fs.readFileSync(f.refreshFile);
  const missing = () => Object.assign(new Error('synthetic storage failure'), { code: 'ENOENT' });
  const decrypt = f.safeStorage.decryptString;
  f.safeStorage.decryptString = () => {
    throw missing();
  };
  assert.throws(() => f.vault.readRefresh());
  assert.deepEqual(fs.readFileSync(f.refreshFile), original);
  f.safeStorage.decryptString = decrypt;
  for (const operation of ['fstatSync', 'readSync', 'closeSync']) {
    const actual = fs[operation];
    t.mock.method(fs, operation, (...args) => {
      if (operation === 'closeSync') actual(...args);
      throw missing();
    });
    assert.throws(() => f.vault.readRefresh());
    t.mock.restoreAll();
    assert.deepEqual(fs.readFileSync(f.refreshFile), original);
  }
  assert.equal(f.vault.readRefresh(), 'r'.repeat(64));
});

test('oversized records fail without modifying the existing credential', (t) => {
  const f = fixture(t);
  f.vault.writeRefresh('r'.repeat(64));
  assert.throws(() => f.vault.writeRefresh('x'.repeat(257)));
  assert.throws(() => f.vault.writePending({ secret: 'x'.repeat(4097) }));
  assert.equal(f.vault.readRefresh(), 'r'.repeat(64));
});

test(
  'symlinked session directories and credential files are rejected on Linux',
  {
    skip: process.platform !== 'linux',
  },
  (t) => {
    const f = fixture(t);
    const external = path.join(f.userData, 'other');
    fs.mkdirSync(external);
    fs.symlinkSync(external, f.directory);
    assert.throws(() => f.vault.writeRefresh('r'.repeat(64)));
    assert.deepEqual(fs.readdirSync(external), []);
    fs.unlinkSync(f.directory);
    fs.mkdirSync(f.directory);
    const file = path.join(external, 'other.encrypted');
    fs.writeFileSync(file, f.safeStorage.encryptString('r'.repeat(64)));
    fs.symlinkSync(file, f.refreshFile);
    assert.throws(() => f.vault.readRefresh());
    f.vault.clearRefresh();
    assert(fs.existsSync(file));
  },
);
