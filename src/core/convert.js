'use strict';

const fsp = require('fs/promises');
const fs = require('fs');
const path = require('path');
const F = require('./formats');
const { detect, describe } = require('./detect');
const { planRoute, reachableTargets, transformEngine } = require('./plan');
const engines = require('./engines');
const log = require('./log');
const { redactPaths, isPlainMessage } = require('./plain-error');
const { tempFile, ensureDir, safeName } = require('./util');

/**
 * The orchestrator.
 *
 * A job is one file and one target format. We plan a route (possibly several
 * chained engines), then execute it step by step, writing intermediates to a
 * scratch directory and the final artefact to the user's chosen destination.
 */

/**
 * The list of targets a format can reach never changes while the app runs.
 * Building it walks the whole engine graph, so compute it once per format and
 * reuse it: a 200-file drop is 200 lookups instead of 200 graph walks.
 */
const targetCache = new Map();

function targetsForFormat(format, platform) {
  const key = `${platform}\u0000${format}`;
  let cached = targetCache.get(key);
  if (!cached) {
    cached = [];
    const reach = reachableTargets(format, platform);
    for (const [target, steps] of reach) {
      const meta = F.meta(target);
      cached.push({
        ext: target,
        label: meta.label,
        cat: meta.cat,
        engines: steps.map((s) => s.engine),
        steps: steps.length,
      });
    }
    // A file can be rewritten in its own format when a change was asked for —
    // a trim, a resize, a bitrate, removing metadata — so that is offered too,
    // named so nobody mistakes it for a copy.
    const transform = transformEngine(format, platform);
    if (transform) {
      const meta = F.meta(format);
      cached.push({
        ext: format,
        label: `${meta.label} (re-encode)`,
        cat: meta.cat,
        engines: [transform],
        steps: 1,
        same: true,
      });
    }
    cached.sort((a, b) => a.cat.localeCompare(b.cat) || a.ext.localeCompare(b.ext));
    targetCache.set(key, cached);
  }
  return cached.map((t) => ({ ...t, engines: t.engines.slice() }));
}

/** Everything the UI needs to know about a file before converting it. */
function inspect(filePath, platform = process.platform) {
  const info = describe(filePath);
  let size = 0;
  let mtime = 0;
  let statError = null;
  try {
    const st = fs.statSync(filePath);
    size = st.size;
    mtime = st.mtimeMs;
  } catch (err) {
    statError = err;
  }

  const availableHere = info.format ? F.isAvailable(info.format, platform) : false;
  const targets = info.format && availableHere ? targetsForFormat(info.format, platform) : [];

  return {
    path: filePath,
    name: path.basename(filePath),
    dir: path.dirname(filePath),
    size,
    mtime,
    format: info.format,
    formatLabel: info.label,
    category: info.category,
    detectedBy: info.source,
    extension: info.ext,
    targets,
    // A file this build can name but not convert says why, instead of showing
    // up as "ready" with nothing to choose or as an unknown file type.
    unsupported: info.format
      ? !availableHere
        ? F.unavailableReason(info.format, platform)
        : !targets.length
          ? unsupportedReason(info.format, info.ext)
          : null
      : null,
    missing: Boolean(statError && ['ENOENT', 'ENOTDIR'].includes(statError.code)),
    unreadable: Boolean(statError && !['ENOENT', 'ENOTDIR'].includes(statError.code)),
    error: info.format
      ? null
      : statError
        ? ['ENOENT', 'ENOTDIR'].includes(statError.code)
          ? 'This file is no longer there. It may have been moved or renamed.'
          : 'This file cannot be read. It may be open in another program, or you may not have permission to read it.'
        : unrecognisedMessage(info),
  };
}

/**
 * A damaged file is the most common real-world failure: a half-copied movie, a
 * photo saved when the disk was full. The engine's own words are accurate but
 * unreadable, so the shape of the damage is recognised and said plainly; the
 * original text is kept after it for anyone who needs the detail.
 */
