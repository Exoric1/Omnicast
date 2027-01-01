'use strict';

/**
 * The everyday tools that stay in Omnicast: the PDF toolkit, the picture
 * toolkit, the many-files-to-PDF-or-images bundler and the documents-to-text
 * reader. Each job reports progress, can be cancelled, and says plainly when
 * something cannot be done.
 */

const fsp = require('fs/promises');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { inspect, convertJob } = require('../core/convert');
const { toolError, safeName } = require('../core/plain-error');
const log = require('../core/log');
const { tempFile } = require('../core/util');

/**
 * A plain sentence for a file-system failure, with no paths in it. Any other
 * failure gets the shared last-resort sentence with the file name and one next
 * step; technical text goes to the log.
 */
function plainFileError(err, options = {}) {
  const code = err && err.code;
  const { action = 'finish that job', file = '', next = 'try again.' } = options;
  if (['ENOENT', 'EPERM', 'EACCES', 'EBUSY', 'EEXIST', 'ENOTDIR', 'ENOSPC'].includes(code)) {
    try {
      log.warn('tool_error', { tool: 'everyday', action, file: safeName(file) || undefined, error: (err && err.message) || String(err) });
    } catch {
      /* logging must not hide the message */
    }
    const safe = safeName(file);
    const shown = safe ? `"${safe}"` : 'the file';
    if (code === 'ENOENT') return `Could not ${action} ${shown}; check that it still exists, then try again.`;
    if (code === 'ENOSPC') return `Could not ${action} ${shown}; free some disk space, then try again.`;
    if (code === 'EEXIST' || code === 'ENOTDIR') return `Could not ${action} ${shown}; choose another folder, then try again.`;
    return `Could not ${action} ${shown}; close any program using it or choose another folder, then try again.`;
  }
  return toolError(err, { action, file, next, tool: 'everyday' });
}

// ---------------------------------------------------------------------------
// runs: progress and cancel
// ---------------------------------------------------------------------------

const runs = new Map();
let sequence = 0;

/** One piece of long work, addressable from the window so it can be cancelled. */
function beginRun(id, send) {
  const key = String(id || `tool-${++sequence}`);
  const controller = new AbortController();
  runs.set(key, controller);
  return {
    id: key,
    signal: controller.signal,
    report(fraction, text) {
      if (!send) return;
      try {
        send({ id: key, fraction: Math.max(0, Math.min(1, Number(fraction) || 0)), text: text || '' });
      } catch {
        /* the window went away */
      }
    },
    end() {
      runs.delete(key);
    },
  };
}

function cancelRun(id) {
  const key = String(id || '');
  let stopped = false;
  for (const [k, controller] of runs) {
    if (!key || k === key) {
      controller.abort();
      stopped = true;
    }
  }
  return stopped ? { ok: true } : { ok: false, error: 'That job has already finished.' };
}

const stopped = (signal) => Boolean(signal && signal.aborted);
const CANCELLED = 'Stopped at your request.';

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

function splitName(file) {
  const ext = path.extname(file);
  return { name: path.basename(file, ext), ext };
}

