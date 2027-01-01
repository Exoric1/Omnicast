'use strict';

const fs = require('fs');
const path = require('path');
const { canon, categoryOf, meta } = require('./formats');

/**
 * Format detection.
 *
 * Extensions lie. A `report.pdf` is very often a JPEG. So we look at the actual
 * leading bytes first (magic numbers) and only fall back to the extension when
 * the bytes are inconclusive (plain text, CSV, and friends have no signature).
 */

// Enough of the head to see the entry names of an Office/OpenDocument zip.
const HEAD = 65536;

function startsWith(buf, bytes) {
  if (buf.length < bytes.length) return false;
  for (let i = 0; i < bytes.length; i += 1) if (buf[i] !== bytes[i]) return false;
  return true;
}

function ascii(buf, offset, len) {
  return buf.toString('latin1', offset, offset + len);
}

function containsAscii(buf, needle) {
  return buf.includes(Buffer.from(needle, 'latin1'));
}

/** Zip local-file / end-of-central-directory headers. */
function isZipContainer(buf) {
  if (!buf || buf.length < 4) return false;
  return (
    startsWith(buf, [0x50, 0x4b, 0x03, 0x04]) ||
    startsWith(buf, [0x50, 0x4b, 0x05, 0x06]) ||
    startsWith(buf, [0x50, 0x4b, 0x07, 0x08])
  );
}

/** 188-byte MPEG-TS packets, each beginning with the sync byte 0x47. */
function isTransportStream(buf) {
  if (buf.length < 188 * 3) return false;
  return [0, 188, 376].every((offset) => buf[offset] === 0x47);
}

// ISO-BMFF brands that mean a HEIF file with HEVC pictures (HEIC).
const HEIC_BRANDS = ['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs'];

/** The ftyp box's major brand and every compatible brand, lower-cased. */
function ftypBrands(buf, major) {
  const brands = new Set([String(major || '').trim().toLowerCase()]);
  try {
    let size = buf.readUInt32BE(0);
    if (!size || size > 4096) size = Math.min(buf.length, 64);
    for (let i = 16; i + 4 <= size && i + 4 <= buf.length; i += 4) {
      brands.add(ascii(buf, i, 4).trim().toLowerCase());
    }
  } catch {
    /* short header: the major brand is all there is */
  }
  return brands;
}

