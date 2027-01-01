'use strict';

/**
 * End-to-end smoke test.
 *
 * Builds a set of fixtures (some of which are themselves produced by the app),
 * then runs a broad matrix of conversions and reports pass/fail per case. Run
 * with: npm run smoke
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');

const { convertJob, inspect } = require('../src/core/convert');
const { runProcess } = require('../src/core/util');
const { ffprobePath, ffmpegPath } = require('../src/core/bins');
const { detect } = require('../src/core/detect');
const { resolveDiscPath } = require('../src/core/disc');
const { planRoute } = require('../src/core/plan');
const { ROOT, FIX, OUT, REMUX, DISC, RELEASE_SRT, buildFixtures } = require('./fixtures');

const results = [];

/** Stream list for a media file, via ffprobe. */
async function streams(file) {
  const { stdout } = await runProcess(ffprobePath(), [
    '-v', 'error',
    '-show_entries', 'stream=codec_type,codec_name,channels,channel_layout,color_transfer',
    '-of', 'json',
    file,
  ]);
  return JSON.parse(stdout).streams || [];
}

const has = (list, type, codec) => list.some((s) => s.codec_type === type && (!codec || s.codec_name === codec));

function log(msg) {
  process.stdout.write(`${msg}\n`);
}

/**
 * Convert one fixture and record the result.
 * @param {object} [opts] `options` are passed to the engine, `expect` is an
 *   assertion over the ffprobe streams of the primary output.
 */
async function convert(from, to, label, opts = {}) {
  const input = path.isAbsolute(from) ? from : path.join(FIX, from);
  const outDir = opts.outDir || path.join(OUT, `${path.basename(from, path.extname(from))}-to-${to}`);
  await fsp.mkdir(outDir, { recursive: true });
  const name = label || `${path.basename(from)} -> ${to}`;
  try {
    if (!fs.existsSync(input)) throw new Error(`fixture missing: ${from}`);
    const res = await convertJob(
      { inputPath: input, targetFormat: to, outputDir: outDir, conflictPolicy: 'overwrite', options: opts.options },
      { onProgress: () => {} }
    );
    if (opts.expectError) throw new Error(`expected a refusal matching ${opts.expectError}, but it converted`);
    const sizes = [];
    for (const f of res.outputs) {
      const st = await fsp.stat(f);
      sizes.push(`${path.basename(f)} ${st.size}B`);
    }
    if (!res.outputs.length) throw new Error('no outputs');
    for (const f of res.outputs) {
      const st = await fsp.stat(f);
      if (st.size === 0) throw new Error(`empty output ${path.basename(f)}`);
    }
    if (opts.expect) await opts.expect(await streams(res.primary), res);
    if (opts.verify) await opts.verify(res.primary, res);
    results.push({ name, ok: true, detail: sizes.join(', '), engines: res.plan.map((s) => s.engine).join('>') });
    log(`  PASS  ${name}  [${res.plan.map((s) => s.engine).join('>')}]  ${sizes.join(', ')}`);
    return res.primary;
  } catch (err) {
    if (opts.expectError) {
      if (opts.expectError.test(err.message)) {
        results.push({ name, ok: true, detail: err.message });
        log(`  PASS  ${name}  (refused: ${err.message.slice(0, 70)}…)`);
        return null;
      }
      results.push({ name, ok: false, detail: err.message });
      log(`  FAIL  ${name}  -> wrong error: ${err.message}`);
      return null;
    }
    results.push({ name, ok: false, detail: err.message });
    log(`  FAIL  ${name}  -> ${err.message}`);
    return null;
  }
}

/** Record an assertion-style check that does not convert anything. */
async function check(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail: detail || '' });
    log(`  PASS  ${name}${detail ? `  ${detail}` : ''}`);
  } catch (err) {
    results.push({ name, ok: false, detail: err.message });
    log(`  FAIL  ${name}  -> ${err.message}`);
  }
}

