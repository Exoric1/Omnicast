'use strict';

/**
 * Turning a folder into a batch.
 *
 * The folder itself is never converted: it is walked, each file is inspected the
 * same way a dropped file is, and the result is a plain list of jobs plus a list
 * of files deliberately left alone. That keeps "convert everything in here"
 * predictable — the UI can show the skipped files and why, before anything runs.
 */

const fsp = require('fs/promises');
const path = require('path');
const F = require('./formats');

const DEFAULT_LIMIT = 5000;

/** Names that are never worth converting. */
function isIgnorable(name) {
  return (
    name.startsWith('.') ||
    name.startsWith('~$') || // Office lock files
    name === 'Thumbs.db' ||
    name === 'desktop.ini' ||
    name.endsWith('.tmp') ||
    name.endsWith('.crdownload') ||
    name.endsWith('.part')
  );
}

/**
 * Walk a folder.
 *
 * @param {string} root
 * @param {object} [opts]
 * @param {boolean} [opts.recursive]   descend into sub-folders (default true)
 * @param {number}  [opts.limit]       stop after this many files
 * @param {string}  [opts.excludeDir]  a folder to leave out (the output folder)
 * @returns {Promise<{files: Array<{path: string, relDir: string, size: number}>, truncated: boolean, folders: number}>}
 */
async function walk(root, opts = {}) {
  const recursive = opts.recursive !== false;
  const limit = Math.max(1, Number(opts.limit) || DEFAULT_LIMIT);
  const exclude = opts.excludeDir ? path.resolve(opts.excludeDir) : null;

  const files = [];
  const queue = [{ dir: path.resolve(root), rel: '' }];
  let folders = 0;
  let truncated = false;

  while (queue.length) {
    const { dir, rel } = queue.shift();
    if (exclude && path.resolve(dir) === exclude) continue;

    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    folders += 1;

    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (isIgnorable(entry.name)) continue;

      if (entry.isDirectory()) {
        if (recursive) queue.push({ dir: full, rel: path.join(rel, entry.name) });
        continue;
      }
      if (!entry.isFile()) continue;

      if (files.length >= limit) {
        truncated = true;
        break;
      }
      let size = 0;
      try {
        size = (await fsp.stat(full)).size;
      } catch {
        continue;
      }
      files.push({ path: full, relDir: rel, size });
    }
    if (truncated) break;
  }

  files.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: 'base' }));
  return { files, truncated, folders };
}

/**
 * Where a file's output goes, given the tree settings.
 *
 * @param {string} root        the folder that was added
 * @param {object} file        { path, relDir }
 * @param {string} targetExt
 * @param {object} opts        { outputDir, keepTree }
 */
function outputDirFor(root, file, opts = {}) {
  const base = opts.outputDir || root;
  if (opts.keepTree === false) return base;
  return file.relDir ? path.join(base, file.relDir) : base;
}

/** The path a file would produce, without touching the disk. */
function candidatePath(root, file, targetExt, opts = {}) {
  const dir = outputDirFor(root, file, opts);
  const base = path.basename(file.path, path.extname(file.path));
  return path.join(dir, `${base}.${targetExt}`);
}

async function exists(p) {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Plan a whole folder as a batch.
 *
 * @param {object} opts
 * @param {string} opts.root          folder the user chose
 * @param {string} opts.target        canonical target format
 * @param {string} [opts.outputDir]   where results go (default: the root)
 * @param {boolean} [opts.keepTree]   mirror sub-folders in the output
 * @param {boolean} [opts.skipExisting] skip files whose result already exists
 * @param {boolean} [opts.recursive]
 * @param {number}  [opts.limit]
 * @param {(p: string) => object} inspect  the app's inspector
 * @returns {Promise<{jobs: object[], skipped: object[], truncated: boolean}>}
 */
async function planFolder(opts, inspect) {
  const root = path.resolve(opts.root);
  const walked = await walk(root, {
    recursive: opts.recursive,
    limit: opts.limit,
    // A result folder inside the folder being converted would otherwise be
    // walked on the next run and converted again.
    excludeDir: opts.outputDir && path.resolve(opts.outputDir).startsWith(root) ? opts.outputDir : null,
  });

  const jobs = [];
  const skipped = [];
  // A folder can be added before a target is chosen; the files are listed and
  // the target is applied later, so no file is dropped by mistake.
  const hasTarget = Boolean(opts.target) && F.isFormat(opts.target);

  for (const file of walked.files) {
    const info = inspect(file.path);
    if (!info.format) {
      skipped.push({ path: file.path, name: path.basename(file.path), reason: info.error || 'not recognised' });
      continue;
    }
    if (hasTarget && info.format === opts.target) {
      skipped.push({ path: file.path, name: path.basename(file.path), reason: `already ${opts.target}` });
      continue;
    }
    if (hasTarget && !info.targets.some((t) => t.ext === opts.target)) {
      skipped.push({
        path: file.path,
        name: path.basename(file.path),
        reason: `${info.formatLabel || info.format} cannot become ${opts.target}`,
      });
      continue;
    }

    const dirForFile = outputDirFor(root, file, opts);
    if (hasTarget && opts.skipExisting && (await exists(candidatePath(root, file, opts.target, opts)))) {
      skipped.push({ path: file.path, name: path.basename(file.path), reason: 'already converted' });
      continue;
    }

    jobs.push({
      inputPath: file.path,
      inputFormat: info.format,
      targetFormat: opts.target,
      outputDir: dirForFile,
      relDir: file.relDir,
      name: path.basename(file.path),
      size: file.size,
      skipped: false,
    });
  }

  return { jobs, skipped, truncated: walked.truncated, folders: walked.folders };
}

module.exports = { walk, planFolder, outputDirFor, candidatePath, isIgnorable };
