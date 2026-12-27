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
const { tempRoot, tempFile, ensureDir, safeName } = require('./util');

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

/** The file name as it is shown in a plain sentence (never a path). */
function shownName(file) {
  const base = path.basename(String(file || '').trim());
  const safe = base.replace(/[\r\n\t"]/g, ' ').trim();
  if (!safe) return 'the file';
  return `"${safe.length > 80 ? `${safe.slice(0, 77)}…` : safe}"`;
}

/** One plain sentence with the file name and a next step. */
function namedFailure(inputPath, clause) {
  const text = String(clause || '').trim();
  return `Could not convert ${shownName(inputPath)}; ${text.charAt(0).toLowerCase()}${text.slice(1)}`;
}

function isVeryLongPath(filePath) {
  const resolved = path.resolve(String(filePath || ''));
  return resolved.length > 250 || path.basename(resolved).length > 200;
}

/** Everything the UI needs to know about a file before converting it. */
function inspect(filePath, platform = process.platform) {
  const info = describe(filePath);
  let size = 0;
  let mtime = 0;
  let statError = null;
  let isFile = false;
  try {
    const st = fs.statSync(filePath);
    size = st.size;
    mtime = st.mtimeMs;
    isFile = st.isFile();
  } catch (err) {
    statError = err;
  }
  const empty = Boolean(!statError && isFile && size === 0);
  const longName = path.basename(String(filePath || '')).replace(/[\r\n\t"]/g, ' ').trim();
  const shown = longName ? `"${longName.length > 80 ? `${longName.slice(0, 77)}…` : longName}"` : 'This file';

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
    missing: Boolean(statError && !isVeryLongPath(filePath) && ['ENOENT', 'ENOTDIR'].includes(statError.code)),
    unreadable: Boolean(statError && !['ENOENT', 'ENOTDIR'].includes(statError.code)),
    empty,
    error: empty
      ? `${shown} is empty (0 bytes), so copy or download it again or remove it from the queue.`
      : info.format
        ? null
        : statError
          ? isVeryLongPath(filePath)
            ? `${shown} is in a path or name that is too long to open, so rename it or move it to a shorter folder and try again.`
            : ['ENOENT', 'ENOTDIR'].includes(statError.code)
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
  [/could not load the "sharp" module/i, 'the picture engine could not load on this build, so reinstall Omnicast from its installer.'],
  [/moov atom not found/i, 'the file is incomplete or damaged because its index is missing, so re-copy or re-download it.'],
  [/invalid data found when processing input|failed to read frame size|error opening input|could not find codec parameters/i, 'the file is damaged or is not the format its name says, so try another copy or choose another format.'],
  [/unexpected end of file|end of file/i, 'the file is cut short and was not fully copied or downloaded, so copy it again.'],
  [/input file contains unsupported image format|unsupported image format/i, 'the picture is damaged or is not a real image file, so try another copy.'],
  [/premature end of (png|jpeg) file|png error|jpeg error/i, 'the picture is truncated or damaged, so try another copy.'],
  [/corrupted zip|end of central directory|invalid zip|incorrect header check|bad zip/i, 'the file is damaged or incomplete and is not a valid archive for its type, so try another copy.'],
  [/no password given|passwordexception|password required|incorrect password|input document.*is encrypted/i, 'the PDF is password-protected, so remove the password in another app and try again.'],
  [/pdf file is empty|size is zero bytes/i, 'the file is empty (0 bytes), so copy or download it again.'],
  [/corrupt header|xml parse error|couldn't find end of start tag|pi tag is not closed|tag is not closed|mismatched tag|not well-formed/i, 'the file is damaged or is not valid for its type, so try another copy or choose another format.'],
  [/invalid pdf structure|no pdf header|failed to parse pdf/i, 'the PDF is damaged or is not a real PDF file, so try another copy.'],
  [/json at position|unexpected end of json|unexpected token .* is not valid json|expected property name|expected ',' or '}'|expected double-quoted property name|unexpected end of the stream within a flow collection|deficient indentation|unterminated .*array|duplicated mapping key|bad indentation|yaml exception|invalid yaml/i, 'the file is damaged or is not valid data for its type, so try another copy or choose another format.'],
  [/\bENAMETOOLONG\b|name too long|path too long/i, 'the output path is too long, so choose a folder closer to the drive root and try again.'],
  [/no space left|ENOSPC|not enough space|disk full/i, 'the output drive is full, so free some space or choose another folder and try again.'],
  [/permission denied|EBUSY|resource busy|\bEPERM\b|\bEACCES\b|access is denied|read-only/i, 'the file is in use by another program, or this folder cannot be written to, so close the program or choose another folder.'],
  [/could not open file\s*:|unable to open for write|write error|error submitting a packet to the muxer|error muxing a packet/i, 'the save folder could not be written to, so check that there is free space and that the folder is not read-only, or choose another folder.'],
  [/\bEEXIST\b.*mkdir|\bENOTDIR\b/i, 'the save folder is a file, not a folder, so choose another folder.'],
  [/no such file or directory/i, 'the file disappeared before it could be read, so add it again.'],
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
    return `Could not convert ${shownName(fileName)}; ${text.charAt(0).toLowerCase()}${text.slice(1)}`;
  }
  if (isPlainEngineMessage(message)) return redactPaths(message);
  const technical = redactPaths(message) || 'The engine gave no detail.';
  if (err && typeof err === 'object') {
    err.engineDetail = technical;
    err.lastResort = true;
  }
  return `Could not convert ${shownName(fileName)}; try another copy or choose another format.`;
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
/**
 * Keep an output name inside the filesystem limits. Windows still refuses or
 * misreads paths past 260 characters, and a very long source name plus a longer
 * target extension (or a " (1)" suffix) can cross that line by itself.
 */
function fitOutputBase(base, dir, targetExt, suffix = '') {
  const raw = String(base || 'file');
  let max = 180;
  if (process.platform === 'win32') {
    const room = 259 - (path.resolve(dir).length + 1 + String(suffix).length + 1 + String(targetExt).length);
    if (room < max) max = room;
  }
  max = Math.max(8, max);
  const cut = raw.slice(0, max).replace(/[ .]+$/g, '');
  return cut || 'file';
}

function plainOutputPath(inputPath, targetExt, outputDir) {
  const dir = outputDir || path.dirname(inputPath);
  const base = safeName(path.basename(inputPath, path.extname(inputPath)));
  return path.join(dir, `${fitOutputBase(base, dir, targetExt)}.${targetExt}`);
}

/** Prove the output folder accepts a new file before an engine starts work. */
async function probeWritableDir(dir) {
  const probe = path.join(
    dir,
    `.omnicast-write-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`
  );
  let handle = null;
  try {
    handle = await fsp.open(probe, 'wx');
    await handle.close();
    handle = null;
    await fsp.rm(probe, { force: true });
  } catch (err) {
    if (handle) await handle.close().catch(() => {});
    await fsp.rm(probe, { force: true }).catch(() => {});
    const code = err?.code;
    const raw = String(err?.message || '');
    let text;
    if (code === 'ENOSPC' || /no space|not enough space|disk full/i.test(raw)) {
      text = 'the output drive is full, so free some space or choose another folder.';
    } else if (['EACCES', 'EPERM', 'EROFS', 'EBUSY'].includes(code) || /permission|access is denied|read-only/i.test(raw)) {
      text = 'the save folder is read-only or cannot be written to, so choose another folder or check its permissions.';
    } else if (code === 'ENAMETOOLONG' || /name too long|path too long/i.test(raw)) {
      text = 'the output path is too long, so choose a folder closer to the drive root or rename the file.';
    } else {
      text = 'the save folder cannot be written to, so choose another folder or check its permissions.';
    }
    const problem = new Error(text);
    problem.code = 'UNREADABLE';
    throw problem;
  }
}

/** Pick a destination path that does not clobber an existing file. */
async function resolveOutputPath(inputPath, targetExt, opts = {}) {
  const dir = opts.outputDir ? opts.outputDir : path.dirname(inputPath);
  const existing = await fsp.stat(dir).catch(() => null);
  if (existing && !existing.isDirectory()) {
    const problem = new Error('the save folder is a file, not a folder, so choose another folder.');
    problem.code = 'UNREADABLE';
    throw problem;
  }
  try {
    await ensureDir(dir);
  } catch (err) {
    const problem = new Error(
      ['ENOTDIR', 'EEXIST'].includes(err.code)
        ? 'the save folder is a file, not a folder, so choose another folder.'
        : 'the save folder cannot be written to, so choose another folder or check its permissions.'
    );
    problem.code = 'UNREADABLE';
    throw problem;
  }
  await probeWritableDir(dir);

  const base = safeName(path.basename(inputPath, path.extname(inputPath)));
  const policy = opts.conflictPolicy || 'rename';

  let candidate = path.join(dir, `${fitOutputBase(base, dir, targetExt)}.${targetExt}`);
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
    candidate = path.join(dir, `${fitOutputBase(base, dir, targetExt, ` (${i})`)} (${i}).${targetExt}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  const err = new Error('Could not find a free output filename.');
  err.code = 'EEXIST';
  throw err;
}

let stageCounter = 0;

async function makeStageDir() {
  stageCounter += 1;
  const dir = path.join(tempRoot(), `stage-${process.pid}-${Date.now()}-${stageCounter}`);
  await fsp.mkdir(dir, { recursive: true });
  return dir;
}

/** Move one finished file into place; the final name only appears complete. */
async function commitFile(src, dest, ctx) {
  try {
    await fsp.rename(src, dest);
    return;
  } catch (err) {
    if (err.code !== 'EXDEV') throw err;
  }
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const part = path.join(path.dirname(dest), `.omnicast-part-${token}-${path.basename(dest)}`);
  try {
    ctx?.onScratch?.(part);
  } catch {
    /* the journal must not stop the commit */
  }
  try {
    await fsp.copyFile(src, part);
    await fsp.rename(part, dest);
    await fsp.rm(src, { force: true }).catch(() => {});
  } catch (err) {
    await fsp.rm(part, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * Publish the final step's files from the staging folder.
 *
 * Engines write every final artefact into a scratch folder first. Only after
 * the engine succeeds are complete files renamed into the chosen folder, so a
 * kill or a full disk can never leave a half-written file with the result name.
 */
async function commitStage(result, stagedOutput, outputPath, stageDir, ctx) {
  const root = path.resolve(stageDir);
  const destRoot = path.dirname(outputPath);
  const list = (result?.outputs && result.outputs.length ? result.outputs : [result?.outputPath || stagedOutput]).filter(Boolean);
  const files = [];
  const seen = new Set();
  for (const src of list) {
    const absSrc = path.resolve(src);
    const rel = path.relative(root, absSrc);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || seen.has(rel)) continue;
    seen.add(rel);
    files.push({ src: absSrc, rel, dest: path.join(destRoot, rel) });
  }
  if (!files.length) {
    const err = new Error('Conversion produced no output.');
    err.code = 'DAMAGED';
    throw err;
  }
  await ensureDir(destRoot);

  // Test seam for machines with no small volume: produces a partial temp file
  // and the same ENOSPC error a full drive would give at commit time. It only
  // runs when the explicit test variable names this output folder.
  const faultDir = process.env.OMNICAST_TEST_ENOSPC_DIR;
  if (faultDir && path.resolve(destRoot).toLowerCase() === path.resolve(faultDir).toLowerCase()) {
    const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const part = path.join(destRoot, `.omnicast-part-${token}-${path.basename(files[0].dest)}`);
    try {
      ctx?.onScratch?.(part);
    } catch {
      /* ignore */
    }
    await fsp.writeFile(part, Buffer.from('partial output')).catch(() => {});
    await fsp.rm(part, { force: true }).catch(() => {});
    const err = new Error('ENOSPC: no space left on device, write');
    err.code = 'ENOSPC';
    throw err;
  }

  const committed = [];
  try {
    for (const f of files) {
      await ensureDir(path.dirname(f.dest));
      const existed = fs.existsSync(f.dest);
      await commitFile(f.src, f.dest, ctx);
      committed.push({ ...f, existed });
    }
  } catch (err) {
    // A commit that failed part way leaves no new result behind.
    for (const c of committed.reverse()) {
      if (!c.existed) await fsp.rm(c.dest, { force: true }).catch(() => {});
    }
    throw err;
  }
  return {
    ...result,
    outputPath: committed[0].dest,
    outputs: committed.map((c) => c.dest),
    primary: committed[0].dest,
  };
}

/** A truncated RIFF container still asks for its original byte length. */
async function rejectTruncatedRiff(inputPath, format) {
  if (!['wav', 'avi', 'webp'].includes(format)) return;
  let handle = null;
  try {
    const st = await fsp.stat(inputPath);
    handle = await fsp.open(inputPath, 'r');
    const head = Buffer.alloc(12);
    const { bytesRead } = await handle.read(head, 0, 12, 0);
    if (bytesRead < 12 || head.toString('latin1', 0, 4) !== 'RIFF') return;
    const declared = head.readUInt32LE(4) + 8;
    if (declared > st.size + 2) {
      const err = new Error(namedFailure(inputPath, 'the file is cut short, so copy or download it again.'));
      err.code = 'DAMAGED';
      throw err;
    }
  } catch (err) {
    if (err.code === 'DAMAGED') throw err;
  } finally {
    await handle?.close().catch(() => {});
  }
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
 * @param {(path: string) => void} [ctx.onScratch]   records a partial temp path for crash cleanup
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
      const err = new Error(namedFailure(inputPath, 'that input is not a file, so add the file inside the folder instead.'));
      err.code = 'UNREADABLE';
      throw err;
    }
    if (st.size === 0) {
      const err = new Error(namedFailure(inputPath, 'the file is empty (0 bytes), so copy or download it again.'));
      err.code = 'DAMAGED';
      throw err;
    }
    await fsp.access(inputPath, fs.constants.R_OK);
  } catch (err) {
    if (err.code === 'UNREADABLE' || err.code === 'DAMAGED') throw err;
    const missing = ['ENOENT', 'ENOTDIR'].includes(err.code);
    if (missing && isVeryLongPath(inputPath)) {
      const problem = new Error(
        namedFailure(inputPath, 'the path or file name is too long to open, so rename it or move it to a shorter folder and try again.')
      );
      problem.code = 'UNREADABLE';
      throw problem;
    }
    const problem = new Error(
      missing
        ? namedFailure(inputPath, 'it was moved, renamed or deleted, so put it back or remove it from the queue.')
        : namedFailure(inputPath, 'the file cannot be read, so close the program using it or check its permissions.')
    );
    problem.code = missing ? 'MISSING' : 'UNREADABLE';
    throw problem;
  }

  const platform = job.platform || ctx.platform || process.platform;
  const inputFormat = job.inputFormat || detect(inputPath).format;
  if (!inputFormat) {
    const err = new Error(namedFailure(inputPath, 'the file type could not be recognised, so try another copy or choose another format.'));
    err.code = 'UNKNOWN_SOURCE';
    throw err;
  }
  await rejectTruncatedRiff(inputPath, inputFormat);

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

  let outputPath;
  try {
    outputPath = await resolveOutputPath(inputPath, targetFormat, {
      ...job,
      onConflict: job.onConflict || ctx.host?.resolveConflict,
    });
  } catch (err) {
    if (err && err.code !== 'SKIP_EXISTING' && !/^Could not convert /.test(String(err.message || ''))) {
      const text = String(err.message || 'the save folder could not be used.');
      err.message = namedFailure(inputPath, `${text.charAt(0).toLowerCase()}${text.slice(1)}`);
    }
    throw err;
  }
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
    let stageDir = null;
    let target;
    if (isLast) {
      stageDir = await makeStageDir();
      target = path.join(stageDir, path.basename(outputPath));
    } else target = tempFile(step.to);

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
      if (isLast) result = await commitStage(result, target, outputPath, stageDir, ctx);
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
    } finally {
      if (stageDir) await fsp.rm(stageDir, { recursive: true, force: true }).catch(() => {});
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
