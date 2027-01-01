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
  usable: () => ipcRenderer.invoke('app:usable'),
  deps: () => ipcRenderer.invoke('app:deps'),
  addPaths: (paths) => ipcRenderer.invoke('files:add', paths),
  pickFiles: () => ipcRenderer.invoke('dialog:files'),
  pickFolder: (defaultPath) => ipcRenderer.invoke('dialog:folder', defaultPath),
  start: (payload) => ipcRenderer.invoke('convert:start', payload),
  cancel: () => ipcRenderer.invoke('convert:cancel'),
  restoreSession: () => ipcRenderer.invoke('session:restore'),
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
  recentRememberMany: (entries) => ipcRenderer.invoke('recent:rememberMany', entries),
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

  // --- the 13 extra tools ---------------------------------------------------
  t13: {
    settings: () => ipcRenderer.invoke('t13:settings'),
    folderScan: (p) => ipcRenderer.invoke('t13:folderScan', p),
    folderRun: (p) => ipcRenderer.invoke('t13:folderRun', p),
    contextStatus: () => ipcRenderer.invoke('t13:contextStatus'),
    contextInstall: (p) => ipcRenderer.invoke('t13:contextInstall', p),
    targetEstimate: (p) => ipcRenderer.invoke('t13:targetEstimate', p),
    targetRun: (p) => ipcRenderer.invoke('t13:targetRun', p),
    paste: (p) => ipcRenderer.invoke('t13:paste', p),
    clipboardWrite: (text) => ipcRenderer.invoke('t13:clipboardWrite', text),
    mergeFiles: (p) => ipcRenderer.invoke('t13:mergeFiles', p),
    imageMerge: (p) => ipcRenderer.invoke('t13:imageMerge', p),
    imageSplit: (p) => ipcRenderer.invoke('t13:imageSplit', p),
    screenSources: () => ipcRenderer.invoke('t13:screenSources'),
    selectSource: (id) => ipcRenderer.invoke('t13:selectSource', id),
    recordSave: (p) => ipcRenderer.invoke('t13:recordSave', p),
    recordExport: (p) => ipcRenderer.invoke('t13:recordExport', p),
    audio: (p) => ipcRenderer.invoke('t13:audio', p),
    archiveList: (p) => ipcRenderer.invoke('t13:archiveList', p),
    archiveExtract: (p) => ipcRenderer.invoke('t13:archiveExtract', p),
    packArchive: (p) => ipcRenderer.invoke('t13:packArchive', p),
    pdfInfo: (p) => ipcRenderer.invoke('t13:pdfInfo', p),
    pdfSave: (p) => ipcRenderer.invoke('t13:pdfSave', p),
    imageInfo: (p) => ipcRenderer.invoke('t13:imageInfo', p),
    imageRead: (p) => ipcRenderer.invoke('t13:imageRead', p),
    imageSave: (p) => ipcRenderer.invoke('t13:imageSave', p),
    planRename: (p) => ipcRenderer.invoke('t13:planRename', p),
    applyRename: (p) => ipcRenderer.invoke('t13:applyRename', p),
    videoProbe: (p) => ipcRenderer.invoke('t13:videoProbe', p),
    videoTrim: (p) => ipcRenderer.invoke('t13:videoTrim', p),
    videoJoin: (p) => ipcRenderer.invoke('t13:videoJoin', p),
    shred: (p) => ipcRenderer.invoke('t13:shred', p),
    checksum: (p) => ipcRenderer.invoke('t13:checksum', p),
    cancel: (id) => ipcRenderer.invoke('tools:cancel', id),
    onOpenFiles: subscribe('files:open'),
    onToolProgress: subscribe('tools:progress'),
  },

  // --- the tools added in 1.5.2 --------------------------------------------
  t15: {
    ocr: (p) => ipcRenderer.invoke('t15:ocr', p),
    watchList: () => ipcRenderer.invoke('t15:watchList'),
    watchAdd: (p) => ipcRenderer.invoke('t15:watchAdd', p),
    watchRemove: (p) => ipcRenderer.invoke('t15:watchRemove', p),
    watchStart: () => ipcRenderer.invoke('t15:watchStart'),
    watchStop: () => ipcRenderer.invoke('t15:watchStop'),
    watchClearLog: () => ipcRenderer.invoke('t15:watchClearLog'),
    burnSubs: (p) => ipcRenderer.invoke('t15:burnSubs', p),
    musicRead: (p) => ipcRenderer.invoke('t15:musicRead', p),
    musicSave: (p) => ipcRenderer.invoke('t15:musicSave', p),
    imageCleanup: (p) => ipcRenderer.invoke('t15:imageCleanup', p),
    cancel: (id) => ipcRenderer.invoke('tools:cancel', id),
    onToolProgress: subscribe('tools:progress'),
  },

  // --- the extra engines: ExifTool, qpdf, pdfcpu and Typst -----------------
  extras: {
    metaRead: (p) => ipcRenderer.invoke('x:metaRead', p),
    metaSave: (p) => ipcRenderer.invoke('x:metaSave', p),
    metaStrip: (p) => ipcRenderer.invoke('x:metaStrip', p),
    pdfCheck: (p) => ipcRenderer.invoke('x:pdfCheck', p),
    pdfRepair: (p) => ipcRenderer.invoke('x:pdfRepair', p),
    pdfUnlock: (p) => ipcRenderer.invoke('x:pdfUnlock', p),
    pdfLinearize: (p) => ipcRenderer.invoke('x:pdfLinearize', p),
    pdfMark: (p) => ipcRenderer.invoke('x:pdfMark', p),
    pdfLock: (p) => ipcRenderer.invoke('x:pdfLock', p),
    pdfUnlockPdfcpu: (p) => ipcRenderer.invoke('x:pdfUnlockPdfcpu', p),
    pdfBookmarks: (p) => ipcRenderer.invoke('x:pdfBookmarks', p),
    pdfMerge: (p) => ipcRenderer.invoke('x:pdfMerge', p),
    pdfSplit: (p) => ipcRenderer.invoke('x:pdfSplit', p),
    textToPdf: (p) => ipcRenderer.invoke('x:textToPdf', p),
  },
});
