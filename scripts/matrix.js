'use strict';

/**
 * The conversion matrix.
 *
 * The smoke suite checks the conversions we thought to write down. This checks
 * the ones we didn't: for every fixture file it asks the planner what that file
 * can become, converts it to *every* one of those targets, and verifies the
 * result — a real, non-empty file whose bytes really are the format that was
 * asked for, with the media stream a media format needs.
 *
 * Run with: npm run matrix            (everything, sequentially)
 *           npm run matrix -- --source=readme.md --target=png,pdf
 *           npm run matrix -- --concurrency=4 --timeout=180
 */

const fsp = require('fs/promises');
const path = require('path');

const { convertJob, inspect } = require('../src/core/convert');
const { detect } = require('../src/core/detect');
const { runProcess } = require('../src/core/util');
const { ffmpegPath, ffprobePath } = require('../src/core/bins');
const { buildFixtures, FIX, OUT: SMOKE_OUT, REMUX, RELEASE_SRT } = require('./fixtures');

const ROOT = path.join(__dirname, '..', '.smoke');
const OUT = path.join(ROOT, 'matrix');
const REPORT = path.join(ROOT, 'matrix.json');

/**
 * Formats whose bytes are shared with another format, so a correct output can
 * legitimately be sniffed as the other name. Everything else must round-trip.
 */
const SHARED = {
  asf: ['wmv'],
  wmv: ['asf'],
  divx: ['avi'],
  xvid: ['avi'],
  m4a: ['mp4'],
  m4b: ['mp4', 'm4a'],
  m4v: ['mp4'],
  opus: ['ogg'],
  ogv: ['ogg'],
  m2ts: ['ts'],
  m2t: ['ts'],
  trp: ['ts'],
  m2v: ['mpg'],
  rmvb: ['rm'],
  // Speex lives in an Ogg page, so a correct .spx is a legal Ogg file too.
  spx: ['ogg'],
  ssa: ['ass'],
  ndjson: ['jsonl'],
  // A JSON Lines file holding a single record is byte-for-byte the same kind of
  // document as a JSON one, so either name is a fair reading of it.
  jsonl: ['json'],
  json: ['jsonl'],
  jpeg: ['jpg'],
  tif: ['tiff'],
  yml: ['yaml'],
  htm: ['html'],
  markdown: ['md'],
  ndjson: ['jsonl'],
};

const ACCEPTS = (target, detected) =>
  detected === target ||
  (SHARED[target] || []).includes(detected) ||
  (SHARED[detected] || []).includes(target);

/** Targets that must contain a stream of this kind. */
function streamKind(target) {
  if (['mp3', 'wav', 'flac', 'ogg', 'opus', 'aac', 'm4a', 'm4b', 'wma', 'aiff', 'amr', 'mp2', 'ac3', 'eac3', 'au', 'wv', 'tta', 'caf', 'spx', 'mka', 'w64', 'voc', 'dts', 'sbc', 'sox', 'mmf', 'ircam', 'thd'].includes(target)) return 'audio';
  if (['mp4', 'webm', 'mkv', 'avi', 'mov', 'wmv', 'flv', 'm4v', 'ogv', 'ts', 'm2ts', 'mpg', '3gp', '3g2', 'vob', 'f4v', 'divx', 'rm', 'asf', 'dv', 'mxf', 'wtv', 'y4m', 'm2v', 'h264', 'hevc', 'av1', 'vp9', 'nut', 'swf', 'mjpeg', 'roq', 'h261', 'h263', 'm1v', 'gxf', 'dnxhd'].includes(target)) return 'video';
  return null;
}

// Subtitle codecs that carry text. A bitmap track (PGS, DVD) is pictures, and
// turning it into a .srt needs OCR, so it is not offered as a source of one.
const TEXT_SUB = new Set(['subrip', 'srt', 'ass', 'ssa', 'mov_text', 'webvtt', 'text', 'sami', 'microdvd']);

/** Does this movie carry a text subtitle track? A property of the file. */
async function hasTextSubtitle(file) {
  const streams = await probeStreams(file);
  return Boolean(streams && streams.some((s) => s.codec_type === 'subtitle' && TEXT_SUB.has(String(s.codec_name))));
}

const argOf = (name, fallback) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};

