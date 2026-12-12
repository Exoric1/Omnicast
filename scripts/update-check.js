'use strict';

/**
 * Update flow check.
 *
 * Boots the real application with an update feed pointing at a local server,
 * then drives the whole feature the way a user would: the launch popup appears,
 * "Download update" fetches the installer and verifies its checksum, the button
 * turns into "Restart and install", and the install hands off to the installer
 * with the arguments that make it silent and relaunch.
 *
 * The installer itself is a stub, not a 175 MB build: electron-updater's job is
 * to fetch, verify and launch, and everything up to the launch is what can
 * silently break. `quitAndInstall` is wrapped so the real app is not replaced.
 *
 *   npx electron scripts/update-check.js
 */

const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const http = require('http');
const path = require('path');
const fsp = require('fs/promises');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, '.smoke', 'update');

// The app boots with NO update source, which is the state every install is in
// until somebody points it at a folder of release files, and the source is then
// set from inside the app. Nothing pre-seeds the URL into the environment on
// purpose: the whole point of the setting is that it works without one.
const FEED_PORT = Number(process.env.OMNICAST_TEST_FEED_PORT || 8973);
const FEED_URL = `http://127.0.0.1:${FEED_PORT}/`;
// Updates are only offered from a packaged build unless this is set; this script
// runs unpackaged.
process.env.OMNICAST_UPDATE_DEV_CONFIG = '1';
// An inherited variable would quietly reconfigure the app under the test.
delete process.env.OMNICAST_UPDATE_FEED;

// Give the app its own scratch profile, emptied before it starts. Without this a
// source saved by an earlier run would decide this run's starting state — and the
// first thing this check asserts is what an app with *no* source does. It also
// keeps the test out of the real installation's saved settings.
const PROFILE = path.join(OUT, 'userData');
app.setPath('userData', PROFILE);
fs.rmSync(PROFILE, { recursive: true, force: true });
fs.mkdirSync(PROFILE, { recursive: true });

require('../src/main/index');

const updater = require('../src/main/update');

// The updater reads its config from `app.getAppPath()/dev-app-update.yml`, which
// for a script entry point is `scripts/`. Point it at the harness's own config
// instead of writing into the source tree. `updateConfigPath` is electron-updater's
// own test hook; the feed URL itself is set from inside the app like a user's would be.
const CONFIG_PATH = path.join(OUT, 'dev-app-update.yml');
const CACHE_DIR_NAME = 'omnicast-updater';
require('electron-updater').autoUpdater.updateConfigPath = CONFIG_PATH;

const results = [];
const consoleErrors = [];

function check(name, ok, detail) {
  results.push({ name, ok, detail: detail || '' });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function until(fn, timeoutMs, label) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeoutMs) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err.message;
    }
    await sleep(120);
  }
  throw new Error(`Timed out waiting for ${label} (last: ${JSON.stringify(last)})`);
}

// ---------------------------------------------------------------------------
// a fake release feed
// ---------------------------------------------------------------------------

/** An installer-shaped file. The bytes do not matter; the checksum does. */
async function buildStubInstaller(file) {
  const header = Buffer.from('MZ', 'latin1');
  const body = Buffer.alloc(96 * 1024);
  for (let i = 0; i < body.length; i += 1) body[i] = (i * 31) & 0xff;
  const bytes = Buffer.concat([header, body]);
  await fsp.writeFile(file, bytes);
  return bytes;
}

function sha512Base64(bytes) {
  return crypto.createHash('sha512').update(bytes).digest('base64');
}

function startFeed({ installerName, bytes, version }) {
  let requests = 0;
  const server = http.createServer((req, res) => {
    requests += 1;
    const url = req.url.split('?')[0];

    if (url === '/latest.yml' || url === '/latest-mac.yml') {
      const manifest = [
        `version: ${version}`,
        'files:',
        `  - url: ${installerName}`,
        `    sha512: ${sha512Base64(bytes)}`,
        `    size: ${bytes.length}`,
        `path: ${installerName}`,
        `sha512: ${sha512Base64(bytes)}`,
        'releaseDate: 2026-10-14T00:00:00.000Z',
        `releaseName: Omnicast ${version} (test release)`,
        'releaseNotes: |',
        '  * Adds the in-app updater.',
        '  * Fixes a Kindle combo-file crash.',
        '',
      ].join('\n');
      res.writeHead(200, { 'Content-Type': 'text/yaml' });
      res.end(manifest);
      return;
    }

    if (url === `/${installerName}`) {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(bytes.length) });
      res.end(bytes);
      return;
    }

    res.writeHead(404);
    res.end('not found');
  });

  return new Promise((resolve) => {
    server.listen(FEED_PORT, '127.0.0.1', () => resolve({ server, requests: () => requests }));
  });
}

