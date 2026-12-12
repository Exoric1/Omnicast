'use strict';

/**
 * Everything that has to survive a restart: presets, how many files may run at
 * once, and the watch folder.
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
    version: 1,
    presets: [],
    concurrency: 2,
    lastOutputDir: '',
    watch: { dir: '', presetId: '', enabled: false, handled: 0 },
  };
}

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

  const w = raw.watch;
  if (w && typeof w === 'object') {
    base.watch = {
      dir: typeof w.dir === 'string' ? w.dir : '',
      presetId: typeof w.presetId === 'string' ? w.presetId : '',
      enabled: Boolean(w.enabled) && Boolean(w.dir),
      handled: Number.isFinite(Number(w.handled)) ? Math.max(0, Math.round(Number(w.handled))) : 0,
    };
  }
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
