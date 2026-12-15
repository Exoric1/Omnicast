'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, Menu, Tray, nativeImage } = require('electron');
const path = require('path');
const fsp = require('fs/promises');
const os = require('os');

const { inspect } = require('../core/convert');
const { resolveDiscPath } = require('../core/disc');
const { allTargets, catalog } = require('../core/formats');
const { ENGINE_INFO } = require('../core/engines');
const { resolveBins } = require('../core/bins');
const { cleanupTemp, ENCODINGS } = require('../core/util');
const { runBatch, writeFailureLog } = require('../core/batch');
const presets = require('../core/presets');
const settingsStore = require('../core/settings');
const folder = require('../core/folder');
const tools = require('./tools');
const everyday = require('./everyday');
const { renderHtmlToPdf } = require('./printer');
const { runDoctor, formatReport } = require('./doctor');
const cli = require('./cli');
const updater = require('./update');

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

// Windows uses this to group taskbar entries and show notifications properly.
app.setAppUserModelId('com.omnicast.app');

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
    backgroundColor: '#0b0f17',
    title: 'Omnicast',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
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

  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  mainWindow.once('ready-to-show', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.show();
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  if (process.argv.includes('--dev')) mainWindow.webContents.openDevTools({ mode: 'detach' });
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
  loadSettings()
    .then(() => {
      applyWindowBehavior();
      broadcastSettings();
    })
    .catch(() => {});

  const win = mainWindow;
  updater
    .init(win)
    .then(() => updater.scheduleAutoCheck())
    .catch(() => {});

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
  if (/could not load the "sharp" module|cannot find module|dlopen|mach-o|sharp-darwin|libvips|incompatible architecture/i.test(raw)) {
    return (
      'Pictures are unavailable: this build is missing its image engine (sharp / libvips) for this computer. ' +
      'On macOS the app must carry the @img/sharp-darwin-x64 and @img/sharp-libvips-darwin-x64 binaries. ' +
      'Reinstall Omnicast from its installer, or open Settings > Run diagnostics for the full detail. ' +
      `(${raw})`
    );
  }
  return `Pictures are unavailable: the image engine (sharp) could not load. (${raw})`;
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
    sharpState = { ok: false, detail: describeSharpFailure(err), error: String((err && err.message) || err) };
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
      require(name);
      return { ok: true, detail: null };
    } catch (err) {
      return { ok: false, detail: `This build is missing part of it (${err.message}).` };
    }
  };

  const images = probeSharp();
  const office = check('docx');
  const spreadsheets = check('exceljs');
  const pdf = check('pdf-lib');

  return [
    {
      id: 'ffmpeg',
      label: 'Audio and video',
      purpose: 'Converts and trims video and audio, pulls frames out of a clip, and writes MP4, MKV, MP3, WAV and the rest.',
      ok: Boolean(bins.ffmpeg),
      detail: bins.ffmpeg ? 'Ready.' : bins.ffmpegError || 'The FFmpeg binary is missing, so audio and video cannot be converted.',
    },
    {
      id: 'images',
      label: 'Pictures',
      purpose: 'Resizes and converts PNG, JPEG, WebP, AVIF, TIFF, BMP and TGA.',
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
  ];
}

