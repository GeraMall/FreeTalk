const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { readFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');
const vm = require('node:vm');
const {
  createDownloadStore,
  registerDownloadHandlers,
  MAX_FILE_BYTES,
  MAX_CHUNK_BYTES,
  MAX_ACTIVE,
  MAX_COMPLETED,
} = require('./download-store.cjs');

async function fixture(t, options = {}) {
  const root = await fs.mkdtemp(join(tmpdir(), 'trlka-download-test-'));
  const downloads = join(root, 'Downloads');
  const shown = [];
  const store = createDownloadStore({
    downloadsPath: downloads,
    showItemInFolder: async (path) => {
      shown.push(path);
    },
    ...options,
  });
  const ids = [];
  t.after(async () => {
    await Promise.allSettled(ids.map((id) => store.abort(id)));
    // Only this test-created absolute temporary directory is removed.
    assert(root.startsWith(join(tmpdir(), 'trlka-download-test-')));
    await fs.rm(root, { recursive: true, force: true });
  });
  const id = () => {
    const value = randomUUID();
    ids.push(value);
    return value;
  };
  const path = (value, name = 'example.txt') => join(downloads, 'Trlka', value, name);
  return { root, downloads, store, shown, id, path };
}

test('bounded defaults and exact sequential bytes publish privately; reveal only selects the completed path', async (t) => {
  assert.equal(MAX_FILE_BYTES, 1024 ** 3);
  assert.equal(MAX_CHUNK_BYTES, 256 * 1024);
  assert.equal(MAX_ACTIVE, 8);
  assert.equal(MAX_COMPLETED, 1000);
  const f = await fixture(t),
    id = f.id();
  assert.equal(await f.store.begin(id, 'example.txt', 5), undefined);
  await f.store.append(id, new Uint8Array([1, 2]));
  await assert.rejects(f.store.reveal(id), /DOWNLOAD_NOT_FOUND/);
  await assert.rejects(fs.stat(f.path(id)), { code: 'ENOENT' });
  await f.store.append(id, new Uint8Array([3, 4, 5]));
  assert.equal(await f.store.finish(id), undefined);
  assert.deepEqual(await fs.readFile(f.path(id)), Buffer.from([1, 2, 3, 4, 5]));
  await assert.rejects(fs.stat(f.path(id) + '.part'), { code: 'ENOENT' });
  if (process.platform !== 'win32') {
    assert.equal((await fs.stat(join(f.downloads, 'Trlka', id))).mode & 0o777, 0o700);
    assert.equal((await fs.stat(f.path(id))).mode & 0o777, 0o600);
  }
  assert.equal(await f.store.reveal(id), undefined);
  assert.deepEqual(f.shown, [f.path(id)]);
  await f.store.abort(id);
  assert.deepEqual(await fs.readFile(f.path(id)), Buffer.from([1, 2, 3, 4, 5]));
});

test('invalid identifiers, path traversal, control bytes and oversized names create no files', async (t) => {
  const f = await fixture(t);
  for (const value of ['../file', '/tmp/file', '', 'not-a-uuid'])
    await assert.rejects(f.store.begin(value, 'example.txt', 1), /DOWNLOAD_ID_INVALID/);
  for (const name of [
    '../a',
    '/tmp/a',
    'a/b',
    'a\\b',
    '.',
    '..',
    '',
    '   ',
    'bad\0name',
    'bad\nname',
    'bidi\u202ename',
    'x'.repeat(251),
  ]) {
    await assert.rejects(f.store.begin(f.id(), name, 1), /DOWNLOAD_NAME_INVALID/);
  }
  await assert.rejects(fs.stat(f.downloads), { code: 'ENOENT' });
});

test('expected size validation and exclusive UUID directory prevent overwriting old user files', async (t) => {
  const f = await fixture(t),
    id = f.id();
  for (const size of [0, -1, 1.5, NaN, Infinity, 1024 ** 3 + 1, '10'])
    await assert.rejects(f.store.begin(f.id(), 'example.txt', size), /DOWNLOAD_SIZE_INVALID/);
  await fs.mkdir(join(f.downloads, 'Trlka', id), { recursive: true, mode: 0o700 });
  await fs.writeFile(f.path(id), 'existing user file');
  await assert.rejects(f.store.begin(id, 'example.txt', 1), /DOWNLOAD_EXISTS/);
  assert.equal(await fs.readFile(f.path(id), 'utf8'), 'existing user file');
});

test('active limit counts initializing transfers and rejection leaves the eight originals usable', async (t) => {
  const f = await fixture(t);
  const ids = Array.from({ length: 8 }, f.id);
  const pending = ids.map((id) => f.store.begin(id, 'example.txt', 1));
  await assert.rejects(f.store.begin(f.id(), 'example.txt', 1), /DOWNLOAD_ACTIVE_LIMIT/);
  await Promise.all(pending);
  await Promise.all(ids.map((id) => f.store.abort(id)));
  await f.store.begin(f.id(), 'example.txt', 1);
});

test('one chunk is bounded, total cannot exceed expected bytes and incomplete finish cannot publish', async (t) => {
  const f = await fixture(t),
    id = f.id();
  await f.store.begin(id, 'example.txt', 3);
  for (const chunk of [
    [],
    new ArrayBuffer(1),
    'abc',
    new Uint8Array(0),
    new Uint8Array(MAX_CHUNK_BYTES + 1),
  ]) {
    await assert.rejects(f.store.append(id, chunk), /DOWNLOAD_CHUNK_INVALID/);
  }
  await f.store.append(id, new Uint8Array([1]));
  await assert.rejects(f.store.append(id, new Uint8Array([2, 3, 4])), /DOWNLOAD_TOO_LARGE/);
  await assert.rejects(f.store.finish(id), /DOWNLOAD_INCOMPLETE/);
  await f.store.append(id, new Uint8Array([2, 3]));
  await f.store.finish(id);
  assert.deepEqual(await fs.readFile(f.path(id)), Buffer.from([1, 2, 3]));
});

test('writeAll handles real short writes; concurrent append is rejected instead of accumulating chunks', async (t) => {
  const openFile = async (...args) => {
    const handle = await fs.open(...args);
    return {
      stat: () => handle.stat(),
      sync: () => handle.sync(),
      close: () => handle.close(),
      write: async (buffer, offset, length, position) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return handle.write(buffer, offset, Math.min(2, length), position);
      },
    };
  };
  const f = await fixture(t, { openFile }),
    id = f.id();
  await f.store.begin(id, 'example.txt', 5);
  const first = f.store.append(id, new Uint8Array([1, 2, 3, 4, 5]));
  await assert.rejects(f.store.append(id, new Uint8Array([6])), /DOWNLOAD_BUSY/);
  await first;
  await f.store.finish(id);
  assert.deepEqual(await fs.readFile(f.path(id)), Buffer.from([1, 2, 3, 4, 5]));
});

