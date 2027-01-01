'use strict';

/**
 * The shared test fixtures.
 *
 * Building them is slow — ffmpeg generates the media, sharp the images, and the
 * Kindle books are assembled byte by byte — and both the smoke suite and the
 * conversion matrix need the same set, so the builders live here.
 */

const fsp = require('fs/promises');
const path = require('path');
const { runProcess } = require('../src/core/util');
const { ffmpegPath } = require('../src/core/bins');

const ROOT = path.join(__dirname, '..', '.smoke');
const FIX = path.join(ROOT, 'fixtures');
const OUT = path.join(ROOT, 'out');

// A Blu-ray style remux: 10-bit HDR HEVC, DD+ 5.1, a second audio track and a
// subtitle track — the shape of the files people actually convert.
const REMUX = 'breadwinner.2017.bluray.ddp5.1.x265.10bit.mkv';
// A document with every shape a converter has to carry across: headings, lists,
// a table, a quote, a code block. scripts/layout.js measures what survives.
const LAYOUT = 'layout.md';
const DISC = path.join(FIX, 'breadwinner-disc');
// A scene-release subtitle, named the way rips ship them.
const RELEASE_SRT = 'The.Hunger.Games.1080p.BluRay.x264.YIFY.srt';
/**
 * A minimal but valid DSD Stream File: the three chunk headers followed by one
 * block of DSD silence. ffmpeg can decode one of these but cannot write one, so
 * this is the only way to produce a .dsf to test the reader against.
 */
function buildDsf(blocks = 300) {
  // 300 blocks is about 3.5 s of DSD64 — long enough that every video target
  // (a waveform clip) has frames to render.
  const data = Buffer.alloc(4096 * blocks, 0x69);
  const fmt = Buffer.alloc(52);
  fmt.write('fmt ', 0, 'latin1');
  fmt.writeBigUInt64LE(52n, 4);
  fmt.writeUInt32LE(1, 12); // version
  fmt.writeUInt32LE(0, 16); // format id: DSD raw
  fmt.writeUInt32LE(1, 20); // channel type: mono
  fmt.writeUInt32LE(1, 24); // channel count
  fmt.writeUInt32LE(2822400, 28); // DSD64
  fmt.writeUInt32LE(1, 32); // bits per sample
  fmt.writeBigUInt64LE(BigInt(data.length * 8), 36);
  fmt.writeUInt32LE(4096, 44); // block size per channel

  const head = Buffer.alloc(28);
  head.write('DSD ', 0, 'latin1');
  head.writeBigUInt64LE(28n, 4);
  head.writeBigUInt64LE(BigInt(28 + 52 + 12 + data.length), 12);

  const chunk = Buffer.alloc(12);
  chunk.write('data', 0, 'latin1');
  chunk.writeBigUInt64LE(BigInt(12 + data.length), 4);

  return Buffer.concat([head, fmt, chunk, data]);
}

