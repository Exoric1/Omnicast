'use strict';

/**
 * Display-scaling check.
 *
 * Windows scaling of 125% and 150% does not make the window smaller in pixels,
 * it divides the same window into fewer CSS pixels. That is exactly what
 * `setZoomFactor` does, so this drives the real window at 100%, 125% and 150%,
 * fills the queue, and fails if anything overflows its box or the side panel
 * stops being reachable.
 *
 *   npx electron scripts/scale-check.js
 */

const { app, BrowserWindow } = require('electron');
const path = require('path');
const fsp = require('fs/promises');

require('../src/main/index');

const FIX = path.join(__dirname, '..', '.smoke', 'fixtures');
const SHOTS = path.join(__dirname, '..', '.smoke', 'shots');

const results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function check(name, ok, detail) {
  results.push({ name, ok });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
}

async function waitForWindow(timeoutMs = 20000) {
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

async function until(win, expression, timeoutMs = 20000, label = 'condition') {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeoutMs) {
    try {
      last = await win.webContents.executeJavaScript(expression);
      if (last) return last;
    } catch (err) {
      last = err.message;
    }
    await sleep(120);
  }
  throw new Error(`Timed out waiting for ${label} (last: ${JSON.stringify(last)})`);
}

const MEASURE = `(() => {
  const box = (sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
  };
  const rows = [...document.querySelectorAll('.queue-item')];
  const overflowing = rows.filter((row) => row.scrollWidth - row.clientWidth > 2).length;
  const statuses = rows.map((r) => r.querySelector('.item-status'));
  return {
    viewport: { w: window.innerWidth, h: window.innerHeight },
    bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
    toolbarOverflow: (() => {
      const t = document.querySelector('.toolbar');
      return t ? t.scrollWidth - t.clientWidth : 0;
    })(),
    queueOverflow: (() => {
      const q = document.querySelector('.queue-pane');
      return q ? q.scrollWidth - q.clientWidth : 0;
    })(),
    side: box('.side-pane'),
    queue: box('.queue-pane'),
    rows: rows.length,
    overflowingRows: overflowing,
    statusesVisible: statuses.filter((s) => s && s.getBoundingClientRect().height > 0).length,
    targetSelects: document.querySelectorAll('.item-target .select').length,
    quickVisible: [...document.querySelectorAll('.quick-actions .btn')].filter((b) => !b.classList.contains('hidden')).length,
    theme: document.documentElement.getAttribute('data-theme'),
    textColor: getComputedStyle(document.body).color,
    panelBg: getComputedStyle(document.querySelector('.panel') || document.body).backgroundColor,
  };
})()`;

async function main() {
  await fsp.mkdir(SHOTS, { recursive: true });
  const win = await waitForWindow();
  await until(win, 'Boolean(window.omnicast)', 15000, 'preload bridge');

  const paths = ['sample.png', 'readme.md', 'clip.mp4', 'tone.wav', 'people.csv'].map((f) => path.join(FIX, f));

  await win.webContents.executeJavaScript(`(async () => {
    const items = await window.omnicast.addPaths(${JSON.stringify(paths)});
    ingest(items);
    const target = document.getElementById('target');
    target.value = 'mp4';
    target.dispatchEvent(new Event('change'));
    return true;
  })()`);
  await sleep(300);

  for (const zoom of [1, 1.25, 1.5]) {
    win.webContents.setZoomFactor(zoom);
    await sleep(500);
    const m = await win.webContents.executeJavaScript(MEASURE);
    const tag = `${Math.round(zoom * 100)}% at ${m.viewport.w}x${m.viewport.h} CSS px`;

    check(`no horizontal overflow (${tag})`, m.bodyOverflow <= 1, `overflow ${m.bodyOverflow}px`);
    check(`toolbar fits (${tag})`, m.toolbarOverflow <= 1, `overflow ${m.toolbarOverflow}px`);
    check(`queue fits its pane (${tag})`, m.queueOverflow <= 1, `overflow ${m.queueOverflow}px`);
    check(
      `rows do not clip their content (${tag})`,
      m.overflowingRows === 0,
      `${m.overflowingRows} of ${m.rows} rows clipped`
    );
    check(`every row keeps its target picker (${tag})`, m.targetSelects === m.rows, `${m.targetSelects} of ${m.rows}`);
    check(`every row keeps its status (${tag})`, m.statusesVisible === m.rows, `${m.statusesVisible} of ${m.rows}`);
    check(`quick actions are reachable (${tag})`, m.quickVisible >= 1, `${m.quickVisible} shown`);
    check(
      `the side panel is still on screen (${tag})`,
      m.side && m.side.w > 100 && m.side.x + m.side.w <= m.viewport.w + 1,
      m.side ? `side ${m.side.w}px at ${m.side.x}` : 'missing'
    );

    if (zoom === 1) {
      await win.webContents.executeJavaScript(
        "document.getElementById('btn-theme').click(); true"
      );
      await sleep(300);
      const light = await win.webContents.executeJavaScript(MEASURE);
      check('the light theme is applied', light.theme === 'light', `${light.theme}`);
      const shot = await win.webContents.capturePage();
      await fsp.writeFile(path.join(SHOTS, 'scale-100-light.png'), shot.toPNG());
      await win.webContents.executeJavaScript("document.getElementById('btn-theme').click(); true");
      await sleep(300);
    }

    const shot = await win.webContents.capturePage();
    await fsp.writeFile(path.join(SHOTS, `scale-${Math.round(zoom * 100)}.png`), shot.toPNG());
  }

  win.webContents.setZoomFactor(1);

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} scaling checks passed.`);
  console.log(`Screenshots: ${SHOTS}`);
  app.exit(failed.length ? 1 : 0);
}

app.on('window-all-closed', () => {});

app.whenReady().then(() =>
  main().catch((err) => {
    console.error('Scale check crashed:', err);
    app.exit(1);
  })
);
