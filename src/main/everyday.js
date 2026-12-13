'use strict';

/**
 * Everyday tools: rename, duplicates, PDFs, pictures, archives, checksums.
 *
 * These are the jobs people do on their own computer between conversions. They
 * have nothing to do with flight simulation, and they share one shape: a scan
 * that reports progress, an action that can be cancelled, and a plain sentence
 * when something cannot be done.
 */

const fsp = require('fs/promises');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { inspect } = require('../core/convert');

// ---------------------------------------------------------------------------
// runs: progress and cancel
// ---------------------------------------------------------------------------

const runs = new Map();
let sequence = 0;

/**
 * One piece of long work, addressable from the window so it can be cancelled.
 *
 * The renderer makes the id and passes it in, so it can cancel before the first
 * answer comes back.
 */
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

async function walkFiles(root, { subfolders = true, signal = null, limit = 50000 } = {}) {
  const out = [];
  const stack = [String(root)];
  while (stack.length) {
    if (stopped(signal)) break;
    const dir = stack.pop();
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (stopped(signal)) break;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (subfolders) stack.push(full);
      } else if (entry.isFile()) {
        out.push(full);
        if (out.length >= limit) return out;
      }
    }
  }
  return out;
}

async function fileSize(p) {
  try {
    return (await fsp.stat(p)).size;
  } catch {
    return 0;
  }
}

function journalPath(dir) {
  const base = dir || (() => {
    try {
      return require('electron').app.getPath('userData');
    } catch {
      return os.tmpdir();
    }
  })();
  return path.join(base, 'rename-journal.json');
}

