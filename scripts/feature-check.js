'use strict';

/**
 * Feature check: batches, presets, the quality controls, cancel, retry,
 * reordering and a 200-file queue, plus the flight-sim formats (a .pln, an
 * aircraft.cfg and a DDS livery) and the four tools that use them.
 *
 * It drives the real window — same main process, same preload, same renderer —
 * and touches the disk, so a feature that only looks right fails here.
 *
 *   npx electron scripts/feature-check.js
 */

const { app, BrowserWindow } = require('electron');
const path = require('path');
const fsp = require('fs/promises');

require('../src/main/index');

const ROOT = path.join(__dirname, '..');
const FIX = path.join(ROOT, '.smoke', 'fixtures');
const OUT = path.join(ROOT, '.smoke', 'features');
const SHOTS = path.join(ROOT, '.smoke', 'shots');

const results = [];
const consoleErrors = [];
let win;

function check(name, ok, detail) {
  results.push({ name, ok, detail: detail || '' });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function js(expression) {
  return win.webContents.executeJavaScript(expression);
}

async function until(expression, timeoutMs = 60000, label = 'condition') {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeoutMs) {
    try {
      last = await js(expression);
      if (last) return last;
    } catch (err) {
      last = err.message;
    }
    await sleep(150);
  }
  throw new Error(`Timed out waiting for ${label} (last: ${JSON.stringify(last)})`);
}

async function waitForWindow(timeoutMs = 20000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const w = BrowserWindow.getAllWindows()[0];
    if (w) {
      if (w.webContents.isLoading()) await sleep(120);
      else return w;
    }
    await sleep(120);
  }
  throw new Error('the window never appeared');
}

/** A tiny DXT1 DDS: every 4x4 block one solid red colour. */
function ddsFixture(width, height) {
  const bx = Math.ceil(width / 4);
  const by = Math.ceil(height / 4);
  const blocks = Buffer.alloc(bx * by * 8);
  for (let i = 0; i < bx * by; i += 1) blocks.writeUInt16LE(0xf800, i * 8);
  const head = Buffer.alloc(128);
  head.write('DDS ', 0, 'latin1');
  head.writeUInt32LE(124, 4);
  head.writeUInt32LE(0x1007, 8);
  head.writeUInt32LE(height, 12);
  head.writeUInt32LE(width, 16);
  head.writeUInt32LE(1, 28);
  head.writeUInt32LE(32, 76);
  head.writeUInt32LE(0x4, 80);
  head.write('DXT1', 84, 'latin1');
  head.writeUInt32LE(0x1000, 108);
  return Buffer.concat([head, blocks]);
}

/** Copy fixtures into a fresh folder tree for the folder tests. */
async function makeTree(dir) {
  await fsp.rm(dir, { recursive: true, force: true });
  await fsp.mkdir(path.join(dir, 'deep', 'deeper'), { recursive: true });
  await fsp.copyFile(path.join(FIX, 'sample.png'), path.join(dir, 'one.png'));
  await fsp.copyFile(path.join(FIX, 'sample.jpg'), path.join(dir, 'deep', 'two.jpg'));
  await fsp.copyFile(path.join(FIX, 'logo.svg'), path.join(dir, 'deep', 'deeper', 'three.svg'));
}

