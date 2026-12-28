'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const subscribe = (channel, callback) => {
  if (typeof callback !== 'function') return () => {};
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
};

contextBridge.exposeInMainWorld('windcrosDesktop', {
  isElectron: true,
  platform: process.platform,
  arch: process.arch,
  versions: { electron: process.versions.electron, chrome: process.versions.chrome },
  windowControl: (action) => ipcRenderer.send('windcros:window-control', String(action)),
  updateDiscordRpc: (enabled, payload) => ipcRenderer.invoke('windcros:discord-rpc', !!enabled, payload),
  getAppVersion: () => ipcRenderer.invoke('windcros:app-version'),
  downloadUpdate: (url) => ipcRenderer.invoke('windcros:download-update', url),
  updateChoice: (auto) => ipcRenderer.send('windcros:update-choice', { auto: !!auto }),
  syncPermissions: (defaults, sites) => ipcRenderer.send('windcros:sync-permissions', defaults, sites),
  onDownloadEvent: (callback) => subscribe('windcros:download', callback),
  controlDownload: (id, action) => ipcRenderer.send('windcros:download-control', { id, action }),
  onOpenUrl: (callback) => subscribe('windcros:open-url', callback),
  onUpdateProgress: (callback) => subscribe('windcros:update-progress', callback),
  openInNewTab: (url) => ipcRenderer.send('windcros:open-in-new-tab', String(url)),
  scanChromeExtensions: () => ipcRenderer.invoke('windcros:extensions-scan'),
  listImportedExtensions: () => ipcRenderer.invoke('windcros:extensions-list'),
  importChromeExtensions: () => ipcRenderer.invoke('windcros:extensions-import'),
  openExtensionOptions: (id) => ipcRenderer.invoke('windcros:extensions-open-options', String(id)),
  onExtensionsProgress: (callback) => subscribe('windcros:extensions-progress', callback),
});
