'use strict';

/**
 * Window-size and slow-work check.
 *
 * Resizes the real window to 880×620, 1180×780 and 1600×1000, checks that no
 * part overflows or disappears, then converts a slow test clip while sampling
 * requestAnimationFrame and progress to prove the UI stays responsive and shows
 * movement. Also checks the loading and empty-folder notices.
 */

const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const WORK = path.join(ROOT, '.smoke', 'window');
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

const MEASURE = `(() => {
  const rect = (sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
  };
  const rows = [...document.querySelectorAll('.queue-item')];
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
    rows: rows.length,
    clippedRows: rows.filter((r) => r.scrollWidth - r.clientWidth > 2).length,
    statusesVisible: rows.filter((r) => {
      const s = r.querySelector('.item-status');
      return s && s.getBoundingClientRect().height > 0;
    }).length,
    selects: document.querySelectorAll('.item-target .select').length,
    side: rect('.side-pane'),
    sideVisible: (() => {
      const s = document.querySelector('.side-pane');
      if (!s) return false;
      const b = s.getBoundingClientRect();
      return b.width > 100 && b.x + b.width <= window.innerWidth + 1;
    })(),
    convertVisible: (() => {
      const b = document.getElementById('btn-convert');
      return Boolean(b && b.getBoundingClientRect().width > 0);
    })(),
    stageVisible: (() => {
      const b = document.getElementById('pipeline');
      return Boolean(b && b.getBoundingClientRect().height > 0);
    })(),
  };
})()`;

