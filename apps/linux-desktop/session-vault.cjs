// Preserve the published Linux safeStorage credential; pending records use a second encrypted file.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

function createSessionVault({ userData, safeStorage }) {
  const directory = path.join(userData, 'session');
  const refreshFile = path.join(directory, 'refresh-token.encrypted');
  const pendingFile = path.join(directory, 'refresh-pending-v1.encrypted');
  function encryptionAvailable() {
    const backend = safeStorage.getSelectedStorageBackend();
    return backend !== 'basic_text' && backend !== 'unknown' && safeStorage.isEncryptionAvailable();
  }
  function checkDirectory(create) {
    if (create) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    let info;
    try {
      info = fs.lstatSync(directory);
    } catch (error) {
      if (!create && error.code === 'ENOENT') return false;
      throw Error();
    }
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      (process.getuid && info.uid !== process.getuid())
    )
      throw Error();
    return true;
  }
  function read(file, limit) {
    if (!checkDirectory(false)) return null;
    let descriptor;
    try {
      descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw Error();
    }
    try {
      const info = fs.fstatSync(descriptor);
      if (!info.isFile() || info.size > 65_536) throw Error();
      if (!encryptionAvailable()) throw Error();
      // Keep the read bounded even if the file grows after fstat.
      const ciphertext = Buffer.alloc(65_537);
      let size = 0;
      while (size < ciphertext.length) {
        const received = fs.readSync(descriptor, ciphertext, size, ciphertext.length - size, null);
        if (received === 0) break;
        size += received;
      }
      if (size > 65_536) throw Error();
      const value = safeStorage.decryptString(ciphertext.subarray(0, size));
      if (typeof value !== 'string' || Buffer.byteLength(value) > limit) throw Error();
      return value;
    } catch {
      throw Error();
    } finally {
      if (descriptor !== undefined) fs.closeSync(descriptor);
    }
  }
  function syncDirectory() {
    // Linux supports fsync on directory descriptors; Windows only runs the portable test suite.
    if (process.platform !== 'linux') return;
    const descriptor = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try {
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
  }
  function write(file, value, limit) {
    if (typeof value !== 'string' || Buffer.byteLength(value) > limit || !encryptionAvailable())
      throw Error();
    checkDirectory(true);
    // Existing directory permissions are tightened without changing the path or keyring entry.
    fs.chmodSync(directory, 0o700);
    const temporary = `${file}.${randomUUID()}.tmp`;
    let descriptor;
    try {
      const ciphertext = safeStorage.encryptString(value);
      if (!Buffer.isBuffer(ciphertext) || ciphertext.length > 65_536) throw Error();
      descriptor = fs.openSync(
        temporary,
        fs.constants.O_WRONLY |
          fs.constants.O_CREAT |
          fs.constants.O_EXCL |
          (fs.constants.O_NOFOLLOW ?? 0),
        0o600,
      );
      fs.writeFileSync(descriptor, ciphertext);
      fs.fsyncSync(descriptor);
      fs.closeSync(descriptor);
      descriptor = undefined;
      fs.renameSync(temporary, file);
      syncDirectory();
    } catch {
      if (descriptor !== undefined) fs.closeSync(descriptor);
      try {
        fs.unlinkSync(temporary);
      } catch {
        /* Only this operation's random temporary file. */
      }
      throw Error();
    }
  }
  function remove(file) {
    if (!checkDirectory(false)) return;
    try {
      fs.unlinkSync(file);
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw Error();
    }
    syncDirectory();
  }
  return {
    readRefresh: () => read(refreshFile, 256),
    writeRefresh: (value) => write(refreshFile, value, 256),
    clearRefresh: () => remove(refreshFile),
    readPending: () => {
      const value = read(pendingFile, 4096);
      return value === null ? null : JSON.parse(value);
    },
    writePending: (value) => write(pendingFile, JSON.stringify(value), 4096),
    clearPending: () => remove(pendingFile),
  };
}

module.exports = { createSessionVault };
