import { app, BrowserWindow, session } from 'electron';
import type { MediaAccessPermissionRequest } from 'electron';

import {
  BUDDY_ORIGIN,
  isTrustedAudioPermission,
  isTrustedClipboardWritePermission,
  isTrustedNavigation,
} from './permission-policy';

// Microphone access and clipboard writes are granted only when both Electron
// permission paths agree: the synchronous check and the asynchronous request.
function applyPermissionPolicy(): void {
  const buddySession = session.defaultSession;

  buddySession.setPermissionRequestHandler((_contents, permission, callback, details) => {
    const mediaTypes = (details as MediaAccessPermissionRequest).mediaTypes ?? [];
    callback(
      isTrustedAudioPermission({
        permission,
        origin: details.requestingUrl,
        isMainFrame: details.isMainFrame,
        mediaTypes,
      }) ||
        isTrustedClipboardWritePermission({
          permission,
          origin: details.requestingUrl,
          isMainFrame: details.isMainFrame,
        }),
    );
  });

  buddySession.setPermissionCheckHandler((_contents, permission, requestingOrigin, details) => {
    const origin = details.requestingUrl ?? requestingOrigin;
    return (
      isTrustedAudioPermission({
        permission,
        origin,
        isMainFrame: details.isMainFrame,
        // A missing media type means the frame did not disclose video; an explicit
        // `video` or `unknown` type is denied by the policy.
        mediaTypes: [details.mediaType ?? 'audio'],
      }) ||
      isTrustedClipboardWritePermission({
        permission,
        origin,
        isMainFrame: details.isMainFrame,
      })
    );
  });
}

function hardenWindow(win: BrowserWindow): void {
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  const blockUntrustedNavigation = (event: Electron.Event, url: string) => {
    if (!isTrustedNavigation(url)) event.preventDefault();
  };
  win.webContents.on('will-navigate', blockUntrustedNavigation);
  win.webContents.on('will-redirect', blockUntrustedNavigation);
}

function createWindow(): void {
  const win = new BrowserWindow({
    width: 960,
    height: 720,
    minWidth: 480,
    minHeight: 420,
    title: 'Buddy',
    backgroundColor: '#f6f4ef',
    show: false,
    webPreferences: {
      // The renderer is a plain web page: no Node.js, no preload bridge.
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  hardenWindow(win);
  win.once('ready-to-show', () => win.show());
  void win.loadURL(`${BUDDY_ORIGIN}/`);
}

app.whenReady().then(() => {
  applyPermissionPolicy();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
