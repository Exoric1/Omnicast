'use strict';

/**
 * ExifTool wrapper: read, change and remove metadata for photos, videos and
 * PDFs. The engine is bundled with the app; every failure becomes one plain
 * sentence for the window.
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { command, missingReason } = require('./extras');
const { runProcess } = require('./util');
const log = require('./log');

const PHOTO_EXT = new Set([
  'jpg', 'jpeg', 'jpe', 'png', 'tif', 'tiff', 'webp', 'gif', 'bmp', 'heic', 'heif', 'avif',
  'jxl', 'ico', 'psd', 'raw', 'dng', 'cr2', 'cr3', 'nef', 'arw', 'orf', 'rw2', 'raf',
]);
const VIDEO_EXT = new Set(['mp4', 'm4v', 'mov', 'mkv', 'avi', 'webm', 'wmv', 'flv', '3gp', 'mpg', 'mpeg', 'ts', 'mts']);

function exifCommand() {
  const cmd = command('exiftool');
  if (!cmd) throw new Error(missingReason('exiftool', 'ExifTool'));
  return cmd;
}

function extOf(file) {
  return path.extname(String(file || '')).slice(1).toLowerCase();
}

function baseName(file) {
  return path.basename(String(file || ''));
}

function stemOf(file) {
  const ext = path.extname(file);
  return path.basename(file, ext);
}

/** A plain kind for the window: photo, video or pdf. */
function kindOf(file) {
  const ext = extOf(file);
  if (ext === 'pdf') return 'pdf';
  if (PHOTO_EXT.has(ext)) return 'photo';
  if (VIDEO_EXT.has(ext)) return 'video';
  return null;
}

/** Check that the file exists and is a kind ExifTool can edit here. */
function requireSupported(file) {
  const target = String(file || '').trim();
  if (!target) throw new Error('Choose a photo, video or PDF first.');
  let stat;
  try {
    stat = fs.statSync(target);
  } catch {
    throw new Error(`The file "${baseName(target)}" does not exist.`);
  }
  if (!stat.isFile()) throw new Error(`"${baseName(target)}" is a folder, not a file.`);
  if (!kindOf(target)) {
    throw new Error(`ExifTool can read photos, videos and PDFs; "${baseName(target)}" is another kind of file.`);
  }
  return target;
}