async function readJournal(dir) {
  try {
    const raw = await fsp.readFile(journalPath(dir), 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function writeJournal(dir, entries) {
  const file = journalPath(dir);
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, `${JSON.stringify(entries.slice(-20), null, 2)}\n`, 'utf8');
}

// ---------------------------------------------------------------------------
// 1. batch rename
// ---------------------------------------------------------------------------

const DATE = (ms) => {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

function changeCase(text, mode) {
  if (mode === 'lower') return text.toLowerCase();
  if (mode === 'upper') return text.toUpperCase();
  if (mode === 'title') {
    return text
      .toLowerCase()
      .replace(/(^|[\s_.-])([a-z])/g, (_m, sep, ch) => sep + ch.toUpperCase());
  }
  return text;
}

/**
 * Build one new name from the rules.
 *
 * Tokens in the pattern: `{name}`, `{ext}`, `{n}`, `{date}`, `{original}`.
 * A file seed keeps the number stable when the list order changes.
 */
function buildName(original, rules, index, mtime) {
  const { name, ext } = splitName(original);
  const r = rules || {};
  const digits = Math.max(0, Math.min(8, Number(r.padding) || 0));
  const start = Number(r.start) || 1;
  const number = String(start + index).padStart(digits || 1, '0');
  const pattern = String(r.pattern || '{name}');

  let base = pattern
    .replace(/\{name\}/g, name)
    .replace(/\{original\}/g, path.basename(original))
    .replace(/\{ext\}/g, ext.replace(/^\./, ''))
    .replace(/\{n\}/g, number)
    .replace(/\{date\}/g, DATE(mtime || Date.now()));

  if (r.find) {
    const find = String(r.find);
    const replace = String(r.replace ?? '');
    base = r.useRegex ? base.replace(new RegExp(find, 'g'), replace) : base.split(find).join(replace);
  }

  if (r.prefix) base = `${r.prefix}${base}`;
  if (r.suffix) base = `${base}${r.suffix}`;

  // The extension is kept unless the pattern named one itself.
  const keepExtension = r.keepExtension !== false;
  const outExt = keepExtension ? ext : '';
  const stem = changeCase(base.replace(/[\\/:*?"<>|]/g, '_').trim(), r.caseMode);
  return `${stem || name}${outExt}`;
}

/**
 * Work out every new name before anything moves.
 *
 * A name that is already taken by another file is marked and skipped, so this
 * can never overwrite a file that was not part of the job.
 */
async function renamePreview(payload) {
  const rules = payload?.rules || {};
  const paths = (Array.isArray(payload?.paths) ? payload.paths : []).filter(Boolean);
  const source = payload?.dir
    ? await walkFiles(payload.dir, { subfolders: Boolean(payload.subfolders) })
    : paths;
  if (!source.length) return { ok: false, error: 'Add files or choose a folder first.' };

  const files = [];
  for (const file of source) {
    try {
      const stat = await fsp.stat(file);
      if (stat.isFile()) files.push({ path: file, mtime: stat.mtimeMs, size: stat.size });
    } catch {
      /* gone since it was added */
    }
  }
  if (!files.length) return { ok: false, error: 'That list holds no files.' };
  if (files.length > 2000) return { ok: false, error: 'That is more than 2000 files. Narrow it down first.' };

  files.sort((a, b) => a.path.localeCompare(b.path));
  const inJob = new Set(files.map((f) => f.path.toLowerCase()));
  const rows = [];
  const planned = new Map();

  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    const dir = path.dirname(file.path);
    const newName = buildName(file.path, rules, i, file.mtime);
    const target = path.join(dir, newName);
    const key = target.toLowerCase();
    let reason = '';

    if (target === file.path) reason = 'Unchanged';
    else if (planned.has(key)) reason = `Two files would get the same name (${path.basename(target)})`;
    else if (fs.existsSync(target) && !inJob.has(key)) reason = `A file called ${path.basename(target)} is already there`;
    else if (fs.existsSync(target) && inJob.has(key) && !files.some((f) => f.path.toLowerCase() === key)) {
      reason = `A file called ${path.basename(target)} is already there`;
    }

    if (!reason) planned.set(key, file.path);
    rows.push({
      from: file.path,
      to: reason ? file.path : target,
      name: reason ? path.basename(file.path) : newName,
      size: file.size,
      ok: !reason,
      reason,
    });
  }

  return {
    ok: true,
    rows,
    changed: rows.filter((r) => r.ok).length,
    blocked: rows.filter((r) => !r.ok && r.reason !== 'Unchanged').length,
  };
}

/**
 * Apply the names, keeping a journal so one click can put them back.
 *
 * Every target is checked again at this moment, not only in the preview: a file
 * can appear in the folder while the table is on screen.
 */
async function renameApply(payload) {
  const rows = (Array.isArray(payload?.rows) ? payload.rows : []).filter((r) => r && r.ok && r.from && r.to);
  if (!rows.length) return { ok: false, error: 'There is nothing to rename.' };

  const applied = [];
  const skipped = [];
  for (const row of rows) {
    if (row.from === row.to) continue;
    try {
      if (!fs.existsSync(row.from)) {
        skipped.push({ path: row.from, reason: 'The file is no longer there' });
        continue;
      }
      if (fs.existsSync(row.to)) {
        skipped.push({ path: row.from, reason: `A file called ${path.basename(row.to)} already exists` });
        continue;
      }
      await fsp.rename(row.from, row.to);
      applied.push({ from: row.from, to: row.to, at: Date.now() });
    } catch (err) {
      skipped.push({ path: row.from, reason: err.message });
    }
  }

  if (applied.length) {
    const journal = await readJournal(payload.journalDir);
    journal.push(applied);
    await writeJournal(payload.journalDir, journal);
  }

  return { ok: applied.length > 0, renamed: applied.length, skipped, error: applied.length ? null : skipped[0]?.reason || 'Nothing was renamed.' };
}

/** Put the last batch of names back, newest first so chains reverse cleanly. */
async function renameUndo(payload) {
  const journal = await readJournal(payload?.journalDir);
  const last = journal[journal.length - 1];
  if (!last || !last.length) return { ok: false, error: 'There is no rename to undo.' };

  const reverted = [];
  const skipped = [];
  for (const entry of [...last].reverse()) {
    try {
      if (!fs.existsSync(entry.to)) {
        skipped.push({ path: entry.to, reason: 'The renamed file is gone' });
        continue;
      }
      if (fs.existsSync(entry.from)) {
        skipped.push({ path: entry.to, reason: `A file called ${path.basename(entry.from)} is in the way` });
        continue;
      }
      await fsp.rename(entry.to, entry.from);
      reverted.push(entry);
    } catch (err) {
      skipped.push({ path: entry.to, reason: err.message });
    }
  }

  journal.pop();
  await writeJournal(payload?.journalDir, journal);
  return { ok: reverted.length > 0, reverted: reverted.length, skipped, error: reverted.length ? null : skipped[0]?.reason || 'Nothing was put back.' };
}

// ---------------------------------------------------------------------------
// 2. duplicate finder
// ---------------------------------------------------------------------------

async function hashFile(file, algorithm = 'sha256', bytes = 0) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash(algorithm);
    const stream = fs.createReadStream(file, bytes ? { start: 0, end: bytes - 1 } : undefined);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * Find files that are identical by content.
 *
 * Cheap work comes first: group by size, then hash the first 64 KB, then the
 * whole file. A folder of 20,000 photos is read once per file, not once per pair.
 */
async function findDuplicates(payload, run) {
  const dir = String(payload?.dir || '').trim();
  if (!dir) return { ok: false, error: 'Choose a folder to scan.' };
  const subfolders = payload?.subfolders !== false;

  const walk = await walkFiles(dir, { subfolders, signal: run?.signal });
  if (!walk.length) return { ok: false, error: 'That folder holds no files.' };

  const bySize = new Map();
  for (const file of walk) {
    if (stopped(run?.signal)) return { ok: false, cancelled: true, error: CANCELLED };
    const size = await fileSize(file);
    if (!size) continue;
    if (!bySize.has(size)) bySize.set(size, []);
    bySize.get(size).push(file);
  }

  const candidates = [...bySize.entries()].filter(([, list]) => list.length > 1);
  const total = candidates.reduce((sum, [, list]) => sum + list.length, 0);
  let done = 0;

  const groups = [];
  for (const [size, list] of candidates) {
    if (stopped(run?.signal)) return { ok: false, cancelled: true, error: CANCELLED };
    run?.report(total ? done / total : 0, `Comparing ${list.length} files of ${humanBytes(size)}…`);

    // A quick look at the start tells most different files apart in one read.
    const byHead = new Map();
    for (const file of list) {
      if (stopped(run?.signal)) return { ok: false, cancelled: true, error: CANCELLED };
      let head = '';
      try {
        head = await hashFile(file, 'sha256', Math.min(65536, size));
      } catch {
        done += 1;
        continue;
      }
      if (!byHead.has(head)) byHead.set(head, []);
      byHead.get(head).push(file);
      done += 1;
    }

    for (const sameHead of byHead.values()) {
      if (sameHead.length < 2) continue;
      const byFull = new Map();
      for (const file of sameHead) {
        if (stopped(run?.signal)) return { ok: false, cancelled: true, error: CANCELLED };
        let digest = '';
        try {
          digest = await hashFile(file);
        } catch {
          continue;
        }
        if (!byFull.has(digest)) byFull.set(digest, []);
        byFull.get(digest).push(file);
      }
      for (const [hash, same] of byFull.entries()) {
        if (same.length < 2) continue;
        const files = [];
        for (const file of same) {
          const stat = await fsp.stat(file).catch(() => null);
          files.push({
            path: file,
            name: path.basename(file),
            dir: path.dirname(file),
            rel: path.relative(dir, file),
            mtime: stat ? stat.mtimeMs : 0,
          });
        }
        files.sort((a, b) => a.path.localeCompare(b.path));
        groups.push({
          hash,
          size,
          count: files.length,
          wasted: size * (files.length - 1),
          keep: files[0].path,
          files,
        });
      }
    }
  }

  groups.sort((a, b) => b.wasted - a.wasted);
  run?.report(1, 'Done');
  return {
    ok: true,
    root: dir,
    scanned: walk.length,
    compared: total,
    groups,
    groupCount: groups.length,
    duplicateCount: groups.reduce((sum, g) => sum + (g.count - 1), 0),
    wasted: groups.reduce((sum, g) => sum + g.wasted, 0),
    cancelled: false,
  };
}

/** Delete what was chosen, after the window has confirmed it with the list. */
async function deleteDuplicates(payload) {
  const groups = Array.isArray(payload?.groups) ? payload.groups : [];
  const deleted = [];
  const failed = [];
  let freed = 0;

  for (const group of groups) {
    for (const file of group.remove || []) {
      try {
        const size = await fileSize(file);
        await fsp.unlink(file);
        deleted.push(file);
        freed += size;
      } catch (err) {
        failed.push({ path: file, error: err.message });
      }
    }
  }
  return { ok: failed.length === 0 && deleted.length > 0, deleted, failed, freed, error: deleted.length ? null : failed[0]?.error || 'Nothing was deleted.' };
}

// ---------------------------------------------------------------------------
// 3. PDF toolbox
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
    return { ok: false, error: `That PDF could not be opened: ${err.message}` };
  }
}

async function loadPdf(file) {
  const { PDFDocument } = require('pdf-lib');
  const bytes = await fsp.readFile(file);
  return { doc: await PDFDocument.load(bytes, { ignoreEncryption: true }), bytes };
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
    return { ok: false, error: `The PDFs could not be merged: ${err.message}` };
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
    return { ok: false, error: `The pages could not be copied: ${err.message}` };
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
    return { ok: false, error: `The PDF could not be split: ${err.message}` };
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
    return { ok: false, error: `The pages could not be rotated: ${err.message}` };
  }
}

/**
 * Shrink a PDF by rebuilding it.
 *
 * Copying the pages into a fresh document drops unused objects, the authoring
 * history and the metadata most files carry, and object streams compress the
 * structure. The pictures inside are left at their own quality, because
 * re-encoding them would change what the document looks like.
 */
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
    };
  } catch (err) {
    return { ok: false, error: `The PDF could not be compressed: ${err.message}` };
  }
}