async function main() {
  const sharp = require('sharp');
  const { runProcess } = require('../src/core/util');
  const { ffmpegPath } = require('../src/core/bins');

  const png = path.join(FIX, 'sample.png');
  const slow = path.join(FIX, 'slow.mp4');
  const emptyDir = path.join(FIX, 'empty');
  await sharp({ create: { width: 80, height: 60, channels: 4, background: { r: 10, g: 120, b: 220, alpha: 1 } } })
    .png()
    .toFile(png);
  await fsp.mkdir(emptyDir, { recursive: true });

  let haveSlow = false;
  try {
    await runProcess(ffmpegPath(), [
      '-y', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=25:duration=7',
      '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo',
      '-map', '0:v', '-map', '1:a', '-t', '7',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', slow,
    ]);
    haveSlow = fs.existsSync(slow) && fs.statSync(slow).size > 0;
  } catch {
    haveSlow = false;
  }

  const win = await waitForWindow();
  win.webContents.on('console-message', (...args) => {
    const first = args[0];
    const level = typeof first === 'object' && first !== null && 'level' in first ? first.level : args[1];
    const message = typeof first === 'object' && first !== null && 'message' in first ? first.message : args[2];
    if (level === 'error' || level === 3) consoleErrors.push(String(message));
  });

  await until(win, 'Boolean(window.omnicast) && Boolean(state.info)', 20000, 'renderer boot');

  const paths = [png, slow].filter(Boolean);
  await win.webContents.executeJavaScript(`(async () => {
    state.items = [];
    const items = await window.omnicast.addPaths(${JSON.stringify(paths)});
    await ingest(items);
    for (const item of state.items) item.target = item.format === 'png' ? 'webp' : 'mp4';
    setOutputDir(${JSON.stringify(OUT)});
    renderQueue();
    return true;
  })()`);

  // --- layouts at three window sizes --------------------------------------
  for (const [width, height] of [
    [880, 620],
    [1180, 780],
    [1600, 1000],
  ]) {
    win.setSize(width, height);
    await sleep(450);
    const m = await win.webContents.executeJavaScript(MEASURE);
    const tag = `${width}×${height} (viewport ${m.viewport.w}×${m.viewport.h})`;
    check(`no horizontal overflow at ${tag}`, m.bodyOverflow <= 1 && m.toolbarOverflow <= 1 && m.queueOverflow <= 1, `body ${m.bodyOverflow}, toolbar ${m.toolbarOverflow}, queue ${m.queueOverflow}`);
    check(
      `queue rows and controls stay usable at ${tag}`,
      m.rows === paths.length &&
        m.clippedRows === 0 &&
        m.statusesVisible === m.rows &&
        m.selects === m.rows &&
        m.sideVisible &&
        m.convertVisible &&
        m.stageVisible,
      `${m.rows} rows, side ${m.sideVisible ? 'visible' : 'hidden'}`
    );
  }

  // --- loading state and empty folder notice ------------------------------
  const states = await win.webContents.executeJavaScript(`(async () => {
    state.items = [];
    const pending = addPaths([${JSON.stringify(png)}]);
    const loadingVisible = !document.getElementById('loading-state').classList.contains('hidden');
    const loadingText = document.getElementById('loading-text').textContent;
    await pending;
    const loadingCleared = document.getElementById('loading-state').classList.contains('hidden');
    await addFolder(${JSON.stringify(emptyDir)});
    const notice = document.getElementById('queue-notice');
    return {
      loadingVisible,
      loadingText,
      loadingCleared,
      noticeVisible: !notice.classList.contains('hidden'),
      noticeText: notice.textContent,
    };
  })()`);
  check(
    'reading files shows a loading indicator and clears it afterwards',
    states.loadingVisible && /Reading files/i.test(states.loadingText) && states.loadingCleared,
    states.loadingText
  );
  check(
    'an empty folder shows a clear notice instead of doing nothing',
    states.noticeVisible && /no files Omnicast can convert/i.test(states.noticeText),
    states.noticeText.slice(0, 80)
  );

  // --- slow conversion: progress moves and the UI keeps painting -----------
  let slowResult = { skipped: true };
  if (haveSlow) {
    slowResult = await win.webContents.executeJavaScript(`(async () => {
      state.items = [];
      const items = await window.omnicast.addPaths([${JSON.stringify(slow)}]);
      await ingest(items);
      const item = state.items[0];
      item.target = 'av1';
      setOutputDir(${JSON.stringify(OUT)});
      renderQueue();
      window.__hb = 0;
      window.__raf = true;
      const tick = () => {
        if (!window.__raf) return;
        window.__hb += 1;
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
      const started = performance.now();
      const run = startConversion();
      let sawBusy = false;
      let maxProgress = 0;
      let progressTicks = 0;
      let lastProgress = -1;
      let progressVisible = false;
      let ariaNow = '';
      let cancelled = false;
      for (let i = 0; i < 150 && state.busy; i += 1) {
        await new Promise((r) => setTimeout(r, 100));
        const current = state.items[0];
        if (current) {
          if (current.status === 'busy') {
            sawBusy = true;
            progressTicks += 1;
            if ((current.progress || 0) > maxProgress) maxProgress = current.progress || 0;
            if (current.progress !== lastProgress) lastProgress = current.progress || 0;
            const wrap = document.getElementById('progress-wrap');
            progressVisible = progressVisible || !wrap.classList.contains('hidden');
            ariaNow = wrap.getAttribute('aria-valuenow') || '';
          }
        }
        if (sawBusy && maxProgress > 0.01 && window.__hb > 10 && progressTicks >= 4) {
          document.getElementById('btn-cancel').click();
          cancelled = true;
          break;
        }
      }
      if (state.busy && !cancelled) {
        document.getElementById('btn-cancel').click();
        cancelled = true;
      }
      await run.catch(() => {});
      for (let i = 0; i < 60 && state.busy; i += 1) await new Promise((r) => setTimeout(r, 100));
      window.__raf = false;
      return {
        sawBusy,
        maxProgress,
        progressTicks,
        heartbeat: window.__hb,
        progressVisible,
        ariaNow,
        cancelled,
        busyAfter: state.busy,
        elapsed: Math.round(performance.now() - started),
        error: state.items[0]?.error || null,
      };
    })()`);
    check(
      'a long conversion reports progress while the window keeps painting',
      slowResult.sawBusy &&
        slowResult.maxProgress > 0.01 &&
        slowResult.progressTicks >= 4 &&
        slowResult.heartbeat > 10 &&
        slowResult.progressVisible &&
        slowResult.ariaNow !== '',
      `progress ${(slowResult.maxProgress * 100).toFixed(1)}%, ${slowResult.heartbeat} animation frames`
    );
    check('cancelling the long conversion returns the UI to ready', slowResult.busyAfter === false, `after ${slowResult.elapsed}ms`);
  } else {
    check('a slow test clip could be generated', false, 'ffmpeg unavailable');
  }

  check('no renderer console errors', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | '));

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} window/progress checks passed.`);
  app.exit(failed.length ? 1 : 0);
}

app.on('window-all-closed', () => {});
app.whenReady().then(() =>
  main().catch((err) => {
    console.error('Window/progress check crashed:', err);
    app.exit(1);
  })
);
