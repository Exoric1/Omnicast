'use strict';

/**
 * One watched folder.
 *
 * The watcher records the files already in the folder when it starts, so
 * nothing old is converted. After that it notices new files three ways: the
 * folder's own change events (recursive on Windows and macOS), a light poll so
 * a missed event cannot lose a file, and a short settle wait so a file still
 * being copied is not picked up half-written.
 *
 * Only new files are reported. The output folder (when it sits inside the
 * watched folder) is left out, so results never trigger another conversion.
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');

const DEFAULT_LIMIT = 5000;

function isIgnorable(name) {
  return (
    name.startsWith('.') ||
    name.startsWith('~$') ||
    name === 'Thumbs.db' ||
    name === 'desktop.ini' ||
    name.endsWith('.tmp') ||
    name.endsWith('.crdownload') ||
    name.endsWith('.part') ||
    name.endsWith('.tagging-' + process.pid + path.extname(name))
  );
}

/** List files in a folder tree, leaving out the output folder and junk files. */
async function scanFiles(root, opts = {}) {
  const recursive = opts.recursive !== false;
  const limit = Math.max(1, Number(opts.limit) || DEFAULT_LIMIT);
  const exclude = opts.excludeDir ? path.resolve(opts.excludeDir) : null;
  const files = [];
  const queue = [{ dir: path.resolve(root), rel: '' }];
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
    for (const entry of entries) {
      if (isIgnorable(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (recursive) queue.push({ dir: full, rel: path.join(rel, entry.name) });
        continue;
      }
      if (!entry.isFile()) continue;
      if (files.length >= limit) {
        truncated = true;
        break;
      }
      files.push({ path: full, relDir: rel });
    }
    if (truncated) break;
  }
  return { files, truncated };
}

/**
 * Create a folder watcher.
 *
 * @param {object} opts { dir, excludeDir?, onFile(path), onError(error), pollMs?, settleMs?, limit? }
 * @returns {{ready: Promise<void>, close: () => void, rescan: () => Promise<void>, knownCount: () => number, dir: string}}
 */
function createFolderWatcher(opts = {}) {
  const dir = path.resolve(String(opts.dir || ''));
  const excludeDir = opts.excludeDir ? path.resolve(opts.excludeDir) : null;
  const pollMs = Math.max(300, Number(opts.pollMs) || 800);
  const settleMs = Math.max(100, Number(opts.settleMs) || 500);
  const limit = Number(opts.limit) || DEFAULT_LIMIT;
  const onFile = typeof opts.onFile === 'function' ? opts.onFile : () => {};
  const onError = typeof opts.onError === 'function' ? opts.onError : () => {};

  const known = new Set();
  const pending = new Map();
  let fsWatcher = null;
  let interval = null;
  let debounce = null;
  let scanning = false;
  let closed = false;

  const schedule = () => {
    if (closed || debounce) return;
    debounce = setTimeout(() => {
      debounce = null;
      detect().catch((err) => onError(err));
    }, 150);
    if (debounce.unref) debounce.unref();
  };

  async function scan() {
    const { files } = await scanFiles(dir, { recursive: true, excludeDir, limit });
    return files;
  }

  async function detect() {
    if (closed || scanning) return;
    scanning = true;
    try {
      const files = await scan();
      const now = Date.now();
      for (const item of files) {
        if (closed) break;
        const file = item.path;
        if (known.has(file) || pending.has(file) && pending.get(file).processing) continue;
        let stat;
        try {
          stat = await fsp.stat(file);
        } catch {
          continue;
        }
        if (!stat.isFile()) continue;
        const prev = pending.get(file);
        if (!prev || prev.size !== stat.size || prev.mtimeMs !== stat.mtimeMs) {
          pending.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, first: now, processing: false });
          continue;
        }
        if (now - prev.first < settleMs) continue;
        pending.delete(file);
        known.add(file);
        try {
          onFile(file);
        } catch (err) {
          onError(err);
        }
      }
      // Drop pending files that were deleted before they settled.
      const present = new Set(files.map((f) => f.path));
      for (const file of pending.keys()) {
        if (!present.has(file)) pending.delete(file);
      }
    } finally {
      scanning = false;
    }
  }

  const ready = (async () => {
    try {
      const stat = await fsp.stat(dir);
      if (!stat.isDirectory()) throw new Error('not a folder');
    } catch {
      throw new Error('That folder does not exist or cannot be read.');
    }
    const files = await scan();
    for (const item of files) known.add(item.path);
    try {
      fsWatcher = fs.watch(dir, { recursive: true }, () => schedule());
      fsWatcher.on('error', () => {});
    } catch {
      fsWatcher = null; // the poll still works
    }
    interval = setInterval(() => {
      detect().catch((err) => onError(err));
    }, pollMs);
    if (interval.unref) interval.unref();
    schedule();
  })();

  return {
    ready,
    dir,
    rescan: detect,
    knownCount: () => known.size,
    close() {
      closed = true;
      if (debounce) clearTimeout(debounce);
      debounce = null;
      if (interval) clearInterval(interval);
      interval = null;
      try {
        if (fsWatcher) fsWatcher.close();
      } catch {
        /* already closed */
      }
      fsWatcher = null;
      pending.clear();
    },
  };
}

module.exports = { scanFiles, createFolderWatcher, isIgnorable };
