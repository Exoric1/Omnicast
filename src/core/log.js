'use strict';

/**
 * Local rotating log.
 *
 * Everything stays on this computer, under the app's user-data folder. Lines
 * must never carry file contents, secrets or the update source: URLs, absolute
 * paths, e-mail addresses, tokens and the publisher name are replaced before a
 * line is written. The log is deliberately small (three files, 512 KB each) so
 * it can be opened in Notepad and shared without thinking about it.
 */

const fs = require('fs');
const path = require('path');

const FILE_NAME = 'omnicast.log';
const MAX_BYTES = 512 * 1024;
const KEEP = 3;
const MAX_MESSAGE = 600;

let state = { dir: null, file: null, maxBytes: MAX_BYTES };

/** Remove anything private or anything that names where updates come from. */
function redact(value) {
  let text = String(value == null ? '' : value);
  text = text
    .replace(/https?:\/\/[^\s"'<>]+/gi, '<url>')
    .replace(/\bgithub\.com\/[^\s"'<>]+/gi, '<url>')
    .replace(/\bExoric1\b/gi, '<publisher>')
    .replace(/\bgh[pousr]_[A-Za-z0-9]+\b/g, '<token>')
    .replace(/\bgithub_pat_[A-Za-z0-9_]+\b/g, '<token>')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer <token>')
    .replace(/\b(password|passwd|token|secret|api[_-]?key)\s*[:=]\s*[^\s,;]+/gi, '$1=<redacted>')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '<email>')
    // Windows and Unix absolute paths (but not the slashes in prose).
    .replace(/\b[A-Za-z]:\\(?:[^\\\s"'<>]+\\)*[^\\\s"'<>]*/g, '<path>')
    .replace(/(^|[\s("'=])\/(?:[^\s"'<>/]+\/)+[^\s"'<>]*/g, '$1<path>');
  return text.replace(/\s+/g, ' ').trim();
}

function clean(value, max = MAX_MESSAGE) {
  return redact(value).slice(0, max);
}

function configure(options = {}) {
  const dir = options.dir ? path.resolve(String(options.dir)) : null;
  if (!dir) {
    state = { dir: null, file: null, maxBytes: MAX_BYTES };
    return null;
  }
  const file = path.join(dir, FILE_NAME);
  state = { dir, file, maxBytes: Math.max(4096, Number(options.maxBytes) || MAX_BYTES) };
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(file, '');
  } catch {
    state = { dir, file, maxBytes: state.maxBytes };
  }
  return file;
}

function getDir() {
  return state.dir;
}

function getFile() {
  return state.file;
}

function rotateIfNeeded() {
  if (!state.file) return;
  try {
    const size = fs.statSync(state.file).size;
    if (size < state.maxBytes) return;
    for (let n = KEEP - 1; n >= 1; n -= 1) {
      const from = `${state.file}.${n}`;
      const to = `${state.file}.${n + 1}`;
      try {
        fs.renameSync(from, to);
      } catch {
        /* an older generation may not exist */
      }
    }
    fs.renameSync(state.file, `${state.file}.1`);
  } catch {
    /* first write or a locked file: the append below still tries */
  }
}

function formatData(data) {
  if (data == null) return '';
  if (typeof data !== 'object') return clean(data);
  const parts = [];
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined || value === null) continue;
    if (!/^[A-Za-z0-9_.-]{1,40}$/.test(key)) continue;
    if (typeof value === 'object') continue;
    const text = typeof value === 'string' ? clean(value, 220) : String(value);
    parts.push(`${key}=${text.includes(' ') ? JSON.stringify(text) : text}`);
  }
  return parts.join(' ');
}

function write(level, event, data) {
  if (!state.file) return '';
  const safeEvent = String(event || 'event').replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 60);
  const line = `${new Date().toISOString()} ${String(level || 'info').toUpperCase().padEnd(5)} ${safeEvent}${
    data ? ` ${formatData(data)}` : ''
  }\n`;
  try {
    rotateIfNeeded();
    fs.appendFileSync(state.file, line, 'utf8');
  } catch {
    /* logging must never take the app down */
  }
  return line;
}

const info = (event, data) => write('info', event, data);
const warn = (event, data) => write('warn', event, data);
const error = (event, data) => write('error', event, data);
const debug = (event, data) => write('debug', event, data);
const timing = (event, ms, data) =>
  write('info', event, { ...(data || {}), elapsedMs: Math.max(0, Math.round(Number(ms) || 0)) });

function clear() {
  if (!state.file) return false;
  let ok = true;
  for (let n = 0; n <= KEEP; n += 1) {
    const name = n === 0 ? state.file : `${state.file}.${n}`;
    try {
      fs.rmSync(name, { force: true });
    } catch {
      ok = false;
    }
  }
  try {
    fs.mkdirSync(path.dirname(state.file), { recursive: true });
    fs.appendFileSync(state.file, '');
  } catch {
    ok = false;
  }
  return ok;
}

function readTail(maxBytes = 32768) {
  if (!state.file) return '';
  try {
    const text = fs.readFileSync(state.file, 'utf8');
    return text.slice(-Math.max(1000, maxBytes));
  } catch {
    return '';
  }
}

function listFiles() {
  if (!state.file) return [];
  const out = [];
  for (let n = 0; n < KEEP; n += 1) {
    const name = n === 0 ? state.file : `${state.file}.${n}`;
    try {
      const st = fs.statSync(name);
      out.push({ name: path.basename(name), bytes: st.size });
    } catch {
      /* absent */
    }
  }
  return out;
}

module.exports = {
  FILE_NAME,
  MAX_BYTES,
  redact,
  configure,
  getDir,
  getFile,
  info,
  warn,
  error,
  debug,
  timing,
  clear,
  readTail,
  listFiles,
};
