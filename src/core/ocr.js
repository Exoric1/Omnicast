'use strict';

/**
 * Offline OCR (Tesseract).
 *
 * Pictures and image-only PDF pages are read into text with the bundled
 * Tesseract engine and the bundled English language data. Nothing is
 * downloaded: every file the worker needs is resolved from node_modules and
 * rewritten to the unpacked folder when the app runs from app.asar.
 *
 * Only English is bundled. A file that cannot be read says so in plain words.
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const log = require('./log');
const os = require('os');
const { unpacked, ffmpegPath } = require('./bins');
const { runProcess } = require('./util');
const { toolError } = require('./plain-error');

const F = require('./formats');

const PDF_FORMAT = 'pdf';
// Every picture the conversion engines can decode can be read by OCR: sharp
// handles the common ones, FFmpeg normalises the rest, and HEIC is decoded by
// the bundled libheif helper. The texture reader, the Apple icon container and
// JPEG XL input are not decodable here, so they are left out.
const OCR_IMAGE_FORMATS = new Set(F.IMAGES.filter((k) => !['dds', 'icns', 'jxl'].includes(k)));
const CANCELLED = 'Stopped at your request.';

function cancelledError() {
  const err = new Error(CANCELLED);
  err.name = 'AbortError';
  err.code = 'CANCELLED';
  return err;
}

function checkAbort(signal) {
  if (signal && signal.aborted) throw cancelledError();
}

/** Resolve the three directories and the worker script the worker needs. */
function assetPaths() {
  return {
    workerPath: unpacked(require.resolve('tesseract.js/src/worker-script/node/index.js')),
    corePath: path.dirname(unpacked(require.resolve('tesseract.js-core/package.json'))),
    langPath: path.dirname(unpacked(require.resolve('@tesseract.js-data/eng/4.0.0/eng.traineddata.gz'))),
  };
}

function missingEngineFiles() {
  const p = assetPaths();
  const checks = [
    ['worker', p.workerPath],
    ['engine', path.join(p.corePath, 'tesseract-core-simd-lstm.wasm.js')],
    ['language data', path.join(p.langPath, 'eng.traineddata.gz')],
  ];
  return checks.filter(([, file]) => !fs.existsSync(file)).map(([label]) => label);
}

/** Start one Tesseract worker. Callers terminate it when the job is done. */
async function startWorker(logger) {
  const missing = missingEngineFiles();
  if (missing.length) {
    throw new Error(
      `The bundled offline OCR engine is incomplete (missing ${missing.join(', ')}). Reinstall Omnicast from its installer.`
    );
  }
  const p = assetPaths();
  let createWorker;
  try {
    ({ createWorker } = require('tesseract.js'));
  } catch (err) {
    throw new Error('The bundled offline OCR engine could not load. Reinstall Omnicast from its installer.');
  }
  try {
    return await createWorker('eng', 1, {
      workerPath: p.workerPath,
      corePath: p.corePath,
      langPath: p.langPath,
      cachePath: p.langPath,
      cacheMethod: 'readOnly',
      logger: typeof logger === 'function' ? logger : () => {},
      errorHandler: () => {},
    });
  } catch (err) {
    throw new Error(toolError(err, { action: 'start', subject: 'the offline OCR engine', next: 'reinstall Omnicast from its installer.', tool: 'ocr' }));
  }
}