// ---------------------------------------------------------------------------
// 4. picture toolkit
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
  if (format === 'heic') return pipeline.heif({ compression: 'hevc', quality });
  return pipeline.png({ compressionLevel: 9 });
}

/**
 * Resize, compress, strip and stamp a batch of pictures.
 *
 * Every file is handled on its own so one broken picture cannot stop the batch,
 * and each result carries the size before and after.
 */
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
  const sharp = require('sharp');

  const done = [];
  const failed = [];

  for (let i = 0; i < paths.length; i += 1) {
    if (stopped(run?.signal)) return { ok: false, cancelled: true, error: CANCELLED, done, failed };
    const file = paths[i];
    run?.report(i / paths.length, `${path.basename(file)} (${i + 1} of ${paths.length})`);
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
      let pipeline;
      try {
        pipeline = sharp(file, { failOn: 'none' }).rotate();
        await pipeline.metadata();
      } catch (err) {
        const reason = sniffed === 'heic' ? 'This build has no HEIC decoder (its HEVC codec is not included). Save it as PNG or JPEG first.' : `That picture could not be opened: ${err.message.split('\n')[0]}`;
        failed.push({ path: file, error: reason });
        continue;
      }

      const meta = await sharp(file, { failOn: 'none' }).metadata();
      const sourceFormat = (meta.format || info.format || 'png').toLowerCase();
      const outFormat = format || (sourceFormat === 'heic' ? 'png' : ['png', 'jpg', 'webp', 'avif', 'tiff'].includes(sourceFormat) ? sourceFormat : 'png');

      // sharp drops EXIF, GPS and the rest unless it is asked to keep them, so
      // leaving the pipeline alone is what strips the metadata.
      if (!stripMeta) pipeline = pipeline.withMetadata();
      if (mode === 'percent') pipeline = pipeline.resize({ width: Math.max(1, Math.round(meta.width * (percent / 100))) });
      else if (mode === 'px' && (width || height)) pipeline = pipeline.resize({ width: width || undefined, height: height || undefined, fit: 'inside', withoutEnlargement: false });

      if (watermark) {
        // Stage the resized picture as PNG so the text can be placed at the real
        // size, then stamp it and carry on with the chosen format.
        const staged = await pipeline.clone().png().toBuffer({ resolveWithObject: true });
        const svg = watermarkSvg(watermark.text, staged.info.width, staged.info.height, watermark.corner, watermark.size, watermark.opacity);
        pipeline = sharp(staged.data).composite([{ input: svg, gravity: 'northwest' }]);
      }

      const buffer = await encodeWithTarget(pipeline, outFormat, quality, targetKB ? targetKB * 1024 : 0).catch((err) => {
        if (outFormat === 'heic') throw new Error('This build has no HEIC encoder (its HEVC codec is not included). Choose PNG, JPEG, WebP or AVIF.');
        throw err;
      });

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
      failed.push({ path: file, error: err.message.split('\n')[0] });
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
// 5. archives
// ---------------------------------------------------------------------------

const ARCHIVE_KINDS = [
  { ext: '.zip', kind: 'zip' },
  { ext: '.tar.gz', kind: 'tar' },
  { ext: '.tgz', kind: 'tar' },
  { ext: '.tar', kind: 'tar' },
  { ext: '.7z', kind: '7z' },
];

function archiveKind(file) {
  const lower = String(file).toLowerCase();
  const hit = ARCHIVE_KINDS.find((k) => lower.endsWith(k.ext));
  return hit ? hit.kind : '';
}

/** Where a 7-Zip binary might be, if this computer has one. */
function findSevenZip() {
  const candidates = [
    process.env.OMNICAST_SEVENZIP,
    '7z',
    '7za',
    '7zz',
    '/usr/local/bin/7z',
    '/opt/homebrew/bin/7z',
    '/usr/bin/7z',
    'C:\\Program Files\\7-Zip\\7z.exe',
    'C:\\Program Files (x86)\\7-Zip\\7z.exe',
    'C:\\Program Files\\NanaZip\\NanaZip.exe',
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (candidate.includes(path.sep) || candidate.includes('/')) {
      if (fs.existsSync(candidate)) return candidate;
      continue;
    }
    for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
      const full = path.join(dir, process.platform === 'win32' ? `${candidate}.exe` : candidate);
      if (fs.existsSync(full)) return full;
    }
  }
  return '';
}

