'use strict';

const { contextBridge, ipcRenderer } = require('electron');

let syncInfo = { platform: process.platform, appVersion: '0.0.0', serverUrl: 'http://127.0.0.1:18100', syncRoot: '', watching: false };
try {
  const info = ipcRenderer.sendSync('opendocs:get-info-sync');
  if (info && typeof info === 'object') syncInfo = info;
} catch {
  // 同步信息不可用时退回默认值；getInfo() 仍可异步获取。
}

const invoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args);

contextBridge.exposeInMainWorld('opendocsDesktop', {
  platform: syncInfo.platform || process.platform,
  appVersion: syncInfo.appVersion || '0.0.0',
  serverUrl: syncInfo.serverUrl || 'http://127.0.0.1:18100',
  getInfo: () => invoke('opendocs:get-info'),
  chooseSyncFolder: () => invoke('opendocs:choose-sync-root'),
  syncNow: () => invoke('opendocs:sync-now'),
  startWatch: () => invoke('opendocs:start-watch'),
  stopWatch: () => invoke('opendocs:stop-watch'),
  lastSync: () => invoke('opendocs:last-sync'),
  syncOutput: () => invoke('opendocs:sync-output'),
  onSyncRootChanged: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('opendocs:sync-root-changed', listener);
    return () => ipcRenderer.removeListener('opendocs:sync-root-changed', listener);
  },
  onWatchChanged: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('opendocs:watch-changed', listener);
    return () => ipcRenderer.removeListener('opendocs:watch-changed', listener);
  },
  fs: {
    list: () => invoke('opendocs:fs:list'),
    readText: (path) => invoke('opendocs:fs:read-text', path),
    readBase64: (path) => invoke('opendocs:fs:read-base64', path),
    writeText: (path, content) => invoke('opendocs:fs:write-text', path, content),
    writeBase64: (path, base64) => invoke('opendocs:fs:write-base64', path, base64),
    mkdir: (path) => invoke('opendocs:fs:mkdir', path),
    rename: (from, to) => invoke('opendocs:fs:rename', from, to),
    remove: (path) => invoke('opendocs:fs:remove', path),
    rmdir: (path) => invoke('opendocs:fs:rmdir', path),
    exists: (path) => invoke('opendocs:fs:exists', path),
    stat: (path) => invoke('opendocs:fs:stat', path),
  },
});
