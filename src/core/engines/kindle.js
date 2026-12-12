'use strict';

const fsp = require('fs/promises');
const { writeText } = require('../util');
const text = require('./text');

/**
 * Kindle books: MOBI, AZW and AZW3 (KF8).
 *
 * A Kindle book is a Palm Database — a 78-byte header, a table of record
 * offsets, then the records themselves. Record 0 holds the PalmDOC header
 * (compression, text length, encryption) followed by the MOBI header and an
 * EXTH metadata block; the book text is in the records after it, as HTML or
 * XHTML compressed with PalmDOC (LZ77) or HUFF/CDIC.
 *
 * Two things are worth knowing before reading the code:
 *
 *  - A "combo" file contains both an old MOBI book and a KF8 one, the second
 *    starting at a record index recorded in the EXTH header. KF8 is the better
 *    source, so it is preferred when present.
 *  - Purchased books are usually encrypted (the PalmDOC header says how). That
 *    is detected and reported rather than decoded, because the text is not
 *    readable without the key Amazon issued for that device.
 *
 * The decompression routines follow the reference implementations in
 * foliate-js (MIT) and calibre, which are the de-facto specification.
 */

// --- fixed offset tables (all measured from the start of the record) --------

const PDB = { numRecords: [76, 2] };
const PALMDOC = {
  compression: [0, 2],
  textLength: [4, 4],
  numTextRecords: [8, 2],
  recordSize: [10, 2],
  encryption: [12, 2],
};
const MOBI = {
  magic: [16, 4],
  length: [20, 4],
  encoding: [28, 4],
  uid: [32, 4],
  version: [36, 4],
  titleOffset: [84, 4],
  titleLength: [88, 4],
  localeLanguage: [95, 1],
  resourceStart: [108, 4],
  huffcdic: [112, 4],
  numHuffcdic: [116, 4],
  exthFlag: [128, 4],
  drmOffset: [168, 4],
  trailingFlags: [240, 4],
};
// KF8 keeps a table of "flows": flow 0 is the book markup, the rest are the
// stylesheets and any standalone SVG art.
const KF8 = { fdst: [192, 4], numFdst: [196, 4] };
const FDST = { magic: [0, 4], count: [8, 4], firstEnd: [16, 4] };
const EXTH = { magic: [0, 4], length: [4, 4], count: [8, 4] };
const HUFF = { magic: [0, 4], offset1: [8, 4], offset2: [12, 4] };
const CDIC = { magic: [0, 4], length: [4, 4], numEntries: [8, 4], codeLength: [12, 4] };
const HUFF_MAGIC = 0x48554646; // 'HUFF'
const CDIC_MAGIC = 0x43444943; // 'CDIC'

// EXTH record types we care about for metadata.
const EXTH_TYPES = { 100: 'author', 503: 'title', 524: 'language', 121: 'boundary' };

const MOBI_ENCODINGS = { 1252: 'latin1', 65001: 'utf8' };

/** Read a small struct of big-endian fields out of a record. */
function struct(def, buf) {
  const out = {};
  for (const [key, [start, len]] of Object.entries(def)) {
    if (start + len > buf.length) {
      out[key] = len === 4 ? 0 : 0;
      continue;
    }
    out[key] = len === 4 ? buf.readUInt32BE(start) : len === 2 ? buf.readUInt16BE(start) : buf.readUInt8(start);
  }
  return out;
}

// --- decompression ---------------------------------------------------------

/**
 * PalmDOC (a byte-oriented LZ77).
 * 0x00: literal zero; 0x01-0x08: that many literal bytes follow;
 * 0x09-0x7f: literal; 0x80-0xbf: distance/length pair; 0xc0-0xff: space + char.
 */
function decompressPalmDoc(input) {
  const out = [];
  for (let i = 0; i < input.length; i += 1) {
    const byte = input[i];
    if (byte === 0 || byte > 8) {
      if (byte <= 0x7f) {
        out.push(byte);
      } else if (byte <= 0xbf) {
        const next = input[i + 1];
        i += 1;
        const pair = (byte << 8) | next;
        const distance = (pair & 0x3fff) >> 3;
        const length = (pair & 0x07) + 3;
        for (let j = 0; j < length; j += 1) out.push(out[out.length - distance] ?? 0);
      } else {
        out.push(32, byte ^ 0x80);
      }
    } else {
      for (let j = 0; j < byte && i + 1 < input.length; j += 1) out.push(input[(i += 1)]);
    }
  }
  return Buffer.from(out);
}

/** Read 32 bits starting at a bit offset (MSB first), as the HUFF tables need. */
function read32Bits(byteArray, from) {
  const startByte = from >> 3;
  const end = from + 32;
  const endByte = end >> 3;
  let bits = 0n;
  for (let i = startByte; i <= endByte; i += 1) bits = (bits << 8n) | BigInt(byteArray[i] ?? 0);
  return (bits >> (8n - BigInt(end & 7))) & 0xffffffffn;
}

