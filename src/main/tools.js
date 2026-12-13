'use strict';

const fsp = require('fs/promises');
const fs = require('fs');
const path = require('path');
const { inspect } = require('../core/convert');
const { describe } = require('../core/detect');
const F = require('../core/formats');
const folder = require('../core/folder');
const { ddsInfo, decodeDds } = require('../core/engines/dds');
const { readTextFile } = require('../core/util');

/**
 * The tools that make Omnicast worth keeping open beside a simulator.
 *
 * None of them is a converter in disguise: the inspector explains a file, the
 * sim scanner reads a package folder, the texture resizer makes livery sizes,
 * and the kneeboard builder assembles one PDF out of whatever the flight needs.
 * They share the app's own detection and image engines, so what they report is
 * exactly what a conversion would do.
 */

const TEXTY = new Set([
  'txt', 'md', 'html', 'json', 'jsonl', 'csv', 'tsv', 'xml', 'yaml', 'toml', 'ini', 'properties',
  'cfg', 'flt', 'fxml', 'pln', 'locpak', 'kneeboard', 'srt', 'vtt', 'ass', 'sbv', 'lrc', 'smi',
]);

const IMAGE_IN = new Set(['png', 'jpg', 'webp', 'avif', 'gif', 'tiff', 'bmp', 'tga', 'dds', 'svg', 'ico']);

function hexHead(buf) {
  return [...buf.subarray(0, 16)].map((b) => b.toString(16).padStart(2, '0')).join(' ');
}

/**
 * Everything worth knowing about one file.
 *
 * The point is to answer "what is this, really?" — the extension is only one of
 * the answers — and "what could it become?" with the real engine chain.
 */
async function inspectFile(filePath) {
  const base = inspect(filePath);
  const detail = describe(filePath);

  let head = '';
  let preview = null;
  let truncatedPreview = false;
  try {
    const handle = await fsp.open(filePath, 'r');
    try {
      const buf = Buffer.alloc(4096);
      const { bytesRead } = await handle.read(buf, 0, 4096, 0);
      head = hexHead(buf.subarray(0, bytesRead));
      if (detail.format && TEXTY.has(detail.format) && bytesRead > 0) {
        const text = (await readTextFile(filePath)).slice(0, 1500);
        preview = text;
        truncatedPreview = (await fsp.stat(filePath)).size > 1500;
      }
    } finally {
      await handle.close();
    }
  } catch (err) {
    return { ...base, head: '', preview: null, error: base.error || err.message };
  }

  let dimensions = null;
  if (detail.format === 'dds') {
    dimensions = await ddsInfo(filePath);
  } else if (detail.format && ['image'].includes(detail.category) && detail.format !== 'svg') {
    try {
      const sharp = require('sharp');
      const meta = await sharp(filePath, { failOn: 'none' }).metadata();
      dimensions = { width: meta.width, height: meta.height, channels: meta.channels };
    } catch {
      /* not readable by libvips: the conversion will say why */
    }
  }

  let plan = null;
  if (detail.format === 'pln') {
    try {
      const sim = require('../core/engines/sim');
      const model = await sim.readModel(filePath, 'pln');
      plan = {
        title: model.title,
        waypoints: (model.waypoints || []).length,
        first: (model.waypoints || []).slice(0, 3).map((w) => w.id).filter(Boolean),
      };
    } catch {
      /* a broken plan is still a file worth describing */
    }
  }

  return {
    ...base,
    head,
    preview,
    truncatedPreview,
    dimensions,
    plan,
    detection: detail.source,
  };
}

/**
 * Read a simulator package folder.
 *
 * A Community folder holds aircraft, liveries, scenery and plans in a tree
 * nobody remembers. This counts what is really in there, pulls the aircraft
 * titles out of aircraft.cfg, and lists the plans, textures and kneeboards so
 * they can be added to the queue with one click.
 */
async function scanSimFolder(dir) {
  const root = String(dir || '').trim();
  if (!root) return { ok: false, error: 'Choose a folder first.' };

  const walked = await folder.walk(root, { limit: 20000 });
  const counts = new Map();
  const aircraft = [];
  const plans = [];
  const savedFlights = [];
  const textures = [];
  const kneeboards = [];
  const unsupported = [];
  let bytes = 0;

  for (const file of walked.files) {
    bytes += file.size;
    const info = inspect(file.path);
    const key = info.format || path.extname(file.path).slice(1).toLowerCase() || 'other';
    const entry = counts.get(key) || { format: key, label: info.formatLabel || 'Other', count: 0, bytes: 0 };
    entry.count += 1;
    entry.bytes += file.size;
    counts.set(key, entry);

    if (info.format === 'cfg' && /^aircraft\.cfg$/i.test(path.basename(file.path))) {
      const titles = await aircraftTitles(file.path);
      aircraft.push({ path: file.path, dir: path.dirname(file.path), entries: titles });
    } else if (info.format === 'pln') {
      plans.push({ path: file.path, name: path.basename(file.path), size: file.size });
    } else if (info.format === 'flt' || info.format === 'fxml') {
      savedFlights.push({ path: file.path, name: path.basename(file.path), size: file.size });
    } else if (info.format === 'dds') {
      textures.push({ path: file.path, name: path.basename(file.path), size: file.size });
    } else if (info.format === 'kneeboard') {
      kneeboards.push({ path: file.path, name: path.basename(file.path), size: file.size });
    } else if (info.unsupported) {
      unsupported.push({ path: file.path, name: path.basename(file.path), reason: info.unsupported });
    }
  }

  const groups = [...counts.values()].sort((a, b) => b.count - a.count);
  return {
    ok: true,
    root,
    total: walked.files.length,
    truncated: walked.truncated,
    bytes,
    groups,
    aircraft,
    plans,
    savedFlights,
    textures,
    kneeboards,
    unsupportedCount: unsupported.length,
    unsupportedSample: unsupported.slice(0, 5),
  };
}

