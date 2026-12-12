'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Disc folders.
 *
 * A Blu-ray or DVD is a directory tree, not a file: the movie itself is the
 * biggest clip inside `BDMV/STREAM` (Blu-ray, AVCHD) or `VIDEO_TS` (DVD). When
 * someone drags the whole disc folder in, we resolve it to that clip so it can
 * be queued like any other movie file.
 *
 * Loose folders of unrelated videos are deliberately left alone unless the
 * answer is obvious, so a dropped folder does not silently queue one file out
 * of many.
 */

// Locations of the folders that hold the actual streams, tried in order.
const STREAM_DIRS = [
  ['BDMV', 'STREAM'],
  ['VIDEO_TS'],
  ['AVCHD', 'BDMV', 'STREAM'],
  ['HVDVD_TS'],
];

// A folder with one of these names is itself a stream folder.
const STREAM_DIR_NAMES = /^(stream|video_ts|bdmv|hvddvd_ts)$/i;

const MOVIE_EXT = new Set([
  'm2ts', 'mts', 'm2t', 'ts', 'vob', 'mkv', 'mp4', 'm4v', 'avi', 'mpg', 'mpeg', 'wmv', 'evo', 'mov',
]);

function isDirectory(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function entries(dir) {
  try {
    return fs.readdirSync(dir).map((name) => path.join(dir, name));
  } catch {
    return [];
  }
}

/** Media files directly inside `dir`, largest first. */
function clips(dir) {
  const found = [];
  for (const file of entries(dir)) {
    if (!MOVIE_EXT.has(path.extname(file).slice(1).toLowerCase())) continue;
    try {
      const st = fs.statSync(file);
      if (st.isFile()) found.push({ file, size: st.size });
    } catch {
      /* unreadable */
    }
  }
  // The feature is by far the biggest stream on a disc; menus and trailers are
  // a few megabytes at most.
  return found.sort((a, b) => b.size - a.size).map((f) => f.file);
}

/**
 * Resolve a dropped path to the movie inside it.
 * @returns {string|null} a file path, or null when the path is not a disc folder.
 */
function resolveDiscPath(dirPath) {
  if (!isDirectory(dirPath)) return null;

  // The dropped folder itself, plus one level down: discs are often copied into
  // a folder named after the film (…/The Breadwinner/BDMV/STREAM/00000.m2ts).
  const roots = [dirPath, ...entries(dirPath).filter((p) => isDirectory(p))];
  for (const root of roots) {
    for (const rel of STREAM_DIRS) {
      const streamDir = path.join(root, ...rel);
      if (!isDirectory(streamDir)) continue;
      const best = clips(streamDir)[0];
      if (best) return best;
    }
  }

  // No disc layout: only count loose clips when there is nothing to choose
  // between, or when the folder is a stream folder itself.
  const loose = clips(dirPath);
  if (loose.length === 1) return loose[0];
  if (loose.length > 1 && STREAM_DIR_NAMES.test(path.basename(dirPath))) return loose[0];
  return null;
}

/** Largest media file directly inside `dir`, or null. */
function largestClip(dir) {
  return clips(dir)[0] || null;
}

module.exports = { resolveDiscPath, largestClip, MOVIE_EXT };
