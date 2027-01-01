'use strict';

/**
 * Input validation shared by the IPC boundary and the tests.
 *
 * The renderer is the only intended caller, but an IPC message is still input:
 * every handler checks the sender in main/index.js and every payload goes
 * through these helpers before it reaches the filesystem or an engine.
 */

const path = require('path');
const F = require('./formats');

const MAX_PATH = 4096;
const MAX_JOBS = 5000;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function cleanString(value, { field = 'value', max = 4096, allowEmpty = false } = {}) {
  if (typeof value !== 'string') throw new Error(`${field} must be text.`);
  if (value.includes('\0')) throw new Error(`${field} contains an invalid character.`);
  if (!allowEmpty && !value.trim()) throw new Error(`${field} is required.`);
  if (value.length > max) throw new Error(`${field} is too long.`);
  return value;
}

/** An absolute path, with no NUL bytes and a sane length. */
function cleanPath(value, { field = 'path', allowEmpty = false } = {}) {
  if (allowEmpty && (value === undefined || value === null || value === '')) return '';
  const s = cleanString(value, { field, max: MAX_PATH });
  if (!path.isAbsolute(s)) throw new Error(`${field} must be an absolute path.`);
  return s;
}

function cleanPathList(value, { field = 'paths', limit = MAX_JOBS } = {}) {
  if (!Array.isArray(value)) throw new Error(`${field} must be a list.`);
  if (value.length > limit) throw new Error(`${field} has too many entries.`);
  return value.map((p, i) => cleanPath(p, { field: `${field}[${i}]` }));
}

function cleanOptions(options) {
  if (options === undefined || options === null) return {};
  if (!isPlainObject(options)) throw new Error('options must be an object.');
  const entries = Object.entries(options);
  if (entries.length > 100) throw new Error('options has too many entries.');
  const out = {};
  for (const [key, value] of entries) {
    if (DANGEROUS_KEYS.has(key) || !/^[A-Za-z0-9_]{1,40}$/.test(key)) continue;
    if (value === undefined || value === null) continue;
    if (typeof value === 'boolean') out[key] = value;
    else if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
    else if (typeof value === 'string') out[key] = cleanString(value, { field: `options.${key}`, max: 500, allowEmpty: true });
    else throw new Error(`options.${key} has an unsupported value.`);
  }
  return out;
}

/** Validate and narrow the convert:start request from the window. */
function validateJobsPayload(payload) {
  if (!isPlainObject(payload)) throw new Error('The conversion request is not an object.');
  if (!Array.isArray(payload.jobs)) throw new Error('jobs must be a list.');
  if (payload.jobs.length > MAX_JOBS) throw new Error('Too many files in one batch.');
  const jobs = payload.jobs.map((raw, i) => {
    if (!isPlainObject(raw)) throw new Error(`jobs[${i}] is not an object.`);
    const inputPath = cleanPath(raw.inputPath, { field: `jobs[${i}].inputPath` });
    const targetFormat = cleanString(raw.targetFormat, { field: `jobs[${i}].targetFormat`, max: 32 }).toLowerCase();
    if (!F.isFormat(targetFormat)) throw new Error(`jobs[${i}].targetFormat is not a known format.`);
    const outputDir = cleanPath(raw.outputDir, { field: `jobs[${i}].outputDir`, allowEmpty: true });
    const conflictPolicy = raw.conflictPolicy === undefined ? 'rename' : raw.conflictPolicy;
    if (!['rename', 'overwrite', 'ask'].includes(conflictPolicy)) {
      throw new Error(`jobs[${i}].conflictPolicy is not valid.`);
    }
    const inputPaths =
      raw.inputPaths === undefined || raw.inputPaths === null
        ? undefined
        : cleanPathList(raw.inputPaths, { field: `jobs[${i}].inputPaths`, limit: 6000 });
    const job = {
      inputPath,
      targetFormat,
      outputDir,
      conflictPolicy,
      options: cleanOptions(raw.options),
      skipExisting: Boolean(raw.skipExisting),
      size: Number.isFinite(Number(raw.size)) ? Math.max(0, Number(raw.size)) : 0,
    };
    if (raw.id !== undefined && (typeof raw.id === 'number' || typeof raw.id === 'string')) job.id = raw.id;
    if (typeof raw.inputFormat === 'string' && F.isFormat(raw.inputFormat)) job.inputFormat = raw.inputFormat;
    if (inputPaths) job.inputPaths = inputPaths;
    return job;
  });

  let concurrency = Number(payload.concurrency);
  if (!Number.isFinite(concurrency)) concurrency = 2;
  concurrency = Math.min(8, Math.max(1, Math.round(concurrency)));
  const failureLogDir = cleanPath(payload.failureLogDir, { field: 'failureLogDir', allowEmpty: true });
  const outputDir = cleanPath(payload.outputDir, { field: 'outputDir', allowEmpty: true });
  return { jobs, concurrency, stopOnError: Boolean(payload.stopOnError), failureLogDir, outputDir };
}

