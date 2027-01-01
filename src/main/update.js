'use strict';

const { app, shell } = require('electron');
const fsp = require('fs/promises');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
const { execFile } = require('child_process');
const { LOOPBACK, isAllowedFeedUrl, feedPolicyReason } = require('../core/feed-policy');
const fileLog = require('../core/log');
const { lastResort } = require('../core/plain-error');

/**
 * In-app updates.
 *
 * The window asks this module what the update situation is, and this module
 * owns the whole conversation with electron-updater: check the feed, download
 * on the user's say-so, then hand off to the installer.
 *
 * Deliberate choices:
 *
 * - **Nothing is downloaded until the user asks.** `autoDownload` is off, so the
 *   popup is a question ("1.0.5 is available — download?") rather than a
 *   fait accompli on somebody's metered connection.
 * - **Once it is downloaded, it installs by itself.** There is no "restart?"
 *   question: `quitAndInstall(true, true)` runs the NSIS installer with `/S`
 *   and `--force-run`, and the app comes back on the new version. The app is
 *   `oneClick: false`, but NSIS still honours `/S`, which is the same mechanism
 *   electron-updater uses for every Windows app it updates. A batch in progress
 *   is finished first, so nothing in the queue is lost.
 * - **The source is fixed.** It is compiled into the build, is never shown, and
 *   cannot be changed from the app. `OMNICAST_UPDATE_FEED` exists only for the
 *   release tests, which point a build at a local server.
 *
 * - **On macOS the update is handed over, not installed.** macOS applies an
 *   automatic update only to an app signed by a Developer ID the running copy
 *   already trusts. These builds are ad-hoc signed only (there is no Apple
 *   developer account in this project), so Squirrel would reject an in-place
 *   update. The app downloads the new disk image, clears its download flag,
 *   opens it, and tells the user the new version is opening now so they can
 *   drag the new app to Applications. Sign and notarize the build, and the same
 *   download can be installed in place - but pretending it already does would
 *   be a lie the user would find out about when nothing happened.
 *
 * electron-updater is required lazily: a headless `--doctor` run must not load
 * it at all, and a build that somehow ships without it should still start.
 */

const LOG_LIMIT = 120;
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

const IS_MAC = process.platform === 'darwin';
/** The release names its disk images by architecture, so ask for the right one. */
// One Mac installer ships: the Intel (x64) disk image.
const MAC_ARCH = 'x64';

// The build's feed URL is not written here. It lives in exactly one place —
// `build.publish` in package.json — and reaches the running app through
// `resources/app-update.yml`. See resolveFeed() below for the whole picture.

/** @type {import('electron-updater').AppUpdater|null} */
let updater = null;
/** @type {import('electron').BrowserWindow|null} */
let target = null;
let wired = false;
let conversionBusy = false;
let pendingInstall = false;
let checkTimer = null;

const logLines = [];

const state = {
  status: 'idle', // idle | checking | current | available | downloading | ready | installing | error | unsupported
  currentVersion: null,
  latestVersion: null,
  releaseName: '',
  releaseNotes: '',
  releaseDate: null,
  downloadSize: 0,
  percent: 0,
  transferred: 0,
  total: 0,
  bytesPerSecond: 0,
  error: null,
  checkedAt: null,
  trigger: null,
  // The version whose installer is already sitting on disk. Kept separate from
  // `status` because `status` is transient: a routine background re-check runs
  // through `checking`, and a finished download must survive that.
  downloadedVersion: null,
  canInstall: false,
  canDownload: false,
  supported: false,
  packaged: false,
  // The window uses these to word the last step: Windows restarts into the
  // update by itself, macOS hands over a disk image.
  platform: process.platform,
  manualInstall: IS_MAC,
  downloadedPath: null,
  installerOpened: false,
  // A finished download installs on its own; the window only reports it.
  autoInstall: !IS_MAC,
};

// ---------------------------------------------------------------------------
// small logger
// ---------------------------------------------------------------------------

function log(level, message) {
  const clean = redact(message);
  const line = `${new Date().toISOString().slice(11, 19)} ${level} ${clean}`;
  logLines.push(line);
  if (logLines.length > LOG_LIMIT) logLines.shift();
  fileLog.info('update', { level, message: clean });
}