async function ffmpeg(args) {
  const bin = ffmpegPath();
  await runProcess(bin, ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
}

// ---------------------------------------------------------------------------
// Kindle fixtures
// ---------------------------------------------------------------------------

/**
 * Minimal PalmDOC compressor (LZ77): emits literal groups plus back-references
 * for repeats, which is exactly what the reader's decoder has to undo.
 */
function palmDocEncode(input) {
  const out = [];
  const literals = [];
  const flush = () => {
    while (literals.length) {
      const chunk = literals.splice(0, 8);
      out.push(chunk.length, ...chunk); // 0x01-0x08: this many literal bytes follow
    }
  };

  let i = 0;
  while (i < input.length) {
    let bestLength = 0;
    let bestDistance = 0;
    const from = Math.max(0, i - 2047);
    for (let j = i - 3; j >= from; j -= 1) {
      let length = 0;
      while (length < 10 && i + length < input.length && input[j + length] === input[i + length]) length += 1;
      if (length > bestLength) {
        bestLength = length;
        bestDistance = i - j;
        if (length === 10) break;
      }
    }
    if (bestLength >= 3) {
      flush();
      const value = (bestDistance << 3) | (bestLength - 3);
      out.push(0x80 | (value >> 8), value & 0xff);
      i += bestLength;
    } else {
      literals.push(input[i]);
      i += 1;
    }
  }
  flush();
  return Buffer.from(out);
}

/**
 * The HUFF and CDIC records for a book using HUFF/CDIC compression.
 *
 * The tables here are degenerate but valid: every byte is an eight-bit code and
 * every code points at a one-byte dictionary phrase. That makes the compressed
 * payload byte-for-byte identical to the plain text, which is what makes it a
 * useful test — a decoder that mishandles the code-length tables, the code
 * arithmetic or the CDIC phrase offsets produces garbage rather than
 * accidentally working.
 *
 * Layout follows calibre's huffcdic.py and KindleUnpack: a 24-byte HUFF header
 * holding two table offsets, a 256-entry table indexed by the first input byte
 * (bit 7 "found", bits 0-4 code length, bits 8+ value) and a second table of
 * per-code-length (mincode, maxcode) pairs.
 */
function buildHuffCdic() {
  const HEADER = 24;
  const table1 = Buffer.alloc(256 * 4);
  const table2 = Buffer.alloc(32 * 8);
  const table1At = HEADER;
  const table2At = table1At + table1.length;

  for (let b = 0; b < 256; b += 1) {
    const index = b; // dictionary phrase b expands to the single byte b
    const value = index + b; // the decoder recovers index as value - code
    table1.writeUInt32BE((0x80 | 8 | (value << 8)) >>> 0, b * 4);
  }
  // Every code is eight bits long, so only that row of the second table (the
  // one for code length 8) ever has to mean anything.
  table2.writeUInt32BE(0, 7 * 8);
  table2.writeUInt32BE(0xffffffff, 7 * 8 + 4);

  const huff = Buffer.alloc(HEADER);
  huff.write('HUFF', 0, 'latin1');
  huff.writeUInt32BE(HEADER, 4);
  huff.writeUInt32BE(table1At, 8);
  huff.writeUInt32BE(table2At, 12);

  const count = 256;
  const offsets = Buffer.alloc(count * 2);
  const phrases = [];
  // Offsets are relative to the record body, so they start after the offset
  // table itself.
  let cursor = offsets.length;
  for (let b = 0; b < count; b += 1) {
    offsets.writeUInt16BE(cursor, b * 2);
    // A phrase is a 16-bit word (high bit: already expanded; low 15 bits:
    // length) followed by its bytes.
    const phrase = Buffer.from([0x80, 1, b]);
    phrases.push(phrase);
    cursor += phrase.length;
  }
  const cdicHead = Buffer.alloc(16);
  cdicHead.write('CDIC', 0, 'latin1');
  cdicHead.writeUInt32BE(16, 4); // header length
  cdicHead.writeUInt32BE(count, 8); // total phrases in the book
  cdicHead.writeUInt32BE(8, 12); // bits used to select an entry per record

  return {
    huffRecord: Buffer.concat([huff, table1, table2]),
    cdicRecord: Buffer.concat([cdicHead, offsets, ...phrases]),
  };
}

/**
 * One MOBI part: its header record and its PalmDOC text records, kept apart
 * because a combo file holds two parts in one record list.
 */
function mobiPart({ html, title = 'Sample Book', author = 'A. Writer', encryption = 0, compression = 2, version = 6, boundary = null }) {
  const textBytes = Buffer.from(html, 'utf8');
  const blocks = [];
  for (let i = 0; i < textBytes.length; i += 4096) {
    const block = textBytes.subarray(i, i + 4096);
    blocks.push(compression === 2 ? palmDocEncode(block) : block);
  }

  const exthRecords = [];
  const addExth = (type, value) => {
    const data = Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8');
    const record = Buffer.alloc(8 + data.length);
    record.writeUInt32BE(type, 0);
    record.writeUInt32BE(8 + data.length, 4);
    data.copy(record, 8);
    exthRecords.push(record);
  };
  addExth(100, author);
  addExth(503, title);
  // Type 121 is the record index where the KF8 part begins. Only the MOBI 6
  // header carries it, which is exactly what makes a file a combo.
  if (boundary !== null) {
    const at = Buffer.alloc(4);
    at.writeUInt32BE(boundary, 0);
    addExth(121, at);
  }
  const exthBody = Buffer.concat(exthRecords);
  const exth = Buffer.alloc(12 + exthBody.length);
  exth.write('EXTH', 0, 'latin1');
  exth.writeUInt32BE(12 + exthBody.length, 4);
  exth.writeUInt32BE(exthRecords.length, 8);
  exthBody.copy(exth, 12);

  // MOBI header fields are offsets from the start of record 0, so 16 is
  // subtracted here because this buffer starts at the 'MOBI' magic.
  const mobi = Buffer.alloc(232);
  mobi.write('MOBI', 0, 'latin1');
  mobi.writeUInt32BE(232, 4);
  mobi.writeUInt32BE(2, 8); // type: book
  mobi.writeUInt32BE(65001, 12); // UTF-8
  mobi.writeUInt32BE(4242, 16);
  mobi.writeUInt32BE(version, 20);
  mobi.writeUInt32BE(0xffffffff, 92); // first resource record
  mobi.writeUInt32BE(0xffffffff, 96); // first HUFF record
  mobi.writeUInt32BE(0, 100); // HUFF record count
  mobi.writeUInt32BE(0x40, 112); // has EXTH
  mobi.writeUInt32BE(0xffffffff, 152); // DRM offset
  mobi.writeUInt32BE(0xffffffff, 156); // DRM count
  mobi.writeUInt32BE(0, 224); // trailing entry flags

  const titleBytes = Buffer.from(title, 'utf8');
  const exthOffset = 16 + mobi.length; // 248
  mobi.writeUInt32BE(exthOffset + exth.length, 68); // title offset
  mobi.writeUInt32BE(titleBytes.length, 72); // title length

  const palmdoc = Buffer.alloc(16);
  palmdoc.writeUInt16BE(compression, 0);
  palmdoc.writeUInt32BE(textBytes.length, 4);
  palmdoc.writeUInt16BE(blocks.length, 8);
  palmdoc.writeUInt16BE(4096, 10);
  palmdoc.writeUInt16BE(encryption, 12);

  // HUFF/CDIC keeps its tables and phrase dictionary in records *after* the
  // text, and the MOBI header says where that run starts.
  const extra = [];
  if (compression === 17480) {
    const { huffRecord, cdicRecord } = buildHuffCdic();
    mobi.writeUInt32BE(1 + blocks.length, 96); // first HUFF record (record offset 112)
    mobi.writeUInt32BE(2, 100); // HUFF record count: the HUFF record plus one CDIC
    extra.push(huffRecord, cdicRecord);
  }

  return { headerRecord: Buffer.concat([palmdoc, mobi, exth, titleBytes]), blocks, extra };
}

/** Lay records out as a Palm database. */
function assemblePdb(records) {
  const headerSize = 78 + records.length * 8 + 2;
  const offsets = [];
  let cursor = headerSize;
  for (const record of records) {
    offsets.push(cursor);
    cursor += record.length;
  }

  const pdb = Buffer.alloc(headerSize);
  pdb.write('KindleSample', 0, 'latin1');
  pdb.writeUInt32BE(Math.floor(Date.now() / 1000), 40);
  pdb.write('BOOK', 60, 'latin1');
  pdb.write('MOBI', 64, 'latin1');
  pdb.writeUInt16BE(records.length, 76);
  offsets.forEach((offset, i) => pdb.writeUInt32BE(offset, 78 + i * 8));

  return Buffer.concat([pdb, ...records]);
}

/**
 * Write a small but structurally real Kindle book (Palm database + MOBI header
 * + EXTH metadata + PalmDOC text records).
 */
function buildMobi(opts) {
  const { headerRecord, blocks, extra } = mobiPart(opts);
  return assemblePdb([headerRecord, ...blocks, ...extra]);
}

/**
 * A combo file: a MOBI 6 part whose EXTH points at a KF8 part later in the same
 * record list. The reader has to serve the modern part, and the boundary index
 * is the only thing that says where that part begins.
 */
function buildComboMobi({ html, title, author, kf8Html, kf8Title }) {
  const older = mobiPart({ html, title, author, version: 6 });
  const boundary = 1 + older.blocks.length;
  const first = mobiPart({ html, title, author, version: 6, boundary });
  if (first.blocks.length !== older.blocks.length) {
    throw new Error('the boundary was computed from a different block count');
  }
  const modern = mobiPart({ html: kf8Html, title: kf8Title, author, version: 8 });
  return assemblePdb([first.headerRecord, ...first.blocks, modern.headerRecord, ...modern.blocks]);
}

/**
 * A minimal uncompressed RGB Photoshop document (8BPS): header, three empty
 * sections and raw planar R, G, B samples. ffmpeg has a PSD decoder but no
 * encoder in this build, so a real file has to be written by hand.
 */
function buildPsd(width = 32, height = 24) {
  const header = Buffer.alloc(26);
  header.write('8BPS', 0, 'latin1');
  header.writeUInt16BE(1, 4); // version
  header.writeUInt16BE(3, 12); // channels
  header.writeUInt32BE(height, 14);
  header.writeUInt32BE(width, 18);
  header.writeUInt16BE(8, 22); // depth
  header.writeUInt16BE(3, 24); // colour mode: RGB
  const empty = Buffer.alloc(12); // colour mode, image resources, layer info lengths
  const compression = Buffer.alloc(2); // raw
  const plane = Buffer.alloc(width * height);
  for (let i = 0; i < plane.length; i += 1) plane[i] = (i * 7) & 0xff;
  return Buffer.concat([header, empty, compression, plane, plane, plane]);
}

/** A tiny XPM picture (text): 8×8 in four colours. */
const XPM_SAMPLE = [
  '/* XPM */',
  'static char *sample[] = {',
  '"8 8 4 1",',
  '"a c #0f172a",',
  '"b c #38bdf8",',
  '"c c #f472b6",',
  '"d c #f8fafc",',
  '"aaaabbbb",',
  '"aaabbbcc",',
  '"aabbbccc",',
  '"abbbcccd",',
  '"bbbcccdd",',
  '"bbcccddd",',
  '"bcccdddd",',
  '"cccddddd"',
  '};',
  '',
].join('\n');

/** A tiny OpenDocument Presentation (.odp) with two slides and words. */
async function buildOdp() {
  const JSZip = require('jszip');
  const zip = new JSZip();
  zip.file('mimetype', 'application/vnd.oasis.opendocument.presentation');
  zip.file(
    'content.xml',
    '<?xml version="1.0" encoding="UTF-8"?>' +
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" ' +
      'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" ' +
      'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" office:version="1.3">' +
      '<office:body><office:presentation>' +
      '<draw:page draw:name="Welcome"><draw:frame><draw:text-box>' +
      '<text:p>Hello from a presentation</text:p><text:p>Second bullet</text:p>' +
      '</draw:text-box></draw:frame></draw:page>' +
      '<draw:page draw:name="Second slide"><draw:frame><draw:text-box>' +
      '<text:p>The last word</text:p>' +
      '</draw:text-box></draw:frame></draw:page>' +
      '</office:presentation></office:body></office:document-content>'
  );
  zip.file('META-INF/manifest.xml', '<?xml version="1.0"?><manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0"/>');
  await fsp.writeFile(path.join(FIX, 'slides.odp'), await zip.generateAsync({ type: 'nodebuffer', compression: 'STORE' }));
}

async function buildFixtures() {
  const sharp = require('sharp');
  await fsp.mkdir(FIX, { recursive: true });
  await fsp.mkdir(OUT, { recursive: true });

  // --- images ---
  const svgSource = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200">
  <rect width="320" height="200" fill="#0f172a"/>
  <circle cx="90" cy="100" r="55" fill="#38bdf8"/>
  <rect x="170" y="45" width="110" height="110" rx="14" fill="#f472b6"/>
</svg>`;
  await fsp.writeFile(path.join(FIX, 'logo.svg'), svgSource);
  await sharp(Buffer.from(svgSource)).png().toFile(path.join(FIX, 'sample.png'));
  await sharp(Buffer.from(svgSource)).jpeg({ quality: 90 }).toFile(path.join(FIX, 'sample.jpg'));
  // Pictures for the OCR checks: one with clear words, one blank.
  const ocrSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="220">
  <rect width="100%" height="100%" fill="#ffffff"/>
  <text x="40" y="140" font-family="Arial, Helvetica, sans-serif" font-size="72" font-weight="700" fill="#000000">Omnicast OCR Test 2026</text>
</svg>`;
  await sharp(Buffer.from(ocrSvg)).png().toFile(path.join(FIX, 'ocr-text.png'));
  await sharp({ create: { width: 320, height: 200, channels: 3, background: '#ffffff' } }).png().toFile(path.join(FIX, 'ocr-blank.png'));
  await sharp(Buffer.from(svgSource)).flatten({ background: '#ffffff' }).toFile(path.join(FIX, 'sample.tiff'));

  // Read-only raster sources: Photoshop (ffmpeg decodes it, no encoder here),
  // XPM and an animated PNG with an acTL chunk.
  await fsp.writeFile(path.join(FIX, 'sample.psd'), buildPsd());
  await fsp.writeFile(path.join(FIX, 'sample.xpm'), XPM_SAMPLE);
  await ffmpeg(['-f', 'lavfi', '-i', 'testsrc=duration=0.4:size=64x48:rate=5', '-plays', '0', '-f', 'apng', path.join(FIX, 'anim.apng')]);

  // High dynamic range rasters. libvips in this build has no reader for either,
  // so they exist to prove the ffmpeg path works in both directions.
  await ffmpeg(['-i', path.join(FIX, 'sample.png'), '-frames:v', '1', path.join(FIX, 'sample.exr')]);
  await ffmpeg(['-i', path.join(FIX, 'sample.png'), '-frames:v', '1', path.join(FIX, 'sample.hdr')]);

  // A high-contrast image traces well.
  await sharp({ create: { width: 240, height: 240, channels: 3, background: '#ffffff' } })
    .composite([
      {
        input: Buffer.from(
          `<svg width="240" height="240"><circle cx="120" cy="120" r="80" fill="#000000"/></svg>`
        ),
        top: 0,
        left: 0,
      },
    ])
    .png()
    .toFile(path.join(FIX, 'trace.png'));

  // --- media ---
  await ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.5', '-c:a', 'pcm_s16le', path.join(FIX, 'tone.wav')]);
  await ffmpeg([
    '-f', 'lavfi', '-i', 'testsrc=duration=1.5:size=320x240:rate=15',
    '-f', 'lavfi', '-i', 'sine=frequency=330:duration=1.5',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest',
    path.join(FIX, 'clip.mp4'),
  ]);

  // Lossless and legacy audio the bundled encoder set really has.
  await ffmpeg(['-i', path.join(FIX, 'tone.wav'), '-c:a', 'wavpack', path.join(FIX, 'tone.wv')]);
  await ffmpeg(['-i', path.join(FIX, 'tone.wav'), '-c:a', 'tta', path.join(FIX, 'tone.tta')]);
  await ffmpeg(['-i', path.join(FIX, 'tone.wav'), '-c:a', 'pcm_s16le', path.join(FIX, 'tone.caf')]);
  await ffmpeg([
    '-i', path.join(FIX, 'tone.wav'), '-c:a', 'libspeex', '-ar', '16000', '-ac', '1',
    path.join(FIX, 'tone.spx'),
  ]);
  // ffmpeg has no DSD encoder, so the one DSD fixture is written by hand. A
  // decoder that gets the chunk layout wrong produces no audio at all.
  await fsp.writeFile(path.join(FIX, 'silence.dsf'), buildDsf());

  // Next-generation codecs in an IVF container.
  await ffmpeg([
    '-i', path.join(FIX, 'clip.mp4'), '-c:v', 'libaom-av1', '-b:v', '0', '-crf', '40',
    '-cpu-used', '8', '-pix_fmt', 'yuv420p', '-f', 'ivf', path.join(FIX, 'clip.av1'),
  ]);
  await ffmpeg([
    '-i', path.join(FIX, 'clip.mp4'), '-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', '40',
    '-pix_fmt', 'yuv420p', '-f', 'ivf', path.join(FIX, 'clip.vp9'),
  ]);

  // --- text + data ---
  await fsp.writeFile(
    path.join(FIX, 'readme.md'),
    [
      '# Omnicast',
      '',
      'A **desktop** converter with `engines`.',
      '',
      '## Features',
      '',
      '- Chained conversions',
      '- Batch queue',
      '- *Real* PDF layout',
      '',
      '| Format | Engine |',
      '| --- | --- |',
      '| image | sharp |',
      '| audio | ffmpeg |',
      '',
      '```js',
      'convert("a.docx", "pdf")',
      '```',
      '',
      '> Offline by default.',
      '',
    ].join('\n')
  );
  await fsp.writeFile(
    path.join(FIX, 'page.html'),
    `<!doctype html><html><head><meta charset="utf-8"><title>Page</title></head><body>
<h1>Hello</h1><p>A paragraph with <strong>bold</strong> and <em>italic</em>.</p>
<ul><li>One</li><li>Two</li></ul>
<table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>
</body></html>`
  );
  await fsp.writeFile(path.join(FIX, 'notes.txt'), 'Plain text notes.\nSecond line.\n\nNew paragraph.\n');
  await fsp.writeFile(
    path.join(FIX, LAYOUT),
    [
      '# Binder',
      '',
      'A first paragraph with **bold** and *italic* words.',
      '',
      'A second paragraph, plain.',
      '',
      '## Sections',
      '',
      '- alpha',
      '- beta',
      '- gamma',
      '',
      '1. first',
      '2. second',
      '',
      '> A quoted line of wisdom.',
      '',
      '| Name | Size |',
      '| --- | --- |',
      '| spine | 12mm |',
      '| boards | 2mm |',
      '',
      '```js',
      'bind("book.pdf")',
      '```',
      '',
      '---',
      '',
      'A closing paragraph.',
      '',
    ].join('\n')
  );
  await fsp.writeFile(
    path.join(FIX, 'people.csv'),
    'name,age,city\nAda,36,London\nGrace,45,New York\nAlan,41,"Cambridge, UK"\n'
  );
  await fsp.writeFile(
    path.join(FIX, 'config.json'),
    JSON.stringify({ name: 'omnicast', version: 1, nested: { enabled: true, list: [1, 2, 3] }, tags: ['a', 'b'] }, null, 2)
  );
  await fsp.writeFile(path.join(FIX, 'settings.yaml'), 'title: Demo\nitems:\n  - one\n  - two\nnested:\n  deep: true\n');
  await fsp.writeFile(path.join(FIX, 'feed.xml'), '<?xml version="1.0"?><catalog><book id="1"><title>A</title></book><book id="2"><title>B</title></book></catalog>');
  await fsp.writeFile(
    path.join(FIX, 'captions.srt'),
    '1\n00:00:01,000 --> 00:00:03,000\nHello world\n\n2\n00:00:04,000 --> 00:00:06,500\nSecond line\n'
  );

  // A scene-release subtitle: CRLF endings, the ASS positioning blocks that
  // "YIFY"-style rips are full of, italics inside a cue, a cue that is nothing
  // but a positioning block, and a cue that wraps onto two lines.
  const releaseSubs = [
    '1\r\n00:00:01,000 --> 00:00:03,000\r\n{\\an8}<i>Katniss</i>, it is a great honour.\r\n',
    '2\r\n00:00:45,500 --> 00:00:48,250\r\n{\\an8\\i1}May the odds be ever\r\nin your favour.\r\n',
    '3\r\n01:02:03,000 --> 01:02:05,000\r\n{\\an8}\r\n',
  ].join('\r\n');
  await fsp.writeFile(path.join(FIX, RELEASE_SRT), releaseSubs);
  // The same cues under an extension that says nothing at all.
  await fsp.writeFile(path.join(FIX, 'hunger-games-captions.txt'), releaseSubs);

  // --- movie files ---------------------------------------------------------
  // A Blu-ray style remux: 10-bit HDR HEVC, DD+ 5.1 plus a second audio track
  // and a subtitle track.
  await fsp.writeFile(path.join(FIX, 'movie-subs.srt'), '1\n00:00:00,100 --> 00:00:00,800\nA spoken line\n');
  const hdrSrc = path.join(FIX, 'hdr-source.mkv');
  await ffmpeg([
    '-f', 'lavfi', '-i', 'testsrc2=duration=1:size=320x240:rate=24000/1001',
    '-f', 'lavfi', '-i', 'anoisesrc=d=1:c=pink',
    '-f', 'lavfi', '-i', 'sine=frequency=330:duration=1',
    '-map', '0:v', '-map', '1:a', '-map', '2:a', '-ac:a:0', '6',
    '-c:v', 'libx265', '-pix_fmt', 'yuv420p10le',
    '-x265-params',
    'log-level=error:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc:master-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,1):max-cll=1000,400',
    '-c:a:0', 'eac3', '-b:a:0', '384k', '-c:a:1', 'ac3', '-b:a:1', '192k',
    hdrSrc,
  ]);
  await ffmpeg([
    '-i', hdrSrc, '-i', path.join(FIX, 'movie-subs.srt'),
    '-map', '0:v', '-map', '0:a', '-map', '1:0',
    '-c', 'copy', '-c:s', 'srt',
    '-metadata:s:a:0', 'language=eng', '-metadata:s:a:1', 'language=eng',
    path.join(FIX, REMUX),
  ]);
  await fsp.rm(hdrSrc, { force: true });

  // The same movie as it sits on a disc: BDMV/STREAM with the feature clip and
  // a much smaller menu clip, so the wrong one is easy to spot.
  const streamDir = path.join(DISC, 'BDMV', 'STREAM');
  await fsp.mkdir(streamDir, { recursive: true });
  await fsp.mkdir(path.join(DISC, 'BDMV', 'PLAYLIST'), { recursive: true });
  const menu = path.join(streamDir, '00002.m2ts');
  await ffmpeg([
    '-i', path.join(FIX, REMUX), '-map', '0:v:0?', '-map', '0:a:0?', '-sn', '-dn',
    '-c:v', 'libx264', '-preset', 'veryfast', '-c:a', 'aac', '-pix_fmt', 'yuv420p', menu,
  ]);
  const menuBytes = await fsp.readFile(menu);
  await fsp.writeFile(path.join(streamDir, '00001.m2ts'), Buffer.concat([menuBytes, menuBytes, menuBytes]));

  // --- the other subtitle dialects -----------------------------------------
  // Written by ffmpeg from the SubRip fixture where it can be, so the parser is
  // tested against a file it did not produce.
  await ffmpeg(['-i', path.join(FIX, 'captions.srt'), path.join(FIX, 'captions.ass')]);
  await fsp.writeFile(
    path.join(FIX, 'captions.sbv'),
    '0:00:01.000,0:00:03.000\nHello world\n\n0:00:04.000,0:00:06.500\nSecond line\n'
  );
  await fsp.writeFile(path.join(FIX, 'captions.lrc'), '[00:01.00]Hello world\n[00:04.00]Second line\n');
  await fsp.writeFile(
    path.join(FIX, 'captions.smi'),
    '<SAMI><HEAD><TITLE>Captions</TITLE></HEAD><BODY>\n' +
      '<SYNC Start=1000><P Class=ENCC>Hello world\n<SYNC Start=3000><P Class=ENCC>&nbsp;\n' +
      '<SYNC Start=4000><P Class=ENCC>Second line\n<SYNC Start=6500><P Class=ENCC>&nbsp;\n' +
      '</BODY></SAMI>\n'
  );

  // A comic archive: three pages, named so a plain alphabetical sort would put
  // page 10 before page 2.
  const comic = new (require('jszip'))();
  for (const page of ['page-1.png', 'page-2.png', 'page-10.png']) {
    const buf = await sharp({ create: { width: 140, height: 190, channels: 3, background: '#141b28' } })
      .png()
      .toBuffer();
    comic.file(page, buf);
  }
  await fsp.writeFile(path.join(FIX, 'comic.cbz'), await comic.generateAsync({ type: 'nodebuffer' }));

  // An OpenDocument Presentation with two slides.
  await buildOdp();

  // --- Kindle books --------------------------------------------------------
  const KINDLE_HTML = [
    '<html><head><title>Sample</title><style>body{color:red}</style></head><body>',
    '<h1>Chapter One</h1>',
    '<p>It was the best of times, it was the worst of times.</p>',
    '<p>the quick brown fox jumps over the lazy dog.</p>',
    '<p>the quick brown fox jumps over the lazy dog.</p>',
    '<p>the quick brown fox jumps over the lazy dog.</p>',
    '</body></html>',
  ].join('\n');
  await fsp.writeFile(path.join(FIX, 'kindle-sample.mobi'), buildMobi({ html: KINDLE_HTML, title: 'Sample Book', author: 'A. Writer' }));
  await fsp.writeFile(path.join(FIX, 'kindle-plain.mobi'), buildMobi({ html: KINDLE_HTML, compression: 1 }));
  // The old Amazon extension: same container as a MOBI book, and the older
  // .azw files people still have on disk are exactly this.
  await fsp.writeFile(path.join(FIX, 'kindle-old.azw'), buildMobi({ html: KINDLE_HTML, title: 'Old AZW Book' }));
  await fsp.writeFile(path.join(FIX, 'kindle-locked.azw3'), buildMobi({ html: KINDLE_HTML, encryption: 2 }));
  // A book whose markup is nested thousands of elements deep. Some conversion
  // tools really do emit this, and it is more than a recursive DOM walk can
  // survive, so the reader has to fall back rather than fail.
  const deepHtml = `${'<div>'.repeat(4000)}<h2>Deep heading</h2><p>The text that must survive.</p>${'</div>'.repeat(4000)}`;
  await fsp.writeFile(path.join(FIX, 'kindle-deep.mobi'), buildMobi({ html: deepHtml, title: 'Deep Book' }));
  await fsp.writeFile(path.join(FIX, 'kindle-kf8.azw3'), buildMobi({ html: KINDLE_HTML, version: 8, title: 'KF8 Book' }));
  await fsp.writeFile(
    path.join(FIX, 'kindle-huff.mobi'),
    buildMobi({ html: KINDLE_HTML, compression: 17480, title: 'Huffman Book' })
  );
  // A Kindle book whose extension has been lost: only the container says what it is.
  await fsp.copyFile(path.join(FIX, 'kindle-kf8.azw3'), path.join(FIX, 'hunger-games-book.dat'));
  // A combo MOBI 6 + KF8 file: two books in one container. The reader has to
  // switch to the part the MOBI 6 header's boundary record points at, and
  // resolving that wrongly once handed the whole file to the LZ77 decompressor.
  await fsp.writeFile(
    path.join(FIX, 'kindle-combo.mobi'),
    buildComboMobi({
      html: '<html><body><h1>Older part</h1><p>The older MOBI six text.</p></body></html>',
      title: 'Combo Book Old',
      author: 'A. Writer',
      kf8Html: '<html><body><h1>Modern part</h1><p>The KF8 text that must be read.</p></body></html>',
      kf8Title: 'Combo Book Modern',
    })
  );

  process.stdout.write('Fixtures built.\n');
}


module.exports = { ROOT, FIX, OUT, REMUX, DISC, RELEASE_SRT, LAYOUT, buildFixtures, ffmpeg, buildDsf, buildPsd, XPM_SAMPLE, buildOdp, buildMobi, mobiPart, assemblePdb, buildComboMobi };
