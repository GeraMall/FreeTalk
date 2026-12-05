const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const { Buffer } = require('node:buffer');
const { join, resolve } = require('node:path');
const { isUint8Array } = require('node:util/types');

const MAX_FILE_BYTES = 1024 ** 3;
const MAX_CHUNK_BYTES = 256 * 1024;
const MAX_ACTIVE = 8;
const MAX_COMPLETED = 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fail(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
function identifier(value) {
  if (typeof value !== 'string' || !UUID.test(value)) throw fail('DOWNLOAD_ID_INVALID');
  return value.toLowerCase();
}
function filename(value) {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value === '.' ||
    value === '..' ||
    Buffer.byteLength(value, 'utf8') > 250 ||
    Buffer.from(value).toString('utf8') !== value ||
    Array.from(value).some(
      (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
    ) ||
    /[/\\\u202a-\u202e\u2066-\u2069]/.test(value)
  )
    throw fail('DOWNLOAD_NAME_INVALID');
  return value;
}
function same(a, b) {
  return a && b && a.dev === b.dev && a.ino === b.ino;
}
async function statOrNull(path) {
  try {
    return await fs.lstat(path);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function createDownloadStore({
  downloadsPath,
  showItemInFolder,
  completedLimit = MAX_COMPLETED,
  openFile = fs.open,
}) {
  if (
    typeof downloadsPath !== 'string' ||
    !downloadsPath ||
    typeof showItemInFolder !== 'function' ||
    !Number.isSafeInteger(completedLimit) ||
    completedLimit < 1 ||
    completedLimit > MAX_COMPLETED
  ) {
    throw new Error('Invalid native download store configuration');
  }
  const active = new Map();
  const completed = new Map();
  let rootPromise;

  async function rootDirectory() {
    if (!rootPromise) {
      const pending = (async () => {
        await fs.mkdir(resolve(downloadsPath), { recursive: true, mode: 0o700 });
        const downloads = await fs.realpath(downloadsPath);
        const path = join(downloads, 'Trlka');
        try {
          await fs.mkdir(path, { mode: 0o700 });
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
        }
        const identity = await fs.lstat(path);
        if (
          !identity.isDirectory() ||
          identity.isSymbolicLink() ||
          (process.getuid && (identity.uid !== process.getuid() || identity.mode & 0o022))
        ) {
          throw fail('DOWNLOAD_PATH_UNSAFE');
        }
        return { path, identity };
      })();
      rootPromise = pending;
      pending.catch(() => {
        if (rootPromise === pending) rootPromise = undefined;
      });
    }
    return rootPromise;
  }

  async function verifyDirectory(record) {
    const root = await statOrNull(record.root.path);
    const dir = await statOrNull(record.directory);
    if (
      !root?.isDirectory() ||
      !same(root, record.root.identity) ||
      !dir?.isDirectory() ||
      !same(dir, record.directoryIdentity)
    )
      throw fail('DOWNLOAD_PATH_CHANGED');
  }
  async function verifyPart(record) {
    await verifyDirectory(record);
    const part = await statOrNull(record.part);
    if (!part?.isFile() || !same(part, record.fileIdentity)) throw fail('DOWNLOAD_PATH_CHANGED');
    return part;
  }
  async function syncDirectory(path) {
    if (process.platform === 'win32') return; // Actual production host is Linux.
    const handle = await fs.open(path, constants.O_RDONLY | (constants.O_DIRECTORY || 0));
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  }
  async function cleanUnfinished(record) {
    if (record.handle) {
      await record.handle.close().catch(() => undefined);
      record.handle = undefined;
    }
    if (!record.published && record.directoryIdentity) {
      try {
        await verifyDirectory(record);
        const part = await statOrNull(record.part);
        if (part?.isFile() && same(part, record.fileIdentity)) await fs.unlink(record.part);
        // Never recursively remove a directory or delete an unknown entry.
        await fs.rmdir(record.directory).catch((error) => {
          if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
        });
      } catch {
        /* Changed/unknown user data must be preserved. */
      }
    }
    if (active.get(record.id) === record) active.delete(record.id);
  }
  function running(record, operation) {
    if (record.inflight || record.cancelled)
      return Promise.reject(fail(record.cancelled ? 'DOWNLOAD_ABORTED' : 'DOWNLOAD_BUSY'));
    const pending = Promise.resolve().then(operation);
    record.inflight = pending;
    return pending.finally(() => {
      if (record.inflight === pending) record.inflight = undefined;
    });
  }
  function current(id) {
    const record = active.get(identifier(id));
    if (!record) throw fail('DOWNLOAD_NOT_FOUND');
    return record;
  }

  async function begin(id, name, expectedBytes) {
    id = identifier(id);
    name = filename(name);
    if (!Number.isSafeInteger(expectedBytes) || expectedBytes < 0 || expectedBytes > MAX_FILE_BYTES)
      throw fail('DOWNLOAD_SIZE_INVALID');
    if (active.has(id) || completed.has(id)) throw fail('DOWNLOAD_EXISTS');
    if (active.size >= MAX_ACTIVE) throw fail('DOWNLOAD_ACTIVE_LIMIT');
    const record = { id, name, expectedBytes, received: 0, cancelled: false, published: false };
    active.set(id, record);
    return running(record, async () => {
      try {
        record.root = await rootDirectory();
        const rootNow = await fs.lstat(record.root.path);
        if (!rootNow.isDirectory() || !same(rootNow, record.root.identity))
          throw fail('DOWNLOAD_PATH_CHANGED');
        record.directory = join(record.root.path, id);
        record.part = join(record.directory, name + '.part');
        record.final = join(record.directory, name);
        try {
          await fs.mkdir(record.directory, { mode: 0o700 });
        } catch (error) {
          throw fail(error.code === 'EEXIST' ? 'DOWNLOAD_EXISTS' : 'DOWNLOAD_IO_ERROR');
        }
        record.directoryIdentity = await fs.lstat(record.directory);
        await verifyDirectory(record);
        record.handle = await openFile(
          record.part,
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0),
          0o600,
        );
        record.fileIdentity = await record.handle.stat();
        if (record.cancelled) throw fail('DOWNLOAD_ABORTED');
      } catch (error) {
        await cleanUnfinished(record);
        throw error.code?.startsWith('DOWNLOAD_') ? error : fail('DOWNLOAD_IO_ERROR');
      }
    });
  }
  async function append(id, chunk) {
    const record = current(id);
    if (!isUint8Array(chunk) || !chunk.byteLength || chunk.byteLength > MAX_CHUNK_BYTES)
      throw fail('DOWNLOAD_CHUNK_INVALID');
    // Caller must await each append. At most one bounded copied chunk per active transfer.
    if (record.inflight || record.cancelled)
      throw fail(record.cancelled ? 'DOWNLOAD_ABORTED' : 'DOWNLOAD_BUSY');
    const bytes = Buffer.from(chunk);
    return running(record, async () => {
      if (record.received + bytes.length > record.expectedBytes) throw fail('DOWNLOAD_TOO_LARGE');
      try {
        await verifyPart(record);
        let offset = 0;
        while (offset < bytes.length) {
          if (record.cancelled) throw fail('DOWNLOAD_ABORTED');
          const result = await record.handle.write(
            bytes,
            offset,
            bytes.length - offset,
            record.received + offset,
          );
          if (
            !Number.isInteger(result.bytesWritten) ||
            result.bytesWritten <= 0 ||
            result.bytesWritten > bytes.length - offset
          )
            throw fail('DOWNLOAD_WRITE_FAILED');
          offset += result.bytesWritten;
        }
        record.received += bytes.length;
      } catch (error) {
        await cleanUnfinished(record);
        throw error.code?.startsWith('DOWNLOAD_') ? error : fail('DOWNLOAD_IO_ERROR');
      }
    });
  }
  async function finish(id) {
    const record = current(id);
    return running(record, async () => {
      if (record.received !== record.expectedBytes) throw fail('DOWNLOAD_INCOMPLETE');
      try {
        const part = await verifyPart(record);
        if (
          part.size !== record.expectedBytes ||
          (await record.handle.stat()).size !== record.expectedBytes
        )
          throw fail('DOWNLOAD_INCOMPLETE');
        await record.handle.sync();
        await record.handle.close();
        record.handle = undefined;
        if (record.cancelled) throw fail('DOWNLOAD_ABORTED');
        await verifyPart(record);
        // Atomic no-clobber publication, including a destination created by another process.
        await fs.link(record.part, record.final);
        record.published = true;
        completed.set(record.id, record);
        active.delete(record.id);
        while (completed.size > completedLimit) completed.delete(completed.keys().next().value);
        await fs.unlink(record.part);
        await syncDirectory(record.directory);
      } catch (error) {
        await cleanUnfinished(record);
        throw error.code?.startsWith('DOWNLOAD_')
          ? error
          : fail(error.code === 'EEXIST' ? 'DOWNLOAD_EXISTS' : 'DOWNLOAD_IO_ERROR');
      }
    });
  }
  async function abort(id) {
    const record = active.get(identifier(id));
    if (!record) return; // Completed/unknown IDs never cause filesystem deletion.
    record.cancelled = true;
    if (!record.abortPromise)
      record.abortPromise = (async () => {
        await record.inflight?.catch(() => undefined);
        await cleanUnfinished(record);
      })();
    return record.abortPromise;
  }
  async function reveal(id) {
    const record = completed.get(identifier(id));
    if (!record) throw fail('DOWNLOAD_NOT_FOUND');
    try {
      await verifyDirectory(record);
      const actual = await statOrNull(record.final);
      if (!actual?.isFile() || !same(actual, record.fileIdentity))
        throw fail('DOWNLOAD_FILE_MISSING');
      // Selection in the OS file manager only. Never openPath/openExternal/execute.
      await showItemInFolder(record.final);
    } catch (error) {
      throw error.code?.startsWith('DOWNLOAD_') ? error : fail('DOWNLOAD_REVEAL_FAILED');
    }
  }
  return { begin, append, finish, abort, reveal };
}

function registerDownloadHandlers({ ipcMain, isTrusted, store }) {
  for (const name of ['begin', 'append', 'finish', 'abort', 'reveal']) {
    ipcMain.handle('trlka:download-' + name, (event, ...args) => {
      if (!isTrusted(event)) throw fail('DOWNLOAD_UNTRUSTED_WINDOW');
      return store[name](...args);
    });
  }
}

module.exports = {
  createDownloadStore,
  registerDownloadHandlers,
  MAX_FILE_BYTES,
  MAX_CHUNK_BYTES,
  MAX_ACTIVE,
  MAX_COMPLETED,
};
