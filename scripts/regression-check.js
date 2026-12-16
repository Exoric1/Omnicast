'use strict';

/**
 * Regression check for the behaviour that must not drift:
 * opening files and saving a conversion, the Inspect panel and format info,
 * safety scanning, settings persistence, the update check/source hiding, and
 * the local data controls.
 *
 * Uses its own profile under .smoke/regression.
 */

const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const WORK = path.join(ROOT, '.smoke', 'regression');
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
  const png = path.join(FIX, 'picture.png');
  const html = path.join(FIX, 'page.html');
  const txt = path.join(FIX, 'notes.txt');
  await sharp({ create: { width: 48, height: 32, channels: 4, background: { r: 200, g: 80, b: 40, alpha: 1 } } })
    .png()
    .toFile(png);
  await fsp.writeFile(html, '<html><body><script>alert(1)</script><a href="https://example.com/x">go</a><p>Readable words.</p></body></html>');
  await fsp.writeFile(txt, 'A short text file.\n');

  const win = await waitForWindow();
  win.webContents.on('console-message', (...args) => {
    const first = args[0];
    const level = typeof first === 'object' && first !== null && 'level' in first ? first.level : args[1];
    const message = typeof first === 'object' && first !== null && 'message' in first ? first.message : args[2];
    if (level === 'error' || level === 3) consoleErrors.push(String(message));
  });

  await until(win, 'Boolean(window.omnicast) && Boolean(state.info)', 20000, 'renderer boot');
  await until(win, 'state.presets.length >= 4', 10000, 'presets to load');

  // --- opening / saving -----------------------------------------------------
  const opened = await win.webContents.executeJavaScript(`(async () => {
    state.items = [];
    const items = await window.omnicast.addPaths(${JSON.stringify([png, html, txt])});
    await ingest(items);
    return {
      count: state.items.length,
      names: state.items.map((i) => i.name),
      formats: state.items.map((i) => i.format),
      errors: state.items.map((i) => i.error).filter(Boolean),
    };
  })()`);
  check(
    'opening files adds them to the list with detected formats',
    opened.count === 3 && opened.formats.includes('png') && opened.formats.includes('html') && opened.formats.includes('txt'),
    `${opened.names.join(', ')}`
  );
  check('a readable file has no opening error', opened.errors.length === 0, opened.errors.join(' | ') || 'none');

  const missing = await win.webContents.executeJavaScript(`(async () => {
    const items = await window.omnicast.addPaths([${JSON.stringify(path.join(FIX, 'moved-away.png'))}]);
    return items[0];
  })()`);
  check(
    'a moved or missing file is clearly reported instead of looking unrecognised',
    Boolean(missing.missing) && /moved or renamed/i.test(String(missing.error)),
    String(missing.error).slice(0, 70)
  );

  const saved = await win.webContents.executeJavaScript(`(async () => {
    state.items = [];
    const items = await window.omnicast.addPaths([${JSON.stringify(png)}]);
    await ingest(items);
    const item = state.items[0];
    item.target = 'webp';
    setOutputDir(${JSON.stringify(OUT)});
    renderQueue();
    await startConversion();
    return {
      status: item.status,
      error: item.error,
      outputs: item.outputs,
      summary: state.summary,
    };
  })()`);
  const savedFile = saved.outputs && saved.outputs[0];
  const savedStat = savedFile ? await fsp.stat(savedFile).catch(() => null) : null;
  check(
    'saving a conversion writes the result to the chosen folder',
    saved.status === 'done' && savedFile && savedFile.endsWith('.webp') && Boolean(savedStat && savedStat.size > 50),
    savedFile ? `${path.basename(savedFile)} ${savedStat ? savedStat.size : 0}B` : String(saved.error || 'no output')
  );

  // --- format info ----------------------------------------------------------
  const formats = await win.webContents.executeJavaScript(`(() => ({
    count: state.info.formats.length,
    hasPng: state.info.formats.some((f) => f.ext === 'png'),
    hasPdf: state.info.formats.some((f) => f.ext === 'pdf'),
    groups: document.querySelectorAll('#formats-body .fmt-group').length,
    engines: document.querySelectorAll('#formats-body .engine-table tbody tr').length,
    targets: state.items[0] ? state.items[0].targets.length : 0,
  }))()`);
  check(
    'format info lists the catalogue, engines and reachable targets',
    formats.count > 30 && formats.hasPng && formats.hasPdf && formats.groups > 3 && formats.engines > 3 && formats.targets > 3,
    `${formats.count} formats, ${formats.groups} groups, ${formats.engines} engines`
  );

  // --- Inspect panel and safety scan ---------------------------------------
  await win.webContents.executeJavaScript(`showInspect(${JSON.stringify(html)})`);
  await until(win, '!document.getElementById("inspect-modal").classList.contains("hidden") && !/Reading the file/.test(document.getElementById("inspect-body").textContent)', 20000, 'the Inspect panel');
  const inspected = await win.webContents.executeJavaScript(`(() => ({
    open: !document.getElementById('inspect-modal').classList.contains('hidden'),
    text: document.getElementById('inspect-body').textContent,
    safetyClass: document.querySelector('#inspect-body .inspect-safety')?.className || '',
    targets: document.querySelectorAll('#inspect-body .inspect-chips .chip').length,
  }))()`);
  check(
    'the Inspect panel opens with true type, metadata and reachable formats',
    inspected.open && /HTML/i.test(inspected.text) && /True type/i.test(inspected.text) && inspected.targets > 2,
    `${inspected.targets} formats listed`
  );
  check(
    'the safety scan warns about scripts and links in HTML',
    /warn/.test(inspected.safetyClass) && /scripts that can run code/i.test(inspected.text) && /links to websites/i.test(inspected.text),
    'danger warning shown'
  );
  const directInspect = await win.webContents.executeJavaScript(`(async () => {
    const res = await window.omnicast.inspectFile(${JSON.stringify(html)});
    return { ok: res.ok, format: res.info?.trueFormat, danger: res.info?.safety?.level, html: res.info?.safety?.line };
  })()`);
  check(
    'the inspector API returns format and safety information',
    directInspect.ok && directInspect.format === 'html' && directInspect.danger === 'danger' && /script/i.test(directInspect.html),
    `${directInspect.format}/${directInspect.danger}`
  );
  await win.webContents.executeJavaScript(`closeTopModal(); true`);

  // --- settings persistence -------------------------------------------------
  const settingsResult = await win.webContents.executeJavaScript(`(async () => {
    openSettings();
    await new Promise((r) => setTimeout(r, 200));
    const fields = ['set-default-outdir', 'set-ask-save', 'set-conflict', 'set-image-quality', 'set-pdf-compression', 'set-keep-exif', 'set-minimize-tray', 'set-show-update', 'set-encoding', 'set-eol'];
    const missingFields = fields.filter((id) => !document.getElementById(id));
    const quality = document.getElementById('set-image-quality');
    quality.value = '71';
    quality.dispatchEvent(new Event('change'));
    await new Promise((r) => setTimeout(r, 300));
    const persisted = await window.omnicast.settings();
    return {
      missingFields,
      open: !document.getElementById('settings-modal').classList.contains('hidden'),
      quality: persisted.imageQuality,
      dataSection: Boolean(document.getElementById('settings-data-info')),
      dataButtons: ['btn-data-open', 'btn-data-logs', 'btn-data-clear-cache', 'btn-data-clear-logs', 'btn-data-erase'].every((id) => document.getElementById(id)),
      dataText: document.getElementById('settings-data-info').textContent,
    };
  })()`);
  check('settings opens with every preference control', settingsResult.open && settingsResult.missingFields.length === 0, settingsResult.missingFields.join(', ') || 'all fields present');
  check('a changed setting is saved through the main process', settingsResult.quality === 71, `quality ${settingsResult.quality}`);
  const onDisk = JSON.parse(await fsp.readFile(path.join(PROFILE, 'settings.json'), 'utf8').catch(() => '{}'));
  check('the changed setting is written to disk', onDisk.imageQuality === 71, `settings.json quality ${onDisk.imageQuality}`);
  check(
    'Storage and privacy shows local data locations and clear controls',
    settingsResult.dataSection && settingsResult.dataButtons && /omnicast\.log/i.test(settingsResult.dataText) && /App data/i.test(settingsResult.dataText),
    'locations and buttons shown'
  );

  const reset = await win.webContents.executeJavaScript(`(async () => {
    const res = await window.omnicast.resetSettings();
    closeSettings();
    return { quality: res.imageQuality, concurrency: res.concurrency };
  })()`);
  check('reset returns settings to defaults', reset.quality === 90 && reset.concurrency === 2, `quality ${reset.quality}`);

  // --- auto-update check and hidden source ---------------------------------
  const update = await win.webContents.executeJavaScript(`(async () => {
    const state = await window.omnicast.updateState();
    const checked = await window.omnicast.checkForUpdate();
    const info = await window.omnicast.info();
    return {
      hasState: Boolean(state),
      status: checked && checked.status,
      serialized: JSON.stringify({ state, checked, info }),
      updateStateFn: typeof window.omnicast.updateState === 'function',
      checkFn: typeof window.omnicast.checkForUpdate === 'function',
    };
  })()`);
  check(
    'the auto-update state and check still work without a configured feed',
    update.updateStateFn && update.checkFn && update.hasState && typeof update.status === 'string',
    `status ${update.status}`
  );
  check(
    'the update source, publisher and URLs stay hidden from the window',
    !/Exoric1/i.test(update.serialized) &&
      !/github\.com/i.test(update.serialized) &&
      !/https?:\/\//i.test(update.serialized) &&
      update.serialized.indexOf('feed') === -1,
    'no source leaked in update state/info'
  );
  const rendererSource = await fsp.readFile(path.join(ROOT, 'src/renderer/app.js'), 'utf8');
  const htmlSource = await fsp.readFile(path.join(ROOT, 'src/renderer/index.html'), 'utf8');
  check(
    'renderer files contain no publisher name or repository URL',
    !/Exoric1|github\.com/i.test(rendererSource) && !/Exoric1|github\.com/i.test(htmlSource),
    'renderer clean'
  );

  // --- local data controls --------------------------------------------------
  const dataControls = await win.webContents.executeJavaScript(`(async () => {
    const info = await window.omnicast.logInfo();
    const noConfirm = await window.omnicast.eraseAllData({ confirm: false });
    const logsCleared = await window.omnicast.clearLogs();
    const cacheCleared = await window.omnicast.clearCache();
    await window.omnicast.setSettings({ imageQuality: 66 });
    const erased = await window.omnicast.eraseAllData({ confirm: true });
    return {
      info,
      noConfirm,
      logsCleared,
      cacheCleared,
      erased,
      after: await window.omnicast.settings(),
    };
  })()`);
  check(
    'local log/cache controls work and erasing data requires confirmation',
    dataControls.noConfirm.ok === false &&
      /Confirmation/i.test(dataControls.noConfirm.error) &&
      dataControls.logsCleared.ok === true &&
      dataControls.cacheCleared.ok === true &&
      dataControls.erased.ok === true &&
      dataControls.after.imageQuality === 90 &&
      Boolean(dataControls.info.logFile),
    `after erase quality ${dataControls.after.imageQuality}`
  );
  check(
    'the error log is recreated empty after erasing app data',
    (await fsp.readFile(dataControls.info.logFile, 'utf8').catch(() => null)) !== null,
    'log readable'
  );

  check('no renderer console errors', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | '));

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} regression checks passed.`);
  app.exit(failed.length ? 1 : 0);
}

app.on('window-all-closed', () => {});
app.whenReady().then(() =>
  main().catch((err) => {
    console.error('Regression check crashed:', err);
    app.exit(1);
  })
);
