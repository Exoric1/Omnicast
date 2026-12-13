'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, Menu } = require('electron');
const path = require('path');
const fsp = require('fs/promises');
const os = require('os');

const { inspect } = require('../core/convert');
const { resolveDiscPath } = require('../core/disc');
const { allTargets, catalog } = require('../core/formats');
const { ENGINE_INFO } = require('../core/engines');
const { resolveBins } = require('../core/bins');
const { cleanupTemp } = require('../core/util');
const { runBatch, writeFailureLog } = require('../core/batch');
const presets = require('../core/presets');
const settingsStore = require('../core/settings');
const folder = require('../core/folder');
const { renderHtmlToPdf } = require('./printer');
const { runDoctor, formatReport } = require('./doctor');
const { Watcher } = require('./watcher');
const cli = require('./cli');
const updater = require('./update');

/** @type {BrowserWindow|null} */
let mainWindow = null;
/** The AbortController of the batch in flight, if any. */
let activeBatch = null;
/** Cached settings; the window and the watcher both read them. */
let settings = settingsStore.defaults();
let settingsPath = '';
const watcher = new Watcher();

// Windows uses this to group taskbar entries and show notifications properly.
app.setAppUserModelId('com.omnicast.app');

// ---------------------------------------------------------------------------
// window
// ---------------------------------------------------------------------------

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 880,
    minHeight: 620,
    show: false,
    backgroundColor: '#0b0f17',
    title: 'Omnicast',
    autoHideMenuBar: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  mainWindow.once('ready-to-show', () => mainWindow.show());

  // The updater pushes its state at the window; `init` also tells it what
  // version is running and which feed is actually configured.
  updater.init(mainWindow).then(() => updater.scheduleAutoCheck()).catch(() => {});

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  if (process.argv.includes('--dev')) mainWindow.webContents.openDevTools({ mode: 'detach' });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------

const host = { renderHtmlToPdf };

/** Read the settings once, then keep the cache and the file in step. */
async function loadSettings() {
  settingsPath = app.getPath('userData');
  const loaded = await settingsStore.load(settingsPath);
  settings = loaded.data;
  if (loaded.problem) {
    // Say it once, in the window that is about to open.
    setTimeout(() => mainWindow?.webContents.send('settings:problem', loaded.problem), 1500);
  }
  return settings;
}

async function saveSettings(patch) {
  settings = await settingsStore.save(settingsPath, { ...settings, ...patch });
  return settings;
}

