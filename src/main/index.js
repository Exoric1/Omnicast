'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, Menu, Tray, nativeImage, session } = require('electron');
const path = require('path');
const fsp = require('fs/promises');
const fs = require('fs');
const os = require('os');
const { pathToFileURL, fileURLToPath } = require('url');

const { inspect } = require('../core/convert');
const { resolveDiscPath } = require('../core/disc');
const { allTargets, catalog } = require('../core/formats');
const { ENGINE_INFO } = require('../core/engines');
const { resolveBins } = require('../core/bins');
const { cleanupTemp, tempRoot, ENCODINGS } = require('../core/util');
const { runBatch, writeFailureLog } = require('../core/batch');
const recovery = require('../core/recovery');
const presets = require('../core/presets');
const settingsStore = require('../core/settings');
const folder = require('../core/folder');
const tools = require('./tools');
const everyday = require('./everyday');
const tools13 = require('./tools13');
const tools15 = require('./tools15');
const extras = require('./extras');
const engineExtras = require('../core/extras');
const { renderHtmlToPdf } = require('./printer');
const { runDoctor, formatReport } = require('./doctor');
const cli = require('./cli');
const updater = require('./update');
const log = require('../core/log');
const { toolError } = require('../core/plain-error');
const {
  isPlainObject,
  cleanString,
  cleanPath,
  cleanPathList,
  validateJobsPayload,
  validateToolPayload,
  validateScanFolderPayload,
} = require('../core/validate');

const PROCESS_STARTED = Date.now();
let readyAt = 0;
const RENDERER_PATH = path.join(__dirname, '..', 'renderer', 'index.html');

/** File types the window never launches: programs, scripts and shortcuts. */
const UNSAFE_TO_OPEN = /\.(exe|bat|cmd|com|msi|msp|scr|pif|lnk|url|reg|ps1|psm1|vbs|vbe|js|jse|wsf|wsh|hta|cpl|jar|app|command|sh|scpt|dmg|pkg|appimage|desktop)$/i;

/** The shapes the tool defaults in Settings may hold. */
const SETTINGS_SHAPE = {
  folderBatchRecursive: { type: 'bool' },
  folderBatchKeepTree: { type: 'bool' },
  pasteStripMeta: { type: 'bool' },
  archiveExtractBeside: { type: 'bool' },
  imageEditorStripMeta: { type: 'bool' },
  contextMenuInstalled: { type: 'bool' },
  targetSizeMB: { type: 'int', min: 1, max: 4096 },
  recorderFps: { type: 'int', min: 5, max: 60 },
  recorderGifWidth: { type: 'int', min: 120, max: 1920 },
  recorderGifFps: { type: 'int', min: 5, max: 30 },
  audioLufs: { type: 'int', min: -30, max: -8 },
  imageEditorQuality: { type: 'int', min: 10, max: 100 },
  renamerStart: { type: 'int', min: 0, max: 999999 },
  renamerPad: { type: 'int', min: 1, max: 8 },
  videoCrf: { type: 'int', min: 14, max: 35 },
  shredPasses: { type: 'int', min: 1, max: 7 },
  targetSizeFormat: { type: 'enum', values: ['jpg', 'png', 'webp', 'avif'] },
  pasteFormat: { type: 'enum', values: ['png', 'jpg', 'webp', 'pdf', 'bmp', 'tiff'] },
  audioFormat: { type: 'enum', values: ['mp3', 'm4a', 'wav'] },
  archiveFormat: { type: 'enum', values: ['zip', '7z'] },
  videoTrimMode: { type: 'enum', values: ['auto', 'copy', 'reencode'] },
};

/** @type {BrowserWindow|null} */
let mainWindow = null;
/** The AbortController of the batch in flight, if any. */
let activeBatch = null;
/** Cached settings; the window reads them and changes them. */
let settings = settingsStore.defaults();
let settingsPath = '';
let settingsLoaded = false;
/** Result of the startup image-engine probe (sharp / libvips). */
let sharpState = null;
/** The tray icon, created only when minimise-to-tray is on. */
let tray = null;
let quitting = false;
/** Paths handed to the app by the Explorer / Finder "Convert with Omnicast" entry. */
let pendingOpenPaths = [];
let recordSourceId = '';

/** Deliver paths from the context menu to the window that is already open. */
function sendOpenPaths(paths) {
  const list = (paths || []).filter(Boolean);
  if (!list.length) return;
  pendingOpenPaths.push(...list);
  flushOpenPaths();
}

function flushOpenPaths() {
  if (!pendingOpenPaths.length) return;
  if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.webContents || mainWindow.webContents.isDestroyed()) return;
  if (mainWindow.webContents.isLoading()) return;
  const paths = pendingOpenPaths;
  pendingOpenPaths = [];
  try {
    mainWindow.webContents.send('files:open', paths);
  } catch {
    pendingOpenPaths.push(...paths);
  }
}

// Windows uses this to group taskbar entries and show notifications properly.
app.setAppUserModelId('com.omnicast.app');

// ---------------------------------------------------------------------------
// local logging and error reporting
// ---------------------------------------------------------------------------

/** Keep the rotating log inside this app's own user-data folder. */
function initLogger() {
  try {
    log.configure({ dir: path.join(app.getPath('userData'), 'logs') });
  } catch {
    /* logging unavailable: the app still runs */
  }
  log.timing('startup_begin', 0, { platform: process.platform, version: app.getVersion() });
}

function dataInfo() {
  const userDataDir = app.getPath('userData');
  return {
    userDataDir,
    logsDir: log.getDir() || path.join(userDataDir, 'logs'),
    logFile: log.getFile() || path.join(userDataDir, 'logs', log.FILE_NAME),
    settingsFile: settingsStore.settingsPath(userDataDir),
    cache: 'File inspections are cached in memory only; no inspection cache is written to disk.',
    inspectCache: tools.inspectCache.stats(),
  };
}

/** True only for a file:// URL that points at this app's own renderer. */
function isAppFileUrl(raw) {
  try {
    const u = new URL(String(raw || ''));
    if (u.protocol !== 'file:') return false;
    return path.resolve(fileURLToPath(u)) === path.resolve(RENDERER_PATH);
  } catch {
    return false;
  }
}

/** The app opens external links in the system browser only over HTTPS. */
function isSafeExternalUrl(raw) {
  try {
    const u = new URL(String(raw || ''));
    return u.protocol === 'https:' && Boolean(u.hostname);
  } catch {
    return false;
  }
}

/** IPC messages are accepted only from this app's own top-level renderer. */
function isTrustedSender(event) {
  try {
    const frame = event.senderFrame;
    if (!frame || frame !== event.sender.mainFrame) return false;
    return isAppFileUrl(frame.url);
  } catch {
    return false;
  }
}

/** Pull the file a tool request is about, for a last-resort error message. */
function payloadFile(args) {
  for (const arg of args) {
    if (!arg || typeof arg !== 'object') continue;
    for (const key of ['path', 'file', 'video', 'output', 'outputDir', 'dir', 'subtitle', 'coverPath']) {
      const value = arg[key];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
    if (Array.isArray(arg.paths) && arg.paths.length) return String(arg.paths[0] || '');
  }
  return '';
}

function plainIpcError(channel, args, err) {
  const file = payloadFile(args);
  return toolError(err, {
    action: file ? 'finish that request for' : 'finish',
    file,
    subject: 'that request',
    next: 'try again.',
    tool: String(channel || 'ipc'),
  });
}

/**
 * Wrap an IPC handler with the sender guard and a safe failure value. Every
 * handler in the app goes through this one door.
 */
function handle(channel, fn) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!isTrustedSender(event)) {
      log.warn('ipc_blocked', { channel });
      return { ok: false, error: 'Request blocked: it did not come from the Omnicast window.' };
    }
    try {
      return await fn(event, ...args);
    } catch (err) {
      log.warn('ipc_error', { channel, error: (err && err.message) || String(err) });
      return { ok: false, error: plainIpcError(channel, args, err) };
    }
  });
}

