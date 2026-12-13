'use strict';

/**
 * Omnicast renderer.
 *
 * Plain DOM, no framework. The whole UI is a single state object rendered into
 * a handful of containers, which keeps the "convert 200 files" case predictable
 * and avoids re-render storms during progress updates.
 */

const $ = (id) => document.getElementById(id);

const CATEGORY_LABELS = {
  image: 'Images',
  audio: 'Audio',
  video: 'Video',
  doc: 'Documents',
  data: 'Data & spreadsheets',
  archive: 'Map packs & bundles',
  text: 'Text & markup',
};

// Applied before anything renders, so a light-theme user never sees a dark
// flash on launch. Wrapped because a hardened renderer can refuse storage.
const THEME_KEY = 'omnicast.theme';

function applyTheme(theme) {
  const next = theme === 'light' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  try {
    localStorage.setItem(THEME_KEY, next);
  } catch {
    /* storage unavailable: the choice just will not persist */
  }
  return next;
}

function initTheme() {
  let saved = null;
  try {
    saved = localStorage.getItem(THEME_KEY);
  } catch {
    saved = null;
  }
  applyTheme(saved || 'dark');
}

initTheme();

const state = {
  info: null,
  items: [],
  globalTarget: '',
  outputDir: '',
  conflict: 'rename',
  options: {
    quality: 90,
    maxWidth: '',
    maxHeight: '',
    resizeFit: 'inside',
    audioBitrate: 'auto',
    stripMetadata: false,
    trimStart: '',
    trimEnd: '',
    pageSize: 'fit',
    margin: 18,
    landscape: false,
    dpi: 150,
    clipSeconds: 5,
    threshold: 180,
    videoQuality: 'fast',
    audioMode: 'surround',
    unpack: false,
    allFrames: false,
    frameRate: 25,
  },
  presets: [],
  activePreset: '',
  concurrency: 2,
  keepTree: true,
  skipExisting: false,
  watch: { dir: '', presetId: '', enabled: false, handled: 0, watching: false, failed: 0 },
  summary: null,
  busy: false,
  log: [],
  seq: 1,
  // Drag-to-reorder bookkeeping. The row is moved live, then the list is
  // re-rendered once on drop, so a big queue does not flicker while dragging.
  dragId: null,
  dragOverId: null,
};

let unsubscribeProgress = null;
let unsubscribeItem = null;
let unsubscribeWatch = null;

// ---------------------------------------------------------------------------
// boot
// ---------------------------------------------------------------------------

async function init() {
  state.info = await window.omnicast.info();

  $('version').textContent = `v${state.info.version}`;
  $('format-count').textContent = String(state.info.formats.length);
  $('engine-count').textContent = String(Object.keys(state.info.engineInfo || {}).length);
  $('btn-theme').title =
    document.documentElement.getAttribute('data-theme') === 'light'
      ? 'Switch to the dark interface'
      : 'Switch to the light interface';
  renderEnginePills();
  renderGlobalTargets();
  renderOptions();
  renderQueue();
  renderFormatsModal();
  wireEvents();
  wireUpdates();
  await loadSettings();

  log('info', 'Omnicast ready.');
  if (!state.info.ffmpeg) {
    log('bad', `Audio/video engine unavailable: ${state.info.ffmpegError || 'ffmpeg not found'}`);
  } else {
    log('info', 'FFmpeg, libvips, Potrace and the document engines are loaded.');
  }
}

function wireEvents() {
  $('btn-add').addEventListener('click', addViaDialog);

  $('btn-theme').addEventListener('click', () => {
    const next = document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
    applyTheme(next);
    $('btn-theme').title = next === 'light' ? 'Switch to the dark interface' : 'Switch to the light interface';
  });

  $('btn-formats-top').addEventListener('click', () => $('formats-modal').classList.remove('hidden'));
  $('btn-picker').addEventListener('click', openPicker);
  $('btn-picker-close').addEventListener('click', () => $('picker-modal').classList.add('hidden'));
  $('picker-search').addEventListener('input', (e) => filterPicker(e.target.value));
  $('picker-modal').addEventListener('click', (e) => {
    if (e.target.id === 'picker-modal') $('picker-modal').classList.add('hidden');
  });

  // The empty state is one big clickable target rather than a second "add"
  // button sitting next to the one in the top bar.
  const dropzone = $('dropzone');
  dropzone.addEventListener('click', addViaDialog);
  dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      addViaDialog();
    }
  });

  $('btn-browse').addEventListener('click', chooseOutputDir);
  $('btn-reset-out').addEventListener('click', resetOutputDir);
  $('btn-clear').addEventListener('click', clearQueue);
  $('btn-clear-log').addEventListener('click', () => {
    state.log = [];
    renderLog();
  });
  $('btn-convert').addEventListener('click', startConversion);
  $('btn-cancel').addEventListener('click', cancelConversion);

  // Quick actions: one click sets up an obvious job without hunting through
  // the dropdowns.
  $('btn-pull-audio').addEventListener('click', pullAudio);
  $('btn-frames').addEventListener('click', extractFrames);
  $('btn-combine').addEventListener('click', combineImages);
  $('btn-formats-close').addEventListener('click', () => $('formats-modal').classList.add('hidden'));

  // --- folders, presets, watch, shortcuts ---------------------------------
  $('btn-add-folder').addEventListener('click', addFolderViaDialog);
  $('btn-shortcuts').addEventListener('click', openShortcuts);
  $('btn-shortcuts-close').addEventListener('click', closeShortcuts);
  $('shortcuts-modal').addEventListener('click', (e) => {
    if (e.target.id === 'shortcuts-modal') closeShortcuts();
  });

  $('concurrency').addEventListener('change', (e) => {
    state.concurrency = Math.min(8, Math.max(1, Number(e.target.value) || 2));
    window.omnicast.setSettings?.({ concurrency: state.concurrency }).catch?.(() => {});
  });
  $('keep-tree').addEventListener('change', (e) => {
    state.keepTree = e.target.checked;
  });
  $('skip-existing').addEventListener('change', (e) => {
    state.skipExisting = e.target.checked;
  });

  $('preset-select').addEventListener('change', (e) => applyPresetById(e.target.value));
  $('btn-preset-save').addEventListener('click', openPresetSave);
  $('btn-preset-delete').addEventListener('click', deletePreset);
  $('btn-preset-cancel').addEventListener('click', closePresetSave);
  $('btn-preset-ok').addEventListener('click', savePreset);
  $('preset-name').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      savePreset();
    }
  });
  $('preset-modal').addEventListener('click', (e) => {
    if (e.target.id === 'preset-modal') closePresetSave();
  });

  $('btn-watch-choose').addEventListener('click', chooseWatchDir);
  $('watch-toggle').addEventListener('change', toggleWatch);
  $('watch-preset').addEventListener('change', (e) => {
    state.watch.presetId = e.target.value;
    if (state.watch.enabled) toggleWatch();
  });

  $('target').addEventListener('change', (e) => {
    state.globalTarget = e.target.value;
    applyGlobalTarget();
  });

  $('outdir').addEventListener('input', (e) => {
    state.outputDir = e.target.value.trim();
    $('btn-reset-out').classList.toggle('hidden', state.outputDir === '');
  });

  $('conflict').addEventListener('change', (e) => {
    state.conflict = e.target.value;
  });

  $('formats-modal').addEventListener('click', (e) => {
    if (e.target.id === 'formats-modal') $('formats-modal').classList.add('hidden');
  });

  wireDragAndDrop();

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!$('update-modal').classList.contains('hidden')) dismissUpdate();
      else if (!$('shortcuts-modal').classList.contains('hidden')) closeShortcuts();
      else if (!$('preset-modal').classList.contains('hidden')) closePresetSave();
      else if (!$('picker-modal').classList.contains('hidden')) $('picker-modal').classList.add('hidden');
      else if (!$('formats-modal').classList.contains('hidden')) $('formats-modal').classList.add('hidden');
      else if (state.busy) cancelConversion();
    }
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      startConversion();
    }
    if (e.key === 'F1') {
      e.preventDefault();
      openShortcuts();
    }
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'F' || e.key === 'f')) {
      e.preventDefault();
      addFolderViaDialog();
    }
    // Moving a row without a mouse: the focused row moves one place.
    if ((e.ctrlKey || e.metaKey) && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      const focused = document.activeElement?.closest?.('.queue-item');
      if (focused) {
        e.preventDefault();
        moveItem(Number(focused.dataset.id), e.key === 'ArrowUp' ? -1 : 1);
      }
    }
  });

  window.omnicast.onMenu((action) => {
    if (action === 'add-files') addViaDialog();
    if (action === 'add-folder') addFolderViaDialog();
    if (action === 'choose-output') chooseOutputDir();
    if (action === 'start') startConversion();
    if (action === 'cancel') cancelConversion();
    if (action === 'formats') $('formats-modal').classList.remove('hidden');
    if (action === 'shortcuts') openShortcuts();
    if (action === 'update-source') openUpdateSourceEditor();
  });
}

function wireDragAndDrop() {
  const overlay = $('overlay');
  const pane = document.querySelector('.queue-pane');
  let depth = 0;

  window.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth += 1;
    overlay.classList.remove('hidden');
    pane.classList.add('dragover');
  });

  window.addEventListener('dragover', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });

  window.addEventListener('dragleave', (e) => {
    if (!hasFiles(e)) return;
    depth = Math.max(0, depth - 1);
    if (depth === 0) {
      overlay.classList.add('hidden');
      pane.classList.remove('dragover');
    }
  });

  window.addEventListener('drop', async (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    overlay.classList.add('hidden');
    pane.classList.remove('dragover');

    const paths = [];
    for (const file of e.dataTransfer.files) {
      const p = window.omnicast.pathForFile(file);
      if (p) paths.push(p);
    }
    await addPaths(paths);
  });
}

function hasFiles(e) {
  return e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
}

// ---------------------------------------------------------------------------
// adding files
// ---------------------------------------------------------------------------

async function addViaDialog() {
  const items = await window.omnicast.pickFiles();
  if (items && items.length) ingest(items);
}

async function addPaths(paths) {
  if (!paths.length) return;
  const items = await window.omnicast.addPaths(paths);
  ingest(items);
}

async function chooseOutputDir() {
  const dir = await window.omnicast.pickFolder(state.outputDir || state.info.downloadsDir);
  if (dir) setOutputDir(dir);
}

