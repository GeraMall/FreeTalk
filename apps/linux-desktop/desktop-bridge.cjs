const { app, BrowserWindow, ipcMain, Notification, safeStorage, shell } = require('electron');
const { createDownloadStore, registerDownloadHandlers } = require('./download-store.cjs');
const { createSessionVault } = require('./session-vault.cjs');
const { createSessionCoordinator, registerNativeAuthHandlers } = require('./native-auth.cjs');

function registerDesktopBridge(isTrusted) {
  registerDownloadHandlers({
    ipcMain,
    isTrusted,
    store: createDownloadStore({
      downloadsPath: app.getPath('downloads'),
      showItemInFolder: (path) => shell.showItemInFolder(path),
    }),
  });
  const coordinator = createSessionCoordinator({
    vault: createSessionVault({ userData: app.getPath('userData'), safeStorage }),
    onChanged: (notice) => {
      for (const window of BrowserWindow.getAllWindows()) {
        if (window.isDestroyed()) continue;
        const contents = window.webContents;
        if (isTrusted({ sender: contents, senderFrame: contents.mainFrame })) {
          contents.send('trlka:session-changed', notice);
        }
      }
    },
  });
  registerNativeAuthHandlers({ ipcMain, isTrusted, coordinator });
  for (const [channel, operation] of [
    ['trlka:version', () => app.getVersion()],
    ['trlka:session-read', () => coordinator.legacyRead()],
    ['trlka:session-save', (token) => coordinator.legacySave(token)],
    ['trlka:session-clear', () => coordinator.legacyClear()],
  ]) {
    ipcMain.handle(channel, (event, ...args) => {
      if (!isTrusted(event)) throw new Error('Untrusted TRLKA window');
      return operation(...args);
    });
  }

  let chatNotification;
  ipcMain.handle('trlka:notification-show', (event, preview) => {
    if (!isTrusted(event)) throw new Error('Untrusted TRLKA window');
    if (!Notification.isSupported() || !preview) return false;
    const { chatId, senderName, body } = preview;
    if (
      typeof chatId !== 'string' ||
      !chatId ||
      chatId.length > 128 ||
      typeof senderName !== 'string' ||
      typeof body !== 'string'
    ) {
      return false;
    }

    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window || window.isFocused()) return false;
    chatNotification?.close();
    const notification = new Notification({
      title: senderName.slice(0, 120),
      body: body.slice(0, 2_000),
      silent: true,
    });
    chatNotification = notification;
    notification.once('close', () => {
      if (chatNotification === notification) chatNotification = undefined;
    });
    notification.once('click', () => {
      if (window.isDestroyed()) return;
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
      window.webContents.send('trlka:notification-open', chatId);
    });
    notification.show();
    return true;
  });
}

module.exports = { registerDesktopBridge };
