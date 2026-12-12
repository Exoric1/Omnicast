'use strict';

/**
 * Electron-side verification.
 *
 * Runs the checks that only make sense inside the real app shell: whether the
 * native modules load under Electron's ABI and whether Chromium's print engine
 * turns markup into a typeset PDF. Run with:
 *   npx electron scripts/electron-check.js
 */

const { app } = require('electron');
const path = require('path');
const fsp = require('fs/promises');

const { convertJob } = require('../src/core/convert');
const { renderHtmlToPdf } = require('../src/main/printer');
const { resolveBins } = require('../src/core/bins');

const ROOT = path.join(__dirname, '..', '.smoke');
const FIX = path.join(ROOT, 'fixtures');
const OUT = path.join(ROOT, 'electron');

async function main() {
  const results = [];
  const check = async (name, fn) => {
    try {
      const detail = await fn();
      results.push({ name, ok: true, detail: detail || '' });
      console.log(`  PASS  ${name}${detail ? `  ${detail}` : ''}`);
    } catch (err) {
      results.push({ name, ok: false, detail: err.message });
      console.log(`  FAIL  ${name}  -> ${err.stack?.split('\n').slice(0, 3).join(' | ') || err.message}`);
    }
  };

  await fsp.mkdir(OUT, { recursive: true });

  console.log('Environment');
  const bins = resolveBins();
  console.log(`  electron ${process.versions.electron}, chrome ${process.versions.chrome}, node ${process.versions.node}`);
  console.log(`  ffmpeg: ${bins.ffmpeg || 'MISSING'}  (${bins.ffmpegError || 'ok'})`);

  await check('sharp loads under Electron', () => {
    const sharp = require('sharp');
    return Promise.resolve(`sharp ${sharp.versions.sharp} / libvips ${sharp.versions.vips}`);
  });

  await check('@napi-rs/canvas loads under Electron', () => {
    const { createCanvas } = require('@napi-rs/canvas');
    const c = createCanvas(10, 10);
    return Promise.resolve(`canvas ${c.width}x${c.height}`);
  });

  await check('ffmpeg runs under Electron', async () => {
    const { runProcess } = require('../src/core/util');
    const { stdout } = await runProcess(bins.ffmpeg, ['-version']);
    return stdout.split('\n')[0];
  });

  await check('Chromium printToPDF produces a real PDF', async () => {
    const out = path.join(OUT, 'direct-print.pdf');
    await renderHtmlToPdf(
      '<!doctype html><html><head><meta charset="utf-8"></head><body><h1>Typeset</h1><p>Chromium layout.</p></body></html>',
      out,
      { format: 'A4', margin: 14 }
    );
    const buf = await fsp.readFile(out);
    if (buf.subarray(0, 5).toString() !== '%PDF-') throw new Error('output is not a PDF');
    return `${buf.length} bytes`;
  });

  await check('markdown -> pdf uses the Chromium path', async () => {
    const out = path.join(OUT, 'md-to-pdf');
    const res = await convertJob(
      { inputPath: path.join(FIX, 'readme.md'), targetFormat: 'pdf', outputDir: out, conflictPolicy: 'overwrite' },
      { host: { renderHtmlToPdf }, onProgress: () => {} }
    );
    const st = await fsp.stat(res.primary);
    if (st.size < 2000) throw new Error(`suspiciously small PDF (${st.size}B) - did it fall back to plain text?`);
    return `${path.basename(res.primary)} ${st.size}B via ${res.plan.map((s) => s.engine).join('>')}`;
  });

  await check('docx -> pdf chain works in the app', async () => {
    const out = path.join(OUT, 'docx-to-pdf');
    const res = await convertJob(
      { inputPath: path.join(FIX, 'readme.docx'), targetFormat: 'pdf', outputDir: out, conflictPolicy: 'overwrite' },
      { host: { renderHtmlToPdf }, onProgress: () => {} }
    );
    const st = await fsp.stat(res.primary);
    return `${path.basename(res.primary)} ${st.size}B via ${res.plan.map((s) => s.engine).join('>')}`;
  });

  await check('video -> gif works in the app', async () => {
    const out = path.join(OUT, 'video');
    const res = await convertJob(
      { inputPath: path.join(FIX, 'clip.mp4'), targetFormat: 'gif', outputDir: out, conflictPolicy: 'overwrite' },
      { host: { renderHtmlToPdf }, onProgress: () => {} }
    );
    const st = await fsp.stat(res.primary);
    return `${path.basename(res.primary)} ${st.size}B`;
  });

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} Electron checks passed.`);
  app.exit(failed.length ? 1 : 0);
}

// The hidden print window is created and destroyed repeatedly; without this
// Electron would quit the moment the last one closes.
app.on('window-all-closed', () => {});

app.whenReady().then(() =>
  main().catch((err) => {
    console.error(err);
    app.exit(1);
  })
);