/** The [fltsim.N] blocks of an aircraft.cfg: title, livery, texture folder. */
async function aircraftTitles(filePath) {
  const sim = require('../core/engines/sim');
  let raw;
  try {
    raw = await readTextFile(filePath);
  } catch {
    return [];
  }
  return sim
    .parseSections(raw)
    .filter((s) => /^fltsim\.\d+$/i.test(s.name))
    .map((section) => {
      const get = (key) => section.entries.find(([k]) => k.toLowerCase() === key)?.[1] || '';
      return { title: get('title'), livery: get('texture') || 'texture', id: get('atc_id') };
    })
    .filter((a) => a.title);
}

// ---------------------------------------------------------------------------
// livery texture resizer
// ---------------------------------------------------------------------------

function liveryNameFor(file, size, ext) {
  const base = path.basename(file, path.extname(file));
  return `${base}_${size}.${ext}`;
}

/**
 * Resize textures to one of the sizes a simulator wants, keeping the shape.
 *
 * A 4096 livery that the sim rescales anyway is four times the disk for nothing;
 * a 1024 icon that ends up on a 4K panel is mush. Both are one click here.
 */
async function resizeImages(payload) {
  const paths = Array.isArray(payload?.paths) ? payload.paths : [];
  const size = Math.max(16, Math.min(8192, Number(payload?.size) || 2048));
  const format = ['png', 'jpg', 'webp', 'tiff'].includes(payload?.format) ? payload.format : 'png';
  const outputDir = payload?.outputDir ? String(payload.outputDir) : '';
  const suffix = payload?.suffix === false ? false : true;

  if (!paths.length) return { ok: false, error: 'Add at least one picture first.' };

  const sharp = require('sharp');
  const done = [];
  const failed = [];

  for (const file of paths) {
    const info = inspect(file);
    if (!info.format || !IMAGE_IN.has(info.format)) {
      failed.push({ path: file, error: 'Not a picture this build can read.' });
      continue;
    }
    const dir = outputDir || path.dirname(file);
    try {
      await fsp.mkdir(dir, { recursive: true });
      const name = suffix ? liveryNameFor(file, size, format) : `${path.basename(file, path.extname(file))}.${format}`;
      const target = path.join(dir, name);

      let pipeline;
      if (info.format === 'dds') {
        const decoded = decodeDds(await fsp.readFile(file));
        pipeline = sharp(decoded.data, { raw: { width: decoded.width, height: decoded.height, channels: 4 } });
      } else {
        pipeline = sharp(file, { failOn: 'none' }).rotate();
      }

      pipeline = pipeline.resize({ width: size, height: size, fit: 'inside', withoutEnlargement: false });
      const quality = Math.max(40, Math.min(100, Number(payload?.quality) || 92));
      if (format === 'jpg') pipeline = pipeline.flatten({ background: '#000000' }).jpeg({ quality });
      if (format === 'webp') pipeline = pipeline.webp({ quality });
      if (format === 'tiff') pipeline = pipeline.tiff({ quality });
      if (format === 'png') pipeline = pipeline.png({ compressionLevel: 9 });

      await pipeline.toFile(target);
      done.push({ input: file, output: target });
    } catch (err) {
      failed.push({ path: file, error: err.message });
    }
  }

  return { ok: failed.length === 0, done, failed, size, format };
}

// ---------------------------------------------------------------------------
// kneeboard builder
// ---------------------------------------------------------------------------

const PAGE_SIZES = {
  a4: [595.28, 841.89],
  letter: [612, 792],
  a5: [419.53, 595.28],
};

/** Characters the PDF standard fonts can actually draw. */
function pdfSafe(text) {
  return String(text)
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/[^\x09\x0a\x0d\x20-\x7e\xa0-\xff]/g, '?');
}

function wrapLine(line, columns) {
  const out = [];
  let rest = line.replace(/\t/g, '    ');
  if (!rest) return [''];
  while (rest.length > columns) {
    let cut = rest.lastIndexOf(' ', columns);
    if (cut < columns * 0.5) cut = columns;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^ /, '');
  }
  out.push(rest);
  return out;
}

/**
 * Build one PDF kneeboard out of images, PDFs and text.
 *
 * A kneeboard is the pile of paper a pilot keeps in their lap: the flight plan,
 * the airport plates, the checklist. In a simulator that pile is a folder of
 * mixed files, so this turns it into one document in page order.
 */