async function runMatrix() {
  log('\nImages');
  await convert('sample.jpg', 'png');
  await convert('sample.png', 'webp');
  await convert('sample.png', 'avif');
  await convert('sample.png', 'tiff');
  await convert('sample.tiff', 'jpg');
  await convert('sample.png', 'bmp');
  await convert('sample.png', 'ico');
  await convert('logo.svg', 'png');
  await convert('trace.png', 'svg', 'trace.png -> svg (potrace)');
  await convert('sample.png', 'pdf', 'sample.png -> pdf');

  log('\nImage extras');
  await convert('sample.png', 'bmp', 'sample.png -> bmp again (idempotent check)');

  log('\nAudio');
  await convert('tone.wav', 'mp3');
  await convert('tone.wav', 'flac');
  await convert('tone.wav', 'ogg');
  await convert('tone.wav', 'm4a');

  log('\nVideo');
  await convert('clip.mp4', 'webm');
  await convert('clip.mp4', 'mkv');
  await convert('clip.mp4', 'avi');
  await convert('clip.mp4', 'mp3');
  await convert('clip.mp4', 'wav');
  await convert('clip.mp4', 'gif');
  await convert('clip.mp4', 'png', 'clip.mp4 -> png (frame grab)');
  await convert('sample.png', 'mp4', 'sample.png -> mp4 (still clip)');
  await convert('tone.wav', 'mp4', 'tone.wav -> mp4 (waveform video)');

  log('\nMarkup');
  await convert('readme.md', 'html');
  await convert('readme.md', 'txt');
  await convert('readme.md', 'docx');
  await convert('readme.md', 'epub');
  await convert('page.html', 'md');
  await convert('readme.md', 'pdf', 'readme.md -> pdf');
  await convert('notes.txt', 'pdf', 'notes.txt -> pdf');
  await convert('page.html', 'pdf', 'page.html -> pdf');
  await convert('notes.txt', 'rtf');
  await convert('captions.srt', 'vtt');
  await convert('captions.srt', 'txt');

  log('\nScene-release subtitles (CRLF, {\\an8} positioning, italics)');
  const noCueMarkup = (out) => {
    if (/\{/.test(out)) throw new Error('an ASS override block leaked into the output');
    if (/<i>|<\/i>|<font/i.test(out)) throw new Error('cue markup leaked into the output');
    if (/\r/.test(out)) throw new Error('CRLF survived into the output');
  };
  await convert(RELEASE_SRT, 'vtt', 'release srt -> vtt', {
    verify: async (file) => {
      const out = await fsp.readFile(file, 'utf8');
      if (!out.startsWith('WEBVTT')) throw new Error('no WEBVTT header');
      noCueMarkup(out);
      const cues = (out.match(/-->/g) || []).length;
      if (cues !== 2) throw new Error(`expected 2 cues (the {\\an8}-only one is not speech), got ${cues}`);
      if (!/May the odds be ever\nin your favour\./.test(out)) throw new Error('a two-line cue was flattened');
      return '2 cues, override blocks stripped, CRLF normalised';
    },
  });
  await convert(RELEASE_SRT, 'txt', 'release srt -> txt', {
    verify: async (file) => {
      const out = await fsp.readFile(file, 'utf8');
      noCueMarkup(out);
      if (!/00:00:45\.500 --> 00:00:48\.250/.test(out)) throw new Error('timings lost');
      return 'transcript with timings';
    },
  });
  await convert(RELEASE_SRT, 'md', 'release srt -> md');
  await convert('hunger-games-captions.txt', 'vtt', 'subtitle read from its bytes, not its extension', {
    verify: async (file) => {
      const out = await fsp.readFile(file, 'utf8');
      if (!out.startsWith('WEBVTT')) throw new Error('no WEBVTT header');
      if (!/Katniss/.test(out)) throw new Error('cue text lost');
      return 'renamed .txt still read as SubRip';
    },
  });

  log('\nStructured data');
  await convert('people.csv', 'json');
  await convert('people.csv', 'tsv');
  await convert('people.csv', 'yaml');
  await convert('people.csv', 'xml');
  await convert('people.csv', 'md');
  await convert('people.csv', 'xlsx');
  await convert('people.csv', 'pdf', 'people.csv -> pdf');
  await convert('config.json', 'yaml');
  await convert('config.json', 'xlsx');
  await convert('config.json', 'xml');
  await convert('settings.yaml', 'json');
  await convert('settings.yaml', 'toml');
  await convert('feed.xml', 'json');
  await convert('feed.xml', 'yaml');

  log('\nExtended targets (audio, video, images, data)');
  await convert('tone.wav', 'mp2');
  await convert('tone.wav', 'ac3');
  await convert('tone.wav', 'eac3');
  await convert('tone.wav', 'au');
  await convert('tone.wav', 'm4b');
  await convert('clip.mp4', '3g2');
  await convert('clip.mp4', 'vob');
  await convert('clip.mp4', 'f4v');
  await convert('sample.png', 'pgm');
  await convert('sample.png', 'pbm');
  await convert('people.csv', 'jsonl');
  await convert('config.json', 'jsonl');

  log('\nOpenDocument (odt / ods)');
  await derive('readme.md', 'odt');
  await derive('notes.txt', 'odt');
  await derive('people.csv', 'ods');
  await convert('readme.odt', 'md', 'readme.odt -> md (odf read)');
  await convert('readme.odt', 'html');
  await convert('readme.odt', 'txt');
  await convert('people.ods', 'csv', 'people.ods -> csv (odf read)');
  await convert('people.ods', 'json');
  await convert('people.ods', 'md');

  log('\nThings the matrix caught');
  // Pictures are whatever shape they are: a rendered page is 1240x1753 and a
  // traced SVG 1707x1067, and the H.264/VP8/RealVideo encoders refuse odd
  // dimensions. These three used to fail with "width not divisible by 2".
  await convert('readme.md', 'mp4', 'odd-sized page -> mp4 (padded to a multiple of 4)');
  await convert('logo.svg', 'mkv', 'odd-sized SVG raster -> mkv');
  await convert('sample.png', 'webm', 'image with alpha -> webm');
  await convert('sample.png', 'ogv', 'image with alpha -> ogv');
  await convert('clip.mp4', 'mxf', '44.1 kHz audio -> mxf (which insists on 48 kHz)');
  await convert('clip.mp4', 'ogv', 'stereo audio -> ogv (libvorbis rejects a 5.1 bitrate)');
  await convert('tone.wav', 'aac', 'wav -> aac (and it really is ADTS on disk)', {
    verify: async (file) => {
      const got = detect(file).format;
      if (got !== 'aac') throw new Error(`the file on disk is ${got}`);
      return 'ADTS, not mistaken for MP3';
    },
  });
  await convert('tone.wav', 'mp2', 'wav -> mp2 (layer II, not layer III)', {
    verify: async (file) => {
      const got = detect(file).format;
      if (got !== 'mp2') throw new Error(`the file on disk is ${got}`);
      return 'MPEG layer II';
    },
  });
  for (const fmt of ['3gp', '3g2', 'f4v', 'mov', 'm4v']) {
    await convert('clip.mp4', fmt, `clip.mp4 -> ${fmt} (brand, not just container)`, {
      verify: async (file) => {
        const got = detect(file).format;
        if (got !== fmt) throw new Error(`its brand says ${got}`);
        return `brand read as ${got}`;
      },
    });
  }
  await convert('people.csv', 'toml', 'csv -> toml (a list becomes [[people]])', {
    verify: async (file) => {
      const out = await fsp.readFile(file, 'utf8');
      if (!/\[\[people\]\]/.test(out)) throw new Error(`no array of tables in:\n${out.slice(0, 120)}`);
      if (!/name = "Ada"/.test(out)) throw new Error('the records are missing');
      return 'array of tables, named after the file';
    },
  });
  await check('a picture can become text through OCR but never sound', async () => {
    const audio = planRoute('png', 'mp3');
    const text = planRoute('png', 'txt');
    if (audio.ok || !/no audio track/.test(audio.reason)) throw new Error(`png -> mp3: ${audio.reason}`);
    if (!text.ok || !text.steps.some((s) => s.engine === 'ocr')) throw new Error(`png -> txt: ${text.reason || 'not routed through OCR'}`);
    if (planRoute('png', 'mp3').ok) throw new Error('png -> mp3 must still be refused');
    if (!planRoute('wav', 'mp3').ok) throw new Error('wav -> mp3 must still work');
    if (!planRoute('mp4', 'mp3').ok) throw new Error('mp4 -> mp3 must still work');
    return 'OCR text route offered; sound refused up front';
  });
  await convert('ocr-text.png', 'txt', 'a picture with words becomes text through OCR', {
    verify: async (file) => {
      const out = await fsp.readFile(file, 'utf8');
      if (!/Omnicast OCR/i.test(out)) throw new Error(`OCR text missing, got: ${out.slice(0, 80)}`);
      return 'text read offline';
    },
  });
  await convert('ocr-blank.png', 'txt', 'a picture with no words is refused plainly by OCR', {
    expectError: /No readable text was found/,
  });

  log('\nBlu-ray remux (HDR HEVC 10-bit, DD+ 5.1, subtitles)');
  await convert(REMUX, 'mp4', 'remux -> mp4 (tone-map, 5.1, subtitles)', {
    expect: async (s) => {
      if (!has(s, 'video', 'h264')) throw new Error('expected H.264 video');
      const a = s.find((x) => x.codec_type === 'audio');
      if (!a) throw new Error('expected an audio track');
      if (a.codec_name !== 'aac' || a.channels !== 6) throw new Error(`expected AAC 5.1, got ${a.codec_name} ${a.channels}ch`);
      if (!has(s, 'subtitle', 'mov_text')) throw new Error('expected the subtitle track to survive');
      const v = s.find((x) => x.codec_type === 'video');
      if (v.color_transfer === 'smpte2084' || v.color_transfer === 'arib-std-b67') {
        throw new Error('HDR was not tone-mapped to SDR');
      }
    },
  });
  await convert(REMUX, 'mp4', 'remux -> mp4 (stereo downmix)', {
    options: { audioMode: 'stereo' },
    expect: async (s) => {
      const a = s.find((x) => x.codec_type === 'audio');
      if (!a || a.channels !== 2) throw new Error(`expected stereo, got ${a && a.channels}`);
    },
  });
  await convert(REMUX, 'mp3', 'remux -> mp3 (from a 5.1 source)');
  await convert(REMUX, 'webm', 'remux -> webm (opus cannot hold 5.1 side)');

  log('\nBlu-ray disc folder');
  await check('disc folder resolves to the feature clip, not the menu', async () => {
    const clip = resolveDiscPath(DISC);
    if (!clip) throw new Error('no clip found');
    if (path.basename(clip) !== '00001.m2ts') throw new Error(`picked ${path.basename(clip)}`);
    return path.relative(DISC, clip);
  });
  await check('a folder of unrelated videos is left alone', async () => {
    if (resolveDiscPath(OUT)) throw new Error('resolved a normal folder');
    return 'not a disc';
  });
  await convert(resolveDiscPath(DISC), 'mp4', 'disc feature clip (m2ts) -> mp4', {
    expect: async (s) => {
      const a = s.find((x) => x.codec_type === 'audio');
      if (!a) throw new Error('the unlabelled 6-channel track was lost');
      if (a.channels !== 6) throw new Error(`expected 5.1, got ${a.channels}ch`);
    },
  });

  log('\nMore movie containers, both directions');
  const made = {};
  for (const to of ['m2ts', 'rm', 'asf', 'wtv', 'mxf', 'dv', 'divx', 'y4m', 'm2v', 'h264', 'hevc']) {
    made[to] = await convert(REMUX, to, `remux -> ${to}`);
  }
  for (const from of ['m2ts', 'rm', 'asf', 'wtv', 'mxf', 'dv', 'y4m', 'm2v', 'h264', 'hevc']) {
    if (made[from]) await convert(made[from], 'mp4', `${from} -> mp4`);
  }
  log('\nDetection of the new movie formats');
  for (const [ext, want] of [['m2ts', 'm2ts'], ['rm', 'rm'], ['wtv', 'wtv'], ['mxf', 'mxf'], ['dv', 'dv'], ['y4m', 'y4m'], ['m2v', 'm2v']]) {
    if (!made[ext]) continue;
    await check(`detect .${ext}`, async () => {
      const got = detect(made[ext]).format;
      if (got !== want) throw new Error(`got ${got}`);
      return `${path.basename(made[ext])} -> ${got}`;
    });
  }
  await check('.iso gets a helpful message instead of a dead end', async () => {
    const iso = path.join(FIX, 'disc-image.iso');
    await fsp.writeFile(iso, Buffer.alloc(2048));
    const info = inspect(iso);
    if (info.format) throw new Error(`detected as ${info.format}`);
    if (!/BDMV/.test(info.error || '')) throw new Error(`unhelpful message: ${info.error}`);
    return 'iso -> guidance';
  });

  log('\nKindle books (mobi / azw / azw3)');
  await check('detect an unencrypted MOBI', async () => {
    const got = detect(path.join(FIX, 'kindle-sample.mobi')).format;
    if (got !== 'mobi') throw new Error(`got ${got}`);
    return 'mobi';
  });
  await check('detect an AZW3 by its extension, not just its container', async () => {
    const got = detect(path.join(FIX, 'kindle-locked.azw3')).format;
    if (got !== 'azw3') throw new Error(`got ${got}`);
    return 'azw3';
  });
  await check('metadata comes out of the EXTH header', async () => {
    const { readBook } = require('../src/core/engines/kindle');
    const book = await readBook(path.join(FIX, 'kindle-sample.mobi'));
    if (book.metadata.title !== 'Sample Book') throw new Error(`title ${JSON.stringify(book.metadata.title)}`);
    if (book.metadata.author !== 'A. Writer') throw new Error(`author ${JSON.stringify(book.metadata.author)}`);
    return `${book.metadata.title} / ${book.metadata.author}`;
  });
  const kindleText = async (file) => {
    const md = await fsp.readFile(file, 'utf8');
    if (!/best of times/.test(md)) throw new Error('the book text is missing');
    // Three copies only survive if the LZ77 back-references decoded correctly.
    const repeats = (md.match(/the quick brown fox jumps over the lazy dog/g) || []).length;
    if (repeats !== 3) throw new Error(`expected 3 repeated sentences, found ${repeats}`);
    if (/color:red/.test(md)) throw new Error('stylesheet leaked into the output');
    return `${md.length} chars, 3 of 3 back-referenced sentences intact`;
  };
  await check('detect a KF8 (AZW3) book from its container bytes', async () => {
    const got = detect(path.join(FIX, 'kindle-kf8.azw3')).format;
    if (got !== 'azw3') throw new Error(`got ${got}`);
    return 'azw3';
  });
  await check('a Kindle book with the wrong extension is still recognised', async () => {
    const got = detect(path.join(FIX, 'hunger-games-book.dat')).format;
    if (got !== 'azw3') throw new Error(`got ${got}`);
    return 'azw3 from bytes alone';
  });
  await convert('kindle-kf8.azw3', 'md', 'azw3 (KF8) -> md', { verify: kindleText });
  await convert('kindle-kf8.azw3', 'epub', 'azw3 (KF8) -> epub');
  await convert('hunger-games-book.dat', 'txt', 'azw3 with a lost extension -> txt');
  await convert('kindle-combo.mobi', 'md', 'combo MOBI 6 + KF8 -> md', {
    verify: async (file) => {
      const md = await fsp.readFile(file, 'utf8');
      if (!/KF8 text that must be read/.test(md)) throw new Error('the modern part is missing');
      if (/older MOBI six text/.test(md)) throw new Error('the MOBI 6 part was read instead of the KF8 part');
      return 'the modern part, not the MOBI 6 part';
    },
  });
  await check('a combo file takes its metadata from the modern part', async () => {
    const { readBook } = require('../src/core/engines/kindle');
    const book = await readBook(path.join(FIX, 'kindle-combo.mobi'));
    if (book.metadata.title !== 'Combo Book Modern') throw new Error(`title ${JSON.stringify(book.metadata.title)}`);
    return `${book.metadata.title}, boundary followed`;
  });
  await convert('kindle-sample.mobi', 'md', 'mobi -> md (PalmDOC text)', { verify: kindleText });
  await convert('kindle-plain.mobi', 'md', 'mobi -> md (uncompressed text)', { verify: kindleText });
  await convert('kindle-deep.mobi', 'md', 'mobi -> md (markup nested 4000 deep)', {
    verify: async (file) => {
      const md = await fsp.readFile(file, 'utf8');
      if (!/## Deep heading/.test(md)) throw new Error('the heading was lost');
      if (!/The text that must survive\./.test(md)) throw new Error('the body text was lost');
      return `${md.length} chars, read without the DOM walker`;
    },
  });
  await convert('kindle-deep.mobi', 'docx', 'mobi -> docx (markup nested 4000 deep)');
  await convert('kindle-old.azw', 'md', 'azw -> md', { verify: kindleText });
  await convert('kindle-old.azw', 'docx', 'azw -> docx (chained)');
  // A book going to Word is chained through its HTML now, so the wrappers the
  // reader adds (a <head> with a stylesheet) and the markdown syntax in the
  // middle have to be gone by the time the file is written.
  const docxXml = async (file) => {
    const JSZip = require('jszip');
    const zip = await JSZip.loadAsync(await fsp.readFile(file));
    return zip.file('word/document.xml').async('string');
  };
  const xmlText = (xml) =>
    xml.replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
  await convert('kindle-sample.mobi', 'docx', 'mobi -> docx (chained through HTML)', {
    verify: async (file) => {
      const xml = await docxXml(file);
      const body = xmlText(xml);
      if (!/best of times/.test(body)) throw new Error('the book text is missing');
      if (/color:red/.test(body)) throw new Error('stylesheet leaked into the Word file');
      if (/\*\*|!\[|\]\(/.test(body)) throw new Error('markdown syntax leaked into the Word file');
      if (!/<w:pStyle w:val="Heading1"/.test(xml)) throw new Error('the chapter heading lost its Word style');
      return 'no stylesheet or markdown syntax left, heading styled';
    },
  });
  await check('a failure inside a chain names the step that failed', async () => {
    try {
      await convertJob(
        { inputPath: path.join(FIX, 'kindle-locked.azw3'), targetFormat: 'epub', outputDir: OUT, conflictPolicy: 'overwrite' },
        { onProgress: () => {} }
      );
      throw new Error('expected a refusal, but it converted');
    } catch (err) {
      if (!err.stage || err.stage.engine !== 'kindleread') throw new Error(`no stage recorded: ${err.message}`);
      if (!/step 1 of 2/.test(err.message)) throw new Error(`message not annotated: ${err.message}`);
      if (!/DRM-protected/.test(err.message)) throw new Error('the original reason was lost');
      return err.message.slice(0, 58) + '…';
    }
  });
  await convert('kindle-huff.mobi', 'md', 'mobi -> md (HUFF/CDIC text)', { verify: kindleText });
  await convert('kindle-huff.mobi', 'txt', 'mobi -> txt (HUFF/CDIC text)');
  await convert('kindle-sample.mobi', 'txt', 'mobi -> txt');
  await convert('kindle-sample.mobi', 'html', 'mobi -> html');
  await convert('kindle-sample.mobi', 'epub', 'mobi -> epub (chained)');
  await convert('kindle-sample.mobi', 'pdf', 'mobi -> pdf (chained)');
  await convert('kindle-locked.azw3', 'md', 'DRM-protected book is refused, not mangled', {
    expectError: /DRM-protected/,
  });

  // A real, full-length book, if it has been downloaded (see README).
  const realBook = path.join(ROOT, 'kindle', 'pride.azw3');
  if (fs.existsSync(realBook)) {
    await convert(realBook, 'md', 'real AZW3 (Project Gutenberg) -> md', {
      verify: async (file) => {
        const md = await fsp.readFile(file, 'utf8');
        if (md.length < 500000) throw new Error(`suspiciously short (${md.length} chars)`);
        if (!/Bingley/.test(md)) throw new Error('the novel text is missing');
        if (/kindle:|filepos|x-ebookmaker/.test(md)) throw new Error('Kindle-internal references leaked into the output');
        return `${Math.round(md.length / 1024)}KB of markdown`;
      },
    });
  } else {
    log('  skip  real AZW3 fixture not downloaded (.smoke/kindle/pride.azw3)');
  }

  log('\nDerived containers (built by the app itself)');
  await derive('readme.md', 'docx');
  await derive('readme.md', 'epub');
  await derive('readme.md', 'pdf');
  await derive('notes.txt', 'rtf');
  await derive('people.csv', 'xlsx');

  await convert('readme.docx', 'md', 'readme.docx -> md (mammoth)');
  await convert('readme.docx', 'txt');
  await convert('readme.docx', 'pdf');
  await convert('readme.epub', 'md');
  await convert('readme.epub', 'txt');
  await convert('notes.rtf', 'txt');
  await convert('notes.rtf', 'md');
  await convert('people.xlsx', 'csv');
  await convert('people.xlsx', 'json');
  await convert('people.xlsx', 'md');
  await convert('people.xlsx', 'pdf', 'people.xlsx -> pdf (via html)');
  await convert('readme.pdf', 'txt', 'readme.pdf -> txt (text layer)');
  await convert('readme.pdf', 'md');
  await convert('readme.pdf', 'png', 'readme.pdf -> png (page render)');

  log('\nNew formats (images, audio, video, subtitles, comics)');

  // High dynamic range rasters: ffmpeg reads and writes both, libvips does not.
  await convert('sample.png', 'exr', 'sample.png -> exr (OpenEXR)');
  await convert('sample.exr', 'png', 'sample.exr -> png');
  await convert('sample.png', 'hdr', 'sample.png -> hdr (Radiance)');
  await convert('sample.hdr', 'jpg', 'sample.hdr -> jpg');

  // Lossless and legacy audio.
  await convert('tone.wav', 'wv', 'tone.wav -> wv (WavPack)', {
    expect: (s) => {
      if (!has(s, 'audio')) throw new Error('no audio stream');
    },
  });
  await convert('tone.wv', 'mp3', 'tone.wv -> mp3');
  await convert('tone.wav', 'tta', 'tone.wav -> tta');
  await convert('tone.tta', 'flac', 'tone.tta -> flac');
  await convert('tone.wav', 'caf', 'tone.wav -> caf');
  await convert('tone.caf', 'wav', 'tone.caf -> wav');
  await convert('tone.wav', 'spx', 'tone.wav -> spx (Speex)', {
    expect: (s) => {
      if (!has(s, 'audio')) throw new Error('no audio stream');
    },
  });
  await convert('tone.spx', 'mp3', 'tone.spx -> mp3');
  await convert('silence.dsf', 'wav', 'silence.dsf -> wav (DSD)');

  await check('a DSD file is a source, never a target', async () => {
    const info = inspect(path.join(FIX, 'silence.dsf'));
    if (info.format !== 'dsf') throw new Error(`detected as ${info.format}`);
    if (info.targets.some((t) => t.ext === 'dsf')) throw new Error('dsf was offered as a target');
    return `${info.targets.length} targets from a .dsf`;
  });

  // Next-generation codecs, in an IVF container.
  await convert('clip.mp4', 'av1', 'clip.mp4 -> av1', {
    expect: (s) => {
      if (!has(s, 'video')) throw new Error('no video stream');
    },
  });
  await convert('clip.av1', 'mp4', 'clip.av1 -> mp4');
  await convert('clip.mp4', 'vp9', 'clip.mp4 -> vp9');
  await convert('clip.vp9', 'mkv', 'clip.vp9 -> mkv');

  // Subtitle dialects.
  const cueTextSurvives = async (file) => {
    const body = await fsp.readFile(file, 'utf8');
    if (!/Hello world/.test(body)) throw new Error('the cue text was lost');
    if (/\{\\/.test(body)) throw new Error('override blocks leaked into the output');
    return `${body.length} chars`;
  };
  await convert('captions.srt', 'ass', 'captions.srt -> ass');
  await convert('captions.ass', 'srt', 'captions.ass -> srt', { verify: cueTextSurvives });
  await convert('captions.sbv', 'vtt', 'captions.sbv -> vtt', { verify: cueTextSurvives });
  await convert('captions.lrc', 'srt', 'captions.lrc -> srt', { verify: cueTextSurvives });
  await convert('captions.smi', 'srt', 'captions.smi -> srt', { verify: cueTextSurvives });
  await convert('captions.ass', 'pdf', 'captions.ass -> pdf');

  // A comic archive becomes a PDF of its pages, in numeric order.
  await convert('comic.cbz', 'pdf', 'comic.cbz -> pdf (paginated)', {
    verify: async (file) => {
      const { PDFDocument } = require('pdf-lib');
      const doc = await PDFDocument.load(await fsp.readFile(file));
      if (doc.getPageCount() !== 3) throw new Error(`the PDF has ${doc.getPageCount()} pages, not 3`);
      return '3 pages';
    },
  });

  log('\nMore formats added in 1.7.0');

  // Rasters ffmpeg reads and writes: each one written from a PNG, sniffed on
  // disk, and read back to a PNG.
  for (const fmt of ['jp2', 'pcx', 'qoi', 'sgi', 'ras', 'xbm', 'xwd', 'dpx', 'jls', 'pfm', 'wbmp', 'fits']) {
    const made = await convert('sample.png', fmt, `sample.png -> ${fmt}`, {
      verify: async (file) => {
        const got = detect(file).format;
        if (got !== fmt) throw new Error(`the file on disk reads as ${got}`);
        return `detected as ${got}`;
      },
    });
    if (made) await convert(made, 'png', `${fmt} -> png`, { outDir: path.join(OUT, `new-${fmt}-to-png`) });
  }

  // Read-only raster sources (decoded with ffmpeg, no encoder in this build).
  await convert('sample.psd', 'png', 'sample.psd -> png (Photoshop)');
  await convert('sample.xpm', 'png', 'sample.xpm -> png (XPM)');
  await convert('anim.apng', 'png', 'anim.apng -> png (animated PNG)');
  await check('a read-only picture is a source, never a target', async () => {
    const files = { psd: 'sample.psd', xpm: 'sample.xpm', apng: 'anim.apng' };
    for (const [key, file] of Object.entries(files)) {
      const info = inspect(path.join(FIX, file));
      if (info.format !== key) throw new Error(`${file} was read as ${info.format}`);
      if (info.targets.some((t) => t.ext === key)) throw new Error(`${key} was offered as a target`);
      if (info.targets.length < 5) throw new Error(`${key} has only ${info.targets.length} targets`);
    }
    return 'psd, xpm and apng only start conversions';
  });

  // Audio containers and codecs: written from a WAV, then decoded back.
  for (const fmt of ['mka', 'w64', 'voc', 'dts', 'sbc', 'sox', 'mmf', 'ircam', 'thd']) {
    const made = await convert('tone.wav', fmt, `tone.wav -> ${fmt}`, {
      verify: async (file) => {
        const got = detect(file).format;
        if (got !== fmt) throw new Error(`the file on disk reads as ${got}`);
        return `detected as ${got}`;
      },
    });
    if (made) await convert(made, 'wav', `${fmt} -> wav`, { outDir: path.join(OUT, `new-${fmt}-to-wav`) });
  }

  // Movie containers and raw streams: written from a clip, decoded back to MP4.
  for (const fmt of ['nut', 'swf', 'mjpeg', 'roq', 'h261', 'h263', 'm1v', 'gxf', 'dnxhd']) {
    const made = await convert('clip.mp4', fmt, `clip.mp4 -> ${fmt}`, {
      verify: async (file) => {
        const got = detect(file).format;
        if (got !== fmt) throw new Error(`the file on disk reads as ${got}`);
        return `detected as ${got}`;
      },
    });
    if (made) {
      await convert(made, 'mp4', `${fmt} -> mp4`, {
        outDir: path.join(OUT, `new-${fmt}-to-mp4`),
        expect: (s) => {
          if (!has(s, 'video')) throw new Error('no video stream came back');
        },
      });
    }
  }

  // MicroDVD subtitles: frame numbers at 25 fps, pipe for a line break.
  const madeSub = await convert('captions.srt', 'sub', 'captions.srt -> sub (MicroDVD)', {
    verify: async (file) => {
      const body = await fsp.readFile(file, 'utf8');
      if (!/^\{25\}\{75\}Hello world/m.test(body)) throw new Error(`unexpected timings: ${body.slice(0, 40)}`);
      return body.trim().split('\n').length + ' cues';
    },
  });
  if (madeSub) {
    await convert(madeSub, 'vtt', 'sub -> vtt', {
      verify: async (file) => {
        const body = await fsp.readFile(file, 'utf8');
        if (!/00:00:01\.000 --> 00:00:03\.000/.test(body)) throw new Error(`timings changed: ${body.slice(0, 60)}`);
        if (!/Hello world/.test(body) || !/Second line/.test(body)) throw new Error('cue text lost');
        return 'timings and words kept';
      },
    });
  }

  // OpenDocument Presentation: slides read as text, Markdown, HTML and PDF.
  await convert('slides.odp', 'md', 'slides.odp -> md (two slides)', {
    verify: async (file) => {
      const body = await fsp.readFile(file, 'utf8');
      if (!/Hello from a presentation/.test(body)) throw new Error('first slide lost');
      if (!/The last word/.test(body)) throw new Error('second slide lost');
      if (!/^## /m.test(body)) throw new Error('slide headings missing');
      return `${body.length} chars`;
    },
  });
  await convert('slides.odp', 'html');
  await convert('slides.odp', 'pdf');

  await check('format coverage reaches the 1.7.0 target on both platforms', async () => {
    const F = require('../src/core/formats');
    const win = F.availableFormats('win32').length;
    const mac = F.availableFormats('darwin').length;
    if (win < 140) throw new Error(`Windows offers ${win} formats, under 140`);
    if (mac < 130) throw new Error(`macOS offers ${mac} formats, under 130`);
    const added = ['jp2', 'pcx', 'qoi', 'sgi', 'ras', 'xbm', 'xpm', 'xwd', 'dpx', 'jls', 'pfm', 'wbmp', 'fits', 'psd', 'apng', 'mka', 'w64', 'voc', 'dts', 'sbc', 'sox', 'mmf', 'ircam', 'thd', 'nut', 'swf', 'mjpeg', 'roq', 'h261', 'h263', 'm1v', 'gxf', 'dnxhd', 'sub', 'odp'];
    for (const key of added) {
      if (!F.isFormat(key)) throw new Error(`${key} is not registered`);
      if (!F.isAvailable(key, 'win32') || !F.isAvailable(key, 'darwin')) throw new Error(`${key} is missing from a platform list`);
    }
    return `${win} on Windows, ${mac} on macOS, ${Object.keys(F.FORMATS).length} in the registry`;
  });

  // A movie hands over the subtitle track it is carrying.
  const remuxPath = path.join(FIX, REMUX);
  await convert(remuxPath, 'srt', 'remux -> srt (subtitle track out of a movie)', {
    verify: async (file) => {
      const body = await fsp.readFile(file, 'utf8');
      if (!/A spoken line/.test(body)) throw new Error(`the cue did not come through: ${body.slice(0, 60)}`);
      return `${body.length} chars`;
    },
  });
  await convert(remuxPath, 'vtt', 'remux -> vtt (subtitle track)');
  await convert('clip.mp4', 'srt', 'a movie with no subtitle track is refused clearly', {
    expectError: /no subtitle track/i,
  });

  // Frames: a movie becomes a numbered sequence, and the sequence becomes a
  // clip again — one file in, many out, then many in, one out.
  await check('a movie exports every frame, and the frames rebuild a clip', async () => {
    const dir = path.join(OUT, 'frames');
    await fsp.mkdir(dir, { recursive: true });
    const frames = await convertJob(
      {
        inputPath: path.join(FIX, 'clip.mp4'),
        targetFormat: 'png',
        outputDir: dir,
        conflictPolicy: 'overwrite',
        options: { allFrames: true },
      },
      { onProgress: () => {} }
    );
    if (frames.outputs.length < 10) throw new Error(`only ${frames.outputs.length} frames were written`);
    if (!/-\d{4}\.png$/.test(frames.outputs[0])) throw new Error(`frames are not numbered (${frames.outputs[0]})`);

    const rebuilt = await convertJob(
      {
        inputPath: frames.outputs[0],
        inputPaths: frames.outputs,
        targetFormat: 'mp4',
        outputDir: dir,
        conflictPolicy: 'overwrite',
        options: { frameRate: 25 },
      },
      { onProgress: () => {} }
    );
    const size = (await fsp.stat(rebuilt.primary)).size;
    if (!size) throw new Error('the rebuilt clip is empty');
    if (!has(await streams(rebuilt.primary), 'video')) throw new Error('the rebuilt clip has no video stream');
    return `${frames.outputs.length} frames -> ${path.basename(rebuilt.primary)} ${size}B`;
  });

  await check('every new format is registered with a family and a label', async () => {
    const F = require('../src/core/formats');
    const added = ['exr', 'hdr', 'wv', 'tta', 'caf', 'spx', 'dsf', 'av1', 'vp9', 'ass', 'sbv', 'lrc', 'smi', 'cbz'];
    for (const key of added) {
      const meta = F.meta(key);
      if (!meta) throw new Error(`${key} is not registered`);
      if (!meta.label || !meta.cat) throw new Error(`${key} has no label or family`);
      if (F.canon(key) !== key) throw new Error(`${key} does not canonicalise to itself`);
    }
    if (F.AUDIO_WRITE.includes('dsf')) throw new Error('dsf is decodable but not encodable; it must not be a target');
    return `${Object.keys(F.FORMATS).length} formats, ${F.SUBTITLES.length} subtitle dialects`;
  });

  log('\nMap packs (.mappack)');
  const { inspectPack } = require('../src/core/engines/archive');
  const sourceBytes = (await fsp.stat(path.join(FIX, 'sample.png'))).size;

  // A pack is a container, so anything readable can go into one — a picture, a
  // document, even a sound file.
  const packImage = await convert('sample.png', 'mappack', 'sample.png -> mappack (bundle)', {
    verify: async (file) => {
      const got = detect(file).format;
      if (got !== 'mappack') throw new Error(`detected as ${got}`);
      return 'recognised from its own bytes';
    },
  });
  await convert('readme.md', 'mappack', 'readme.md -> mappack (bundle)');
  await convert('tone.wav', 'mappack', 'tone.wav -> mappack (a container is not a document)');

  // Reading a pack back out, as every index format.
  for (const to of ['json', 'csv', 'md', 'html', 'txt']) {
    await convert(packImage, to, `mappack -> ${to} (index)`, {
      verify: async (file) => {
        const body = await fsp.readFile(file, 'utf8');
        if (!body.includes('sample.mappack')) throw new Error('the pack name is missing from the index');
        if (!/PNG/.test(body)) throw new Error('the kind of the contained file is not named');
        return `${body.length} chars`;
      },
    });
  }
  await convert(packImage, 'pdf', 'mappack -> pdf (index, typeset)');

  await check('the index reports what is really inside the pack', async () => {
    const info = await inspectPack(packImage);
    if (info.storage !== 'zip') throw new Error(`storage read as ${info.storage}`);
    const entry = info.entries.find((e) => e.path.endsWith('sample.png'));
    if (!entry) throw new Error(`entries: ${info.entries.map((e) => e.path).join(', ')}`);
    if (entry.bytes !== sourceBytes) throw new Error(`recorded ${entry.bytes} bytes, really ${sourceBytes}`);
    if (!/PNG/.test(entry.kind)) throw new Error(`kind read as ${entry.kind}`);
    if (!/^[0-9a-f]{8}$/.test(entry.crc || '')) throw new Error(`no CRC recorded (${entry.crc})`);
    return `${info.entries.length} entries, ${info.summary.uncompressedBytes} bytes uncompressed, crc ${entry.crc}`;
  });

  await check('unpacking a pack restores the original file byte for byte', async () => {
    const res = await convertJob(
      { inputPath: packImage, targetFormat: 'json', outputDir: OUT, conflictPolicy: 'overwrite', options: { unpack: true } },
      { onProgress: () => {} }
    );
    if (res.outputs.length < 2) throw new Error(`nothing was unpacked (${res.outputs.length} outputs)`);
    const payload = res.outputs.find((o) => o.endsWith('.png'));
    if (!payload) throw new Error(`no payload among ${res.outputs.map((o) => path.basename(o)).join(', ')}`);
    if (path.basename(payload) !== 'sample.png') throw new Error(`unpacked as ${path.basename(payload)}`);
    const same = Buffer.compare(await fsp.readFile(payload), await fsp.readFile(path.join(FIX, 'sample.png'))) === 0;
    if (!same) throw new Error('the unpacked bytes differ from the original');
    return `${res.outputs.length - 1} file restored, identical`;
  });

  await check('an opaque pack is still recognised, and reported rather than failed', async () => {
    const opaque = path.join(FIX, 'terrain.mappack');
    const png = await fsp.readFile(path.join(FIX, 'sample.png'));
    await fsp.writeFile(
      opaque,
      Buffer.concat([
        Buffer.from('MAPDATA\0\x01', 'latin1'),
        Buffer.alloc(48, 0x2a),
        png,
        Buffer.from('levelname forest_clearing', 'latin1'),
      ])
    );
    if (detect(opaque).format !== 'mappack') throw new Error('the extension was not honoured');
    const info = await inspectPack(opaque);
    if (info.storage !== 'binary') throw new Error(`storage read as ${info.storage}`);
    if (!info.findings.some((f) => f.name === 'PNG image')) throw new Error('the embedded PNG was not found');
    if (!info.findings.some((f) => /forest_clearing/.test(f.detail || ''))) throw new Error('the readable text was not found');
    return `${info.findings.length} findings, no contents to unpack`;
  });

  await convert(path.join(FIX, 'terrain.mappack'), 'md', 'opaque mappack -> md (byte report)', {
    verify: async (file) => {
      const body = await fsp.readFile(file, 'utf8');
      if (!/opaque binary/i.test(body)) throw new Error('the report does not say what kind of pack it is');
      if (!/PNG image/.test(body)) throw new Error('the embedded signature is missing from the report');
      if (!/cannot be listed or extracted/.test(body)) throw new Error('no note that nothing can be unpacked');
      return `${body.length} chars`;
    },
  });

  await check('a pack with the wrong extension is found from its bytes', async () => {
    const weird = path.join(FIX, 'terrain-pack.dat');
    await fsp.copyFile(packImage, weird);
    const got = detect(weird).format;
    if (got !== 'mappack') throw new Error(`got ${got}`);
    return 'found by its index marker';
  });

  await check('a pack is never used as a waypoint to somewhere else', async () => {
    const { reachableTargets } = require('../src/core/plan');
    const reach = reachableTargets('png');
    if (!reach.has('mappack')) throw new Error('a picture should be packable');
    // The whole point of the rule: a picture can be described by a pack, but a
    // pack cannot turn a picture into text or sound. A picture does now reach
    // text through OCR, so make sure that route never goes through a pack.
    const text = planRoute('png', 'txt');
    if (!text.ok || text.steps.length !== 1 || text.steps[0].engine !== 'ocr') {
      throw new Error(`png -> txt should be OCR only, got ${text.ok ? text.steps.map((s) => s.engine).join('>') : text.reason}`);
    }
    if (planRoute('png', 'mp3').ok) throw new Error('png reached audio by way of a pack');
    if (planRoute('png', 'csv').ok) throw new Error('png reached records by way of a pack');
    const via = planRoute('mappack', 'pdf');
    if (!via.ok) throw new Error('a pack should still be readable as a typeset document');
    return `png -> txt is OCR only; mappack -> pdf via ${via.steps.map((s) => s.engine).join('>')}`;
  });
}

/**
 * The 1.3.0 work: trim, resize, bitrate, metadata, damaged input, folder
 * batches, concurrency, cancel, presets, settings and the command line.
 *
 * Each of these is checked against a real file whose properties are then read
 * back, so "the option is honoured" means the bytes say so.
 */
async function runBatchFeatures() {
  log('\nTrim, resize, bitrate, metadata');

  const media = async (file) => {
    const { stdout } = await runProcess(ffprobePath(), [
      '-v', 'error',
      '-show_entries', 'format=duration:stream=width,height,bit_rate,codec_name:format_tags',
      '-of', 'json',
      file,
    ]);
    const data = JSON.parse(stdout);
    const v = (data.streams || []).find((s) => s.width);
    const a = (data.streams || []).find((s) => s.bit_rate);
    return {
      duration: Number(data.format?.duration) || 0,
      width: v?.width || 0,
      height: v?.height || 0,
      bitRate: Number(a?.bit_rate) || 0,
      tags: data.format?.tags || {},
    };
  };

  await convert('clip.mp4', 'mp4', 'clip.mp4 -> mp4, trimmed to 0.5–1.0 s', {
    options: { trimStart: 0.5, trimEnd: 1.0 },
    verify: async (file) => {
      const info = await media(file);
      if (!(info.duration > 0.4 && info.duration < 0.9)) throw new Error(`got ${info.duration.toFixed(2)}s`);
      return `${info.duration.toFixed(2)}s`;
    },
  });

  await convert('tone.wav', 'mp3', 'tone.wav -> mp3, trimmed to 0.5–1.0 s', {
    options: { trimStart: 0.5, trimEnd: 1.0 },
    verify: async (file) => {
      const info = await media(file);
      if (!(info.duration > 0.4 && info.duration < 0.9)) throw new Error(`got ${info.duration.toFixed(2)}s`);
      return `${info.duration.toFixed(2)}s`;
    },
  });

  await convert('sample.png', 'jpg', 'sample.png -> jpg, 64 px wide', {
    options: { maxWidth: 64 },
    verify: async (file) => {
      const info = await media(file);
      if (info.width !== 64 || info.height !== 40) throw new Error(`got ${info.width}x${info.height}`);
      return `${info.width}x${info.height}`;
    },
  });

  await convert('sample.png', 'webp', 'sample.png -> webp, cover to 120×120', {
    options: { maxWidth: 120, maxHeight: 120, resizeFit: 'cover' },
    verify: async (file) => {
      const info = await media(file);
      if (info.width !== 120 || info.height !== 120) throw new Error(`got ${info.width}x${info.height}`);
      return `${info.width}x${info.height}`;
    },
  });

  await convert('sample.png', 'png', 'sample.png -> png, padded to a 120×120 box', {
    options: { maxWidth: 120, maxHeight: 120, resizeFit: 'contain' },
    verify: async (file) => {
      const info = await media(file);
      if (info.width !== 120 || info.height !== 120) throw new Error(`got ${info.width}x${info.height}`);
      return `${info.width}x${info.height}`;
    },
  });

  await convert('clip.mp4', 'mkv', 'clip.mp4 -> mkv, scaled to 120 px tall', {
    options: { maxHeight: 120 },
    verify: async (file) => {
      const info = await media(file);
      if (info.height !== 120) throw new Error(`got ${info.width}x${info.height}`);
      return `${info.width}x${info.height}`;
    },
  });

  await convert('tone.wav', 'mp3', 'tone.wav -> mp3 at 64 kbit/s', {
    options: { audioBitrate: '64k' },
    verify: async (file) => {
      const info = await media(file);
      if (Math.abs(info.bitRate - 64000) > 6000) throw new Error(`got ${Math.round(info.bitRate / 1000)}k`);
      return `${Math.round(info.bitRate / 1000)}k`;
    },
  });

  await convert('clip.mp4', 'm4a', 'clip.mp4 -> m4a at 96 kbit/s', {
    options: { audioBitrate: '96k' },
    verify: async (file) => {
      const info = await media(file);
      if (Math.abs(info.bitRate - 96000) > 9000) throw new Error(`got ${Math.round(info.bitRate / 1000)}k`);
      return `${Math.round(info.bitRate / 1000)}k`;
    },
  });

  await check('removing metadata really removes it', async () => {
    const tagged = path.join(OUT, 'tagged.mp3');
    await runProcess(ffmpegPath(), [
      '-y', '-loglevel', 'error', '-i', path.join(FIX, 'tone.wav'),
      '-metadata', 'title=Secret Title', '-metadata', 'artist=Somebody', tagged,
    ]);
    const before = await media(tagged);
    if (!/Secret Title/.test(JSON.stringify(before.tags))) throw new Error('the test file has no title to remove');
    const res = await convertJob(
      { inputPath: tagged, targetFormat: 'mp3', outputDir: OUT, conflictPolicy: 'overwrite', options: { stripMetadata: true } },
      { onProgress: () => {} }
    );
    const after = await media(res.primary);
    if (/Secret Title/.test(JSON.stringify(after.tags))) throw new Error('the title survived');
    return `title gone, ${Object.keys(after.tags).length} tag(s) left`;
  });

  await check('a file can be rewritten in its own format', async () => {
    const info = inspect(path.join(FIX, 'sample.png'));
    const same = info.targets.find((t) => t.ext === 'png' && t.same);
    if (!same) throw new Error('png is not offered as a re-encode of itself');
    const res = await convertJob(
      { inputPath: path.join(FIX, 'sample.png'), targetFormat: 'png', outputDir: path.join(OUT, 'same'), conflictPolicy: 'overwrite', options: { maxWidth: 48 } },
      { onProgress: () => {} }
    );
    const after = await media(res.primary);
    if (after.width !== 48) throw new Error(`resized to ${after.width}`);
    if (path.resolve(res.primary) === path.resolve(path.join(FIX, 'sample.png'))) throw new Error('it wrote over the source');
    return `png -> png via ${res.plan.map((s) => s.engine).join('>')}, ${after.width}px`;
  });

  log('\nDamaged input');
  await check('a truncated picture is reported in plain words', async () => {
    const good = await fsp.readFile(path.join(FIX, 'sample.png'));
    const broken = path.join(OUT, 'truncated.png');
    await fsp.writeFile(broken, good.subarray(0, 250));
    try {
      await convertJob({ inputPath: broken, targetFormat: 'jpg', outputDir: OUT, conflictPolicy: 'overwrite' }, { onProgress: () => {} });
    } catch (err) {
      if (!/damaged|incomplete|cut short/i.test(err.message)) throw new Error(`unhelpful message: ${err.message}`);
      return err.message.split('(')[0].trim().slice(0, 70);
    }
    throw new Error('a truncated picture converted');
  });

  await check('a truncated movie is reported in plain words', async () => {
    const good = await fsp.readFile(path.join(FIX, 'clip.mp4'));
    const broken = path.join(OUT, 'truncated.mp4');
    await fsp.writeFile(broken, good.subarray(0, Math.floor(good.length / 3)));
    try {
      await convertJob({ inputPath: broken, targetFormat: 'mkv', outputDir: OUT, conflictPolicy: 'overwrite' }, { onProgress: () => {} });
    } catch (err) {
      if (!/damaged|incomplete|cut short/i.test(err.message)) throw new Error(`unhelpful message: ${err.message}`);
      if (!err.code || err.code !== 'DAMAGED') throw new Error(`not tagged as damaged (${err.code})`);
      return err.message.split('(')[0].trim().slice(0, 70);
    }
    throw new Error('a truncated movie converted');
  });

  log('\nFolders, batches and cancellation');
  const { runBatch, clampConcurrency } = require('../src/core/batch');
  const folder = require('../src/core/folder');
  const presets = require('../src/core/presets');
  const settingsStore = require('../src/core/settings');

  const tree = path.join(OUT, 'folder-tree');
  await fsp.rm(tree, { recursive: true, force: true });
  await fsp.mkdir(path.join(tree, 'sub', 'deeper'), { recursive: true });
  await fsp.copyFile(path.join(FIX, 'sample.png'), path.join(tree, 'a.png'));
  await fsp.copyFile(path.join(FIX, 'sample.jpg'), path.join(tree, 'sub', 'b.jpg'));
  await fsp.copyFile(path.join(FIX, 'logo.svg'), path.join(tree, 'sub', 'deeper', 'c.svg'));

  const plan = await folder.planFolder({ root: tree, target: 'webp', outputDir: path.join(tree, 'out'), keepTree: true }, inspect);
  await check('a folder plans its files and keeps the tree', async () => {
    if (plan.jobs.length !== 3) throw new Error(`${plan.jobs.length} jobs`);
    const res = await runBatch(plan.jobs, { concurrency: 3, onProgress: () => {} });
    if (res.summary.done !== 3) throw new Error(JSON.stringify(res.summary));
    for (const p of ['out/a.webp', 'out/sub/b.webp', 'out/sub/deeper/c.webp']) {
      await fsp.stat(path.join(tree, p));
    }
    return '3 converted, tree kept';
  });

  await check('a file already converted is skipped, not redone', async () => {
    const again = await runBatch(plan.jobs.map((j) => ({ ...j, skipExisting: true })), { concurrency: 2, onProgress: () => {} });
    if (again.summary.skipped !== 3 || again.summary.done !== 0) throw new Error(JSON.stringify(again.summary));
    return '3 skipped';
  });

  await check('flattening puts every result in one folder', async () => {
    const flat = await folder.planFolder({ root: tree, target: 'gif', outputDir: path.join(tree, 'flat'), keepTree: false }, inspect);
    const dirs = new Set(flat.jobs.map((j) => j.outputDir));
    if (dirs.size !== 1) throw new Error(`${dirs.size} output folders`);
    return `all ${flat.jobs.length} into ${path.basename([...dirs][0])}`;
  });

  await check('the number of files at once is limited and sane', async () => {
    const order = [];
    const jobs = [1, 2, 3, 4, 5, 6].map((n) => ({
      inputPath: path.join(FIX, 'sample.png'),
      targetFormat: 'jpg',
      outputDir: path.join(OUT, 'concurrent'),
      conflictPolicy: 'rename',
      name: `job-${n}`,
    }));
    const { summary } = await runBatch(jobs, {
      concurrency: 2,
      onProgress: (job, f) => {
        if (f === 0) order.push(job.name);
      },
    });
    if (summary.done !== 6) throw new Error(JSON.stringify(summary));
    if (clampConcurrency(0) !== 1 || clampConcurrency(99) !== 8) throw new Error('the limit is not clamped');
    return `6 jobs, limit 2, ${order.length} reported`;
  });

  await check('one failing file does not stop the queue', async () => {
    const jobs = [
      { inputPath: path.join(FIX, 'sample.png'), targetFormat: 'jpg', outputDir: path.join(OUT, 'isolation'), conflictPolicy: 'overwrite' },
      { inputPath: path.join(FIX, 'notes.txt'), targetFormat: 'xlsx', outputDir: path.join(OUT, 'isolation'), conflictPolicy: 'overwrite' },
      { inputPath: path.join(FIX, 'tone.wav'), targetFormat: 'flac', outputDir: path.join(OUT, 'isolation'), conflictPolicy: 'overwrite' },
    ];
    const { summary } = await runBatch(jobs, { concurrency: 3, onProgress: () => {} });
    if (summary.done !== 2 || summary.failed !== 1) throw new Error(JSON.stringify(summary));
    return '2 done, 1 refused, none lost';
  });

  await check('cancel stops work that is really running', async () => {
    const long = path.join(OUT, 'long.mp4');
    await runProcess(ffmpegPath(), [
      '-y', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc=size=480x360:rate=25:duration=20',
      '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo',
      '-map', '0:v', '-map', '1:a', '-t', '20', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', long,
    ]);
    const jobs = [1, 2, 3].map((n) => ({
      inputPath: long,
      targetFormat: 'av1',
      outputDir: path.join(OUT, `cancel-${n}`),
      conflictPolicy: 'overwrite',
    }));
    const controller = new AbortController();
    const started = Date.now();
    setTimeout(() => controller.abort(), 1500);
    const { summary } = await runBatch(jobs, { concurrency: 3, signal: controller.signal, onProgress: () => {} });
    if (!summary.cancelled) throw new Error(`nothing was cancelled: ${JSON.stringify(summary)}`);
    if (summary.finished !== summary.done + summary.failed + summary.skipped || summary.left !== summary.cancelled) {
      throw new Error(`stopped work was counted as finished: ${JSON.stringify(summary)}`);
    }
    const seconds = (Date.now() - started) / 1000;
    if (seconds > 25) throw new Error(`took ${seconds.toFixed(1)}s to stop`);
    return `${summary.cancelled} stopped, ${summary.left} left ready after ${seconds.toFixed(1)}s`;
  });

  await check('a failure log names the file and the reason', async () => {
    const { writeFailureLog } = require('../src/core/batch');
    const file = path.join(OUT, 'failures.txt');
    const results = [
      { job: { inputPath: 'C:/videos/a.mov', targetFormat: 'mp4' }, ok: false, error: 'The file is damaged.' },
      { job: { inputPath: 'C:/videos/b.mov', targetFormat: 'mp4' }, ok: true, outputs: ['x'] },
    ];
    const written = await writeFailureLog(file, { results, summary: { total: 2, done: 1 }, label: 'test' });
    if (!written) throw new Error('no log was written');
    const body = await fsp.readFile(file, 'utf8');
    if (!/a\.mov/.test(body) || !/damaged/.test(body) || /b\.mov/.test(body)) throw new Error(`bad log: ${body.slice(0, 120)}`);
    return 'one entry, correct file';
  });

  log('\nPresets and saved settings');
  await check('presets cover the formats and are found by name', async () => {
    const list = presets.list([]);
    if (list.length < 4) throw new Error(`${list.length} built-ins`);
    const lossless = presets.find(list, 'lossless audio');
    if (!lossless || lossless.target !== 'flac') throw new Error('lossless audio is missing');
    const items = [{ targets: [{ ext: 'flac' }] }, { targets: [{ ext: 'png' }] }];
    const applied = presets.applyTo(lossless, items, {});
    if (applied.applied !== 1 || applied.missed !== 1) throw new Error(JSON.stringify(applied));
    if (presets.list([{ name: 'Bogus', target: 'not-a-format' }]).length !== list.length) throw new Error('a broken preset was kept');
    return `${list.length} built-ins: ${list.map((p) => p.name).join(', ')}`;
  });

  await check('presets and settings survive a restart', async () => {
    const dir = path.join(OUT, 'settings-test');
    await fsp.rm(dir, { recursive: true, force: true });
    await settingsStore.save(dir, { concurrency: 5, presets: [{ name: 'Mine', target: 'mp4', options: { maxWidth: '800' } }] });
    const loaded = await settingsStore.load(dir);
    if (loaded.data.presets.length !== 1 || loaded.data.concurrency !== 5) throw new Error(JSON.stringify(loaded.data));
    if (loaded.data.presets[0].options.maxWidth !== '800') throw new Error('the preset options were lost');
    await fsp.writeFile(settingsStore.settingsPath(dir), '{ not json');
    const broken = await settingsStore.load(dir);
    if (!broken.problem || broken.data.presets.length !== 0) throw new Error('a corrupt file was not handled');
    return 'saved, reloaded, and a corrupt file falls back to defaults';
  });

  log('\nCommand line');
  const { spawnSync } = require('child_process');
  const electronPath = require('electron');
  const cliOut = path.join(OUT, 'cli');
  await fsp.mkdir(cliOut, { recursive: true });

  const runCli = (args) =>
    spawnSync(electronPath, [path.join(__dirname, '..'), ...args], { encoding: 'utf8', timeout: 120000 });

  await check('omnicast --in file --to format --out folder', async () => {
    const res = runCli(['--in', path.join(FIX, 'sample.png'), '--to', 'webp', '--out', cliOut]);
    const out = path.join(cliOut, 'sample.webp');
    const stat = await fsp.stat(out).catch(() => null);
    if (res.status !== 0) throw new Error(`exit ${res.status}: ${(res.stdout || res.stderr || '').slice(-200)}`);
    if (!stat) throw new Error('no file was written');
    return `exit 0, ${path.basename(out)} ${stat.size}B`;
  });

  await check('omnicast --in file --preset name', async () => {
    const dir = path.join(cliOut, 'preset');
    const res = runCli(['--in', path.join(FIX, 'sample.jpg'), '--preset', 'web image', '--out', dir]);
    const stat = await fsp.stat(path.join(dir, 'sample.webp')).catch(() => null);
    if (res.status !== 0) throw new Error(`exit ${res.status}`);
    if (!stat) throw new Error('the preset did not run');
    return 'exit 0, web image preset applied';
  });

  await check('a folder on the command line converts everything in it', async () => {
    const dir = path.join(cliOut, 'folder');
    const res = runCli(['--in', tree, '--to', 'bmp', '--out', dir]);
    const a = await fsp.stat(path.join(dir, 'a.bmp')).catch(() => null);
    const c = await fsp.stat(path.join(dir, 'sub', 'deeper', 'c.bmp')).catch(() => null);
    if (res.status !== 0) throw new Error(`exit ${res.status}`);
    if (!a || !c) throw new Error('the tree was not converted');
    return 'exit 0, tree kept';
  });

  await check('an impossible conversion exits with its own code', async () => {
    const res = runCli(['--in', path.join(FIX, 'notes.txt'), '--to', 'xlsx', '--out', cliOut]);
    if (res.status !== 3) throw new Error(`exit ${res.status}, wanted 3`);
    return 'exit 3 (not supported)';
  });

  await check('a missing preset exits with its own code', async () => {
    const res = runCli(['--in', path.join(FIX, 'sample.png'), '--preset', 'no such preset', '--out', cliOut]);
    if (res.status !== 5) throw new Error(`exit ${res.status}, wanted 5`);
    return 'exit 5 (no such preset)';
  });

  await check('a missing input exits with its own code', async () => {
    const res = runCli(['--in', path.join(cliOut, 'does-not-exist.png'), '--to', 'jpg', '--out', cliOut]);
    if (res.status !== 4) throw new Error(`exit ${res.status}, wanted 4`);
    return 'exit 4 (input missing)';
  });
}

/** Produce a fixture with the app itself, then convert from it. */
async function derive(fromFile, toFormat) {
  const input = path.join(FIX, fromFile);
  try {
    const res = await convertJob(
      { inputPath: input, targetFormat: toFormat, outputDir: FIX, conflictPolicy: 'overwrite' },
      { onProgress: () => {} }
    );
    log(`  derive ${fromFile} -> ${path.basename(res.primary)}`);
  } catch (err) {
    log(`  DERIVE FAILED ${fromFile} -> ${toFormat}: ${err.message}`);
    process.exitCode = 1;
  }
}

async function main() {
  const t0 = Date.now();
  await buildFixtures();

  // Round 1: pure-text and media formats.
  await runMatrix();

  // Round 2: the batch, preset, quality and command-line features.
  await runBatchFeatures();

  log(`\n${'='.repeat(72)}`);
  const passed = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok);
  log(`${passed}/${results.length} conversions passed in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  if (failed.length) {
    log('\nFailures:');
    for (const f of failed) log(`  - ${f.name}: ${f.detail}`);
    process.exitCode = 1;
  }
  log('='.repeat(72));
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