function setOutputDir(dir) {
  state.outputDir = dir || '';
  $('outdir').value = state.outputDir;
  $('btn-reset-out').classList.toggle('hidden', state.outputDir === '');
  updateStatus();
}

function resetOutputDir() {
  setOutputDir('');
}

/** One queue row from one inspected file. */
function itemFrom(raw) {
  return {
    id: state.seq++,
    kind: 'file',
    path: raw.path,
    name: raw.name || raw.path.split(/[\\/]/).pop(),
    dir: raw.dir || '',
    size: raw.size || 0,
    format: raw.format || null,
    formatLabel: raw.formatLabel || 'Unknown',
    category: raw.category || 'unknown',
    detectedBy: raw.detectedBy || 'unknown',
    targets: raw.targets || [],
    target: state.globalTarget || '',
    status: raw.error ? 'error' : 'ready',
    progress: 0,
    note: '',
    outputs: [],
    error: raw.error || null,
    plan: [],
    // Set for files that came from a folder, so the tree can be rebuilt.
    relDir: raw.relDir || '',
    root: raw.root || '',
  };
}

async function ingest(items) {
  let added = 0;
  let skipped = 0;
  let fromDisc = 0;
  const folders = [];

  for (const raw of items) {
    if (!raw || !raw.path) continue;
    // A dropped folder is expanded into its files instead of being queued as
    // one unreadable item.
    if (raw.isFolder) {
      folders.push(raw.path);
      continue;
    }
    if (raw.fromFolder) fromDisc += 1;
    if (state.items.some((i) => i.path === raw.path)) {
      skipped += 1;
      continue;
    }
    state.items.push(itemFrom(raw));
    added += 1;
  }

  if (fromDisc) {
    log('info', `Picked the main movie out of ${fromDisc} disc folder${fromDisc === 1 ? '' : 's'}.`);
  }

  if (added) {
    log('info', `Added ${added} file${added === 1 ? '' : 's'}${skipped ? `, ${skipped} already queued` : ''}.`);
  } else if (skipped) {
    log('info', `${skipped} file${skipped === 1 ? '' : 's'} already in the queue.`);
  }

  for (const dir of folders) await addFolder(dir);

  renderGlobalTargets();
  // Adopt the global target wherever it is reachable.
  applyGlobalTarget();
}

/**
 * Add a folder as a set of jobs.
 *
 * The folder is walked here, in the main process, because only it can read the
 * disk; each file arrives as an ordinary queue row with its place in the tree
 * kept, so "keep folders" is a decision made at convert time, not now.
 */
async function addFolder(dir) {
  if (!dir) return;
  const res = await window.omnicast.scanFolder({ dir, target: state.globalTarget, keepTree: state.keepTree }).catch(() => null);
  if (!res || res.error) {
    toast('Could not read that folder', res?.error || 'The folder could not be read.', 'bad');
    return;
  }
  const before = state.items.length;
  for (const file of res.files || []) {
    if (state.items.some((i) => i.path === file.path)) continue;
    state.items.push(itemFrom({ ...file, root: res.root }));
  }
  const added = state.items.length - before;

  if (res.truncated) {
    log('bad', 'That folder holds more than 5000 files; the rest were left out.');
  }
  if (!added) {
    toast('Nothing new in that folder', res.files?.length ? 'Those files are already in the queue.' : 'It holds no files this app can convert.', 'bad');
    // The reasons are still worth showing: an empty result is often one big
    // file format the app refuses.
    for (const s of (res.skipped || []).slice(0, 3)) log('bad', `${s.name}: ${s.reason}`);
    return;
  }

  log(
    'info',
    `Added ${added} file${added === 1 ? '' : 's'} from ${basename(res.root)}${
      res.skipped?.length ? `, ${res.skipped.length} left alone (${res.skipped[0].reason})` : ''
    }.`
  );
  for (const s of (res.skipped || []).slice(0, 5)) log('info', `${s.name}: ${s.reason}`);

  renderQueue();
  renderGlobalTargets();
  renderOptions();
  applyGlobalTarget();
  updateStatus();
}

async function addFolderViaDialog() {
  if (state.busy) return;
  const dir = await window.omnicast.pickInputFolder().catch(() => null);
  if (dir) await addFolder(dir);
}

/**
 * Quick action: set every queued video to pull its audio out as MP3.
 *
 * The target is only set where the file can really reach it, so a silent clip
 * is left alone instead of failing later.
 */
function pullAudio() {
  let n = 0;
  for (const item of state.items) {
    if (item.category === 'video' && item.targets.some((t) => t.ext === 'mp3')) {
      item.target = 'mp3';
      n += 1;
    }
  }
  if (!n) {
    toast('No video in the queue', 'Add a movie or a clip first.', 'bad');
    return;
  }
  state.options.allFrames = false;
  log('info', `Audio extraction set for ${n} video${n === 1 ? '' : 's'} (MP3).`);
  renderQueue();
  renderOptions();
}

/**
 * Quick action: write every frame of every video as a numbered image.
 *
 * A frame export is many files per video, so it writes into a folder named
 * after each clip rather than scattering thousands of files.
 */
function extractFrames() {
  let n = 0;
  for (const item of state.items) {
    if (item.category === 'video' && item.targets.some((t) => t.ext === 'png')) {
      item.target = 'png';
      n += 1;
    }
  }
  if (!n) {
    toast('No video in the queue', 'Add a movie or a clip first.', 'bad');
    return;
  }
  state.options.allFrames = true;
  log('info', `Every frame of ${n} video${n === 1 ? '' : 's'} will be written as a PNG sequence.`);
  renderQueue();
  renderOptions();
}

/**
 * Quick action: build one clip out of the pictures in the queue.
 *
 * The largest group of same-format images is used, in name order (numerically,
 * so frame 10 follows frame 9). Those files are taken out of the batch so the
 * new sequence is the only thing that converts.
 */
function combineImages() {
  if (state.busy) return;
  const images = state.items.filter((i) => i.kind !== 'sequence' && i.category === 'image' && i.format);

  const groups = new Map();
  for (const item of images) {
    if (!groups.has(item.format)) groups.set(item.format, []);
    groups.get(item.format).push(item);
  }

  let best = null;
  for (const [format, list] of groups) {
    if (!best || list.length > best.list.length) best = { format, list };
  }
  if (!best || best.list.length < 2) {
    // Mixed types cannot share one frame size or pixel format, so say which
    // ones would work instead of failing halfway through a clip.
    const kinds = [...groups.entries()].map(([format, list]) => `${list.length} × ${format.toUpperCase()}`).join(', ');
    toast('Need two pictures of the same type', `A clip is built from one image format. You have ${kinds}.`, 'bad');
    return;
  }

  const ordered = [...best.list].sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
  );
  const videoTargets = ordered[0].targets.filter((t) => t.cat === 'video');
  if (!videoTargets.length) {
    toast('No video target', 'These pictures cannot reach a video format.', 'bad');
    return;
  }

  const preferred = videoTargets.find((t) => t.ext === 'mp4') ? 'mp4' : videoTargets[0].ext;
  const item = {
    id: state.seq++,
    kind: 'sequence',
    sequence: ordered.map((i) => i.path),
    path: ordered[0].path,
    name: `${ordered.length} ${best.format.toUpperCase()} images`,
    dir: ordered[0].dir,
    size: ordered.reduce((total, i) => total + (i.size || 0), 0),
    format: best.format,
    formatLabel: `${best.format.toUpperCase()} sequence`,
    category: 'image',
    detectedBy: 'sequence',
    targets: videoTargets,
    target: preferred,
    status: 'ready',
    progress: 0,
    note: '',
    outputs: [],
    error: null,
    plan: [],
  };

  // Only the sequence converts; the stills would otherwise each become a
  // five-second clip of their own.
  for (const still of ordered) still.target = '';
  state.items.push(item);

  renderQueue();
  renderGlobalTargets();
  renderOptions();
  log('info', `Sequence ready: ${ordered.length} images → ${preferred.toUpperCase()} at ${state.options.frameRate} fps.`);
  toast('Sequence added', `${ordered.length} images will become one clip.`, 'ok');
}

/** Show the quick actions that apply to what is queued right now. */
function updateQuickActions() {
  const videos = state.items.filter((i) => i.kind !== 'sequence' && i.category === 'video' && i.format);
  const images = state.items.filter((i) => i.kind !== 'sequence' && i.category === 'image' && i.format);

  $('btn-pull-audio').classList.toggle('hidden', videos.length === 0 || state.busy);
  $('btn-frames').classList.toggle('hidden', videos.length === 0 || state.busy);
  // Shown for any two pictures: if they are different types the click explains
  // that, which is clearer than a button that never appears.
  $('btn-combine').classList.toggle('hidden', images.length < 2 || state.busy);
}

function clearQueue() {
  if (state.busy) return;
  state.items = [];
  renderQueue();
  renderGlobalTargets();
  renderOptions();
  $('progress-wrap').classList.add('hidden');
  updateStatus();
}

// ---------------------------------------------------------------------------
// settings, presets and the watch folder
// ---------------------------------------------------------------------------

/** Options a preset may carry; anything else belongs to the queue alone. */
const PRESET_KEYS = [
  'quality', 'maxWidth', 'maxHeight', 'resizeFit', 'audioBitrate', 'stripMetadata',
  'trimStart', 'trimEnd', 'videoQuality', 'audioMode', 'pageSize', 'margin', 'landscape',
  'dpi', 'clipSeconds', 'threshold', 'frameRate',
];

function presetOptions() {
  const out = {};
  for (const key of PRESET_KEYS) out[key] = state.options[key];
  return out;
}

/** Read what was saved last time: presets, how many files at once, the watch. */
async function loadSettings() {
  const bridge = window.omnicast;
  if (typeof bridge.settings !== 'function') {
    renderPresets();
    renderWatch();
    return;
  }
  try {
    const data = await bridge.settings();
    state.presets = data.presets || [];
    state.concurrency = Math.min(8, Math.max(1, Number(data.concurrency) || 2));
    $('concurrency').value = String(state.concurrency);
    if (data.watch) state.watch = { ...state.watch, ...data.watch };
    if (data.lastOutputDir && !state.outputDir) setOutputDir(data.lastOutputDir);
  } catch {
    /* defaults are fine */
  }
  renderPresets();
  renderWatch();

  bridge.onSettings?.((next) => {
    if (next?.presets) {
      state.presets = next.presets;
      renderPresets();
    }
  });
  unsubscribeWatch = bridge.onWatch?.((event) => handleWatchEvent(event)) || null;
  bridge.onSettingsProblem?.((message) => log('bad', message));
}