async function archiveInspect(payload) {
  const paths = (Array.isArray(payload?.paths) ? payload.paths : []).filter(Boolean);
  if (!paths.length) return { ok: false, error: 'Add files or a folder first.' };
  let files = 0;
  let bytes = 0;
  const roots = [];
  for (const entry of paths) {
    let stat;
    try {
      stat = await fsp.stat(entry);
    } catch {
      continue;
    }
    if (stat.isDirectory()) {
      const inside = await walkFiles(entry, { subfolders: true });
      for (const file of inside) {
        files += 1;
        bytes += await fileSize(file);
      }
      roots.push({ path: entry, name: path.basename(entry), folder: true, count: inside.length });
    } else {
      files += 1;
      bytes += stat.size;
      roots.push({ path: entry, name: path.basename(entry), folder: false, count: 1 });
    }
  }
  if (!files) return { ok: false, error: 'Nothing to pack: those entries are empty.' };
  return { ok: true, files, bytes, roots, canPassword: Boolean(findSevenZip()), sevenZip: Boolean(findSevenZip()) };
}

/** One zip, growing in a temporary file so a big folder does not sit in memory. */
async function archiveCreate(payload, run) {
  const paths = (Array.isArray(payload?.paths) ? payload.paths : []).filter(Boolean);
  const output = String(payload?.output || '');
  const password = String(payload?.password || '');
  if (!paths.length) return { ok: false, error: 'Add files or a folder first.' };
  if (!output) return { ok: false, error: 'Choose where to save the archive.' };

  if (password) {
    const sevenZip = findSevenZip();
    if (!sevenZip) {
      return {
        ok: false,
        error: 'A password needs 7-Zip, and this computer does not have it. Make the zip without a password, or install 7-Zip and try again.',
      };
    }
    return sevenZipRun(['a', '-tzip', '-mem=AES256', `-p${password}`, output, ...paths], run, output);
  }

  const JSZip = require('jszip');
  const zip = new JSZip();
  let done = 0;
  let total = 0;
  for (const entry of paths) {
    const stat = await fsp.stat(entry).catch(() => null);
    if (!stat) continue;
    total += stat.isDirectory() ? 1 : 1;
    done += 1;
    run?.report(total ? done / total : 0, path.basename(entry));
    if (stat.isDirectory()) {
      const inside = await walkFiles(entry, { subfolders: true });
      const base = path.dirname(entry);
      for (let i = 0; i < inside.length; i += 1) {
        if (stopped(run?.signal)) return { ok: false, cancelled: true, error: CANCELLED };
        const file = inside[i];
        const rel = path.relative(base, file).split(path.sep).join('/');
        zip.file(rel, await fsp.readFile(file));
        run?.report((done - 1 + i / inside.length) / paths.length, path.basename(file));
      }
    } else {
      zip.file(path.basename(entry), await fsp.readFile(entry));
    }
  }

  const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } });
  await fsp.mkdir(path.dirname(output), { recursive: true });
  await fsp.writeFile(output, buffer);
  run?.report(1, 'Done');
  return { ok: true, output, size: buffer.length, files: Object.keys(zip.files).filter((k) => !zip.files[k].dir).length, encrypted: false };
}

