'use strict';

/**
 * Checks for the tools added in 1.5.2, without a window.
 *
 * Every check drives the real backend on real files in a scratch folder:
 *   - OCR on a picture and on an image-only PDF (also as a queue target)
 *   - watch folders: preset conversion, output folder excluded, start/stop
 *   - burning subtitles into a video
 *   - music tag editing without re-encoding the audio
 *   - image background removal and upscaling
 *
 *   npm run check:15
 */

const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');

const T = require('../src/main/tools15');
const everyday = require('../src/main/everyday');
const bins = require('../src/core/bins');
const { runProcess } = require('../src/core/util');
const { convertJob, inspect } = require('../src/core/convert');
const { planRoute, reachableTargets } = require('../src/core/plan');

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
}

const ROOT = path.join(os.tmpdir(), `omnicast-tools15-${process.pid}`);
let runSeq = 0;
const begin = () => everyday.beginRun(`t15-${++runSeq}`, null);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fresh(name) {
  const dir = path.join(ROOT, name);
  await fsp.rm(dir, { recursive: true, force: true });
  await fsp.mkdir(dir, { recursive: true });
  return dir;
}

async function ff(args) {
  return runProcess(bins.ffmpegPath(), ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args]);
}

async function videoHash(file) {
  const { stdout } = await runProcess(bins.ffmpegPath(), [
    '-hide_banner', '-loglevel', 'error', '-i', file, '-map', '0:a', '-c', 'copy', '-f', 'md5', '-',
  ]);
  return String(stdout || '').trim();
}

