'use strict';

const { toolError } = require('./plain-error');

/**
 * The real file scan behind the inspector and the file tab.
 *
 * Extensions lie, so this reads the file itself: the format signature, the
 * container structure, embedded metadata (writer, dates, dimensions, pages,
 * length), whether it carries text or layers, and whether it holds macros,
 * scripts, embedded programs or links. Every answer says where it came from.
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const zlib = require('zlib');
const { execFile } = require('child_process');
const { pathToFileURL } = require('url');
const { promisify } = require('util');

const F = require('./formats');
const { describe, sniffBytes } = require('./detect');
const { inspect } = require('./convert');
const { readTextFile } = require('./util');
const { ffprobePath, unpacked } = require('./bins');

const execFileAsync = promisify(execFile);

function humanBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = n;
  let i = -1;
  do {
    value /= 1024;
    i += 1;
  } while (value >= 1024 && i < units.length - 1);
  return `${value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[i]}`;
}

function formatDate(value) {
  if (!value) return '';
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString();
}

function hexHead(buf) {
  return [...buf.subarray(0, 32)].map((b) => b.toString(16).padStart(2, '0')).join(' ');
}

function cleanText(value, max = 240) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

// ---------------------------------------------------------------------------
// metadata helpers
// ---------------------------------------------------------------------------

/** PNG tEXt / iTXt / zTXt chunks, where picture editors record their name. */
function pngTextChunks(buf) {
  const out = {};
  if (!buf || buf.length < 8) return out;
  let offset = 8;
  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString('latin1', offset + 4, offset + 8);
    if (type === 'IEND') break;
    if (offset + 12 + length > buf.length) break;
    if (['tEXt', 'iTXt', 'zTXt'].includes(type) && length > 0) {
      const data = buf.subarray(offset + 8, offset + 8 + length);
      try {
        if (type === 'tEXt') {
          const zero = data.indexOf(0);
          if (zero > 0) out[data.toString('latin1', 0, zero).toLowerCase()] = cleanText(data.toString('latin1', zero + 1));
        } else if (type === 'zTXt') {
          const zero = data.indexOf(0);
          if (zero > 0 && data[zero + 1] === 0) {
            out[data.toString('latin1', 0, zero).toLowerCase()] = cleanText(zlib.inflateSync(data.subarray(zero + 2)).toString('latin1'));
          }
        } else if (type === 'iTXt') {
          const zero = data.indexOf(0);
          if (zero > 0) {
            const rest = data.subarray(zero + 1);
            if (rest.length >= 2) {
              const compressed = rest[0] === 1;
              const langEnd = rest.indexOf(0, 2);
              if (langEnd >= 0) {
                const transEnd = rest.indexOf(0, langEnd + 1);
                if (transEnd >= 0) {
                  let text = rest.subarray(transEnd + 1);
                  if (compressed) text = zlib.inflateSync(text);
                  out[data.toString('latin1', 0, zero).toLowerCase()] = cleanText(text.toString('utf8'));
                }
              }
            }
          }
        }
      } catch {
        /* a broken metadata chunk is not a reason to fail the scan */
      }
    }
    offset += 12 + length;
  }
  return out;
}