async function sevenZipRun(args, run, output) {
  const binary = findSevenZip();
  if (!binary) return { ok: false, error: '7-Zip is needed for this file, and it is not on this computer.' };
  return new Promise((resolve) => {
    const child = require('child_process').spawn(binary, args, { windowsHide: true });
    let errorText = '';
    child.stderr.on('data', (d) => {
      errorText += d.toString();
    });
    child.stdout.on('data', (d) => {
      const line = d.toString().trim().split('\n').pop();
      if (line) run?.report(0.5, line.slice(0, 120));
    });
    const stop = () => {
      try {
        child.kill();
      } catch {
        /* already gone */
      }
    };
    if (run?.signal) run.signal.addEventListener('abort', stop, { once: true });
    child.on('error', (err) => resolve({ ok: false, error: `7-Zip could not start: ${err.message}` }));
    child.on('close', (code) => {
      run?.signal?.removeEventListener('abort', stop);
      if (stopped(run?.signal)) return resolve({ ok: false, cancelled: true, error: CANCELLED });
      if (code !== 0) {
        // The password must never reach a message the window shows.
        const clean = errorText.replace(/-p\S+/g, '').trim().split('\n')[0] || `exit code ${code}`;
        return resolve({ ok: false, error: `7-Zip failed: ${clean}` });
      }
      const size = output ? fs.existsSync(output) ? fs.statSync(output).size : 0 : 0;
      resolve({ ok: true, output, size });
    });
  });
}