function uniquePath(target) {
  if (!fs.existsSync(target)) return target;
  const { name, ext } = splitName(target);
  const dir = path.dirname(target);
  for (let n = 2; n < 10000; n += 1) {
    const candidate = path.join(dir, `${name} (${n})${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  return path.join(dir, `${name}-${Date.now()}${ext}`);
}

function humanBytes(bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = Number(bytes) || 0;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value < 10 && unit ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

// ---------------------------------------------------------------------------
// 1. PDF toolkit
// ---------------------------------------------------------------------------

function parseRanges(text, pageCount) {
  const clean = String(text || '').trim();
  if (!clean) return [];
  const pages = [];
  for (const part of clean.split(',')) {
    const piece = part.trim();
    if (!piece) continue;
    const range = piece.match(/^(\d+)\s*-\s*(\d+)$/);
    if (range) {
      let from = Number(range[1]);
      let to = Number(range[2]);
      if (from > to) [from, to] = [to, from];
      for (let n = from; n <= to; n += 1) if (n >= 1 && n <= pageCount) pages.push(n - 1);
      continue;
    }
    if (/^\d+$/.test(piece)) {
      const n = Number(piece);
      if (n >= 1 && n <= pageCount) pages.push(n - 1);
    }
  }
  return [...new Set(pages)];
}

async function pdfInfo(payload) {
  const file = String(payload?.path || '');
  if (!file) return { ok: false, error: 'Choose a PDF first.' };
  if (!fs.existsSync(file)) {
    return { ok: false, error: `That PDF "${safeName(file) || 'PDF'}" could not be opened: it does not exist. Check that it is still there, then try again.` };
  }
  const { PDFDocument } = require('pdf-lib');
  try {
    const bytes = await fsp.readFile(file);
    const doc = await PDFDocument.load(bytes, { ignoreEncryption: true });
    return {
      ok: true,
      path: file,
      pages: doc.getPageCount(),
      size: bytes.length,
      title: doc.getTitle() || '',
      encrypted: Boolean(doc.isEncrypted),
      pagesList: Array.from({ length: Math.min(12, doc.getPageCount()) }, (_v, i) => i + 1),
    };
  } catch (err) {
    toolError(err, { action: 'open', file, next: 'try another copy of the PDF.', tool: 'pdf' });
    return { ok: false, error: `That PDF "${safeName(file) || 'PDF'}" could not be opened: it is damaged, incomplete, or not a real PDF file. Try another copy of the PDF.` };
  }
}

async function loadPdf(file) {
  if (!fs.existsSync(file)) throw new Error(`That PDF "${safeName(file) || 'PDF'}" could not be opened: it does not exist. Check that it is still there, then try again.`);
  const { PDFDocument } = require('pdf-lib');
  try {
    const bytes = await fsp.readFile(file);
    return { doc: await PDFDocument.load(bytes, { ignoreEncryption: true }), bytes };
  } catch (err) {
    toolError(err, { action: 'open', file, next: 'try another copy of the PDF.', tool: 'pdf' });
    throw new Error(`That PDF "${safeName(file) || 'PDF'}" could not be opened: it is damaged, incomplete, or not a real PDF file. Try another copy of the PDF.`);
  }
}

async function savePdf(doc, output) {
  await fsp.mkdir(path.dirname(output), { recursive: true });
  const bytes = await doc.save({ useObjectStreams: true });
  await fsp.writeFile(output, bytes);
  return bytes.length;
}

async function pdfMerge(payload) {
  const paths = (Array.isArray(payload?.paths) ? payload.paths : []).filter(Boolean);
  const output = String(payload?.output || '');
  if (paths.length < 2) return { ok: false, error: 'Add at least two PDFs to merge.' };
  if (!output) return { ok: false, error: 'Choose where to save the merged PDF.' };
  const { PDFDocument } = require('pdf-lib');
  try {
    const out = await PDFDocument.create();
    let pages = 0;
    for (const file of paths) {
      const { doc } = await loadPdf(file);
      const copied = await out.copyPages(doc, doc.getPageIndices());
      for (const page of copied) out.addPage(page);
      pages += copied.length;
    }
    out.setProducer('Omnicast');
    out.setTitle(path.basename(output, '.pdf'));
    const size = await savePdf(out, output);
    return { ok: true, output, pages, size, inputs: paths.length };
  } catch (err) {
    return { ok: false, error: plainFileError(err, { action: 'merge the PDFs starting with', file: paths[0], next: 'try another copy of each PDF.' }) };
  }
}

async function pdfExtract(payload) {
  const file = String(payload?.path || '');
  const output = String(payload?.output || '');
  if (!file || !output) return { ok: false, error: 'Choose a PDF and where to save the pages.' };
  const { PDFDocument } = require('pdf-lib');
  try {
    const { doc } = await loadPdf(file);
    const pages = parseRanges(payload?.range, doc.getPageCount());
    if (!pages.length) return { ok: false, error: `That range is not inside the document. It has ${doc.getPageCount()} page${doc.getPageCount() === 1 ? '' : 's'}.` };
    const out = await PDFDocument.create();
    const copied = await out.copyPages(doc, pages);
    for (const page of copied) out.addPage(page);
    const size = await savePdf(out, output);
    return { ok: true, output, pages: copied.length, size };
  } catch (err) {
    return { ok: false, error: plainFileError(err, { action: 'copy pages from', file, next: 'try another copy of the PDF.' }) };
  }
}

/** Split into one file per page, or one file per range. */
async function pdfSplit(payload) {
  const file = String(payload?.path || '');
  const dir = String(payload?.outputDir || '');
  if (!file || !dir) return { ok: false, error: 'Choose a PDF and an output folder.' };
  const { PDFDocument } = require('pdf-lib');
  try {
    const { doc } = await loadPdf(file);
    const base = path.basename(file, path.extname(file));
    const ranges = String(payload?.ranges || '').trim();
    const chunks = [];

    if (ranges) {
      for (const part of ranges.split(',')) {
        const pages = parseRanges(part, doc.getPageCount());
        if (pages.length) chunks.push({ label: part.trim().replace(/\s+/g, ''), pages });
      }
      if (!chunks.length) return { ok: false, error: 'No page range in that list is inside the document.' };
    } else {
      for (let i = 0; i < doc.getPageCount(); i += 1) chunks.push({ label: String(i + 1), pages: [i] });
    }

    await fsp.mkdir(dir, { recursive: true });
    const written = [];
    for (const chunk of chunks) {
      const out = await PDFDocument.create();
      const copied = await out.copyPages(doc, chunk.pages);
      for (const page of copied) out.addPage(page);
      const target = uniquePath(path.join(dir, `${base}-${chunk.label}.pdf`));
      await savePdf(out, target);
      written.push({ path: target, pages: chunk.pages.length });
    }
    return { ok: true, written, pages: doc.getPageCount() };
  } catch (err) {
    return { ok: false, error: plainFileError(err, { action: 'split', file, next: 'try another copy of the PDF.' }) };
  }
}

async function pdfRotate(payload) {
  const file = String(payload?.path || '');
  const output = String(payload?.output || '');
  const degrees = Number(payload?.degrees) || 90;
  if (!file || !output) return { ok: false, error: 'Choose a PDF and where to save it.' };
  if (![90, 180, 270].includes(degrees)) return { ok: false, error: 'Pick 90, 180 or 270 degrees.' };
  const { PDFDocument, degrees: toDegrees } = require('pdf-lib');
  try {
    const { doc } = await loadPdf(file);
    const chosen = parseRanges(payload?.pages, doc.getPageCount());
    const targets = chosen.length ? chosen : doc.getPageIndices();
    for (const index of targets) {
      const page = doc.getPage(index);
      page.setRotation(toDegrees((page.getRotation().angle + degrees) % 360));
    }
    const size = await savePdf(doc, output);
    return { ok: true, output, pages: targets.length, degrees, size };
  } catch (err) {
    return { ok: false, error: plainFileError(err, { action: 'rotate pages in', file, next: 'try another copy of the PDF.' }) };
  }
}

/** Delete the pages in a range list, keeping the rest in order. */
async function pdfDeletePages(payload) {
  const file = String(payload?.path || '');
  const output = String(payload?.output || '');
  if (!file || !output) return { ok: false, error: 'Choose a PDF and where to save it.' };
  const { PDFDocument } = require('pdf-lib');
  try {
    const { doc } = await loadPdf(file);
    const total = doc.getPageCount();
    const remove = new Set(parseRanges(payload?.pages, total));
    if (!remove.size) {
      return { ok: false, error: `That range is not inside the document. It has ${total} page${total === 1 ? '' : 's'}.` };
    }
    const keep = doc.getPageIndices().filter((i) => !remove.has(i));
    if (!keep.length) return { ok: false, error: 'That would delete every page. Keep at least one page.' };
    const out = await PDFDocument.create();
    const copied = await out.copyPages(doc, keep);
    for (const page of copied) out.addPage(page);
    const size = await savePdf(out, output);
    return { ok: true, output, pages: keep.length, removed: remove.size, size };
  } catch (err) {
    return { ok: false, error: plainFileError(err, { action: 'delete pages from', file, next: 'try another copy of the PDF.' }) };
  }
}

/** Shrink a PDF by rebuilding it without unused objects and history. */
async function pdfCompress(payload) {
  const file = String(payload?.path || '');
  const output = String(payload?.output || '');
  if (!file || !output) return { ok: false, error: 'Choose a PDF and where to save it.' };
  const { PDFDocument } = require('pdf-lib');
  try {
    const { doc, bytes } = await loadPdf(file);
    const out = await PDFDocument.create();
    const copied = await out.copyPages(doc, doc.getPageIndices());
    for (const page of copied) out.addPage(page);
    out.setProducer('Omnicast');
    if (doc.getTitle()) out.setTitle(doc.getTitle());
    const size = await savePdf(out, output);
    return {
      ok: true,
      output,
      pages: copied.length,
      before: bytes.length,
      after: size,
      saved: bytes.length - size,
      percent: bytes.length ? Math.round(((bytes.length - size) / bytes.length) * 1000) / 10 : 0,
      level: payload?.level || 'balanced',
    };
  } catch (err) {
    return { ok: false, error: plainFileError(err, { action: 'compress', file, next: 'try another copy of the PDF.' }) };
  }
}

// ---------------------------------------------------------------------------
// 2. picture toolkit
// ---------------------------------------------------------------------------

const IMAGE_OUT = new Set(['png', 'jpg', 'webp', 'avif', 'tiff', 'heic']);

function sniffImage(file, head) {
  const text = head.toString('latin1');
  if (text.includes('ftypheic') || text.includes('ftypheix') || text.includes('ftyphevc') || text.includes('ftypmif1') || text.includes('ftypmsf1')) return 'heic';
  if (text.includes('ftypavif') || text.includes('ftypavis')) return 'avif';
  if (text.includes('ftyp')) return 'avif';
  return '';
}

function watermarkSvg(text, width, height, corner, size, opacity) {
  const pad = Math.max(8, Math.round(Math.min(width, height) * 0.02));
  const fontSize = Math.max(10, Math.round((Number(size) || 4) * (Math.min(width, height) / 100)));
  const safe = String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  const anchor = corner === 'bottom-left' || corner === 'top-left' ? 'start' : 'end';
  const x = anchor === 'start' ? pad : width - pad;
  const y = corner === 'top-left' || corner === 'top-right' ? pad + fontSize : height - pad;
  return Buffer.from(
    `<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">` +
      `<text x="${x}" y="${y}" font-family="Segoe UI, Helvetica, Arial, sans-serif" font-size="${fontSize}" ` +
      `fill="#ffffff" fill-opacity="${Math.max(0.05, Math.min(1, Number(opacity) || 0.6))}" ` +
      `text-anchor="${anchor}" stroke="#000000" stroke-opacity="0.25" stroke-width="1">${safe}</text></svg>`
  );
}

async function encodeWithTarget(pipeline, format, quality, targetBytes) {
  let q = Math.max(10, Math.min(100, Number(quality) || 80));
  let output = null;
  if (!targetBytes) {
    return applyFormat(pipeline, format, q).toBuffer();
  }
  let low = 10;
  let high = 100;
  let best = null;
  for (let attempt = 0; attempt < 7; attempt += 1) {
    q = Math.round((low + high) / 2);
    // eslint-disable-next-line no-await-in-loop
    output = await applyFormat(pipeline.clone(), format, q).toBuffer();
    if (output.length <= targetBytes) {
      best = output;
      low = q + 1;
    } else {
      high = q - 1;
    }
    if (low > high) break;
  }
  return best || output;
}

function applyFormat(pipeline, format, quality) {
  if (format === 'jpg') return pipeline.flatten({ background: '#ffffff' }).jpeg({ quality, mozjpeg: true });
  if (format === 'webp') return pipeline.webp({ quality });
  if (format === 'avif') return pipeline.avif({ quality: Math.max(20, quality) });
  if (format === 'tiff') return pipeline.tiff({ quality });
  return pipeline.png({ compressionLevel: 9 });
}

/**
 * HEIC output goes through the bundled HEIC encoder (heif-enc on Windows,
 * sips on macOS), because sharp's libvips carries no HEVC encoder. The target
 * size search writes candidate files to scrap space and measures them.
 */
async function encodeHeicWithTarget(pipeline, quality, targetBytes) {
  const imagesExtra = require('../core/images-extra');
  const tryQuality = async (q) => {
    const tmp = tempFile('heic');
    try {
      await imagesExtra.writeHeic(pipeline.clone(), tmp, q);
      return await fsp.readFile(tmp);
    } finally {
      await fsp.rm(tmp, { force: true }).catch(() => {});
    }
  };
  let q = Math.max(10, Math.min(100, Number(quality) || 80));
  if (!targetBytes) return tryQuality(q);
  let low = 10;
  let high = 100;
  let best = null;
  let output = null;
  for (let attempt = 0; attempt < 7; attempt += 1) {
    q = Math.round((low + high) / 2);
    // eslint-disable-next-line no-await-in-loop
    output = await tryQuality(q);
    if (output.length <= targetBytes) {
      best = output;
      low = q + 1;
    } else {
      high = q - 1;
    }
    if (low > high) break;
  }
  return best || output;
}

/** Resize, compress, strip and stamp a batch of pictures. */
async function imageBatch(payload, run) {
  const paths = (Array.isArray(payload?.paths) ? payload.paths : []).filter(Boolean);
  if (!paths.length) return { ok: false, error: 'Add at least one picture.' };

  const format = IMAGE_OUT.has(payload?.format) ? payload.format : '';
  const mode = ['px', 'percent'].includes(payload?.resizeMode) ? payload.resizeMode : 'none';
  const width = Math.max(1, Math.min(20000, Number(payload?.width) || 0));
  const height = Math.max(1, Math.min(20000, Number(payload?.height) || 0));
  const percent = Math.max(1, Math.min(400, Number(payload?.percent) || 100));
  const quality = Math.max(10, Math.min(100, Number(payload?.quality) || 82));
  const targetKB = Math.max(0, Number(payload?.targetKB) || 0);
  const stripMeta = payload?.stripMeta !== false;
  const watermark = payload?.watermark && String(payload.watermark.text || '').trim() ? payload.watermark : null;
  const outputDir = String(payload?.outputDir || '');
  let sharp;
  try {
    sharp = require('sharp');
  } catch (err) {
    return { ok: false, error: toolError(err, { action: 'resize the pictures with', subject: 'the picture engine', next: 'reinstall Omnicast from its installer.', tool: 'pictures' }), done: [], failed: [] };
  }
  if (outputDir) {
    const outStat = await fsp.stat(outputDir).catch(() => null);
    if (outStat && !outStat.isDirectory()) {
      return { ok: false, error: 'The output folder is a file, not a folder. Choose another folder.', done: [], failed: [] };
    }
  }

  const done = [];
  const failed = [];

  for (let i = 0; i < paths.length; i += 1) {
    if (stopped(run?.signal)) return { ok: false, cancelled: true, error: CANCELLED, done, failed };
    const file = paths[i];
    run?.report(i / paths.length, `${path.basename(file)} (${i + 1} of ${paths.length})`);
    const canRead = await fsp.access(file).then(() => true).catch(() => false);
    if (!canRead) {
      failed.push({ path: file, error: 'That picture does not exist or cannot be read.' });
      continue;
    }
    try {
      const head = Buffer.alloc(16);
      const handle = await fsp.open(file, 'r');
      try {
        await handle.read(head, 0, 16, 0);
      } finally {
        await handle.close();
      }
      const sniffed = sniffImage(file, head);
      const info = inspect(file);
      const isHeic = sniffed === 'heic' || info.format === 'heic';
      let sourceFile = file;
      let decodedTemp = null;
      let pipeline;
      try {
        if (isHeic) {
          // sharp reads the HEIC container but has no HEVC decoder; decode the
          // pixels to a temporary PNG with the bundled libheif helper first.
          decodedTemp = tempFile('png');
          await require('../core/images-extra').decodeHeicToPng(file, decodedTemp);
          sourceFile = decodedTemp;
        }
        pipeline = sharp(sourceFile, { failOn: 'none' }).rotate();
        await pipeline.metadata();
      } catch (err) {
        if (decodedTemp) await fsp.rm(decodedTemp, { force: true }).catch(() => {});
        const reason = isHeic
          ? err && err.message && /HEIC/i.test(err.message)
            ? err.message
            : `Could not open "${safeName(file)}"; it may be damaged or in an unsupported picture format. Try another copy.`
          : /unsupported image format/i.test(String(err.message || ''))
            ? `Could not open "${safeName(file)}"; the picture is damaged or is not a real image file. Try another copy.`
            : toolError(err, { action: 'open', file, next: 'try another copy or choose another format.', tool: 'pictures' });
        failed.push({ path: file, error: reason });
        continue;
      }

      const meta = await sharp(sourceFile, { failOn: 'none' }).metadata();
      const sourceFormat = isHeic ? 'heic' : (meta.format || info.format || 'png').toLowerCase();
      const outFormat = format || (sourceFormat === 'heic' ? 'png' : ['png', 'jpg', 'webp', 'avif', 'tiff'].includes(sourceFormat) ? sourceFormat : 'png');

      // sharp drops EXIF, GPS and the rest unless it is asked to keep them, so
      // leaving the pipeline alone is what strips the metadata.
      if (!stripMeta) pipeline = pipeline.withMetadata();
      if (mode === 'percent') pipeline = pipeline.resize({ width: Math.max(1, Math.round(meta.width * (percent / 100))) });
      else if (mode === 'px' && (width || height)) pipeline = pipeline.resize({ width: width || undefined, height: height || undefined, fit: 'inside', withoutEnlargement: false });

      if (watermark) {
        const staged = await pipeline.clone().png().toBuffer({ resolveWithObject: true });
        const svg = watermarkSvg(watermark.text, staged.info.width, staged.info.height, watermark.corner, watermark.size, watermark.opacity);
        pipeline = sharp(staged.data).composite([{ input: svg, gravity: 'northwest' }]);
      }

      let buffer;
      try {
        buffer =
          outFormat === 'heic'
            ? await encodeHeicWithTarget(pipeline, quality, targetKB ? targetKB * 1024 : 0)
            : await encodeWithTarget(pipeline, outFormat, quality, targetKB ? targetKB * 1024 : 0);
      } finally {
        if (decodedTemp) await fsp.rm(decodedTemp, { force: true }).catch(() => {});
      }

      const dir = outputDir || path.dirname(file);
      await fsp.mkdir(dir, { recursive: true });
      const { name } = splitName(file);
      const suffix = payload?.suffix === false ? '' : '-edited';
      const ext = outFormat === 'jpg' ? 'jpg' : outFormat;
      const target = uniquePath(path.join(dir, `${name}${suffix}.${ext}`));
      await fsp.writeFile(target, buffer);

      const before = (await fsp.stat(file).catch(() => ({ size: 0 }))).size;
      done.push({
        input: file,
        output: target,
        before,
        after: buffer.length,
        width: mode === 'none' ? meta.width : null,
        format: outFormat,
      });
    } catch (err) {
      failed.push({ path: file, error: plainFileError(err, { action: 'save', file, next: 'try another folder or another copy of the picture.' }) });
    }
  }

  run?.report(1, 'Done');
  return {
    ok: done.length > 0,
    done,
    failed,
    error: done.length ? null : failed[0]?.error || 'No picture could be written.',
    before: done.reduce((sum, d) => sum + d.before, 0),
    after: done.reduce((sum, d) => sum + d.after, 0),
    cancelled: false,
  };
}

// ---------------------------------------------------------------------------
// 3. many files -> one PDF or a folder of images
// ---------------------------------------------------------------------------

/**
 * Bundle many files at once.
 *
 * PDF mode copies PDF pages directly and converts every other supported file
 * to a PDF page with the normal engine chain, so pictures, text and documents
 * can be mixed in one output. Images mode writes one picture per page/file.
 */
async function makeBundle(payload, run, ctx = {}) {
  const paths = (Array.isArray(payload?.paths) ? payload.paths : []).filter(Boolean);
  const mode = payload?.mode === 'images' ? 'images' : 'pdf';
  if (!paths.length) return { ok: false, error: 'Add at least one file first.' };

  const failed = [];
  if (mode === 'pdf') {
    const output = String(payload?.output || '');
    if (!output) return { ok: false, error: 'Choose where to save the PDF.' };
    const { PDFDocument } = require('pdf-lib');
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'omnicast-bundle-'));
    try {
      const out = await PDFDocument.create();
      let pages = 0;
      let used = 0;
      for (let i = 0; i < paths.length; i += 1) {
        if (stopped(run?.signal)) return { ok: false, cancelled: true, error: CANCELLED, failed };
        const file = paths[i];
        run?.report(i / paths.length, `${path.basename(file)} (${i + 1} of ${paths.length})`);
        const info = inspect(file);
        const canPdf = info.format === 'pdf' || (info.targets || []).some((t) => t.ext === 'pdf');
        if (!canPdf) {
          failed.push({ path: file, error: `${path.basename(file)} cannot become a PDF.` });
          continue;
        }
        try {
          let pdfPath = file;
          if (info.format !== 'pdf') {
            const res = await convertJob(
              {
                inputPath: file,
                targetFormat: 'pdf',
                outputDir: tmp,
                conflictPolicy: 'overwrite',
                options: {
                  pageSize: payload?.pageSize || 'a4',
                  margin: payload?.margin ?? 18,
                  landscape: Boolean(payload?.landscape),
                  pdfCompression: payload?.pdfCompression || 'high',
                  keepMetadata: Boolean(payload?.keepMetadata),
                  encoding: payload?.encoding || 'utf8',
                  lineEnding: payload?.lineEnding || 'lf',
                },
              },
              { host: ctx.host, signal: run?.signal, onProgress: () => {} }
            );
            pdfPath = res.primary;
          }
          const loaded = await loadPdf(pdfPath);
          const copied = await out.copyPages(loaded.doc, loaded.doc.getPageIndices());
          for (const page of copied) out.addPage(page);
          pages += copied.length;
          used += 1;
        } catch (err) {
          failed.push({ path: file, error: plainFileError(err, { action: 'make a PDF page from', file, next: 'try another copy or another format.' }) });
        }
      }
      if (!pages) {
        return { ok: false, error: failed[0]?.error || 'No file could be turned into a PDF page.', failed };
      }
      out.setProducer('Omnicast');
      out.setTitle(path.basename(output, '.pdf'));
      try {
        await savePdf(out, output);
      } catch (err) {
        return { ok: false, error: plainFileError(err, { action: 'save', file: output, next: 'choose another save folder or try again.' }), failed };
      }
      run?.report(1, 'Done');
      return { ok: true, output, pages, inputs: used, failed, mode };
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
  }

  // images mode: every page/file becomes one picture in the chosen folder.
  const outputDir = String(payload?.outputDir || '');
  if (!outputDir) return { ok: false, error: 'Choose an output folder.' };
  const format = payload?.format === 'jpg' ? 'jpg' : 'png';
  const outStat = await fsp.stat(outputDir).catch(() => null);
  if (outStat && !outStat.isDirectory()) return { ok: false, error: 'The output folder is a file, not a folder. Choose another folder.' };
  try {
    await fsp.mkdir(outputDir, { recursive: true });
  } catch (err) {
    return { ok: false, error: plainFileError(err, { action: 'create', file: outputDir, next: 'choose another output folder.', tool: 'bundle' }) };
  }
  const done = [];
  for (let i = 0; i < paths.length; i += 1) {
    if (stopped(run?.signal)) return { ok: false, cancelled: true, error: CANCELLED, done, failed };
    const file = paths[i];
    run?.report(i / paths.length, `${path.basename(file)} (${i + 1} of ${paths.length})`);
    const info = inspect(file);
    if (!info.format || !(info.targets || []).some((t) => t.ext === format)) {
      failed.push({ path: file, error: `${path.basename(file)} cannot become ${format.toUpperCase()} images.` });
      continue;
    }
    try {
      const res = await convertJob(
        {
          inputPath: file,
          targetFormat: format,
          outputDir,
          conflictPolicy: 'rename',
          options: {
            quality: payload?.quality ?? 90,
            keepMetadata: Boolean(payload?.keepMetadata),
            pdfCompression: payload?.pdfCompression || 'high',
            firstPageOnly: false,
          },
        },
        { host: ctx.host, signal: run?.signal, onProgress: () => {} }
      );
      for (const outPath of res.outputs || []) done.push({ input: file, output: outPath });
    } catch (err) {
      failed.push({ path: file, error: plainFileError(err, { action: 'make images from', file, next: 'try another copy or choose another format.' }) });
    }
  }
  run?.report(1, 'Done');
  return {
    ok: done.length > 0,
    done,
    failed,
    outputDir,
    format,
    outputs: done.map((d) => d.output),
    error: done.length ? null : failed[0]?.error || 'No picture could be written.',
    mode,
  };
}