function cleanText(text) {
  return String(text || '')
    .replace(/\f/g, '\n')
    .replace(/\r/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Turn any picture into a clean white-background PNG buffer for Tesseract.
 * Small pictures are enlarged first because Tesseract reads them better.
 * Formats sharp cannot open fall back to the bundled FFmpeg.
 */
async function prepareImage(input, opts = {}) {
  const fmt = String(opts.format || path.extname(String(input || '')).slice(1)).toLowerCase();
  let source = input;
  let tempDir = null;
  try {
    // HEIC/HEIF has its own decoder; sharp cannot read the HEVC pixels alone.
    if (fmt === 'heic' || fmt === 'heif') {
      tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'omnicast-ocr-'));
      const png = path.join(tempDir, 'source.png');
      await require('./images-extra').decodeHeicToPng(String(input), png);
      source = png;
    }
    const sharp = require('sharp');
    let buf = await sharp(source, { failOn: 'none', animated: false })
      .rotate()
      .flatten({ background: '#ffffff' })
      .png()
      .toBuffer();
    const meta = await sharp(buf).metadata();
    const width = meta.width || 0;
    const height = meta.height || 0;
    const shortest = Math.min(width, height);
    if (shortest > 0 && shortest < 700) {
      const factor = Math.min(3, Math.ceil(700 / shortest));
      const targetWidth = Math.min(4200, Math.max(width, 1) * factor);
      buf = await sharp(buf).resize({ width: targetWidth, kernel: 'lanczos3' }).png().toBuffer();
    }
    return buf;
  } catch (err) {
    log.warn('tool_error', { tool: 'ocr', action: 'open the picture', file: path.basename(String(input || '')), error: (err && err.message) || String(err) });
    const name = path.basename(String(input || '')).replace(/[\r\n\t"]/g, ' ').trim();
    const shown = name ? `"${name.length > 80 ? `${name.slice(0, 77)}…` : name}"` : 'the picture';
    if (fmt === 'heic' || fmt === 'heif') {
      if (err && err.message && /HEIC/i.test(err.message)) throw err;
      throw new Error(`Could not open ${shown}; it may be damaged or in an unsupported picture format. Try another copy.`);
    }
    const bin = ffmpegPath();
    if (!bin) {
      throw new Error(`Could not open ${shown}; it may be damaged or in an unsupported picture format. Try another copy.`);
    }
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'omnicast-ocr-'));
    const out = path.join(dir, 'page.png');
    try {
      await runProcess(
        bin,
        ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-i', String(input), '-frames:v', '1', out],
        { signal: opts.signal }
      );
      return await fsp.readFile(out);
    } catch (fallbackErr) {
      if (opts.signal && opts.signal.aborted) throw cancelledError();
      log.warn('tool_error', { tool: 'ocr', action: 'open the picture', file: path.basename(String(input || '')), error: (fallbackErr && fallbackErr.message) || String(fallbackErr) });
      throw new Error(`Could not open ${shown}; it may be damaged or in an unsupported picture format. Try another copy.`);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  } finally {
    if (tempDir) await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function recognizeBuffer(worker, buffer) {
  const { data } = await worker.recognize(buffer);
  return {
    text: cleanText(data && data.text),
    confidence: Math.round(Number(data && data.confidence) || 0),
  };
}

/** OCR a PDF page by page: each page is rendered to a picture, then read. */
async function recognizePdf(file, worker, opts = {}) {
  const { openPdf } = require('./engines/pdf');
  const { createCanvas } = require('@napi-rs/canvas');
  let opened;
  try {
    opened = await openPdf(file);
  } catch (err) {
    throw new Error(toolError(err, { action: 'read text from', file, next: 'try another copy of the PDF or save it as a picture first.', tool: 'ocr' }));
  }
  const { doc, dispose } = opened;
  const pages = [];
  try {
    const total = doc.numPages;
    if (!total) throw new Error('That PDF has no pages to read.');
    for (let i = 1; i <= total; i += 1) {
      checkAbort(opts.signal);
      opts.onProgress?.(Math.max(0, (i - 1) / total), `Reading page ${i} of ${total}…`);
      const page = await doc.getPage(i);
      const base = page.getViewport({ scale: 1 });
      const dpiScale = Math.min(220 / 72, 3400 / Math.max(base.width, base.height, 1));
      const viewport = page.getViewport({ scale: dpiScale });
      const width = Math.max(1, Math.floor(viewport.width));
      const height = Math.max(1, Math.floor(viewport.height));
      const canvas = createCanvas(width, height);
      const canvasContext = canvas.getContext('2d');
      canvasContext.fillStyle = '#ffffff';
      canvasContext.fillRect(0, 0, width, height);
      await page.render({ canvasContext, canvas: null, viewport }).promise;
      const png = canvas.toBuffer('image/png');
      page.cleanup();
      checkAbort(opts.signal);
      opts.onProgress?.(Math.max(0, (i - 0.5) / total), `Reading text from page ${i} of ${total}…`);
      const { text, confidence } = await recognizeBuffer(worker, png);
      pages.push({ page: i, text, confidence });
    }
  } finally {
    await dispose();
  }
  return pages;
}

/**
 * Run OCR on one picture or PDF.
 *
 * @param {string} file
 * @param {object} [opts] { format?: string, signal?: AbortSignal, onProgress?: (fraction, note) => void }
 * @returns {Promise<{text: string, pages: {page: number, text: string, confidence: number}[], confidence: number, format: string}>}
 */
async function ocrFile(file, opts = {}) {
  const source = path.resolve(String(file || ''));
  if (!fs.existsSync(source)) throw new Error('That file does not exist.');
  let format = String(opts.format || path.extname(source).slice(1)).toLowerCase();
  format = F.canon(format) || format;
  const isPdf = format === PDF_FORMAT;
  if (!isPdf && !OCR_IMAGE_FORMATS.has(format)) {
    throw new Error('OCR reads pictures and PDFs only. Add a picture or a PDF.');
  }

  checkAbort(opts.signal);
  const worker = await startWorker((m) => {
    if (m && m.status === 'recognizing text' && typeof m.progress === 'number') {
      opts.onStatus?.(m.progress);
    }
  });
  try {
    let pages;
    if (isPdf) {
      pages = await recognizePdf(source, worker, opts);
    } else {
      opts.onProgress?.(0.1, 'Reading the picture…');
      const buffer = await prepareImage(source, { ...opts, format });
      checkAbort(opts.signal);
      const { text, confidence } = await recognizeBuffer(worker, buffer);
      pages = [{ page: 1, text, confidence }];
    }
    const combined = pages.map((p) => p.text).filter(Boolean).join('\n\n').trim();
    if (!combined) {
      throw new Error(
        isPdf
          ? 'No readable text was found in that PDF. Its pages may be blank, or the text may be too small or faint.'
          : 'No readable text was found in that picture. It may have no words, or the text may be too small or faint.'
      );
    }
    const confidence = pages.length
      ? Math.round(pages.reduce((sum, p) => sum + (Number(p.confidence) || 0), 0) / pages.length)
      : 0;
    return { text: combined, pages, confidence, format };
  } finally {
    try {
      await worker.terminate();
    } catch {
      /* already gone */
    }
  }
}

module.exports = {
  OCR_IMAGE_FORMATS,
  PDF_FORMAT,
  assetPaths,
  missingEngineFiles,
  startWorker,
  prepareImage,
  ocrFile,
  cleanText,
};