/** Keep the log openable even before the first error line is written. */
function ensureLogFile() {
  const file = log.getFile();
  if (!file) return null;
  try {
    if (!fs.existsSync(file)) log.info('log_started', {});
  } catch {
    /* ignore */
  }
  return file;
}

function notifyFatal(title, detail) {
  // The original text is for the local log only; the window gets one plain
  // sentence it can act on.
  log.error('fatal_error', { title, error: detail });
  const message = 'Omnicast hit an unexpected problem. Open the error log for details, then restart the app.';
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
    try {
      mainWindow.webContents.send('app:fatal', { title, message });
    } catch {
      /* the window is going away */
    }
  }
}

process.on('uncaughtException', (err) => {
  notifyFatal('The main process hit an error', (err && err.message) || String(err));
});
process.on('unhandledRejection', (reason) => {
  notifyFatal('A background action failed', (reason && reason.message) || String(reason));
});

// ---------------------------------------------------------------------------
// window
// ---------------------------------------------------------------------------

/**
 * Open the window.
 *
 * Nothing slow happens before this: the settings file, the update check and the
 * dependency probes all run after the window is up. That is what makes a restart
 * after an update feel instant instead of showing a blank frame.
 */
/**
 * The window icon from this checkout when it has been generated, so a run from
 * source shows the real icon. A packaged build carries its icon in the exe.
 */
function windowIconPath() {
  try {
    const file = path.join(__dirname, '..', '..', 'build', process.platform === 'win32' ? 'icon.ico' : 'icon.png');
    return fs.existsSync(file) ? file : undefined;
  } catch {
    return undefined;
  }
}

function createWindow() {
  // One window, always. A second-instance launch focuses this one, and macOS
  // "activate" does not build another while one is alive.
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    return mainWindow;
  }

  mainWindow = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 880,
    minHeight: 620,
    show: false,
    backgroundColor: '#14161a',
    title: 'Omnicast',
    icon: windowIconPath(),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  mainWindow.on('minimize', (event) => {
    if (settings.minimizeToTray) {
      event.preventDefault();
      mainWindow.hide();
    }
  });
  mainWindow.on('close', (event) => {
    if (settings.minimizeToTray && !quitting) {
      event.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.loadFile(RENDERER_PATH);
  mainWindow.webContents.once('did-finish-load', () => {
    setTimeout(flushOpenPaths, 60);
  });
  mainWindow.once('ready-to-show', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.show();
    log.timing('startup_window_ready', Date.now() - PROCESS_STARTED, {
      sinceReady: readyAt ? Date.now() - readyAt : 0,
    });
  });

  // Opening a link is allowed only over HTTPS and outside the app. Navigation
  // away from the app's own page is refused outright.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalUrl(url)) shell.openExternal(url).catch(() => {});
    else log.warn('navigation_blocked', { reason: 'window open' });
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (isAppFileUrl(url)) return;
    event.preventDefault();
    if (isSafeExternalUrl(url)) shell.openExternal(url).catch(() => {});
    else log.warn('navigation_blocked', { reason: 'will-navigate' });
  });

  if (!app.isPackaged && process.argv.includes('--dev')) mainWindow.webContents.openDevTools({ mode: 'detach' });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
  return mainWindow;
}

/**
 * Everything after the first paint: saved settings, recent files, the update
 * check. Each one pushes its result at the window when it arrives.
 */
function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (app.isReady()) createWindow();
    return;
  }
  mainWindow.show();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
}

/** Create or remove the tray icon to match the saved window setting. */
function applyWindowBehavior() {
  if (settings.minimizeToTray) {
    if (tray) return;
    try {
      const iconPath = path.join(__dirname, '..', 'assets', 'tray.png');
      const icon = nativeImage.createFromPath(iconPath);
      tray = new Tray(icon.isEmpty() ? nativeImage.createEmpty() : icon);
      tray.setToolTip('Omnicast');
      tray.setContextMenu(
        Menu.buildFromTemplate([
          { label: 'Show Omnicast', click: showMainWindow },
          { type: 'separator' },
          {
            label: 'Quit Omnicast',
            click: () => {
              quitting = true;
              app.quit();
            },
          },
        ])
      );
      tray.on('click', showMainWindow);
    } catch {
      tray = null;
    }
  } else if (tray) {
    try {
      tray.destroy();
    } catch {
      /* already gone */
    }
    tray = null;
  }
}

function startBackgroundWork() {
  const settingsStarted = Date.now();
  loadSettings()
    .then(() => {
      applyWindowBehavior();
      broadcastSettings();
      log.timing('settings_load', Date.now() - settingsStarted, {});
      // Watch folders that were running when the app closed start again now
      // that the saved list has been read.
      if (settings.watchRunning) tools15.resumeWatch().catch(() => {});
    })
    .catch((err) => log.warn('settings_load_failed', { error: (err && err.message) || String(err) }));

  const win = mainWindow;
  const updateStarted = Date.now();
  updater
    .init(win)
    .then(() => {
      updater.scheduleAutoCheck();
      log.timing('updater_init', Date.now() - updateStarted, {});
    })
    .catch((err) => log.warn('updater_init_failed', { error: (err && err.message) || String(err) }));

  // The image engine is a native binary shipped beside the archive. When a
  // package is missing it, say so plainly at startup instead of letting every
  // picture conversion fail one at a time.
  const images = probeSharp();
  if (!images.ok) {
    setTimeout(() => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      dialog
        .showMessageBox(mainWindow, {
          type: 'warning',
          title: 'Pictures are unavailable',
          message: 'The image engine (sharp) could not load on this build.',
          detail: images.detail,
          buttons: ['OK'],
          noLink: true,
        })
        .catch(() => {});
    }, 500);
  }
}

/** A plain-English explanation for a missing or unloadable sharp binary. */
function describeSharpFailure(err) {
  const raw = String((err && err.message) || err || '');
  log.error('sharp_probe_failed', { error: raw });
  if (/could not load the "sharp" module|cannot find module|dlopen|mach-o|sharp-darwin|libvips|incompatible architecture/i.test(raw)) {
    return (
      'Pictures are unavailable: this build is missing its image engine for this computer. ' +
      'Reinstall Omnicast from its installer, or open Settings > Run diagnostics for the full detail.'
    );
  }
  return 'Pictures are unavailable: the image engine could not load. Reinstall Omnicast from its installer.';
}

function probeSharp() {
  if (sharpState) return sharpState;
  try {
    const sharp = require('sharp');
    sharpState = {
      ok: true,
      detail: null,
      version: (sharp.versions && sharp.versions.sharp) || null,
      vips: (sharp.versions && sharp.versions.vips) || null,
    };
  } catch (err) {
    const detail = describeSharpFailure(err);
    sharpState = { ok: false, detail, error: String((err && err.message) || err) };
  }
  return sharpState;
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------

/** Ask the user what to do when a result file already exists. */
async function askConflict({ inputPath, candidate }) {
  const res = await dialog.showMessageBox(mainWindow, {
    type: 'question',
    title: 'A file already exists',
    message: `${path.basename(candidate)} is already in this folder.`,
    detail: `Omnicast is converting ${path.basename(inputPath)}. Choose what to do with the existing file.`,
    buttons: ['Keep both (add a number)', 'Overwrite', 'Skip this file'],
    defaultId: 0,
    cancelId: 2,
    noLink: true,
  });
  if (res.response === 1) return 'overwrite';
  if (res.response === 2) return 'skip';
  return 'keep-both';
}

const host = { renderHtmlToPdf, resolveConflict: askConflict };

/** Read the settings once, then keep the cache and the file in step. */
async function loadSettings() {
  settingsPath = app.getPath('userData');
  const loaded = await settingsStore.load(settingsPath);
  settings = loaded.data;
  settingsLoaded = true;
  if (loaded.problem) {
    setTimeout(() => mainWindow?.webContents.send('settings:problem', loaded.problem), 1500);
  }
  return settings;
}

async function saveSettings(patch) {
  settings = await settingsStore.save(settingsPath, { ...settings, ...patch });
  return settings;
}

/** Push a setting change to every open window, with the presets merged. */
function broadcastSettings() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('settings:state', { ...settings, presets: presets.list(settings.presets) });
  }
}