/** Read the handful of EXIF fields people care about from a TIFF header. */
function parseExif(exif) {
  const out = {};
  if (!Buffer.isBuffer(exif) || exif.length < 8) return out;
  let buf = exif;
  if (buf.toString('latin1', 0, 6) === 'Exif\0\0') buf = buf.subarray(6);
  if (buf.length < 8) return out;
  const order = buf.toString('latin1', 0, 2);
  if (order !== 'II' && order !== 'MM') return out;
  const le = order === 'II';
  const u16 = (o) => (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
  const u32 = (o) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
  if (u16(2) !== 42) return out;
  const ifd = u32(4);
  if (ifd + 2 > buf.length) return out;
  const count = u16(ifd);
  const tags = { 0x010f: 'make', 0x0110: 'model', 0x0131: 'software', 0x0132: 'dateTime', 0x013b: 'artist', 0x010e: 'description' };
  for (let i = 0; i < count; i += 1) {
    const entry = ifd + 2 + i * 12;
    if (entry + 12 > buf.length) break;
    const tag = u16(entry);
    if (!tags[tag]) continue;
    const type = u16(entry + 2);
    const n = u32(entry + 4);
    if (type !== 2 || !n) continue;
    const at = n <= 4 ? entry + 8 : u32(entry + 8);
    if (at + n > buf.length) continue;
    out[tags[tag]] = cleanText(buf.toString('latin1', at, at + n).replace(/\0+$/, ''));
  }
  if (!out.software && out.make) out.software = [out.make, out.model].filter(Boolean).join(' ');
  return out;
}

/** The ID3 fields that record what encoded an MP3. */
function id3Info(buf) {
  const out = {};
  if (!buf || buf.toString('latin1', 0, 3) !== 'ID3' || buf.length < 10) return out;
  const version = buf[3];
  const tagSize = ((buf[6] & 0x7f) << 21) | ((buf[7] & 0x7f) << 14) | ((buf[8] & 0x7f) << 7) | (buf[9] & 0x7f);
  const end = Math.min(buf.length, 10 + tagSize);
  const frameHeader = version === 4 ? 10 : 10;
  let at = 10;
  while (at + frameHeader <= end) {
    const id = buf.toString('latin1', at, at + 4);
    if (!/^[A-Z0-9]{4}$/.test(id)) break;
    const size = version === 4
      ? ((buf[at + 4] & 0x7f) << 21) | ((buf[at + 5] & 0x7f) << 14) | ((buf[at + 6] & 0x7f) << 7) | (buf[at + 7] & 0x7f)
      : buf.readUInt32BE(at + 4);
    if (size <= 0 || at + frameHeader + size > end) break;
    const body = buf.subarray(at + frameHeader, at + frameHeader + size);
    const decode = () => {
      if (!body.length) return '';
      const encoding = body[0];
      const data = body.subarray(1);
      if (encoding === 1) return cleanText(data.toString('utf16le'));
      if (encoding === 2) return cleanText(data.toString('utf16be'));
      if (encoding === 3) return cleanText(data.toString('utf8'));
      return cleanText(data.toString('latin1'));
    };
    if (['TSSE', 'TENC', 'TXXX', 'COMM'].includes(id)) {
      const text = decode();
      if (id === 'TSSE') out.encoder = text;
      else if (id === 'TENC') out.encodedBy = text;
      else if (id === 'TSSE') out.encoder = text;
      else if (id === 'TXXX' && /software|encoder/i.test(text)) out.encoder = text.replace(/^[^:]*:\s*/, '');
      else if (id === 'COMM' && !out.comment) out.comment = text;
    } else if (id === 'TIT2' && !out.title) out.title = decode();
    else if (id === 'TPE1' && !out.artist) out.artist = decode();
    at += frameHeader + size;
  }
  return out;
}

/** The vendor text of a FLAC Vorbis comment block. */
function flacVendor(buf) {
  if (!buf || buf.toString('latin1', 0, 4) !== 'fLaC') return '';
  let at = 4;
  while (at + 4 <= buf.length) {
    const type = buf[at] & 0x7f;
    const last = Boolean(buf[at] & 0x80);
    const length = (buf[at + 1] << 16) | (buf[at + 2] << 8) | buf[at + 3];
    at += 4;
    if (type === 4 && at + length <= buf.length) {
      const block = buf.subarray(at, at + length);
      if (block.length >= 4) {
        const n = block.readUInt32LE(0);
        if (n > 0 && 4 + n <= block.length) return cleanText(block.toString('utf8', 4, 4 + n));
      }
    }
    if (last) break;
    at += length;
  }
  return '';
}

/** WAV metadata: the `ISFT` software chunk. */
function wavSoftware(buf) {
  if (!buf || buf.toString('latin1', 0, 4) !== 'RIFF') return '';
  let at = 12;
  while (at + 8 <= buf.length) {
    const id = buf.toString('latin1', at, at + 4);
    const size = buf.readUInt32LE(at + 4);
    const data = buf.subarray(at + 8, Math.min(buf.length, at + 8 + size));
    if (id === 'LIST') {
      let p = 0;
      while (p + 8 <= data.length) {
        const sub = data.toString('latin1', p, p + 4);
        const n = data.readUInt32LE(p + 4);
        if (sub === 'ISFT') return cleanText(data.toString('latin1', p + 8, p + 8 + n).replace(/\0+$/, ''));
        p += 8 + n + (n % 2);
      }
    }
    if (id === 'ISFT') return cleanText(data.toString('latin1').replace(/\0+$/, ''));
    at += 8 + size + (size % 2);
  }
  return '';
}

/** Tags ffprobe reads from a media container. */
async function ffprobeInfo(filePath) {
  const bin = ffprobePath();
  if (!bin) return null;
  try {
    const { stdout } = await execFileAsync(
      bin,
      ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', filePath],
      { timeout: 8000, maxBuffer: 4 * 1024 * 1024, windowsHide: true }
    );
    const data = JSON.parse(stdout || '{}');
    const streams = Array.isArray(data.streams) ? data.streams : [];
    const format = data.format || {};
    const tags = {};
    for (const [k, v] of Object.entries(format.tags || {})) tags[String(k).toLowerCase()] = cleanText(v);
    for (const s of streams) {
      for (const [k, v] of Object.entries(s.tags || {})) if (!(String(k).toLowerCase() in tags)) tags[String(k).toLowerCase()] = cleanText(v);
    }
    return {
      duration: Number(format.duration) || 0,
      bitrate: Number(format.bit_rate) || 0,
      formatName: format.format_long_name || format.format_name || '',
      streams: streams.map((s) => ({
        type: s.codec_type || '',
        codec: s.codec_name || '',
        width: Number(s.width) || 0,
        height: Number(s.height) || 0,
        channels: Number(s.channels) || 0,
        sampleRate: Number(s.sample_rate) || 0,
        language: s.tags?.language || '',
      })),
      tags,
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// safety wording
// ---------------------------------------------------------------------------

function buildSafety(findings) {
  const items = [];
  if (findings.macros) items.push('macro' + (findings.macroCount > 1 ? 's' : ''));
  if (findings.scripts) items.push('script' + (findings.scriptCount > 1 ? 's' : ''));
  if (findings.executables) items.push('embedded program' + (findings.executableCount > 1 ? 's' : '') + ' or launch command' + (findings.executableCount > 1 ? 's' : ''));
  if (findings.links) items.push('link' + (findings.linkCount > 1 ? 's' : ''));
  if (!items.length) {
    return {
      level: 'clear',
      findings: [],
      line: 'No macros, scripts, embedded programs or links were found in this file.',
    };
  }
  const dangerous = findings.macros || findings.scripts || findings.executables;
  const list = items.length === 1 ? items[0] : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
  const plain = {
    macros: 'macros that can run code when the file is opened',
    scripts: 'scripts that can run code',
    executables: 'an embedded program or a command that launches one',
    links: 'links to websites or other files',
  };
  const parts = [];
  if (findings.macros) parts.push(plain.macros);
  if (findings.scripts) parts.push(plain.scripts);
  if (findings.executables) parts.push(plain.executables);
  if (findings.links) parts.push(plain.links);
  return {
    level: dangerous ? 'danger' : 'caution',
    findings: items,
    line: dangerous
      ? `This file contains ${list}: ${parts.join('; ')}. Do not open it unless you trust where it came from.`
      : `This file contains ${list}: ${parts.join('; ')}. Links only open if you click them.`,
  };
}

function scanTextSafety(text, format) {
  const findings = { macros: false, scripts: false, executables: false, links: false };
  if (['html', 'svg', 'xml', 'md', 'txt', 'json', 'plist', 'yaml', 'toml', 'ini', 'properties'].includes(format)) {
    if (/<script\b|javascript\s*:|on(?:load|error|click|mouseover)\s*=/i.test(text)) findings.scripts = true;
    if (/<a\s[^>]*href\s*=|https?:\/\/(?!www\.w3\.org)/i.test(text)) findings.links = true;
    if (/\b(?:cmd\.exe|powershell|\.exe|\.dll|\.bat|\.cmd)\b/i.test(text) && /<a\s[^>]*href/i.test(text)) findings.executables = true;
  }
  return findings;
}

// ---------------------------------------------------------------------------
// format-specific scans
// ---------------------------------------------------------------------------

async function scanImage(filePath, base, head) {
  const format = base.format;
  let meta = null;
  if (format === 'dds') {
    try {
      const { ddsInfo } = require('./engines/dds');
      meta = await ddsInfo(filePath);
    } catch {
      /* keep going without it */
    }
  } else if (format !== 'svg') {
    try {
      const sharp = require('sharp');
      meta = await sharp(filePath, { failOn: 'none' }).metadata();
    } catch {
      /* damaged or unsupported picture */
    }
  }

  let width = Number(meta?.width) || 0;
  let height = Number(meta?.height) || 0;
  let pages = Number(meta?.pages) || 0;
  let writer = '';
  let title = '';
  let author = '';
  let description = '';
  let colorSpace = meta?.space || '';
  let hasAlpha = Boolean(meta?.hasAlpha);
  let svgText = '';

  if (format === 'svg') {
    try {
      svgText = await readTextFile(filePath);
    } catch {
      svgText = '';
    }
    const vb = svgText.match(/viewBox\s*=\s*["']([^"']+)["']/i);
    const w = svgText.match(/\bwidth\s*=\s*["']([\d.]+)/i);
    const h = svgText.match(/\bheight\s*=\s*["']([\d.]+)/i);
    if (w) width = Math.round(Number(w[1])) || 0;
    if (h) height = Math.round(Number(h[1])) || 0;
    if ((!width || !height) && vb) {
      const parts = vb[1].trim().split(/[\s,]+/).map(Number);
      if (parts.length >= 4) {
        width = width || Math.round(parts[2]);
        height = height || Math.round(parts[3]);
      }
    }
  }

  if (format === 'png' || meta?.format === 'png') {
    const png = pngTextChunks(await fsp.readFile(filePath).catch(() => Buffer.alloc(0)));
    writer = png.software || png.creator || png.author || '';
    title = png.title || '';
    author = png.author || png.artist || '';
    description = png.description || png.comment || '';
    if (!writer && png.parameters) writer = png.parameters;
  }
  if (meta?.exif) {
    const exif = parseExif(meta.exif);
    if (exif.software) writer = writer || exif.software;
    author = author || exif.artist || '';
    if (!title) title = exif.description || '';
  }
  if (format === 'jpg' && !writer) {
    // A JPEG from a phone often names its software in a plain APP1 string.
    const text = head.toString('latin1');
    const hit = text.match(/(?:Software|Creator|Producer)[^A-Za-z0-9]{1,4}([ -~]{3,60})/i);
    if (hit) writer = cleanText(hit[1]);
  }

  let layers = pages > 1 ? pages : null;
  if (meta?.mipmaps && meta.mipmaps > 1) layers = null; // mip levels are not layers

  const findings = scanTextSafety(format === 'svg' ? svgText.slice(0, 200000) : '', format);
  const safety = buildSafety(findings);

  return {
    width,
    height,
    pages: null,
    durationSeconds: null,
    writer,
    writerSource: writer ? 'embedded file metadata' : '',
    title,
    author,
    description,
    colorSpace,
    hasAlpha,
    hasText: format === 'svg' ? /<text\b/i.test(svgText) : false,
    textNote: format === 'svg' ? (/<text\b/i.test(svgText) ? 'Vector labels are drawn as text.' : 'No text in the drawing.') : 'A picture has no text layer.',
    layers,
    layersNote: layers ? `${layers} frames or pages are stored in one file.` : '',
    findings,
    safety,
    svgText: format === 'svg' ? svgText.slice(0, 1500) : '',
  };
}

async function pdfHasText(filePath, bytes) {
  try {
    const pdfjs = await import(pathToFileURL(unpacked(require.resolve('pdfjs-dist/legacy/build/pdf.mjs'))).href);
    const task = pdfjs.getDocument({
      data: new Uint8Array(bytes),
      useSystemFonts: true,
      isEvalSupported: false,
      disableFontFace: true,
    });
    const doc = await task.promise;
    let chars = 0;
    const total = doc.numPages;
    for (let i = 1; i <= total && i <= 12 && chars < 1; i += 1) {
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      chars += content.items.reduce((n, item) => n + (typeof item.str === 'string' ? item.str.trim().length : 0), 0);
      page.cleanup();
    }
    try {
      await task.destroy();
    } catch {
      /* already gone */
    }
    return { hasText: chars > 0, pagesChecked: Math.min(total, 12) };
  } catch {
    return { hasText: null, pagesChecked: 0 };
  }
}

async function scanPdf(filePath, base) {
  const bytes = await fsp.readFile(filePath);
  const raw = bytes.toString('latin1');
  let pages = 0;
  let title = '';
  let author = '';
  let creator = '';
  let producer = '';
  let created = '';
  let modified = '';
  let encrypted = false;
  let subject = '';
  try {
    const { PDFDocument } = require('pdf-lib');
    const doc = await PDFDocument.load(bytes, { ignoreEncryption: true });
    pages = doc.getPageCount();
    title = cleanText(doc.getTitle() || '');
    author = cleanText(doc.getAuthor() || '');
    creator = cleanText(doc.getCreator() || '');
    producer = cleanText(doc.getProducer() || '');
    subject = cleanText(doc.getSubject() || '');
    created = formatDate(doc.getCreationDate?.());
    modified = formatDate(doc.getModificationDate?.());
    encrypted = Boolean(doc.isEncrypted);
  } catch {
    pages = (raw.match(/\/Type\s*\/Page\b/g) || []).length;
  }

  const textInfo = await pdfHasText(filePath, bytes);
  const ocg = (raw.match(/\/Type\s*\/OCG\b/g) || []).length;
  const layers = /\/OCProperties\b/.test(raw) ? Math.max(1, ocg) : null;

  const scriptHits = (raw.match(/\/JavaScript\b|\/JS(?![A-Za-z])/g) || []).length;
  const launchHits = (raw.match(/\/Launch\b|\/RichMedia\b|\/XFA\b/g) || []).length;
  const embeddedHits = (raw.match(/\/EmbeddedFile\b/g) || []).length;
  const linkHits = (raw.match(/\/URI\b|\/GoToR\b/g) || []).length;
  const findings = {
    macros: false,
    scripts: scriptHits > 0,
    scriptCount: scriptHits,
    executables: embeddedHits > 0 || launchHits > 0,
    executableCount: embeddedHits + launchHits,
    links: linkHits > 0,
    linkCount: linkHits,
  };
  const safety = buildSafety(findings);

  return {
    width: 0,
    height: 0,
    pages,
    durationSeconds: null,
    writer: creator || producer,
    writerSource: creator ? 'PDF Creator field' : producer ? 'PDF Producer field' : '',
    title,
    author,
    subject,
    createdText: created,
    modifiedText: modified,
    encrypted,
    colorSpace: '',
    hasAlpha: false,
    hasText: textInfo.hasText,
    textNote:
      textInfo.hasText === true
        ? 'It has a real text layer that can be selected and copied.'
        : textInfo.hasText === false
          ? 'No text layer was found; the pages are pictures or scans.'
          : 'The text layer could not be checked.',
    layers,
    layersNote: layers ? `${layers} optional content layer${layers === 1 ? '' : 's'} (layers that can be shown or hidden).` : '',
    findings,
    safety,
    notes: encrypted ? ['The PDF is encrypted; some tools may not be able to change it.'] : [],
  };
}

async function readZipEntry(zip, name) {
  const entry = zip.file(name);
  if (!entry) return '';
  try {
    return await entry.async('string');
  } catch {
    return '';
  }
}

function stripXml(xml) {
  return cleanText(
    String(xml || '')
      .replace(/<w:tab\/>/gi, ' ')
      .replace(/<\/w:p>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
  );
}

function xmlTag(xml, pattern) {
  const m = String(xml || '').match(pattern);
  return m ? cleanText(m[1].replace(/<[^>]+>/g, '')) : '';
}

async function scanZip(filePath, base) {
  const JSZip = require('jszip');
  const zip = await JSZip.loadAsync(await fsp.readFile(filePath));
  const entries = Object.values(zip.files).filter((e) => !e.dir);
  const names = entries.map((e) => e.name.replace(/\\/g, '/'));
  const lower = names.map((n) => n.toLowerCase());
  const format = base.format;

  let writer = '';
  let author = '';
  let title = '';
  let pages = null;
  let hasText = null;
  let textNote = '';
  let textChars = 0;
  let layers = null;
  let layersNote = '';
  let summary = '';

  if (['docx', 'xlsx', 'pptx', 'odt', 'ods', 'epub'].includes(format)) {
    const core = await readZipEntry(zip, 'docProps/core.xml');
    const app = await readZipEntry(zip, 'docProps/app.xml');
    const meta = await readZipEntry(zip, 'meta.xml');
    writer =
      xmlTag(app, /<Application>([\s\S]*?)<\/Application>/i) ||
      xmlTag(meta, /<meta:generator[^>]*>([\s\S]*?)<\/meta:generator>/i) ||
      xmlTag(core, /<cp:lastModifiedBy>([\s\S]*?)<\/cp:lastModifiedBy>/i);
    author = xmlTag(core, /<dc:creator[^>]*>([\s\S]*?)<\/dc:creator>/i) || xmlTag(meta, /<dc:creator[^>]*>([\s\S]*?)<\/dc:creator>/i);
    title = xmlTag(core, /<dc:title[^>]*>([\s\S]*?)<\/dc:title>/i) || xmlTag(meta, /<dc:title[^>]*>([\s\S]*?)<\/dc:title>/i);
  }

  if (format === 'docx') {
    const body = await readZipEntry(zip, 'word/document.xml');
    const text = stripXml(body);
    textChars = text.length;
    hasText = textChars > 0;
    textNote = hasText ? 'It holds editable document text.' : 'The document has no visible text.';
    const app = await readZipEntry(zip, 'docProps/app.xml');
    const p = xmlTag(app, /<Pages>(\d+)<\/Pages>/i);
    if (p) pages = Number(p) || null;
    const headings = (body.match(/<w:pStyle[^>]*w:val="Heading/gi) || []).length;
    if (headings) layersNote = `${headings} heading style${headings === 1 ? '' : 's'} found.`;
  } else if (format === 'xlsx') {
    const wb = await readZipEntry(zip, 'xl/workbook.xml');
    const sheets = (wb.match(/<sheet\b/gi) || []).length || lower.filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n)).length;
    pages = sheets || null;
    let text = '';
    const shared = await readZipEntry(zip, 'xl/sharedStrings.xml');
    if (shared) text += stripXml(shared);
    for (const name of names.filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(n)).slice(0, 30)) {
      text += ' ' + stripXml(await readZipEntry(zip, name));
    }
    textChars = stripXml(text).length;
    hasText = textChars > 0;
    textNote = hasText ? 'The workbook holds cell text and values.' : 'The workbook has no text values.';
    layers = sheets || null;
    layersNote = sheets ? `${sheets} worksheet${sheets === 1 ? '' : 's'}.` : '';
  } else if (format === 'pptx') {
    const slides = lower.filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).length;
    pages = slides || null;
    let text = '';
    for (const name of names.filter((n) => /^ppt\/slides\/slide\d+\.xml$/i.test(n)).slice(0, 60)) {
      text += ' ' + stripXml(await readZipEntry(zip, name));
    }
    textChars = stripXml(text).length;
    hasText = textChars > 0;
    textNote = hasText ? 'The slides hold text that can be selected and copied.' : 'The slides have no text.';
    layers = slides || null;
    layersNote = slides ? `${slides} slide${slides === 1 ? '' : 's'}.` : '';
  } else if (format === 'odt' || format === 'ods') {
    const content = await readZipEntry(zip, 'content.xml');
    const text = stripXml(content);
    textChars = text.length;
    hasText = textChars > 0;
    textNote = hasText ? 'It holds editable text.' : 'The document has no visible text.';
    if (format === 'ods') {
      const tables = (content.match(/<table:table\b/gi) || []).length;
      pages = tables || null;
      layers = tables || null;
      layersNote = tables ? `${tables} sheet${tables === 1 ? '' : 's'}.` : '';
    }
  } else if (format === 'epub') {
    const container = await readZipEntry(zip, 'META-INF/container.xml');
    const opfPath = xmlTag(container, /full-path="([^"]+)"/i) || names.find((n) => /\.opf$/i.test(n)) || '';
    const opf = opfPath ? await readZipEntry(zip, opfPath) : '';
    author = author || xmlTag(opf, /<dc:creator[^>]*>([\s\S]*?)<\/dc:creator>/i);
    title = title || xmlTag(opf, /<dc:title[^>]*>([\s\S]*?)<\/dc:title>/i);
    writer = writer || xmlTag(opf, /<meta[^>]*name="generator"[^>]*content="([^"]*)"/i);
    const htmlFiles = names.filter((n) => /\.(xhtml|html|htm)$/i.test(n)).slice(0, 40);
    let all = '';
    for (const name of htmlFiles) all += ' ' + stripXml(await readZipEntry(zip, name));
    textChars = stripXml(all).length;
    hasText = textChars > 0;
    textNote = hasText ? 'It holds book text across its chapters.' : 'No readable text was found in the chapters.';
    pages = lower.filter((n) => /\.(xhtml|html|htm)$/i.test(n)).length || null;
    layers = null;
    summary = pages ? `${pages} chapter file${pages === 1 ? '' : 's'}.` : '';
  } else if (format === 'cbz') {
    const images = lower.filter((n) => /\.(jpe?g|png|gif|webp|avif|bmp|tiff)$/i.test(n)).length;
    pages = images || null;
    layers = images || null;
    layersNote = images ? `${images} page image${images === 1 ? '' : 's'}.` : '';
    hasText = false;
    textNote = 'The pages are images, with no text layer.';
  } else if (format === 'mappack') {
    const index = await readZipEntry(zip, 'mappack.json');
    if (index) {
      try {
        const parsed = JSON.parse(index);
        const files = Array.isArray(parsed.files) ? parsed.files.length : Array.isArray(parsed.entries) ? parsed.entries.length : 0;
        summary = files ? `${files} bundled file${files === 1 ? '' : 's'}.` : '';
      } catch {
        /* not a JSON index */
      }
    }
    hasText = false;
    textNote = 'A map pack bundles other files; it has no text of its own.';
  } else {
    hasText = false;
    textNote = 'This container holds files rather than text.';
  }

  // --- safety scan over every entry ---------------------------------------
  const macroNames = lower.filter((n) => /(^|\/)(vbaproject\.bin|basic\/|scripts\/|macrosheets\/|activex\/)/i.test(n));
  const scriptNames = lower.filter((n) => /\.(js|vbs|vbe|ps1|bat|cmd|sh|py|rb|pl)$/i.test(n));
  const exeNames = lower.filter((n) => /\.(exe|dll|scr|com|msi|app|jar|lnk)$/i.test(n) || /(^|\/)embeddings\/[^/]+\.(exe|dll|scr|com|bat|cmd|ps1|vbs)$/i.test(n));
  const externalRels = [];
  for (const name of names.filter((n) => /\.rels$/i.test(n))) {
    const rels = await readZipEntry(zip, name);
    if (/TargetMode\s*=\s*["']External["']/i.test(rels)) externalRels.push(name);
  }
  let embeddedScript = false;
  let embeddedLink = externalRels.length > 0;
  for (const name of names.filter((n) => /\.(xhtml|html|htm|svg)$/i.test(n)).slice(0, 40)) {
    const content = await readZipEntry(zip, name);
    if (/<script\b|javascript\s*:/i.test(content)) embeddedScript = true;
    if (/<a\s[^>]*href\s*=\s*["']https?:/i.test(content)) embeddedLink = true;
  }
  if (format === 'docx' || format === 'xlsx' || format === 'pptx') {
    if (lower.some((n) => n.startsWith('xl/externallinks/') || n.startsWith('ppt/embeddings/'))) {
      if (lower.some((n) => n.startsWith('xl/externallinks/'))) embeddedLink = true;
    }
  }
  const findings = {
    macros: macroNames.length > 0,
    macroCount: macroNames.length,
    scripts: scriptNames.length > 0 || embeddedScript,
    scriptCount: scriptNames.length + (embeddedScript ? 1 : 0),
    executables: exeNames.length > 0,
    executableCount: exeNames.length,
    links: embeddedLink,
    linkCount: Math.max(1, externalRels.length),
  };
  const safety = buildSafety(findings);
  const notes = [];
  if (findings.macros) notes.push(`Macro part: ${macroNames[0]}`);
  if (exeNames.length) notes.push(`Program file inside: ${exeNames[0]}`);

  return {
    width: 0,
    height: 0,
    pages,
    durationSeconds: null,
    writer,
    writerSource: writer ? 'document properties' : '',
    title,
    author,
    colorSpace: '',
    hasAlpha: false,
    hasText,
    textNote,
    layers,
    layersNote,
    findings,
    safety,
    notes,
    summary,
    textChars,
    entryCount: entries.length,
  };
}

async function scanTextFile(filePath, base) {
  let text = '';
  try {
    const stat = await fsp.stat(filePath);
    if (stat.size <= 4 * 1024 * 1024) text = await readTextFile(filePath);
    else {
      const handle = await fsp.open(filePath, 'r');
      try {
        const buf = Buffer.alloc(512 * 1024);
        const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
        text = buf.subarray(0, bytesRead).toString('utf8');
      } finally {
        await handle.close();
      }
    }
  } catch {
    text = '';
  }
  const format = base.format;
  const findings = scanTextSafety(text, format);
  const safety = buildSafety(findings);
  const lines = text ? text.replace(/\r\n?/g, '\n').split('\n').length : 0;
  let writer = '';
  const generator = text.match(/<meta[^>]+name=["']generator["'][^>]+content=["']([^"']+)["']/i);
  if (generator) writer = cleanText(generator[1]);
  if (!writer && format === 'md') {
    const m = text.match(/^---\s*[\s\S]*?\n(generator|creator|author):\s*(.+)$/im);
    if (m) writer = cleanText(m[2]);
  }
  return {
    width: 0,
    height: 0,
    pages: null,
    durationSeconds: null,
    writer,
    writerSource: writer ? 'file metadata' : '',
    title: '',
    author: '',
    colorSpace: '',
    hasAlpha: false,
    hasText: true,
    textNote: 'It is plain text and can be read and copied directly.',
    layers: null,
    layersNote: '',
    findings,
    safety,
    notes: [],
    text,
    textChars: text.length,
    lines,
    words: text ? text.trim().split(/\s+/).filter(Boolean).length : 0,
  };
}

async function scanMedia(filePath, base) {
  const probe = await ffprobeInfo(filePath);
  let durationSeconds = probe?.duration || 0;
  let width = 0;
  let height = 0;
  let codec = '';
  let channels = 0;
  let sampleRate = 0;
  let bitrate = probe?.bitrate || 0;
  let writer = '';
  let title = '';
  let author = '';
  let hasSubtitle = false;
  if (probe) {
    const video = probe.streams.find((s) => s.type === 'video');
    const audio = probe.streams.find((s) => s.type === 'audio');
    hasSubtitle = probe.streams.some((s) => s.type === 'subtitle');
    if (video) {
      width = video.width || 0;
      height = video.height || 0;
      codec = video.codec || '';
    } else if (audio) {
      codec = audio.codec || '';
      channels = audio.channels || 0;
      sampleRate = audio.sampleRate || 0;
    }
    writer =
      probe.tags.encoder ||
      probe.tags.software ||
      probe.tags.encoded_by ||
      probe.tags.creation_time ||
      '';
    if (/^Lavf/i.test(writer)) writer = `${writer} (FFmpeg)`;
    title = probe.tags.title || '';
    author = probe.tags.artist || probe.tags.author || '';
  }
  if (!writer && base.format === 'mp3') {
    const headBuf = Buffer.concat([await fsp.readFile(filePath).catch(() => Buffer.alloc(0))]);
    const id3 = id3Info(headBuf);
    writer = id3.encoder || id3.encodedBy || '';
    title = title || id3.title || '';
    author = author || id3.artist || '';
  }
  if (!writer && base.format === 'flac') {
    const buf = await fsp.readFile(filePath).catch(() => Buffer.alloc(0));
    writer = flacVendor(buf);
  }
  if (!writer && base.format === 'wav') {
    const buf = await fsp.readFile(filePath).catch(() => Buffer.alloc(0));
    writer = wavSoftware(buf);
  }
  if (!writer) {
    // MP4 family records the muxer as a plain "encoder" tag; ffprobe missed it
    // only when it could not run, so a quick look is still worth it.
    const headBuf = await fsp.readFile(filePath).catch(() => Buffer.alloc(0));
    const raw = headBuf.toString('latin1', 0, Math.min(headBuf.length, 4096));
    const m = raw.match(/(Lavf[\d.]+|HandBrake[\d. ]*|Apple[\w .-]*)/);
    if (m) writer = cleanText(m[1]);
  }
  const findings = { macros: false, scripts: false, executables: false, links: false };
  const safety = buildSafety(findings);
  return {
    width,
    height,
    pages: null,
    durationSeconds: durationSeconds || null,
    writer,
    writerSource: writer ? 'embedded media metadata' : '',
    title,
    author,
    codec,
    channels,
    sampleRate,
    bitrate,
    colorSpace: '',
    hasAlpha: false,
    hasText: hasSubtitle || false,
    textNote: hasSubtitle ? 'It carries a subtitle track.' : 'Audio and video have no text layer unless a subtitle track is present.',
    layers: null,
    layersNote: '',
    findings,
    safety,
    notes: [],
  };
}

// ---------------------------------------------------------------------------
// main scan
// ---------------------------------------------------------------------------

async function inspectFile(filePath) {
  const base = inspect(filePath);
  let stat = null;
  try {
    stat = await fsp.stat(filePath);
  } catch {
    stat = null;
  }
  let head = Buffer.alloc(0);
  if (stat) {
    try {
      const handle = await fsp.open(filePath, 'r');
      try {
        const buf = Buffer.alloc(65536);
        const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
        head = buf.subarray(0, bytesRead);
      } finally {
        await handle.close();
      }
    } catch {
      head = Buffer.alloc(0);
    }
  }

  const format = base.format;
  const category = base.category;
  const ext = String(base.extension || path.extname(filePath).slice(1)).toLowerCase();
  const declared = ext ? F.canon(ext) : null;
  const sameFamily = (a, b) =>
    a === b ||
    (['mobi', 'azw3', 'azw'].includes(a) && ['mobi', 'azw3', 'azw'].includes(b)) ||
    (a === 'ts' && b === 'm2ts');
  const mismatch = Boolean(declared && format && !sameFamily(declared, format));
  const declaredLabel = declared ? F.meta(declared)?.label || declared.toUpperCase() : ext ? `.${ext}` : '';
  const actualLabel = base.formatLabel || 'Unknown';

  let details;
  try {
    if (['image'].includes(category)) details = await scanImage(filePath, base, head);
    else if (format === 'pdf') details = await scanPdf(filePath, base);
    else if (['docx', 'xlsx', 'pptx', 'odt', 'ods', 'epub', 'cbz', 'mappack'].includes(format)) details = await scanZip(filePath, base);
    else if (['audio', 'video'].includes(category)) details = await scanMedia(filePath, base);
    else if (['text', 'data', 'flight'].includes(category) || format === 'txt' || (format && ['rtf'].includes(format))) {
      details = await scanTextFile(filePath, base);
    } else {
      details = await scanTextFile(filePath, base);
    }
  } catch (err) {
    details = {
      width: 0,
      height: 0,
      pages: null,
      durationSeconds: null,
      writer: '',
      writerSource: '',
      title: '',
      author: '',
      colorSpace: '',
      hasAlpha: false,
      hasText: null,
      textNote: '',
      layers: null,
      layersNote: '',
      findings: { macros: false, scripts: false, executables: false, links: false },
      safety: {
        level: 'caution',
        findings: [],
        line: `${toolError(err, { action: 'scan', file: path.basename(filePath), next: 'try another copy of the file.', tool: 'inspect' })} Safety cannot be confirmed.`,
      },
      notes: [],
    };
  }

  // Plain-text files that borrowed a binary extension: detect() already turns
  // them into txt, so the mismatch is visible above and the text scan is real.
  const safety = details.safety;
  const trueType = format
    ? `${actualLabel}${category === 'image' ? ' image' : category === 'audio' ? ' audio' : category === 'video' ? ' video' : category === 'doc' ? ' document' : category === 'data' ? ' data' : category === 'text' ? ' text file' : ''}`
    : 'Unknown binary file';
  const typeSummary = format
    ? mismatch
      ? `${trueType} — the file name says .${ext}, which is wrong`
      : trueType
    : ext
      ? `Unknown binary file (the name ends in .${ext})`
      : 'Unknown binary file';

  let foundBy = 'the file contents';
  if (!format) foundBy = 'nothing certain';
  else if (base.detectedBy === 'extension') foundBy = 'the file name (the contents were not conclusive)';
  else if (base.detectedBy === 'magic') foundBy = 'the file signature and structure';
  else if (format === 'txt') foundBy = 'the readable text in the file';

  const dates = {
    modified: stat?.mtimeMs || 0,
    created: stat?.birthtimeMs || 0,
    changed: stat?.ctimeMs || 0,
  };

  const textPreview =
    details.text !== undefined
      ? details.text.slice(0, 1500)
      : details.svgText !== undefined
        ? details.svgText
        : '';
  const truncatedPreview = details.text !== undefined ? details.text.length > 1500 : false;

  return {
    ...base,
    // --- old fields the rest of the app already reads ---------------------
    head: hexHead(head),
    preview: textPreview || null,
    truncatedPreview,
    dimensions:
      details.width || details.height
        ? { width: details.width, height: details.height, compressed: format === 'dds', mipmaps: null }
        : null,
    detection: base.detectedBy,
    // --- new scan facts ---------------------------------------------------
    trueFormat: format,
    trueLabel: actualLabel,
    trueType,
    typeSummary,
    declaredFormat: declared,
    declaredLabel,
    extension: ext,
    extensionMismatch: mismatch,
    foundBy,
    writer: details.writer || '',
    writerSource: details.writerSource || '',
    dates,
    created: dates.created ? formatDate(dates.created) : '',
    modified: dates.modified ? formatDate(dates.modified) : '',
    pages: details.pages,
    durationSeconds: details.durationSeconds,
    width: details.width || 0,
    height: details.height || 0,
    codec: details.codec || '',
    channels: details.channels || 0,
    sampleRate: details.sampleRate || 0,
    bitrate: details.bitrate || 0,
    colorSpace: details.colorSpace || '',
    hasAlpha: Boolean(details.hasAlpha),
    hasText: details.hasText,
    textNote: details.textNote || '',
    layers: details.layers,
    layersNote: details.layersNote || '',
    title: details.title || '',
    author: details.author || '',
    subject: details.subject || '',
    encrypted: Boolean(details.encrypted),
    createdText: details.createdText || '',
    modifiedText: details.modifiedText || '',
    notes: [
      ...(details.notes || []),
      ...(mismatch ? [`The extension says ${declaredLabel || `.${ext}`}, but the contents are ${actualLabel}.`] : []),
    ],
    safety,
    findings: details.findings || {},
    summary: details.summary || '',
    textChars: details.textChars || 0,
    lines: details.lines || 0,
    words: details.words || 0,
    sizeText: humanBytes(stat?.size ?? base.size),
  };
}

/** A small preview for the File tab: image thumbnail or text snippet. */
async function previewFile(filePath) {
  let info;
  try {
    info = describe(filePath);
  } catch {
    info = { format: null, category: null };
  }
  const format = info.format;
  const category = info.category;
  try {
    if (category === 'image' && format !== 'svg') {
      const sharp = require('sharp');
      let source;
      if (format === 'dds') {
        const { decodeDds } = require('./engines/dds');
        const decoded = decodeDds(await fsp.readFile(filePath));
        source = sharp(decoded.data, { raw: { width: decoded.width, height: decoded.height, channels: 4 } });
      } else {
        source = sharp(filePath, { failOn: 'none' }).rotate();
      }
      const thumb = await source
        .resize({ width: 180, height: 120, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 78 })
        .toBuffer();
      return { ok: true, kind: 'image', dataUrl: `data:image/jpeg;base64,${thumb.toString('base64')}`, format };
    }
    if (format === 'svg') {
      const text = await readTextFile(filePath);
      const cleaned = text.replace(/<script[\s\S]*?<\/script>/gi, '').slice(0, 600);
      return { ok: true, kind: 'text', text: cleaned, format };
    }
    if (['text', 'data', 'flight'].includes(category) || format === 'rtf') {
      const text = await readTextFile(filePath).catch(() => '');
      return { ok: true, kind: 'text', text: text.slice(0, 360), format };
    }
    if (format === 'pdf') {
      const scan = await inspectFile(filePath);
      return {
        ok: true,
        kind: 'document',
        label: scan.pages ? `PDF · ${scan.pages} page${scan.pages === 1 ? '' : 's'}` : 'PDF',
        text: scan.title || scan.textNote || '',
        format,
      };
    }
    if (['audio', 'video'].includes(category)) {
      const scan = await inspectFile(filePath);
      const bits = [];
      if (scan.durationSeconds) bits.push(`${Math.round(scan.durationSeconds)}s`);
      if (scan.width && scan.height) bits.push(`${scan.width}×${scan.height}`);
      if (scan.codec) bits.push(scan.codec);
      return { ok: true, kind: 'media', label: bits.join(' · ') || format.toUpperCase(), format };
    }
    if (format) {
      const scan = await inspectFile(filePath);
      return {
        ok: true,
        kind: 'document',
        label: scan.typeSummary,
        text: scan.textNote || scan.summary || '',
        format,
      };
    }
    return { ok: true, kind: 'none', label: 'No preview available', format: null };
  } catch (err) {
    return { ok: false, kind: 'none', error: toolError(err, { action: 'preview', file: filePath, next: 'try another copy of the file.', tool: 'preview' }), format };
  }
}

module.exports = { inspectFile, previewFile, formatDate, humanBytes };