function countBitsSet(x) {
  let count = 0;
  for (let n = x; n > 0; n >>= 1) if ((n & 1) === 1) count += 1;
  return count;
}

/** Variable-length value stored at the *end* of a record (trailing entries). */
function getVarLenFromEnd(byteArray) {
  let value = 0;
  for (const byte of byteArray.subarray(-4)) {
    if (byte & 0x80) value = 0;
    value = (value << 7) | (byte & 0x7f);
  }
  return value;
}

/**
 * HUFF/CDIC: a Huffman-coded dictionary. The HUFF record holds two lookup
 * tables; each CDIC record holds dictionary phrases, which may themselves be
 * compressed and are then expanded recursively.
 */
function makeHuffCdic(huffRecord, cdicRecords) {
  const huff = struct(HUFF, huffRecord);
  if (huff.magic !== HUFF_MAGIC) throw new Error('Invalid HUFF record.');

  const table1 = []; // indexed by the first input byte
  for (let i = 0; i < 256; i += 1) {
    const x = huffRecord.readUInt32BE(huff.offset1 + i * 4);
    table1.push([x & 0x80, x & 0x1f, x >>> 8]);
  }
  const table2 = [null]; // indexed by code length
  for (let i = 0; i < 32; i += 1) {
    const offset = huff.offset2 + i * 8;
    table2.push([huffRecord.readUInt32BE(offset), huffRecord.readUInt32BE(offset + 4)]);
  }

  const dictionary = [];
  for (const record of cdicRecords) {
    const cdic = struct(CDIC, record);
    if (cdic.magic !== CDIC_MAGIC) throw new Error('Invalid CDIC record.');
    // numEntries is the total across every CDIC record, so this record holds
    // the difference.
    const n = Math.min(1 << cdic.codeLength, cdic.numEntries - dictionary.length);
    const buffer = record.subarray(cdic.length);
    for (let i = 0; i < n; i += 1) {
      const offset = buffer.readUInt16BE(i * 2);
      const x = buffer.readUInt16BE(offset);
      dictionary.push([buffer.subarray(offset + 2, offset + 2 + (x & 0x7fff)), Boolean(x & 0x8000)]);
    }
  }

  const decompress = (input) => {
    const chunks = [];
    const bitLength = input.length * 8;
    for (let i = 0; i < bitLength; ) {
      const bits = Number(read32Bits(input, i));
      let [found, codeLength, value] = table1[bits >>> 24];
      if (!found) {
        while (bits >>> (32 - codeLength) < table2[codeLength][0]) codeLength += 1;
        value = table2[codeLength][1];
      }
      i += codeLength;
      if (i > bitLength) break;
      const code = value - (bits >>> (32 - codeLength));
      const entry = dictionary[code];
      if (!entry) break;
      let [result, expanded] = entry;
      if (!expanded) {
        result = decompress(result);
        dictionary[code] = [result, true]; // cache
      }
      chunks.push(result);
    }
    return Buffer.concat(chunks);
  };
  return decompress;
}

/** Strip the extra data a record may carry after its text. */
function makeTrailingRemover(mobi) {
  const flags = mobi.trailingFlags >>> 0;
  const multibyte = flags & 1;
  const numTrailingEntries = countBitsSet(flags >>> 1);
  if (!numTrailingEntries && !multibyte) return (array) => array;

  return (array) => {
    for (let i = 0; i < numTrailingEntries; i += 1) {
      const length = getVarLenFromEnd(array);
      array = array.subarray(0, Math.max(0, array.length - length));
    }
    if (multibyte && array.length) {
      const length = (array[array.length - 1] & 0x03) + 1;
      array = array.subarray(0, Math.max(0, array.length - length));
    }
    return array;
  };
}

// --- container ------------------------------------------------------------

function parseRecords(buf) {
  const pdb = struct(PDB, buf);
  const offsets = [];
  for (let i = 0; i < pdb.numRecords; i += 1) {
    const at = 78 + i * 8;
    if (at + 4 > buf.length) break;
    offsets.push(buf.readUInt32BE(at));
  }
  return offsets;
}

