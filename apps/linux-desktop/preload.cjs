const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('trlkaLinuxDesktop', {
  version: () => ipcRenderer.invoke('trlka:version'),
  downloads: {
    begin: (downloadId, filename, expectedBytes) =>
      ipcRenderer.invoke('trlka:download-begin', downloadId, filename, expectedBytes),
    append: (downloadId, bytes) => {
      if (!(bytes instanceof Uint8Array) || !bytes.byteLength || bytes.byteLength > 256 * 1024) {
        return Promise.reject(new Error('DOWNLOAD_CHUNK_INVALID'));
      }
      return ipcRenderer.invoke('trlka:download-append', downloadId, bytes);
    },
    finish: (downloadId) => ipcRenderer.invoke('trlka:download-finish', downloadId),
    abort: (downloadId) => ipcRenderer.invoke('trlka:download-abort', downloadId),
    reveal: (downloadId) => ipcRenderer.invoke('trlka:download-reveal', downloadId),
  },
  updates: {
    check: () => ipcRenderer.invoke('trlka:update-check'),
    prepare: () => ipcRenderer.invoke('trlka:update-prepare'),
    apply: () => ipcRenderer.invoke('trlka:update-apply'),
    restart: () => ipcRenderer.invoke('trlka:update-restart'),
    onProgress: (onProgress) => {
      const listener = (_event, status) => onProgress(status);
      ipcRenderer.on('trlka:update-progress', listener);
      return () => ipcRenderer.removeListener('trlka:update-progress', listener);
    },
  },
  session: {
    // Keep the envelope intact: Electron otherwise strips custom Error properties across IPC.
    invoke: (command, args) => ipcRenderer.invoke('trlka:session-invoke', command, args),
    onChanged: (onChanged) => {
      const listener = (_event, notice) => onChanged(notice);
      ipcRenderer.on('trlka:session-changed', listener);
      return () => ipcRenderer.removeListener('trlka:session-changed', listener);
    },
    read: () => ipcRenderer.invoke('trlka:session-read'),
    save: (token) => ipcRenderer.invoke('trlka:session-save', token),
    clear: () => ipcRenderer.invoke('trlka:session-clear'),
  },
  notifications: {
    show: (preview) => ipcRenderer.invoke('trlka:notification-show', preview),
    onOpen: (onOpen) => {
      const listener = (_event, chatId) => onOpen(chatId);
      ipcRenderer.on('trlka:notification-open', listener);
      return () => ipcRenderer.removeListener('trlka:notification-open', listener);
    },
  },
  invites: {
    pending: () => ipcRenderer.invoke('trlka:invite-pending'),
    onOpen: (onOpen) => {
      const listener = () => onOpen();
      ipcRenderer.on('trlka:invite-open', listener);
      return () => ipcRenderer.removeListener('trlka:invite-open', listener);
    },
  },
});