function renderPresets() {
  const select = $('preset-select');
  if (!state.presets.length) {
    select.innerHTML = '<option value="">No presets yet</option>';
    return;
  }
  const groups = new Map();
  for (const p of state.presets) {
    const key = p.builtin ? 'Built-in presets' : 'Your presets';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p);
  }
  let html = '<option value="">Choose a preset…</option>';
  for (const [label, list] of groups) {
    html += `<optgroup label="${esc(label)}">`;
    for (const p of list) html += `<option value="${esc(p.id)}">${esc(p.name)} → ${esc(p.target.toUpperCase())}</option>`;
    html += '</optgroup>';
  }
  select.innerHTML = html;
  if (state.activePreset && state.presets.some((p) => p.id === state.activePreset)) select.value = state.activePreset;
}

function applyPresetById(id) {
  const preset = state.presets.find((p) => p.id === id);
  if (!preset) {
    state.activePreset = '';
    $('btn-preset-delete').classList.add('hidden');
    return;
  }
  applyPreset(preset);
}

/**
 * Apply a preset to the whole queue.
 *
 * Every option it names is set once, then the target is applied only to files
 * that can really reach it. What it could not reach is reported, because a
 * preset that silently applies to half the queue is worse than none.
 */
function applyPreset(preset) {
  state.activePreset = preset.id;
  $('preset-select').value = preset.id;
  $('btn-preset-delete').classList.toggle('hidden', Boolean(preset.builtin));

  for (const [key, value] of Object.entries(preset.options || {})) {
    if (key in state.options) state.options[key] = value;
  }

  state.globalTarget = preset.target;
  if ($('target').querySelector(`option[value="${cssEsc(preset.target)}"]`)) $('target').value = preset.target;

  let applied = 0;
  let missed = 0;
  for (const item of state.items) {
    if (item.targets.some((t) => t.ext === preset.target)) {
      item.target = preset.target;
      applied += 1;
    } else if (item.kind === 'file') {
      missed += 1;
    }
  }

  renderQueue();
  renderOptions();
  updateGlobalHint();
  updateStatus();

  const label = preset.target.toUpperCase();
  log(
    applied ? 'info' : 'bad',
    `Preset "${preset.name}": ${applied} file${applied === 1 ? '' : 's'} set to ${label}${
      missed ? `, ${missed} cannot reach it and were left alone` : ''
    }.`
  );
  toast(
    `Preset: ${preset.name}`,
    applied ? `${applied} file${applied === 1 ? '' : 's'} → ${label}${missed ? ` · ${missed} left alone` : ''}` : `Nothing in the queue can become ${label}.`,
    applied ? 'ok' : 'bad'
  );
}

function openPresetSave() {
  const target = state.globalTarget || state.items.find((i) => i.target)?.target || '';
  if (!target) {
    toast('Choose a format first', 'A preset stores a format as well as its options.', 'bad');
    return;
  }
  $('preset-error').textContent = '';
  $('preset-what').textContent = `Saved with: ${target.toUpperCase()} and the options in the panel.`;
  $('preset-name').value = '';
  $('preset-modal').classList.remove('hidden');
  $('preset-name').focus();
}

function closePresetSave() {
  $('preset-modal').classList.add('hidden');
}

async function savePreset() {
  const name = $('preset-name').value.trim();
  if (!name) {
    $('preset-error').textContent = 'Give the preset a name.';
    return;
  }
  const target = state.globalTarget || state.items.find((i) => i.target)?.target || '';
  const res = await window.omnicast.presetSave({ name, target, options: presetOptions() }).catch(() => null);
  if (!res || !res.ok) {
    $('preset-error').textContent = res?.error || 'The preset could not be saved.';
    return;
  }
  state.presets = res.presets;
  state.activePreset = res.preset.id;
  renderPresets();
  closePresetSave();
  log('ok', `Preset "${res.preset.name}" saved (${res.preset.target.toUpperCase()}).`);
  toast('Preset saved', `${res.preset.name} is ready in the preset list.`, 'ok');
}

async function deletePreset() {
  if (!state.activePreset) return;
  const preset = state.presets.find((p) => p.id === state.activePreset);
  if (!preset || preset.builtin) return;
  const res = await window.omnicast.presetDelete(state.activePreset).catch(() => null);
  if (!res || !res.ok) return;
  state.presets = res.presets;
  state.activePreset = '';
  renderPresets();
  $('btn-preset-delete').classList.add('hidden');
  log('info', `Preset "${preset.name}" deleted.`);
}

// --- watch folder ---------------------------------------------------------

function renderWatch() {
  const select = $('watch-preset');
  if (state.presets.length) {
    select.innerHTML = state.presets.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
    if (!state.watch.presetId || !state.presets.some((p) => p.id === state.watch.presetId)) {
      state.watch.presetId = state.presets[0].id;
    }
    select.value = state.watch.presetId;
  } else {
    select.innerHTML = '<option value="">No presets</option>';
  }

  $('watch-toggle').checked = Boolean(state.watch.enabled);
  $('watch-dir').textContent = state.watch.dir || 'No folder chosen.';
  $('watch-dir').title = state.watch.dir || '';
  $('watch-dir').classList.toggle('empty', !state.watch.dir);

  const preset = state.presets.find((p) => p.id === state.watch.presetId);
  const handled = Number(state.watch.handled) || 0;
  if (!state.watch.enabled) {
    $('watch-count').textContent = handled ? `Off. ${handled} file${handled === 1 ? '' : 's'} handled so far.` : 'Off. Nothing is being watched.';
  } else if (!state.watch.watching) {
    $('watch-count').textContent = 'Starting…';
  } else {
    $('watch-count').textContent = `Watching. ${handled} file${handled === 1 ? '' : 's'} handled${preset ? ` as ${preset.target.toUpperCase()}` : ''}.`;
  }
}

async function chooseWatchDir() {
  const dir = await window.omnicast.pickInputFolder().catch(() => null);
  if (!dir) return;
  state.watch.dir = dir;
  renderWatch();
  // Switching the folder implies switching the watch on: the user asked for
  // this folder, not for a folder to sit idle.
  if (!state.watch.enabled) {
    $('watch-toggle').checked = true;
    await toggleWatch();
  } else {
    await toggleWatch();
  }
}

async function toggleWatch() {
  const on = $('watch-toggle').checked;
  if (!on) {
    const res = await window.omnicast.watchStop().catch(() => null);
    state.watch = { ...state.watch, ...(res?.status || {}), enabled: false, watching: false };
    renderWatch();
    log('info', `Watch folder off${handledText()} .`.replace(' .', '.'));
    return;
  }

  if (!state.watch.dir) {
    $('watch-toggle').checked = false;
    toast('Choose a folder first', 'Watching needs a folder to watch.', 'bad');
    return;
  }

  const res = await window.omnicast.watchStart({ dir: state.watch.dir, presetId: state.watch.presetId }).catch(() => null);
  if (!res || !res.ok) {
    $('watch-toggle').checked = false;
    state.watch.enabled = false;
    renderWatch();
    toast('The watch folder did not start', res?.error || 'The folder could not be watched.', 'bad');
    return;
  }
  state.watch = { ...state.watch, ...res.status, enabled: true };
  renderWatch();
  const preset = state.presets.find((p) => p.id === state.watch.presetId);
  log('ok', `Watching ${state.watch.dir}${preset ? ` — new files become ${preset.target.toUpperCase()} (${preset.name})` : ''}.`);
}

function handledText() {
  const n = Number(state.watch.handled) || 0;
  return n ? ` — ${n} file${n === 1 ? '' : 's'} handled` : '';
}

function handleWatchEvent(event) {
  if (!event) return;
  if (event.status) {
    state.watch = { ...state.watch, ...event.status };
    renderWatch();
  }
  if (event.type === 'watch-start') log('info', `Watch folder: converting ${event.name}…`);
  if (event.type === 'watch-done') {
    log('ok', `Watch folder: ${event.name} → ${basename(event.output || '')}`);
    toast('Watch folder', `${event.name} converted.`, 'ok');
  }
  if (event.type === 'watch-failed') {
    log('bad', `Watch folder: ${event.name}: ${event.error}`);
    toast('Watch folder', `${event.name} failed: ${short(event.error, 90)}`, 'bad');
  }
  if (event.type === 'watch-skipped') log('info', `Watch folder: ${event.name} left alone — ${event.error}`);
  if (event.type === 'watch-error') {
    log('bad', `Watch folder stopped: ${event.error}`);
    state.watch.enabled = false;
    state.watch.watching = false;
    $('watch-toggle').checked = false;
    renderWatch();
  }
}

// --- shortcuts sheet ------------------------------------------------------

function openShortcuts() {
  $('shortcuts-modal').classList.remove('hidden');
}

function closeShortcuts() {
  $('shortcuts-modal').classList.add('hidden');
}

// ---------------------------------------------------------------------------
// target selection
// ---------------------------------------------------------------------------

/**
 * Every target reachable from at least one queued file.
 *
 * The global selector deliberately offers the union rather than the
 * intersection: a queue of six different kinds of file almost never shares a
 * single reachable format, and "convert everything you can to JPG" is the more
 * useful instruction anyway. Files that cannot reach the target are reported
 * and left alone.
 */
function unionTargets() {
  const map = new Map();
  for (const item of state.items) {
    for (const t of item.targets) if (!map.has(t.ext)) map.set(t.ext, t);
  }
  return map;
}

function reachCount(ext) {
  return state.items.filter((i) => i.targets.some((t) => t.ext === ext)).length;
}

function renderGlobalTargets() {
  const select = $('target');
  const previous = state.globalTarget;
  const hasItems = state.items.length > 0;
  const source = hasItems ? [...unionTargets().values()] : state.info.formats;

  const groups = new Map();
  for (const t of source) {
    if (!groups.has(t.cat)) groups.set(t.cat, []);
    groups.get(t.cat).push(t);
  }

  let html = '<option value="">Choose a format…</option>';
  for (const [cat, list] of [...groups.entries()].sort(byCategoryOrder)) {
    const sorted = [...list].sort((a, b) => a.label.localeCompare(b.label));
    html += `<optgroup label="${esc(CATEGORY_LABELS[cat] || cat)}">`;
    for (const t of sorted) {
      html += `<option value="${t.ext}">${esc(t.label)} (.${t.ext})</option>`;
    }
    html += '</optgroup>';
  }

  select.innerHTML = html;
  if (previous && select.querySelector(`option[value="${cssEsc(previous)}"]`)) {
    select.value = previous;
  } else if (previous) {
    state.globalTarget = '';
  }

  updateGlobalHint();
}