function registerIpc() {
  ipcMain.handle('app:info', () => {
    const bins = resolveBins();
    return {
      version: app.getVersion(),
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      platform: process.platform,
      ffmpeg: Boolean(bins.ffmpeg),
      ffmpegError: bins.ffmpegError || null,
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

  ipcMain.handle('app:deps', () => dependencyStatus());

  // --- window chrome the in-app header drives ------------------------------
  ipcMain.handle('app:zoom', (_e, action) => {
    const win = BrowserWindow.getFocusedWindow() || mainWindow;
    if (!win || win.isDestroyed()) return 0;
    const wc = win.webContents;
    if (action === 'in') wc.setZoomLevel(Math.min(4, wc.getZoomLevel() + 0.5));
    else if (action === 'out') wc.setZoomLevel(Math.max(-3, wc.getZoomLevel() - 0.5));
    else if (action === 'reset') wc.setZoomLevel(0);
    else if (action === 'fullscreen') win.setFullScreen(!win.isFullScreen());
    return wc.getZoomLevel();
  });

  ipcMain.handle('app:quit', () => {
    app.quit();
    return true;
  });

  ipcMain.handle('files:add', async (_e, paths) => {
    const list = Array.isArray(paths) ? paths : [paths];
    const out = [];
    for (const raw of list) {
      if (!raw) continue;
      // A dropped Blu-ray or DVD folder is resolved to the movie inside it, so
      // the queue holds a real file instead of an unreadable directory.
      const discClip = resolveDiscPath(raw);
      if (!discClip) {
        try {
          const st = fsp.statSync(raw);
          if (st.isDirectory()) {
            out.push({ path: raw, name: path.basename(raw), isFolder: true, targets: [] });
            continue;
          }
        } catch {
          /* not a path we can stat: fall through to the usual inspector */
        }
      }
      const p = discClip || raw;
      try {
        out.push(discClip ? { ...inspect(p), fromFolder: raw } : inspect(p));
      } catch (err) {
        out.push({ path: p, name: path.basename(p), error: err.message, targets: [] });
      }
    }
    await touchRecent(out);
    return out;
  });

  ipcMain.handle('dialog:files', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Add files to convert',
      properties: ['openFile', 'multiSelections'],
      buttonLabel: 'Add',
    });
    if (res.canceled) return [];
    const items = res.filePaths.map((p) => inspect(p));
    await touchRecent(items);
    return items;
  });

  ipcMain.handle('dialog:folder', async (_e, defaultPath) => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Choose an output folder',
      defaultPath: defaultPath || app.getPath('downloads'),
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
  ipcMain.handle('convert:start', async (event, payload) => {
    const controller = new AbortController();
    activeBatch = controller;
    // An update must not replace the app mid-batch; the updater waits for this
    // to clear before it installs.
    updater.setConversionBusy(true);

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
      send('convert:item', {
        id: r.job?.id ?? null,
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
      });
    };

    try {
      const { results, summary } = await runBatch(payload.jobs || [], {
        concurrency: payload.concurrency,
        signal: controller.signal,
        host,
        onProgress,
        onItem,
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
      return { ok: false, error: err.message, results: [], summary: null };
    } finally {
      activeBatch = null;
      updater.setConversionBusy(false);
    }
  });

  ipcMain.handle('convert:cancel', () => {
    // Aborting the signal kills the ffmpeg child process and stops any engine
    // between steps; no further job is started.
    if (activeBatch) activeBatch.abort();
    return true;
  });

  ipcMain.handle('shell:reveal', (_e, p) => {
    if (p) shell.showItemInFolder(p);
    return true;
  });

  ipcMain.handle('shell:open', async (_e, p) => {
    if (!p) return false;
    const err = await shell.openPath(p);
    return err || true;
  });

  ipcMain.handle('app:tempDir', () => os.tmpdir());

  // --- presets, settings, folders ------------------------------------------
  ipcMain.handle('presets:list', () => presets.list(settings.presets));

  ipcMain.handle('presets:save', async (_e, data) => {
    try {
      const built = presets.fromCurrent(data?.name, data?.target, data?.options);
      const clash = presets.builtins().find((p) => p.id === built.id || p.name.toLowerCase() === built.name.toLowerCase());
      if (clash) return { ok: false, error: `"${clash.name}" is a built-in preset. Choose another name.` };
      const others = (settings.presets || []).filter(
        (p) => p.id !== built.id && String(p.name || '').toLowerCase() !== built.name.toLowerCase()
      );
      await saveSettings({ presets: [...others, built] });
      broadcastSettings();
      return { ok: true, preset: built, presets: presets.list(settings.presets) };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('presets:delete', async (_e, id) => {
    const next = (settings.presets || []).filter((p) => p.id !== id);
    await saveSettings({ presets: next });
    broadcastSettings();
    return { ok: true, presets: presets.list(settings.presets) };
  });

  ipcMain.handle('settings:get', () => ({
    ...settings,
    presets: presets.list(settings.presets),
    settingsLoaded,
  }));

  ipcMain.handle('settings:set', async (_e, patch) => {
    const next = {};
    if (patch && Number.isFinite(Number(patch.concurrency))) next.concurrency = Number(patch.concurrency);
    if (patch && typeof patch.lastOutputDir === 'string') next.lastOutputDir = patch.lastOutputDir;
    if (patch && typeof patch.defaultOutputDir === 'string') next.defaultOutputDir = patch.defaultOutputDir;
    if (patch && typeof patch.textEncoding === 'string') next.textEncoding = patch.textEncoding;
    if (patch && typeof patch.lineEnding === 'string') next.lineEnding = patch.lineEnding;
    if (patch && typeof patch.askWhereToSave === 'boolean') next.askWhereToSave = patch.askWhereToSave;
    if (patch && ['rename', 'overwrite', 'ask'].includes(patch.conflictBehavior)) next.conflictBehavior = patch.conflictBehavior;
    if (patch && Number.isFinite(Number(patch.imageQuality))) next.imageQuality = Number(patch.imageQuality);
    if (patch && ['high', 'balanced', 'small'].includes(patch.pdfCompression)) next.pdfCompression = patch.pdfCompression;
    if (patch && typeof patch.keepExif === 'boolean') next.keepExif = patch.keepExif;
    if (patch && typeof patch.minimizeToTray === 'boolean') next.minimizeToTray = patch.minimizeToTray;
    if (patch && typeof patch.showUpdatePrompt === 'boolean') next.showUpdatePrompt = patch.showUpdatePrompt;
    if (Object.keys(next).length) {
      await saveSettings(next);
      applyWindowBehavior();
      broadcastSettings();
    }
    return { ...settings, presets: presets.list(settings.presets) };
  });

  ipcMain.handle('settings:reset', async () => {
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
  ipcMain.handle('dialog:inputFolder', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Add a folder',
      properties: ['openDirectory'],
      buttonLabel: 'Add this folder',
    });
    return res.canceled ? null : res.filePaths[0];
  });

  /** Expand a folder into the files it holds, with the tree information kept. */
  ipcMain.handle('queue:scanFolder', async (_e, payload) => {
    const root = String(payload?.dir || '');
    if (!root) return { root: '', files: [], skipped: [], truncated: false };
    try {
      const plan = await folder.planFolder(
        {
          root,
          target: payload?.target || '',
          outputDir: payload?.outputDir || '',
          keepTree: payload?.keepTree !== false,
          skipExisting: false, // decided when converting, so it stays true later
          recursive: payload?.recursive !== false,
        },
        inspect
      );
      const files = plan.jobs.map((j) => ({ ...inspect(j.inputPath), relDir: j.relDir }));
      return { root, files, skipped: plan.skipped, truncated: plan.truncated };
    } catch (err) {
      return { root, files: [], skipped: [], truncated: false, error: err.message };
    }
  });

  // --- tools ---------------------------------------------------------------
  ipcMain.handle('tools:inspect', async (_e, p) => {
    try {
      return { ok: true, info: await tools.inspectFile(String(p || '')) };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('tools:preview', async (_e, p) => {
    try {
      return await tools.previewFile(String(p || ''));
    } catch (err) {
      return { ok: false, error: err.message, kind: 'none' };
    }
  });

  // --- everyday tools ------------------------------------------------------
  // Long work gets a run id from the window, so it can report progress and be
  // stopped without waiting for the answer to come back.
  const long = (fn) => async (event, payload) => {
    const run = everyday.beginRun(payload && payload.runId, (p) => {
      if (!event.sender.isDestroyed()) event.sender.send('tools:progress', p);
    });
    try {
      return await fn(payload || {}, run);
    } catch (err) {
      return { ok: false, error: err.message };
    } finally {
      run.end();
    }
  };

  const quick = (fn) => async (_e, payload) => {
    try {
      return await fn(payload || {});
    } catch (err) {
      return { ok: false, error: err.message };
    }
  };

  ipcMain.handle('tools:pdfInfo', quick((payload) => everyday.pdfInfo(payload)));
  ipcMain.handle('tools:pdfMerge', quick((payload) => everyday.pdfMerge(payload)));
  ipcMain.handle('tools:pdfExtract', quick((payload) => everyday.pdfExtract(payload)));
  ipcMain.handle('tools:pdfSplit', quick((payload) => everyday.pdfSplit(payload)));
  ipcMain.handle('tools:pdfRotate', quick((payload) => everyday.pdfRotate(payload)));
  ipcMain.handle('tools:pdfDelete', quick((payload) => everyday.pdfDeletePages(payload)));
  ipcMain.handle('tools:pdfCompress', quick((payload) => everyday.pdfCompress(payload)));
  ipcMain.handle('tools:images', long((payload, run) => everyday.imageBatch(payload, run)));
  ipcMain.handle('tools:makeBundle', long((payload, run) => everyday.makeBundle(payload, run, { host })));
  ipcMain.handle('tools:docsToText', long((payload, run) => everyday.documentsToText(payload, run, { host })));
  ipcMain.handle('tools:cancel', (_e, id) => everyday.cancelRun(id));

  ipcMain.handle('tools:pickSave', async (_e, options) => {
    const res = await dialog.showSaveDialog(mainWindow, {
      title: options?.title || 'Save as',
      defaultPath: options?.defaultPath || app.getPath('documents'),
      filters: options?.filters || [{ name: 'PDF', extensions: ['pdf'] }],
      buttonLabel: 'Save',
    });
    return res.canceled ? null : res.filePath;
  });

  ipcMain.handle('recent:list', () =>
    (settings.recent || []).map((entry) => ({ ...entry, missing: !tools.existsNow(entry.path) }))
  );

  ipcMain.handle('recent:remember', async (_e, entry) => {
    if (!entry || !entry.path) return false;
    const merged = tools.mergeRecent(settings.recent, [entry]);
    await saveSettings({ recent: merged }).catch(() => {});
    broadcastSettings();
    return true;
  });

  ipcMain.handle('recent:clear', async () => {
    await saveSettings({ recent: [] });
    broadcastSettings();
    return true;
  });

  // --- updates -------------------------------------------------------------
  ipcMain.handle('update:state', () => updater.getState());
  ipcMain.handle('update:check', () => updater.checkForUpdates({ trigger: 'manual' }));
  ipcMain.handle('update:download', () => updater.downloadUpdate());
  ipcMain.handle('update:install', async () => {
    const res = await updater.installUpdate();
    // macOS hands over the downloaded disk image; opening the disk image is
    // all the update needs, the app is dragged to Applications by the user.
    if (res && res.manual) await openDownloadedUpdate(res);
    return res;
  });
  ipcMain.handle('update:log', () => updater.getLog());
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
  const template = [
    { role: 'appMenu' },
    {
      label: 'File',
      submenu: [
        { label: 'Add Files…', accelerator: 'Cmd+O', click: () => send('add-files') },
        { label: 'Add Folder…', accelerator: 'Cmd+Shift+F', click: () => send('add-folder') },
        { label: 'Choose Output Folder…', accelerator: 'Cmd+Shift+O', click: () => send('choose-output') },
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
      submenu: [
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        { type: 'separator' },
        { role: 'reload' },
        { role: 'toggleDevTools' },
      ],
    },
    {
      label: 'Help',
      submenu: [
        { label: 'Supported Formats', click: () => send('formats') },
        { label: 'Inspect a File…', click: () => send('inspect') },
        { label: 'Settings…', click: () => send('settings') },
        { type: 'separator' },
        { label: 'About Omnicast', click: () => send('about') },
      ],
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
  ipcMain.handle('app:diagnostics', async () => {
    await runDiagnostics();
    return true;
  });
  ipcMain.handle('app:checkUpdate', async () => {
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

// A scripted run must not be turned away by an already open window, and doctor
// mode is headless, so the single-instance lock belongs to the windowed app.
// That lock is also what stops a launch from opening a second window.
const gotLock = CLI_MODE || DOCTOR_MODE || CHECK_UPDATE_MODE ? true : app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      if (app.isReady()) createWindow();
      return;
    }
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });

  app.whenReady().then(async () => {
    registerIpc();
    registerMenuActions();

    if (DOCTOR_MODE) {
      try {
        await runDoctorCli();
      } catch (err) {
        process.stderr.write(`diagnostics failed to run: ${err.stack || err.message}\n`);
        app.exit(1);
      }
      return;
    }

    if (CHECK_UPDATE_MODE) {
      try {
        await runCheckUpdateCli();
      } catch (err) {
        process.stderr.write(`the update check failed to run: ${err.stack || err.message}\n`);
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
      app.exit(code);
      return;
    }

    // The window first, then everything else: a restart shows the app at once.
    buildMenu();
    createWindow();
    startBackgroundWork();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
      else if (mainWindow) mainWindow.show();
    });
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