test('zero-progress write fails finitely and removes only the owned unfinished download', async (t) => {
  const openFile = async (...args) => {
    const handle = await fs.open(...args);
    return {
      stat: () => handle.stat(),
      close: () => handle.close(),
      write: async () => ({ bytesWritten: 0 }),
    };
  };
  const f = await fixture(t, { openFile }),
    id = f.id();
  await f.store.begin(id, 'example.txt', 1);
  await assert.rejects(f.store.append(id, new Uint8Array([1])), /DOWNLOAD_WRITE_FAILED/);
  await assert.rejects(fs.stat(join(f.downloads, 'Trlka', id)), { code: 'ENOENT' });
});

test('no-clobber publication preserves a destination collision and never registers it for reveal', async (t) => {
  const f = await fixture(t),
    id = f.id();
  await f.store.begin(id, 'example.txt', 1);
  await f.store.append(id, new Uint8Array([1]));
  await fs.writeFile(f.path(id), 'foreign destination');
  await assert.rejects(f.store.finish(id), /DOWNLOAD_EXISTS/);
  assert.equal(await fs.readFile(f.path(id), 'utf8'), 'foreign destination');
  await assert.rejects(f.store.reveal(id), /DOWNLOAD_NOT_FOUND/);
});

test('abort waits for an in-flight write and never deletes an unrelated entry', async (t) => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const openFile = async (...args) => {
    const handle = await fs.open(...args);
    return {
      stat: () => handle.stat(),
      close: () => handle.close(),
      write: async (...parameters) => {
        await gate;
        return handle.write(...parameters);
      },
    };
  };
  const f = await fixture(t, { openFile }),
    id = f.id();
  await f.store.begin(id, 'example.txt', 1);
  const foreign = f.path(id, 'keep.txt');
  await fs.writeFile(foreign, 'keep');
  const pending = f.store.append(id, new Uint8Array([1]));
  await new Promise((resolve) => setImmediate(resolve));
  const abort = f.store.abort(id);
  release();
  await Promise.allSettled([pending, abort]);
  assert.equal(await fs.readFile(foreign, 'utf8'), 'keep');
  await assert.rejects(fs.stat(f.path(id) + '.part'), { code: 'ENOENT' });
  await assert.rejects(f.store.finish(id), /DOWNLOAD_NOT_FOUND/);
});

