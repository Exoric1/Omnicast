'use strict';

/**
 * Everything that has to survive a restart: presets, how many files may run at
 * once, the recent files, and the user's preferences.
 *
 * Kept deliberately dumb — one JSON file in the user's app-data folder, written
 * atomically. A corrupt or hand-edited file falls back to the defaults instead
 * of stopping the app from starting, and the file is rewritten on the next save.
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');

const FILE = 'settings.json';

function defaults() {
  return {
    version: 2,
    presets: [],
    concurrency: 2,
    lastOutputDir: '',
    // Newest first; the header shows these as one-click shortcuts.
    recent: [],
    textEncoding: 'utf8',
    lineEnding: 'lf',
    // --- preferences the UI changes ---------------------------------------
    defaultOutputDir: '',
    askWhereToSave: false,
    // rename = add a number, overwrite = replace, ask = ask per file.
    conflictBehavior: 'rename',
    imageQuality: 90,
    // high, balanced or small — used when pictures become PDF pages.
    pdfCompression: 'high',
    keepExif: false,
    minimizeToTray: false,
    showUpdatePrompt: true,
  };
}

const CONFLICT = ['rename', 'overwrite', 'ask'];
const PDF_COMPRESSION = ['high', 'balanced', 'small'];

/** Merge what was stored over the defaults, keeping only known shapes. */
function sanitise(raw) {
  const base = defaults();
  if (!raw || typeof raw !== 'object') return base;

  if (Array.isArray(raw.presets)) {
    base.presets = raw.presets.filter((p) => p && typeof p === 'object' && p.name && p.target);
  }
  const n = Number(raw.concurrency);
  if (Number.isFinite(n)) base.concurrency = Math.min(8, Math.max(1, Math.round(n)));
  if (typeof raw.lastOutputDir === 'string') base.lastOutputDir = raw.lastOutputDir;
  if (typeof raw.defaultOutputDir === 'string') base.defaultOutputDir = raw.defaultOutputDir;
  if (typeof raw.askWhereToSave === 'boolean') base.askWhereToSave = raw.askWhereToSave;
  if (CONFLICT.includes(raw.conflictBehavior)) base.conflictBehavior = raw.conflictBehavior;
  const q = Number(raw.imageQuality);
  if (Number.isFinite(q)) base.imageQuality = Math.min(100, Math.max(50, Math.round(q)));
  if (PDF_COMPRESSION.includes(raw.pdfCompression)) base.pdfCompression = raw.pdfCompression;
  if (typeof raw.keepExif === 'boolean') base.keepExif = raw.keepExif;
  if (typeof raw.minimizeToTray === 'boolean') base.minimizeToTray = raw.minimizeToTray;
  if (typeof raw.showUpdatePrompt === 'boolean') base.showUpdatePrompt = raw.showUpdatePrompt;

  if (Array.isArray(raw.recent)) {
    base.recent = raw.recent
      .filter((r) => r && typeof r.path === 'string' && r.path)
      .slice(0, 8)
      .map((r) => ({
        path: r.path,
        name: typeof r.name === 'string' ? r.name : r.path.split(/[\\/]/).pop(),
        format: typeof r.format === 'string' ? r.format : null,
        target: typeof r.target === 'string' ? r.target : '',
        at: Number.isFinite(Number(r.at)) ? Number(r.at) : 0,
      }));
  }

  const encodings = ['utf8', 'utf8bom', 'utf16le', 'utf16be', 'cp1252', 'latin1'];
  if (encodings.includes(raw.textEncoding)) base.textEncoding = raw.textEncoding;
  if (['lf', 'crlf', 'cr'].includes(raw.lineEnding)) base.lineEnding = raw.lineEnding;

  return base;
}

/** Where the settings live for a given app-data folder. */
function settingsPath(userDataDir) {
  return path.join(userDataDir, FILE);
}

/**
 * Read the settings. A missing file is normal on first launch; a corrupt one is
 * reported in the returned `problem` so the UI can say so once.
 */
async function load(userDataDir) {
  const file = settingsPath(userDataDir);
  try {
    const text = await fsp.readFile(file, 'utf8');
    return { data: sanitise(JSON.parse(text)), path: file, problem: null };
  } catch (err) {
    const missing = err.code === 'ENOENT';
    return {
      data: defaults(),
      path: file,
      problem: missing ? null : `Settings could not be read (${err.message}); defaults are in use.`,
    };
  }
}

/** Write atomically: a half-written settings file would lose every preset. */
async function save(userDataDir, data) {
  const file = settingsPath(userDataDir);
  const clean = sanitise(data);
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, `${JSON.stringify(clean, null, 2)}\n`, 'utf8');
  await fsp.rename(tmp, file);
  return clean;
}

/** Read, change one part, write back. */
async function update(userDataDir, patch) {
  const { data } = await load(userDataDir);
  return save(userDataDir, { ...data, ...patch });
}

/** Synchronous existence check, used where a promise would be awkward. */
function exists(userDataDir) {
  try {
    fs.accessSync(settingsPath(userDataDir));
    return true;
  } catch {
    return false;
  }
}

module.exports = { FILE, defaults, sanitise, settingsPath, load, save, update, exists };