/** Remember a file in the "recent" bar, newest first. */
async function touchRecent(items) {
  const entries = (items || [])
    .filter((i) => i && i.path && !i.isFolder)
    .map((i) => ({ path: i.path, name: i.name, format: i.format || null, target: i.target || '' }));
  if (!entries.length) return;
  const merged = tools.mergeRecent(settings.recent, entries);
  await saveSettings({ recent: merged }).catch(() => {});
  broadcastSettings();
}

/**
 * What each bundled component is for, in words, and whether it works.
 *
 * This is the honest replacement for a row of coloured dots: the user can see
 * what lost the ability to convert what, and only a real failure is a warning.
 */
async function dependencyStatus() {
  const bins = resolveBins();

  const check = (name) => {
    try {
      // These are pure JavaScript packages; resolving the entry point proves
      // the module is in the package without loading (and blocking startup for)
      // hundreds of milliseconds of Excel/PDF code. A runtime failure is still
      // reported plainly by the tool that needs it.
      require.resolve(name);
      return { ok: true, detail: null };
    } catch (err) {
      log.error('dependency_probe_failed', { component: name, error: (err && err.message) || String(err) });
      return { ok: false, detail: 'This build is missing part of it. Reinstall Omnicast from its installer.' };
    }
  };

  const images = probeSharp();
  const office = check('docx');
  const spreadsheets = check('exceljs');
  const pdf = check('pdf-lib');
  const extraBins = engineExtras.available();
  const heifDec = process.platform === 'darwin' ? fs.existsSync('/usr/bin/sips') : fs.existsSync(path.join(engineExtras.rootDir(), 'heif-dec.exe'));
  const perlForExif = process.platform !== 'darwin' || fs.existsSync('/usr/bin/perl');
  const extraProbes = [
    { name: 'ExifTool', ok: Boolean(extraBins.exiftool) && perlForExif },
    { name: 'qpdf', ok: Boolean(extraBins.qpdf) },
    { name: 'pdfcpu', ok: Boolean(extraBins.pdfcpu) },
    { name: 'Typst', ok: Boolean(extraBins.typst) },
    { name: 'oxipng', ok: Boolean(extraBins.oxipng) },
    { name: 'resvg', ok: Boolean(extraBins.resvg) },
    { name: 'libheif', ok: Boolean(extraBins.heicOutput && heifDec) },
    { name: 'JPEG XL', ok: check('@jsquash/jxl').ok },
    { name: '7-Zip', ok: check('7zip-bin').ok },
    { name: 'Tesseract OCR', ok: check('tesseract.js').ok },
  ];
  const missingExtras = extraProbes.filter((p) => !p.ok).map((p) => p.name);

  return [
    {
      id: 'ffmpeg',
      label: 'Audio and video',
      purpose: 'Converts and trims video and audio, pulls frames out of a clip, and writes MP4, MKV, MP3, WAV and the rest.',
      ok: Boolean(bins.ffmpeg),
      detail: bins.ffmpeg ? 'Ready.' : 'The audio and video engine is missing, so audio and video cannot be converted. Reinstall Omnicast from its installer.',
    },
    {
      id: 'images',
      label: 'Pictures',
      purpose: 'Resizes and converts PNG, JPEG, WebP, AVIF, HEIC, GIF, TIFF, BMP, SVG, JPEG XL, EXR and HDR.',
      ok: images.ok,
      detail: images.ok ? 'Ready.' : images.detail,
    },
    {
      id: 'dds',
      label: 'Simulator textures',
      purpose: 'Reads DDS liveries and textures so they can be exported as PNG or JPEG.',
      ok: true,
      detail: 'Ready. This reader is built into Omnicast.',
    },
    {
      id: 'pdf',
      label: 'PDF pages',
      purpose: 'Assembles images, text and databases into PDF, reads a PDF back as text or pictures, and edits PDF pages.',
      ok: pdf.ok,
      detail: pdf.ok ? 'Ready.' : pdf.detail,
    },
    {
      id: 'office',
      label: 'Office documents and books',
      purpose: 'Reads Word, Excel, EPUB, RTF and OpenDocument files, and writes Word, EPUB and OpenDocument.',
      ok: office.ok && spreadsheets.ok,
      detail: office.ok && spreadsheets.ok ? 'Ready.' : office.detail || spreadsheets.detail,
    },
    {
      id: 'extras',
      label: 'Extra engines',
      purpose: 'Metadata editing, PDF repair and locking, text to PDF, HEIC, lossless PNG shrinking, SVG rendering, archives and OCR.',
      ok: missingExtras.length === 0,
      detail: missingExtras.length
        ? `Missing or not working: ${missingExtras.join(', ')}. Reinstall Omnicast from its installer.`
        : 'Ready.',
    },
  ];
}

