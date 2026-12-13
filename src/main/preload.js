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

  // --- tools ---------------------------------------------------------------
  inspectFile: (p) => ipcRenderer.invoke('tools:inspect', p),
  scanSim: (dir) => ipcRenderer.invoke('tools:scanSim', dir),
  resizeImages: (payload) => ipcRenderer.invoke('tools:resize', payload),
  buildKneeboard: (payload) => ipcRenderer.invoke('tools:kneeboard', payload),
  pickSave: (options) => ipcRenderer.invoke('tools:pickSave', options),

  // --- everyday tools ------------------------------------------------------
  renamePreview: (payload) => ipcRenderer.invoke('tools:renamePreview', payload),
  renameApply: (payload) => ipcRenderer.invoke('tools:renameApply', payload),
  renameUndo: (payload) => ipcRenderer.invoke('tools:renameUndo', payload),
  findDuplicates: (payload) => ipcRenderer.invoke('tools:duplicates', payload),
  deleteDuplicates: (payload) => ipcRenderer.invoke('tools:duplicatesDelete', payload),
  pdfInfo: (payload) => ipcRenderer.invoke('tools:pdfInfo', payload),
  pdfMerge: (payload) => ipcRenderer.invoke('tools:pdfMerge', payload),
  pdfExtract: (payload) => ipcRenderer.invoke('tools:pdfExtract', payload),
  pdfSplit: (payload) => ipcRenderer.invoke('tools:pdfSplit', payload),
  pdfRotate: (payload) => ipcRenderer.invoke('tools:pdfRotate', payload),
  pdfCompress: (payload) => ipcRenderer.invoke('tools:pdfCompress', payload),
  imageBatch: (payload) => ipcRenderer.invoke('tools:images', payload),
  archiveInspect: (payload) => ipcRenderer.invoke('tools:archiveInspect', payload),
  archiveCreate: (payload) => ipcRenderer.invoke('tools:archiveCreate', payload),
  archiveList: (payload) => ipcRenderer.invoke('tools:archiveList', payload),
  archiveExtract: (payload) => ipcRenderer.invoke('tools:archiveExtract', payload),
  checksums: (payload) => ipcRenderer.invoke('tools:checksums', payload),
  cancelTool: (id) => ipcRenderer.invoke('tools:cancel', id),
  recent: () => ipcRenderer.invoke('recent:list'),
  recentRemember: (entry) => ipcRenderer.invoke('recent:remember', entry),
  recentClear: () => ipcRenderer.invoke('recent:clear'),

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
});