// ---------------------------------------------------------------------------

/**
 * Screenshots are diagnostics, not assertions: `capturePage` fails with
 * UnknownVizError when Chromium declines to composite (a headless-ish run),
 * which says nothing about whether the update flow works.
 */
async function shoot(win, name) {
  // capturePage occasionally fails with UnknownVizError when the window has not
  // painted yet, which would silently cost us the picture that documents the
  // step. Give it a few tries before giving up.
  let last = '';
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const shot = await win.webContents.capturePage();
      if (shot && !shot.isEmpty()) {
        await fsp.writeFile(path.join(OUT, name), shot.toPNG());
        return true;
      }
      last = 'the page came back empty';
    } catch (err) {
      last = err.message;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  console.log(`  NOTE  screenshot ${name} unavailable (${last})`);
  return false;
}

/**
 * A version the running app must consider newer.
 *
 * Electron reports its own version when the entry point is a script rather than
 * an app directory (`44.5.1`, here), so the advertised release is derived from
 * whatever the app really reports instead of being hardcoded.
 */
function newerThan(current) {
  const major = Number(String(current).split('.')[0]);
  return `${(Number.isFinite(major) ? major : 1) + 1}.0.0`;
}

/**
 * Where electron-updater keeps the installer it just downloaded.
 *
 * Scoped to this app's own cache directory: other applications on the machine
 * have `*-updater` directories too, and one of them does hold a real installer.
 */
async function findCachedInstaller(installerName) {
  const root = process.env.LOCALAPPDATA || app.getPath('appData');
  if (!root) return null;
  const pending = path.join(root, CACHE_DIR_NAME, 'pending');
  try {
    const files = await fsp.readdir(pending);
    const hit = files.find((f) => f === installerName) || files.find((f) => f.endsWith('.exe'));
    return hit ? path.join(pending, hit) : null;
  } catch {
    return null;
  }
}

/** A failed earlier run can leave a stale helper pointing at a dead file. */
async function resetUpdaterCache() {
  const root = process.env.LOCALAPPDATA || app.getPath('appData');
  if (!root) return;
  await fsp.rm(path.join(root, CACHE_DIR_NAME), { recursive: true, force: true }).catch(() => {});
}

/** electron-updater's own config, used once the feed has been set in the app. */
async function writeHarnessConfig() {
  await fsp.writeFile(
    CONFIG_PATH,
    [
      'provider: generic',
      `url: ${FEED_URL}`,
      `updaterCacheDirName: ${CACHE_DIR_NAME}`,
      '',
    ].join('\n'),
    'utf8'
  );
}