async function buildKneeboard(payload) {
  const paths = (Array.isArray(payload?.paths) ? payload.paths : []).filter(Boolean);
  const output = String(payload?.output || '').trim();
  const title = String(payload?.title || 'Omnicast kneeboard').slice(0, 120);
  const sizeKey = PAGE_SIZES[payload?.pageSize] ? payload.pageSize : 'a4';

  if (!paths.length) return { ok: false, error: 'Add at least one file for the kneeboard.' };
  if (!output) return { ok: false, error: 'Choose where to save the PDF.' };

  const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');
  const sharp = require('sharp');

  const doc = await PDFDocument.create();
  doc.setTitle(title);
  doc.setProducer('Omnicast');
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const mono = await doc.embedFont(StandardFonts.Courier);
  const [pw, ph] = PAGE_SIZES[sizeKey];
  const margin = 42;
  let pages = 0;

  // A title page, so a kneeboard is identifiable in a folder of kneeboards.
  const cover = doc.addPage([pw, ph]);
  cover.drawText(pdfSafe(title), { x: margin, y: ph - margin - 24, size: 22, font });
  cover.drawText(pdfSafe(`Built ${new Date().toISOString().slice(0, 10)} · ${paths.length} item${paths.length === 1 ? '' : 's'}`), {
    x: margin,
    y: ph - margin - 52,
    size: 11,
    font,
    color: rgb(0.35, 0.38, 0.45),
  });
  pages += 1;

  for (const file of paths) {
    const info = inspect(file);
    try {
      if (info.format === 'pdf') {
        const source = await PDFDocument.load(await fsp.readFile(file), { ignoreEncryption: true });
        const copied = await doc.copyPages(source, source.getPageIndices());
        for (const page of copied) {
          doc.addPage(page);
          pages += 1;
        }
        continue;
      }

      if (info.format && info.category === 'image' && info.format !== 'svg') {
        let buffer;
        if (info.format === 'dds') {
          const decoded = decodeDds(await fsp.readFile(file));
          buffer = await sharp(decoded.data, { raw: { width: decoded.width, height: decoded.height, channels: 4 } })
            .png()
            .toBuffer();
        } else {
          buffer = await sharp(file, { failOn: 'none' }).rotate().png().toBuffer();
        }
        const image = await doc.embedPng(buffer);
        const scale = Math.min((pw - margin * 2) / image.width, (ph - margin * 2) / image.height, 1);
        const page = doc.addPage([pw, ph]);
        page.drawImage(image, {
          x: (pw - image.width * scale) / 2,
          y: (ph - image.height * scale) / 2,
          width: image.width * scale,
          height: image.height * scale,
        });
        page.drawText(pdfSafe(path.basename(file)), { x: margin, y: 22, size: 9, font, color: rgb(0.4, 0.42, 0.48) });
        pages += 1;
        continue;
      }

      // Anything readable becomes reference text: a flight plan, a checklist, a
      // cfg file. This is the part that makes a kneeboard out of a sim folder.
      const raw = TEXTY.has(info.format) || !info.format ? await readTextFile(file) : `${info.formatLabel}: ${info.unsupported || 'binary'}`;
      const lines = raw.replace(/\r\n?/g, '\n').split('\n').flatMap((line) => wrapLine(line, 92));
      let page = doc.addPage([pw, ph]);
      let y = ph - margin;
      page.drawText(pdfSafe(path.basename(file)), { x: margin, y, size: 11, font, color: rgb(0.2, 0.24, 0.32) });
      y -= 22;
      pages += 1;

      for (const line of lines) {
        if (y < margin + 10) {
          page = doc.addPage([pw, ph]);
          y = ph - margin;
          pages += 1;
        }
        page.drawText(pdfSafe(line), { x: margin, y, size: 9, font: mono });
        y -= 12;
      }
    } catch (err) {
      return { ok: false, error: `${path.basename(file)} could not be added: ${err.message}` };
    }
  }

  await fsp.mkdir(path.dirname(output), { recursive: true });
  await fsp.writeFile(output, await doc.save());
  return { ok: true, output, pages, items: paths.length };
}

// ---------------------------------------------------------------------------
// recent files
// ---------------------------------------------------------------------------

const RECENT_LIMIT = 8;

/** Add paths to the recent list, newest first, without duplicates. */
function mergeRecent(list, entries) {
  const clean = (Array.isArray(list) ? list : []).filter((e) => e && e.path);
  const byPath = new Map(clean.map((e) => [e.path, e]));
  for (const entry of entries) {
    if (!entry || !entry.path) continue;
    byPath.set(entry.path, { ...byPath.get(entry.path), ...entry, at: Date.now() });
  }
  return [...byPath.values()]
    .sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0))
    .slice(0, RECENT_LIMIT);
}

function existsNow(p) {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  inspectFile,
  scanSimFolder,
  resizeImages,
  buildKneeboard,
  mergeRecent,
  existsNow,
  aircraftTitles,
  TEXTY,
  IMAGE_IN,
};