function parseHeaders(record) {
  const palmdoc = struct(PALMDOC, record);
  const mobi = struct(MOBI, record);
  if (mobi.magic !== 0x4d4f4249) throw new Error('Missing MOBI header.'); // 'MOBI'

  const title =
    mobi.titleLength > 0 && mobi.titleOffset + mobi.titleLength <= record.length
      ? record.toString('utf8', mobi.titleOffset, mobi.titleOffset + mobi.titleLength)
      : '';

  let exth = null;
  if (mobi.exthFlag & 0x40) {
    const at = mobi.length + 16;
    const bytes = record.subarray(at);
    const head = struct(EXTH, bytes);
    if (head.magic === 0x45585448) {
      // 'EXTH'
      exth = {};
      const encoding = MOBI_ENCODINGS[mobi.encoding] || 'utf8';
      let offset = 12;
      for (let i = 0; i < head.count; i += 1) {
        if (offset + 8 > bytes.length) break;
        const type = bytes.readUInt32BE(offset);
        const length = bytes.readUInt32BE(offset + 4);
        if (length < 8) break;
        const name = EXTH_TYPES[type];
        if (name) {
          const value = bytes.subarray(offset + 8, offset + length);
          exth[name] = name === 'boundary' ? value.readUInt32BE(0) : value.toString(encoding).replace(/\0+$/, '');
        }
        offset += length;
      }
    }
  }
  const kf8 = struct(KF8, record);
  return { palmdoc, mobi, exth, title, kf8 };
}

/**
 * Drop everything after the end of flow 0.
 *
 * Without this the stylesheets (referenced by `kindle:flow:…?mime=text/css`
 * links) stay in the text and land in the middle of the converted book as
 * several kilobytes of CSS rules. The FDST record says where flow 0 ends.
 */
function mainFlowOnly(bytes, kf8, base, loadRecord) {
  if (!kf8 || !kf8.numFdst || kf8.fdst === 0xffffffff) return bytes;
  try {
    const record = loadRecord(base + kf8.fdst);
    const header = struct(FDST, record);
    if (header.magic !== 0x46445354) return bytes; // 'FDST'
    const end = header.firstEnd;
    if (end > 0 && end <= bytes.length) return bytes.subarray(0, end);
  } catch {
    /* an unreadable table is not worth failing the conversion over */
  }
  return bytes;
}

/**
 * Decode a Kindle file into its HTML body plus metadata.
 * @returns {Promise<{html: string, metadata: {title: string, author: string, language: string, version: number}}>}
 */
async function readBook(filePath) {
  const buf = await fsp.readFile(filePath);
  if (buf.length < 90) throw new Error('Not a Kindle book: file is too small.');

  const offsets = parseRecords(buf);
  if (!offsets.length) throw new Error('Not a Kindle book: no records found.');
  const loadRecord = (index) => {
    // A non-integer gets past a plain range test (NaN compares false both
    // ways), and then indexes nothing: the slice below would silently become
    // the rest of the file. A wrong index must fail loudly instead.
    if (!Number.isInteger(index) || index < 0 || index >= offsets.length) {
      throw new Error(`Record ${index} is out of range.`);
    }
    const start = offsets[index];
    const end = index + 1 < offsets.length ? offsets[index + 1] : buf.length;
    return buf.subarray(start, end);
  };

  let headers = parseHeaders(loadRecord(0));
  let base = 0;

  // A combo MOBI/KF8 file keeps the modern book at the boundary record. The
  // boundary lives in the MOBI 6 part's EXTH, so it has to be captured before
  // `headers` is replaced: reading it back off the KF8 headers returned
  // `undefined`, and every text-record lookup then resolved to the whole file.
  if (headers.mobi.version < 8 && headers.exth && Number.isFinite(headers.exth.boundary) && headers.exth.boundary < offsets.length) {
    const boundary = headers.exth.boundary;
    try {
      const kf8 = parseHeaders(loadRecord(boundary));
      if (kf8.mobi.version >= 8) {
        headers = kf8;
        base = boundary;
      }
    } catch {
      /* keep the MOBI part */
    }
  }

  const { palmdoc, mobi, exth } = headers;

  if (palmdoc.encryption !== 0) {
    throw new Error(
      'This book is DRM-protected (Kindle encryption type ' +
        `${palmdoc.encryption}), so its text cannot be read. Only unencrypted Kindle files can be converted.`
    );
  }

  const removeTrailing = makeTrailingRemover(mobi);
  let decompress;
  if (palmdoc.compression === 1) decompress = (b) => b;
  else if (palmdoc.compression === 2) decompress = decompressPalmDoc;
  else if (palmdoc.compression === 17480) {
    const first = mobi.huffcdic;
    const count = mobi.numHuffcdic;
    if (!count) throw new Error('HUFF/CDIC compression declared but no HUFF records found.');
    const cdic = [];
    for (let i = 1; i < count; i += 1) cdic.push(loadRecord(base + first + i));
    decompress = makeHuffCdic(loadRecord(base + first), cdic);
  } else {
    throw new Error(`Unsupported Kindle text compression (${palmdoc.compression}).`);
  }

  const numTextRecords = palmdoc.numTextRecords;
  if (!numTextRecords) throw new Error('The book declares no text records.');
  const parts = [];
  for (let i = 0; i < numTextRecords; i += 1) {
    let raw;
    try {
      raw = loadRecord(base + 1 + i);
    } catch {
      break;
    }
    parts.push(decompress(removeTrailing(raw)));
  }

  let bytes = Buffer.concat(parts);
  if (palmdoc.textLength > 0 && palmdoc.textLength <= bytes.length) bytes = bytes.subarray(0, palmdoc.textLength);
  bytes = mainFlowOnly(bytes, headers.kf8, base, loadRecord);
  const encoding = MOBI_ENCODINGS[mobi.encoding] || 'utf8';
  const raw = bytes.toString(encoding);

  const html = extractBody(raw);
  return {
    html,
    metadata: {
      title: (exth && exth.title) || headers.title || '',
      author: (exth && exth.author) || '',
      language: (exth && exth.language) || '',
      version: mobi.version,
    },
  };
}