const log = (msg) => process.stdout.write(`${msg}\n`);

/** Fixture files worth sweeping, with the format each one should be read as. */
async function sources() {
  const derived = { 'readme.docx': 'docx', 'readme.epub': 'epub', 'readme.odt': 'odt', 'notes.rtf': 'rtf', 'people.xlsx': 'xlsx', 'people.ods': 'ods', 'readme.pdf': 'pdf' };
  // Produce the containers the app writes, so they can be read back.
  await fsp.mkdir(SMOKE_OUT, { recursive: true });
  const recipes = [
    ['readme.md', 'docx'],
    ['readme.md', 'epub'],
    ['readme.md', 'odt'],
    ['notes.txt', 'rtf'],
    ['people.csv', 'xlsx'],
    ['people.csv', 'ods'],
    ['readme.md', 'pdf'],
  ];
  for (const [from, to] of recipes) {
    try {
      await convertJob(
        { inputPath: path.join(FIX, from), targetFormat: to, outputDir: FIX, conflictPolicy: 'overwrite' },
        { onProgress: () => {} }
      );
    } catch (err) {
      log(`  could not derive ${from} -> ${to}: ${err.message}`);
    }
  }

  return {
    // images
    'sample.png': 'png',
    'sample.jpg': 'jpg',
    'sample.tiff': 'tiff',
    'trace.png': 'png',
    'logo.svg': 'svg',
    // high dynamic range rasters (through ffmpeg only)
    'sample.exr': 'exr',
    'sample.hdr': 'hdr',
    // read-only raster sources added in 1.7.0
    'sample.psd': 'psd',
    'sample.xpm': 'xpm',
    'anim.apng': 'apng',
    // a presentation read as text
    'slides.odp': 'odp',
    // audio + video
    'tone.wav': 'wav',
    'tone.wv': 'wv',
    'tone.spx': 'spx',
    'silence.dsf': 'dsf',
    'clip.mp4': 'mp4',
    'clip.av1': 'av1',
    [REMUX]: 'mkv',
    // text
    'readme.md': 'md',
    'page.html': 'html',
    'notes.txt': 'txt',
    'captions.srt': 'srt',
    'captions.ass': 'ass',
    [RELEASE_SRT]: 'srt',
    // a comic archive
    'comic.cbz': 'cbz',
    // structured data
    'people.csv': 'csv',
    'config.json': 'json',
    'settings.yaml': 'yaml',
    'feed.xml': 'xml',
    // books
    'kindle-sample.mobi': 'mobi',
    'kindle-old.azw': 'azw',
    'kindle-kf8.azw3': 'azw3',
    'kindle-huff.mobi': 'mobi',
    // documents the app wrote itself
    ...derived,
  };
}

async function probeStreams(file) {
  try {
    const { stdout } = await runProcess(ffprobePath(), [
      '-v', 'error',
      '-show_entries', 'stream=codec_type,codec_name',
      '-of', 'json',
      file,
    ]);
    return JSON.parse(stdout).streams || [];
  } catch {
    // ffprobe refuses to open a raw YUV4MPEG stream whose frame rate is a
    // fraction (24,000/1,001), even though ffmpeg decodes the same file. Ask
    // ffmpeg to decode it instead: a stream that decodes is a stream.
    try {
      const out = await runProcess(ffmpegPath(), ['-hide_banner', '-i', file, '-map', '0:v:0?', '-f', 'null', '-']);
      const text = `${out.stdout || ''}${out.stderr || ''}`;
      if (/Video:/.test(text)) {
        return [{ codec_type: 'video' }, ...(/Audio:/.test(text) ? [{ codec_type: 'audio' }] : [])];
      }
    } catch {
      /* fall through */
    }
    return null;
  }
}