function registerIpc() {
  handle('app:info', () => {
    const bins = resolveBins();
    return {
      logPath: log.getFile() || '',
      logsDir: log.getDir() || '',
      version: app.getVersion(),
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      platform: process.platform,
      ffmpeg: Boolean(bins.ffmpeg),
      ffmpegError: bins.ffmpegError ? 'The audio and video engine is unavailable. Reinstall Omnicast from its installer.' : null,
      imageEngine: (() => {
        const s = probeSharp();
        return { ok: s.ok, detail: s.detail };
      })(),
      formats: allTargets(process.platform),
      catalog: catalog(process.platform),
      engineInfo: ENGINE_INFO,
      encodings: ENCODINGS,
      homeDir: app.getPath('desktop'),
      downloadsDir: app.getPath('downloads'),
      picturesDir: app.getPath('pictures'),
      musicDir: app.getPath('music'),
      videosDir: app.getPath('videos'),
      documentsDir: app.getPath('documents'),
    };
  });

  handle('app:deps', () => dependencyStatus());

  // The window reports when the first usable screen (title, catalogue, queue)
  // is on screen. It is a local timing line only; no user data is included.
  handle('app:usable', () => {
    log.timing('startup_usable', Date.now() - PROCESS_STARTED, {});
    return true;
  });

  // --- window chrome the in-app header drives ------------------------------
  handle('app:zoom', (_e, action) => {
    const allowed = new Set(['in', 'out', 'reset', 'fullscreen']);
    if (!allowed.has(action)) throw new Error('Unknown window action.');
    const win = BrowserWindow.getFocusedWindow() || mainWindow;
    if (!win || win.isDestroyed()) return 0;
    const wc = win.webContents;
    if (action === 'in') wc.setZoomLevel(Math.min(4, wc.getZoomLevel() + 0.5));
    else if (action === 'out') wc.setZoomLevel(Math.max(-3, wc.getZoomLevel() - 0.5));
    else if (action === 'reset') wc.setZoomLevel(0);
    else if (action === 'fullscreen') win.setFullScreen(!win.isFullScreen());
    return wc.getZoomLevel();
  });

  handle('app:quit', () => {
    app.quit();
    return true;
  });

  handle('files:add', async (_e, paths) => {
    const rawList = Array.isArray(paths) ? paths : [paths];
    const list = cleanPathList(rawList, { field: 'paths', limit: 5000 });
    const out = [];
    for (let index = 0; index < list.length; index += 1) {
      const raw = list[index];
      // Let the window paint its loading state and stay responsive on a big drop.
      if (index > 0 && index % 20 === 0) await new Promise((resolve) => setImmediate(resolve));
      // A dropped Blu-ray or DVD folder is resolved to the movie inside it, so
      // the queue holds a real file instead of an unreadable directory. Plain
      // files only need one async stat, which leaves the main thread free.
      let st = null;
      try {
        st = await fsp.stat(raw);
      } catch {
        st = null;
      }
      let discClip = null;
      if (st && st.isDirectory()) {
        discClip = resolveDiscPath(raw);
        if (!discClip) {
          out.push({ path: raw, name: path.basename(raw), isFolder: true, targets: [] });
          continue;
        }
      }
      const p = discClip || raw;
      try {
        out.push(discClip ? { ...inspect(p), fromFolder: raw } : inspect(p));
      } catch (err) {
        out.push({ path: p, name: path.basename(p), error: toolError(err, { action: 'read', file: p, next: 'try another copy or check that it is not open in another program.', tool: 'add_paths' }), targets: [] });
      }
    }
    await touchRecent(out);
    return out;
  });

  handle('dialog:files', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Add files to convert',
      properties: ['openFile', 'multiSelections'],
      buttonLabel: 'Add',
    });
    if (res.canceled) return [];
    const items = [];
    for (let index = 0; index < res.filePaths.length; index += 1) {
      if (index > 0 && index % 20 === 0) await new Promise((resolve) => setImmediate(resolve));
      items.push(inspect(res.filePaths[index]));
    }
    await touchRecent(items);
    return items;
  });

  handle('dialog:folder', async (_e, defaultPath) => {
    const start = defaultPath
      ? cleanPath(defaultPath, { field: 'defaultPath' })
      : app.getPath('downloads');
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Choose an output folder',
      defaultPath: start,
      properties: ['openDirectory', 'createDirectory'],
      buttonLabel: 'Use this folder',
    });
    if (res.canceled) return null;
    return res.filePaths[0];
  });

  /**
   * Run a batch.
   *
   * Several files may be in flight at once, so progress and results are sent
   * per job id rather than by position: the window can update the row that is
   * actually moving, and a file that finishes early does not have to wait for
   * the one before it.
   */
  handle('convert:start', async (event, rawPayload) => {
    const payload = validateJobsPayload(rawPayload);
    const controller = new AbortController();
    activeBatch = controller;
    // An update must not replace the app mid-batch; the updater waits for this
    // to clear before it installs.
    updater.setConversionBusy(true);

    const userDataDir = app.getPath('userData');
    let journalOn = false;
    try {
      recovery.begin(userDataDir, {
        startedAt: Date.now(),
        tempRoot: tempRoot(),
        outputDir: payload.outputDir || '',
        jobs: payload.jobs || [],
      });
      journalOn = true;
    } catch {
      /* the batch still runs without a recovery journal */
    }
    const onScratch = (part) => {
      if (journalOn) recovery.append(userDataDir, { type: 'part', path: part });
    };

    const live = () => !event.sender.isDestroyed();
    const send = (channel, data) => {
      if (live()) event.sender.send(channel, data);
    };

    const onProgress = (job, fraction, note, info) => {
      send('convert:progress', {
        id: job?.id ?? null,
        progress: fraction,
        note: note || null,
        info: info || null,
        name: job?.inputPath ? path.basename(job.inputPath) : null,
      });
    };

    const onItem = (r) => {
      const result = {
        ok: Boolean(r.ok),
        skipped: Boolean(r.skipped),
        cancelled: Boolean(r.cancelled),
        outputs: r.outputs || [],
        primary: r.primary || null,
        plan: r.plan || [],
        error: r.ok ? null : r.error,
        code: r.code || null,
        elapsedMs: r.elapsedMs || 0,
        retried: Boolean(r.retried),
      };
      // Record the result before telling the window, so a kill right after a
      // finished row cannot lose that file from the recovered queue.
      if (journalOn) recovery.append(userDataDir, { type: 'result', id: r.job?.id ?? null, result });
      send('convert:item', { id: r.job?.id ?? null, ...result });
    };

    try {
      const { results, summary } = await runBatch(payload.jobs || [], {
        concurrency: payload.concurrency,
        signal: controller.signal,
        host,
        onProgress,
        onItem,
        onScratch,
        stopOnError: Boolean(payload.stopOnError),
      });

      // The failure log lands beside the results, so it is found where the user
      // is already looking.
      let failureLog = null;
      if (summary.failed > 0) {
        const dir =
          payload.failureLogDir ||
          (results.find((r) => r.job?.outputDir)?.job.outputDir ?? '') ||
          app.getPath('documents');
        failureLog = await writeFailureLog(path.join(dir, 'omnicast-failures.txt'), {
          results,
          summary,
          label: `${payload.jobs?.length || 0} files`,
        }).catch(() => null);
      }

      return { ok: true, results, summary, failureLog };
    } catch (err) {
      log.error('conversion_batch_failed', { error: err.message });
      return { ok: false, error: toolError(err, { action: 'finish', subject: 'the batch', next: 'try again with fewer files or check the log.', tool: 'batch' }), results: [], summary: null };
    } finally {
      activeBatch = null;
      updater.setConversionBusy(false);
      if (journalOn) recovery.clear(userDataDir);
    }
  });

  /**
   * Rebuild the queue after a crash mid-batch.
   *
   * Finished files keep their Done state (only when their result still exists
   * on disk), interrupted and pending files come back Ready, and scratch files
   * from the dead run are removed. Nothing that finished is ever reported as
   * failed.
   */
  handle('session:restore', async () => {
    const loaded = recovery.read(app.getPath('userData'));
    if (!loaded) return { ok: true, items: [], notice: null, summary: null, ui: null };

    let jobs = [];
    try {
      jobs = validateJobsPayload({ jobs: loaded.header.jobs || [], concurrency: 1, failureLogDir: '' }).jobs;
    } catch {
      jobs = [];
    }
    if (!jobs.length) {
      await recovery.cleanupStale(loaded);
      recovery.clear(app.getPath('userData'));
      return { ok: true, items: [], notice: null, summary: null, ui: null };
    }

    const items = [];
    let doneCount = 0;
    let skippedCount = 0;
    let failedCount = 0;
    let readyCount = 0;

    for (let index = 0; index < jobs.length; index += 1) {
      if (index > 0 && index % 20 === 0) await new Promise((resolve) => setImmediate(resolve));
      const job = jobs[index];
      let info;
      try {
        info = inspect(job.inputPath);
      } catch (err) {
        info = {
          path: job.inputPath,
          name: path.basename(job.inputPath),
          dir: path.dirname(job.inputPath),
          targets: [],
          error: toolError(err, { action: 'read', file: job.inputPath, next: 'try another copy or check that it is not open in another program.', tool: 'recover' }),
        };
      }
      const saved = job.id !== undefined && job.id !== null ? loaded.results.get(String(job.id)) : null;
      let status = 'ready';
      let error = info.error || null;
      let outputs = [];
      let plan = [];
      let progress = 0;

      if (saved) {
        if (saved.ok) {
          const existing = (saved.outputs || []).filter((p) => {
            try {
              const st = fs.statSync(p);
              return st.isFile() && st.size > 0;
            } catch {
              return false;
            }
          });
          if (existing.length) {
            status = 'done';
            outputs = existing;
            plan = saved.plan || [];
            progress = 1;
            error = null;
            doneCount += 1;
          } else {
            // The result was moved or deleted outside Omnicast. Ready, never failed.
            status = 'ready';
            error = null;
            readyCount += 1;
          }
        } else if (saved.skipped) {
          status = 'skipped';
          error = saved.error || 'Skipped — a file with that name already exists.';
          skippedCount += 1;
        } else if (saved.cancelled) {
          status = 'ready';
          error = null;
          readyCount += 1;
        } else {
          status = 'error';
          error = saved.error || 'Conversion failed.';
          failedCount += 1;
        }
      } else if (info.error) {
        status = 'error';
        failedCount += 1;
      } else {
        status = 'ready';
        readyCount += 1;
      }

      items.push({
        ...info,
        saveTarget: job.targetFormat,
        jobOutputDir: job.outputDir || '',
        inputPaths: job.inputPaths && job.inputPaths.length > 1 ? job.inputPaths : undefined,
        restored: { jobId: job.id ?? null, status, error, outputs, plan, progress },
      });
    }

    await recovery.cleanupStale(loaded);
    recovery.clear(app.getPath('userData'));
    log.info('session_recovered', {
      jobs: jobs.length,
      done: doneCount,
      skipped: skippedCount,
      failed: failedCount,
      ready: readyCount,
    });

    const parts = [`kept ${doneCount} finished file${doneCount === 1 ? '' : 's'}`];
    if (skippedCount) parts.push(`kept ${skippedCount} skipped`);
    if (failedCount) parts.push(`kept ${failedCount} failed`);
    parts.push(`put ${readyCount} file${readyCount === 1 ? '' : 's'} back in the queue ready to convert again`);
    const notice = `Omnicast closed during a batch, so it ${parts.join(', ')}.`;
    return {
      ok: true,
      items,
      notice,
      summary: { total: jobs.length, done: doneCount, skipped: skippedCount, failed: failedCount, ready: readyCount },
      ui: { outputDir: typeof loaded.header.outputDir === 'string' ? loaded.header.outputDir : '' },
    };
  });

  handle('convert:cancel', () => {
    // Aborting the signal kills the ffmpeg child process and stops any engine
    // between steps; no further job is started.
    if (activeBatch) activeBatch.abort();
    return true;
  });

  handle('shell:reveal', (_e, p) => {
    const target = cleanPath(p, { field: 'path' });
    shell.showItemInFolder(target);
    return true;
  });

  handle('shell:open', async (_e, p) => {
    const target = cleanPath(p, { field: 'path' });
    // A folder or a document opens in its usual program. A program or script
    // is never launched from the window: it is shown in its folder instead.
    let isFolder = false;
    try {
      isFolder = (await fsp.stat(target)).isDirectory();
    } catch {
      isFolder = false;
    }
    if (!isFolder && UNSAFE_TO_OPEN.test(target)) {
      shell.showItemInFolder(target);
      return 'Omnicast does not open programs or scripts. It showed the file in its folder instead.';
    }
    const err = await shell.openPath(target);
    if (!err) return true;
    return toolError(err, { action: 'open', file: target, next: 'check that it still exists, then try again.', tool: 'shell' });
  });

  handle('app:tempDir', () => os.tmpdir());

  // --- presets, settings, folders ------------------------------------------
  handle('presets:list', () => presets.list(settings.presets));

  handle('presets:save', async (_e, rawData) => {
    try {
      const data = validateToolPayload(rawData || {});
      const built = presets.fromCurrent(data.name, data.target, data.options);
      const clash = presets.builtins().find((p) => p.id === built.id || p.name.toLowerCase() === built.name.toLowerCase());
      if (clash) return { ok: false, error: `"${clash.name}" is a built-in preset. Choose another name.` };
      const others = (settings.presets || []).filter(
        (p) => p.id !== built.id && String(p.name || '').toLowerCase() !== built.name.toLowerCase()
      );
      await saveSettings({ presets: [...others, built] });
      broadcastSettings();
      return { ok: true, preset: built, presets: presets.list(settings.presets) };
    } catch (err) {
      return { ok: false, error: toolError(err, { action: 'save', subject: 'that preset', next: 'choose another name or try again.', tool: 'presets' }) };
    }
  });

  handle('presets:delete', async (_e, id) => {
    const targetId = cleanString(id, { field: 'preset id', max: 80 });
    const next = (settings.presets || []).filter((p) => p.id !== targetId);
    await saveSettings({ presets: next });
    broadcastSettings();
    return { ok: true, presets: presets.list(settings.presets) };
  });

  handle('settings:get', () => ({
    ...settings,
    presets: presets.list(settings.presets),
    settingsLoaded,
  }));

  handle('settings:set', async (_e, patch) => {
    if (!isPlainObject(patch)) throw new Error('Settings must be an object.');
    const next = {};
    if (Number.isFinite(Number(patch.concurrency))) next.concurrency = Number(patch.concurrency);
    if (typeof patch.lastOutputDir === 'string') next.lastOutputDir = cleanPath(patch.lastOutputDir, { field: 'lastOutputDir', allowEmpty: true });
    if (typeof patch.defaultOutputDir === 'string') next.defaultOutputDir = cleanPath(patch.defaultOutputDir, { field: 'defaultOutputDir', allowEmpty: true });
    if (typeof patch.textEncoding === 'string') next.textEncoding = cleanString(patch.textEncoding, { field: 'textEncoding', max: 32 });
    if (typeof patch.lineEnding === 'string') next.lineEnding = cleanString(patch.lineEnding, { field: 'lineEnding', max: 16 });
    if (patch && typeof patch.askWhereToSave === 'boolean') next.askWhereToSave = patch.askWhereToSave;
    if (patch && ['rename', 'overwrite', 'ask'].includes(patch.conflictBehavior)) next.conflictBehavior = patch.conflictBehavior;
    if (patch && Number.isFinite(Number(patch.imageQuality))) next.imageQuality = Number(patch.imageQuality);
    if (patch && ['high', 'balanced', 'small'].includes(patch.pdfCompression)) next.pdfCompression = patch.pdfCompression;
    if (patch && typeof patch.keepExif === 'boolean') next.keepExif = patch.keepExif;
    if (patch && typeof patch.minimizeToTray === 'boolean') next.minimizeToTray = patch.minimizeToTray;
    if (patch && typeof patch.showUpdatePrompt === 'boolean') next.showUpdatePrompt = patch.showUpdatePrompt;
    for (const key of Object.keys(SETTINGS_SHAPE)) {
      if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
      const shape = SETTINGS_SHAPE[key];
      const value = patch[key];
      if (shape.type === 'bool') {
        if (typeof value === 'boolean') next[key] = value;
      } else if (shape.type === 'int') {
        const n = Number(value);
        if (Number.isFinite(n)) next[key] = Math.min(shape.max, Math.max(shape.min, Math.round(n)));
      } else if (shape.type === 'enum') {
        if (shape.values.includes(value)) next[key] = value;
      }
    }
    if (Object.keys(next).length) {
      await saveSettings(next);
      applyWindowBehavior();
      broadcastSettings();
    }
    return { ...settings, presets: presets.list(settings.presets) };
  });

  handle('settings:reset', async () => {
    const base = settingsStore.defaults();
    settings = await settingsStore.save(settingsPath, {
      ...base,
      presets: settings.presets,
      recent: settings.recent,
    });
    applyWindowBehavior();
    broadcastSettings();
    return { ...settings, presets: presets.list(settings.presets) };
  });

  /** Pick a folder to add to the queue. */
  handle('dialog:inputFolder', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Add a folder',
      properties: ['openDirectory'],
      buttonLabel: 'Add this folder',
    });
    return res.canceled ? null : res.filePaths[0];
  });

  /** Expand a folder into the files it holds, with the tree information kept. */
  handle('queue:scanFolder', async (_e, rawPayload) => {
    const config = validateScanFolderPayload(rawPayload);
    const root = config.dir;
    if (!root) return { root: '', files: [], skipped: [], truncated: false };
    try {
      const plan = await folder.planFolder(
        {
          root,
          target: config.target || '',
          outputDir: config.outputDir || '',
          keepTree: config.keepTree,
          skipExisting: false, // decided when converting, so it stays true later
          recursive: config.recursive,
        },
        inspect
      );
      const files = plan.jobs.map((j) => ({ ...inspect(j.inputPath), relDir: j.relDir }));
      return { root, files, skipped: plan.skipped, truncated: plan.truncated };
    } catch (err) {
      return { root, files: [], skipped: [], truncated: false, error: toolError(err, { action: 'open the folder', file: root, next: 'check that it can still be read, then try again.', tool: 'folder_scan' }) };
    }
  });

  // --- tools ---------------------------------------------------------------
  handle('tools:inspect', async (_e, p) => {
    try {
      const target = cleanPath(p, { field: 'path' });
      return { ok: true, info: await tools.inspectFile(target) };
    } catch (err) {
      return { ok: false, error: toolError(err, { action: 'inspect', file: target, next: 'try another copy of the file.', tool: 'inspector' }) };
    }
  });

  handle('tools:preview', async (_e, p) => {
    try {
      const target = cleanPath(p, { field: 'path' });
      return await tools.previewFile(target);
    } catch (err) {
      return { ok: false, error: toolError(err, { action: 'preview', file: target, next: 'try another copy of the file.', tool: 'inspector' }), kind: 'none' };
    }
  });

  // --- everyday tools ------------------------------------------------------
  // Long work gets a run id from the window, so it can report progress and be
  // stopped without waiting for the answer to come back.
  const long = (fn) => async (event, rawPayload) => {
    const payload = validateToolPayload(rawPayload || {});
    const run = everyday.beginRun(payload.runId, (p) => {
      if (!event.sender.isDestroyed()) event.sender.send('tools:progress', p);
    });
    try {
      return await fn(payload, run);
    } catch (err) {
      const file = payloadFile([rawPayload]);
      return { ok: false, error: toolError(err, { action: file ? 'finish that job for' : 'finish that job', file, subject: 'that job', next: 'try again.', tool: 'tool' }) };
    } finally {
      run.end();
    }
  };

  const quick = (fn) => async (_e, rawPayload) => {
    try {
      const payload = validateToolPayload(rawPayload || {});
      return await fn(payload);
    } catch (err) {
      const file = payloadFile([rawPayload]);
      return { ok: false, error: toolError(err, { action: file ? 'finish that request for' : 'finish that request', file, subject: 'that request', next: 'try again.', tool: 'tool' }) };
    }
  };

  handle('tools:pdfInfo', quick((payload) => everyday.pdfInfo(payload)));
  handle('tools:pdfMerge', quick((payload) => everyday.pdfMerge(payload)));
  handle('tools:pdfExtract', quick((payload) => everyday.pdfExtract(payload)));
  handle('tools:pdfSplit', quick((payload) => everyday.pdfSplit(payload)));
  handle('tools:pdfRotate', quick((payload) => everyday.pdfRotate(payload)));
  handle('tools:pdfDelete', quick((payload) => everyday.pdfDeletePages(payload)));
  handle('tools:pdfCompress', quick((payload) => everyday.pdfCompress(payload)));
  handle('tools:images', long((payload, run) => everyday.imageBatch(payload, run)));
  handle('tools:makeBundle', long((payload, run) => everyday.makeBundle(payload, run, { host })));
  handle('tools:docsToText', long((payload, run) => everyday.documentsToText(payload, run, { host })));
  handle('tools:cancel', (_e, id) => everyday.cancelRun(id));

  // --- the extra engines: ExifTool, qpdf, pdfcpu and Typst ------------------
  extras.registerIpc({ handle, quick });

  // --- the 13 extra tools ---------------------------------------------------
  handle('t13:selectSource', (_e, id) => {
    recordSourceId = cleanString(id, { field: 'source', max: 200, allowEmpty: true });
    return true;
  });
  tools13.registerIpc({
    handle,
    long,
    quick,
    host,
    getSettings: () => settings,
  });

  // --- the 1.5.2 tools: OCR, watch folders, subtitle burn, tags, cleanup ---
  tools15.registerIpc({
    handle,
    long,
    quick,
    host,
    getSettings: () => settings,
    setSettings: async (patch) => {
      await saveSettings(patch);
      broadcastSettings();
      return settings;
    },
  });

  handle('tools:pickSave', async (_e, rawOptions) => {
    const options = validateToolPayload(rawOptions || {});
    const res = await dialog.showSaveDialog(mainWindow, {
      title: options.title || 'Save as',
      defaultPath: options.defaultPath || app.getPath('documents'),
      filters: options.filters || [{ name: 'PDF', extensions: ['pdf'] }],
      buttonLabel: 'Save',
    });
    return res.canceled ? null : res.filePath;
  });

  handle('recent:list', () =>
    (settings.recent || []).map((entry) => ({ ...entry, missing: !tools.existsNow(entry.path) }))
  );

  const cleanRecentEntry = (rawEntry) => {
    if (!isPlainObject(rawEntry)) throw new Error('Recent file entry must be an object.');
    return {
      path: cleanPath(rawEntry.path, { field: 'recent path' }),
      name: typeof rawEntry.name === 'string' ? cleanString(rawEntry.name, { field: 'name', max: 260, allowEmpty: true }) : '',
      format: typeof rawEntry.format === 'string' ? cleanString(rawEntry.format, { field: 'format', max: 32, allowEmpty: true }) : null,
      target: typeof rawEntry.target === 'string' ? cleanString(rawEntry.target, { field: 'target', max: 32, allowEmpty: true }) : '',
    };
  };

  handle('recent:remember', async (_e, rawEntry) => {
    const entry = cleanRecentEntry(rawEntry);
    const merged = tools.mergeRecent(settings.recent, [entry]);
    await saveSettings({ recent: merged }).catch(() => {});
    broadcastSettings();
    return true;
  });

  // A finished batch remembers its files in one write, not one per row.
  handle('recent:rememberMany', async (_e, rawEntries) => {
    if (!Array.isArray(rawEntries)) throw new Error('Recent file entries must be a list.');
    const entries = rawEntries.slice(0, 500).map(cleanRecentEntry);
    if (!entries.length) return true;
    const merged = tools.mergeRecent(settings.recent, entries);
    await saveSettings({ recent: merged }).catch(() => {});
    broadcastSettings();
    return true;
  });

  handle('recent:clear', async () => {
    await saveSettings({ recent: [] });
    broadcastSettings();
    return true;
  });

  // --- local log and app data ---------------------------------------------
  handle('log:info', () => dataInfo());
  handle('log:open', async () => {
    const file = ensureLogFile();
    if (!file) return { ok: false, error: 'Logging is unavailable on this build.' };
    const err = await shell.openPath(file);
    return err
      ? { ok: false, error: toolError(err, { action: 'open the error log', file, next: 'open it from the log folder instead.', tool: 'log' }) }
      : { ok: true };
  });
  handle('log:openFolder', async () => {
    const file = ensureLogFile();
    if (!file) return { ok: false, error: 'Logging is unavailable on this build.' };
    shell.showItemInFolder(file);
    return { ok: true };
  });
  handle('log:clear', () => {
    const ok = log.clear();
    return { ok, info: dataInfo() };
  });
  handle('log:renderer', (_e, raw) => {
    const info = isPlainObject(raw) ? raw : {};
    const message = cleanString(info.message || 'Unknown error', { field: 'error message', max: 500, allowEmpty: true });
    log.error('renderer_error', { message });
    return { ok: true };
  });
  handle('data:info', () => dataInfo());
  handle('data:openFolder', async () => {
    const dir = app.getPath('userData');
    const err = await shell.openPath(dir);
    return err
      ? { ok: false, error: toolError(err, { action: 'open', subject: 'the app data folder', next: 'open it from Settings > Storage and privacy, or try again.', tool: 'log' }) }
      : { ok: true };
  });
  handle('data:clearCache', async () => {
    tools.inspectCache.clear();
    let electronCache = false;
    try {
      await session.defaultSession.clearCache();
      electronCache = true;
    } catch {
      /* cache may already be unavailable */
    }
    const userData = app.getPath('userData');
    for (const name of ['Cache', 'GPUCache', 'Code Cache']) {
      await fsp.rm(path.join(userData, name), { recursive: true, force: true }).catch(() => {});
    }
    log.info('cache_cleared', { electronCache });
    return { ok: true, electronCache, info: dataInfo() };
  });
  handle('data:eraseAll', async (_e, raw) => {
    if (!isPlainObject(raw) || raw.confirm !== true) {
      return { ok: false, error: 'Confirmation is required before erasing app data.' };
    }
    const userData = app.getPath('userData');
    tools.inspectCache.clear();
    for (const name of ['settings.json', 'logs', 'Cache', 'GPUCache', 'Code Cache', 'Local Storage', 'Session Storage']) {
      await fsp.rm(path.join(userData, name), { recursive: true, force: true }).catch(() => {});
    }
    try {
      await session.defaultSession.clearCache();
      await session.defaultSession.clearStorageData();
    } catch {
      /* continue: the files above are already gone */
    }
    settings = settingsStore.defaults();
    settingsLoaded = true;
    settingsPath = userData;
    await settingsStore.save(userData, settings);
    applyWindowBehavior();
    broadcastSettings();
    log.clear();
    log.info('data_erased', {});
    return {
      ok: true,
      info: dataInfo(),
      settings: { ...settings, presets: presets.list(settings.presets) },
    };
  });

  // --- updates -------------------------------------------------------------
  handle('update:state', () => updater.getState());
  handle('update:check', () => updater.checkForUpdates({ trigger: 'manual' }));
  handle('update:download', () => updater.downloadUpdate());
  handle('update:install', async () => {
    const res = await updater.installUpdate();
    // macOS hands over the downloaded disk image; opening the disk image is
    // all the update needs, the app is dragged to Applications by the user.
    if (res && res.manual) await openDownloadedUpdate(res);
    return res;
  });
  handle('update:log', () => updater.getLog());
}