async function main() {
  await fsp.rm(OUT, { recursive: true, force: true });
  await fsp.mkdir(OUT, { recursive: true });
  await fsp.mkdir(SHOTS, { recursive: true });

  win = await waitForWindow();
  win.webContents.on('console-message', (...args) => {
    const first = args[0];
    const level = typeof first === 'object' && first !== null && 'level' in first ? first.level : args[1];
    const message = typeof first === 'object' && first !== null && 'message' in first ? first.message : args[2];
    if (level === 'error' || level === 3) consoleErrors.push(String(message));
  });
  await until('Boolean(window.omnicast) && Boolean(state.info)', 20000, 'boot');
  await until('state.presets.length >= 4', 10000, 'presets to load');

  // --- presets ------------------------------------------------------------
  const builtins = await js(`(() => ({
    names: state.presets.map((p) => p.name),
    hasWebImage: state.presets.some((p) => p.id === 'web-image'),
    selectOptions: document.getElementById('preset-select').options.length,
  }))()`);
  check(
    'built-in presets are ready at launch',
    builtins.names.length >= 4 && builtins.hasWebImage,
    builtins.names.join(', ')
  );

  // A queue that the web-image preset can act on, plus one file it cannot.
  const queued = await js(`(async () => {
    for (const item of state.items) item.target = '';
    state.items = [];
    state.outputDir = ${JSON.stringify(OUT)};
    const items = await window.omnicast.addPaths(${JSON.stringify([
      path.join(FIX, 'sample.png'),
      path.join(FIX, 'sample.jpg'),
      path.join(FIX, 'notes.txt'),
    ])});
    await ingest(items);
    return state.items.map((i) => i.name);
  })()`);
  check('three files are queued for the preset test', queued.length === 3, queued.join(', '));

  const applied = await js(`(() => {
    document.getElementById('preset-select').value = 'web-image';
    document.getElementById('preset-select').dispatchEvent(new Event('change'));
    return {
      targets: state.items.map((i) => i.target),
      quality: state.options.quality,
      maxWidth: state.options.maxWidth,
      strip: state.options.stripMetadata,
      toast: document.querySelector('.toast .t-body')?.textContent || '',
    };
  })()`);
  check(
    'a preset sets the format and its options in one click',
    applied.targets.every((t) => t === 'webp') && applied.quality === 82 && applied.maxWidth === '1920' && applied.strip === true,
    `targets ${JSON.stringify(applied.targets)}, quality ${applied.quality}, max ${applied.maxWidth}`
  );
  check('the preset reports what it applied', /3 files → WEBP/.test(applied.toast), applied.toast);

  // Save a preset through the modal, then find it on disk.
  await js(`(() => {
    openPresetSave();
    document.getElementById('preset-name').value = 'Test preset 640';
    state.options.maxWidth = '640';
  })()`);
  await js('savePreset()');
  await until('state.presets.some(p => p.name === "Test preset 640")', 10000, 'the saved preset');
  const saved = await js(`(() => ({
    inList: state.presets.some((p) => p.id === 'test-preset-640' && p.target === 'webp'),
    options: (state.presets.find((p) => p.id === 'test-preset-640') || {}).options,
    selectHas: [...document.getElementById('preset-select').options].some((o) => o.value === 'test-preset-640'),
  }))()`);
  check(
    'a preset can be saved from the queue and appears in the list',
    saved.inList && saved.selectHas && saved.options.maxWidth === '640',
    JSON.stringify(saved.options)
  );

  const settingsFile = path.join(app.getPath('userData'), 'settings.json');
  const onDisk = JSON.parse(await fsp.readFile(settingsFile, 'utf8').catch(() => '{}'));
  check(
    'presets are kept between launches',
    (onDisk.presets || []).some((p) => p.name === 'Test preset 640'),
    settingsFile
  );

  // --- folder as a job ----------------------------------------------------
  const tree = path.join(OUT, 'tree');
  await makeTree(tree);
  const folder = await js(`(async () => {
    state.items = [];
    await addFolder(${JSON.stringify(tree)});
    return {
      rows: state.items.length,
      rels: state.items.map((i) => i.relDir),
      rooted: state.items.every((i) => i.root === ${JSON.stringify(tree)}),
    };
  })()`);
  check(
    'a folder becomes a job with its tree kept',
    folder.rows === 3 && folder.rooted && folder.rels.includes('deep'),
    `${folder.rows} files, folders ${JSON.stringify(folder.rels)}`
  );

  const folderRun = await js(`(async () => {
    for (const item of state.items) item.target = 'webp';
    document.getElementById('keep-tree').checked = true;
    state.keepTree = true;
    setOutputDir(${JSON.stringify(path.join(OUT, 'tree-out'))});
    await startConversion();
    return {
      summary: state.summary,
      outputs: state.items.flatMap((i) => i.outputs),
    };
  })()`);
  const nested = folderRun.outputs.find((o) => o.includes('deep') && o.includes('three'));
  const flatOne = folderRun.outputs.find((o) => /one\.webp$/.test(o));
  check(
    'every file in the folder converts',
    folderRun.summary && folderRun.summary.done === 3,
    JSON.stringify(folderRun.summary)
  );
  check(
    'the result keeps the folder tree',
    Boolean(nested) && Boolean(flatOne),
    folderRun.outputs.map((o) => path.relative(path.join(OUT, 'tree-out'), o)).join(', ')
  );

  const summaryShown = await js(`(() => {
    const el = document.getElementById('batch-summary');
    return { visible: !el.classList.contains('hidden'), text: el.textContent };
  })()`);
  check(
    'a summary says what happened at the end of the batch',
    summaryShown.visible && /3 converted/.test(summaryShown.text),
    summaryShown.text.trim().slice(0, 90)
  );

  // --- skip files already converted --------------------------------------
  const skipped = await js(`(async () => {
    for (const item of state.items) item.target = 'webp';
    document.getElementById('skip-existing').checked = true;
    state.skipExisting = true;
    await startConversion();
    document.getElementById('skip-existing').checked = false;
    state.skipExisting = false;
    return { summary: state.summary, statuses: state.items.map((i) => i.status) };
  })()`);
  check(
    'files already converted are skipped, not redone',
    skipped.summary && skipped.summary.skipped === 3 && skipped.summary.done === 0,
    JSON.stringify(skipped.summary)
  );

  // --- a queue of 200 ----------------------------------------------------
  const big = await js(`(async () => {
    state.items = [];
    const t0 = performance.now();
    for (let i = 0; i < 200; i += 1) {
      const item = itemFrom({ path: 'C:/fake/frame-' + i + '.png', name: 'frame-' + i + '.png', size: 1024, format: 'png', formatLabel: 'PNG', category: 'image', targets: [{ ext: 'webp', label: 'WebP', cat: 'image', engines: ['sharp'], steps: 1 }] });
      item.target = 'webp';
      state.items.push(item);
    }
    renderQueue();
    const ms = performance.now() - t0;
    return { rows: document.querySelectorAll('.queue-item').length, ms: Math.round(ms) };
  })()`);
  check('200 files queue and render quickly', big.rows === 200 && big.ms < 1500, `${big.rows} rows in ${big.ms}ms`);

  const reorder = await js(`(() => {
    const ids = state.items.slice(0, 3).map((i) => i.id);
    moveItemTo(ids[2], ids[0]);
    const after = state.items.slice(0, 3).map((i) => i.id);
    moveItem(ids[0], 1);
    return { ids, after, rows: document.querySelectorAll('.queue-item').length };
  })()`);
  check(
    'drag and keyboard reorder move the row',
    reorder.after[0] === reorder.ids[2] && reorder.rows === 200,
    `${reorder.ids.join(',')} → ${reorder.after.join(',')}`
  );

  // --- shortcuts sheet ---------------------------------------------------
  const sheet = await js(`(() => {
    document.getElementById('btn-shortcuts').click();
    const open = !document.getElementById('shortcuts-modal').classList.contains('hidden');
    const rows = document.querySelectorAll('#shortcuts-modal .shortcut-table tr').length;
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    const closed = document.getElementById('shortcuts-modal').classList.contains('hidden');
    return { open, rows, closed };
  })()`);
  check('the shortcut sheet opens, lists the keys and closes', sheet.open && sheet.rows >= 6 && sheet.closed, `${sheet.rows} rows`);

  // --- quality controls are offered and honoured -------------------------
  const options = await js(`(async () => {
    state.items = [];
    const items = await window.omnicast.addPaths(${JSON.stringify([path.join(FIX, 'clip.mp4'), path.join(FIX, 'tone.wav')])});
    await ingest(items);
    for (const item of state.items) item.target = item.category === 'video' ? 'mp4' : 'mp3';
    renderOptions();
    const keys = [...document.querySelectorAll('#options [data-opt]')].map((el) => el.dataset.opt);
    // Set every control through the DOM, the way a user would.
    const set = (key, value) => {
      const el = document.querySelector('#options [data-opt="' + key + '"]');
      if (!el) return false;
      if (el.type === 'checkbox') el.checked = value;
      else el.value = value;
      el.dispatchEvent(new Event('input'));
      return true;
    };
    const hadTrim = set('trimStart', '0.4') && set('trimEnd', '1.1');
    const hadBitrate = set('audioBitrate', '96k');
    const hadStrip = set('stripMetadata', true);
    const hadResize = set('maxWidth', '200') && set('resizeFit', 'cover');
    return { keys, hadTrim, hadBitrate, hadStrip, hadResize, job: optionsForJob() };
  })()`);
  check(
    'trim, resize with a fit, audio bitrate and metadata controls appear',
    ['trimStart', 'trimEnd', 'maxWidth', 'maxHeight', 'resizeFit', 'audioBitrate', 'stripMetadata'].every((k) => options.keys.includes(k)),
    options.keys.join(', ')
  );
  check(
    'the controls reach the job',
    options.hadTrim && options.hadBitrate && options.hadStrip && options.hadResize &&
      options.job.trimStart === 0.4 && options.job.trimEnd === 1.1 && options.job.audioBitrate === '96k' &&
      options.job.stripMetadata === true && options.job.maxWidth === 200 && options.job.resizeFit === 'cover',
    JSON.stringify({ trim: [options.job.trimStart, options.job.trimEnd], bitrate: options.job.audioBitrate, fit: options.job.resizeFit })
  );

  await js(`(async () => {
    setOutputDir(${JSON.stringify(path.join(OUT, 'quality'))});
    await startConversion();
  })()`);
  const quality = await js(`(() => ({
    done: state.items.filter((i) => i.status === 'done').length,
    errors: state.items.filter((i) => i.status === 'error').map((i) => i.error),
    outputs: state.items.flatMap((i) => i.outputs),
  }))()`);
  check('the trimmed, resized batch converts', quality.done === 2, quality.errors.join('; ') || 'no errors');
  const video = quality.outputs.find((o) => o.endsWith('.mp4'));
  const audio = quality.outputs.find((o) => o.endsWith('.mp3'));
  if (video && audio) {
    const { probe } = require('../src/core/engines/ffmpeg');
    const vm = await probe(video);
    const am = await probe(audio);
    check(
      'the settings are really applied (0.7 s clip, 200 px wide)',
      vm.duration > 0.5 && vm.duration < 0.95 && vm.width === 200,
      `${vm.duration.toFixed(2)}s, ${vm.width}x${vm.height}`
    );
    check('trim applies to audio too', am.duration > 0.5 && am.duration < 0.95, `${am.duration.toFixed(2)}s`);
  } else {
    check('the settings are really applied', false, 'no output to measure');
  }

  // --- concurrency, cancel, retry ---------------------------------------
  const slow = path.join(OUT, 'slow.mp4');
  const { runProcess } = require('../src/core/util');
  const { ffmpegPath } = require('../src/core/bins');
  // Twenty seconds of picture with its own silent track: `-shortest` against the
  // 1.5-second tone fixture would have cut it to a clip that encodes too fast to
  // show three jobs running at once.
  await runProcess(ffmpegPath(), [
    '-y', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'testsrc=size=480x360:rate=25:duration=20',
    '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo',
    '-map', '0:v', '-map', '1:a', '-t', '20',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', slow,
  ]);
  // Three separate files: the queue deliberately ignores a path it already
  // holds, so one file cannot stand in for three.
  const slowCopies = [1, 2, 3].map((n) => path.join(OUT, `slow-${n}.mp4`));
  for (const copy of slowCopies) await fsp.copyFile(slow, copy);

  const concurrent = await js(`(async () => {
    // The options panel keeps what was set for the previous batch, so the trim
    // from the quality test is cleared here: this test is about the limit.
    state.options.trimStart = '';
    state.options.trimEnd = '';
    state.options.maxWidth = '';
    state.items = [];
    const items = await window.omnicast.addPaths(${JSON.stringify(slowCopies)});
    await ingest(items);
    for (const item of state.items) item.target = 'av1';
    const sel = document.getElementById('concurrency');
    sel.value = '3';
    sel.dispatchEvent(new Event('change'));
    setOutputDir(${JSON.stringify(path.join(OUT, 'concurrent'))});
    const running = startConversion();
    // Watch for a while: three slow encodes overlap only if the limit is real.
    // Cancel as soon as one of them has actually started moving, so the request
    // always lands in the middle of a batch: on a busy machine a fixed delay can
    // otherwise arrive after the last encode has finished.
    let maxBusy = 0;
    for (let i = 0; i < 200; i += 1) {
      await new Promise((r) => setTimeout(r, 100));
      maxBusy = Math.max(maxBusy, state.items.filter((x) => x.status === 'busy').length);
      if (state.items.some((x) => x.progress > 0.02)) break;
      if (!state.busy) break;
    }
    document.getElementById('btn-cancel').click();
    await running.catch(() => {});
    return {
      maxBusy,
      concurrency: state.concurrency,
      items: state.items.map((i) => i.status),
      summary: state.summary,
      log: state.log.slice(-6).map((l) => l.message),
    };
  })()`);

  check(
    'three files convert at once when asked',
    concurrent.maxBusy === 3 && concurrent.concurrency === 3,
    `${concurrent.maxBusy} in flight`
  );
  await until('state.busy === false', 30000, 'the cancel to take effect');
  const cancelled = await js(`(() => ({
    busy: state.items.filter((i) => i.status === 'busy').length,
    ready: state.items.filter((i) => i.status === 'ready').length,
    summary: state.summary,
    targets: state.items.map((i) => i.target),
    log: state.log.slice(-8).map((l) => l.message),
  }))()`);

  check('Cancel really stops the batch', cancelled.busy === 0 && cancelled.ready >= 1, JSON.stringify(cancelled.summary));

  // Retry: a damaged file fails, the retry button runs it again on its own.
  const brokenDir = path.join(OUT, 'retry');
  await fsp.mkdir(brokenDir, { recursive: true });
  const broken = path.join(brokenDir, 'broken.png');
  const good = await fsp.readFile(path.join(FIX, 'sample.png'));
  await fsp.writeFile(broken, good.subarray(0, 250));

  await js(`(async () => {
    state.items = [];
    const items = await window.omnicast.addPaths([${JSON.stringify(broken)}]);
    await ingest(items);
    state.items[0].target = 'jpg';
    setOutputDir(${JSON.stringify(brokenDir)});
    await startConversion();
  })()`);
  const failed = await js(`(() => ({
    status: state.items[0].status,
    error: state.items[0].error,
    retryButton: Boolean(document.querySelector('.queue-item .icon-btn[title="Retry this file"]')),
  }))()`);
  check(
    'a damaged file fails with a readable message',
    failed.status === 'error' && /damaged|incomplete|cut short/i.test(failed.error),
    String(failed.error).slice(0, 100)
  );
  check('a failed row offers a retry', failed.retryButton === true);

  await js(`(() => {
    document.querySelector('.queue-item .icon-btn[title="Retry this file"]').click();
  })()`);
  await until('state.busy === false && state.items[0].status !== "busy"', 30000, 'the retry to finish');
  const retried = await js(`(() => ({ status: state.items[0].status, error: state.items[0].error }))()`);
  check('the retry runs the file again by itself and reports again', retried.status === 'error', String(retried.error).slice(0, 60));

  // --- flight simulator files ---------------------------------------------
  const simDir = path.join(OUT, 'sim');
  await fsp.rm(simDir, { recursive: true, force: true });
  await fsp.mkdir(simDir, { recursive: true });

  const planPath = path.join(simDir, 'KSEA-KPDX.pln');
  const cfgPath = path.join(simDir, 'aircraft.cfg');
  const ddsPath = path.join(simDir, 'livery.dds');
  const bglPath = path.join(simDir, 'scenery.bgl');

  await fsp.writeFile(
    planPath,
    `<?xml version="1.0" encoding="UTF-8"?>\n<SimBase.Document Type="AceXML" version="1,0">\n  <FlightPlan.FlightPlan>\n    <Title>KSEA to KPDX</Title>\n    <FPType>IFR</FPType>\n    <CruisingAlt>9000</CruisingAlt>\n    <ATCWaypoint id="KSEA"><ATCWaypointType>Airport</ATCWaypointType><WorldPosition>N47° 26' 56.00",W122° 18' 30.00",+000433.00</WorldPosition></ATCWaypoint>\n    <ATCWaypoint id="SUMMA"><ATCWaypointType>Intersection</ATCWaypointType><WorldPosition>N47° 10' 0.00",W122° 20' 0.00",+009000.00</WorldPosition></ATCWaypoint>\n    <ATCWaypoint id="KPDX"><ATCWaypointType>Airport</ATCWaypointType><WorldPosition>N45° 35' 19.00",W122° 35' 51.00",+000031.00</WorldPosition></ATCWaypoint>\n  </FlightPlan.FlightPlan>\n</SimBase.Document>\n`
  );
  await fsp.writeFile(cfgPath, '[fltsim.0]\ntitle=Omnicast Test Livery\ntexture=texture.test\natc_id=N320OM\n[General]\natc_type=AIRBUS\n');
  await fsp.writeFile(ddsPath, ddsFixture(8, 8));
  await fsp.writeFile(bglPath, Buffer.from([0x01, 0x02, 0x03, 0x00, 0x04]));

  const simQueue = await js(`(async () => {
    state.items = [];
    const items = await window.omnicast.addPaths(${JSON.stringify([planPath, cfgPath, ddsPath, bglPath])});
    await ingest(items);
    return state.items.map((i) => ({
      name: i.name, format: i.format, by: i.detectedBy, targets: i.targets.length, unsupported: i.unsupported,
    }));
  })()`);

  const plan = simQueue.find((i) => i.name === 'KSEA-KPDX.pln') || {};
  const cfg = simQueue.find((i) => i.name === 'aircraft.cfg') || {};
  const dds = simQueue.find((i) => i.name === 'livery.dds') || {};
  const bgl = simQueue.find((i) => i.name === 'scenery.bgl') || {};

  check('a .pln is recognised by its contents, not just its name', plan.format === 'pln' && plan.by === 'magic' && plan.targets > 5, `${plan.format}/${plan.by}, ${plan.targets} targets`);
  check('an aircraft.cfg is read as a sim config', cfg.format === 'cfg' && cfg.targets > 5, `${cfg.format}, ${cfg.targets} targets`);
  check('a DDS livery is recognised as a picture', dds.format === 'dds' && dds.targets > 2, `${dds.format}, ${dds.targets} targets`);
  check(
    'a .bgl is named and refused in words',
    bgl.format === 'bgl' && bgl.targets === 0 && /compiled scenery/i.test(String(bgl.unsupported)),
    String(bgl.unsupported).slice(0, 60)
  );

  const planRun = await js(`(async () => {
    const item = state.items.find((i) => i.format === 'pln');
    item.target = 'csv';
    setOutputDir(${JSON.stringify(simDir)});
    await runItems([item], { single: true });
    return { status: item.status, error: item.error, outputs: item.outputs };
  })()`);
  const planCsv = await fsp.readFile(path.join(simDir, 'KSEA-KPDX.csv'), 'utf8').catch(() => '');
  check(
    'a flight plan becomes a waypoint table',
    planRun.status === 'done' && /KSEA/.test(planCsv) && /SUMMA/.test(planCsv) && /47\.4/.test(planCsv),
    planRun.error || planCsv.split('\n')[0]
  );

  const ddsRun = await js(`(async () => {
    const item = state.items.find((i) => i.format === 'dds');
    item.target = 'png';
    setOutputDir(${JSON.stringify(simDir)});
    await runItems([item], { single: true });
    return { status: item.status, error: item.error };
  })()`);
  const ddsPng = await fsp.stat(path.join(simDir, 'livery.png')).catch(() => null);
  check('a DDS livery is decoded into a real PNG', ddsRun.status === 'done' && Boolean(ddsPng && ddsPng.size > 50), ddsRun.error || `${ddsPng && ddsPng.size} bytes`);

  // --- the tools ----------------------------------------------------------
  const inspected = await js(`window.omnicast.inspectFile(${JSON.stringify(planPath)})`);
  check(
    'the inspector says what a file is and what it can become',
    inspected.ok && inspected.info.format === 'pln' && inspected.info.targets.length > 5 && inspected.info.plan && inspected.info.plan.waypoints === 3,
    `${inspected.info && inspected.info.format}, ${inspected.info && inspected.info.targets.length} targets, ${inspected.info && inspected.info.plan && inspected.info.plan.waypoints} waypoints`
  );

  const scan = await js(`window.omnicast.scanSim(${JSON.stringify(simDir)})`);
  check(
    'the sim toolkit counts what a package folder holds',
    scan.ok && scan.total >= 4 && scan.aircraft.length === 1 && scan.plans.length === 1 && scan.textures.length === 1,
    `${scan.total} files, ${scan.aircraft.length} aircraft, ${scan.plans.length} plans, ${scan.textures.length} textures`
  );
  check('the sim toolkit reads the livery title out of aircraft.cfg', /Omnicast Test Livery/.test(JSON.stringify(scan.aircraft)), JSON.stringify(scan.aircraft[0] && scan.aircraft[0].entries));

  const resized = await js(`window.omnicast.resizeImages({ paths: [${JSON.stringify(ddsPath)}], size: 64, format: 'png', outputDir: ${JSON.stringify(simDir)} })`);
  const resizedStat = await fsp.stat(path.join(simDir, 'livery_64.png')).catch(() => null);
  const originalKept = await fsp.stat(ddsPath).catch(() => null);
  check(
    'the livery resizer writes a new picture and keeps the original',
    resized.done && resized.done.length === 1 && /livery_64\.png$/.test(resized.done[0].output) && Boolean(resizedStat) && Boolean(originalKept),
    resized.error || JSON.stringify(resized.failed)
  );

  const kneeboardPath = path.join(simDir, 'kneeboard.pdf');
  const kneeboard = await js(`window.omnicast.buildKneeboard({ paths: ${JSON.stringify([
    planPath,
    path.join(FIX, 'sample.png'),
  ])}, output: ${JSON.stringify(kneeboardPath)}, title: 'KSEA kneeboard', pageSize: 'a4' })`);
  const kneeboardStat = await fsp.stat(kneeboardPath).catch(() => null);
  check(
    'the kneeboard builder puts a plan and a picture into one PDF',
    kneeboard.ok && kneeboard.pages >= 3 && Boolean(kneeboardStat && kneeboardStat.size > 1000),
    kneeboard.error || `${kneeboard.pages} pages, ${kneeboardStat && kneeboardStat.size} bytes`
  );

  // --- text output: encoding and line endings ------------------------------
  const textOut = path.join(OUT, 'text');
  const encoded = await js(`(async () => {
    state.items = [];
    const items = await window.omnicast.addPaths([${JSON.stringify(path.join(FIX, 'notes.txt'))}]);
    await ingest(items);
    const item = state.items[0];
    item.target = 'txt';
    renderOptions();
    const control = Boolean(document.querySelector('#options [data-opt="encoding"]'));
    state.options.encoding = 'utf16le';
    state.options.lineEnding = 'crlf';
    setOutputDir(${JSON.stringify(textOut)});
    await runItems([item], { single: true });
    return { status: item.status, error: item.error, outputs: item.outputs, control };
  })()`);
  const encodedBytes = encoded.outputs && encoded.outputs[0] ? await fsp.readFile(encoded.outputs[0]).catch(() => Buffer.alloc(0)) : Buffer.alloc(0);
  check('a text target offers an encoding and line-ending choice', encoded.control === true);
  check(
    'the chosen encoding and line endings are really written',
    encoded.status === 'done' &&
      encodedBytes[0] === 0xff &&
      encodedBytes[1] === 0xfe &&
      encodedBytes.includes(Buffer.from([0x0d, 0x00, 0x0a, 0x00])),
    encoded.error || `${encodedBytes.length} bytes, starts ${encodedBytes.slice(0, 2).toString('hex')}`
  );

  // --- settings, about and the recent bar ---------------------------------
  const settingsView = await js(`(() => {
    openSettings();
    const deps = [...document.querySelectorAll('#dep-list .dep')].map((d) => d.textContent.replace(/\\s+/g, ' ').trim());
    return { open: !document.getElementById('settings-modal').classList.contains('hidden'), deps };
  })()`);
  check(
    'Settings explains each part in words and says whether it works',
    settingsView.open && settingsView.deps.length >= 4 && settingsView.deps.every((d) => /Working/.test(d)) && /Audio and video/.test(settingsView.deps.join(' ')),
    `${settingsView.deps.length} entries`
  );
  check('no unexplained status dots are left on the main screen', await js('document.querySelectorAll(".pill, #engine-pills").length === 0'));
  check('the watch folder is gone from the window', await js('!document.getElementById("watch-toggle") && !document.getElementById("panel-watch")'));

  await js('document.getElementById("btn-settings-close").click()');
  await js('document.getElementById("btn-about").click()');
  const about = await js(`(() => ({
    open: !document.getElementById('about-modal').classList.contains('hidden'),
    text: document.getElementById('about-modal').textContent,
    version: (state.info && state.info.version) || '',
  }))()`);
  check(
    'About names the version and never the update source',
    about.open && Boolean(about.version) && about.text.includes(about.version) && !/https?:\/\//.test(about.text) && !/github/i.test(about.text),
    about.text.includes(about.version) ? `version ${about.version} shown` : 'no version'
  );
  await js('document.getElementById("btn-about-close").click()');

  const recent = await js(`(async () => {
    await refreshRecent();
    return { count: state.recent.length, chips: document.querySelectorAll('.recent-chip').length, hidden: document.getElementById('recent-bar').classList.contains('hidden') };
  })()`);
  check('the recent bar offers the files just used', recent.count >= 2 && recent.chips >= 2 && recent.hidden === false, `${recent.count} entries`);

  // --- layout -------------------------------------------------------------
  const layout = await js(`(() => {
    const r = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const b = el.getBoundingClientRect();
      return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) };
    };
    return {
      bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
      toolbarOverflow: (() => {
        const t = document.querySelector('.toolbar');
        return t.scrollWidth - t.clientWidth;
      })(),
      queueTools: r('.queue-tools'),
      side: r('.side-pane'),
      content: r('.content'),
      nav: r('.appnav'),
    };
  })()`);
  check('the window still has no horizontal overflow', layout.bodyOverflow <= 1, `${layout.bodyOverflow}px`);
  check('the toolbar still fits', layout.toolbarOverflow <= 1, `${layout.toolbarOverflow}px`);
  check(
    'the side panel sits inside the layout',
    Boolean(layout.queueTools) && Boolean(layout.side) && layout.side.x >= layout.content.x + layout.content.w - layout.side.w - 2,
    `side panel at x=${layout.side.x}, queue tools ${layout.queueTools.w}px`
  );
  check('the app has its own menu instead of the system one', Boolean(layout.nav) && layout.nav.w > 100, `${layout.nav && layout.nav.w}px wide`);

  // --- the six everyday tools ---------------------------------------------
  const toolModals = [
    ['rename', 'rename-modal'],
    ['duplicates', 'dup-modal'],
    ['pdf', 'pdf-modal'],
    ['images', 'images-modal'],
    ['archive', 'archive-modal'],
    ['checksum', 'checksum-modal'],
  ];

  const opened = [];
  for (const [action, modal] of toolModals) {
    win.webContents.send('menu:action', action);
    const visible = await until(
      `!document.getElementById('${modal}').classList.contains('hidden')`,
      6000,
      `the ${modal} to open`
    ).then(() => true).catch(() => false);
    opened.push({ action, visible });
    await js(`document.getElementById('${modal}').classList.add('hidden')`);
  }
  check(
    'every everyday tool opens its own panel from the Tools menu',
    opened.every((o) => o.visible),
    opened.filter((o) => !o.visible).map((o) => o.action).join(', ') || 'all six'
  );

  const pdfRows = await js(`(async () => {
    document.getElementById('pdf-modal').classList.remove('hidden');
    const pick = document.getElementById('pdf-mode');
    const seen = {};
    for (const mode of ['merge', 'split', 'extract', 'rotate', 'compress']) {
      pick.value = mode;
      pick.dispatchEvent(new Event('change'));
      await new Promise((r) => setTimeout(r, 60));
      seen[mode] = {
        range: !document.getElementById('pdf-range-row').classList.contains('hidden'),
        degrees: !document.getElementById('pdf-degrees-row').classList.contains('hidden'),
      };
    }
    document.getElementById('pdf-modal').classList.add('hidden');
    return seen;
  })()`);
  check(
    'the PDF panel shows only the controls the chosen job needs',
    pdfRows.extract.range === true &&
      pdfRows.rotate.range === true &&
      pdfRows.rotate.degrees === true &&
      pdfRows.merge.range === false &&
      pdfRows.compress.degrees === false &&
      pdfRows.split.range === false,
    JSON.stringify(pdfRows)
  );

  const refusals = await js(`(async () => {
    const before = document.querySelectorAll('.toast').length;
    document.getElementById('images-modal').classList.remove('hidden');
    document.getElementById('btn-images-run').click();
    document.getElementById('btn-checksum-run').click();
    await new Promise((r) => setTimeout(r, 250));
    const texts = [...document.querySelectorAll('.toast .t-title')].map((t) => t.textContent);
    document.getElementById('images-modal').classList.add('hidden');
    document.getElementById('checksum-modal').classList.add('hidden');
    return { before, texts };
  })()`);
  check(
    'a tool with nothing chosen says what is missing instead of doing nothing',
    refusals.texts.some((t) => /No pictures/i.test(t)) && refusals.texts.some((t) => /No file/i.test(t)),
    refusals.texts.slice(-3).join(' | ')
  );

  // The hash the tool reports has to be the hash of the file, through the real
  // bridge: a wrong one is worse than no tool at all.
  const hashCheck = await js(`(async () => {
    const res = await window.omnicast.checksums({ paths: [${JSON.stringify(path.join(FIX, 'notes.txt'))}], algorithms: ['sha256'] });
    return res;
  })()`);
  const expectedHash = require('crypto')
    .createHash('sha256')
    .update(await fsp.readFile(path.join(FIX, 'notes.txt')))
    .digest('hex');
  check(
    'the checksum tool returns the real SHA-256 through the app bridge',
    hashCheck.ok === true && hashCheck.files[0].sha256 === expectedHash,
    hashCheck.files && hashCheck.files[0] && hashCheck.files[0].sha256
  );

  const noSimWording = await js(`(() => {
    const text = [
      document.getElementById('rename-modal').textContent,
      document.getElementById('dup-modal').textContent,
      document.getElementById('pdf-modal').textContent,
      document.getElementById('images-modal').textContent,
      document.getElementById('archive-modal').textContent,
      document.getElementById('checksum-modal').textContent,
    ].join(' ');
    return /flight|sim|aircraft|livery|kneeboard|msfs/i.test(text) ? text.match(/flight|sim|aircraft|livery|kneeboard|msfs/i)[0] : '';
  })()`);
  check('the six everyday tools never mention flight simulation', noSimWording === '', noSimWording || 'clean');

  const shot = await win.webContents.capturePage();
  await fsp.writeFile(path.join(SHOTS, 'features.png'), shot.toPNG());

  check('no renderer console errors', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | '));

  const failedChecks = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failedChecks.length}/${results.length} feature checks passed.`);
  console.log(`Screenshot: ${path.join(SHOTS, 'features.png')}`);
  app.exit(failedChecks.length ? 1 : 0);
}

app.on('window-all-closed', () => {});
app.whenReady().then(() =>
  main().catch((err) => {
    console.error('feature check crashed:', err);
    app.exit(1);
  })
);
