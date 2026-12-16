'use strict';

/**
 * Application smoke test.
 *
 * Boots the real main process (same window, preload, renderer and IPC), adds a
 * real file list, converts a file, and checks the local timing log was written
 * without paths or secrets. Uses its own profile, so the user's settings and
 * recent files are never touched.
 *
 *   npx electron scripts/app-smoke.js
 */

const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const WORK = path.join(ROOT, '.smoke', 'app-smoke');
const PROFILE = path.join(WORK, 'userData');
const FIX = path.join(WORK, 'fixtures');
const OUT = path.join(WORK, 'out');

app.setPath('userData', PROFILE);
fs.rmSync(PROFILE, { recursive: true, force: true });
fs.rmSync(FIX, { recursive: true, force: true });
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(PROFILE, { recursive: true });
fs.mkdirSync(FIX, { recursive: true });
fs.mkdirSync(OUT, { recursive: true });

require('../src/main/index');

const results = [];
const consoleErrors = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function check(name, ok, detail) {
  results.push({ name, ok });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
}

async function waitForWindow(timeoutMs = 25000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const win = BrowserWindow.getAllWindows()[0];
    if (win) {
      if (win.webContents.isLoading()) await sleep(120);
      else return win;
    }
    await sleep(120);
  }
  throw new Error('The application window never appeared.');
}

async function until(win, expression, timeoutMs = 30000, label = 'condition') {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeoutMs) {
    try {
      last = await win.webContents.executeJavaScript(expression);
      if (last) return last;
    } catch (err) {
      last = err.message;
    }
    await sleep(150);
  }
  throw new Error(`Timed out waiting for ${label} (last: ${JSON.stringify(last)})`);
}

async function main() {
  const sharp = require('sharp');
  const png = path.join(FIX, 'logo.png');
  const txt = path.join(FIX, 'notes.txt');
  await sharp({ create: { width: 64, height: 48, channels: 4, background: { r: 30, g: 140, b: 220, alpha: 1 } } })
    .png()
    .toFile(png);
  await fsp.writeFile(txt, 'A short smoke-test note.\n');

  const win = await waitForWindow();
  win.webContents.on('console-message', (...args) => {
    const first = args[0];
    const level = typeof first === 'object' && first !== null && 'level' in first ? first.level : args[1];
    const message = typeof first === 'object' && first !== null && 'message' in first ? first.message : args[2];
    if (level === 'error' || level === 3) consoleErrors.push(String(message));
  });

  await until(win, 'Boolean(window.omnicast) && Boolean(state.info)', 20000, 'renderer boot');
  const boot = await win.webContents.executeJavaScript(`(() => ({
    version: state.info.version,
    formats: state.info.formats.length,
    logPath: state.info.logPath || '',
    title: document.title,
  }))()`);
  check('the main process starts and the window boots', /^\d+\.\d+\.\d+$/.test(String(boot.version)), `v${boot.version}, ${boot.formats} formats`);
  check('the local log path is available to the window', Boolean(boot.logPath && boot.logPath.endsWith('omnicast.log')), boot.logPath ? 'log configured' : 'missing');

  const queued = await win.webContents.executeJavaScript(`(async () => {
    state.items = [];
    const items = await window.omnicast.addPaths(${JSON.stringify([png, txt])});
    await ingest(items);
    return {
      count: state.items.length,
      rows: document.querySelectorAll('.queue-item').length,
      formats: state.items.map((i) => i.format),
      loadingHidden: document.getElementById('loading-state').classList.contains('hidden'),
    };
  })()`);
  check('a file list opens in the queue', queued.count === 2 && queued.rows === 2, `${queued.rows} rows, ${queued.formats.join(', ')}`);
  check('the loading state clears after adding files', queued.loadingHidden === true);

  const loading = await win.webContents.executeJavaScript(`(async () => {
    state.items = [];
    const pending = addPaths([${JSON.stringify(png)}]);
    const visible = !document.getElementById('loading-state').classList.contains('hidden');
    const text = document.getElementById('loading-text').textContent;
    await pending;
    return { visible, text, cleared: document.getElementById('loading-state').classList.contains('hidden') };
  })()`);
  check('reading files shows a loading state', loading.visible === true && /Reading files/i.test(loading.text) && loading.cleared, loading.text);

  const setup = await win.webContents.executeJavaScript(`(() => {
    const item = state.items.find((i) => i.format === 'png');
    item.target = 'webp';
    setOutputDir(${JSON.stringify(OUT)});
    renderQueue();
    return { target: item.target, enabled: !document.getElementById('btn-convert').disabled };
  })()`);
  check('a conversion target can be chosen', setup.target === 'webp' && setup.enabled === true);

  await win.webContents.executeJavaScript('startConversion()');
  await until(win, 'state.busy === false && state.items.some(i => i.status === "done")', 60000, 'basic conversion to finish');
  const result = await win.webContents.executeJavaScript(`(() => {
    const item = state.items.find((i) => i.format === 'png');
    return { status: item.status, error: item.error, outputs: item.outputs, summary: state.summary };
  })()`);
  const output = result.outputs && result.outputs[0];
  const stat = output ? await fsp.stat(output).catch(() => null) : null;
  check('a basic conversion runs through the app', result.status === 'done' && Boolean(stat && stat.size > 50), output ? `${path.basename(output)} ${stat ? stat.size : 0}B` : String(result.error || 'no output'));

  await sleep(300);
  const logFile = path.join(PROFILE, 'logs', 'omnicast.log');
  const logText = await fsp.readFile(logFile, 'utf8').catch(() => '');
  check('startup timing is written to the local log', /startup_window_ready/.test(logText) && /elapsedMs=/.test(logText));
  check('conversion timing is written to the local log', /conversion_job/.test(logText) && /ok=true/.test(logText), logText.split('\n').find((l) => l.includes('conversion_job')) || 'missing');
  check(
    'the local log has no secrets, URLs or user paths',
    !/https?:\/\//i.test(logText) && !/github\.com/i.test(logText) && !/Exoric1/i.test(logText) && !/[A-Za-z]:\\\\Users\\\\/i.test(logText),
    'redacted'
  );
  check('no renderer console errors', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | '));

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} application smoke checks passed.`);
  app.exit(failed.length ? 1 : 0);
}

app.on('window-all-closed', () => {});
app.whenReady().then(() =>
  main().catch((err) => {
    console.error('Application smoke check crashed:', err);
    app.exit(1);
  })
);
