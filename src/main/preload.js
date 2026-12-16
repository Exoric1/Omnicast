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
  deps: () => ipcRenderer.invoke('app:deps'),
  addPaths: (paths) => ipcRenderer.invoke('files:add', paths),
  pickFiles: () => ipcRenderer.invoke('dialog:files'),
  pickFolder: (defaultPath) => ipcRenderer.invoke('dialog:folder', defaultPath),
  start: (payload) => ipcRenderer.invoke('convert:start', payload),
  cancel: () => ipcRenderer.invoke('convert:cancel'),
  reveal: (p) => ipcRenderer.invoke('shell:reveal', p),
  openPath: (p) => ipcRenderer.invoke('shell:open', p),
  tempDir: () => ipcRenderer.invoke('app:tempDir'),

  // --- window actions the in-app header drives -----------------------------
  zoom: (action) => ipcRenderer.invoke('app:zoom', action),
  quit: () => ipcRenderer.invoke('app:quit'),
  diagnostics: () => ipcRenderer.invoke('app:diagnostics'),
  checkForUpdate: () => ipcRenderer.invoke('update:check'),

  // --- folders, presets, settings ------------------------------------------
  pickInputFolder: () => ipcRenderer.invoke('dialog:inputFolder'),
  scanFolder: (config) => ipcRenderer.invoke('queue:scanFolder', config),
  presetList: () => ipcRenderer.invoke('presets:list'),
  presetSave: (data) => ipcRenderer.invoke('presets:save', data),
  presetDelete: (id) => ipcRenderer.invoke('presets:delete', id),
  settings: () => ipcRenderer.invoke('settings:get'),
  setSettings: (patch) => ipcRenderer.invoke('settings:set', patch),
  resetSettings: () => ipcRenderer.invoke('settings:reset'),

  // --- tools ---------------------------------------------------------------
  inspectFile: (p) => ipcRenderer.invoke('tools:inspect', p),
  previewFile: (p) => ipcRenderer.invoke('tools:preview', p),
  pickSave: (options) => ipcRenderer.invoke('tools:pickSave', options),

  // --- everyday tools ------------------------------------------------------
  pdfInfo: (payload) => ipcRenderer.invoke('tools:pdfInfo', payload),
  pdfMerge: (payload) => ipcRenderer.invoke('tools:pdfMerge', payload),
  pdfExtract: (payload) => ipcRenderer.invoke('tools:pdfExtract', payload),
  pdfSplit: (payload) => ipcRenderer.invoke('tools:pdfSplit', payload),
  pdfRotate: (payload) => ipcRenderer.invoke('tools:pdfRotate', payload),
  pdfDelete: (payload) => ipcRenderer.invoke('tools:pdfDelete', payload),
  pdfCompress: (payload) => ipcRenderer.invoke('tools:pdfCompress', payload),
  imageBatch: (payload) => ipcRenderer.invoke('tools:images', payload),
  makeBundle: (payload) => ipcRenderer.invoke('tools:makeBundle', payload),
  docsToText: (payload) => ipcRenderer.invoke('tools:docsToText', payload),
  cancelTool: (id) => ipcRenderer.invoke('tools:cancel', id),
  recent: () => ipcRenderer.invoke('recent:list'),
  recentRemember: (entry) => ipcRenderer.invoke('recent:remember', entry),
  recentClear: () => ipcRenderer.invoke('recent:clear'),

  // --- local data, logs and errors ----------------------------------------
  logInfo: () => ipcRenderer.invoke('log:info'),
  openLog: () => ipcRenderer.invoke('log:open'),
  openLogFolder: () => ipcRenderer.invoke('log:openFolder'),
  clearLogs: () => ipcRenderer.invoke('log:clear'),
  openDataFolder: () => ipcRenderer.invoke('data:openFolder'),
  clearCache: () => ipcRenderer.invoke('data:clearCache'),
  eraseAllData: (payload) => ipcRenderer.invoke('data:eraseAll', payload),
  dataInfo: () => ipcRenderer.invoke('data:info'),
  reportError: (info) => ipcRenderer.invoke('log:renderer', info),

  // --- updates ---
  updateState: () => ipcRenderer.invoke('update:state'),
  downloadUpdate: () => ipcRenderer.invoke('update:download'),
  installUpdate: () => ipcRenderer.invoke('update:install'),
  updateLog: () => ipcRenderer.invoke('update:log'),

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
  onToolProgress: subscribe('tools:progress'),
  onUpdateState: subscribe('update:state'),
  onSettings: subscribe('settings:state'),
  onSettingsProblem: subscribe('settings:problem'),
  onFatal: subscribe('app:fatal'),
});