function updateGlobalHint() {
  const hint = $('common-hint');
  if (!state.items.length) {
    hint.textContent = '';
    return;
  }
  if (!state.globalTarget) {
    hint.textContent = `${unionTargets().size} formats available across ${state.items.length} files`;
    return;
  }
  const n = reachCount(state.globalTarget);
  const label = state.globalTarget.toUpperCase();
  hint.textContent =
    n === state.items.length
      ? `all ${n} files can become ${label}`
      : `${n} of ${state.items.length} files can become ${label}`;
}

/** Push the currently chosen global format onto every file that can reach it. */
function applyGlobalTarget() {
  if (state.globalTarget) {
    let applied = 0;
    let unreachable = 0;
    for (const item of state.items) {
      if (item.targets.some((t) => t.ext === state.globalTarget)) {
        item.target = state.globalTarget;
        applied += 1;
      } else {
        unreachable += 1;
      }
    }
    log(
      applied ? 'info' : 'bad',
      `Target .${state.globalTarget}: ${applied} file${applied === 1 ? '' : 's'} set${
        unreachable ? `, ${unreachable} cannot reach it and were left alone` : ''
      }.`
    );
  }
  renderQueue();
  renderOptions();
  updateGlobalHint();
}

function optionsHtmlFor(item) {
  if (!item.format) return `<option value="">Unrecognised format</option>`;
  if (!item.targets.length) return `<option value="">No conversions available</option>`;

  const groups = new Map();
  for (const t of item.targets) {
    if (!groups.has(t.cat)) groups.set(t.cat, []);
    groups.get(t.cat).push(t);
  }

  let html = '<option value="">— no change —</option>';
  for (const [cat, list] of [...groups.entries()].sort(byCategoryOrder)) {
    html += `<optgroup label="${esc(CATEGORY_LABELS[cat] || cat)}">`;
    for (const t of [...list].sort((a, b) => a.label.localeCompare(b.label))) {
      html += `<option value="${t.ext}">${esc(t.label)} (.${t.ext})</option>`;
    }
    html += '</optgroup>';
  }
  return html;
}

function byCategoryOrder(a, b) {
  const order = ['image', 'audio', 'video', 'doc', 'data', 'archive', 'text'];
  const rank = (x) => {
    const i = order.indexOf(x[0]);
    return i === -1 ? order.length : i;
  };
  return rank(a) - rank(b);
}

// ---------------------------------------------------------------------------
// queue rendering
// ---------------------------------------------------------------------------

function renderQueue() {
  const list = $('queue-list');
  const has = state.items.length > 0;

  $('queue-wrap').classList.toggle('hidden', !has);
  $('dropzone').classList.toggle('hidden', has);

  $('queue-count').textContent = `${state.items.length} file${state.items.length === 1 ? '' : 's'}`;
  renderQueueSummary();
  updateQuickActions();

  if (!has) {
    list.innerHTML = '';
    updateStatus();
    return;
  }

  const fragment = document.createDocumentFragment();
  for (const item of state.items) {
    const li = document.createElement('li');
    // The category class drives both the row's colour spine and its badge, from
    // one `--cat` custom property in the stylesheet.
    li.className = [
      'queue-item',
      `cat-${item.category || 'unknown'}`,
      item.status === 'busy' ? 'busy' : '',
      item.status === 'done' ? 'done' : '',
      item.status === 'error' ? 'error' : '',
      item.status === 'skipped' ? 'skipped' : '',
    ]
      .filter(Boolean)
      .join(' ');
    li.dataset.id = String(item.id);
    li.tabIndex = 0;
    li.draggable = !state.busy;

    const handle = document.createElement('div');
    handle.className = 'drag-handle';
    // A plain glyph, because the braille dots that usually mean "grab" are not
    // in every Windows font and show up as an empty box.
    handle.textContent = '≡';
    handle.title = 'Drag to reorder, or focus the row and press Ctrl+↑ / Ctrl+↓';

    li.addEventListener('dragstart', (e) => {
      state.dragId = item.id;
      li.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      // Firefox needs data set for a drag to start at all.
      e.dataTransfer.setData('text/plain', String(item.id));
    });
    li.addEventListener('dragend', () => {
      state.dragId = null;
      state.dragOverId = null;
      for (const el of list.querySelectorAll('.queue-item')) el.classList.remove('dragging', 'drag-over');
    });
    li.addEventListener('dragover', (e) => {
      if (state.dragId === null || state.dragId === item.id) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      if (state.dragOverId !== item.id) {
        state.dragOverId = item.id;
        for (const el of list.querySelectorAll('.queue-item')) el.classList.remove('drag-over');
        li.classList.add('drag-over');
      }
    });
    li.addEventListener('drop', (e) => {
      if (state.dragId === null) return;
      e.preventDefault();
      e.stopPropagation();
      moveItemTo(state.dragId, item.id);
    });

    const badge = document.createElement('div');
    badge.className = `file-badge cat-${item.category || 'unknown'}`;
    // Four characters is what fits the tile; longer keys are shortened to their
    // leading initials (mappack -> MAP) rather than trailing off mid-word.
    const badgeKey = item.kind === 'sequence'
      ? 'SEQ'
      : String(item.format || item.name.split('.').pop() || '?');
    badge.textContent = badgeKey.length > 4 ? badgeKey.slice(0, 3) : badgeKey;

    const main = document.createElement('div');
    main.className = 'file-main';
    const chain = item.plan && item.plan.length ? `${item.plan.map((s) => s.engine).join(' → ')}` : '';
    main.innerHTML = `
      <div class="file-name" title="${esc(item.path)}">${esc(item.name)}</div>
      <div class="file-meta">
        <span class="tag">${esc(item.formatLabel)}</span>
        <span>${item.kind === 'sequence' ? `${esc(String(item.sequence.length))} frames · ${humanSize(item.size)}` : humanSize(item.size)}</span>
        <span class="chain">${chain ? `via ${esc(chain)}` : ''}</span>
      </div>`;

    const arrow = document.createElement('div');
    arrow.className = 'arrow';
    arrow.textContent = '→';

    const targetWrap = document.createElement('div');
    targetWrap.className = 'item-target';
    const select = document.createElement('select');
    select.className = 'select target-select';
    select.innerHTML = optionsHtmlFor(item);
    select.value = item.target || '';
    select.disabled = state.busy || !item.targets.length;
    select.addEventListener('change', () => {
      item.target = select.value;
      renderGlobalTargets();
      renderOptions();
      updateStatus();
    });
    targetWrap.appendChild(select);

    const status = document.createElement('div');
    status.className = 'item-status';
    status.innerHTML = statusHtml(item);

    const actions = buildActions(item);

    li.append(handle, badge, main, arrow, targetWrap, status, actions);
    fragment.appendChild(li);
  }

  list.innerHTML = '';
  list.appendChild(fragment);
  updateStatus();
}

function renderQueueSummary() {
  const el = $('queue-summary');
  if (!state.items.length) {
    el.innerHTML = '';
    return;
  }
  const count = (fn) => state.items.filter(fn).length;
  const ready = count((i) => i.target && i.status === 'ready');
  const busy = count((i) => i.status === 'busy');
  const done = count((i) => i.status === 'done');
  const failed = count((i) => i.status === 'error');
  const skipped = count((i) => i.status === 'skipped');
  const parts = [];
  if (ready) parts.push(`<span class="sum ready">${ready} ready</span>`);
  if (busy) parts.push(`<span class="sum busy">${busy} converting</span>`);
  if (done) parts.push(`<span class="sum ok">${done} done</span>`);
  if (skipped) parts.push(`<span class="sum skip">${skipped} skipped</span>`);
  if (failed) parts.push(`<span class="sum bad">${failed} failed</span>`);
  el.innerHTML = parts.join('');
}

function statusHtml(item) {
  if (item.status === 'error') return `<span class="bad">${esc(short(item.error))}</span>`;
  if (item.status === 'done') {
    const count = item.outputs.length;
    // The result the file actually became, not just a green word: a batch of
    // twelve is only useful if you can see where each one went.
    const label = !item.outputs.length
      ? 'Done'
      : count > 1
        ? `${count} files`
        : basename(item.outputs[0]);
    return `<span class="ok">Done</span><div class="mini-bar"><i style="width:100%"></i></div>` +
      `<div class="hint result" title="${esc(item.outputs.join('\n'))}">${esc(label)}</div>`;
  }
  if (item.status === 'skipped') return `<span class="ok">Skipped</span><div class="hint">${esc(short(item.error || 'already converted', 40))}</div>`;
  if (item.status === 'busy') {
    const pct = Math.round(item.progress * 100);
    return `<span class="pct">${pct}%</span><div class="mini-bar"><i style="width:${pct}%"></i></div>` +
      `<div class="hint speed">${esc(speedText(item))}</div>`;
  }
  if (!item.targets.length) return '<span class="bad">Unsupported</span>';
  if (!item.target) return '<span>—</span>';
  const t = item.targets.find((x) => x.ext === item.target);
  return `<span>${t && t.steps > 1 ? `${t.steps} steps` : 'Ready'}</span>`;
}

function iconButton(glyph, title, onClick) {
  const b = document.createElement('button');
  b.className = 'icon-btn';
  b.textContent = glyph;
  b.title = title;
  b.addEventListener('click', onClick);
  return b;
}

/** The buttons on a row: open, reveal, retry, remove. */
function buildActions(item) {
  const actions = document.createElement('div');
  actions.className = 'item-actions';
  actions.appendChild(
    iconButton('✕', 'Remove from queue', () => {
      state.items = state.items.filter((i) => i.id !== item.id);
      renderQueue();
      renderGlobalTargets();
      renderOptions();
    })
  );
  // A failed file can be tried again on its own, without redoing the batch.
  if (item.status === 'error' && item.target && !state.busy) {
    actions.insertBefore(iconButton('↻', 'Retry this file', () => retryItem(item)), actions.firstChild);
  }
  if (item.status === 'done' && item.outputs.length) {
    actions.insertBefore(iconButton('↗', 'Open the converted file', () => window.omnicast.openPath(item.outputs[0])), actions.firstChild);
    actions.insertBefore(iconButton('◎', 'Show in folder', () => window.omnicast.reveal(item.outputs[0])), actions.firstChild);
  }
  return actions;
}

