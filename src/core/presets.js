'use strict';

/**
 * Presets: one click that sets the target format and its tuning.
 *
 * A preset is a plain object so it can be stored, edited, sent over IPC and
 * tested without any of the app around it:
 *
 *   { id, name, builtin, target, options }
 *
 * `options` holds exactly the keys the engines understand, so applying a preset
 * is a merge — never a new code path — and a preset that names an option this
 * build does not know simply has no effect.
 */

const F = require('./formats');

/** The options a preset is allowed to carry, with the default for each. */
const PRESET_OPTIONS = {
  quality: 90,
  maxWidth: '',
  maxHeight: '',
  resizeFit: 'inside',
  audioBitrate: 'auto',
  stripMetadata: false,
  trimStart: '',
  trimEnd: '',
  videoQuality: 'fast',
  audioMode: 'surround',
  pageSize: 'fit',
  margin: 18,
  landscape: false,
  dpi: 150,
  clipSeconds: 5,
  threshold: 180,
  frameRate: 25,
};

const BUILTIN = [
  {
    id: 'smallest-video',
    name: 'Smallest video',
    builtin: true,
    target: 'mp4',
    options: { videoQuality: 'balanced', maxWidth: '1280', resizeFit: 'inside' },
  },
  {
    id: 'lossless-audio',
    name: 'Lossless audio',
    builtin: true,
    target: 'flac',
    options: { audioMode: 'surround', audioBitrate: 'auto' },
  },
  {
    id: 'web-image',
    name: 'Web image',
    builtin: true,
    target: 'webp',
    options: { quality: 82, maxWidth: '1920', resizeFit: 'inside', stripMetadata: true },
  },
  {
    id: 'podcast-mp3',
    name: 'Podcast MP3',
    builtin: true,
    target: 'mp3',
    options: { audioBitrate: '128k', audioMode: 'stereo', stripMetadata: true },
  },
];

/** Built-ins, always available, never stored. */
function builtins() {
  return BUILTIN.map((p) => ({ ...p, options: { ...p.options } }));
}

/** A slug that is stable enough to talk about in a settings file. */
function slug(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

/**
 * Keep only the parts a preset understands, so a hand-edited settings file
 * cannot inject junk into a conversion.
 */
function cleanOptions(options) {
  const out = {};
  for (const [key, value] of Object.entries(options || {})) {
    if (!(key in PRESET_OPTIONS)) continue;
    if (typeof value === 'boolean') out[key] = value;
    else if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
    else if (typeof value === 'string') out[key] = value;
  }
  return out;
}

/**
 * Validate one stored preset.
 *
 * A preset whose target format no longer exists is dropped rather than applied:
 * pretending to convert to a format the build cannot write is exactly the kind
 * of silent failure this app refuses.
 *
 * @returns {{ok: true, preset: object} | {ok: false, reason: string}}
 */
function normalise(raw) {
  if (!raw || typeof raw !== 'object') return { ok: false, reason: 'not an object' };
  const name = String(raw.name || '').trim();
  if (!name) return { ok: false, reason: 'no name' };
  const target = String(raw.target || '').trim().toLowerCase();
  if (!target) return { ok: false, reason: 'no target format' };
  if (!F.isFormat(target)) return { ok: false, reason: `unknown target format "${target}"` };
  if (!F.isAvailable(target)) return { ok: false, reason: `target format "${target}" is not available on this platform` };
  const id = String(raw.id || slug(name)) || slug(name);
  if (!id) return { ok: false, reason: 'no id' };
  return {
    ok: true,
    preset: {
      id,
      name: name.slice(0, 60),
      builtin: Boolean(raw.builtin),
      target,
      options: cleanOptions(raw.options),
    },
  };
}

/** Every usable preset: the built-ins first, then the user's own. */
function list(stored = []) {
  const out = builtins();
  const seen = new Set(out.map((p) => p.id));
  for (const raw of stored || []) {
    const { ok, preset } = normalise({ ...raw, builtin: false });
    if (!ok || seen.has(preset.id)) continue;
    seen.add(preset.id);
    out.push(preset);
  }
  return out;
}

/** Find one preset by id or by exact name, because a CLI user types names. */
function find(presets, idOrName) {
  const needle = String(idOrName || '').trim().toLowerCase();
  if (!needle) return null;
  return presets.find((p) => p.id.toLowerCase() === needle) || presets.find((p) => p.name.toLowerCase() === needle) || null;
}

/**
 * The state changes a preset asks for, given the current queue.
 *
 * The target is applied only to files that can really reach it, and the number
 * that could not is returned so the UI can say so instead of leaving a silent
 * half-applied preset behind.
 *
 * @param {object} preset
 * @param {Array<{targets: Array<{ext: string}>}>} items
 * @param {object} currentOptions
 * @returns {{target: string, options: object, applied: number, missed: number}}
 */
function applyTo(preset, items, currentOptions = {}) {
  const reachable = (items || []).filter((i) => (i.targets || []).some((t) => t.ext === preset.target));
  const missed = (items || []).length - reachable.length;
  return {
    target: preset.target,
    options: { ...currentOptions, ...cleanOptions(preset.options) },
    applied: reachable.length,
    missed: Math.max(0, missed),
  };
}

/** Build a preset from what the queue is doing now. */
function fromCurrent(name, target, options) {
  const { ok, preset } = normalise({ name, target, options, builtin: false });
  if (!ok) throw new Error(`Cannot save this preset: ${preset}`);
  return preset;
}

module.exports = {
  PRESET_OPTIONS,
  BUILTIN,
  builtins,
  list,
  find,
  normalise,
  cleanOptions,
  applyTo,
  fromCurrent,
  slug,
};