// ---------------------------------------------------------------------------
// menu
// ---------------------------------------------------------------------------

/**
 * On macOS the menu bar belongs to the system, so the platform menus stay.
 * Everywhere else the very same actions live in the app's own header, and the
 * default File/Edit/View/Help bar — which looked nothing like the app — is gone.
 */
function buildMenu() {
  if (process.platform !== 'darwin') {
    Menu.setApplicationMenu(null);
    return;
  }

  const send = (action) => mainWindow?.webContents.send('menu:action', action);
  const viewItems = [
    { role: 'resetZoom' },
    { role: 'zoomIn' },
    { role: 'zoomOut' },
    { type: 'separator' },
    { role: 'togglefullscreen' },
    { type: 'separator' },
    { label: 'Compact Rows', type: 'checkbox', click: () => send('compact-rows') },
  ];
  // Reload and developer tools are for a run from source only.
  if (!app.isPackaged) {
    viewItems.push({ type: 'separator' }, { role: 'reload' }, { role: 'toggleDevTools' });
  }
  const template = [
    { role: 'appMenu' },
    {
      label: 'File',
      submenu: [
        { label: 'Add Files…', accelerator: 'Cmd+O', click: () => send('add-files') },
        { label: 'Add Folder…', accelerator: 'Cmd+Shift+F', click: () => send('add-folder') },
        { label: 'Open Output Folder', click: () => send('open-output') },
        { type: 'separator' },
        { label: 'Start Conversion', accelerator: 'Cmd+Enter', click: () => send('start') },
        { label: 'Cancel', accelerator: 'Escape', click: () => send('cancel') },
        { type: 'separator' },
        { role: 'close' },
      ],
    },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: viewItems,
    },
    {
      label: 'Help',
      submenu: [{ label: 'About Omnicast', click: () => send('about') }],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---------------------------------------------------------------------------
// updates
// ---------------------------------------------------------------------------

/**
 * macOS: open the downloaded disk image.
 *
 * The app cannot replace itself here because these builds are ad-hoc signed,
 * not Developer ID signed. Clear the disk image's download flag before opening
 * it, so macOS opens the new disk image without a download warning.
 */
async function openDownloadedUpdate(res) {
  await updater.stripQuarantine(res.path);
  const err = await shell.openPath(res.path);
  if (!err) return;
  shell.showItemInFolder(res.path);
  await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    title: 'Open the update',
    message: 'The update disk image could not be opened automatically.',
    detail: 'It was downloaded to your Downloads folder. Open it from there.',
    buttons: ['OK'],
    noLink: true,
  });
}