/** "1.4× realtime · 12s left", or the byte rate when the engine has no speed. */
function speedText(item) {
  const bits = [];
  if (item.note) bits.push(short(item.note, 20));
  if (item.retrying) bits.push('retrying');
  if (item.speed) bits.push(`${Number(item.speed).toFixed(2)}× realtime`);
  else if (item.bytesPerSecond) bits.push(`${humanSize(item.bytesPerSecond)}/s`);
  if (item.etaMs > 0) bits.push(`${formatEta(item.etaMs)} left`);
  return bits.join(' · ') || 'Working…';
}

function formatEta(ms) {
  const total = Math.max(1, Math.round(ms / 1000));
  if (total < 60) return `${total}s`;
  const m = Math.floor(total / 60);
  return `${m}m ${total % 60}s`;
}

/** Move one row by a number of places (keyboard reordering). */
function moveItem(id, delta) {
  const from = state.items.findIndex((i) => i.id === id);
  if (from === -1) return;
  const to = Math.min(state.items.length - 1, Math.max(0, from + delta));
  if (to === from) return;
  const [item] = state.items.splice(from, 1);
  state.items.splice(to, 0, item);
  renderQueue();
  const el = document.querySelector(`.queue-item[data-id="${id}"]`);
  el?.focus({ preventScroll: true });
  el?.scrollIntoView({ block: 'nearest' });
}

/** Put the dragged row where it was dropped. */
function moveItemTo(fromId, toId) {
  const from = state.items.findIndex((i) => i.id === fromId);
  const to = state.items.findIndex((i) => i.id === toId);
  state.dragId = null;
  state.dragOverId = null;
  if (from === -1 || to === -1 || from === to) return;
  const [item] = state.items.splice(from, 1);
  state.items.splice(to, 0, item);
  renderQueue();
  document.querySelector(`.queue-item[data-id="${fromId}"]`)?.focus({ preventScroll: true });
}

// ---------------------------------------------------------------------------
// options
// ---------------------------------------------------------------------------

function renderOptions() {
  const container = $('options');
  const chosen = state.items.filter((i) => i.target);
  const targets = new Set(chosen.map((i) => i.target));

  // Derive the categories from the live catalog so new formats are picked up
  // automatically instead of needing a second hard-coded list here.
  const catOf = (cat) => new Set(state.info.formats.filter((f) => f.cat === cat).map((f) => f.ext));
  const imageTargets = catOf('image');
  const videoTargets = catOf('video');
  const QUALITY_TARGETS = new Set(['jpg', 'webp', 'avif', 'tiff']);
  const RESIZE_TARGETS = new Set(['png', 'jpg', 'webp', 'avif', 'gif', 'tiff']);

  const audioTargets = catOf('audio');
  const wantQuality = [...targets].some((t) => QUALITY_TARGETS.has(t));
  const wantResize =
    [...targets].some((t) => RESIZE_TARGETS.has(t)) ||
    (chosen.some((i) => i.category === 'video') && [...targets].some((t) => videoTargets.has(t)));
  // Trimming is a change to the media itself, so it appears for anything that
  // is going to be re-encoded into audio or video.
  const wantTrim =
    chosen.some((i) => i.category === 'video' || i.category === 'audio') &&
    [...targets].some((t) => videoTargets.has(t) || audioTargets.has(t));
  const wantBitrate = [...targets].some((t) => audioTargets.has(t)) || (wantTrim && chosen.some((i) => i.category === 'audio'));
  const wantStrip = [...targets].some((t) => videoTargets.has(t) || audioTargets.has(t));
  const wantPdf = targets.has('pdf');
  const wantPdfSource = chosen.some((i) => i.format === 'pdf') && [...targets].some((t) => imageTargets.has(t));
  const wantClip = chosen.some((i) => i.category === 'image') && [...targets].some((t) => videoTargets.has(t));
  const wantTrace = targets.has('svg');
  const wantVideoOptions = chosen.some((i) => i.category === 'video') && [...targets].some((t) => videoTargets.has(t));
  // Writing every frame is a different job from grabbing one still, so it is a
  // choice rather than another format in the list.
  const wantFrames = chosen.some((i) => i.category === 'video') && [...targets].some((t) => imageTargets.has(t));
  const wantSequence = chosen.some((i) => i.kind === 'sequence') && [...targets].some((t) => videoTargets.has(t));
  // Reading a map pack can either index it or unpack it; the choice is the
  // user's, because unpacking writes a folder full of files next to the index.
  const wantUnpack = chosen.some((i) => i.format === 'mappack');

  const rows = [];

  if (wantTrim) {
    rows.push(
      `<div class="opt-row">
        <div class="opt-label"><span>Trim (seconds)</span></div>
        <div class="pair-row">
          <input class="input" type="number" min="0" step="0.1" data-opt="trimStart" placeholder="start" value="${esc(state.options.trimStart)}" title="Start at this second" />
          <span class="pair-sep">to</span>
          <input class="input" type="number" min="0" step="0.1" data-opt="trimEnd" placeholder="end" value="${esc(state.options.trimEnd)}" title="Stop at this second" />
        </div>
        <div class="hint">Blank means the start or the end of the file.</div>
      </div>`
    );
  }
  if (wantQuality) {
    rows.push(rangeRow('quality', 'Image quality', 'Higher means larger files.', 50, 100, 1, state.options.quality));
  }
  if (wantResize) {
    rows.push(
      `<div class="opt-row">
        <div class="opt-label"><span>Resize (px)</span></div>
        <div class="pair-row">
          <input class="input" type="number" min="16" data-opt="maxWidth" placeholder="width" value="${esc(state.options.maxWidth)}" title="Target width" />
          <span class="pair-sep">×</span>
          <input class="input" type="number" min="16" data-opt="maxHeight" placeholder="height" value="${esc(state.options.maxHeight)}" title="Target height" />
        </div>
        <div class="hint">Leave blank to keep the original size.</div>
      </div>`
    );
    rows.push(
      selectRow('resizeFit', 'When the shapes differ', [
        ['inside', 'Fit inside — never enlarge'],
        ['contain', 'Fit inside, padded to the box'],
        ['cover', 'Fill the box, crop the edges'],
        ['stretch', 'Stretch to the exact size'],
        ['outside', 'Cover the box, keep the edges'],
      ])
    );
  }
  if (wantBitrate) {
    rows.push(
      selectRow('audioBitrate', 'Audio bitrate', [
        ['auto', 'Automatic'],
        ['64k', '64 kbit/s'],
        ['96k', '96 kbit/s'],
        ['128k', '128 kbit/s'],
        ['160k', '160 kbit/s'],
        ['192k', '192 kbit/s'],
        ['256k', '256 kbit/s'],
        ['320k', '320 kbit/s'],
      ])
    );
  }
  if (wantStrip) {
    rows.push(checkRow('stripMetadata', 'Remove metadata (title, author, GPS, chapters)'));
  }
  if (wantPdf) {
    rows.push(selectRow('pageSize', 'PDF page size', [
      ['fit', 'Fit the content'],
      ['a4', 'A4'],
      ['a3', 'A3'],
      ['letter', 'Letter'],
      ['legal', 'Legal'],
    ]));
    rows.push(rangeRow('margin', 'PDF margin (mm)', 'Padding around the page content.', 0, 60, 1, state.options.margin));
    rows.push(checkRow('landscape', 'Landscape orientation'));
  }
  if (wantPdfSource) {
    rows.push(rangeRow('dpi', 'Render resolution (DPI)', 'Higher is sharper and slower.', 72, 400, 1, state.options.dpi));
  }
  if (wantClip) {
    rows.push(rangeRow('clipSeconds', 'Still-image clip length (s)', 'How long a single image becomes in video.', 1, 60, 1, state.options.clipSeconds));
  }
  if (wantTrace) {
    rows.push(rangeRow('threshold', 'Trace threshold', 'Darkness cut-off when vectorising.', 40, 240, 1, state.options.threshold));
  }
  if (wantFrames) {
    rows.push(checkRow('allFrames', 'Every frame, as a numbered image sequence'));
    rows.push('<div class="hint">Each video becomes its own folder of frames. Up to 6,000 frames per file.</div>');
  }
  if (wantSequence) {
    rows.push(rangeRow('frameRate', 'Frame rate (fps)', 'How fast the image sequence plays.', 1, 60, 1, state.options.frameRate));
  }
  if (wantVideoOptions) {
    rows.push(selectRow('videoQuality', 'Encode speed', [
      ['fast', 'Fast — quickest, slightly larger file'],
      ['balanced', 'Balanced'],
      ['best', 'Best quality — slowest'],
    ]));
    rows.push(selectRow('audioMode', 'Audio channels', [
      ['surround', 'Keep surround (5.1 / 7.1)'],
      ['stereo', 'Downmix to stereo'],
    ]));
  }
  if (wantUnpack) {
    rows.push(checkRow('unpack', 'Also extract the files inside each pack'));
    rows.push(`<div class="hint">The index is always written. Extracting adds the packed files beside it, in a folder named after the pack.</div>`);
  }

  if (!rows.length) {
    container.innerHTML = `<div class="opt-empty">${
      chosen.length
        ? 'These conversions need no tuning.'
        : 'Pick a target format and the relevant options appear here.'
    }</div>`;
    $('options-scope').textContent = chosen.length ? `${chosen.length} selected` : '';
    return;
  }

  container.innerHTML = rows.join('');
  $('options-scope').textContent = `${chosen.length} selected`;

  for (const el of container.querySelectorAll('[data-opt]')) {
    const key = el.dataset.opt;
    const apply = () => {
      if (el.type === 'checkbox') state.options[key] = el.checked;
      else if (el.type === 'range') {
        state.options[key] = Number(el.value);
        const out = el.parentElement.querySelector('.val');
        if (out) out.textContent = el.value;
      } else state.options[key] = el.value;
    };
    el.addEventListener('input', apply);
    el.addEventListener('change', apply);
    apply();
  }
}

function rangeRow(key, label, help, min, max, step, value) {
  return `
    <div class="opt-row">
      <div class="opt-label"><span>${esc(label)}</span><span class="val">${value}</span></div>
      <input type="range" data-opt="${key}" min="${min}" max="${max}" step="${step}" value="${value}" />
      <div class="hint">${esc(help)}</div>
    </div>`;
}