/** Returns a canonical format key or null. Bytes only. */
function sniffBytes(buf) {
  if (!buf || buf.length < 4) return null;

  // --- images ---
  if (startsWith(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png';
  if (startsWith(buf, [0xff, 0xd8, 0xff])) return 'jpg';
  if (startsWith(buf, [0x47, 0x49, 0x46, 0x38])) return 'gif';
  if (startsWith(buf, [0x42, 0x4d])) return 'bmp';
  // DirectDraw Surface: the 'DDS ' magic, then a 124-byte header.
  if (ascii(buf, 0, 4) === 'DDS ') return 'dds';
  if (startsWith(buf, [0x49, 0x49, 0x2a, 0x00]) || startsWith(buf, [0x4d, 0x4d, 0x00, 0x2a])) return 'tiff';
  if (startsWith(buf, [0x00, 0x00, 0x01, 0x00]) || startsWith(buf, [0x00, 0x00, 0x02, 0x00])) return 'ico';
  if (ascii(buf, 0, 4) === 'icns') return 'icns';
  if (ascii(buf, 0, 4) === 'RIFF' && ascii(buf, 8, 4) === 'WEBP') return 'webp';
  if (startsWith(buf, [0xff, 0x4f, 0xff, 0x51])) return 'jpg'; // JPEG 2000-ish, treat as jpg
  // High dynamic range rasters: OpenEXR's magic and Radiance's ASCII signature.
  if (startsWith(buf, [0x76, 0x2f, 0x31, 0x01])) return 'exr';
  if (ascii(buf, 0, 10) === '#?RADIANCE' || ascii(buf, 0, 6) === '#?RGBE') return 'hdr';

  // --- ISO base media (mp4/mov/m4a/3gp/avif/heic) ---
  // Every one of these is the same container with a different brand, so the
  // brand is what decides. Getting this wrong calls a 3GP file an MP4.
  if (ascii(buf, 4, 4) === 'ftyp') {
    const brand = ascii(buf, 8, 4).trim();
    const brands = ftypBrands(buf, brand);
    if (brands.has('avif') || brands.has('avis')) return 'avif';
    if (HEIC_BRANDS.some((b) => brands.has(b))) return 'heic';
    if (brand === 'mif1' || brand === 'msf1') return null;
    if (brand.startsWith('M4A') || brand === 'M4B') return 'm4a';
    if (brand.startsWith('M4V')) return 'm4v';
    if (brand === 'qt') return 'mov';
    if (brand.startsWith('3gp') || brand.startsWith('3gs') || brand.startsWith('3ge')) return '3gp';
    if (brand.startsWith('3g2')) return '3g2';
    if (brand.toLowerCase() === 'f4v' || brand.toLowerCase() === 'f4a') return 'f4v';
    return 'mp4';
  }

  // --- audio ---
  if (ascii(buf, 0, 4) === 'RIFF' && ascii(buf, 8, 4) === 'WAVE') return 'wav';
  if (ascii(buf, 0, 4) === 'fLaC') return 'flac';
  // Ogg carries audio (Vorbis/Opus) as well as video (Theora/VP8) — the codec
  // name sits right after the first page header.
  if (ascii(buf, 0, 4) === 'OggS') {
    // Speex and Vorbis share the Ogg page, so the codec name in the first page
    // is what tells them apart. Theora inside means it is a video file.
    if (containsAscii(buf.slice(0, 512), 'Speex')) return 'spx';
    return containsAscii(buf.slice(0, 512), 'theora') || containsAscii(buf.slice(0, 512), 'video') ? 'ogv' : 'ogg';
  }
  if (ascii(buf, 0, 3) === 'ID3') return 'mp3';
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) {
    // MPEG audio (and its AAC cousin) share the 11-bit sync word. The layer
    // bits say which codec it really is: no layer means ADTS AAC, layer II is
    // an .mp2, layer III is an .mp3. Reading these as "anything not layer I is
    // mp3" labels an AAC or an MP2 output with the wrong name.
    const layer = (buf[1] >> 1) & 0x03;
    if (layer === 0) return 'aac'; // ADTS
    if (layer === 2) return 'mp2';
    return 'mp3';
  }
  if (ascii(buf, 0, 4) === 'FORM' && ascii(buf, 8, 4).startsWith('AI')) return 'aiff';
  if (ascii(buf, 0, 8) === '#!AMR\n\x00\x00') return 'amr';
  if (ascii(buf, 0, 4) === 'wvpk') return 'wv';
  if (ascii(buf, 0, 4) === 'TTA1') return 'tta';
  if (ascii(buf, 0, 4) === 'caff') return 'caf';
  // DSD in a .dsf chunk file. (".dff" is DSDIFF, which nothing bundled reads.)
  if (ascii(buf, 0, 4) === 'DSD ') return 'dsf';

  // --- video ---
  if (startsWith(buf, [0x1a, 0x45, 0xdf, 0xa3])) {
    return containsAscii(buf.slice(0, 64), 'webm') ? 'webm' : 'mkv';
  }
  if (ascii(buf, 0, 4) === 'RIFF' && ascii(buf, 8, 4) === 'AVI ') return 'avi';
  if (startsWith(buf, [0x46, 0x4c, 0x56, 0x01])) return 'flv';
  if (startsWith(buf, [0x30, 0x26, 0xb2, 0x75])) return 'wmv';
  // Transport streams (Blu-ray .m2ts, AVCHD, DVR captures, .ts) have no header
  // at all — just 188-byte packets that each start with 0x47. Checking several
  // packet starts keeps random binaries from matching.
  if (isTransportStream(buf)) return 'ts';
  if (startsWith(buf, [0x2e, 0x52, 0x4d, 0x46])) return 'rm'; // ".RMF"
  if (startsWith(buf, [0x1f, 0x07, 0x00]) || (ascii(buf, 80, 4) === 'dvsd')) return 'dv';
  if (startsWith(buf, [0x06, 0x0e, 0x2b, 0x34, 0x02, 0x05, 0x01, 0x01])) return 'mxf';
  if (startsWith(buf, [0xb7, 0xd8, 0x00, 0x20, 0x37, 0x49, 0xda, 0x11])) return 'wtv';
  if (ascii(buf, 0, 9) === 'YUV4MPEG2') return 'y4m';
  // IVF carries VP9 or AV1; the four bytes after the header say which.
  if (ascii(buf, 0, 4) === 'DKIF') {
    const fourcc = ascii(buf, 8, 4);
    if (fourcc === 'AV01') return 'av1';
    if (fourcc === 'VP90') return 'vp9';
    return null;
  }

  // --- Kindle / Mobipocket: a Palm Database with a BOOKMOBI type/creator ---
  if (ascii(buf, 60, 8) === 'BOOKMOBI') {
    // The MOBI version says which generation of the format this is: 8 and up
    // is KF8 (AZW3). The extension refines it further in detect().
    let version = 6;
    try {
      const record0 = buf.readUInt32BE(78);
      version = buf.readUInt32BE(record0 + 36);
    } catch {
      /* default to MOBI */
    }
    return version >= 8 ? 'azw3' : 'mobi';
  }

  // --- documents ---
  if (startsWith(buf, [0x25, 0x50, 0x44, 0x46])) return 'pdf';
  if (startsWith(buf, [0x7b, 0x5c, 0x72, 0x74, 0x66])) return 'rtf';
  // Binary property list (bplist00). XML plists are picked up by their <plist>
  // root in the text sniffing below.
  if (ascii(buf, 0, 8) === 'bplist00') return 'plist';

  // --- zip containers ---
  if (startsWith(buf, [0x50, 0x4b, 0x03, 0x04]) || startsWith(buf, [0x50, 0x4b, 0x05, 0x06])) {
    // A map pack keeps its index first, so the marker lands inside the bytes we
    // read even when the extension has been lost.
    if (containsAscii(buf, 'mappack.json')) return 'mappack';
    if (containsAscii(buf, 'word/') || containsAscii(buf, 'wordprocessingml')) return 'docx';
    if (containsAscii(buf, 'xl/') || containsAscii(buf, 'spreadsheetml')) return 'xlsx';
    if (containsAscii(buf, 'ppt/') || containsAscii(buf, 'presentationml')) return 'pptx';
    // OpenDocument stores its mimetype as the first, uncompressed zip entry, so
    // these strings sit right at the front of the file.
    if (containsAscii(buf, 'opendocument.text')) return 'odt';
    if (containsAscii(buf, 'opendocument.spreadsheet')) return 'ods';
    if (containsAscii(buf, 'opendocument.presentation')) return null;
    if (containsAscii(buf, 'META-INF') && containsAscii(buf, 'mimetype')) return 'epub';
    if (containsAscii(buf, 'epub')) return 'epub';
    // A comic archive is a zip of page images and nothing else. The image
    // entries are at the front, so their extensions are inside the head.
    if (/\.(jpe?g|png|gif|webp|bmp|avif)"/i.test(ascii(buf, 0, buf.length))) return 'cbz';
    return null;
  }

  return null;
}

/** Formats whose contents must be binary; plain text under one of these names lies. */
const BINARY_FORMATS = new Set([
  'png', 'jpg', 'webp', 'avif', 'heic', 'jxl', 'gif', 'bmp', 'tiff', 'ico', 'icns', 'dds', 'exr', 'hdr',
  'mp3', 'wav', 'flac', 'ogg', 'opus', 'aac', 'm4a', 'wma', 'aiff', 'amr', 'mp2', 'ac3', 'eac3', 'au', 'm4b', 'wv', 'tta', 'caf', 'spx', 'dsf',
  'mp4', 'webm', 'mkv', 'avi', 'mov', 'wmv', 'flv', 'm4v', 'ogv', 'ts', 'mpg', '3gp', '3g2', 'vob', 'f4v', 'm2ts', 'divx', 'rm', 'asf', 'dv', 'mxf', 'wtv', 'y4m', 'm2v', 'h264', 'hevc', 'av1', 'vp9',
  'pdf', 'docx', 'xlsx', 'pptx', 'odt', 'ods', 'epub', 'mobi', 'azw3', 'azw', 'cbz', 'mappack',
]);

/** True when the bytes are mostly readable text, not a binary container. */
function looksLikeText(buf) {
  if (!buf || !buf.length) return false;
  const sample = buf.subarray(0, 4096);
  if (sample.includes(0)) return false;
  let bad = 0;
  for (const b of sample) {
    if (b === 9 || b === 10 || b === 13) continue;
    if (b < 32 || b === 127) bad += 1;
  }
  return bad / sample.length < 0.05;
}

/** Bytes are inconclusive: guess from the extension. */
function guessFromExtension(filePath) {
  const ext = path.extname(filePath);
  return ext ? canon(ext) : null;
}

/**
 * Detect the real format of a file.
 * @returns {{format: string|null, source: 'magic'|'extension'|'unknown', ext: string}}
 */
function detect(filePath) {
  let buf = Buffer.alloc(0);
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      buf = Buffer.alloc(HEAD);
      const read = fs.readSync(fd, buf, 0, HEAD, 0);
      buf = buf.subarray(0, read);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { format: null, source: 'unknown', ext: path.extname(filePath).slice(1).toLowerCase() };
  }

  const ext = path.extname(filePath).slice(1).toLowerCase();

  // A disc image is a filesystem, not a media file: there is nothing to sniff
  // and nothing any engine here can open.
  if (ext === 'iso') return { format: null, source: 'unknown', ext };

  // A map pack's extension is authoritative. The bytes inside one are either a
  // zip or an opaque binary depending on which tool wrote it, and sniffing them
  // would happily report whatever the pack happens to hold rather than what it
  // is.
  if (ext === 'mappack') {
    return { format: 'mappack', source: isZipContainer(buf) ? 'magic' : 'extension', ext };
  }

  const byMagic = sniffBytes(buf);
  if (byMagic) {
    // Every transport stream looks alike inside; the extension is the only
    // thing that says whether this is a Blu-ray/AVCHD clip or a plain .ts.
    if (byMagic === 'ts' && canon(ext) === 'm2ts') return { format: 'm2ts', source: 'magic', ext };
    // Same story for the Kindle family: one container, three names, and the
    // reader handles them identically.
    if (byMagic === 'mobi' || byMagic === 'azw3') {
      const byExt = guessFromExtension(filePath);
      if (byExt === 'mobi' || byExt === 'azw3' || byExt === 'azw') return { format: byExt, source: 'magic', ext };
    }
    // ASF is one container for .wma, .wmv and .asf (audio or video inside).
    // Nothing in the header distinguishes them cheaply, so the extension does.
    if (byMagic === 'wmv') {
      const byExt = guessFromExtension(filePath);
      if (byExt === 'wma' || byExt === 'asf' || byExt === 'wmv') return { format: byExt, source: 'magic', ext };
    }
    return { format: byMagic, source: 'magic', ext };
  }

  // Textual sniffing: JSON, XML, SVG, VTT, SRT have recognisable openings.
  const text = buf.toString('utf8').replace(/^\uFEFF/, '').trimStart();
  // Subtitles in the dialects that announce themselves in plain text.
  if (/^\[Script Info\]/i.test(text) || /^\[V4\+? Styles\]/i.test(text)) return { format: 'ass', source: 'magic', ext };
  if (/^<sami\b/i.test(text)) return { format: 'smi', source: 'magic', ext };
  if (/^\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?\]/m.test(text.split('\n').slice(0, 3).join('\n'))) {
    return { format: 'lrc', source: 'magic', ext };
  }
  if (/^\d{1,2}:\d{2}:\d{2}\.\d{1,3},\d{1,2}:\d{2}:\d{2}\.\d{1,3}\s*$/m.test(text.split('\n').slice(0, 4).join('\n'))) {
    return { format: 'sbv', source: 'magic', ext };
  }
  // Apple property lists are XML too, so they are checked before the general
  // XML branch. The <plist> root sits after the XML declaration and DOCTYPE.
  if (/<plist\b/i.test(text.slice(0, 2000))) return { format: 'plist', source: 'magic', ext };
  // Flight-sim files that are XML identify themselves by their root element, so
  // a .pln renamed to .txt is still recognised as a flight plan.
  if (text.startsWith('<?xml') || /<(SimBase|FlightPlan|Kneeboard)/i.test(text.slice(0, 600))) {
    if (/<FlightPlan\.FlightPlan|<ATCWaypoint|<WorldPosition/i.test(text)) return { format: 'pln', source: 'magic', ext };
    if (/<SimBase\.Document/i.test(text)) {
      // A saved flight and a flight plan share that wrapper; the extension is
      // the tie-break when the body itself is a saved situation.
      const byExt = canon(ext);
      return { format: byExt === 'flt' || byExt === 'fxml' ? byExt : 'fxml', source: 'magic', ext };
    }
    return { format: /<svg[\s>]/i.test(text.slice(0, 2000)) ? 'svg' : 'xml', source: 'magic', ext };
  }
  // Section-based simulator files: [fltsim.0] and friends are aircraft.cfg
  // entries, while [Main] with Sim= is what a saved flight looks like.
  if (/^\s*\[[^\]\r\n]+\]/m.test(text.slice(0, 400))) {
    if (/\[fltsim\.\d+\]/i.test(text) || /\[(general|contact_points|lights|airplane_geometry)\]/i.test(text)) {
      return { format: 'cfg', source: 'magic', ext };
    }
    if (/\[main\]/i.test(text.slice(0, 400)) && /^\s*(sim|appversion|title|simversion)\s*=/im.test(text.slice(0, 400))) {
      return { format: 'flt', source: 'magic', ext };
    }
  }
  if (text.startsWith('<svg')) return { format: 'svg', source: 'magic', ext };
  if (text.startsWith('WEBVTT')) return { format: 'vtt', source: 'magic', ext };
  // An SRT cue: a counter line, then "00:00:01,000 --> 00:00:03,000". The
  // anchors need the multiline flag, since the file starts with the counter.
  const opening = text.split('\n').slice(0, 5).join('\n');
  if (/^\s*-?\d+\s*$/m.test(opening) && /^\d{1,2}:\d{2}:\d{2},\d{3}\s*-->/m.test(opening)) {
    return { format: 'srt', source: 'magic', ext };
  }
  if (/^[[{"]/.test(text)) {
    try {
      JSON.parse(fs.readFileSync(filePath, 'utf8'));
      // A localisation pack is JSON with a known shape; naming it is what lets
      // the app offer "localisation pack → CSV" instead of a bare .json.
      if (/"LocalisationPackage"|"Language"\s*:\s*"[A-Za-z_-]+"\s*,\s*"Strings"/i.test(text.slice(0, 4000))) {
        return { format: 'locpak', source: 'magic', ext };
      }
      return { format: 'json', source: 'magic', ext };
    } catch {
      /* not json */
    }
  }
  if (/^<(!doctype|html)/i.test(text)) return { format: 'html', source: 'magic', ext };

  const byExt = guessFromExtension(filePath);
  // A text file with a binary extension (.pdf, .png, .docx) is still text.
  // An extension can name a container, but it cannot turn readable words into
  // one; reporting the real type keeps the inspector and the target list honest.
  if (byExt && looksLikeText(buf) && BINARY_FORMATS.has(byExt)) {
    return { format: 'txt', source: 'magic', ext };
  }
  if (byExt) return { format: byExt, source: 'extension', ext };
  // Give up but call it plain text if it is printable.
  if (buf.length && looksLikeText(buf)) return { format: 'txt', source: 'unknown', ext: ext || 'bin' };
  return { format: null, source: 'unknown', ext };
}

/** Convenience: detected format plus its category and label. */
function describe(filePath) {
  const d = detect(filePath);
  const m = d.format ? meta(d.format) : null;
  return {
    ...d,
    category: d.format ? categoryOf(d.format) : null,
    label: m ? m.label : 'Unknown',
  };
}

module.exports = { detect, describe, sniffBytes, guessFromExtension };
