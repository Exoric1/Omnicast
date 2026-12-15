'use strict';

/**
 * Small helpers the main process and the inspector share.
 *
 * The old simulator scanner, livery resizer and kneeboard builder lived here;
 * the useful document reader is now core/inspect.js, and the PDF/picture/
 * bundle helpers live in main/everyday.js.
 */

const fs = require('fs');
const { inspectFile, previewFile } = require('../core/inspect');

const RECENT_LIMIT = 8;

/** Add paths to the recent list, newest first, without duplicates. */
function mergeRecent(list, entries) {
  const clean = (Array.isArray(list) ? list : []).filter((e) => e && e.path);
  const byPath = new Map(clean.map((e) => [e.path, e]));
  for (const entry of entries) {
    if (!entry || !entry.path) continue;
    byPath.set(entry.path, { ...byPath.get(entry.path), ...entry, at: Date.now() });
  }
  return [...byPath.values()]
    .sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0))
    .slice(0, RECENT_LIMIT);
}

function existsNow(p) {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}

module.exports = { inspectFile, previewFile, mergeRecent, existsNow };
