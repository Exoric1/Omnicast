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

// ---------------------------------------------------------------------------
// text encodings and line endings
// ---------------------------------------------------------------------------

/**
 * The encodings a text conversion can write.
 *
 * Windows-1252 and Latin-1 are single-byte, so they are built by hand: Node's
 * own 'latin1' is ISO-8859-1, which differs from Windows-1252 in the 0x80-0x9F
 * range where the quotes, dashes and the euro sign live. Simulator config files
 * are full of those characters.
 */
const ENCODINGS = [
  { id: 'utf8', label: 'UTF-8' },
  { id: 'utf8bom', label: 'UTF-8 with BOM' },
  { id: 'utf16le', label: 'UTF-16 LE' },
  { id: 'utf16be', label: 'UTF-16 BE' },
  { id: 'cp1252', label: 'Windows-1252' },
  { id: 'latin1', label: 'Latin-1 (ISO-8859-1)' },
];

const CP1252_HIGH = {
  0x80: '\u20ac', 0x82: '\u201a', 0x83: '\u0192', 0x84: '\u201e', 0x85: '\u2026',
  0x86: '\u2020', 0x87: '\u2021', 0x88: '\u02c6', 0x89: '\u2030', 0x8a: '\u0160',
  0x8b: '\u2039', 0x8c: '\u0152', 0x8e: '\u017d', 0x91: '\u2018', 0x92: '\u2019',
  0x93: '\u201c', 0x94: '\u201d', 0x95: '\u2022', 0x96: '\u2013', 0x97: '\u2014',
  0x98: '\u02dc', 0x99: '\u2122', 0x9a: '\u0161', 0x9b: '\u203a', 0x9c: '\u0153',
  0x9e: '\u017e', 0x9f: '\u0178',
};
const CP1252_REVERSE = Object.fromEntries(Object.entries(CP1252_HIGH).map(([b, ch]) => [ch, Number(b)]));

/** Read a file of unknown encoding as a string. BOM first, then a null-byte guess. */
function decodeText(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) {
    return b.subarray(3).toString('utf8');
  }
  if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) return b.subarray(2).toString('utf16le');
  if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) return swapBytes(b.subarray(2)).toString('utf16le');

  // UTF-16 without a BOM: ASCII text leaves a zero byte in every other
  // position, and which position says which endianness it is.
  const sample = b.subarray(0, Math.min(b.length, 4096));
  let zerosOdd = 0;
  let zerosEven = 0;
  for (let i = 0; i < sample.length; i += 1) {
    if (sample[i] === 0) {
      if (i % 2 === 0) zerosEven += 1;
      else zerosOdd += 1;
    }
  }
  const half = sample.length / 2;
  if (zerosOdd > half * 0.3 && zerosOdd > zerosEven * 4) return sample.toString('utf16le');
  if (zerosEven > half * 0.3 && zerosEven > zerosOdd * 4) return swapBytes(sample).toString('utf16le');

  return b.toString('utf8');
}

function swapBytes(buf) {
  const out = Buffer.from(buf);
  for (let i = 0; i + 1 < out.length; i += 2) {
    const t = out[i];
    out[i] = out[i + 1];
    out[i + 1] = t;
  }
  return out;
}

/** Read a text file, whatever encoding it was saved in. */
async function readTextFile(p) {
  return decodeText(await fsp.readFile(p));
}

function decodeCp1252(buf) {
  let out = '';
  for (const byte of buf) out += CP1252_HIGH[byte] || String.fromCharCode(byte);
  return out;
}

/** Turn a string into bytes in the requested encoding. */
function encodeText(str, encoding = 'utf8') {
  const s = String(str ?? '');
  switch (encoding) {
    case 'utf8bom':
      return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(s, 'utf8')]);
    case 'utf16le':
      return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(s, 'utf16le')]);
    case 'utf16be':
      return Buffer.concat([Buffer.from([0xfe, 0xff]), swapBytes(Buffer.from(s, 'utf16le'))]);
    case 'cp1252': {
      const bytes = Buffer.alloc(s.length);
      let i = 0;
      for (const ch of s) {
        const code = ch.codePointAt(0);
        if (code < 0x80 || (code >= 0xa0 && code <= 0xff)) bytes[i] = code;
        else if (CP1252_REVERSE[ch]) bytes[i] = CP1252_REVERSE[ch];
        else bytes[i] = 0x3f; // '?' for anything the code page cannot hold
        i += 1;
      }
      return bytes.subarray(0, i);
    }
    case 'latin1':
      return Buffer.from(s.replace(/[\u0100-\uffff]/g, '?'), 'latin1');
    default:
      return Buffer.from(s, 'utf8');
  }
}

/** One line ending for the whole file. */
function applyEol(text, eol = 'lf') {
  const unified = String(text).replace(/\r\n?/g, '\n');
  if (eol === 'crlf') return unified.replace(/\n/g, '\r\n');
  if (eol === 'cr') return unified.replace(/\n/g, '\r');
  return unified;
}

/**
 * Write a text file with the encoding and line endings the options ask for.
 * Everything defaults to UTF-8 / LF, so a caller that ignores this is unchanged.
 */
async function writeTextEncoded(p, str, opts = {}) {
  const body = applyEol(str, opts.lineEnding || 'lf');
  await fsp.writeFile(p, encodeText(body, opts.encoding || 'utf8'));
  return p;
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
    const child = spawn(bin, args, { windowsHide: true, signal: opts.signal, cwd: opts.cwd });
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
  ENCODINGS,
  decodeText,
  decodeCp1252,
  readTextFile,
  encodeText,
  applyEol,
  writeTextEncoded,
  statOf,
  runProcess,
  parseTimestamp,
  humanSize,
  baseName,
  safeName,
  tail,
};
