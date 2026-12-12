'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

/**
 * The renderer gets a deliberately small surface: no Node, no arbitrary IPC.
 * Everything the UI can do is one of the calls below.
 */

function subscribe(channel) {
  return (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  };
}

contextBridge.exposeInMainWorld('omnicast', {
  info: () => ipcRenderer.invoke('app:info'),
  addPaths: (paths) => ipcRenderer.invoke('files:add', paths),
  pickFiles: () => ipcRenderer.invoke('dialog:files'),
  pickFolder: (defaultPath) => ipcRenderer.invoke('dialog:folder', defaultPath),
  start: (payload) => ipcRenderer.invoke('convert:start', payload),
  cancel: () => ipcRenderer.invoke('convert:cancel'),
  reveal: (p) => ipcRenderer.invoke('shell:reveal', p),
  openPath: (p) => ipcRenderer.invoke('shell:open', p),
  tempDir: () => ipcRenderer.invoke('app:tempDir'),

  // --- folders, presets, settings, watch -----------------------------------
  pickInputFolder: () => ipcRenderer.invoke('dialog:inputFolder'),
  scanFolder: (config) => ipcRenderer.invoke('queue:scanFolder', config),
  presetList: () => ipcRenderer.invoke('presets:list'),
  presetSave: (data) => ipcRenderer.invoke('presets:save', data),
  presetDelete: (id) => ipcRenderer.invoke('presets:delete', id),
  settings: () => ipcRenderer.invoke('settings:get'),
  setSettings: (patch) => ipcRenderer.invoke('settings:set', patch),
  watchStart: (config) => ipcRenderer.invoke('watch:start', config),
  watchStop: () => ipcRenderer.invoke('watch:stop'),
  watchState: () => ipcRenderer.invoke('watch:state'),

  // --- updates ---
  updateState: () => ipcRenderer.invoke('update:state'),
  checkForUpdate: () => ipcRenderer.invoke('update:check'),
  downloadUpdate: () => ipcRenderer.invoke('update:download'),
  installUpdate: () => ipcRenderer.invoke('update:install'),
  updateLog: () => ipcRenderer.invoke('update:log'),
  setUpdateFeed: (url) => ipcRenderer.invoke('update:setFeed', url),

  // Drag & drop: Electron resolves the real path for a dropped File object.
  pathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return null;
    }
  },

  onProgress: subscribe('convert:progress'),
  onItem: subscribe('convert:item'),
  onMenu: subscribe('menu:action'),
  onUpdateState: subscribe('update:state'),
  onWatch: subscribe('watch:event'),
  onSettings: subscribe('settings:state'),
  onSettingsProblem: subscribe('settings:problem'),
});