test('completed registry eviction is bounded and does not delete completed user files', async (t) => {
  const f = await fixture(t, { completedLimit: 2 });
  const ids = [f.id(), f.id(), f.id()];
  for (const id of ids) {
    await f.store.begin(id, 'example.txt', 1);
    await f.store.append(id, new Uint8Array([1]));
    await f.store.finish(id);
  }
  await assert.rejects(f.store.reveal(ids[0]), /DOWNLOAD_NOT_FOUND/);
  assert.equal((await fs.stat(f.path(ids[0]))).size, 1);
  await f.store.reveal(ids[2]);
  assert.equal(f.shown.length, 1);
});

test('reveal rejects deleted or replaced completed files and never calls an executable opener', async (t) => {
  const f = await fixture(t),
    id = f.id();
  await f.store.begin(id, 'example.txt', 1);
  await f.store.append(id, new Uint8Array([1]));
  await f.store.finish(id);
  await fs.rename(f.path(id), f.path(id) + '.moved');
  await assert.rejects(f.store.reveal(id), /DOWNLOAD_FILE_MISSING/);
  await fs.writeFile(f.path(id), 'replacement');
  await assert.rejects(f.store.reveal(id), /DOWNLOAD_FILE_MISSING/);
  assert.equal(f.shown.length, 0);
});

test(
  'a symlinked Trlka directory is refused rather than writing outside Downloads',
  { skip: process.platform === 'win32' },
  async (t) => {
    const f = await fixture(t),
      outside = join(f.root, 'outside');
    await fs.mkdir(f.downloads);
    await fs.mkdir(outside);
    await fs.symlink(outside, join(f.downloads, 'Trlka'));
    await assert.rejects(f.store.begin(f.id(), 'example.txt', 1), /DOWNLOAD_PATH_UNSAFE/);
    assert.deepEqual(await fs.readdir(outside), []);
  },
);

test(
  'a cached Trlka directory replaced by a symlink cannot redirect a later download',
  { skip: process.platform === 'win32' },
  async (t) => {
    const f = await fixture(t),
      first = f.id(),
      outside = join(f.root, 'outside');
    await f.store.begin(first, 'example.txt', 1);
    await f.store.append(first, new Uint8Array([1]));
    await f.store.finish(first);
    await fs.mkdir(outside);
    await fs.rename(join(f.downloads, 'Trlka'), join(f.downloads, 'OriginalTrlka'));
    await fs.symlink(outside, join(f.downloads, 'Trlka'));
    await assert.rejects(f.store.begin(f.id(), 'example.txt', 1), /DOWNLOAD_PATH_CHANGED/);
    assert.deepEqual(await fs.readdir(outside), []);
  },
);