/** Push a setting change to every open window. */
function broadcastSettings() {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('settings:state', settings);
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
      ffprobe: Boolean(bins.ffprobe),
      ffmpegError: bins.ffmpegError || null,
      formats: allTargets(),
      catalog: catalog(),
      engineInfo: ENGINE_INFO,
      homeDir: app.getPath('desktop'),
      downloadsDir: app.getPath('downloads'),
      picturesDir: app.getPath('pictures'),
      musicDir: app.getPath('music'),
      videosDir: app.getPath('videos'),
      documentsDir: app.getPath('documents'),
    };
  });

  ipcMain.handle('files:add', (_e, paths) => {
    const list = Array.isArray(paths) ? paths : [paths];
    const out = [];
    for (const raw of list) {
      if (!raw) continue;
      // A dropped Blu-ray or DVD folder is resolved to the movie inside it, so
      // the queue holds a real file instead of an unreadable directory.
      const discClip = resolveDiscPath(raw);
      if (!discClip) {
        // Any other folder is added as a folder, and the renderer turns it into
        // its files — the folder itself is never a conversion job.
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
    return out;
  });

  ipcMain.handle('dialog:files', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Add files to convert',
      properties: ['openFile', 'multiSelections'],
      buttonLabel: 'Add',
    });
    if (res.canceled) return [];
    return res.filePaths.map((p) => inspect(p));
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
    // An update must not replace the app mid-batch; the updater refuses to
    // install while this is set.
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

  // --- presets, settings, folders, the watch folder -------------------------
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
    watchStatus: watcher.status(),
  }));

  ipcMain.handle('settings:set', async (_e, patch) => {
    const next = {};
    if (patch && Number.isFinite(Number(patch.concurrency))) next.concurrency = Number(patch.concurrency);
    if (patch && typeof patch.lastOutputDir === 'string') next.lastOutputDir = patch.lastOutputDir;
    if (Object.keys(next).length) await saveSettings(next);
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

  // --- watch folder ---------------------------------------------------------
  ipcMain.handle('watch:start', async (_e, config) => {
    const result = await armWatcher(config?.dir, config?.presetId);
    return result;
  });

  ipcMain.handle('watch:stop', async () => {
    const status = watcher.stop();
    await saveSettings({ watch: { ...settings.watch, enabled: false } });
    broadcastSettings();
    return { ok: true, status };
  });

  ipcMain.handle('watch:state', () => watcher.status());

  // --- updates -------------------------------------------------------------
  ipcMain.handle('update:state', () => updater.getState());
  ipcMain.handle('update:check', () => updater.checkForUpdates({ trigger: 'manual' }));
  ipcMain.handle('update:download', () => updater.downloadUpdate());
  ipcMain.handle('update:install', async () => {
    const res = await updater.installUpdate();
    // macOS hands over a disk image instead of reinstalling in place; say what
    // the last step is, because macOS will not do it by itself.
    if (res && res.manual) await openDownloadedUpdate(res);
    return res;
  });
  ipcMain.handle('update:log', () => updater.getLog());
  ipcMain.handle('update:setFeed', (_e, url) => updater.setFeed(url));
}

/**
 * Start (or restart) the watch folder.
 *
 * Used by the panel and, on launch, by whatever was saved — so switching the
 * watch on is a decision that survives closing the app.
 */
async function armWatcher(dir, presetId) {
  const list = presets.list(settings.presets);
  const chosen = presets.find(list, presetId) || null;
  if (!dir) return { ok: false, error: 'Choose a folder to watch first.', status: watcher.status() };
  if (!chosen) return { ok: false, error: 'Choose a preset for the watched folder.', status: watcher.status() };

  watcher.onEvent = (event) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('watch:event', event);
  };
  // The count is written after a pause, not on every file.
  let pending = null;
  watcher.onHandled = (count) => {
    clearTimeout(pending);
    pending = setTimeout(() => {
      saveSettings({ watch: { dir: watcher.dir, presetId: chosen.id, enabled: true, handled: count } }).catch(() => {});
    }, 600);
  };

  const status = watcher.start({ dir, preset: chosen, handled: settings.watch?.handled || 0 });
  if (!status.watching) {
    await saveSettings({ watch: { ...settings.watch, enabled: false } }).catch(() => {});
    return { ok: false, error: status.error || 'That folder could not be watched.', status };
  }
  await saveSettings({ watch: { dir: watcher.dir, presetId: chosen.id, enabled: true, handled: watcher.handled } });
  broadcastSettings();
  return { ok: true, status };
}

// ---------------------------------------------------------------------------
// menu
// ---------------------------------------------------------------------------

function buildMenu() {
  const isMac = process.platform === 'darwin';
  const send = (action) => mainWindow?.webContents.send('menu:action', action);

  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    {
      label: 'File',
      submenu: [
        { label: 'Add Files...', accelerator: 'CmdOrCtrl+O', click: () => send('add-files') },
        { label: 'Add Folder...', accelerator: 'CmdOrCtrl+Shift+F', click: () => send('add-folder') },
        { label: 'Choose Output Folder...', accelerator: 'CmdOrCtrl+Shift+O', click: () => send('choose-output') },
        { type: 'separator' },
        { label: 'Start Conversion', accelerator: 'CmdOrCtrl+Enter', click: () => send('start') },
        { label: 'Cancel', accelerator: 'Escape', click: () => send('cancel') },
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit' },
      ],
    },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Help',
      submenu: [
        {
          label: 'Supported Formats',
          click: () => send('formats'),
        },
        { label: 'Keyboard Shortcuts', accelerator: 'F1', click: () => send('shortcuts') },
        { label: 'Run Diagnostics…', click: () => runDiagnostics() },
        { type: 'separator' },
        { label: 'Check for Updates…', click: () => checkForUpdates() },
        { label: 'Update Source…', click: () => openUpdateSource() },
        { type: 'separator' },
        { label: 'About Omnicast', click: () => showAbout() },
        {
          label: 'Powered by FFmpeg, sharp, Potrace and Chromium',
          enabled: false,
        },
      ],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---------------------------------------------------------------------------
// updates
// ---------------------------------------------------------------------------

/**
 * Help → Check for Updates.
 *
 * Asks the updater, then says the result in a native dialog - the popup lives
 * in the window and the user may have it hidden behind something, so the menu
 * answers where the menu was clicked. `update-available` opens the real popup.
 */
/**
 * Tell the window to open the update prompt with the source editor showing.
 * The prompt lives in the window, so bring that forward first.
 */
function openUpdateSource() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  mainWindow.webContents.send('menu:action', 'update-source');
}