async function archiveList(payload) {
  const file = String(payload?.path || '');
  if (!file) return { ok: false, error: 'Choose an archive first.' };
  const kind = archiveKind(file);
  if (!kind) return { ok: false, error: 'That is not a zip, tar, tar.gz or 7z file.' };
  try {
    if (kind === 'zip') {
      const JSZip = require('jszip');
      const zip = await JSZip.loadAsync(await fsp.readFile(file));
      const entries = Object.values(zip.files).filter((f) => !f.dir).map((f) => ({ name: f.name }));
      const size = (await fsp.stat(file)).size;
      return { ok: true, kind, count: entries.length, entries: entries.slice(0, 200), size, total: entries.length };
    }
    if (kind === 'tar') {
      const tar = require('tar');
      const entries = [];
      await tar.t({
        file,
        onentry: (entry) => {
          if (entry.type === 'File') entries.push({ name: entry.path });
        },
      });
      const size = (await fsp.stat(file)).size;
      return { ok: true, kind, count: entries.length, entries: entries.slice(0, 200), size, total: entries.length };
    }
    const binary = findSevenZip();
    if (!binary) return { ok: false, error: 'A .7z archive needs 7-Zip, and this computer does not have it.' };
    return { ok: true, kind, count: null, entries: [], size: (await fsp.stat(file)).size, note: '7z contents are listed while extracting.' };
  } catch (err) {
    return { ok: false, error: `That archive could not be read: ${err.message}` };
  }
}

/**
 * Extract to a scratch folder, then move what is wanted into place.
 *
 * Doing it in that order means the same rule holds for every format: an
 * existing file is left alone unless the user said to replace it, and the count
 * of what was skipped is real.
 */