/** Ask now, and say the answer where the question was asked. */
async function checkForUpdates() {
  const state = await updater.checkForUpdates({ trigger: 'manual' });
  if (state.status === 'available') {
    // The renderer shows the download prompt; make sure the window is visible.
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
    return;
  }
  const ok = state.status === 'current';
  await dialog.showMessageBox(mainWindow, {
    type: ok ? 'info' : 'warning',
    title: 'Check for Updates',
    message: ok
      ? `Omnicast ${state.currentVersion} is up to date.`
      : state.status === 'error'
        ? 'Could not check for updates.'
        : 'No update information was returned.',
    detail: ok
      ? 'Omnicast checked for a new version and this is the newest one.'
      : state.error || 'The update check did not answer as expected. Try again later.',
    buttons: ['Close'],
    noLink: true,
  });
}

// ---------------------------------------------------------------------------
// diagnostics
// ---------------------------------------------------------------------------

/** Doctor mode runs headlessly: no window, report on stdout, exit code says pass/fail. */
const DOCTOR_MODE = process.argv.some((a) => a === '--doctor' || a.startsWith('--doctor='));

function argValue(prefix) {
  const hit = process.argv.find((a) => a.startsWith(prefix) && a.length > prefix.length);
  return hit ? hit.slice(prefix.length) : null;
}