// ---------------------------------------------------------------------------
// 4. documents -> text
// ---------------------------------------------------------------------------

/** Turn a batch of documents into plain text with the normal text engines. */
async function documentsToText(payload, run, ctx = {}) {
  const paths = (Array.isArray(payload?.paths) ? payload.paths : []).filter(Boolean);
  if (!paths.length) return { ok: false, error: 'Add at least one document first.' };
  const outputDir = String(payload?.outputDir || '');
  if (!outputDir) return { ok: false, error: 'Choose an output folder.' };
  const target = payload?.format === 'md' ? 'md' : 'txt';
  try {
    await fsp.mkdir(outputDir, { recursive: true });
  } catch (err) {
    return { ok: false, error: plainFileError(err, { action: 'create', file: outputDir, next: 'choose another output folder.' }) };
  }
  const done = [];
  const failed = [];

  for (let i = 0; i < paths.length; i += 1) {
    if (stopped(run?.signal)) return { ok: false, cancelled: true, error: CANCELLED, done, failed };
    const file = paths[i];
    run?.report(i / paths.length, `${path.basename(file)} (${i + 1} of ${paths.length})`);
    const info = inspect(file);
    if (!info.format || !(info.targets || []).some((t) => t.ext === target)) {
      failed.push({ path: file, error: `${path.basename(file)} has no readable text this tool can extract.` });
      continue;
    }
    try {
      const res = await convertJob(
        {
          inputPath: file,
          targetFormat: target,
          outputDir,
          conflictPolicy: payload?.conflictPolicy || 'rename',
          options: {
            encoding: payload?.encoding || 'utf8',
            lineEnding: payload?.lineEnding || 'lf',
          },
        },
        { host: ctx.host, signal: run?.signal, onProgress: () => {} }
      );
      done.push({ input: file, output: res.primary, outputs: res.outputs || [] });
    } catch (err) {
      failed.push({ path: file, error: plainFileError(err, { action: 'read text from', file, next: 'try another copy or save it as a different format first.' }) });
    }
  }
  run?.report(1, 'Done');
  return {
    ok: done.length > 0,
    done,
    failed,
    outputDir,
    format: target,
    error: done.length ? null : failed[0]?.error || 'No document could be read as text.',
  };
}

module.exports = {
  beginRun,
  cancelRun,
  parseRanges,
  pdfInfo,
  pdfMerge,
  pdfExtract,
  pdfSplit,
  pdfRotate,
  pdfDeletePages,
  pdfCompress,
  imageBatch,
  makeBundle,
  documentsToText,
  humanBytes,
};
