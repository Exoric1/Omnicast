'use strict';

/**
 * Crash journal for a batch in flight.
 *
 * The file is one JSON object per line:
 *   - first line: the batch header (jobs, temp root, output folder);
 *   - later lines: one finished result or one scratch path.
 *
 * Lines are appended as each file finishes, so a kill at any moment leaves all
 * earlier results readable. A line cut off by the crash is ignored when the file
 * is read back. A clean end removes the file.
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');

const FILE = 'recovery.jsonl';

function recoveryPath(userDataDir) {
  return path.join(userDataDir, FILE);
}

/** Start a session log. The old one is replaced in one rename. */
function begin(userDataDir, header) {
  const file = recoveryPath(userDataDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ type: 'start', ...header })}\n`, 'utf8');
  fs.renameSync(tmp, file);
  return file;
}

/** Add one event. A journal failure must never stop a conversion. */
function append(userDataDir, event) {
  try {
    fs.appendFileSync(recoveryPath(userDataDir), `${JSON.stringify(event)}\n`, 'utf8');
  } catch {
    /* best effort: the batch still runs */
  }
}

function clear(userDataDir) {
  try {
    fs.rmSync(recoveryPath(userDataDir), { force: true });
  } catch {
    /* best effort */
  }
}

function sanitiseResult(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    ok: Boolean(raw.ok),
    skipped: Boolean(raw.skipped),
    cancelled: Boolean(raw.cancelled),
    outputs: Array.isArray(raw.outputs) ? raw.outputs.filter((p) => typeof p === 'string' && p) : [],
    primary: typeof raw.primary === 'string' ? raw.primary : null,
    plan: Array.isArray(raw.plan) ? raw.plan : [],
    error: typeof raw.error === 'string' ? raw.error : null,
    code: typeof raw.code === 'string' ? raw.code : null,
    elapsedMs: Number.isFinite(Number(raw.elapsedMs)) ? Number(raw.elapsedMs) : 0,
    retried: Boolean(raw.retried),
  };
}

/** Read the journal back. Returns null when there is no usable header. */
function read(userDataDir) {
  const file = recoveryPath(userDataDir);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }

  let header = null;
  const results = new Map();
  const parts = [];

  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      // The last line can be cut in half by the crash; everything before it is valid.
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;
    if (entry.type === 'start' && !header) header = entry;
    else if (entry.type === 'result' && header && entry.id !== undefined && entry.id !== null) {
      const result = sanitiseResult(entry.result);
      if (result) results.set(String(entry.id), result);
    } else if (entry.type === 'part' && header && typeof entry.path === 'string' && entry.path) {
      parts.push(entry.path);
    }
  }

  if (!header) {
    clear(userDataDir);
    return null;
  }
  return { header, results, parts };
}

/** Remove scratch files and the staging folder of the interrupted run. */
async function cleanupStale(loaded) {
  const os = require('os');
  const tmpRoot = loaded?.header?.tempRoot;
  let root = null;
  if (typeof tmpRoot === 'string' && path.basename(tmpRoot).startsWith('omnicast-')) {
    const rel = path.relative(os.tmpdir(), tmpRoot);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      root = path.resolve(tmpRoot);
      await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
    }
  }
  // Scratch files are only removed when they sit inside the journal's own
  // temp root, so a tampered journal cannot point the cleaner at another file.
  if (!root) return;
  for (const part of loaded?.parts || []) {
    if (typeof part !== 'string' || !path.basename(part).startsWith('.omnicast-part-')) continue;
    const rel = path.relative(root, path.resolve(part));
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    await fsp.rm(part, { force: true }).catch(() => {});
  }
}

module.exports = { FILE, recoveryPath, begin, append, clear, read, cleanupStale };