function doctorOutputPath() {
  return (
    argValue('--doctor=') ||
    argValue('--doctor-out=') ||
    path.join(os.tmpdir(), 'omnicast-diagnostics.json')
  );
}

function doctorContext() {
  return {
    renderHtmlToPdf,
    version: app.getVersion(),
    preloadPath: path.join(__dirname, 'preload.js'),
    rendererPath: path.join(__dirname, '..', 'renderer', 'index.html'),
    inspectUpdater: updater.inspectUpdater,
  };
}

/**
 * `--check-update`: resolve the source, ask it, print what the app would show.
 *
 * The result is plain JSON on stdout and in a file, so the release test can
 * assert on it: `status: current` means this version is the newest one there,
 * and `status: available` names the version that would be offered. The address
 * itself is never printed, here or anywhere else.
 */
async function runCheckUpdateCli() {
  const out = {
    currentVersion: app.getVersion(),
    packaged: app.isPackaged,
    supported: false,
    // Whether a source exists, never what it is.
    feedConfigured: false,
    status: null,
    latestVersion: null,
    error: null,
  };

  await updater.init(null);
  const before = updater.getState();
  out.supported = before.supported;
  out.feedConfigured = Boolean((await updater.inspectUpdater().catch(() => null))?.feedConfigured);

  if (!before.supported) {
    out.status = 'unsupported';
  } else {
    const state = await updater.checkForUpdates({ trigger: 'manual' });
    out.status = state.status;
    out.latestVersion = state.latestVersion;
    out.error = state.error;
  }

  const text = JSON.stringify(out, null, 2);
  process.stdout.write(`${text}\n`);

  // A GUI-subsystem binary may have no usable stdout, so the file is the proof.
  const file = argValue('--check-update-out=') || path.join(os.tmpdir(), 'omnicast-update-check.json');
  await fsp.writeFile(file, text, 'utf8');
  process.stdout.write(`\nWritten to ${file}\n`);
  cleanupTemp();
  app.exit(out.status === 'error' ? 1 : 0);
}