async function main() {
  await fsp.rm(ROOT, { recursive: true, force: true });
  await fsp.mkdir(ROOT, { recursive: true });
  const sharp = require('sharp');
  const { PDFDocument } = require('pdf-lib');

  const textImage = async (file) => {
    const svg = Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="220"><rect width="100%" height="100%" fill="#ffffff"/><text x="40" y="140" font-family="Arial, Helvetica, sans-serif" font-size="72" font-weight="700" fill="#000000">Hello OCR Test 2026</text></svg>`
    );
    await sharp(svg).png().toFile(file);
    return file;
  };

  // =======================================================================
  // 14. OCR
  // =======================================================================
  {
    const dir = await fresh('ocr');
    const png = await textImage(path.join(dir, 'words.png'));

    const route = planRoute('png', 'txt', { platform: 'win32' });
    check(
      'a picture now offers text through the OCR engine',
      route.ok && route.steps.some((s) => s.engine === 'ocr'),
      route.ok ? route.steps.map((s) => s.engine).join(' -> ') : route.reason
    );
    const reach = reachableTargets('png', 'win32');
    check('picture targets include plain text, Markdown and HTML but not sound', reach.has('txt') && reach.has('md') && reach.has('html') && !reach.has('mp3'));
    const info = inspect(png);
    check('the inspector lists Text as a target for a picture', info.targets.some((t) => t.ext === 'txt' && t.engines.includes('ocr')));

    const res = await T.ocrRun({ paths: [png], format: 'txt', outputDir: path.join(dir, 'out') }, begin());
    const text = res.ok ? await fsp.readFile(res.results[0].output, 'utf8') : '';
    check(
      'OCR reads a picture into a real text file',
      res.ok && res.done === 1 && /Hello OCR Test 2026/i.test(text) && res.results[0].confidence > 50,
      res.ok ? `${JSON.stringify(text.trim())}, confidence ${res.results[0].confidence}` : res.error
    );

    const md = await T.ocrRun({ paths: [png], format: 'md' }, begin());
    const mdText = md.ok ? await fsp.readFile(md.results[0].output, 'utf8') : '';
    check('OCR can save Markdown beside the picture', md.ok && /^# words\n/.test(mdText) && /Hello OCR Test/i.test(mdText), md.error || baseName(md.results[0] && md.results[0].output));

    // An image-only PDF (a scan): OCR through the tool and through the queue.
    const pdfPath = path.join(dir, 'scan.pdf');
    const pngBytes = await sharp(png).png().toBuffer();
    const pdf = await PDFDocument.create();
    const page = pdf.addPage([595.28, 841.89]);
    const embedded = await pdf.embedPng(pngBytes);
    page.drawImage(embedded, { x: 40, y: 560, width: 515, height: 126 });
    await fsp.writeFile(pdfPath, await pdf.save());

    const pdfRes = await T.ocrRun({ paths: [pdfPath], format: 'txt', outputDir: path.join(dir, 'pdfout') }, begin());
    const pdfText = pdfRes.ok ? await fsp.readFile(pdfRes.results[0].output, 'utf8') : '';
    check(
      'OCR reads an image-only PDF page by page',
      pdfRes.ok && /Hello OCR Test 2026/i.test(pdfText),
      pdfRes.ok ? JSON.stringify(pdfText.trim().slice(0, 60)) : pdfRes.error
    );

    const queued = await convertJob({ inputPath: pdfPath, targetFormat: 'txt', outputDir: path.join(dir, 'queue') });
    const queueText = await fsp.readFile(queued.primary, 'utf8');
    check(
      'a scanned PDF converts to text from the queue as well',
      /Hello OCR Test 2026/i.test(queueText),
      JSON.stringify(queueText.trim().slice(0, 60))
    );

    const wrong = await T.ocrRun({ paths: [path.join(dir, 'not-here.txt')], format: 'txt' }, begin());
    const notImage = path.join(dir, 'note.txt');
    await fsp.writeFile(notImage, 'just words\n');
    const refused = await T.ocrRun({ paths: [notImage], format: 'txt' }, begin());
    check(
      'a file that is not a picture or PDF is refused in words',
      !wrong.ok && refused.ok === false && /not a picture or a PDF/i.test(refused.results[0].error),
      refused.results[0] && refused.results[0].error
    );

    const blank = path.join(dir, 'blank.png');
    await sharp({ create: { width: 300, height: 200, channels: 3, background: '#ffffff' } }).png().toFile(blank);
    const empty = await T.ocrRun({ paths: [blank], format: 'txt' }, begin());
    check(
      'a picture with no words is reported plainly, not saved empty',
      empty.ok === false && empty.results[0].ok === false && /No readable text was found/i.test(empty.results[0].error),
      empty.results[0] && empty.results[0].error
    );
  }

  // =======================================================================
  // 15. Watch folders
  // =======================================================================
  {
    const dir = await fresh('watch');
    const outDir = path.join(dir, 'converted');
    const oldFile = path.join(dir, 'old.png');
    await sharp({ create: { width: 40, height: 40, channels: 3, background: { r: 10, g: 90, b: 160 } } }).png().toFile(oldFile);
    await sleep(120);

    const settingsRef = {
      presets: [{ id: 'watch-webp', name: 'Watch WebP', target: 'webp', options: { quality: 80 } }],
      watchFolders: [],
      watchRunning: false,
    };
    T.configureWatch({
      getSettings: () => settingsRef,
      setSettings: async (patch) => {
        Object.assign(settingsRef, patch);
        return settingsRef;
      },
      host: {},
    });

    const noPreset = await T.watchAdd({ dir, presetId: 'missing-preset' });
    check('a watched folder needs a real preset', noPreset.ok === false && /preset/i.test(noPreset.error), noPreset.error);

    const added = await T.watchAdd({ dir, presetId: 'watch-webp', outputDir: outDir });
    check(
      'a folder can be added to the watch list with a preset and output folder',
      added.ok && added.folders.length === 1 && added.folders[0].presetId === 'watch-webp' && added.folders[0].outputDir === outDir,
      added.ok ? `${added.folders.length} folder` : added.error
    );
    const duplicate = await T.watchAdd({ dir, presetId: 'watch-webp' });
    check('the same folder cannot be added twice', duplicate.ok === false && /already/i.test(duplicate.error), duplicate.error);

    const started = await T.watchStart();
    check('watching starts and is remembered', started.ok && started.running === true && settingsRef.watchRunning === true);

    const newFile = path.join(dir, 'fresh.png');
    await sharp({ create: { width: 60, height: 40, channels: 3, background: { r: 200, g: 60, b: 40 } } }).png().toFile(newFile);

    let logEntry = null;
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && !logEntry) {
      await sleep(400);
      const snap = T.watchSnapshot();
      logEntry = (snap.log || []).find((l) => l.name === 'fresh.png') || null;
    }
    const outputFile = logEntry && logEntry.output;
    check(
      'a new file dropped in the watched folder is converted with the preset',
      Boolean(logEntry && logEntry.ok && outputFile && fs.existsSync(outputFile) && logEntry.target === 'webp' && logEntry.preset === 'Watch WebP'),
      logEntry ? (logEntry.ok ? `${path.basename(outputFile)}, ${logEntry.target}` : logEntry.error) : 'no log entry in 15s'
    );
    const outInfo = outputFile && fs.existsSync(outputFile) ? await sharp(outputFile).metadata() : null;
    check('the watched conversion really wrote WebP', Boolean(outInfo && outInfo.format === 'webp'), outInfo && outInfo.format);

    await sleep(1400);
    const snapAfter = T.watchSnapshot();
    check(
      'old files are left alone and results do not trigger another conversion',
      !snapAfter.log.some((l) => l.name === 'old.png') && snapAfter.log.filter((l) => l.ok).length === 1 && !fs.existsSync(path.join(outDir, 'fresh (2).webp')),
      `${snapAfter.log.length} log entries`
    );

    const stopped = await T.watchStop();
    check('watching stops and the stopped state is saved', stopped.ok && stopped.running === false && settingsRef.watchRunning === false);

    const removed = await T.watchRemove({ id: added.folders[0].id });
    check('a folder can be removed from the watch list', removed.ok && removed.folders.length === 0);
    T.shutdownWatch();
  }

  // =======================================================================
  // 16. Burn subtitles into a video
  // =======================================================================
  {
    const dir = await fresh('subs');
    const video = path.join(dir, 'clip.mp4');
    await ff([
      '-f', 'lavfi', '-i', 'color=c=black:s=320x240:d=2',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', video,
    ]);
    const srt = path.join(dir, 'words.srt');
    await fsp.writeFile(srt, '1\n00:00:00,000 --> 00:00:01,500\nHello burned words\n');
    const info = await T.probeVideo(video);
    check('the video probe reads size, duration and audio', info.width === 320 && info.height === 240 && info.hasAudio && info.duration > 1, `${info.width}x${info.height}, ${info.duration}s`);

    const res = await T.burnSubtitles({ path: video, subtitle: srt, fontName: 'Arial', fontSize: 24, outputDir: path.join(dir, 'out') }, begin());
    check('subtitles burn into a new video', res.ok && fs.existsSync(res.output) && res.bytes > 0, res.error || `${res.bytes} bytes`);

    if (res.ok) {
      const frame = path.join(dir, 'frame.png');
      await ff(['-ss', '0.5', '-i', res.output, '-frames:v', '1', frame]);
      const raw = await sharp(frame).raw().toBuffer({ resolveWithObject: true });
      let bright = 0;
      for (let i = 0; i < raw.data.length; i += raw.info.channels) {
        if (raw.data[i] > 200 && raw.data[i + 1] > 200 && raw.data[i + 2] > 200) bright += 1;
      }
      check('the burned words are visible on the frame', bright > 80, `${bright} bright pixels`);
      const outInfo = await T.probeVideo(res.output);
      check('the sound track is kept', outInfo.hasAudio && Boolean(outInfo.audioCodec), outInfo.audioCodec);
    } else {
      check('the burned words are visible on the frame', false, 'burn failed');
      check('the sound track is kept', false, 'burn failed');
    }

    await fsp.writeFile(path.join(dir, 'empty.vtt'), 'WEBVTT\n\n');
    const empty = await T.burnSubtitles({ path: video, subtitle: path.join(dir, 'empty.vtt') }, begin());
    check('a subtitle file with no cues is refused in words', empty.ok === false && /no readable cues/i.test(empty.error), empty.error);
    const wrongPath = path.join(dir, 'wrong.txt');
    await fsp.writeFile(wrongPath, 'not subtitles\n');
    const wrongExt = await T.burnSubtitles({ path: video, subtitle: wrongPath }, begin());
    check('a non-subtitle file is refused plainly', wrongExt.ok === false && /\.srt, \.vtt or \.ass/.test(wrongExt.error), wrongExt.error);
  }

  // =======================================================================
  // 17. Music tag editor
  // =======================================================================
  {
    const dir = await fresh('tags');
    const wav = path.join(dir, 'tone.wav');
    await ff(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.6', wav]);
    const cover = path.join(dir, 'cover.png');
    await sharp({ create: { width: 80, height: 80, channels: 3, background: { r: 200, g: 30, b: 60 } } }).png().toFile(cover);

    const codecs = { mp3: 'libmp3lame', m4a: 'aac', flac: 'flac' };
    for (const ext of ['mp3', 'm4a', 'flac']) {
      const file = path.join(dir, `song.${ext}`);
      await ff(['-i', wav, '-c:a', codecs[ext], file]);
      const beforeHash = await videoHash(file);
      const saved = await T.musicSave({
        path: file,
        tags: { title: 'Test Title', artist: 'Test Artist', album: 'Test Album', track: '3', year: '2024' },
        coverPath: cover,
      });
      const loaded = saved.ok ? await T.musicRead({ path: file }) : null;
      check(
        `${ext.toUpperCase()}: tags and cover art save and read back`,
        Boolean(saved.ok && loaded && loaded.ok && loaded.tags.title === 'Test Title' && loaded.tags.artist === 'Test Artist' && loaded.tags.album === 'Test Album' && loaded.tags.track === '3' && loaded.tags.year === '2024' && loaded.hasCover && /^data:image\/png;base64,/.test(loaded.cover || '')),
        saved.ok ? JSON.stringify(loaded && loaded.tags) : saved.error
      );
      const afterHash = await videoHash(file);
      check(`${ext.toUpperCase()}: the audio is not re-encoded when tags are saved`, beforeHash === afterHash && beforeHash.length > 4, saved.error || beforeHash.slice(0, 20));
    }

    // Clearing a field and removing the cover on the MP3.
    const mp3 = path.join(dir, 'song.mp3');
    const cleared = await T.musicSave({ path: mp3, tags: { title: '', artist: 'Test Artist', album: 'Test Album', track: '3', year: '2024' }, removeCover: true });
    check(
      'a tag can be cleared and cover art removed',
      cleared.ok && cleared.tags.title === '' && cleared.tags.artist === 'Test Artist' && cleared.hasCover === false,
      cleared.ok ? JSON.stringify(cleared.tags) : cleared.error
    );

    // OGG tags (stored on the stream) still read and write.
    const ogg = path.join(dir, 'song.ogg');
    await ff(['-i', wav, '-c:a', 'libvorbis', ogg]);
    const oggSaved = await T.musicSave({ path: ogg, tags: { title: 'Ogg Song', artist: 'Ogg Artist', album: 'Ogg Album', track: '2', year: '2021' } });
    const oggRead = oggSaved.ok ? await T.musicRead({ path: ogg }) : null;
    check('OGG tags can be edited too', Boolean(oggSaved.ok && oggRead && oggRead.tags.title === 'Ogg Song' && oggRead.tags.artist === 'Ogg Artist'), oggSaved.ok ? JSON.stringify(oggRead && oggRead.tags) : oggSaved.error);

    const notMusic = path.join(dir, 'note.txt');
    await fsp.writeFile(notMusic, 'hello\n');
    const readBad = await T.musicRead({ path: notMusic });
    check('a file with no audio is refused plainly', readBad.ok === false && /audio|music/i.test(readBad.error), readBad.error);

    const unsupported = path.join(dir, 'clip.aac');
    await ff(['-i', wav, '-c:a', 'aac', unsupported]);
    const saveBad = await T.musicSave({ path: unsupported, tags: { title: 'No' } });
    check('a format that cannot hold tags says so', saveBad.ok === false && /cannot store music tags/i.test(saveBad.error), saveBad.error);
  }

  // =======================================================================
  // 18. Image cleanup
  // =======================================================================
  {
    const dir = await fresh('cleanup');
    const src = path.join(dir, 'square.png');
    const svg = Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><rect width="200" height="200" fill="#ffffff"/><rect x="60" y="60" width="80" height="80" fill="#e11d48"/></svg>`
    );
    await sharp(svg).png().toFile(src);
    const outDir = path.join(dir, 'out');

    const res = await T.imageCleanupRun({ path: src, removeBackground: true, tolerance: 30, scale: 1, format: 'png', outputDir: outDir }, begin());
    let cornerAlpha = null;
    let centreAlpha = null;
    if (res.ok) {
      const raw = await sharp(res.output).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      const ch = raw.info.channels;
      const w = raw.info.width;
      cornerAlpha = raw.data[3];
      centreAlpha = raw.data[(100 * w + 100) * ch + 3];
    }
    check(
      'background removal clears the plain background and keeps the subject',
      res.ok && res.removedPixels > 1000 && cornerAlpha === 0 && centreAlpha === 255,
      res.ok ? `${res.removedPixels} pixels cleared, corner alpha ${cornerAlpha}, centre alpha ${centreAlpha}` : res.error
    );

    const up = await T.imageCleanupRun({ path: src, removeBackground: false, scale: 2, sharpen: true, format: 'png', outputDir: outDir }, begin());
    const upMeta = up.ok ? await sharp(up.output).metadata() : null;
    check('upscaling doubles the picture size', Boolean(up.ok && upMeta && upMeta.width === 400 && upMeta.height === 400), up.ok ? `${upMeta.width}x${upMeta.height}` : up.error);

    const both = await T.imageCleanupRun({ path: src, removeBackground: true, tolerance: 30, scale: 3, format: 'jpg', background: '#f1f5f9', outputDir: outDir }, begin());
    const bothMeta = both.ok ? await sharp(both.output).metadata() : null;
    check('background removal and upscaling work together', Boolean(both.ok && bothMeta && bothMeta.width === 600 && bothMeta.format === 'jpeg'), both.ok ? `${bothMeta.width}x${bothMeta.height}, ${bothMeta.format}` : both.error);

    const none = await T.imageCleanupRun({ path: src, removeBackground: false, scale: 1 }, begin());
    check('doing nothing is refused with a plain message', none.ok === false && /Choose background removal or an upscale/i.test(none.error), none.error);
  }

  await fsp.rm(ROOT, { recursive: true, force: true }).catch(() => {});
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} new tool checks passed.`);
  process.exit(failed.length ? 1 : 0);
}

function baseName(p) {
  return String(p || '').split(/[\\/]/).pop();
}

main().catch((err) => {
  console.error('tools15 check crashed:', err);
  process.exit(1);
});