function textRow(key, label, help) {
  return `
    <div class="opt-row">
      <div class="opt-label"><span>${esc(label)}</span></div>
      <input class="input" type="number" min="16" data-opt="${key}" value="${esc(state.options[key])}" placeholder="original" />
      <div class="hint">${esc(help)}</div>
    </div>`;
}

function selectRow(key, label, choices) {
  const opts = choices
    .map(([v, l]) => `<option value="${v}" ${state.options[key] === v ? 'selected' : ''}>${esc(l)}</option>`)
    .join('');
  return `
    <div class="opt-row">
      <div class="opt-label"><span>${esc(label)}</span></div>
      <select class="select" data-opt="${key}">${opts}</select>
    </div>`;
}

function checkRow(key, label) {
  return `
    <label class="checkbox">
      <input type="checkbox" data-opt="${key}" ${state.options[key] ? 'checked' : ''} />
      ${esc(label)}
    </label>`;
}

// ---------------------------------------------------------------------------
// conversion
// ---------------------------------------------------------------------------

async function startConversion() {
  if (state.busy) return;

  const pending = state.items.filter((i) => i.target && i.targets.some((t) => t.ext === i.target));
  if (!pending.length) {
    toast('Nothing to convert', 'Add files and choose a target format first.', 'bad');
    return;
  }

  await runItems(pending);
}

/** Where one file's result goes, honouring the folder tree. */
function outputDirForItem(item) {
  if (item.kind === 'file' && item.root && state.keepTree && item.relDir) {
    const base = state.outputDir || item.root;
    return `${String(base).replace(/[\\/]+$/, '')}/${String(item.relDir).replace(/\\/g, '/')}`;
  }
  return state.outputDir || undefined;
}

/** Options that describe the job itself, rather than the preset. */
function optionsForJob() {
  return {
    quality: Number(state.options.quality),
    videoQuality: state.options.videoQuality,
    audioMode: state.options.audioMode,
    audioBitrate: state.options.audioBitrate,
    maxWidth: state.options.maxWidth ? Number(state.options.maxWidth) : undefined,
    maxHeight: state.options.maxHeight ? Number(state.options.maxHeight) : undefined,
    resizeFit: state.options.resizeFit,
    stripMetadata: Boolean(state.options.stripMetadata),
    trimStart: state.options.trimStart === '' ? undefined : Number(state.options.trimStart),
    trimEnd: state.options.trimEnd === '' ? undefined : Number(state.options.trimEnd),
    pageSize: state.options.pageSize,
    margin: Number(state.options.margin),
    landscape: Boolean(state.options.landscape),
    dpi: Number(state.options.dpi),
    imageClipSeconds: Number(state.options.clipSeconds),
    threshold: Number(state.options.threshold),
    unpack: Boolean(state.options.unpack),
    allFrames: Boolean(state.options.allFrames),
    frameRate: Number(state.options.frameRate) || 25,
    maxFrames: 6000,
  };
}

/**
 * Run a set of queue rows.
 *
 * The main process owns the worker pool, so several files really do convert at
 * once; this side only keeps each row in step, from the per-job events.
 */
async function runItems(pending, opts = {}) {
  for (const item of pending) {
    if (item.status === 'done' && !opts.includeDone) {
      /* a retry of a finished file is allowed, a batch is not */
    }
    item.status = 'busy';
    item.progress = 0;
    item.note = '';
    item.speed = null;
    item.etaMs = null;
    item.bytesPerSecond = null;
    item.retrying = false;
    item.resultSeen = false;
    item.error = null;
    item.outputs = [];
    item.plan = [];
  }

  state.busy = true;
  setBusyUI(true);
  renderQueue();
  $('batch-summary').classList.add('hidden');

  $('progress-wrap').classList.remove('hidden');
  setProgress(0, 'Starting…', `${pending.length} file${pending.length === 1 ? '' : 's'}`);

  const byId = new Map(pending.map((i) => [i.id, i]));

  const repaintTotal = () => {
    const done = pending.filter((i) => i.status === 'done' || i.status === 'error' || i.status === 'skipped').length;
    const partial = pending.reduce(
      (sum, i) => sum + (i.status === 'done' || i.status === 'skipped' ? 1 : i.status === 'busy' ? i.progress : 0),
      0
    );
    const fraction = pending.length ? partial / pending.length : 0;
    const left = pending.filter((i) => i.status === 'busy').length;
    setProgress(
      fraction,
      `${Math.round(fraction * 100)}% — ${done} of ${pending.length} files finished`,
      left > 1 ? `${left} converting at once` : left === 1 ? '1 converting' : ''
    );
  };

  unsubscribeProgress = window.omnicast.onProgress(({ id, progress, note, info }) => {
    const item = byId.get(id);
    if (!item) return;
    item.progress = Math.max(0, Math.min(1, Number(progress) || 0));
    if (note) item.note = note;
    if (info) {
      item.speed = info.speed || null;
      item.etaMs = info.etaMs ?? null;
      item.bytesPerSecond = info.bytesPerSecond || null;
      item.retrying = Boolean(info.retrying);
    }
    updateItemProgress(item);
    repaintTotal();
  });

  unsubscribeItem = window.omnicast.onItem((res) => {
    const item = byId.get(res.id);
    if (!item) return;
    applyResult(item, res);
    patchItemRow(item);
    renderQueueSummary();
    repaintTotal();
  });

  const payload = {
    jobs: pending.map((item) => ({
      id: item.id,
      inputPath: item.path,
      inputPaths: item.kind === 'sequence' ? item.sequence : undefined,
      targetFormat: item.target,
      outputDir: outputDirForItem(item),
      conflictPolicy: state.conflict,
      skipExisting: state.skipExisting && item.kind === 'file' && Boolean(item.root || state.skipExisting),
      size: item.size,
      options: optionsForJob(item),
    })),
    concurrency: state.concurrency,
    failureLogDir: state.outputDir || pending.find((i) => i.root)?.root || '',
  };

  const started = Date.now();
  let response;
  try {
    response = await window.omnicast.start(payload);
  } catch (err) {
    response = { ok: false, error: err.message, results: [], summary: null };
  }

  unsubscribeProgress?.();
  unsubscribeProgress = null;
  unsubscribeItem?.();
  unsubscribeItem = null;

  // The answer is authoritative. An event can still be in flight when the
  // invoke resolves, and a row must never be left saying "converting".
  for (const res of response.results || []) {
    const item = byId.get(res.job?.id ?? res.id);
    if (item) applyResult(item, res);
  }
  for (const item of pending) {
    if (item.status === 'busy') {
      item.status = response.ok === false ? 'error' : 'ready';
      item.error = item.error || response.error || null;
      item.progress = response.ok === false ? 0 : 0;
    }
  }

  state.busy = false;
  setBusyUI(false);
  renderQueue();
  renderOptions();

  const summary = response.summary || null;
  const seconds = ((Date.now() - started) / 1000).toFixed(1);

  if (!summary && response.error) {
    log('bad', response.error);
    toast('Conversion failed', response.error, 'bad');
  }

  if (summary && !opts.single) showSummary(summary, response.failureLog);

  if (summary && summary.done) {
    toast(
      `${summary.done} file${summary.done === 1 ? '' : 's'} converted`,
      `${summary.failed ? `${summary.failed} failed · ` : ''}${
        summary.skipped ? `${summary.skipped} skipped · ` : ''
      }finished in ${seconds}s`,
      summary.failed ? 'bad' : 'ok'
    );
    log(
      'info',
      `Batch complete: ${summary.done} converted, ${summary.skipped || 0} skipped, ${summary.failed} failed, ${summary.cancelled || 0} cancelled, ${seconds}s.`
    );
  } else if (summary && summary.failed) {
    toast('Nothing converted', 'Every file failed. See the activity log and the failure report.', 'bad');
  } else if (summary && summary.skipped && !summary.cancelled) {
    toast('Everything was skipped', `${summary.skipped} file${summary.skipped === 1 ? ' was' : 's were'} already converted.`, 'ok');
  }

  setProgress(1, '', '');
  setTimeout(() => $('progress-wrap').classList.add('hidden'), 1200);
  updateStatus();
}

/**
 * Put one finished job's outcome on its row, and say so in the log exactly once.
 *
 * Both the live event and the final answer go through here, so a duplicated
 * report cannot double the log or flip a finished row back to busy.
 */
function applyResult(item, res) {
  if (item.resultSeen) return;
  item.resultSeen = true;

  if (res.ok) {
    item.status = 'done';
    item.progress = 1;
    item.outputs = res.outputs || [];
    item.plan = res.plan || [];
    item.note = '';
    item.speed = null;
    item.etaMs = null;
    log(
      'ok',
      `${item.name} → ${item.outputs.map((o) => basename(o)).join(', ')}  [${
        (res.plan || []).map((s) => s.engine).join(' → ')
      }]  ${res.elapsedMs}ms${res.retried ? ' (after a retry)' : ''}`
    );
    return;
  }
  if (res.skipped) {
    item.status = 'skipped';
    item.error = res.error;
    log('info', `${item.name}: ${res.error}`);
    return;
  }
  if (res.cancelled) {
    item.status = 'ready';
    item.progress = 0;
    return;
  }
  item.status = 'error';
  item.error = res.error || 'Conversion failed.';
  log('bad', `${item.name}: ${item.error}`);
}

/** Retry one failed row by itself. */
async function retryItem(item) {
  if (state.busy) return;
  await runItems([item], { single: true, includeDone: true });
}

/**
 * The end-of-batch summary: what worked, what did not, and where the failure
 * report is.
 */
function showSummary(summary, failureLog) {
  const el = $('batch-summary');
  el.innerHTML = '';
  const parts = [
    ['ok', `${summary.done} converted`],
    summary.skipped ? ['skip', `${summary.skipped} skipped`] : null,
    summary.failed ? ['bad', `${summary.failed} failed`] : null,
    summary.cancelled ? ['bad', `${summary.cancelled} cancelled`] : null,
    summary.retried ? ['ok', `${summary.retried} on a retry`] : null,
  ].filter(Boolean);

  for (const [kind, text] of parts) {
    const span = document.createElement('span');
    span.className = `sum ${kind}`;
    span.textContent = text;
    el.appendChild(span);
  }

  const time = document.createElement('span');
  time.className = 'sum-time';
  time.textContent = `${(summary.elapsedMs / 1000).toFixed(1)}s`;
  el.appendChild(time);

  if (failureLog) {
    const open = document.createElement('button');
    open.className = 'btn ghost small';
    open.textContent = 'Open failure report';
    open.title = failureLog;
    open.addEventListener('click', () => window.omnicast.openPath(failureLog));
    el.appendChild(open);
  }

  const dismiss = document.createElement('button');
  dismiss.className = 'icon-btn';
  dismiss.textContent = '✕';
  dismiss.title = 'Hide the summary';
  dismiss.addEventListener('click', () => el.classList.add('hidden'));
  el.appendChild(dismiss);

  el.classList.remove('hidden');
  state.summary = summary;
}