/**
 * Turn the decoded text into one HTML body.
 *
 * KF8 stores a series of complete XHTML documents (one per part of the book);
 * old MOBI stores a single document that uses `<mbp:pagebreak>` for breaks.
 * Either way we want the bodies, with the decorative and Kindle-specific
 * leftovers removed — styles, scripts, dead `filepos` anchors, positions and
 * image references, since resources are not extracted.
 */
function extractBody(raw) {
  // KF8 is a series of complete XHTML documents, one per part of the book; a
  // MOBI 6 file is a single document that breaks pages with `<mbp:pagebreak>`.
  // Note that a document's content is not reliably inside its <body> element
  // (calibre's KF8 output leaves most of the text outside it), so the wrapper
  // tags are stripped rather than searched for.
  const sections = raw.split(/(?=<\?xml|<html[\s>])/i);
  const parts = [];
  for (const section of sections) {
    const cleaned = cleanSection(section);
    // Skip empty wrappers (cover pages, stylesheets, index scaffolding).
    if (/\S/.test(cleaned.replace(/<[^>]*>/g, ''))) parts.push(cleaned);
  }
  const body = parts.join('\n<hr />\n').trim();

  // Some personal documents are plain text rather than markup.
  if (!/<\/?(?:p|div|h[1-6]|br|span|em|strong|i|b|blockquote|ul|ol|li|table)[\s/>]/i.test(body)) {
    return `<pre>${text.escapeHtml(raw.trim())}</pre>`;
  }
  return body;
}

/** One XHTML part of a Kindle book, reduced to its body markup. */
function cleanSection(section) {
  return section
    .replace(/<\?xml[^>]*\?>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<title[\s\S]*?<\/title>/gi, '')
    .replace(/<guide[\s\S]*?<\/guide>/gi, '')
    .replace(/<link[^>]*>/gi, '')
    .replace(/<(?:meta|base)[^>]*>/gi, '')
    // Structural wrappers go, their contents stay.
    .replace(/<\/?(?:html|head|body)[^>]*>/gi, '')
    .replace(/<(?:mbp:)?pagebreak[^>]*>/gi, '\n<hr />\n')
    .replace(/\sfilepos\s*=\s*(?:"[^"]*"|'[^']*'|\d+)/gi, '')
    // Kindle-internal links (positions, flows, embedded resources) point at
    // things that do not exist outside the book, so the attributes go.
    .replace(/\s(?:href|src)\s*=\s*"kindle:[^"]*"/gi, '')
    .replace(/\s(?:href|src)\s*=\s*'kindle:[^']*'/gi, '')
    .replace(/\s(?:href|src)\s*=\s*kindle:[^\s>]*/gi, '')
    .replace(/\skindle:[^"'\s>]*/gi, '')
    .replace(/<img[^>]*(?:kindle:embed|recindex)[^>]*>/gi, '')
    .replace(/<(?:svg|video|audio|object|embed)[\s\S]*?<\/(?:svg|video|audio|object|embed)>/gi, '')
    .replace(/\n{3,}/g, '\n\n');
}

/** Engine entry point: Kindle book -> html, md or txt. */
async function kindleRead(input, inFmt, output, outFmt) {
  const book = await readBook(input);
  if (outFmt === 'html') {
    await writeText(output, text.wrapHtml(book.html, book.metadata.title || 'Document'));
  } else if (outFmt === 'md') {
    await writeText(output, await text.htmlToMarkdown(book.html));
  } else if (outFmt === 'txt') {
    await writeText(output, text.htmlToPlain(book.html));
  } else {
    throw new Error(`The Kindle reader cannot write .${outFmt}.`);
  }
  return { outputPath: output };
}

module.exports = { kindleRead, readBook, decompressPalmDoc, extractBody };