/** Walk arbitrary tool payloads, enforcing plain objects, bounded strings and lists. */
function cleanPayload(value, depth = 0, keyName = '') {
  if (depth > 6) throw new Error('The request is nested too deeply.');
  if (value === null || value === undefined) return value;
  if (typeof value === 'boolean' || typeof value === 'number') {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('The request contains an invalid number.');
    return value;
  }
  if (typeof value === 'string') {
    // A drawn signature travels as a PNG data URL, so that one field is longer.
    const max = keyName === 'dataUrl' ? 2000000 : 4096;
    return cleanString(value, { field: 'request', max, allowEmpty: true });
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_JOBS) throw new Error('The request has too many entries.');
    return value.map((v) => cleanPayload(v, depth + 1, keyName));
  }
  if (!isPlainObject(value)) throw new Error('The request contains an unsupported value.');
  const out = {};
  for (const [key, v] of Object.entries(value)) {
    if (DANGEROUS_KEYS.has(key) || !/^[A-Za-z0-9_ .-]{1,120}$/.test(key)) continue;
    out[key] = cleanPayload(v, depth + 1, key);
  }
  return out;
}

function validateToolPayload(payload) {
  if (payload === undefined || payload === null) return {};
  if (!isPlainObject(payload)) throw new Error('The request is not an object.');
  const clean = cleanPayload(payload);
  // Every payload field that carries a file or folder path, at any depth: a
  // relative path would resolve against the app's working folder instead of
  // the user's chosen location, so it is refused here.
  const PATH_KEY = /^(path|paths|output|outputDir|dir|folder|defaultPath|file|subtitle|coverPath|source)$/i;
  const checkPaths = (obj) => {
    for (const [key, value] of Object.entries(obj)) {
      if (value === undefined || value === null) continue;
      if (PATH_KEY.test(key)) {
        if (/^paths$/i.test(key)) {
          cleanPathList(value, { field: key });
        } else if (typeof value === 'string' && value) {
          cleanPath(value, { field: key });
        }
      } else if (Array.isArray(value)) {
        for (const item of value) if (isPlainObject(item)) checkPaths(item);
      } else if (isPlainObject(value)) {
        checkPaths(value);
      }
    }
    return obj;
  };
  return checkPaths(clean);
}

function validateScanFolderPayload(payload) {
  if (!isPlainObject(payload)) throw new Error('The folder request is not an object.');
  const root = cleanPath(payload.dir, { field: 'dir' });
  const target = payload.target ? cleanString(payload.target, { field: 'target', max: 32 }).toLowerCase() : '';
  if (target && !F.isFormat(target)) throw new Error('target is not a known format.');
  const outputDir = cleanPath(payload.outputDir, { field: 'outputDir', allowEmpty: true });
  return {
    dir: root,
    target,
    outputDir,
    keepTree: payload.keepTree !== false,
    recursive: payload.recursive !== false,
  };
}

module.exports = {
  isPlainObject,
  cleanString,
  cleanPath,
  cleanPathList,
  cleanOptions,
  validateJobsPayload,
  cleanPayload,
  validateToolPayload,
  validateScanFolderPayload,
};