async function archiveExtract(payload, run) {
  const file = String(payload?.path || '');
  const dir = String(payload?.outputDir || '');
  const overwrite = Boolean(payload?.overwrite);
  if (!file || !dir) return { ok: false, error: 'Choose an archive and a folder to extract into.' };
  const kind = archiveKind(file);
  if (!kind) return { ok: false, error: 'That is not a zip, tar, tar.gz or 7z file.' };

  const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'omnicast-unpack-'));
  try {
    run?.report(0.1, 'Unpacking…');
    if (kind === 'zip') {
      const JSZip = require('jszip');
      const zip = await JSZip.loadAsync(await fsp.readFile(file));
      const names = Object.keys(zip.files);
      for (let i = 0; i < names.length; i += 1) {
        if (stopped(run?.signal)) return { ok: false, cancelled: true, error: CANCELLED };
        const entry = zip.files[names[i]];
        if (entry.dir) continue;
        const target = path.join(scratch, entry.name);
        if (!target.startsWith(scratch)) continue;
        await fsp.mkdir(path.dirname(target), { recursive: true });
        await fsp.writeFile(target, await entry.async('nodebuffer'));
        run?.report(0.1 + (i / names.length) * 0.7, entry.name);
      }
    } else if (kind === 'tar') {
      const tar = require('tar');
      await tar.x({ file, cwd: scratch });
    } else {
      const result = await sevenZipRun(['x', '-y', `-o${scratch}`, file], run);
      if (!result.ok) return { ok: false, error: result.error, cancelled: result.cancelled };
    }

    if (stopped(run?.signal)) return { ok: false, cancelled: true, error: CANCELLED };
    run?.report(0.85, 'Moving into place…');

    const inside = await walkFiles(scratch, { subfolders: true });
    const written = [];
    const skipped = [];
    for (const source of inside) {
      const rel = path.relative(scratch, source);
      const target = path.join(dir, rel);
      if (!overwrite && fs.existsSync(target)) {
        skipped.push(rel);
        continue;
      }
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.copyFile(source, target);
      written.push(rel);
    }
    run?.report(1, 'Done');
    return {
      ok: written.length > 0,
      outputDir: dir,
      written: written.length,
      skipped: skipped.length,
      skippedSample: skipped.slice(0, 8),
      error: written.length ? null : skipped.length ? 'Every file was already there, so nothing was written.' : 'That archive holds no files.',
    };
  } catch (err) {
    return { ok: false, error: `That archive could not be opened: ${err.message}` };
  } finally {
    await fsp.rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 6. checksums
// ---------------------------------------------------------------------------

const ALGORITHMS = ['md5', 'sha1', 'sha256'];

/** MD5, SHA-1 and SHA-256 for one file or many, read as a stream. */
async function checksums(payload, run) {
  const paths = (Array.isArray(payload?.paths) ? payload.paths : []).filter(Boolean);
  if (!paths.length) return { ok: false, error: 'Add a file first.' };
  const wanted = (Array.isArray(payload?.algorithms) ? payload.algorithms : ALGORITHMS).filter((a) => ALGORITHMS.includes(a));
  const list = wanted.length ? wanted : ALGORITHMS;

  const files = [];
  for (let i = 0; i < paths.length; i += 1) {
    if (stopped(run?.signal)) return { ok: false, cancelled: true, error: CANCELLED };
    const file = paths[i];
    run?.report(i / paths.length, `${path.basename(file)} (${i + 1} of ${paths.length})`);
    try {
      const stat = await fsp.stat(file);
      const result = { path: file, name: path.basename(file), size: stat.size };
      for (const algorithm of list) {
        // eslint-disable-next-line no-await-in-loop
        result[algorithm] = await hashFile(file, algorithm);
      }
      files.push(result);
    } catch (err) {
      files.push({ path: file, name: path.basename(file), size: 0, error: `Could not be read: ${err.message}` });
    }
  }
  run?.report(1, 'Done');
  return { ok: files.some((f) => !f.error), files, algorithms: list, error: files.some((f) => !f.error) ? null : files[0]?.error || 'Nothing could be read.' };
}

module.exports = {
  beginRun,
  cancelRun,
  renamePreview,
  renameApply,
  renameUndo,
  buildName,
  findDuplicates,
  deleteDuplicates,
  pdfInfo,
  pdfMerge,
  pdfExtract,
  pdfSplit,
  pdfRotate,
  pdfCompress,
  parseRanges,
  imageBatch,
  archiveInspect,
  archiveCreate,
  archiveList,
  archiveExtract,
  archiveKind,
  findSevenZip,
  checksums,
  walkFiles,
  ALGORITHMS,
};