/** Patch one row in place after it finishes, without rebuilding the queue. */
function patchItemRow(item) {
  const li = document.querySelector(`.queue-item[data-id="${item.id}"]`);
  if (!li) return;
  li.classList.toggle('busy', item.status === 'busy');
  li.classList.toggle('done', item.status === 'done');
  li.classList.toggle('error', item.status === 'error');
  li.classList.toggle('skipped', item.status === 'skipped');
  const status = li.querySelector('.item-status');
  if (status) status.innerHTML = statusHtml(item);
  const actions = li.querySelector('.item-actions');
  if (actions) actions.replaceWith(buildActions(item));
  const select = li.querySelector('.target-select');
  if (select) select.disabled = state.busy || !item.targets.length;
}

function updateItemProgress(item) {
  const li = document.querySelector(`.queue-item[data-id="${item.id}"]`);
  if (!li) return;
  const status = li.querySelector('.item-status');
  if (status) status.innerHTML = statusHtml(item);
  renderQueueSummary();
}

async function cancelConversion() {
  if (!state.busy) return;
  log('info', 'Cancelling…');
  await window.omnicast.cancel();
}

function setBusyUI(busy) {
  $('btn-convert').disabled = busy;
  $('btn-cancel').classList.toggle('hidden', !busy);
  $('btn-add').disabled = busy;
  $('btn-clear').disabled = busy;
  $('target').disabled = busy;
}

function setProgress(fraction, label, total) {
  $('progress-fill').style.width = `${Math.max(0, Math.min(1, fraction)) * 100}%`;
  if (label !== undefined) $('progress-label').textContent = label;
  if (total !== undefined) $('progress-total').textContent = total;
}

function updateStatus() {
  const total = state.items.length;
  const ready = state.items.filter((i) => i.target).length;
  const done = state.items.filter((i) => i.status === 'done').length;

  $('status-text').textContent = state.busy
    ? 'Converting…'
    : total === 0
      ? 'Ready. Drop files anywhere in this window.'
      : `${total} queued · ${ready} with a target${done ? ` · ${done} converted` : ''}`;

  $('status-detail').textContent = state.outputDir
    ? `→ ${state.outputDir}`
    : total
      ? '→ each file’s own folder'
      : '';

  $('btn-convert').disabled = state.busy || ready === 0;
}

// ---------------------------------------------------------------------------
// formats modal
// ---------------------------------------------------------------------------

function renderFormatsModal() {
  const info = state.info;
  const body = $('formats-body');

  const groups = Object.entries(info.catalog)
    .map(([cat, formats]) => {
      const chips = formats
        .map((ext) => {
          const meta = info.formats.find((f) => f.ext === ext);
          const label = meta ? meta.label : '';
          return `<span class="chip" data-key="${esc(`${ext} ${label}`.toLowerCase())}"><b>.${esc(ext)}</b> <small>${esc(label)}</small></span>`;
        })
        .join('');
      return `<div class="fmt-group" data-fmt><h4>${esc(CATEGORY_LABELS[cat] || cat)}</h4><div class="fmt-chips">${chips}</div></div>`;
    })
    .join('');

  const engines = Object.entries(info.engineInfo)
    .map(([id, meta]) => `<tr><td>${esc(id)}</td><td>${esc(meta.label)}</td><td>${esc(meta.blurb)}</td></tr>`)
    .join('');

  body.innerHTML = `
    <p class="hint" style="margin-top:0">
      Omnicast chains engines together, so a ${'`'}.docx${'`'} can become a PDF by way of HTML, and a video frame
      can become a PNG. ${info.formats.length} formats are understood.
    </p>
    ${groups}
    <div class="fmt-group">
      <h4>Conversion engines</h4>
      <table class="engine-table">
        <thead><tr><th>Engine</th><th>Component</th><th>Used for</th></tr></thead>
        <tbody>${engines}</tbody>
      </table>
    </div>
    <div class="fmt-group">
      <h4>What cannot be converted</h4>
      <p class="hint">
        Sense-free pairs are refused rather than faked: audio has no pixels, an image is not tabular data,
        and no speech-to-text engine is bundled, so audio and video cannot become documents. Everything else
        finds a path or tells you exactly why it cannot.
      </p>
    </div>`;

  const search = $('formats-search');
  search.value = '';
  search.oninput = (e) => filterFormats(e.target.value);
}

function filterFormats(query) {
  const needle = String(query || '').trim().toLowerCase();
  for (const group of $('formats-body').querySelectorAll('.fmt-group[data-fmt]')) {
    let visible = 0;
    for (const chip of group.querySelectorAll('.chip')) {
      const show = !needle || chip.dataset.key.includes(needle);
      chip.classList.toggle('hidden', !show);
      if (show) visible += 1;
    }
    group.classList.toggle('hidden', visible === 0);
  }
}

// ---------------------------------------------------------------------------
// format picker
// ---------------------------------------------------------------------------

/**
 * A searchable palette of every format worth offering right now.
 *
 * It is built from what is actually queued — the same union the dropdown uses —
 * so it can say "9 of 12 files" next to each choice, and it dims the ones that
 * cannot fit anything. Picking one drives the real select, so there is a single
 * source of truth for the chosen target.
 */
function openPicker() {
  $('picker-modal').classList.remove('hidden');
  $('picker-search').value = '';
  renderPicker();
  $('picker-search').focus();
}

function pickerSource() {
  return state.items.length ? [...unionTargets().values()] : state.info.formats;
}

function renderPicker() {
  const scope = state.items.length;
  const groups = new Map();
  for (const t of pickerSource()) {
    if (!groups.has(t.cat)) groups.set(t.cat, []);
    groups.get(t.cat).push(t);
  }

  let html = '';
  for (const [cat, list] of [...groups.entries()].sort(byCategoryOrder)) {
    const sorted = [...list].sort((a, b) => a.label.localeCompare(b.label));
    html += `<div class="picker-group" data-group="${esc(cat)}"><h4>${esc(CATEGORY_LABELS[cat] || cat)}</h4><div class="picker-grid">`;
    for (const t of sorted) {
      const n = scope ? reachCount(t.ext) : 0;
      const reach = scope ? `${n} of ${scope} file${scope === 1 ? '' : 's'}` : '';
      html += `<button class="picker-chip cat-${esc(t.cat)}" data-ext="${esc(t.ext)}" data-key="${esc(
        `${t.ext} ${t.label} ${cat}`.toLowerCase()
      )}"${scope && !n ? ' disabled' : ''}>
        <span class="pc-label">${esc(t.label)}</span>
        <span class="pc-ext">.${esc(t.ext)}</span>
        ${reach ? `<span class="pc-reach">${esc(reach)}</span>` : ''}
      </button>`;
    }
    html += '</div></div>';
  }

  $('picker-body').innerHTML = html || '<div class="opt-empty">No formats are available yet.</div>';

  for (const chip of $('picker-body').querySelectorAll('.picker-chip')) {
    chip.addEventListener('click', () => {
      const select = $('target');
      select.value = chip.dataset.ext;
      select.dispatchEvent(new Event('change'));
      $('picker-modal').classList.add('hidden');
    });
  }
}

function filterPicker(query) {
  const needle = String(query || '').trim().toLowerCase();
  for (const group of $('picker-body').querySelectorAll('.picker-group')) {
    let visible = 0;
    for (const chip of group.querySelectorAll('.picker-chip')) {
      const show = !needle || chip.dataset.key.includes(needle);
      chip.classList.toggle('hidden', !show);
      if (show) visible += 1;
    }
    group.classList.toggle('hidden', visible === 0);
  }
}

// ---------------------------------------------------------------------------
// in-app updates
// ---------------------------------------------------------------------------

/**
 * The main process owns the update state; this is a pure view of it.
 *
 * The popup opens by itself the first time a given version is offered (on
 * launch, which is what was asked for) and stays closed if the user says "not
 * now" — until a *different* version turns up, which is a new question.
 */
const updateState = { data: null, dismissed: false, seenVersion: null, engaged: false, editing: false };

function wireUpdates() {
  // The update bridge is optional: the design harness and any older shell load
  // the same renderer, and a missing bridge must not take the whole UI down.
  if (typeof window.omnicast.updateState !== 'function' || typeof window.omnicast.onUpdateState !== 'function') {
    return;
  }

  $('btn-update-close').addEventListener('click', dismissUpdate);
  $('btn-update-later').addEventListener('click', dismissUpdate);
  if (typeof window.omnicast.setUpdateFeed === 'function') {
    $('btn-update-feed-save').addEventListener('click', saveUpdateFeed);
  }
  $('btn-update-download').addEventListener('click', () => {
    // A download the user asked for must report its own failure, so remember
    // that the prompt was answered rather than merely shown.
    updateState.engaged = true;
    window.omnicast.downloadUpdate().catch(() => {});
  });
  $('btn-update-install').addEventListener('click', async () => {
    const res = await window.omnicast.installUpdate().catch(() => null);
    if (res && res.ok === false) toast('Cannot restart yet', res.error, 'bad');
  });
  $('btn-update-pill').addEventListener('click', () => {
    updateState.dismissed = false;
    renderUpdate();
  });
  $('update-modal').addEventListener('click', (e) => {
    if (e.target.id === 'update-modal') dismissUpdate();
  });

  window.omnicast.onUpdateState((next) => {
    updateState.data = next;
    renderUpdate();
  });

  window.omnicast
    .updateState()
    .then((next) => {
      updateState.data = next;
      renderUpdate();
    })
    .catch(() => {});
}

function dismissUpdate() {
  updateState.dismissed = true;
  updateState.editing = false;
  $('update-modal').classList.add('hidden');
}