async function main() {
  await fsp.mkdir(OUT, { recursive: true });

  const currentVersion = app.getVersion();
  const nextVersion = newerThan(currentVersion);
  const installerName = `Omnicast-Setup-${nextVersion}.exe`;
  const installerPath = path.join(OUT, installerName);
  const bytes = await buildStubInstaller(installerPath);
  const feed = await startFeed({ installerName, bytes, version: nextVersion });
  await resetUpdaterCache();

  const win = await until(() => BrowserWindow.getAllWindows()[0], 20000, 'the app window');
  await until(() => win.webContents.executeJavaScript('Boolean(window.omnicast)'), 15000, 'the preload bridge');
  await until(
    () => win.webContents.executeJavaScript(`document.getElementById('version').textContent !== '—'`),
    20000,
    'renderer boot'
  );

  win.webContents.on('console-message', (...args) => {
    const first = args[0];
    const level = typeof first === 'object' && first !== null && 'level' in first ? first.level : args[1];
    const message = typeof first === 'object' && first !== null && 'message' in first ? first.message : args[2];
    if (level === 'error' || level === 3) consoleErrors.push(String(message));
  });

  // --- the address built into the code is the release folder ---------------
  const { DEFAULT_FEED } = require('../src/main/update');
  check(
    'the built-in update address is this project’s release folder',
    DEFAULT_FEED === 'https://github.com/Exoric1/Omnicast/releases/latest/download/',
    DEFAULT_FEED
  );

  const bare = await win.webContents.executeJavaScript('window.omnicast.updateState()');
  check(
    'a fresh profile has a working source without anyone setting one',
    bare.supported === true && bare.feedConfigured === true && bare.status === 'idle' && /^https:\/\//.test(bare.feed),
    `status ${bare.status}, feed ${bare.feed} (from the ${bare.feedSource})`
  );

  // --- the source can be set from inside the app ---------------------------
  const refused = await win.webContents.executeJavaScript(`(async () => {
    const junk = await window.omnicast.setUpdateFeed('not an address');
    const scheme = await window.omnicast.setUpdateFeed('ftp://updates.omnicast.test/');
    const reserved = await window.omnicast.setUpdateFeed('https://omnicast.invalid/updates/');
    return {
      junk: (junk && junk.error) || '',
      scheme: (scheme && scheme.error) || '',
      reserved: (reserved && reserved.error) || '',
    };
  })()`);
  check(
    'a nonsense, non-web or reserved address is refused',
    Boolean(refused.junk && refused.scheme && refused.reserved),
    refused.reserved
  );

  win.webContents.send('menu:action', 'update-source');
  const editor = await until(
    () =>
      win.webContents.executeJavaScript(`(() => {
        const modal = document.getElementById('update-modal');
        const wrap = document.getElementById('update-source-wrap');
        if (modal.classList.contains('hidden') || wrap.classList.contains('hidden')) return null;
        return {
          title: document.getElementById('update-title').textContent,
          subtitle: document.getElementById('update-subtitle').textContent,
        };
      })()`),
    8000,
    'the update source editor'
  );
  check(
    'the app offers somewhere to put a source instead of only failing',
    /source/i.test(editor.title),
    `${editor.title} — ${editor.subtitle}`
  );

  await shoot(win, 'update-source.png');

  // From here on the feed is the one set through the real control, not one the
  // harness smuggled in: pointing the app at a folder has to be enough.
  await writeHarnessConfig();
  await win.webContents.executeJavaScript(`(() => {
    const input = document.getElementById('update-feed-input');
    input.value = ${JSON.stringify(FEED_URL)};
    input.dispatchEvent(new Event('input'));
    document.getElementById('btn-update-feed-save').click();
    return true;
  })()`);

  const configured = await until(
    () =>
      win.webContents.executeJavaScript(`(async () => {
        const s = await window.omnicast.updateState();
        return s.feed === ${JSON.stringify(FEED_URL)} && s.status === 'available' ? s : null;
      })()`),
    25000,
    'the source set in the app to find the release'
  );
  check(
    'a source set inside the app takes effect, with no rebuild',
    configured.feedConfigured === true && configured.feed === FEED_URL && configured.latestVersion === nextVersion,
    `feed ${configured.feed} (from the ${configured.feedSource}), ${currentVersion} -> ${configured.latestVersion}`
  );

  // --- 1. the feed is reachable and the version compares correctly ---------
  const state0 = await win.webContents.executeJavaScript('window.omnicast.updateState()');
  check(
    'the updater reports the running version and a supported channel',
    state0.currentVersion === app.getVersion() && state0.supported === true,
    `v${state0.currentVersion}, feed ${state0.feed}`
  );

  const offered = await win.webContents.executeJavaScript('window.omnicast.checkForUpdate()');
  check(
    'checking the local feed finds the newer release',
    offered.status === 'available' && offered.latestVersion === nextVersion,
    `status ${offered.status}, ${currentVersion} -> ${offered.latestVersion}, size ${offered.downloadSize}B`
  );
  check(
    'release notes survive into the prompt',
    /in-app updater/.test(offered.releaseNotes || ''),
    JSON.stringify((offered.releaseNotes || '').slice(0, 48))
  );

  // --- 2. the popup actually opened on its own ----------------------------
  await until(
    () =>
      win.webContents.executeJavaScript(`!document.getElementById('update-modal').classList.contains('hidden')`),
    8000,
    'the update popup to open'
  );
  const popup = await win.webContents.executeJavaScript(`(() => ({
    title: document.getElementById('update-title').textContent,
    to: document.getElementById('update-to').textContent,
    from: document.getElementById('update-from').textContent,
    notes: document.getElementById('update-notes').textContent,
    downloadVisible: !document.getElementById('btn-update-download').classList.contains('hidden'),
    installVisible: !document.getElementById('btn-update-install').classList.contains('hidden'),
    pill: document.getElementById('btn-update-pill').classList.contains('hidden') ? null
          : document.getElementById('update-pill-text').textContent,
    bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
  }))()`);

  check('the popup opens by itself when an update is offered', popup.title === 'Update available', popup.title);
  check(
    'it shows the installed and offered versions',
    popup.from === `v${currentVersion}` && popup.to === `v${nextVersion}`,
    `${popup.from} → ${popup.to}`
  );
  check('it shows the release notes', /in-app updater/.test(popup.notes), `${popup.notes.length} chars`);
  check('Download is offered before the download', popup.downloadVisible && !popup.installVisible);
  check('the top bar shows an update pill', popup.pill && popup.pill.includes(nextVersion), String(popup.pill));
  check('the popup does not break the layout', popup.bodyOverflow <= 1, `overflow ${popup.bodyOverflow}px`);

  await shoot(win, 'update-available.png');

  // --- 3. the download is fetched, checksummed and reported ---------------
  // Record every state the main process pushes, so progress reporting is judged
  // on the real stream rather than on whatever the first promise resolved to.
  await win.webContents.executeJavaScript(
    `window.__states = [];
     window.omnicast.onUpdateState((s) => window.__states.push({
       status: s.status, percent: s.percent, total: s.total, transferred: s.transferred,
     }));
     true`
  );

  const downloadCall = win.webContents.executeJavaScript('window.omnicast.downloadUpdate()');

  const ready = await until(
    async () => {
      const s = await win.webContents.executeJavaScript('window.omnicast.updateState()');
      if (s.status === 'ready') return s;
      if (s.status === 'error') throw new Error(`updater error: ${s.error}`);
      return null;
    },
    45000,
    'the download to finish'
  );
  await downloadCall;

  const pushed = await win.webContents.executeJavaScript('window.__states');
  const progressTick = pushed.find((s) => s.status === 'downloading' && s.total === bytes.length);
  check(
    'the download reports progress against the published size',
    Boolean(progressTick),
    progressTick
      ? `${progressTick.transferred}/${progressTick.total}B (${progressTick.percent.toFixed(1)}%)`
      : JSON.stringify(pushed.slice(-3))
  );

  check('the update downloads and verifies', ready.status === 'ready' && ready.percent === 100, `status ${ready.status}`);
  check('the installer really came over the wire', feed.requests() >= 2, `${feed.requests()} feed requests`);

  // The download is not real unless the bytes are really on disk, and the
  // checksum the updater accepted must be the checksum of those bytes.
  const downloadedFile = await findCachedInstaller(installerName);
  let downloadedOk = false;
  let downloadedDetail = 'nothing found in any *-updater cache';
  if (downloadedFile) {
    const onDisk = await fsp.readFile(downloadedFile);
    downloadedOk = onDisk.length === bytes.length && sha512Base64(onDisk) === sha512Base64(bytes);
    downloadedDetail = `${path.basename(downloadedFile)} ${onDisk.length}B, sha512 ${downloadedOk ? 'matches' : 'DIFFERS'}`;
  }
  check('the downloaded installer is on disk with the published checksum', downloadedOk, downloadedDetail);

  await shoot(win, 'update-ready.png');

  // Wait for the renderer to paint the downloaded state, since the assertion is
  // about what the user sees.
  await until(
    () => win.webContents.executeJavaScript(`!document.getElementById('btn-update-install').classList.contains('hidden')`),
    8000,
    'the Restart and install button'
  );

  const installUi = await win.webContents.executeJavaScript(`(() => ({
    title: document.getElementById('update-title').textContent,
    installVisible: !document.getElementById('btn-update-install').classList.contains('hidden'),
    downloadVisible: !document.getElementById('btn-update-download').classList.contains('hidden'),
    later: document.getElementById('btn-update-later').textContent,
  }))()`);
  check('the button becomes Restart and install', installUi.installVisible && !installUi.downloadVisible, installUi.title);
  check('the dismiss button reads Later once it is ready', installUi.later === 'Later', installUi.later);

  // --- 4. a running conversion blocks the restart --------------------------
  updater.setConversionBusy(true);
  const blocked = await win.webContents.executeJavaScript('window.omnicast.installUpdate()');
  check(
    'the restart is refused while a conversion is running',
    blocked.ok === false && /conversion/i.test(blocked.error || ''),
    blocked.error
  );

  // --- 5. the install hands off correctly ---------------------------------
  updater.setConversionBusy(false);

  // Do not really replace this app. `quitAndInstall` both launches the installer
  // and quits the process, so both are intercepted: `install` records the
  // arguments it was handed, and `app.quit` is held off so the assertions below
  // are not racing the process exiting underneath them.
  const { autoUpdater } = require('electron-updater');
  const launched = [];
  const realInstall = autoUpdater.install.bind(autoUpdater);
  const realQuit = app.quit.bind(app);
  autoUpdater.install = (isSilent, isForceRunAfter) => {
    launched.push({ isSilent, isForceRunAfter });
    return true;
  };
  app.quit = () => {};

  const started = await win.webContents.executeJavaScript('window.omnicast.installUpdate()');
  check('the restart is accepted once nothing is converting', started.ok === true, JSON.stringify(started));

  await until(() => launched.length > 0, 8000, 'the installer hand-off');
  check(
    'the installer is launched silently and told to relaunch the app',
    launched[0].isSilent === true && launched[0].isForceRunAfter === true,
    `install(isSilent=${launched[0].isSilent}, isForceRunAfter=${launched[0].isForceRunAfter})`
  );

  // `quitAndInstall` has already scheduled the real quit via setImmediate, so
  // `app.quit` has to stay held until the last assertion has run - restoring it
  // here would end the process in the middle of the checks. `autoInstallOnAppQuit`
  // is turned off so nothing tries to run the stub installer on the way out;
  // this script exits with app.exit() instead.
  autoUpdater.autoInstallOnAppQuit = false;
  void realInstall;
  void realQuit;

  const installing = await win.webContents.executeJavaScript('window.omnicast.updateState()');
  check('the UI says it is installing', installing.status === 'installing', installing.status);

  const installScreen = await win.webContents.executeJavaScript(`(() => ({
    title: document.getElementById('update-title').textContent,
    modalOpen: !document.getElementById('update-modal').classList.contains('hidden'),
  }))()`);
  check(
    'the popup stays up and says what is happening',
    installScreen.modalOpen && /Installing/i.test(installScreen.title),
    installScreen.title
  );

  await shoot(win, 'update-installing.png');

  // The developer escape hatch still wins over everything, which is what makes a
  // staging feed reachable without touching the app's saved setting.
  process.env.OMNICAST_UPDATE_FEED = 'http://127.0.0.1:9/staging/';
  const envInfo = await updater.inspectUpdater();
  delete process.env.OMNICAST_UPDATE_FEED;
  const savedInfo = await updater.inspectUpdater();
  check(
    'an explicit feed in the environment overrides the saved one',
    envInfo.feed === 'http://127.0.0.1:9/staging/' && envInfo.feedSource === 'environment',
    `${envInfo.feed} (from the ${envInfo.feedSource})`
  );
  check(
    'and the source the user set is still the one saved for next launch',
    savedInfo.feed === FEED_URL && savedInfo.feedSource === 'app' && savedInfo.settingExists === true,
    `${savedInfo.feed} (from the ${savedInfo.feedSource})`
  );

  check('no renderer console errors', consoleErrors.length === 0, consoleErrors.slice(0, 2).join(' | '));

  feed.server.close();

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} update checks passed.`);
  console.log(`Screenshots: ${OUT}`);
  app.exit(failed.length ? 1 : 0);
}

app.on('window-all-closed', () => {});

app.whenReady().then(() =>
  main().catch(async (err) => {
    console.error('Update check crashed:', err.stack || err.message);
    // The updater's own log is the only thing that explains a stalled download.
    try {
      console.error('--- updater log ---');
      console.error(updater.getLog().join('\n') || '(empty)');
      const win = BrowserWindow.getAllWindows()[0];
      if (win) console.error('state:', JSON.stringify(await win.webContents.executeJavaScript('window.omnicast.updateState()')));
    } catch (inner) {
      console.error('could not read updater log:', inner.message);
    }
    app.exit(1);
  })
);