test(
  'a replaced unfinished part is never followed or removed as if it were the owned file',
  { skip: process.platform === 'win32' },
  async (t) => {
    const f = await fixture(t),
      id = f.id(),
      outside = join(f.root, 'outside.txt');
    await fs.writeFile(outside, 'untouched');
    await f.store.begin(id, 'example.txt', 1);
    await fs.unlink(f.path(id) + '.part');
    await fs.symlink(outside, f.path(id) + '.part');
    await assert.rejects(f.store.append(id, new Uint8Array([1])), /DOWNLOAD_PATH_CHANGED/);
    assert.equal(await fs.readFile(outside, 'utf8'), 'untouched');
    assert.equal(await fs.readlink(f.path(id) + '.part'), outside);
  },
);

test('all download IPC methods reject untrusted main/child frames before reaching file I/O', async () => {
  const handlers = new Map(),
    calls = [];
  const mainFrame = { url: 'tauri://localhost/index.html' },
    sender = { mainFrame };
  const isTrusted = (event) => event.sender === sender && event.senderFrame === mainFrame;
  const store = Object.fromEntries(
    ['begin', 'append', 'finish', 'abort', 'reveal'].map((name) => [
      name,
      async (...args) => {
        calls.push({ name, args });
      },
    ]),
  );
  registerDownloadHandlers({
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    isTrusted,
    store,
  });
  assert.equal(handlers.size, 5);
  for (const [, handler] of handlers) {
    assert.throws(
      () => handler({ sender, senderFrame: { url: mainFrame.url } }, randomUUID()),
      /DOWNLOAD_UNTRUSTED_WINDOW/,
    );
    assert.throws(
      () => handler({ sender: {}, senderFrame: mainFrame }, randomUUID()),
      /DOWNLOAD_UNTRUSTED_WINDOW/,
    );
    assert.equal(calls.length, 0);
  }
  await handlers.get('trlka:download-reveal')({ sender, senderFrame: mainFrame }, 'known-id');
  assert.deepEqual(calls, [{ name: 'reveal', args: ['known-id'] }]);
});

test('preload exposes only bounded typed chunks and the five registered IPC methods', async () => {
  let api;
  const calls = [];
  vm.runInNewContext(readFileSync(join(__dirname, 'preload.cjs'), 'utf8'), {
    Uint8Array,
    require: (name) => {
      assert.equal(name, 'electron');
      return {
        contextBridge: {
          exposeInMainWorld: (name, value) => {
            assert.equal(name, 'trlkaLinuxDesktop');
            api = value;
          },
        },
        ipcRenderer: {
          invoke: async (...args) => {
            calls.push(args);
          },
        },
      };
    },
  });
  assert.deepEqual(Object.keys(api.downloads), ['begin', 'append', 'finish', 'abort', 'reveal']);
  await assert.rejects(
    api.downloads.append(randomUUID(), new Uint8Array(MAX_CHUNK_BYTES + 1)),
    /DOWNLOAD_CHUNK_INVALID/,
  );
  assert.equal(calls.length, 0);
  await api.downloads.begin('id', 'file.txt', 1);
  await api.downloads.append('id', new Uint8Array([1]));
  await api.downloads.finish('id');
  await api.downloads.abort('id');
  await api.downloads.reveal('id');
  assert.deepEqual(
    calls.map((entry) => entry[0]),
    [
      'trlka:download-begin',
      'trlka:download-append',
      'trlka:download-finish',
      'trlka:download-abort',
      'trlka:download-reveal',
    ],
  );
});