/**
 * Open the prompt purely to change where updates come from.
 *
 * This is a question the user asked, not one the app asked, so it opens the
 * prompt rather than waiting for a release to be offered first.
 */
function openUpdateSourceEditor() {
  if (typeof window.omnicast.setUpdateFeed !== 'function') return;
  updateState.dismissed = false;
  updateState.editing = true;
  renderUpdate();
}

/** Save the address typed into the source editor, then check it straight away. */
async function saveUpdateFeed() {
  const button = $('btn-update-feed-save');
  const value = $('update-feed-input').value.trim();

  button.disabled = true;
  button.textContent = 'Saving…';
  const res = await window.omnicast.setUpdateFeed(value).catch(() => null);
  button.disabled = false;
  button.textContent = 'Save';

  if (!res) {
    updateState.data = { ...(updateState.data || {}), status: 'error', error: 'The update source could not be saved.' };
    renderUpdate();
    return;
  }
  if (res.ok === false) {
    updateState.data = { ...(updateState.data || {}), status: 'error', error: res.error };
    renderUpdate();
    return;
  }

  // Clearing the source is a legitimate action, but it leaves nothing to check,
  // so keep the editor up rather than closing on a dead end.
  updateState.editing = Boolean(res.state && res.state.status === 'unconfigured');
  updateState.data = res.state || updateState.data;
  renderUpdate();

  const checked = await window.omnicast.checkForUpdate().catch(() => null);
  if (checked) {
    updateState.data = checked;
    if (checked.status === 'unconfigured') updateState.editing = true;
    renderUpdate();
  }
}

function renderUpdate() {
  const s = updateState.data;
  if (!s) return;

  const installable = s.status === 'ready';
  const offered = s.status === 'available';

  const pill = $('btn-update-pill');
  pill.classList.toggle('hidden', !(installable || offered));
  pill.classList.toggle('available', offered);
  $('update-pill-text').textContent = installable
    ? `Update ${s.latestVersion || ''} ready`
    : `Update ${s.latestVersion || ''} available`;

  if ((offered || installable) && updateState.seenVersion !== s.latestVersion) {
    updateState.seenVersion = s.latestVersion;
    updateState.dismissed = false;
    updateState.engaged = false;
  }

  // A failure the user asked for is reported; a failed *background* check stays
  // quiet, because nobody asked and Help → Check for Updates will say so.
  const failedOnRequest = s.status === 'error' && updateState.engaged;

  const wanted =
    updateState.editing ||
    s.status === 'installing' ||
    failedOnRequest ||
    ((offered || installable || s.status === 'downloading') && !updateState.dismissed);

  if (!wanted) {
    $('update-modal').classList.add('hidden');
    return;
  }

  $('update-modal').classList.remove('hidden');
  paintUpdate(s);
}

function paintUpdate(s) {
  const icon = $('update-icon');
  icon.className = 'update-icon';

  $('update-from').textContent = `v${s.currentVersion || '—'}`;
  $('update-to').textContent = s.latestVersion ? `v${s.latestVersion}` : '—';
  $('update-size').textContent = s.downloadSize ? humanSize(s.downloadSize) : '';

  const notes = String(s.releaseNotes || '').trim();
  $('update-notes-wrap').classList.toggle('hidden', !notes);
  if (notes) $('update-notes').textContent = notes;

  const progress = $('update-progress');
  const err = $('update-error');
  const hint = $('update-hint');
  const btnDownload = $('btn-update-download');
  const btnInstall = $('btn-update-install');
  const btnLater = $('btn-update-later');

  progress.classList.add('hidden');
  err.classList.add('hidden');
  err.textContent = '';
  btnDownload.classList.add('hidden');
  btnInstall.classList.add('hidden');
  btnLater.classList.remove('hidden');
  btnLater.textContent = 'Not now';
  hint.classList.remove('hidden');
  btnDownload.textContent = 'Download update';
  btnInstall.textContent = s.manualInstall ? 'Open the installer' : 'Restart and install';

  // An offer, a download or a ready update is the main event, and the source
  // editor stays out of the way. Anything else means the editor *is* the point.
  const busy = ['available', 'downloading', 'ready', 'installing'].includes(s.status);
  const sourceMode = s.status === 'unconfigured' || (updateState.editing && !busy);

  const sourceWrap = $('update-source-wrap');
  sourceWrap.classList.toggle('hidden', !sourceMode);
  $('update-meta').classList.toggle('hidden', sourceMode);
  if (sourceMode) {
    const input = $('update-feed-input');
    input.placeholder = 'https://github.com/Exoric1/Omnicast/releases/latest/download/';
    // State arrives on every change, so never overwrite what is being typed.
    if (document.activeElement !== input) input.value = s.feed || '';
  }

  if (s.status === 'available') {
    $('update-title').textContent = 'Update available';
    $('update-subtitle').textContent = s.releaseName
      ? String(s.releaseName)
      : 'A newer version of Omnicast is ready to download.';
    btnDownload.classList.remove('hidden');
    hint.textContent = s.manualInstall
      ? 'Omnicast will download the new disk image. Dragging the app into Applications finishes it, because macOS will not replace an unsigned app by itself. Nothing is uploaded.'
      : 'Omnicast will download the update, close itself, install it, and reopen on the new version. Nothing is uploaded.';
  } else if (s.status === 'downloading') {
    $('update-title').textContent = `Downloading${s.latestVersion ? ` v${s.latestVersion}` : ''}…`;
    $('update-subtitle').textContent = 'This carries on in the background — you can keep converting.';
    progress.classList.remove('hidden');
    $('update-fill').style.width = `${Math.max(0, Math.min(100, s.percent || 0))}%`;
    $('update-progress-label').textContent = progressLabel(s);
    btnLater.textContent = 'Hide';
    hint.classList.add('hidden');
  } else if (s.status === 'ready') {
    icon.className = 'update-icon ready';
    $('update-title').textContent = `Omnicast ${s.latestVersion} is ready to install`;
    $('update-subtitle').textContent = s.manualInstall
      ? 'The disk image is downloaded and waiting.'
      : 'Restart now to finish the update.';
    btnInstall.classList.remove('hidden');
    btnLater.textContent = 'Later';
    hint.textContent = s.manualInstall
      ? 'The disk image is in your Downloads folder. Drag Omnicast into Applications and choose Replace to finish.'
      : 'Omnicast will close and reopen on the new version by itself. Anything still in the queue is lost, so finish conversions first.';
  } else if (s.status === 'installing') {
    icon.className = 'update-icon ready';
    $('update-title').textContent = 'Installing update…';
    $('update-subtitle').textContent = 'Omnicast is closing so the installer can replace it. It will reopen on its own.';
    btnLater.classList.add('hidden');
    hint.classList.add('hidden');
  } else if (s.status === 'error') {
    icon.className = 'update-icon bad';
    $('update-title').textContent = 'Update failed';
    $('update-subtitle').textContent = 'The update could not be downloaded or verified.';
    err.classList.remove('hidden');
    err.textContent = s.error || 'Unknown error.';
    btnDownload.classList.remove('hidden');
    btnDownload.textContent = 'Try again';
  } else if (s.status === 'unconfigured') {
    // The honest version of "could not check": there is nothing to check, and
    // saying which address is wrong is more useful than a generic failure.
    $('update-title').textContent = 'No update source is set';
    $('update-subtitle').textContent = 'Omnicast has no address to look for new versions at.';
    btnLater.textContent = 'Close';
    hint.classList.add('hidden');
  } else if (sourceMode) {
    $('update-title').textContent = 'Update source';
    $('update-subtitle').textContent = s.feedConfigured
      ? 'Change where Omnicast looks for new releases.'
      : 'Point Omnicast at the folder holding your release files.';
    btnLater.textContent = 'Close';
    hint.classList.add('hidden');
  }
}

function progressLabel(s) {
  const pct = Math.max(0, Math.min(100, s.percent || 0));
  const parts = [`${pct >= 10 ? Math.round(pct) : pct.toFixed(1)}%`];
  if (s.total) parts.push(`${humanSize(s.transferred)} of ${humanSize(s.total)}`);
  if (s.bytesPerSecond) parts.push(`${humanSize(s.bytesPerSecond)}/s`);
  return `Downloading — ${parts.join(' · ')}`;
}

// ---------------------------------------------------------------------------
// log + toasts
// ---------------------------------------------------------------------------

function log(kind, message) {
  state.log.push({ kind, message, at: new Date() });
  if (state.log.length > 400) state.log.shift();
  renderLog();
  const el = $('log');
  el.scrollTop = el.scrollHeight;
}

function renderLog() {
  const el = $('log');
  if (!state.log.length) {
    el.innerHTML = '<div class="log-empty">Activity appears here.</div>';
    return;
  }
  el.innerHTML = state.log
    .map((entry) => {
      const time = entry.at.toTimeString().slice(0, 8);
      const cls = entry.kind === 'ok' ? 'l-ok' : entry.kind === 'bad' ? 'l-bad' : entry.kind === 'info' ? 'l-info' : '';
      return `<div class="log-line"><span class="l-time">${time}</span><span class="${cls}">${esc(entry.message)}</span></div>`;
    })
    .join('');
}

function toast(title, body, kind = '') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.innerHTML = `<div class="t-title">${esc(title)}</div><div class="t-body">${esc(body)}</div>`;
  $('toasts').appendChild(el);
  setTimeout(() => {
    el.style.transition = 'opacity .25s ease';
    el.style.opacity = '0';
    setTimeout(() => el.remove(), 260);
  }, 4200);
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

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

function basename(p) {
  return String(p).split(/[\\/]/).pop();
}

function short(s, max = 40) {
  const str = String(s || '');
  return str.length > max ? `${str.slice(0, max - 1)}…` : str;
}

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function cssEsc(s) {
  return String(s).replace(/["\\]/g, '\\$&');
}

function renderEnginePills() {
  const info = state.info;
  const pills = [
    { label: 'ffmpeg', on: info.ffmpeg },
    { label: 'libvips', on: true },
    { label: 'chromium print', on: true },
    { label: 'office', on: true },
  ];
  $('engine-pills').innerHTML = pills
    .map((p) => `<span class="pill ${p.on ? '' : 'off'}"><span class="dot"></span>${esc(p.label)}</span>`)
    .join('');
}

init().catch((err) => {
  document.body.innerHTML = `<pre style="padding:24px;color:#f87171">Failed to start Omnicast:\n${esc(err.stack || err.message)}</pre>`;
});