/**
 * Help → About Omnicast.
 *
 * The version beside the title is small, so this is the place to look after an
 * update: it names the version that is running now, not the one that was
 * downloaded.
 */
function showAbout() {
  const state = updater.getState();
  dialog.showMessageBox(mainWindow, {
    type: 'info',
    title: 'About Omnicast',
    message: `Omnicast ${app.getVersion()}`,
    detail:
      'Convert any file to any other file type — offline, on your desktop.\n\n' +
      `Update source: ${state.feed || 'none'}${
        state.feedSource ? ` (from the ${updater.sourceLabel(state.feedSource)})` : ''
      }` +
      (process.platform === 'darwin'
        ? '\n\nmacOS: this build is not signed. To open it the first time, right-click ' +
          'Omnicast in Applications and choose Open. Updates download a disk image — ' +
          'drag Omnicast into Applications and choose Replace to finish.'
        : ''),
    buttons: ['Close'],
    noLink: true,
  });
}

/**
 * macOS: open the downloaded disk image and say what is left to do.
 *
 * The app cannot replace itself here - macOS applies an automatic update only to
 * a signed app - so the window asks before opening anything, rather than quietly
 * mounting a disk image over whatever the user was doing.
 */
async function openDownloadedUpdate(res) {
  const name = res.version ? `Omnicast ${res.version}` : 'The update';
  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'info',
    title: 'Install the update',
    message: `${name} is in your Downloads folder.`,
    detail:
      'Drag Omnicast into the Applications folder and choose Replace. macOS will not ' +
      'replace an unsigned app by itself, so that last step is yours.',
    buttons: ['Open the disk image', 'Later'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  });
  if (response !== 0) return;
  const err = await shell.openPath(res.path);
  if (err) shell.showItemInFolder(res.path);
}

async function checkForUpdates() {
  const before = updater.getState();
  if (!before.supported) {
    await dialog.showMessageBox(mainWindow, {
      type: 'info',
      title: 'Check for Updates',
      message: 'Updates are unavailable in this build.',
      detail:
        'This copy is running from source rather than from an installed build, so it has no update feed.\n\n' +
        'Installed builds read their update source from resources/app-update.yml, or from the address set inside the app.',
      buttons: ['Close'],
      noLink: true,
    });
    return;
  }

  const state = await updater.checkForUpdates({ trigger: 'manual' });

  // No usable source: say so plainly and offer to set one, rather than
  // reporting a vague failure against an address that was never going to
  // answer. A shipped build always has one, so this is the fallback.
  if (state.status === 'unconfigured') {
    const { response } = await dialog.showMessageBox(mainWindow, {
      type: 'info',
      title: 'Check for Updates',
      message: 'No update source is set.',
      detail:
        'Omnicast updates itself from a plain folder of files on the web: the release files ' +
        'latest.yml and the installer. Point it at that folder and it will start checking it.\n\n' +
        'The address can be changed at any time — nothing has to be reinstalled.',
      buttons: ['Set the update source…', 'Close'],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    });
    if (response === 0) openUpdateSource();
    return;
  }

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
    detail:
      (ok
        ? 'The latest release on the update feed is the version you are running.'
        : (state.error || 'The update feed did not answer as expected.')) +
      `\n\nSource: ${state.feed || 'none'}${state.feedSource ? ` (from the ${updater.sourceLabel(state.feedSource)})` : ''}`,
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
 * and `status: available` names the version that would be offered.
 */
async function runCheckUpdateCli() {
  const out = {
    currentVersion: app.getVersion(),
    packaged: app.isPackaged,
    supported: false,
    feed: null,
    feedSource: null,
    status: null,
    latestVersion: null,
    error: null,
  };

  await updater.init(null);
  const before = updater.getState();
  out.supported = before.supported;
  out.feed = before.feed;
  out.feedSource = before.feedSource;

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
const gotLock = CLI_MODE || DOCTOR_MODE || CHECK_UPDATE_MODE ? true : app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    registerIpc();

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

    await loadSettings();
    buildMenu();
    createWindow();

    // A watch folder that was on when the app closed comes back on.
    if (settings.watch?.enabled && settings.watch.dir) {
      armWatcher(settings.watch.dir, settings.watch.presetId).catch(() => {});
    }

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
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
    watcher.stop();
    cleanupTemp();
  });
}


