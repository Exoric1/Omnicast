'use strict';

/**
 * The tools added after 1.5.1:
 *   1. OCR (offline Tesseract): pictures and image-only PDFs to readable text.
 *   2. Watch folders: convert new files with a saved preset, with a log.
 *   3. Burn subtitles into a video as visible text.
 *   4. Music tag editor: MP3, M4A, FLAC and similar, saved without re-encoding.
 *   5. Image cleanup: background removal and simple upscaling.
 *
 * Every job works on real files, reports plain errors and can be stopped.
 * module.exports stays at the bottom of this file so registerIpc is always
 * exported (the 1.5.0 startup crash came from moving it above the export).
 */

const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { runProcess, readTextFile } = require('../core/util');
const bins = require('../core/bins');
const { inspect, convertJob } = require('../core/convert');
const { toolError } = require('../core/plain-error');
const log = require('../core/log');
const F = require('../core/formats');
const presets = require('../core/presets');
const ocr = require('../core/ocr');
const mediaTags = require('../core/media-tags');
const imageCleanupCore = require('../core/image-cleanup');
const watchCore = require('../core/watch');

const CANCELLED = 'Stopped at your request.';

function splitName(file) {
  const ext = path.extname(file);
  return { name: path.basename(file, ext), ext };
}

function extOf(p) {
  return path.extname(String(p || '')).slice(1).toLowerCase();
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

function ffmpegBin() {
  const bin = bins.ffmpegPath();
  if (!bin || !fs.existsSync(bin)) throw new Error('The bundled FFmpeg binary is missing on this build.');
  return bin;
}

function ffprobeBin() {
  const bin = bins.ffprobePath();
  if (!bin || !fs.existsSync(bin)) throw new Error('The bundled FFprobe binary is missing on this build.');
  return bin;
}

function abortError() {
  const err = new Error(CANCELLED);
  err.name = 'AbortError';
  err.code = 'CANCELLED';
  return err;
}

function checkAbort(signal) {
  if (signal && signal.aborted) throw abortError();
}

// ===========================================================================
// 1. OCR
// ===========================================================================

/**
 * Read text from a list of pictures and PDFs, save it beside each file (or in
 * the chosen folder) and return the text for the panel.
 */
async function ocrRun(payload, run) {
  const paths = [...new Set((Array.isArray(payload && payload.paths) ? payload.paths : []).map(String).filter(Boolean))];
  if (!paths.length) return { ok: false, error: 'Add at least one picture or PDF first.' };
  const format = payload && payload.format === 'md' ? 'md' : 'txt';
  const requestedOut = String((payload && payload.outputDir) || '').trim();
  const results = [];
  const done = [];
  const failed = [];

  for (let i = 0; i < paths.length; i += 1) {
    const file = paths[i];
    const base = path.basename(file);
    checkAbort(run && run.signal);
    run?.report(i / paths.length, `${base} (${i + 1} of ${paths.length})`);
    try {
      if (!fs.existsSync(file)) throw new Error('That file does not exist.');
      const info = inspect(file);
      const isPdf = info.format === 'pdf';
      if (!isPdf && info.category !== 'image') {
        throw new Error(`The file "${base}" is not a picture or a PDF, so OCR cannot read it.`);
      }
      if (info.format && !F.isAvailable(info.format)) {
        throw new Error(F.unavailableReason(info.format));
      }
      const res = await ocr.ocrFile(file, {
        format: info.format,
        signal: run && run.signal,
        onProgress: (p, note) => {
          const frac = Math.max(0, Math.min(1, Number(p) || 0));
          run?.report((i + frac) / paths.length, note ? `${base}: ${note}` : base);
        },
      });
      const text = res.text;
      const body = format === 'md' ? `# ${splitName(base).name}\n\n${text}\n` : `${text}\n`;
      const outputDir = requestedOut || path.dirname(file);
      await fsp.mkdir(outputDir, { recursive: true });
      const output = uniquePath(path.join(outputDir, `${splitName(file).name}-ocr.${format}`));
      await fsp.writeFile(output, body, 'utf8');
      const entry = {
        input: file,
        name: base,
        ok: true,
        output,
        bytes: Buffer.byteLength(body),
        pages: res.pages.length,
        confidence: res.confidence,
        text: text.slice(0, 4000),
        fullText: text.slice(0, 60000),
      };
      results.push(entry);
      done.push(entry);
      run?.report((i + 1) / paths.length, `${base} done`);
    } catch (err) {
      if ((run && run.signal && run.signal.aborted) || err?.name === 'AbortError' || err?.code === 'CANCELLED') {
        return { ok: false, cancelled: true, error: CANCELLED, done, failed, results };
      }
      const entry = { input: file, name: base, ok: false, error: toolError(err, { action: 'read text from', file: base, next: 'try a clearer picture or another file.', tool: 'ocr' }) };
      results.push(entry);
      failed.push(entry);
    }
  }
  run?.report(1, 'Done');
  return {
    ok: done.length > 0,
    done: done.length,
    failed: failed.length,
    results,
    format,
    error: done.length ? null : (failed[0] && failed[0].error) || 'No text was read.',
  };
}

// ===========================================================================
// 2. Watch folders
// ===========================================================================

let watchCtx = {
  getSettings: () => ({}),
  setSettings: async () => {},
  host: null,
};
const watchState = {
  running: false,
  watchers: new Map(),
  log: [],
  chain: Promise.resolve(),
  seq: 0,
};

function configureWatch(ctx) {
  watchCtx = {
    getSettings: (ctx && ctx.getSettings) || (() => ({})),
    setSettings: (ctx && ctx.setSettings) || (async () => {}),
    host: (ctx && ctx.host) || null,
  };
}

function currentFolders() {
  const s = watchCtx.getSettings() || {};
  return Array.isArray(s.watchFolders)
    ? s.watchFolders.filter((f) => f && typeof f === 'object' && f.id && f.dir && f.presetId)
    : [];
}

function logWatch(entry) {
  watchState.seq += 1;
  watchState.log.push({ id: `wlog-${Date.now()}-${watchState.seq}`, at: Date.now(), ...entry });
  if (watchState.log.length > 400) watchState.log.splice(0, watchState.log.length - 400);
}

function watchSnapshot() {
  const s = watchCtx.getSettings() || {};
  return {
    ok: true,
    running: watchState.running,
    folders: currentFolders(),
    presets: presets.list(Array.isArray(s.presets) ? s.presets : []).map((p) => ({
      id: p.id,
      name: p.name,
      target: p.target,
      builtin: Boolean(p.builtin),
    })),
    log: watchState.log.slice(-200),
  };
}

async function processWatchedFile(entryId, file) {
  const entry = currentFolders().find((f) => f.id === entryId);
  if (!entry) return;
  const s = watchCtx.getSettings() || {};
  const preset = presets.list(Array.isArray(s.presets) ? s.presets : []).find((p) => p.id === entry.presetId);
  if (!preset) {
    logWatch({
      folderId: entry.id,
      folder: entry.dir,
      input: file,
      name: path.basename(file),
      ok: false,
      error: `The preset "${entry.presetId}" no longer exists. Choose another preset for this folder.`,
    });
    return;
  }
  let info;
  try {
    info = inspect(file);
  } catch {
    return;
  }
  if (!info.format || !(info.targets || []).some((t) => t.ext === preset.target)) return;
  const outputDir = entry.outputDir || path.join(entry.dir, 'converted');
  try {
    await fsp.mkdir(outputDir, { recursive: true });
    const res = await convertJob(
      {
        inputPath: file,
        inputFormat: info.format,
        targetFormat: preset.target,
        outputDir,
        conflictPolicy: 'rename',
        options: {
          ...preset.options,
          pdfCompression: s.pdfCompression || 'high',
          keepMetadata: s.keepExif === true,
        },
      },
      { host: watchCtx.host }
    );
    logWatch({
      folderId: entry.id,
      folder: entry.dir,
      input: file,
      name: path.basename(file),
      ok: true,
      output: res.primary,
      target: preset.target,
      preset: preset.name,
      bytes: res.bytes,
    });
  } catch (err) {
    if (err && err.code === 'SKIP_EXISTING') return;
    logWatch({
      folderId: entry.id,
      folder: entry.dir,
      input: file,
      name: path.basename(file),
      ok: false,
      error: toolError(err, { action: 'convert', file: path.basename(file), next: 'try another copy or choose another format.', tool: 'watch' }),
    });
  }
}

function enqueueWatchFile(entryId, file) {
  watchState.chain = watchState.chain
    .then(() => processWatchedFile(entryId, file))
    .catch(() => {});
  return watchState.chain;
}

async function startFolderWatcher(entry) {
  if (watchState.watchers.has(entry.id)) return;
  const outputDir = entry.outputDir || path.join(entry.dir, 'converted');
  const watcher = watchCore.createFolderWatcher({
    dir: entry.dir,
    excludeDir: outputDir,
    onFile: (file) => enqueueWatchFile(entry.id, file),
    onError: (err) => {
      logWatch({ folderId: entry.id, folder: entry.dir, name: '', ok: false, error: toolError(err, { action: 'watch', file: entry.dir, next: 'check that the folder can still be read, then start watching again.', tool: 'watch' }) });
    },
  });
  await watcher.ready;
  watchState.watchers.set(entry.id, watcher);
}

async function startAllWatchers() {
  for (const entry of currentFolders()) {
    try {
      await startFolderWatcher(entry);
    } catch (err) {
      error: toolError(err, { action: 'watch', file: entry.dir, next: 'check that the folder can still be read, then start watching again.', tool: 'watch' })
    }
  }
  watchState.running = true;
}

async function resumeWatch() {
  const s = watchCtx.getSettings() || {};
  if (!s.watchRunning) return;
  if (!currentFolders().length) return;
  try {
    await startAllWatchers();
  } catch {
    watchState.running = false;
  }
}

async function watchAdd(payload) {
  const rawDir = String((payload && payload.dir) || '').trim();
  if (!rawDir) return { ok: false, error: 'Choose a folder to watch first.' };
  const dir = path.resolve(rawDir);
  try {
    if (!fs.statSync(dir).isDirectory()) return { ok: false, error: 'That path is not a folder.' };
  } catch {
    return { ok: false, error: 'That folder does not exist.' };
  }
  const presetId = String((payload && payload.presetId) || '').trim();
  if (!presetId) return { ok: false, error: 'Choose a preset first.' };
  const s = watchCtx.getSettings() || {};
  const preset = presets.list(Array.isArray(s.presets) ? s.presets : []).find((p) => p.id === presetId);
  if (!preset) return { ok: false, error: 'That preset no longer exists. Choose another preset.' };
  const folders = currentFolders();
  if (folders.some((f) => path.resolve(f.dir) === dir)) {
    return { ok: false, error: 'That folder is already in the watch list. Remove it first to change its preset or output folder.' };
  }
  const outRaw = String((payload && payload.outputDir) || '').trim();
  const outputDir = outRaw ? path.resolve(outRaw) : path.join(dir, 'converted');
  if (outputDir === dir) {
    return { ok: false, error: 'Choose a separate output folder, so converted files do not land back in the watched folder.' };
  }
  const entry = {
    id: `w-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    dir,
    presetId: preset.id,
    presetName: preset.name,
    outputDir,
  };
  const next = [...folders, entry];
  try {
    await watchCtx.setSettings({ watchFolders: next });
  } catch (err) {
    return { ok: false, error: toolError(err, { action: 'save the watch list for', file: dir, next: 'try again.', tool: 'watch' }) };
  }
  if (watchState.running) {
    try {
      await startFolderWatcher(entry);
    } catch (err) {
      const error = toolError(err, { action: 'watch', file: dir, next: 'check that the folder can still be read, then start watching again.', tool: 'watch' });
      log.warn('watch_add_failed', { error });
    }
  }
  return watchSnapshot();
}

async function watchRemove(payload) {
  const id = String((payload && payload.id) || '').trim();
  if (!id) return { ok: false, error: 'Choose a watched folder to remove.' };
  const folders = currentFolders();
  const entry = folders.find((f) => f.id === id);
  if (!entry) return { ok: false, error: 'That folder is not in the watch list.' };
  const watcher = watchState.watchers.get(id);
  if (watcher) {
    try {
      watcher.close();
    } catch {
      /* already closed */
    }
    watchState.watchers.delete(id);
  }
  try {
    await watchCtx.setSettings({ watchFolders: folders.filter((f) => f.id !== id) });
  } catch (err) {
    return { ok: false, error: toolError(err, { action: 'save the watch list for', file: entry.dir, next: 'try again.', tool: 'watch' }) };
  }
  return watchSnapshot();
}

async function watchStart() {
  if (!currentFolders().length) return { ok: false, error: 'Add a folder to watch first.' };
  if (watchState.running) return watchSnapshot();
  try {
    await watchCtx.setSettings({ watchRunning: true });
  } catch (err) {
    return { ok: false, error: toolError(err, { action: 'save the watch settings for', file: (currentFolders()[0] || {}).dir || 'watched-folders', next: 'try again.', tool: 'watch' }) };
  }
  await startAllWatchers();
  return watchSnapshot();
}

async function watchStop() {
  for (const watcher of watchState.watchers.values()) {
    try {
      watcher.close();
    } catch {
      /* already closed */
    }
  }
  watchState.watchers.clear();
  watchState.running = false;
  try {
    await watchCtx.setSettings({ watchRunning: false });
  } catch {
    /* still stopped this session */
  }
  return watchSnapshot();
}

function watchClearLog() {
  watchState.log = [];
  return watchSnapshot();
}

function shutdownWatch() {
  for (const watcher of watchState.watchers.values()) {
    try {
      watcher.close();
    } catch {
      /* already closed */
    }
  }
  watchState.watchers.clear();
  watchState.running = false;
}

// ===========================================================================
// 3. Burn subtitles into a video
// ===========================================================================

async function probeVideo(file) {
  const { stdout } = await runProcess(ffprobeBin(), [
    '-v', 'error',
    '-show_entries', 'format=duration:stream=index,codec_type,codec_name,width,height',
    '-of', 'json',
    file,
  ]);
  const data = JSON.parse(stdout || '{}');
  const streams = Array.isArray(data.streams) ? data.streams : [];
  const video = streams.find((s) => s.codec_type === 'video');
  const audio = streams.find((s) => s.codec_type === 'audio');
  return {
    width: Number(video && video.width) || 0,
    height: Number(video && video.height) || 0,
    videoCodec: (video && video.codec_name) || '',
    audioCodec: (audio && audio.codec_name) || '',
    hasAudio: Boolean(audio),
    duration: Number(data.format && data.format.duration) || 0,
  };
}

function cleanFontName(value) {
  const text = String(value || '')
    .replace(/[,'"\\:;{}\[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60);
  return text || 'Arial';
}

async function burnSubtitles(payload, run) {
  const video = String((payload && payload.path) || '').trim();
  const subtitle = String((payload && payload.subtitle) || '').trim();
  if (!video) return { ok: false, error: 'Choose a video first.' };
  if (!subtitle) return { ok: false, error: 'Choose a subtitle file (.srt, .vtt or .ass) first.' };
  if (!fs.existsSync(video)) return { ok: false, error: 'That video does not exist.' };
  if (!fs.existsSync(subtitle)) return { ok: false, error: 'That subtitle file does not exist.' };
  const subExt = extOf(subtitle);
  if (!['srt', 'vtt', 'ass', 'ssa'].includes(subExt)) {
    return { ok: false, error: 'Burn subtitles from an .srt, .vtt or .ass file.' };
  }
  checkAbort(run && run.signal);

  const textEngine = require('../core/engines/text');
  try {
    const raw = await readTextFile(subtitle);
    const cues = textEngine.parseSubtitle(raw, subExt === 'ssa' ? 'ass' : subExt);
    if (!Array.isArray(cues) || !cues.length) {
      return { ok: false, error: 'That subtitle file has no readable cues. Check that it is an .srt, .vtt or .ass file with subtitles in it.' };
    }
  } catch (err) {
    return { ok: false, error: toolError(err, { action: 'read', file: subtitle, next: 'check that it is an .srt, .vtt or .ass file with subtitles in it.', tool: 'subtitles' }) };
  }

  let info;
  try {
    info = await probeVideo(video);
  } catch (err) {
    return { ok: false, error: toolError(err, { action: 'read', file: video, next: 'try another copy of the video.', tool: 'subtitles' }) };
  }
  if (!info.width || !info.height) {
    return { ok: false, error: 'That file has no picture track, so subtitles cannot be burned into it.' };
  }

  const outputDir = String((payload && payload.outputDir) || '').trim() || path.dirname(video);
  const fontName = cleanFontName(payload && payload.fontName);
  const fontSize = Math.max(10, Math.min(96, Math.round(Number(payload && payload.fontSize) || 24)));
  let tempDir;
  let output;
  try {
    await fsp.mkdir(outputDir, { recursive: true });
    output = uniquePath(path.join(outputDir, `${splitName(video).name}-subtitled.mp4`));
    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'omnicast-subs-'));
  } catch (err) {
    return { ok: false, error: toolError(err, { action: 'prepare the output folder for', file: video, next: 'choose another output folder or check that the temp folder has free space.', tool: 'subtitles' }) };
  }
  const subCopy = path.join(tempDir, `subs.${subExt}`);

  try {
    // Copy the subtitle under a plain ASCII name and run FFmpeg from its folder:
    // this avoids every path-escaping problem in the subtitles filter.
    await fsp.copyFile(subtitle, subCopy);
    const style = `FontName=${fontName},FontSize=${fontSize},PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,BorderStyle=1,Outline=2,Shadow=0,Alignment=2,MarginV=24`;
    const args = [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
      '-i', video,
      '-vf', `subtitles=subs.${subExt}:force_style='${style}'`,
      '-map', '0:v:0',
      '-map', '0:a?',
      '-c:v', 'libx264',
      '-preset', 'medium',
      '-crf', '20',
      '-pix_fmt', 'yuv420p',
      '-c:a', 'copy',
      '-movflags', '+faststart',
      output,
    ];
    run?.report(0.05, 'Burning subtitles into the video…');
    await runProcess(ffmpegBin(), args, {
      cwd: tempDir,
      signal: run && run.signal,
      onStderr: (chunk) => {
        const m = /time=(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(String(chunk || ''));
        if (m && info.duration > 0) {
          const seconds = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
          run?.report(Math.max(0.05, Math.min(0.99, seconds / info.duration)), 'Burning subtitles into the video…');
        }
      },
    });
    if (!fs.existsSync(output) || fs.statSync(output).size === 0) {
      throw new Error('no output file was written');
    }
    run?.report(1, 'Done');
    return {
      ok: true,
      output,
      bytes: fs.statSync(output).size,
      duration: info.duration,
      font: fontName,
      fontSize,
    };
  } catch (err) {
    await fsp.rm(output, { force: true }).catch(() => {});
    if ((run && run.signal && run.signal.aborted) || err?.name === 'AbortError') {
      return { ok: false, cancelled: true, error: CANCELLED };
    }
    return { ok: false, error: toolError(err, { action: 'burn subtitles into', file: video, next: 'try another copy of the video or subtitle file.', tool: 'subtitles' }) };
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

// ===========================================================================
// 4. Music tag editor
// ===========================================================================

async function musicRead(payload) {
  try {
    return await mediaTags.readTags(payload && payload.path);
  } catch (err) {
    return { ok: false, error: toolError(err, { action: 'read music tags from', file: payload && payload.path, next: 'try another copy or check that it is an audio file.', tool: 'music_tags' }) };
  }
}

async function musicSave(payload) {
  try {
    return await mediaTags.writeTags(payload || {});
  } catch (err) {
    return { ok: false, error: toolError(err, { action: 'save the tags for', file: payload && payload.path, next: 'close any program using the file, then try again.', tool: 'music_tags' }) };
  }
}

// ===========================================================================
// 5. Image cleanup
// ===========================================================================

async function imageCleanupRun(payload, run) {
  try {
    checkAbort(run && run.signal);
    run?.report(0.1, 'Cleaning up the picture…');
    const result = await imageCleanupCore.cleanupImage(payload || {});
    run?.report(1, 'Done');
    return result;
  } catch (err) {
    if ((run && run.signal && run.signal.aborted) || err?.name === 'AbortError') {
      return { ok: false, cancelled: true, error: CANCELLED };
    }
    return { ok: false, error: toolError(err, { action: 'clean up', file: payload && payload.path, next: 'try another copy of the picture or choose another format.', tool: 'image_cleanup' }) };
  }
}

// ===========================================================================
// IPC registration
// ===========================================================================

function registerIpc({ handle, long, quick, host, getSettings, setSettings }) {
  configureWatch({ getSettings, setSettings, host });
  void resumeWatch();

  handle('t15:ocr', long((p, run) => ocrRun(p, run)));
  handle('t15:watchList', quick(() => watchSnapshot()));
  handle('t15:watchAdd', quick((p) => watchAdd(p)));
  handle('t15:watchRemove', quick((p) => watchRemove(p)));
  handle('t15:watchStart', quick(() => watchStart()));
  handle('t15:watchStop', quick(() => watchStop()));
  handle('t15:watchClearLog', quick(() => watchClearLog()));
  handle('t15:burnSubs', long((p, run) => burnSubtitles(p, run)));
  handle('t15:musicRead', quick((p) => musicRead(p)));
  handle('t15:musicSave', quick((p) => musicSave(p)));
  handle('t15:imageCleanup', long((p, run) => imageCleanupRun(p, run)));
}

module.exports = {
  // 1
  ocrRun,
  // 2
  configureWatch,
  watchSnapshot,
  watchAdd,
  watchRemove,
  watchStart,
  watchStop,
  watchClearLog,
  resumeWatch,
  processWatchedFile,
  shutdownWatch,
  // 3
  burnSubtitles,
  probeVideo,
  // 4
  musicRead,
  musicSave,
  // 5
  imageCleanupRun,
  // IPC
  registerIpc,
};
