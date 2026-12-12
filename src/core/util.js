'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

/**
 * Small helpers shared by every engine: temp space, child processes with
 * progress reporting, and text IO.
 */

let TEMP_ROOT = null;

function tempRoot() {
  if (!TEMP_ROOT) {
    TEMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'omnicast-'));
  }
  return TEMP_ROOT;
}

let counter = 0;

/** A unique scratch file with the requested extension. */
function tempFile(ext) {
  counter += 1;
  const name = `work-${process.pid}-${Date.now()}-${counter}.${ext}`;
  return path.join(tempRoot(), name);
}

function cleanupTemp() {
  if (!TEMP_ROOT) return;
  try {
    fs.rmSync(TEMP_ROOT, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
  TEMP_ROOT = null;
}

async function ensureDir(dir) {
  await fsp.mkdir(dir, { recursive: true });
}

function exists(p) {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}

function readText(p) {
  return fsp.readFile(p, 'utf8');
}

function writeText(p, s) {
  return fsp.writeFile(p, s, 'utf8');
}

async function statOf(p) {
  try {
    const s = await fsp.stat(p);
    return { size: s.size, mtime: s.mtimeMs };
  } catch {
    return { size: 0, mtime: 0 };
  }
}

/**
 * Run a child process, streaming stderr so callers can derive progress from
 * ffmpeg's `time=` output.
 *
 * @param {string} bin
 * @param {string[]} args
 * @param {object} [opts]
 * @param {(chunk: string) => void} [opts.onStderr]
 * @param {AbortSignal} [opts.signal]
 */
function runProcess(bin, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { windowsHide: true, signal: opts.signal });
    let stderr = '';
    let stdout = '';

    child.stdout?.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr?.on('data', (d) => {
      const s = d.toString();
      stderr += s;
      // ffmpeg is chatty; keep only the tail for error messages.
      if (stderr.length > 20000) stderr = stderr.slice(-20000);
      if (opts.onStderr) opts.onStderr(s);
    });

    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else {
        const err = new Error(
          `${path.basename(bin)} exited with code ${code}\n${tail(stderr) || tail(stdout)}`
        );
        err.code = code;
        err.stderr = stderr;
        reject(err);
      }
    });
  });
}

/**
 * The last lines of a failed run, without the machine-readable noise.
 *
 * `-progress pipe:2` writes key=value lines to the same stream as the errors,
 * and twelve lines of "frame=… speed=…" would bury the one line that matters.
 */
function tail(s, lines = 12) {
  if (!s) return '';
  const noise = /^(out_time|out_time_ms|out_time_us|frame|fps|stream_\d+|bitrate|total_size|dup_frames|drop_frames|speed|progress)=/;
  const kept = s.split(/\r?\n/).filter((line) => line.trim() && !noise.test(line.trim()));
  return kept.slice(-lines).join('\n');
}

/** "00:01:23.45" -> 83.45 seconds */
function parseTimestamp(ts) {
  const m = /(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(ts || '');
  if (!m) return 0;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

/** Human readable byte count. */
function humanSize(bytes) {
  if (!bytes && bytes !== 0) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let n = Number(bytes);
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i += 1;
  }
  return `${n >= 10 || i === 0 ? Math.round(n) : n.toFixed(1)} ${units[i]}`;
}

/** Filename without extension. */
function baseName(p) {
  return path.basename(p, path.extname(p));
}

/** Strip characters Windows hates. */
function safeName(s) {
  return String(s).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim() || 'file';
}

module.exports = {
  tempRoot,
  tempFile,
  cleanupTemp,
  ensureDir,
  exists,
  readText,
  writeText,
  statOf,
  runProcess,
  parseTimestamp,
  humanSize,
  baseName,
  safeName,
  tail,
};