/**
 * Remove anything that names where updates come from.
 *
 * electron-updater quotes the address it failed on, and a log line or an error
 * box is exactly where that must not appear: the source is private, fixed, and
 * none of the user's business. "The update server" says the same thing without
 * naming it.
 */
function redact(value) {
  return String(value == null ? '' : value)
    .replace(/https?:\/\/[^\s"'<>]+/gi, 'the update server')
    .replace(/github\.com\/[^\s"'<>]+/gi, 'the update server')
    .replace(/\bExoric1\b/gi, 'the publisher')
    .replace(/\s+/g, ' ')
    .trim();
}

// ---------------------------------------------------------------------------
// state plumbing
// ---------------------------------------------------------------------------

/** The installer file name for the current platform and version. */
function updateFileName(version) {
  if (!version) return '';
  return IS_MAC ? `Omnicast-${version}-mac-${MAC_ARCH}.dmg` : `Omnicast-Setup-${version}.exe`;
}

/**
 * The window and the update dialog get one plain sentence: what failed, the
 * installer file name (or Omnicast for a check), and a short next step. The
 * updater's own technical text goes to the update log only.
 */
function updateError(err, phase) {
  const version = state.latestVersion || state.downloadedVersion || '';
  const installer = updateFileName(version);
  const common = {
    next: 'check your internet connection, then try again.',
    tool: 'update',
    onDetail: (detail) => log('error', `Update ${phase} failed: ${redact(detail)}`),
  };
  if (phase === 'load') {
    return lastResort(err, { ...common, action: 'load the updater for', subject: 'Omnicast', next: 'restart Omnicast and try again.' });
  }
  if (phase === 'download') {
    return lastResort(
      err,
      installer
        ? { ...common, action: 'download the update', file: installer }
        : { ...common, action: 'download', subject: 'the update' }
    );
  }
  if (phase === 'install') {
    return lastResort(
      err,
      installer
        ? { ...common, action: 'start the update', file: installer, next: 'open the downloaded installer yourself, or try again.' }
        : { ...common, action: 'start', subject: 'the update', next: 'open the downloaded installer yourself, or try again.' }
    );
  }
  return lastResort(err, { ...common, action: 'check for updates for', subject: 'Omnicast' });
}

function snapshot() {
  return { ...state, log: logLines.slice(-30) };
}

function emit() {
  if (target && !target.isDestroyed() && target.webContents) {
    target.webContents.send('update:state', snapshot());
  }
}

function set(patch) {
  Object.assign(state, patch);
  emit();
}

// ---------------------------------------------------------------------------
// configuration
// ---------------------------------------------------------------------------

/**
 * Where the feed may come from, in order of precedence:
 *
 *   1. `OMNICAST_UPDATE_FEED` — the escape hatch the release tests use to point
 *      a build at a local server. It is never set in a shipped app.
 *   2. `resources/app-update.yml`, which electron-builder writes from
 *      `build.publish` in package.json — the build's own default.
 *   3. The address compiled into the code, so a build always has a real source.
 *
 * Nothing here is reachable from the window: the source is fixed, and no part
 * of the app shows, logs or names it.
 */

/** Where the released files are served: the newest GitHub release's assets. */
const DEFAULT_FEED = 'https://github.com/Exoric1/Omnicast/releases/latest/download/';

// Reserved by RFC 2606 / RFC 6761: these can never resolve. A source typed into
// the app is refused if it names one, because it can never serve updates.
const RESERVED_HOST = /(^|\.)(invalid|test|example|localhost)$|(^|\.)example\.(com|net|org)$/i;

/** A feed override makes the updater runnable outside a packaged build. */
function feedOverride() {
  const raw = process.env.OMNICAST_UPDATE_FEED;
  return raw && raw.trim() ? raw.trim() : null;
}

/** True only for a loopback test server address. */
function isLoopbackFeed(raw) {
  try {
    const u = new URL(String(raw || '').trim());
    return (u.protocol === 'https:' || u.protocol === 'http:') && LOOPBACK.has(String(u.hostname).toLowerCase());
  } catch {
    return false;
  }
}

function devConfigForced() {
  return Boolean(feedOverride()) || process.env.OMNICAST_UPDATE_DEV_CONFIG === '1';
}

function isSupported() {
  return app.isPackaged || devConfigForced();
}

function devConfigPath() {
  return path.join(app.getAppPath(), 'dev-app-update.yml');
}

/** The url written into the build's own update config, if there is one. */
async function readBuildFeed() {
  // electron-updater lets the path be redirected (the test harness does this),
  // and the url we report has to be the one that will really be read.
  let file = null;
  try {
    const { autoUpdater } = require('electron-updater');
    if (autoUpdater && typeof autoUpdater.updateConfigPath === 'string' && autoUpdater.updateConfigPath) {
      file = autoUpdater.updateConfigPath;
    }
  } catch {
    /* not loaded yet: fall back to the standard locations */
  }
  if (!file) {
    file = app.isPackaged
      ? path.join(process.resourcesPath || '', 'app-update.yml')
      : devConfigPath();
  }

  try {
    const raw = await fsp.readFile(file, 'utf8');
    const hit = /^\s*url:\s*(.+?)\s*$/m.exec(raw);
    if (hit) return hit[1].replace(/^['"]|['"]$/g, '');
  } catch {
    /* no config on disk */
  }
  return null;
}

/** An address reserved for examples, which must never be queried or trusted. */
function isReservedAddress(url) {
  try {
    return RESERVED_HOST.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

/**
 * The feed actually in force. The URL stays inside this module; only the fact
 * that a source exists ever leaves it.
 * @returns {Promise<{url: string, source: 'environment'|'build'|'default', configured: boolean}>}
 */
async function resolveFeed() {
  const override = feedOverride();
  if (override) {
    // Outside a packaged build the test override may point at a local server
    // (plain HTTP loopback) or any HTTPS address. A shipped build accepts only
    // a loopback address, so an environment variable cannot redirect a real
    // installation to another server.
    const accepted = app.isPackaged
      ? isLoopbackFeed(override)
      : isAllowedFeedUrl(override, { allowLoopbackHttp: true });
    if (accepted) {
      return { url: override, source: 'environment', configured: true };
    }
    fileLog.warn('update_source_refused', {
      reason:
        app.isPackaged && !isLoopbackFeed(override)
          ? 'A packaged build accepts a test source only on the loopback interface.'
          : feedPolicyReason(override, { allowLoopbackHttp: true }),
    });
  }

  const built = await readBuildFeed();
  if (built && !isReservedAddress(built) && isAllowedFeedUrl(built)) {
    return { url: built, source: 'build', configured: true };
  }
  if (built && !isReservedAddress(built)) {
    // A plain-HTTP or malformed build feed is refused instead of used.
    fileLog.warn('update_source_refused', { reason: feedPolicyReason(built) });
  }

  if (!isAllowedFeedUrl(DEFAULT_FEED)) {
    fileLog.error('update_source_invalid', { reason: feedPolicyReason(DEFAULT_FEED) });
    return { url: '', source: 'none', configured: false };
  }
  return { url: DEFAULT_FEED, source: 'default', configured: true };
}

/** The feed in force, resolved once at init and again whenever the user changes it. */
let activeFeed = { url: DEFAULT_FEED, source: 'default', configured: true };

/** The status an idle updater should report, given how it is configured. */
function idleStatus() {
  return isSupported() ? 'idle' : 'unsupported';
}

// ---------------------------------------------------------------------------
// updater construction
// ---------------------------------------------------------------------------

function createUpdater() {
  if (updater) return updater;

  // Lazy on purpose - see the module comment.
  const { autoUpdater } = require('electron-updater');

  autoUpdater.autoDownload = false;
  // A downloaded update is applied when the user next quits, so choosing "Later"
  // is not the same as throwing the download away. On macOS nothing is ever
  // downloaded by the updater itself (see downloadMacUpdate), so this stays off:
  // there is no Squirrel download for it to install at quit.
  autoUpdater.autoInstallOnAppQuit = !IS_MAC;
  autoUpdater.autoRunAppAfterInstall = true;
  // Only NSIS installers are built, so a "web installer" package is never a
  // legitimate target.
  autoUpdater.disableWebInstaller = true;

  if (devConfigForced() && !app.isPackaged) autoUpdater.forceDevUpdateConfig = true;

  // A feed the harness passed in has to be pushed into the updater explicitly:
  // left alone it reads only the build's own config.
  if (activeFeed.configured && activeFeed.source === 'environment') {
    autoUpdater.setFeedURL({ provider: 'generic', url: activeFeed.url });
  }

  autoUpdater.logger = {
    info: (m) => log('info', m),
    warn: (m) => log('warn', m),
    error: (m) => log('error', m),
    debug: (m) => log('debug', m),
  };

  updater = autoUpdater;
  return updater;
}

function updaterReady() {
  try {
    return createUpdater();
  } catch (err) {
    set({ status: 'error', error: updateError(err, 'load') });
    return null;
  }
}

// ---------------------------------------------------------------------------
// release metadata
// ---------------------------------------------------------------------------

/** Release notes arrive as markdown, HTML or an array of per-version blobs. */
function flattenNotes(notes) {
  if (!notes) return '';
  if (typeof notes === 'string') return plainText(notes);
  if (Array.isArray(notes)) {
    return notes
      .map((n) => {
        if (typeof n === 'string') return plainText(n);
        const head = n && n.version ? `v${n.version}\n` : '';
        return head + plainText((n && n.note) || '');
      })
      .filter(Boolean)
      .join('\n\n')
      .trim();
  }
  return '';
}

function plainText(s) {
  return String(s)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '\u2022 ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function describe(info) {
  const files = Array.isArray(info && info.files) ? info.files : [];
  const primary = files[0] || null;
  return {
    latestVersion: (info && info.version) || null,
    releaseName: typeof (info && info.releaseName) === 'string' ? info.releaseName : '',
    releaseNotes: flattenNotes(info && info.releaseNotes),
    releaseDate: (info && info.releaseDate) || null,
    downloadSize: primary && Number(primary.size) ? Number(primary.size) : 0,
  };
}

// ---------------------------------------------------------------------------
// wiring
// ---------------------------------------------------------------------------

function wire() {
  if (wired) return;
  wired = true;

  const u = updaterReady();
  if (!u) return;

  u.on('checking-for-update', () => set({ status: 'checking', error: null }));

  u.on('update-available', (info) => {
    const next = { ...describe(info), error: null, checkedAt: Date.now() };
    if (state.downloadedVersion !== next.latestVersion) state.installerOpened = false;
    // A background re-check must never undo a download that already finished:
    // the installer is on disk, so the honest state is "ready", not "available".
    if (state.downloadedVersion && state.downloadedVersion === next.latestVersion) {
      set({ ...next, status: 'ready', percent: 100, canInstall: true, canDownload: false });
      return;
    }
    set({ ...next, status: 'available', percent: 0, canInstall: false, canDownload: true });
  });

  u.on('update-not-available', (info) => {
    // Same reasoning: once downloaded, the update is real regardless of what the
    // feed says now, and it will still install on quit.
    if (state.downloadedVersion) {
      set({ status: 'ready', percent: 100, canInstall: true, checkedAt: Date.now() });
      return;
    }
    set({
      status: 'current',
      latestVersion: (info && info.version) || state.currentVersion,
      error: null,
      checkedAt: Date.now(),
      canDownload: false,
      canInstall: false,
    });
  });

  // electron-updater reports every chunk. Repainting the window that often is
  // wasted work, so progress is coalesced to ten updates a second (the first
  // tick is always sent at once, and the final state comes from
  // update-downloaded).
  let lastProgressAt = 0;
  let progressTimer = null;
  let latestProgress = null;
  const sendProgress = () => {
    progressTimer = null;
    if (!latestProgress) return;
    const p = latestProgress;
    latestProgress = null;
    lastProgressAt = Date.now();
    set({
      status: 'downloading',
      percent: Number(p && p.percent) || 0,
      transferred: Number(p && p.transferred) || 0,
      total: Number(p && p.total) || 0,
      bytesPerSecond: Number(p && p.bytesPerSecond) || 0,
      error: null,
    });
  };
  const stopProgress = () => {
    if (progressTimer) clearTimeout(progressTimer);
    progressTimer = null;
    latestProgress = null;
  };

  u.on('download-progress', (p) => {
    latestProgress = p;
    const now = Date.now();
    if (!lastProgressAt || now - lastProgressAt >= 100) {
      sendProgress();
    } else if (!progressTimer) {
      progressTimer = setTimeout(sendProgress, 100 - (now - lastProgressAt));
    }
  });

  u.on('update-downloaded', (info) => {
    stopProgress();
    const done = describe(info);
    set({
      ...done,
      downloadedVersion: done.latestVersion,
      status: 'ready',
      percent: 100,
      canInstall: true,
      canDownload: false,
      error: null,
    });
    // No question: the update installs and the app comes back by itself. This
    // is what "restart and install" used to ask, one click too late.
    log('info', `Version ${done.latestVersion || ''} downloaded; installing now.`);
    autoInstallNow();
  });

  u.on('error', (err) => {
    if (state.status === 'installing') return;
    set({
      status: 'error',
      error: updateError(err, state.status === 'downloading' ? 'download' : 'check'),
      canDownload: state.latestVersion != null,
    });
  });
}

/** Install a finished download without asking. Waits for a running batch. */
function autoInstallNow() {
  if (IS_MAC) return; // macOS opens the new disk image so the new app can be dragged to Applications
  if (!state.downloadedVersion) return;
  if (conversionBusy) {
    pendingInstall = true;
    log('info', 'An update is ready; it will install when this batch finishes.');
    return;
  }
  installUpdate();
}

// ---------------------------------------------------------------------------
// public operations
// ---------------------------------------------------------------------------

async function init(win) {
  target = win;
  state.currentVersion = app.getVersion();
  state.packaged = app.isPackaged;
  activeFeed = await resolveFeed();
  state.supported = isSupported();
  set({ status: idleStatus() });
}

async function checkForUpdates({ trigger = 'manual' } = {}) {
  if (!isSupported()) {
    set({ status: 'unsupported', trigger, checkedAt: Date.now(), error: null });
    return snapshot();
  }

  const u = updaterReady();
  if (!u) return snapshot();

  wire();
  // A check that runs while an update is already downloaded keeps showing
  // "ready" rather than dropping back to a spinner or a fresh offer.
  set({ trigger, error: null, status: state.downloadedVersion ? 'ready' : 'checking' });

  try {
    const res = await u.checkForUpdates();
    // A null result means electron-updater declined to run (not packaged and no
    // dev config). Say so rather than leaving a spinner up forever.
    if (!res && state.status === 'checking' && !state.downloadedVersion) {
      set({ status: 'unsupported', error: null, checkedAt: Date.now() });
    }
  } catch (err) {
    set({ status: 'error', error: updateError(err, 'check'), checkedAt: Date.now() });
  }

  return snapshot();
}

// ---------------------------------------------------------------------------
// macOS: hand over the disk image
// ---------------------------------------------------------------------------

/**
 * Remove the browser download quarantine flag from a file this app saved.
 *
 * The flag lives on the disk image. While it is there, macOS blocks the disk
 * image and the app inside it. Clearing it needs no admin rights because the
 * app owns the file it downloaded.
 */
function stripQuarantine(filePath) {
  if (process.platform !== 'darwin') return Promise.resolve({ ok: true, skipped: true });
  return new Promise((resolve) => {
    execFile('xattr', ['-dr', 'com.apple.quarantine', filePath], { timeout: 15000 }, (err, _stdout, stderr) => {
      if (!err) {
        log('info', `Cleared the download quarantine flag on ${path.basename(filePath)}.`);
        resolve({ ok: true });
        return;
      }
      const detail = String(stderr || (err && err.message) || err).trim();
      // xattr exits non-zero when there is no flag to remove; that is not a fault.
      if (!/no such xattr|attribute not found/i.test(detail)) {
        log('warn', `Could not clear the download quarantine flag on ${path.basename(filePath)}: ${redact(detail)}`);
      }
      resolve({ ok: false, error: detail });
    });
  });
}

/** The disk image for a version, named the way the release names it. */
function macDmgUrl(version) {
  const base = activeFeed.url.endsWith('/') ? activeFeed.url : `${activeFeed.url}/`;
  return `${base}Omnicast-${version}-mac-${MAC_ARCH}.dmg`;
}

/** Pull the sha512 for one file out of a latest-mac.yml manifest. */
function manifestSha512(text, fileName) {
  const blocks = String(text || '').split(/\n(?=\s*-\s+url:)/);
  for (const block of blocks) {
    const url = ((block.match(/^\s*-?\s*url:\s*(.+)$/m) || [])[1] || '').trim().replace(/^['"]|['"]$/g, '');
    if (path.basename(url) !== fileName) continue;
    const sha = ((block.match(/^\s+sha512:\s*(.+)$/m) || [])[1] || '').trim().replace(/^['"]|['"]$/g, '');
    if (sha) return sha;
  }
  return '';
}

/** Read the published checksum for the disk image from the release manifest. */
async function expectedMacChecksum(fileName, allowLoopbackHttp) {
  const base = activeFeed.url.endsWith('/') ? activeFeed.url : `${activeFeed.url}/`;
  const manifestUrl = `${base}latest-mac.yml`;
  if (!isAllowedFeedUrl(manifestUrl, { allowLoopbackHttp })) {
    throw new Error('The update details cannot be read from this update source.');
  }
  let res;
  try {
    res = await fetch(manifestUrl, { redirect: 'follow' });
  } catch {
    throw new Error('The update details could not be read from the update server. Check your internet connection, then try again.');
  }
  if (!isAllowedFeedUrl(res.url || manifestUrl, { allowLoopbackHttp })) {
    try {
      await res.body?.cancel?.();
    } catch {
      /* already closed */
    }
    throw new Error('The update details were redirected to an address that is not allowed.');
  }
  if (!res.ok) throw new Error(`The release server answered HTTP ${res.status} for the update details.`);
  const expected = manifestSha512(await res.text(), fileName);
  if (!expected) {
    throw new Error('The update details did not give a checksum for the disk image, so the update was not downloaded.');
  }
  return expected;
}

/** A path in Downloads that does not replace a file already there. */
function uniqueDownloadPath(dir, fileName) {
  const ext = path.extname(fileName);
  const stem = fileName.slice(0, fileName.length - ext.length);
  let candidate = path.join(dir, fileName);
  for (let n = 2; fs.existsSync(candidate) && n < 100; n += 1) {
    candidate = path.join(dir, `${stem} (${n})${ext}`);
  }
  return candidate;
}

/**
 * Download the disk image into Downloads, reporting the same progress a Windows
 * download reports, so the same window and the same pill describe it.
 */
async function downloadMacDmg(version) {
  const url = macDmgUrl(version);
  const allowLoopbackHttp = activeFeed.source === 'environment';
  if (!isAllowedFeedUrl(url, { allowLoopbackHttp })) {
    throw new Error(feedPolicyReason(url, { allowLoopbackHttp }) || 'The update source is not allowed.');
  }
  const fileName = `Omnicast-${version}-mac-${MAC_ARCH}.dmg`;
  const expected = await expectedMacChecksum(fileName, allowLoopbackHttp);
  const target = uniqueDownloadPath(app.getPath('downloads'), fileName);

  const res = await fetch(url, { redirect: 'follow' });
  if (!isAllowedFeedUrl(res.url || url, { allowLoopbackHttp })) {
    try {
      await res.body?.cancel?.();
    } catch {
      /* already closed */
    }
    throw new Error('The update download was redirected to an address that is not allowed.');
  }
  if (!res.ok) throw new Error(`The release server answered HTTP ${res.status} for ${fileName}.`);
  if (!res.body) throw new Error('The release server sent no file.');

  const total = Number(res.headers.get('content-length')) || 0;
  set({ status: 'downloading', percent: 0, transferred: 0, total, bytesPerSecond: 0, error: null });

  let transferred = 0;
  let lastPaint = 0;
  const hash = crypto.createHash('sha512');
  const out = fs.createWriteStream(target);
  try {
    await new Promise((resolve, reject) => {
      const body = Readable.fromWeb(res.body);
      body.on('data', (chunk) => {
        transferred += chunk.length;
        hash.update(chunk);
        const now = Date.now();
        if (now - lastPaint < 200) return;
        lastPaint = now;
        set({
          percent: total ? Math.min(99, (transferred / total) * 100) : 0,
          transferred,
          total,
        });
      });
      body.on('error', reject);
      out.on('error', reject);
      out.on('finish', resolve);
      body.pipe(out);
    });
  } catch (err) {
    fs.rmSync(target, { force: true });
    throw err;
  }

  const size = fs.statSync(target).size;
  if (!size) {
    fs.rmSync(target, { force: true });
    throw new Error('The downloaded disk image was empty.');
  }
  if (total && size !== total) {
    fs.rmSync(target, { force: true });
    throw new Error(`The download stopped at ${size} of ${total} bytes.`);
  }
  const actual = hash.digest('base64');
  if (actual !== expected) {
    fs.rmSync(target, { force: true });
    throw new Error('The downloaded update did not match its published checksum, so it was removed. Try again.');
  }

  log('info', `Downloaded ${path.basename(target)} (${(size / 1048576).toFixed(1)} MB) into Downloads.`);
  return target;
}

/** The macOS download: the disk image, not the updater's zip. */
async function downloadMacUpdate() {
  if (state.downloadedPath && fs.existsSync(state.downloadedPath)) return snapshot();

  if (!state.latestVersion) {
    const checked = await checkForUpdates({ trigger: 'auto' });
    if (checked.status !== 'available') return snapshot();
  }
  const version = state.latestVersion;

  set({ status: 'downloading', error: null, percent: 0, transferred: 0, total: state.downloadSize || 0 });
  try {
    const file = await downloadMacDmg(version);
    // Clear the disk image's download flag before opening it, so macOS opens
    // the new version without a malware warning.
    await stripQuarantine(file);
    // Open the new disk image straight away so the new app is ready to drag to
    // Applications.
    let opened = false;
    try {
      const openError = await shell.openPath(file);
      opened = !openError;
      if (openError) log('warn', `The downloaded disk image could not be opened: ${redact(openError)}`);
      else log('info', 'Opened the downloaded disk image for the update.');
    } catch (err) {
      log('warn', `The downloaded disk image could not be opened: ${redact((err && err.message) || err)}`);
    }
    set({
      status: 'ready',
      downloadedVersion: version,
      downloadedPath: file,
      installerOpened: opened,
      percent: 100,
      canInstall: true,
      canDownload: false,
      error: null,
    });
  } catch (err) {
    set({ status: 'error', error: updateError(err, 'download') });
  }
  return snapshot();
}

async function downloadUpdate() {
  if (IS_MAC) return downloadMacUpdate();

  const u = updaterReady();
  if (!u) return snapshot();

  if (state.downloadedVersion) return snapshot();
  if (state.status !== 'available' && state.status !== 'error') {
    // Nothing was offered yet, so ask first - the download needs update info.
    const checked = await checkForUpdates({ trigger: 'auto' });
    if (checked.status !== 'available') return snapshot();
  }

  set({ status: 'downloading', error: null, percent: 0, transferred: 0, bytesPerSecond: 0 });

  try {
    await u.downloadUpdate();
    // update-downloaded normally lands first; this is the belt-and-braces path
    // for a provider that resolves without emitting it.
    if (!state.downloadedVersion && state.status === 'downloading') {
      set({ downloadedVersion: state.latestVersion, status: 'ready', percent: 100, canInstall: true });
    }
  } catch (err) {
    set({ status: 'error', error: updateError(err, 'download') });
  }

  return snapshot();
}

/**
 * Quit, install, come back.
 *
 * Refused while a conversion is running: the app has to exit for the installer
 * to replace its files, and ending somebody's batch as a side effect of a
 * button labelled "Restart" would be a nasty surprise.
 */
function installUpdate() {
  if (IS_MAC) {
    // Nothing is installed from here: the caller opens the disk image so the
    // new app can be dragged to Applications. macOS replaces an app in place
    // only when it is Developer ID signed, and these builds are not.
    if (!state.downloadedPath || !fs.existsSync(state.downloadedPath)) {
      return { ok: false, error: 'No update has been downloaded yet.' };
    }
    log('info', `Opening ${path.basename(state.downloadedPath)}; drag the new Omnicast to Applications.`);
    return { ok: true, manual: true, path: state.downloadedPath, version: state.downloadedVersion };
  }

  const u = updaterReady();
  if (!u) return { ok: false, error: state.error || 'The updater is unavailable.' };

  // Keyed off the download itself rather than the transient status, so a check
  // racing in the background cannot make the button lie.
  if (!state.downloadedVersion) {
    return { ok: false, error: 'No update has been downloaded yet.' };
  }
  if (state.status === 'installing') {
    return { ok: false, error: 'The installer is already starting.' };
  }
  if (conversionBusy) {
    return { ok: false, error: 'A conversion is running — finish or cancel it first, then restart.' };
  }

  set({ status: 'installing' });
  // setImmediate so the renderer receives "installing" before the process goes.
  setImmediate(() => {
    try {
      u.quitAndInstall(true, true);
    } catch (err) {
      set({ status: 'error', error: updateError(err, 'install') });
    }
  });

  return { ok: true };
}

/** The main process tells the updater when a batch is in flight. */
function setConversionBusy(busy) {
  conversionBusy = Boolean(busy);
  // An install that was waiting for the batch goes ahead the moment it ends.
  if (!conversionBusy && pendingInstall) {
    pendingInstall = false;
    installUpdate();
  }
}

/** Check on launch, then periodically, without ever nagging. */
function scheduleAutoCheck(delayMs = 2500) {
  if (!isSupported()) return;
  setTimeout(() => {
    checkForUpdates({ trigger: 'auto' }).catch((err) => log('error', err.message));
  }, delayMs).unref?.();

  if (!checkTimer) {
    checkTimer = setInterval(() => {
      checkForUpdates({ trigger: 'auto' }).catch((err) => log('error', err.message));
    }, CHECK_INTERVAL_MS);
    checkTimer.unref?.();
  }
}

// ---------------------------------------------------------------------------
// introspection (tests + diagnostics)
// ---------------------------------------------------------------------------

function getState() {
  return snapshot();
}

function getLog() {
  return logLines.slice();
}

/**
 * Offline report of the update channel, resolving the feed exactly the way the
 * running app does. Used by the doctor.
 */
async function inspectUpdater() {
  const feed = await resolveFeed();
  const info = {
    currentVersion: app.getVersion(),
    packaged: app.isPackaged,
    supported: isSupported(),
    // The address itself is never reported, here or in a diagnostics file.
    feedConfigured: feed.configured,
    feedSource: feed.source === 'environment' ? 'test override' : 'built into the app',
    devConfig: devConfigForced(),
    devConfigPath: app.isPackaged ? null : devConfigPath(),
    devConfigExists: !app.isPackaged && fs.existsSync(devConfigPath()),
    packagedConfigExists:
      app.isPackaged && Boolean(process.resourcesPath) && fs.existsSync(path.join(process.resourcesPath, 'app-update.yml')),
    available: false,
    version: null,
    error: null,
  };

  try {
    const { autoUpdater } = require('electron-updater');
    info.available = Boolean(autoUpdater && typeof autoUpdater.checkForUpdates === 'function');
    info.version = require('electron-updater/package.json').version;
  } catch (err) {
    info.error = updateError(err, 'load');
  }

  return info;
}

module.exports = {
  init,
  checkForUpdates,
  downloadUpdate,
  installUpdate,
  setConversionBusy,
  scheduleAutoCheck,
  getState,
  getLog,
  inspectUpdater,
  stripQuarantine,
};