/** A unique path so an existing file is never overwritten by a copy. */
function uniquePath(target) {
  if (!fs.existsSync(target)) return target;
  const ext = path.extname(target);
  const dir = path.dirname(target);
  const name = path.basename(target, ext);
  for (let n = 2; n < 10000; n += 1) {
    const candidate = path.join(dir, `${name} (${n})${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  return path.join(dir, `${name}-${Date.now()}${ext}`);
}

function runExif(cmd, args) {
  return runProcess(cmd.cmd, [...cmd.preArgs, ...args]);
}

/** Turn "2026:05:01 10:20:30" into "2026-05-01 10:20:30". */
function friendlyDate(value) {
  if (typeof value !== 'string') return '';
  const m = /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(value);
  if (!m) return '';
  if (Number(m[1]) < 1900) return '';
  return `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6]}`;
}

/** Turn a date typed in the window into the ExifTool form. */
function exifDate(value) {
  const text = String(value || '').trim();
  const m = /^(\d{4})[-:](\d{2})[-:](\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(text);
  if (!m) return null;
  const hh = m[4] || '00';
  const mm = m[5] || '00';
  const ss = m[6] || '00';
  return `${m[1]}:${m[2]}:${m[3]} ${hh}:${mm}:${ss}`;
}

function firstValue(raw, suffixes) {
  for (const key of Object.keys(raw)) {
    const tag = key.includes(':') ? key.slice(key.indexOf(':') + 1) : key;
    if (!suffixes.includes(tag)) continue;
    const v = raw[key];
    if (v === undefined || v === null || v === '' || v === '0') continue;
    if (Array.isArray(v)) {
      const parts = v.map((x) => String(x)).filter(Boolean);
      if (parts.length) return parts.join(', ');
    } else if (typeof v === 'object') {
      continue;
    } else {
      return String(v);
    }
  }
  return '';
}

function readable(value) {
  if (value === undefined || value === null) return '';
  if (Array.isArray(value)) return value.map((v) => readable(v)).filter(Boolean).join(', ');
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return '';
    }
  }
  const text = String(value).trim();
  if (!text) return '';
  if (/^[\x00-\x08\x0e-\x1f]+$/.test(text) || text.length > 240) return text.length > 240 ? `${text.slice(0, 237)}…` : '';
  return text.length > 240 ? `${text.slice(0, 237)}…` : text;
}

/** The groups shown in the window, each limited to useful, readable tags. */
const SHOW_GROUPS = [
  {
    label: 'Camera',
    tags: ['Make', 'Model', 'CameraModelName', 'LensModel', 'LensMake', 'LensInfo', 'SerialNumber', 'BodySerialNumber', 'LensSerialNumber'],
  },
  {
    label: 'Dates',
    tags: ['DateTimeOriginal', 'CreateDate', 'ModifyDate', 'DateCreated', 'Date', 'MediaCreateDate', 'TrackCreateDate'],
  },
  {
    label: 'Picture',
    tags: ['ImageWidth', 'ImageHeight', 'ImageSize', 'Megapixels', 'Orientation', 'ColorSpace', 'ISO', 'FNumber', 'ExposureTime', 'FocalLength', 'Flash', 'WhiteBalance'],
  },
  {
    label: 'Location',
    tags: ['GPSLatitude', 'GPSLongitude', 'GPSLatitudeRef', 'GPSLongitudeRef', 'GPSPosition', 'GPSAltitude', 'GPSDateTime'],
  },
  {
    label: 'Titles and people',
    tags: ['Title', 'Author', 'Creator', 'Artist', 'Description', 'ImageDescription', 'Keywords', 'Subject', 'Copyright', 'By-line', 'Headline'],
  },
  {
    label: 'Video',
    tags: ['Duration', 'VideoFrameRate', 'FrameRate', 'VideoCodec', 'AudioCodec', 'AudioChannels', 'AvgBitrate', 'CompressorName', 'HandlerDescription', 'VideoFrameCount'],
  },
  {
    label: 'File and software',
    tags: ['FileType', 'MIMEType', 'Software', 'Producer', 'CreatorTool', 'PageCount', 'PDFVersion', 'Linearized', 'TaggedPDF', 'EncodingProcess'],
  },
];

const IGNORE_TAGS = new Set(['SourceFile', 'ExifToolVersion', 'FileName', 'Directory', 'FilePermissions', 'FileTypeExtension', 'FileSize', 'CurrentIPTCDigest', 'Megapixels']);

/**
 * Read the metadata of a photo, video or PDF.
 *
 * @param {string} filePath
 * @returns {Promise<{ok: true, file: string, name: string, kind: string, fields: object, summary: string[], groups: Array}>}
 */
async function readMetadata(filePath) {
  const target = requireSupported(filePath);
  const cmd = exifCommand();
  let stdout;
  try {
    const res = await runExif(cmd, ['-json', '-G1', '-n', '-struct', target]);
    stdout = res.stdout;
  } catch (err) {
    log.warn('exif_read_failed', { error: (err && err.message) || String(err) });
    throw new Error(`Could not read the metadata of "${baseName(target)}"; check that it is a normal photo, video or PDF and try again.`);
  }
  let raw = {};
  try {
    const parsed = JSON.parse(stdout);
    raw = (Array.isArray(parsed) && parsed[0]) || {};
  } catch {
    throw new Error(`Could not read the metadata of "${baseName(target)}"; the file may be damaged.`);
  }

  const latRaw = firstValue(raw, ['GPSLatitude']);
  const latRef = firstValue(raw, ['GPSLatitudeRef']);
  const lonRaw = firstValue(raw, ['GPSLongitude']);
  const lonRef = firstValue(raw, ['GPSLongitudeRef']);
  let latitude = latRaw === '' ? null : Number(latRaw);
  let longitude = lonRaw === '' ? null : Number(lonRaw);
  if (Number.isFinite(latitude) && latitude !== null && /^S/i.test(latRef)) latitude = -Math.abs(latitude);
  if (Number.isFinite(longitude) && longitude !== null && /^W/i.test(lonRef)) longitude = -Math.abs(longitude);
  if (!Number.isFinite(latitude)) latitude = null;
  if (!Number.isFinite(longitude)) longitude = null;

  const rawTitle = firstValue(raw, ['Title']);
  const rawAuthor = firstValue(raw, ['Creator', 'Artist', 'Author', 'By-line']);
  const rawDescription = firstValue(raw, ['Description', 'ImageDescription', 'Caption-Abstract', 'Comment', 'UserComment']);
  const rawKeywords = firstValue(raw, ['Keywords', 'Subject', 'Keyword']);
  const rawDate = firstValue(raw, ['DateTimeOriginal', 'CreateDate', 'DateCreated', 'MediaCreateDate', 'CreationDate']);

  const fields = {
    title: rawTitle,
    author: rawAuthor,
    description: rawDescription,
    keywords: rawKeywords,
    dateTaken: friendlyDate(rawDate),
    latitude,
    longitude,
  };

  const groups = [];
  for (const def of SHOW_GROUPS) {
    const items = [];
    for (const key of Object.keys(raw)) {
      const tag = key.includes(':') ? key.slice(key.indexOf(':') + 1) : key;
      if (IGNORE_TAGS.has(tag) || !def.tags.includes(tag)) continue;
      let value = readable(raw[key]);
      if (!value) continue;
      if (tag === 'GPSLatitude' || tag === 'GPSLongitude') {
        const n = Number(raw[key]);
        value = Number.isFinite(n) ? `${Math.abs(n).toFixed(6)}°` : value;
      }
      items.push({ tag, value });
    }
    if (items.length) groups.push({ label: def.label, items });
  }

  const summary = [];
  const type = firstValue(raw, ['FileType']);
  summary.push(type ? `${kindOf(target)} file (${type})` : `${kindOf(target)} file`);
  const sizeText = firstValue(raw, ['ImageSize']);
  if (sizeText) summary.push(sizeText.replace(' ', ' × ') + ' pixels');
  const make = firstValue(raw, ['Make']);
  const model = firstValue(raw, ['Model']);
  if (make || model) summary.push(`${make} ${model}`.trim());
  const date = friendlyDate(rawDate);
  if (date) summary.push(`Taken or written on ${date}`);
  if (latitude !== null && longitude !== null) summary.push(`${latitude.toFixed(5)}, ${longitude.toFixed(5)}`);
  const pageCount = firstValue(raw, ['PageCount']);
  if (pageCount) summary.push(`${pageCount} page${Number(pageCount) === 1 ? '' : 's'}`);

  return {
    ok: true,
    file: target,
    name: baseName(target),
    kind: kindOf(target),
    fileType: type,
    fields,
    summary,
    groups,
  };
}

/**
 * Write the editable fields the caller sends. Unknown or empty values are left
 * as they are, so a single field can be changed without touching the rest.
 */
async function saveMetadata(payload) {
  const target = requireSupported(payload && payload.path);
  const fields = (payload && payload.fields) || {};
  const cmd = exifCommand();
  const args = ['-overwrite_original', '-charset', 'filename=UTF8'];
  let changes = 0;

  const textField = (value) => {
    if (value === undefined) return null;
    return String(value == null ? '' : value).trim();
  };

  const title = textField(fields.title);
  if (title !== null) {
    args.push(`-Title=${title}`);
    changes += 1;
  }
  const author = textField(fields.author);
  if (author !== null) {
    args.push(`-Artist=${author}`, `-Author=${author}`);
    changes += 1;
  }
  const description = textField(fields.description);
  if (description !== null) {
    args.push(`-Description=${description}`);
    changes += 1;
  }
  const keywords = textField(fields.keywords);
  if (keywords !== null) {
    args.push(`-Keywords=${keywords}`, `-Subject=${keywords}`);
    changes += 1;
  }
  const dateField = textField(fields.dateTaken);
  if (dateField !== null) {
    if (dateField === '') {
      args.push('-AllDates=');
      changes += 1;
    } else {
      const formatted = exifDate(dateField);
      if (!formatted) throw new Error('Type the date like 2026-05-01 10:20:30, or leave it empty.');
      args.push(`-AllDates=${formatted}`);
      changes += 1;
    }
  }
  if (fields.latitude !== undefined || fields.longitude !== undefined) {
    const lat = fields.latitude === '' || fields.latitude === null ? null : Number(fields.latitude);
    const lon = fields.longitude === '' || fields.longitude === null ? null : Number(fields.longitude);
    if (lat !== null && (!Number.isFinite(lat) || lat < -90 || lat > 90)) {
      throw new Error('Type a latitude between -90 and 90, or leave it empty.');
    }
    if (lon !== null && (!Number.isFinite(lon) || lon < -180 || lon > 180)) {
      throw new Error('Type a longitude between -180 and 180, or leave it empty.');
    }
    if (lat !== null) {
      args.push(`-GPSLatitude=${Math.abs(lat).toFixed(6)}`, `-GPSLatitudeRef=${lat < 0 ? 'S' : 'N'}`);
      changes += 1;
    }
    if (lon !== null) {
      args.push(`-GPSLongitude=${Math.abs(lon).toFixed(6)}`, `-GPSLongitudeRef=${lon < 0 ? 'W' : 'E'}`);
      changes += 1;
    }
  }

  if (!changes) throw new Error('Change at least one field before saving.');

  try {
    await runExif(cmd, [...args, target]);
  } catch (err) {
    log.warn('exif_write_failed', { error: (err && err.message) || String(err) });
    throw new Error(`Could not save the metadata of "${baseName(target)}"; close any program using the file, then try again.`);
  }
  return { ok: true, path: target };
}

/**
 * Write a copy with all metadata removed. The original file is left alone.
 * QuickTime dates live in several places, so the video ones are cleared too.
 */
async function stripMetadata(payload) {
  const target = requireSupported(payload && payload.path);
  const cmd = exifCommand();
  const outDir = String((payload && payload.outputDir) || '').trim() || path.dirname(target);
  try {
    await fsp.mkdir(outDir, { recursive: true });
  } catch {
    throw new Error(`Could not use that output folder for "${baseName(target)}"; choose another folder.`);
  }
  const output = uniquePath(path.join(outDir, `${stemOf(target)}-clean${path.extname(target)}`));
  const args = [
    '-all=',
    '-QuickTime:CreateDate=',
    '-QuickTime:ModifyDate=',
    '-QuickTime:TrackCreateDate=',
    '-QuickTime:TrackModifyDate=',
    '-QuickTime:MediaCreateDate=',
    '-QuickTime:MediaModifyDate=',
    '-o',
    output,
    target,
  ];
  try {
    await runExif(cmd, args);
  } catch (err) {
    await fsp.rm(output, { force: true }).catch(() => {});
    log.warn('exif_strip_failed', { error: (err && err.message) || String(err) });
    throw new Error(`Could not remove the metadata from "${baseName(target)}"; close any program using the file, then try again.`);
  }
  let bytes = 0;
  try {
    bytes = fs.statSync(output).size;
  } catch {
    bytes = 0;
  }
  if (!bytes) {
    await fsp.rm(output, { force: true }).catch(() => {});
    throw new Error(`Could not remove the metadata from "${baseName(target)}"; no clean copy was written.`);
  }
  const note =
    kindOf(target) === 'pdf'
      ? 'PDF metadata edits can be reversed by some tools; share the copy, not the original.'
      : 'The original file was not changed.';
  return { ok: true, output, bytes, note };
}

module.exports = { readMetadata, saveMetadata, stripMetadata, kindOf };
