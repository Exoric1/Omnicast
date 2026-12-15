'use strict';

/**
 * UI end-to-end check.
 *
 * Boots the real application (same main process, same preload, same renderer),
 * then drives the window from the outside: queue files, choose a target, click
 * Convert, and verify the queue reports success. Also samples the layout so a
 * broken grid shows up as a failing assertion rather than a surprise.
 *
 *   npx electron scripts/ui-check.js
 */

const { app, BrowserWindow } = require('electron');
const path = require('path');
const fsp = require('fs/promises');

// Boot the real app: registers IPC, the menu, and opens the window.
require('../src/main/index');

const FIX = path.join(__dirname, '..', '.smoke', 'fixtures');
const OUT = path.join(__dirname, '..', '.smoke', 'ui');
const SHOTS = path.join(__dirname, '..', '.smoke', 'shots');

const consoleErrors = [];
const results = [];

function check(name, ok, detail) {
  results.push({ name, ok, detail: detail || '' });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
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

async function until(win, expression, timeoutMs = 60000, label = 'condition') {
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
  throw new Error(`Timed out waiting for ${label} (last value: ${JSON.stringify(last)})`);
}

async function main() {
  await fsp.mkdir(OUT, { recursive: true });
  await fsp.mkdir(SHOTS, { recursive: true });

  const win = await waitForWindow();

  win.webContents.on('console-message', (...args) => {
    // Electron 44 passes a single event object; older versions passed (event, level, message).
    const first = args[0];
    const level = typeof first === 'object' && first !== null && 'level' in first ? first.level : args[1];
    const message = typeof first === 'object' && first !== null && 'message' in first ? first.message : args[2];
    const isError = level === 'error' || level === 3 || level === 2;
    if (isError) consoleErrors.push(String(message));
  });

  await until(win, 'Boolean(window.omnicast)', 15000, 'preload bridge');

  // --- boot ---------------------------------------------------------------
  const boot = await until(win, `(() => {
    const s = document.getElementById('version').textContent;
    return s && s !== '—' ? {
      version: s,
      targetOptions: document.getElementById('target').options.length,
      pills: document.querySelectorAll('.engine-pills .pill, .pill').length,
      nav: document.querySelectorAll('.appnav .nav-btn').length,
      watch: Boolean(document.getElementById('watch-toggle')),
      statusText: document.getElementById('status-text').textContent,
    } : null;
  })()`, 20000, 'renderer boot');

  check('renderer boots and fills in the version', true, boot.version);
  check('format dropdown is populated', boot.targetOptions > 30, `${boot.targetOptions} options`);
  check('no unexplained engine status dots are left', boot.pills === 0, `${boot.pills} pills`);
  check('the app has its own menu bar', boot.nav >= 3, `${boot.nav} menus`);
  check('the watch folder is gone', boot.watch === false);

  // --- layout sanity ------------------------------------------------------
  const layout = await win.webContents.executeJavaScript(`(() => {
    const rect = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
    };
    return {
      toolbar: rect('.toolbar'),
      content: rect('.content'),
      side: rect('.side-pane'),
      dropzone: rect('.dropzone'),
      bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
      toolbarOverflow: (() => {
        const t = document.querySelector('.toolbar');
        return t.scrollWidth - t.clientWidth;
      })(),
    };
  })()`);

  check('window has no horizontal overflow', layout.bodyOverflow <= 1, `overflow ${layout.bodyOverflow}px`);
  check(
    'toolbar fits inside the window',
    layout.toolbarOverflow <= 1,
    `overflow ${layout.toolbarOverflow}px`
  );
  check(
    'side panel sits to the right of the queue',
    layout.side.x >= layout.content.x + layout.content.w - layout.side.w - 2,
    `content ${layout.content.x}+${layout.content.w}, side ${layout.side.x}`
  );

  // --- queue files --------------------------------------------------------
  const fixtures = ['sample.png', 'readme.md', 'people.csv', 'tone.wav', 'clip.mp4', 'notes.txt'];
  const paths = fixtures.map((f) => path.join(FIX, f));

  const queued = await win.webContents.executeJavaScript(`(async () => {
    const items = await window.omnicast.addPaths(${JSON.stringify(paths)});
    ingest(items);
    return {
      count: state.items.length,
      names: state.items.map((i) => i.name),
      rows: document.querySelectorAll('.queue-item').length,
      dropzoneHidden: document.getElementById('dropzone').classList.contains('hidden'),
      formats: state.items.map((i) => i.format),
    };
  })()`);

  check('files land in the queue', queued.count === fixtures.length, queued.names.join(', '));
  check('queue rows are rendered', queued.rows === fixtures.length, `${queued.rows} rows`);
  check('dropzone yields to the queue', queued.dropzoneHidden === true);
  check(
    'formats are detected from content, not extensions',
    JSON.stringify(queued.formats) === JSON.stringify(['png', 'md', 'csv', 'wav', 'mp4', 'txt']),
    queued.formats.join(', ')
  );

  // --- global target ------------------------------------------------------
  const targeting = await win.webContents.executeJavaScript(`(() => {
    const select = document.getElementById('target');
    const before = select.options.length;
    const offered = [...select.options].filter((o) => o.value).map((o) => o.value);
    // Work the intersection out independently from the page helpers.
    const first = state.items[0].targets.map((t) => t.ext);
    const common = first.filter((ext) => state.items.every((i) => i.targets.some((t) => t.ext === ext)));
    const chosen = offered.includes('jpg') ? 'jpg' : offered[0] || '';
    if (chosen) {
      select.value = chosen;
      select.dispatchEvent(new Event('change'));
    }
    return {
      before,
      offered,
      common,
      chosen,
      hint: document.getElementById('common-hint').textContent,
      assigned: state.items.filter((i) => i.target === chosen).length,
      convertEnabled: !document.getElementById('btn-convert').disabled,
      optionRows: document.querySelectorAll('#options [data-opt]').length,
      wavTargets: (state.items.find((i) => i.name === 'tone.wav') || {}).targets?.map((t) => t.ext) || [],
      mdJpgPlan: (state.items.find((i) => i.name === 'readme.md') || {}).targets?.find((t) => t.ext === 'jpg')?.engines || [],
    };
  })()`);

  check(
    'global target offers only the formats every queued file can reach',
    JSON.stringify(targeting.offered) === JSON.stringify(targeting.common) && targeting.common.length > 0,
    `${targeting.offered.length} common formats of "${targeting.chosen}"`
  );
  check('a mixed selection never leaves a file out', targeting.assigned === 6, `${targeting.assigned} assigned of 6; hint: "${targeting.hint}"`);
  check(
    'chained reach really is offered for non-obvious pairs (md -> jpg via pdf)',
    targeting.mdJpgPlan.length === 2 && targeting.mdJpgPlan.includes('html2pdf') && targeting.mdJpgPlan.includes('pdfimage'),
    targeting.mdJpgPlan.join(' > ')
  );
  check(
    'per-file targets are still filtered (audio cannot become a spreadsheet)',
    targeting.wavTargets.includes('mp3') && !targeting.wavTargets.includes('xlsx') && !targeting.wavTargets.includes('csv'),
    `${targeting.wavTargets.length} targets for tone.wav`
  );
  check('Convert button enables once a target is set', targeting.convertEnabled === true);

  // --- per-file override + conversion ------------------------------------
  const setup = await win.webContents.executeJavaScript(`(() => {
    const byName = (n) => state.items.find((i) => i.name === n);
    byName('tone.wav').target = 'mp3';
    byName('clip.mp4').target = 'gif';
    byName('sample.png').target = 'webp';
    byName('readme.md').target = 'pdf';
    byName('people.csv').target = 'json';
    byName('notes.txt').target = 'pdf';
    document.getElementById('outdir').value = ${JSON.stringify(OUT)};
    state.outputDir = ${JSON.stringify(OUT)};
    renderQueue();
    return state.items.map((i) => i.name + '->' + i.target);
  })()`);

  check('per-file targets can be overridden', setup.length === 6, setup.join('  '));

  await win.webContents.executeJavaScript('startConversion()');
  await until(win, 'state.busy === false && document.querySelectorAll(".queue-item.done").length > 0', 120000, 'conversion to finish');
  // Give the last progress tick a moment to settle.
  await sleep(600);

  const outcome = await win.webContents.executeJavaScript(`(() => ({
    done: state.items.filter((i) => i.status === 'done').length,
    failed: state.items.filter((i) => i.status === 'error').map((i) => i.name + ': ' + i.error),
    outputs: state.items.flatMap((i) => i.outputs.map((o) => o.split(/[\\\\/]/).pop())),
    plans: state.items.map((i) => i.name + ' -> ' + i.plan.map((p) => p.engine).join('>')),
    progressHidden: document.getElementById('progress-wrap').classList.contains('hidden'),
  }))()`);

  check('all six files convert through the UI', outcome.done === 6, outcome.failed.length ? `failures: ${outcome.failed.join('; ')}` : 'no failures');
  check('chained conversion used the Chromium print engine', outcome.plans.some((p) => p.includes('html2pdf')), outcome.plans.find((p) => p.includes('html2pdf')) || '');

  // Files really exist on disk.
  const onDisk = [];
  for (const f of outcome.outputs) {
    try {
      const st = await fsp.stat(path.join(OUT, f));
      onDisk.push(`${f} ${st.size}B`);
    } catch {
      onDisk.push(`${f} MISSING`);
    }
  }
  const allPresent = onDisk.every((s) => !s.includes('MISSING') && !/ 0B$/.test(s));
  check('every output file exists on disk', allPresent, onDisk.join(', '));

  // --- the files people actually have: a Kindle book and a release subtitle ---
  // These are the two shapes that are easy to get wrong from the outside: a
  // book in a container nobody expects, and a subtitle full of positioning
  // markup. Both are added to the real window and converted for real.
  const extras = [
    path.join(FIX, 'The.Hunger.Games.1080p.BluRay.x264.YIFY.srt'),
    path.join(FIX, 'kindle-kf8.azw3'),
  ];
  const recognised = await win.webContents.executeJavaScript(`(async () => {
    const items = await window.omnicast.addPaths(${JSON.stringify(extras)});
    ingest(items);
    // Leave the finished batch out of the next run.
    for (const item of state.items) {
      if (!['srt', 'azw3'].includes(item.format)) item.target = '';
    }
    const byFormat = (f) => state.items.find((i) => i.format === f);
    byFormat('srt').target = 'vtt';
    byFormat('azw3').target = 'md';
    renderQueue();
    return {
      formats: items.map((i) => i.format),
      labels: items.map((i) => i.formatLabel),
      srtTargets: byFormat('srt').targets.map((t) => t.ext),
      bookTargets: byFormat('azw3').targets.map((t) => t.ext),
      bookPlan: byFormat('azw3').targets.find((t) => t.ext === 'md').engines,
    };
  })()`);

  check(
    'a Kindle book and a scene-release subtitle are recognised',
    JSON.stringify(recognised.formats) === JSON.stringify(['srt', 'azw3']),
    `${recognised.labels.join(', ')}`
  );
  check(
    'the subtitle offers subtitle and text targets',
    ['vtt', 'txt', 'md'].every((e) => recognised.srtTargets.includes(e)),
    `${recognised.srtTargets.length} targets, ${recognised.srtTargets.slice(0, 6).join('/')}…`
  );
  check(
    'the Kindle book offers book and document targets',
    ['md', 'txt', 'epub', 'pdf', 'docx'].every((e) => recognised.bookTargets.includes(e)),
    `md via ${recognised.bookPlan.join('>')}`
  );

  await win.webContents.executeJavaScript('startConversion()');
  await until(win, 'state.busy === false && state.items.filter(i => i.status === "done").length === 8', 120000, 'book and subtitle conversions to finish');
  await sleep(400);

  const extraOut = await win.webContents.executeJavaScript(`(() => {
    const pick = (f) => state.items.find((i) => i.format === f);
    return {
      error: state.items.filter((i) => i.status === 'error').map((i) => i.name + ': ' + i.error),
      vtt: pick('srt').outputs[0] || '',
      md: pick('azw3').outputs[0] || '',
    };
  })()`);

  check('both extra files convert through the UI', !extraOut.error.length, extraOut.error.join('; ') || 'no failures');
  const vttBody = await fsp.readFile(extraOut.vtt, 'utf8').catch(() => '');
  const mdBody = await fsp.readFile(extraOut.md, 'utf8').catch(() => '');
  check(
    'the subtitle output is a clean WebVTT file',
    vttBody.startsWith('WEBVTT') && /Katniss/.test(vttBody) && !/\{/.test(vttBody) && !/\r/.test(vttBody),
    `${path.basename(extraOut.vtt)} (${vttBody.length} chars, no override blocks left)`
  );
  check(
    'the Kindle book output is real markdown',
    mdBody.includes('# Chapter One') && mdBody.includes('best of times'),
    `${path.basename(extraOut.md)} (${mdBody.length} chars)`
  );

  // --- map packs, both directions, through the real window ----------------
  // A pack is only proven by a round trip: write one from a real file, then
  // read it back and compare the extracted bytes with what went in.
  const svgPath = path.join(FIX, 'logo.svg');

  const packTargets = await win.webContents.executeJavaScript(`(async () => {
    const added = await window.omnicast.addPaths([${JSON.stringify(svgPath)}]);
    ingest(added);
    // Leave the finished batch out of this run.
    for (const item of state.items) item.target = '';
    const svg = state.items.find((i) => i.format === 'svg');
    svg.target = 'mappack';
    renderQueue();
    return { targets: svg.targets.map((t) => t.ext), label: svg.formatLabel };
  })()`);

  check(
    'a picture is offered a map pack as a target',
    packTargets.targets.includes('mappack'),
    `${packTargets.targets.length} targets for ${packTargets.label}`
  );

  await win.webContents.executeJavaScript('startConversion()');
  await until(
    win,
    'state.busy === false && state.items.some(i => i.outputs.some(o => o.endsWith(".mappack")))',
    120000,
    'the map pack to be written'
  );

  const packFile = await win.webContents.executeJavaScript(`(() => {
    const item = state.items.find((i) => i.outputs.some((o) => o.endsWith('.mappack')));
    return item ? item.outputs.find((o) => o.endsWith('.mappack')) : null;
  })()`);

  const packSize = packFile ? (await fsp.stat(packFile).catch(() => ({ size: 0 }))).size : 0;
  check('the pack is written to disk', packSize > 0, packFile ? `${path.basename(packFile)} ${packSize}B` : 'no pack produced');

  if (!packFile) {
    check('reading a pack back through the window', false, 'no pack was produced, so the round trip cannot run');
  } else {
    const packRead = await win.webContents.executeJavaScript(`(async () => {
      for (const item of state.items) item.target = '';
      const added = await window.omnicast.addPaths([${JSON.stringify(packFile)}]);
      ingest(added);
      const pack = state.items.find((i) => i.format === 'mappack');
      pack.target = 'json';
      state.options.unpack = true;
      renderQueue();
      renderOptions();
      const opt = document.querySelector('#options [data-opt="unpack"]');
      return {
        detected: pack.format,
        category: pack.category,
        label: pack.formatLabel,
        targets: pack.targets.map((t) => t.ext),
        hasUnpackOption: Boolean(opt),
        unpackChecked: opt ? opt.checked : false,
      };
    })()`);

    check(
      'the pack is recognised as a map pack and offers its index formats',
      packRead.detected === 'mappack' &&
        packRead.category === 'archive' &&
        ['json', 'csv', 'md', 'html', 'txt'].every((e) => packRead.targets.includes(e)),
      `${packRead.label}, ${packRead.targets.length} targets`
    );
    check(
      'the extract option appears for a pack and is honoured',
      packRead.hasUnpackOption && packRead.unpackChecked,
      packRead.hasUnpackOption ? (packRead.unpackChecked ? 'shown and checked' : 'shown but unchecked') : 'missing'
    );

    await win.webContents.executeJavaScript('startConversion()');
    await until(
      win,
      'state.busy === false && state.items.some(i => i.outputs.length > 1)',
      120000,
      'the pack to be unpacked'
    );

    const packOutputs = await win.webContents.executeJavaScript(`(() => {
      const item = state.items.find((i) => i.outputs.length > 1);
      return item ? item.outputs : [];
    })()`);

    const indexFile = packOutputs.find((o) => o.endsWith('.json'));
    const payloadFile = packOutputs.find((o) => o.endsWith('.svg'));
    const indexBody = indexFile ? await fsp.readFile(indexFile, 'utf8').catch(() => '') : '';
    const payloadSame = payloadFile
      ? Buffer.compare(await fsp.readFile(payloadFile), await fsp.readFile(svgPath)) === 0
      : false;

    check(
      'reading a pack writes its index and its contents',
      packOutputs.length > 1,
      packOutputs.map((o) => path.basename(o)).join(', ')
    );
    check(
      'the index names what the pack holds',
      /logo\.svg/.test(indexBody) && /SVG/.test(indexBody),
      indexBody ? `${indexBody.length} chars` : 'no index was written'
    );
    check('the unpacked file is identical to what went in', payloadSame, payloadFile ? path.basename(payloadFile) : 'nothing extracted');
  }

  // --- screenshot + log ---------------------------------------------------
  const shot = await win.webContents.capturePage();
  await fsp.writeFile(path.join(SHOTS, 'ui.png'), shot.toPNG());

  const withFiles = await win.webContents.executeJavaScript(`(() => {
    return { rows: document.querySelectorAll('.queue-item').length,
             doneRows: document.querySelectorAll('.queue-item.done').length,
             logLines: document.querySelectorAll('#log .log-line').length,
             status: document.getElementById('status-text').textContent };
  })()`);
  // Ten, not six: the Kindle book and the release subtitle were added above, and
  // then the map pack write and its read-back round trip.
  check('queue shows the completed state', withFiles.doneRows === 10, withFiles.status);
  check('activity log records the batch', withFiles.logLines > 6, `${withFiles.logLines} lines`);

  check('no renderer console errors', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | '));

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} UI checks passed.`);
  console.log(`Screenshot: ${path.join(SHOTS, 'ui.png')}`);
  app.exit(failed.length ? 1 : 0);
}

app.on('window-all-closed', () => {});

app.whenReady().then(() =>
  main().catch((err) => {
    console.error('UI check crashed:', err);
    app.exit(1);
  })
);