const DAMAGE_PATTERNS = [
  [/could not load the "sharp" module/i, 'The picture engine could not load on this build. Reinstall Omnicast from its installer.'],
  [/moov atom not found/i, 'The file is incomplete or damaged: its index is missing. Re-copy or re-download it.'],
  [/invalid data found when processing input|failed to read frame size|error opening input|could not find codec parameters/i, 'The file is damaged or is not the format its name says. Try another copy or choose another format.'],
  [/unexpected end of file|end of file/i, 'The file is cut short. It was not fully copied or downloaded. Copy it again.'],
  [/input file contains unsupported image format|unsupported image format/i, 'The picture is damaged or is not a real image file. Try another copy.'],
  [/premature end of (png|jpeg) file|png error|jpeg error/i, 'The picture is truncated or damaged. Try another copy.'],
  [/corrupted zip|end of central directory|invalid zip|incorrect header check|bad zip/i, 'The file is damaged or incomplete: it is not a valid archive for its type. Try another copy.'],
  [/corrupt header|xml parse error|couldn't find end of start tag/i, 'The picture is damaged or is not a valid SVG file. Try another copy.'],
  [/invalid pdf structure|no pdf header|failed to parse pdf/i, 'The PDF is damaged or is not a real PDF file. Try another copy.'],
  [/unexpected end of json|expected property name|deficient indentation|unterminated .*array|invalid yaml|yaml exception/i, 'The file is damaged or is not valid data for its type. Try another copy or choose another format.'],
  [/\bEEXIST\b.*mkdir|\bENOTDIR\b/i, 'The save folder is a file, not a folder. Choose another folder.'],
  [/no such file or directory/i, 'The file disappeared before it could be read. Add it again.'],
  [/permission denied|EBUSY|resource busy|\bEPERM\b|\bEACCES\b/i, 'The file is in use by another program, or this folder cannot be written to. Close the program or choose another folder.'],
  [/no space left|ENOSPC/i, 'There is no space left on the disk. Free some space, then try again.'],
];

/**
 * A message the engines already wrote for people, such as "This file has no
 * subtitle track to extract." Those pass through untouched. Raw library text
 * (single words, stack lines, error codes, paths) does not.
 */
function isPlainEngineMessage(message) {
  return isPlainMessage(message);
}

/**
 * A readable sentence for a failed conversion, with the engine's text kept.
 * The error object is tagged as damaged so nothing retries it pointlessly.
 * Any technical error no pattern matches gets a plain last-resort sentence that
 * names the file and gives a next step; the engine's own words stay in the log.
 */
function friendlyError(err, fileName) {
  const message = String(err?.message || 'The conversion failed.');
  if (err?.code === 'UNSUPPORTED' || err?.code === 'SAME_FORMAT' || err?.code === 'UNKNOWN_SOURCE') return message;
  for (const [pattern, text] of DAMAGE_PATTERNS) {
    if (!pattern.test(message)) continue;
    // The engine's own line is technical detail: keep it on the error for the
    // log, never in the sentence the user reads.
    const detail = redactPaths(message.split('\n').filter(Boolean).slice(-1)[0] || '');
    if (err && typeof err === 'object') {
      err.code = 'DAMAGED';
      err.engineDetail = detail;
    }
    const base = path.basename(String(fileName || '').trim());
    const safe = base.replace(/[\r\n\t"]/g, ' ').trim();
    const shown = safe ? `"${safe.length > 80 ? `${safe.slice(0, 77)}…` : safe}"` : 'the file';
    return `Could not convert ${shown}; ${text.charAt(0).toLowerCase()}${text.slice(1)}`;
  }
  if (isPlainEngineMessage(message)) return redactPaths(message);
  const technical = redactPaths(message) || 'The engine gave no detail.';
  if (err && typeof err === 'object') {
    err.engineDetail = technical;
    err.lastResort = true;
  }
  const base = path.basename(String(fileName || '').trim());
  const safe = base.replace(/[\r\n\t"]/g, ' ').trim();
  const shown = safe ? `"${safe.length > 80 ? `${safe.slice(0, 77)}…` : safe}"` : 'the file';
  return `Could not convert ${shown}; try another copy or choose another format.`;
}

/**
 * Why a recognised format has no conversions: its own note when it has one
 * (.bgl, .spb), else a plain sentence.
 */
function unsupportedReason(format, ext) {
  const meta = F.meta(format);
  if (meta && meta.unsupported) return meta.unsupported;
  const label = (meta && meta.label) || `.${ext || format}`;
  return `${label} is recognised, but no engine in Omnicast can convert it.`;
}

/**
 * A disc image has no format ffmpeg can open, so say what to do about it
 * instead of the generic "not recognised".
 */
function unrecognisedMessage(info) {
  if (info.ext === 'iso') {
    return 'Disc images (.iso) cannot be read directly. Mount or open the image, then add the biggest clip from its BDMV/STREAM folder — or drop that folder in on its own.';
  }
  const NOPE = {
    heic: 'HEIC/HEIF photos cannot be read here: the bundled image engine has no HEVC decoder. Save or export the photo as JPEG or PNG first.',
    heif: 'HEIC/HEIF photos cannot be read here: the bundled image engine has no HEVC decoder. Save or export the photo as JPEG or PNG first.',
    jxl: 'JPEG XL (.jxl) cannot be read here: neither bundled engine has a JPEG XL codec. Convert it to PNG or JPEG in another tool first.',
    dng: 'Camera raw files cannot be read here: no raw developer is bundled. Export the photo as TIFF or JPEG from your camera software first.',
    cr2: 'Camera raw files cannot be read here: no raw developer is bundled. Export the photo as TIFF or JPEG from your camera software first.',
    cr3: 'Camera raw files cannot be read here: no raw developer is bundled. Export the photo as TIFF or JPEG from your camera software first.',
    nef: 'Camera raw files cannot be read here: no raw developer is bundled. Export the photo as TIFF or JPEG from your camera software first.',
    arw: 'Camera raw files cannot be read here: no raw developer is bundled. Export the photo as TIFF or JPEG from your camera software first.',
    ape: "Monkey's Audio (.ape) cannot be read here: ffmpeg can decode it, but this build of the app cannot produce one to verify against, so it is not offered.",
    dff: 'DSDIFF (.dff) cannot be read here: the bundled ffmpeg has no DSDIFF reader. A .dsf file works.',
    cbr: 'RAR comic archives (.cbr) cannot be read here: unrar is not bundled. Unpack it and add the folder, or save it as .cbz.',
    rar: 'RAR archives cannot be read here: unrar is not bundled.',
    ppt: 'Old PowerPoint (.ppt) files cannot be read here: the bundled reader handles the modern .pptx format. Save or export it as .pptx first.',
  };
  if (NOPE[info.ext]) return NOPE[info.ext];
  if (info.ext === 'spb' || info.ext === 'bgl' || info.ext === 'aig') return unsupportedReason(info.ext, info.ext);
  return 'This file type was not recognised.';
}

/**
 * The path a conversion would normally produce, before any "keep both" rename.
 * Used by "skip files already converted", which asks exactly one question: does
 * the result of this file already exist?
 */
function plainOutputPath(inputPath, targetExt, outputDir) {
  const dir = outputDir || path.dirname(inputPath);
  const base = safeName(path.basename(inputPath, path.extname(inputPath)));
  return path.join(dir, `${base}.${targetExt}`);
}

/** Pick a destination path that does not clobber an existing file. */
async function resolveOutputPath(inputPath, targetExt, opts = {}) {
  const dir = opts.outputDir ? opts.outputDir : path.dirname(inputPath);
  const existing = await fsp.stat(dir).catch(() => null);
  if (existing && !existing.isDirectory()) {
    const problem = new Error('The save folder is a file, not a folder. Choose another folder.');
    problem.code = 'UNREADABLE';
    throw problem;
  }
  try {
    await ensureDir(dir);
  } catch (err) {
    const problem = new Error(
      ['ENOTDIR', 'EEXIST'].includes(err.code)
        ? 'The save folder is a file, not a folder. Choose another folder.'
        : 'The save folder cannot be written to. Choose another folder or check its permissions.'
    );
    problem.code = 'UNREADABLE';
    throw problem;
  }

  const base = safeName(path.basename(inputPath, path.extname(inputPath)));
  const policy = opts.conflictPolicy || 'rename';

  let candidate = path.join(dir, `${base}.${targetExt}`);
  if (!fs.existsSync(candidate)) return candidate;

  // Never write over the file being read: "overwrite" is about a previous
  // result, not about the source of this very conversion.
  if (path.resolve(candidate) !== path.resolve(inputPath)) {
    if (policy === 'overwrite') return candidate;
    if (policy === 'ask' && typeof opts.onConflict === 'function') {
      const choice = await opts.onConflict({ inputPath, candidate, targetExt });
      if (choice === 'overwrite') return candidate;
      if (choice === 'skip') {
        const skipped = new Error('Skipped — a file with that name already exists.');
        skipped.code = 'SKIP_EXISTING';
        throw skipped;
      }
    }
  }

  for (let i = 1; i < 1000; i += 1) {
    candidate = path.join(dir, `${base} (${i}).${targetExt}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  const err = new Error('Could not find a free output filename.');
  err.code = 'EEXIST';
  throw err;
}

/**
 * Run one conversion.
 *
 * @param {object} job
 * @param {string} job.inputPath
 * @param {string} job.targetFormat   canonical format key
 * @param {string} [job.outputDir]
 * @param {object} [job.options]      engine tuning (quality, pageSize, ...)
 * @param {string} [job.conflictPolicy]
 * @param {object} ctx
 * @param {(p: number, note?: string) => void} [ctx.onProgress]
 * @param {AbortSignal} [ctx.signal]
 * @param {object} [ctx.host]         Electron-side helpers (printToPDF)
 */
async function convertJob(job, ctx = {}) {
  const started = Date.now();
  const onProgress = ctx.onProgress || (() => {});
  const { inputPath, targetFormat } = job;

  if (!inputPath) throw new Error('No input file given.');
  if (!F.isFormat(targetFormat)) throw new Error(`Unknown target format: ${targetFormat}`);

  try {
    const st = await fsp.stat(inputPath);
    if (!st.isFile()) {
      const err = new Error('That input is not a file. Add the file inside the folder instead.');
      err.code = 'UNREADABLE';
      throw err;
    }
    await fsp.access(inputPath, fs.constants.R_OK);
  } catch (err) {
    if (err.code === 'UNREADABLE') throw err;
    const missing = ['ENOENT', 'ENOTDIR'].includes(err.code);
    const problem = new Error(
      missing
        ? 'The file is no longer there. It may have been moved, renamed or deleted. Remove it from the queue or put it back.'
        : 'The file cannot be read. It may be open in another program, or you may not have permission to read it.'
    );
    problem.code = missing ? 'MISSING' : 'UNREADABLE';
    throw problem;
  }

  const platform = job.platform || ctx.platform || process.platform;
  const inputFormat = job.inputFormat || detect(inputPath).format;
  if (!inputFormat) {
    const err = new Error('The input file type could not be recognised.');
    err.code = 'UNKNOWN_SOURCE';
    throw err;
  }

  // Asking for the format a file already has means "rewrite it", which needs a
  // real engine step rather than being refused as a no-op.
  const route = planRoute(inputFormat, targetFormat, { transform: inputFormat === targetFormat, platform });
  if (!route.ok) {
    const err = new Error(route.reason || 'This conversion is not supported.');
    err.code = route.sameFormat ? 'SAME_FORMAT' : 'UNSUPPORTED';
    err.route = route;
    throw err;
  }

  // "Skip files already converted" is answered here rather than by the queue,
  // because only this knows the real output name.
  if (job.skipExisting) {
    const plain = plainOutputPath(inputPath, targetFormat, job.outputDir);
    // A same-format rewrite produces the source file's own name; never skip it.
    if (path.resolve(plain) !== path.resolve(inputPath) && fs.existsSync(plain)) {
    const skipped = new Error('Already converted — the result is already there.');
    skipped.code = 'SKIP_EXISTING';
    throw skipped;
    }
  }

  const outputPath = await resolveOutputPath(inputPath, targetFormat, {
    ...job,
    onConflict: job.onConflict || ctx.host?.resolveConflict,
  });
  const options = { ...(job.options || {}), inputPath, targetFormat };
  // A queued run of frames is one conversion, not one per picture: the engine
  // needs the whole ordered list to build a clip from it.
  if (Array.isArray(job.inputPaths) && job.inputPaths.length > 1) {
    options.imageSequence = job.inputPaths;
  }

  const total = route.steps.length;
  let current = inputPath;

  for (let i = 0; i < total; i += 1) {
    const step = route.steps[i];
    const isLast = i === total - 1;
    const target = isLast ? outputPath : tempFile(step.to);

    ctx.signal?.throwIfAborted?.();

    const weight = 1 / total;
    const engineProgress = (p, _note, info) => {
      const clamped = Math.max(0, Math.min(1, Number(p) || 0));
      onProgress(Math.min(0.99, (i + clamped) * weight), engines.ENGINE_INFO[step.engine]?.label || step.engine, info || null);
    };
    onProgress(i * weight, engines.ENGINE_INFO[step.engine]?.label || step.engine);

    const fn = engines.get(step.engine);
    let result;
    try {
      result = await fn(current, step.from, target, step.to, options, {
        ...ctx,
        onProgress: engineProgress,
        step: i + 1,
        totalSteps: total,
      });
    } catch (err) {
      // A raw library error ("Invalid array length") says nothing about which
      // part of the chain produced it, and a chain can have three steps. Name
      // the step that failed and keep the original error for the log.
      const label = engines.ENGINE_INFO[step.engine]?.label || step.engine;
      err.stage = { engine: step.engine, label, from: step.from, to: step.to, step: i + 1, totalSteps: total };
      const readable = friendlyError(err, path.basename(inputPath));
      // The window gets one plain sentence. The engine's own error and the
      // chain step stay in the local log file, where they help without
      // confusing anyone. A chained job still says which step failed.
      err.message = total > 1 ? `${readable.replace(/[.!?]$/, '')} (step ${i + 1} of ${total} failed).` : readable;
      if (err.lastResort || err.code === 'DAMAGED') {
        log.warn('conversion_error', {
          error: err.engineDetail || 'The engine gave no detail.',
          file: path.basename(inputPath),
          code: err.code || 'ERROR',
          engine: step.engine,
          label,
          step: `${i + 1}/${total}`,
        });
      }
      throw err;
    }

    if (!isLast) current = result.outputPath || target;
    else {
      const res = finish(result, outputPath, route, started, inputFormat, targetFormat);
      log.timing('conversion', res.elapsedMs, {
        from: inputFormat,
        to: targetFormat,
        steps: route.steps.length,
        ok: true,
      });
      return res;
    }
  }

  throw new Error('Conversion produced no output.');
}

async function finish(result, outputPath, route, started, from, to) {
  const outputs = (result.outputs && result.outputs.length ? result.outputs : [result.outputPath || outputPath]).filter(Boolean);
  let bytes = 0;
  for (const f of outputs) {
    try {
      bytes += (await fsp.stat(f)).size;
    } catch {
      /* ignore */
    }
  }
  return {
    ok: true,
    outputs,
    primary: outputs[0],
    bytes,
    plan: route.steps.map((s) => ({ engine: s.engine, from: s.from, to: s.to })),
    from,
    to,
    elapsedMs: Date.now() - started,
  };
}

/**
 * Convert several files to one target format, sequentially.
 *
 * Sequential rather than parallel because ffmpeg will happily saturate every
 * core and the UI's progress bar would become meaningless.
 */
async function convertMany(jobs, ctx = {}) {
  const results = [];
  for (let i = 0; i < jobs.length; i += 1) {
    const job = jobs[i];
    const base = i / jobs.length;
    const span = 1 / jobs.length;
    try {
      const res = await convertJob(job, {
        ...ctx,
        onProgress: (p, note) => ctx.onProgress?.((base + p * span) * 1, note, i, job),
      });
      results.push({ job, ...res });
    } catch (err) {
      results.push({
        job,
        ok: false,
        error: err.message,
        code: err.code || 'ERROR',
        cancelled: ctx.signal?.aborted || err.name === 'AbortError',
      });
      if (ctx.stopOnError) break;
    }
    ctx.onProgress?.((base + span) * 1, null, i, job);
  }
  return results;
}

module.exports = {
  inspect,
  convertJob,
  convertMany,
  resolveOutputPath,
  plainOutputPath,
  friendlyError,
  isPlainEngineMessage,
  unrecognisedMessage,
  unsupportedReason,
};