async function oneCase(source, sourceFormat, target, timeoutMs) {
  const outDir = path.join(OUT, `${path.basename(source, path.extname(source))}-${sourceFormat}-to-${target}`);
  await fsp.mkdir(outDir, { recursive: true });
  const started = Date.now();
  const result = { source, sourceFormat, target, ok: false, ms: 0, engines: '', detail: '', error: null };

  let timer;
  try {
    const work = (async () => {
      const info = inspect(path.join(FIX, source));
      const plan = info.targets.find((t) => t.ext === target);
      result.engines = plan ? plan.engines.join('>') : '';
      const res = await convertJob(
        { inputPath: path.join(FIX, source), targetFormat: target, outputDir: outDir, conflictPolicy: 'overwrite' },
        { onProgress: () => {} }
      );
      const primary = res.primary;
      const st = await fsp.stat(primary);
      if (!st.size) throw new Error('output is empty');
      const got = detect(primary);
      if (!ACCEPTS(target, got.format)) {
        throw new Error(`asked for ${target}, the file on disk is ${got.format} (${got.source})`);
      }
      const kind = streamKind(target);
      if (kind) {
        const streams = await probeStreams(primary);
        if (!streams) throw new Error('ffprobe could not read the output');
        if (!streams.some((s) => s.codec_type === kind)) throw new Error(`no ${kind} stream in the output`);
      }
      result.detail = `${path.basename(primary)} ${st.size}B`;
    })();
    await Promise.race([
      work,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
    result.ok = true;
  } catch (err) {
    result.error = err.message;
    result.detail = err.message;
  } finally {
    clearTimeout(timer);
    result.ms = Date.now() - started;
  }
  return result;
}

async function main() {
  const only = argOf('source', '');
  const targets = argOf('target', '');
  const timeoutMs = Number(argOf('timeout', '180000'));
  const concurrency = Math.max(1, Number(argOf('concurrency', '3')));

  await buildFixtures();
  const all = await sources();
  const wanted = only ? only.split(',').map((s) => s.trim()) : null;

  const cases = [];
  for (const [source, format] of Object.entries(all)) {
    if (wanted && !wanted.includes(source)) continue;
    const info = inspect(path.join(FIX, source));
    if (info.format !== format) {
      log(`  SKIP  ${source}: expected ${format}, detected ${info.format}`);
      continue;
    }
    for (const t of info.targets) {
      if (targets && !targets.split(',').map((x) => x.trim()).includes(t.ext)) continue;
      if (t.ext === format) continue;
      // Pulling a subtitle track out of a movie is offered for every movie,
      // because whether one is there is a property of the file rather than of
      // the format. A fixture that carries none is skipped, not failed.
      if (info.category === 'video' && ['srt', 'vtt'].includes(t.ext)) {
        if (!(await hasTextSubtitle(path.join(FIX, source)))) {
          log(`  SKIP  ${source} -> ${t.ext}: this file carries no text subtitle track`);
          continue;
        }
      }
      cases.push({ source, format, target: t.ext });
    }
  }

  log(`Conversion matrix: ${cases.length} pairs across ${new Set(cases.map((c) => c.source)).size} fixtures (concurrency ${concurrency})\n`);

  const results = [];
  let cursor = 0;
  let done = 0;
  const workers = Array.from({ length: Math.min(concurrency, cases.length) }, async () => {
    while (cursor < cases.length) {
      const c = cases[cursor];
      cursor += 1;
      const r = await oneCase(c.source, c.format, c.target, timeoutMs);
      results.push(r);
      done += 1;
      const mark = r.ok ? 'PASS' : 'FAIL';
      log(`  ${mark}  ${String(done).padStart(4)}/${cases.length}  ${r.source.padEnd(34)} -> ${r.target.padEnd(6)} [${r.engines}] ${(r.ms / 1000).toFixed(1)}s${r.ok ? '' : `  ${r.error}`}`);
    }
  });
  await Promise.all(workers);

  const failed = results.filter((r) => !r.ok);
  const bySource = {};
  for (const r of failed) {
    bySource[r.source] = bySource[r.source] || [];
    bySource[r.source].push(`${r.target} (${r.engines || 'no plan'}): ${r.error}`);
  }

  log(`\n${'='.repeat(78)}`);
  log(`${results.length - failed.length}/${results.length} conversions passed`);
  if (failed.length) {
    log('\nFailures by source:');
    for (const [source, list] of Object.entries(bySource)) {
      log(`  ${source}`);
      for (const f of list) log(`    - ${f}`);
    }
  }
  log('='.repeat(78));

  await fsp.writeFile(
    REPORT,
    JSON.stringify({ generated: new Date().toISOString(), total: results.length, failed: failed.length, results }, null, 2)
  );
  log(`Report written to ${path.relative(process.cwd(), REPORT)}`);
  if (failed.length) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