async function runDoctorCli() {
  const report = await runDoctor(doctorContext());
  const text = formatReport(report);
  process.stdout.write(`${text}\n`);

  // A GUI-subsystem binary may have no usable stdout, so the report always
  // lands on disk too.
  let out = doctorOutputPath();
  try {
    await fsp.writeFile(out, JSON.stringify(report, null, 2), 'utf8');
  } catch (err) {
    out = path.join(os.tmpdir(), 'omnicast-diagnostics.json');
    await fsp.writeFile(out, JSON.stringify(report, null, 2), 'utf8');
  }
  process.stdout.write(`\nReport written to ${out}\n`);
  cleanupTemp();
  app.exit(report.summary.failed ? 1 : 0);
}

async function runDiagnostics() {
  const report = await runDoctor(doctorContext());
  const out = path.join(os.tmpdir(), 'omnicast-diagnostics.json');
  await fsp.writeFile(out, JSON.stringify(report, null, 2), 'utf8');
  const warned = report.summary.warned || 0;
  const { response } = await dialog.showMessageBox(mainWindow, {
    type: report.summary.failed ? 'warning' : 'info',
    title: 'Diagnostics',
    message: report.summary.failed
      ? `${report.summary.failed} of ${report.summary.total} checks failed`
      : warned
        ? `All ${report.summary.total} checks passed, with ${warned} warning${warned === 1 ? '' : 's'}`
        : `All ${report.summary.total} checks passed`,
    detail: formatReport(report),
    buttons: ['Show report file', 'Close'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  });
  if (response === 0) shell.showItemInFolder(out);
}

// Diagnostic actions the in-app header can ask for.
function registerMenuActions() {
  handle('app:diagnostics', async () => {
    await runDiagnostics();
    return true;
  });
  handle('app:checkUpdate', async () => {
    await checkForUpdates();
    return true;
  });
}

// ---------------------------------------------------------------------------
// lifecycle
// ---------------------------------------------------------------------------

/** A command-line run is handled before any window exists. */
const CLI_MODE = !DOCTOR_MODE && cli.isCliLaunch(process.argv);

// `--check-update` asks the shipping build what it would offer right now, then
// exits: the only way to test the real update path without a window or a click.
const CHECK_UPDATE_MODE = !DOCTOR_MODE && !CLI_MODE && process.argv.some((a) => a === '--check-update');
const STARTUP_OPEN_PATHS = CLI_MODE || DOCTOR_MODE ? [] : tools13.parseOpenArgs(process.argv);

// A scripted run must not be turned away by an already open window, and doctor
// mode is headless, so the single-instance lock belongs to the windowed app.
// That lock is also what stops a launch from opening a second window.
const gotLock = CLI_MODE || DOCTOR_MODE || CHECK_UPDATE_MODE ? true : app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    const incoming = tools13.parseOpenArgs(argv || []);
    if (incoming.length) sendOpenPaths(incoming);
    if (!mainWindow || mainWindow.isDestroyed()) {
      if (app.isReady()) createWindow();
      return;
    }
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });

  // macOS Finder hands selected files to an app through open-file events.
  app.on('open-file', (event, filePath) => {
    event.preventDefault();
    if (app.isReady() && mainWindow && !mainWindow.isDestroyed()) sendOpenPaths([filePath]);
    else pendingOpenPaths.push(filePath);
  });

  app.whenReady().then(async () => {
    readyAt = Date.now();
    initLogger();
    log.timing('startup_ready', readyAt - PROCESS_STARTED, { platform: process.platform });
    registerIpc();
    registerMenuActions();

    if (DOCTOR_MODE) {
      try {
        await runDoctorCli();
      } catch (err) {
        process.stderr.write(`diagnostics failed to run: ${err.stack || err.message}\n`);
        cleanupTemp();
        app.exit(1);
      }
      return;
    }

    if (CHECK_UPDATE_MODE) {
      try {
        await runCheckUpdateCli();
      } catch (err) {
        process.stderr.write(`the update check failed to run: ${err.stack || err.message}\n`);
        cleanupTemp();
        app.exit(1);
      }
      return;
    }

    if (CLI_MODE) {
      await loadSettings();
      let code = 1;
      try {
        code = await cli.run({ argv: process.argv.slice(1), host, presets: settings.presets });
      } catch (err) {
        process.stdout.write(`Omnicast: ${err.message}\n`);
      }
      cleanupTemp();
      app.exit(code);
      return;
    }

    // The Screen recorder needs camera-like capture permission for this app's
    // own window only, and a display source picker for the chosen screen.
    try {
      const appUrl = pathToFileURL(RENDERER_PATH).href;
      session.defaultSession.setPermissionRequestHandler((wc, permission, callback) => {
        const allowed = permission === 'media' && wc && wc.getURL && wc.getURL() === appUrl;
        callback(Boolean(allowed));
      });
      session.defaultSession.setPermissionCheckHandler((wc, permission) => {
        return permission === 'media' && Boolean(wc && wc.getURL && wc.getURL() === appUrl);
      });
    } catch {
      /* older Electron builds keep the default permission handling */
    }
    try {
      session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
        try {
          const sources = await require('electron').desktopCapturer.getSources({ types: ['screen', 'window'] });
          // Only a source the user picked in the recorder can be captured.
          const chosen = sources.find((s) => s.id === recordSourceId);
          if (chosen) callback({ video: chosen });
          else callback({});
        } catch {
          callback({});
        }
      });
    } catch {
      /* older Electron builds do not need the handler */
    }

    // The window first, then everything else: a restart shows the app at once.
    buildMenu();
    createWindow();
    if (STARTUP_OPEN_PATHS.length) sendOpenPaths(STARTUP_OPEN_PATHS);
    startBackgroundWork();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
      else if (mainWindow) mainWindow.show();
    });
  }).catch((err) => {
    log.error('startup_failed', { error: (err && err.message) || String(err) });
    try {
      dialog.showErrorBox(
        'Omnicast could not start',
        'Omnicast could not start. Details were written to the local error log. Restart the app, or reinstall Omnicast from its installer.'
      );
    } catch {
      /* no display available */
    }
    cleanupTemp();
    app.exit(1);
  });

  app.on('window-all-closed', () => {
    // In doctor mode the hidden print window is the only window; closing it must
    // not end the run.
    if (DOCTOR_MODE) return;
    cleanupTemp();
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('before-quit', () => {
    quitting = true;
    try {
      tools15.shutdownWatch();
    } catch {
      /* watchers already closed */
    }
    if (tray) {
      try {
        tray.destroy();
      } catch {
        /* already gone */
      }
      tray = null;
    }
    cleanupTemp();
  });
}
