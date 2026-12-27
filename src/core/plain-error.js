'use strict';

/**
 * One last-resort error message for every tool.
 *
 * Engines and system libraries write technical text for logs, not for people.
 * Messages the app already wrote in plain words pass through untouched. Any
 * other failure becomes one plain sentence: what could not be done, the name
 * of the file, and one short next step. The technical detail is written to the
 * local log only.
 */

const path = require('path');
const log = require('./log');

/** Remove local drive paths from library text before it reaches the window. */
function redactPaths(text) {
  return String(text || '')
    .replace(/\b[A-Za-z]:\\[^\s"'<>|]*/g, '<path>')
    .replace(/(^|[\s("'`])\/(?:[^\s"'<>|/]+\/)+[^\s"'<>|)]*/g, '$1<path>')
    .replace(/\s+/g, ' ')
    .trim();
}

function firstLine(err) {
  return String((err && err.message) || err || '')
    .split(/\r?\n/)[0]
    .trim();
}

/**
 * A message already written for people, such as "This file has no subtitle
 * track to extract." Raw library text (single words, stack lines, error codes,
 * paths) does not pass.
 */
function isPlainMessage(message) {
  const text = String(message || '').trim();
  if (!text || /[\r\n]/.test(text)) return false;
  if (/^[A-Za-z]?Error\b|\b(?:ENOENT|EACCES|EPERM|EBUSY|ENOSPC|EINVAL|EPIPE|EZOOM|SIG[A-Z]+)\b/i.test(text)) return false;
  if (/(?:Cannot read propert|is not a function|undefined is not|null is not|Command failed|spawn |exit(?:ed)? (?:with )?code|Invalid array length|allocation failed|out of memory|ffmpeg|ffprobe|libvips|sharp|stderr|stdout|\b[A-Za-z]:\\|(?:^|[\s("'`])\/(?:[^\s"'<>|/]+\/)+)/i.test(text)) return false;
  if (/\.[cm]?js\b|\.json\b|\.dll\b|\.dylib\b|\.exe\b/i.test(text)) return false;
  const words = text.split(/\s+/).filter(Boolean).length;
  return words >= 4 && /^[A-Z"'\u201c]/.test(text) && /[.!?]$/.test(text);
}

function safeName(file) {
  const base = path.basename(String(file || '').trim());
  const clean = base.replace(/[\r\n\t"]/g, ' ').trim();
  if (!clean) return '';
  return clean.length > 80 ? `${clean.slice(0, 77)}…` : clean;
}

function sentence(text, fallback) {
  const clean = String(text || '').trim() || fallback;
  return /[.!?]$/.test(clean) ? clean : `${clean}.`;
}

/**
 * Build the plain last-resort sentence and log the technical detail.
 *
 * @param {unknown} err the original failure
 * @param {object} options
 * @param {string} [options.action] what could not be done, e.g. "open"
 * @param {string} [options.file] file or folder the action was for
 * @param {string} [options.subject] used instead of a file name when there is none
 * @param {string} [options.next] one short next step, e.g. "try another copy."
 * @param {string} [options.tool] tool tag for the log line
 * @param {(detail: string) => void} [options.onDetail] custom log sink
 */
function lastResort(err, options = {}) {
  const {
    action = 'finish that job',
    file = '',
    subject = 'the file',
    next = 'try again.',
    tool = 'tool',
    onDetail = null,
  } = options;
  const technical = String((err && err.message) || err || '').trim() || 'The engine gave no detail.';
  if (err && typeof err === 'object') {
    err.engineDetail = technical;
    err.lastResort = true;
  }
  if (typeof onDetail === 'function') {
    try {
      onDetail(technical);
    } catch {
      /* logging must never hide the message */
    }
  } else {
    try {
      log.warn('tool_error', { tool, action, file: safeName(file) || undefined, error: technical });
    } catch {
      /* logging must never hide the message */
    }
  }
  const safe = safeName(file);
  const shown = safe ? `"${safe}"` : subject;
  return `Could not ${action} ${shown}; ${sentence(next, 'try again.')}`;
}

/** Plain sentences pass through; raw engine or library text gets lastResort. */
function toolError(err, options = {}) {
  const line = firstLine(err);
  if (err && (err.lastResort || err.code === 'DAMAGED' || err.code === 'CANCELLED' || err.stage)) {
    return redactPaths(line);
  }
  if (isPlainMessage(line)) return redactPaths(line);
  return lastResort(err, options);
}

module.exports = {
  redactPaths,
  firstLine,
  isPlainMessage,
  safeName,
  lastResort,
  toolError,
};
