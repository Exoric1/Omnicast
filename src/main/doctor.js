'use strict';

const fsp = require('fs/promises');
const fs = require('fs');
const path = require('path');
const os = require('os');

const { resolveBins } = require('../core/bins');
const extras = require('../core/extras');
const { runProcess, tempRoot, cleanupTemp } = require('../core/util');

/**
 * Diagnostics.
 *
 * Answers the only question that matters after an install: "do the engines
 * actually work here?" Every check loads a real component or performs a real
 * conversion, because the failure modes worth catching — a native module built
 * for the wrong runtime, a binary left inside the asar archive, a data
 * directory that did not get unpacked — are invisible to a version check.
 */

async function runDoctor(ctx = {}) {
  const started = Date.now();
  const checks = [];

  const record = async (name, fn) => {
    const t0 = Date.now();
    try {
      let detail = await fn();
      // A check can report a warning: the thing works, but something about how
      // it is set up needs attention and would otherwise go unnoticed. It is
      // not a failure - nothing is broken - so it must not fail the run.
      let warn = false;
      if (detail && typeof detail === 'object') {
        warn = Boolean(detail.warn);
        detail = detail.detail;
      }
      checks.push({ name, ok: true, warn, detail: detail == null ? '' : String(detail), ms: Date.now() - t0 });
    } catch (err) {
      checks.push({ name, ok: false, warn: false, detail: err.message, ms: Date.now() - t0 });
    }
  };

  const bins = resolveBins();

  await record('ffmpeg binary', async () => {
    if (!bins.ffmpeg) throw new Error(bins.ffmpegError || 'not found');
    const { stdout } = await runProcess(bins.ffmpeg, ['-version']);
    return `${stdout.split('\n')[0].slice(0, 60)} @ ${bins.ffmpeg}`;
  });

  await record('ffprobe binary', async () => {
    if (!bins.ffprobe) throw new Error('not found');
    const { stdout } = await runProcess(bins.ffprobe, ['-version']);
    return stdout.split('\n')[0].slice(0, 50);
  });

  await record('libvips (sharp)', () => {
    const sharp = require('sharp');
    return `sharp ${sharp.versions.sharp}, libvips ${sharp.versions.vips}`;
  });

  await record('canvas (@napi-rs)', () => {
    const { createCanvas } = require('@napi-rs/canvas');
    const c = createCanvas(8, 8);
    return `rendered ${c.width}x${c.height}`;
  });

  await record('pdf.js', async () => {
    const { pathToFileURL } = require('url');
    const { unpacked } = require('../core/bins');
    const entry = unpacked(require.resolve('pdfjs-dist/legacy/build/pdf.mjs'));
    if (!fs.existsSync(entry)) throw new Error(`missing ${entry}`);
    const mod = await import(pathToFileURL(entry).href);
    const cmaps = unpacked(path.join(path.dirname(require.resolve('pdfjs-dist/package.json')), 'cmaps'));
    if (!fs.existsSync(cmaps)) throw new Error(`cmaps missing at ${cmaps}`);
    return `loaded, cmaps present (${mod.version || 'unknown version'})`;
  });

  await record('potrace', () => {
    const p = require('potrace');
    if (typeof p.trace !== 'function') throw new Error('trace() missing');
    return 'available';
  });

  await record('document engines', () => {
    for (const m of ['mammoth', 'docx', 'exceljs', 'jszip', 'pdf-lib']) require(m);
    return 'mammoth, docx, exceljs, jszip, pdf-lib';
  });

  await record('bundled engines (qpdf, pdfcpu, Typst, ExifTool, oxipng, resvg, libheif, 7-Zip, OCR, JPEG XL)', () => {
    const found = extras.available();
    const missing = [];
    const need = (name, ok) => {
      if (!ok) missing.push(name);
    };
    const perl = process.platform !== 'darwin' || fs.existsSync('/usr/bin/perl');
    need('ExifTool', Boolean(found.exiftool) && perl);
    need('qpdf', Boolean(found.qpdf));
    need('pdfcpu', Boolean(found.pdfcpu));
    need('Typst', Boolean(found.typst));
    need('oxipng', Boolean(found.oxipng));
    need('resvg', Boolean(found.resvg));
    const heifDec =
      process.platform === 'darwin'
        ? fs.existsSync('/usr/bin/sips')
        : fs.existsSync(path.join(extras.rootDir(), 'heif-dec.exe'));
    need('libheif', Boolean(found.heicOutput) && heifDec);
    for (const m of ['@jsquash/jxl', '7zip-bin', 'tesseract.js']) {
      try {
        require.resolve(m);
      } catch {
        missing.push(m);
      }
    }
    if (missing.length) throw new Error(`Missing bundled engines: ${missing.join(', ')}`);
    return 'qpdf, pdfcpu, Typst, ExifTool, oxipng, resvg, libheif, 7-Zip, OCR, JPEG XL';
  });

  // --- real conversions, one per subsystem ---------------------------------
  const work = path.join(tempRoot(), 'doctor');
  await fsp.mkdir(work, { recursive: true });

  await record('convert image (svg -> jpg via sharp)', async () => {
    const sharp = require('sharp');
    const src = path.join(work, 'd.svg');
    const out = path.join(work, 'd.jpg');
    await fsp.writeFile(src, '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="#38bdf8"/></svg>');
    await sharp(src).jpeg().toFile(out);
    const size = (await fsp.stat(out)).size;
    if (!size) throw new Error('empty output');
    return `${size} bytes`;
  });

  await record('convert audio (generated wav -> mp3 via ffmpeg)', async () => {
    if (!bins.ffmpeg) throw new Error('ffmpeg unavailable');
    const src = path.join(work, 'd.wav');
    const out = path.join(work, 'd.mp3');
    await runProcess(bins.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.4', src]);
    await runProcess(bins.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-i', src, '-q:a', '5', out]);
    const size = (await fsp.stat(out)).size;
    if (!size) throw new Error('empty output');
    return `${size} bytes`;
  });

  await record('convert markup to pdf (chromium print engine)', async () => {
    if (!ctx.renderHtmlToPdf) throw new Error('printer unavailable in this context');
    const src = path.join(work, 'd.md');
    const out = path.join(work, 'd.pdf');
    await fsp.writeFile(src, '# Diagnostics\n\nA paragraph to typeset.\n');
    const { convertJob } = require('../core/convert');
    const res = await convertJob(
      { inputPath: src, targetFormat: 'pdf', outputDir: work, conflictPolicy: 'overwrite' },
      { host: { renderHtmlToPdf: ctx.renderHtmlToPdf }, onProgress: () => {} }
    );
    const size = (await fsp.stat(res.primary)).size;
    if (size < 1500) throw new Error(`suspiciously small PDF (${size} bytes)`);
    return `${size} bytes, engine ${res.plan.map((s) => s.engine).join('>')}`;
  });

  await record('convert pdf to image (pdf.js + canvas)', async () => {
    const { convertJob } = require('../core/convert');
    const src = path.join(work, 'd.pdf');
    const res = await convertJob(
      { inputPath: src, targetFormat: 'png', outputDir: work, conflictPolicy: 'rename' },
      { host: ctx.renderHtmlToPdf ? { renderHtmlToPdf: ctx.renderHtmlToPdf } : undefined, onProgress: () => {} }
    );
    const size = (await fsp.stat(res.primary)).size;
    if (!size) throw new Error('empty output');
    return `${size} bytes`;
  });

  await record('convert blu-ray remux (HDR 10-bit HEVC + DD+ 5.1) to mp4', async () => {
    if (!bins.ffmpeg || !bins.ffprobe) throw new Error('ffmpeg/ffprobe unavailable');
    const { convertJob } = require('../core/convert');
    const src = path.join(work, 'remux.mkv');
    const outDir = path.join(work, 'movie');
    await fsp.mkdir(outDir, { recursive: true });
    await runProcess(bins.ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=duration=0.5:size=160x120:rate=24000/1001',
      '-f', 'lavfi', '-i', 'anoisesrc=d=0.5:c=pink',
      '-map', '0:v', '-map', '1:a', '-ac', '6',
      '-c:v', 'libx265', '-pix_fmt', 'yuv420p10le',
      '-x265-params', 'log-level=error:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc',
      '-c:a', 'eac3', '-b:a', '384k',
      src,
    ]);
    const res = await convertJob(
      { inputPath: src, targetFormat: 'mp4', outputDir: outDir, conflictPolicy: 'overwrite' },
      { host: ctx.host, onProgress: () => {} }
    );
    const { stdout } = await runProcess(bins.ffprobe, [
      '-v', 'error', '-show_entries', 'stream=codec_type,codec_name,channels,color_transfer', '-of', 'json', res.primary,
    ]);
    const streams = JSON.parse(stdout).streams || [];
    const v = streams.find((s) => s.codec_type === 'video');
    const a = streams.find((s) => s.codec_type === 'audio');
    if (v && v.codec_name !== 'h264') throw new Error(`video came out as ${v.codec_name}`);
    if (!a || a.codec_name !== 'aac') throw new Error(`audio came out as ${a && a.codec_name}`);
    if (a.channels !== 6) throw new Error(`surround was lost (${a.channels} channels)`);
    if (v && (v.color_transfer === 'smpte2084' || v.color_transfer === 'arib-std-b67')) {
      throw new Error('HDR was not tone-mapped to SDR');
    }
    const size = (await fsp.stat(res.primary)).size;
    return `${size} bytes, H.264 + AAC ${a.channels}ch, tone-mapped to SDR`;
  });

  await record('convert a kindle book (mobi) to markdown', async () => {
    const { convertJob } = require('../core/convert');
    const html = '<html><head><title>Diagnostics</title></head><body><p>Diagnostics paragraph text.</p></body></html>';
    const text = Buffer.from(html, 'utf8');

    // A minimal, uncompressed Palm database: header, MOBI header, one text
    // record. Enough to prove the Kindle reader runs in this build.
    const palmdoc = Buffer.alloc(16);
    palmdoc.writeUInt16BE(1, 0);
    palmdoc.writeUInt32BE(text.length, 4);
    palmdoc.writeUInt16BE(1, 8);
    palmdoc.writeUInt16BE(4096, 10);
    const mobi = Buffer.alloc(232);
    mobi.write('MOBI', 0, 'latin1');
    mobi.writeUInt32BE(232, 4);
    mobi.writeUInt32BE(65001, 12);
    mobi.writeUInt32BE(6, 20);
    mobi.writeUInt32BE(0xffffffff, 92);
    mobi.writeUInt32BE(0xffffffff, 96);
    const records = [Buffer.concat([palmdoc, mobi]), text];
    const headerSize = 78 + records.length * 8 + 2;
    const offsets = [];
    let cursor = headerSize;
    for (const r of records) {
      offsets.push(cursor);
      cursor += r.length;
    }
    const pdb = Buffer.alloc(headerSize);
    pdb.write('DiagnosticsBook', 0, 'latin1');
    pdb.write('BOOK', 60, 'latin1');
    pdb.write('MOBI', 64, 'latin1');
    pdb.writeUInt16BE(records.length, 76);
    offsets.forEach((o, i) => pdb.writeUInt32BE(o, 78 + i * 8));

    const src = path.join(work, 'd.mobi');
    const outDir = path.join(work, 'kindle');
    await fsp.mkdir(outDir, { recursive: true });
    await fsp.writeFile(src, Buffer.concat([pdb, ...records]));
    const res = await convertJob(
      { inputPath: src, targetFormat: 'md', outputDir: outDir, conflictPolicy: 'overwrite' },
      { host: ctx.host, onProgress: () => {} }
    );
    const md = await fsp.readFile(res.primary, 'utf8');
    if (!/Diagnostics paragraph text/.test(md)) throw new Error('the book text did not survive');
    return `${md.trim().length} chars, engine ${res.plan.map((s) => s.engine).join('>')}`;
  });

  await record('renderer boots (preload + IPC + asar assets)', async () => {
    if (!ctx.preloadPath || !ctx.rendererPath) throw new Error('renderer paths unavailable');
    const { BrowserWindow } = require('electron');
    const win = new BrowserWindow({
      show: false,
      width: 1100,
      height: 720,
      webPreferences: {
        preload: ctx.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    try {
      await win.loadFile(ctx.rendererPath);
      // init() is asynchronous; poll until the bridge has produced real data.
      const probe = `(async () => {
        if (!window.omnicast) return null;
        const info = await window.omnicast.info();
        const version = document.getElementById('version');
        const target = document.getElementById('target');
        if (!version || version.textContent === '\u2014') return null;
        const presetSelect = document.getElementById('preset-select');
        return {
          version: version.textContent,
          formats: info.formats.length,
          options: target ? target.options.length : 0,
          // 1.3.3: the status dots moved into Settings, and the app has its own
          // header instead of the system menu bar.
          dots: document.querySelectorAll('.pills, .engine-pills').length,
          nav: document.querySelectorAll('.appnav .nav-item > button.nav-btn').length,
          styles: getComputedStyle(document.querySelector('.topbar')).display,
          presets: presetSelect ? Math.max(0, presetSelect.options.length - 1) : 0,
          concurrency: document.querySelectorAll('#concurrency option').length,
          removed: ['shortcuts-modal', 'sim-modal', 'resize-modal', 'kneeboard-modal', 'rename-modal', 'dup-modal', 'archive-modal', 'checksum-modal', 'dep-list'].some((id) => document.getElementById(id)),
          tools: Boolean(document.getElementById('inspect-modal') && document.getElementById('pdf-modal') && document.getElementById('images-modal') && document.getElementById('bundle-modal') && document.getElementById('text-modal')),
        };
      })()`;

      let result = null;
      const deadline = Date.now() + 12000;
      while (Date.now() < deadline) {
        result = await win.webContents.executeJavaScript(probe);
        if (result && result.options > 10) break;
        await new Promise((r) => setTimeout(r, 200));
      }

      if (!result) throw new Error('the renderer never finished booting');
      if (result.options < 10) throw new Error(`format dropdown did not populate (${result.options} options)`);
      if (result.styles !== 'flex') throw new Error('stylesheet did not load');
      if (!result.presets) throw new Error('the preset list is empty');
      if (result.dots) throw new Error(`the main screen still shows ${result.dots} status dots`);
      if (result.nav < 3) throw new Error(`the header has only ${result.nav} menus`);
      if (!result.tools) throw new Error('a tool panel is missing');
      if (result.removed) throw new Error('a removed tool panel or the status block is still present');
      return `version ${result.version}, ${result.formats} formats, ${result.options} dropdown options, ${result.presets} presets, ${result.nav} header menus, no status dots, tools present and removed tools gone`;
    } finally {
      if (!win.isDestroyed()) win.destroy();
    }
  });

  await record('batch features (presets, folders, command line)', () => {
    const presets = require('../core/presets');
    const cli = require('./cli');
    const list = presets.list([]);
    if (list.length < 4) throw new Error(`only ${list.length} built-in presets`);
    const parsed = cli.parseArgs(['--in', 'a.png', '--to', 'jpg', '--out', 'out']);
    if (parsed.to !== 'jpg' || parsed.inPath !== 'a.png') throw new Error('the command line parser lost an argument');
    const presetRun = cli.parseArgs(['--in', 'a', '--preset', 'Web image']);
    if (presetRun.presetName !== 'Web image') throw new Error('--preset was not read');
    const applied = presets.applyTo(presets.find(list, 'web image'), [{ targets: [{ ext: 'webp' }] }], {});
    if (applied.applied !== 1 || applied.options.quality !== 82) throw new Error('applying a preset did nothing');
    return `${list.length} presets, --in/--to/--out/--preset parsed, folder walk available`;
  });

  await record('format graph', () => {
    const { allTargets } = require('../core/formats');
    const { planRoute } = require('../core/plan');
    const formats = allTargets().length;
    const sample = planRoute('docx', 'pdf');
    const refused = planRoute('wav', 'xlsx');
    const kindle = planRoute('azw3', 'epub');
    if (!sample.ok) throw new Error('docx -> pdf should be reachable');
    if (refused.ok) throw new Error('wav -> xlsx should be refused');
    if (!kindle.ok) throw new Error('azw3 -> epub should be reachable');
    return `${formats} formats, chained docx->pdf via ${sample.steps.map((s) => s.engine).join('>')}, azw3->epub via ${kindle.steps.map((s) => s.engine).join('>')}`;
  });

  await record('in-app updates', async () => {
    if (!ctx.inspectUpdater) throw new Error('the updater is not wired into this build');
    const info = await ctx.inspectUpdater();
    if (!info.available) throw new Error(`electron-updater unavailable: ${info.error || 'not installed'}`);
    if (!info.supported) {
      return `electron-updater ${info.version} present; updates off (running unpackaged, no source)`;
    }
    // A build with no usable source looks perfectly healthy and quietly never
    // updates itself, which is precisely the invisible failure this check exists
    // to catch - so it is reported, not passed over in silence. The address is
    // never printed: it is compiled into the build and is not the user's to see.
    if (!info.feedConfigured) {
      return { warn: true, detail: 'no update source is compiled into this build' };
    }
    if (info.packaged && !info.packagedConfigExists) {
      throw new Error(`app-update.yml is missing from ${process.resourcesPath} - this build cannot update itself`);
    }
    return `electron-updater ${info.version}, source ${String(info.feedSource).replace(/^built.*/, 'built into the app')}` +
      `${info.packagedConfigExists ? ', app-update.yml present' : ''}`;
  });

  const failed = checks.filter((c) => !c.ok);
  const warned = checks.filter((c) => c.ok && c.warn);
  const report = {
    generatedAt: new Date().toISOString(),
    app: {
      version: ctx.version || 'unknown',
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      platform: `${process.platform} ${process.arch}`,
      packaged: Boolean(process.resourcesPath && process.resourcesPath.includes('resources')),
      resourcesPath: process.resourcesPath || null,
      tempDir: os.tmpdir(),
      update: ctx.inspectUpdater ? await ctx.inspectUpdater() : null,
    },
    summary: {
      total: checks.length,
      passed: checks.length - failed.length,
      failed: failed.length,
      warned: warned.length,
    },
    checks,
    elapsedMs: Date.now() - started,
  };

  cleanupTemp();
  return report;
}

/** Plain-text rendering of a report, for stdout or a dialog. */
function formatReport(report) {
  const lines = [
    `Omnicast diagnostics — ${report.app.version} (Electron ${report.app.electron}, ${report.app.platform})`,
    report.app.packaged ? `packaged build at ${report.app.resourcesPath}` : 'running from source',
    '',
  ];
  for (const c of report.checks) {
    const verdict = c.ok ? (c.warn ? 'WARN' : 'PASS') : 'FAIL';
    lines.push(`${verdict}  ${c.name}${c.detail ? `  —  ${c.detail}` : ''}`);
  }
  lines.push('');
  const warned = report.summary.warned || 0;
  lines.push(
    `${report.summary.passed}/${report.summary.total} checks passed in ${report.elapsedMs}ms` +
      (warned ? `, with ${warned} warning${warned === 1 ? '' : 's'}` : '')
  );
  return lines.join('\n');
}

module.exports = { runDoctor, formatReport };
