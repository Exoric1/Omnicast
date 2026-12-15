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
  flight: 'Flight simulator',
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
    // Text output defaults, shared with Settings.
    encoding: 'utf8',
    lineEnding: 'lf',
  },
  presets: [],
  activePreset: '',
  concurrency: 2,
  keepTree: true,
  skipExisting: false,
  deps: [],
  recent: [],
  kneeboardItems: [],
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

// ---------------------------------------------------------------------------
// boot
// ---------------------------------------------------------------------------

async function init() {
  // Controls first: the window is already on screen, so nothing waits for the
  // catalogue, the settings file or a probe. That is what makes a restart feel
  // instant instead of showing a dead frame.
  wireEvents();
  wireUpdates();
  updateStatus();

  state.info = await window.omnicast.info();

  $('version').textContent = `v${state.info.version}`;
  $('format-count').textContent = String(state.info.formats.length);
  $('engine-count').textContent = String(Object.keys(state.info.engineInfo || {}).length);
  $('btn-theme').title =
    document.documentElement.getAttribute('data-theme') === 'light'
      ? 'Switch to the dark interface'
      : 'Switch to the light interface';
  renderGlobalTargets();
  renderOptions();
  renderQueue();
  renderFormatsModal();
  renderEncodingChoices();
  $('about-version').textContent = `Version ${state.info.version} · ${state.info.platform === 'darwin' ? 'macOS' : state.info.platform === 'win32' ? 'Windows' : state.info.platform}`;

  log('info', 'Omnicast ready.');

  // Everything below lands whenever it lands, and updates its own part of the
  // window when it does.
  refreshDependencies();
  refreshRecent();
  loadSettings();
}

function wireEvents() {
  $('btn-add').addEventListener('click', addViaDialog);
  wireNav();
  wireSettings();
  wireTools();
  wireRecent();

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

  // --- folders, presets, shortcuts -----------------------------------------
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

  $('btn-settings').addEventListener('click', openSettings);
  $('btn-about').addEventListener('click', openAbout);
  document.querySelectorAll('[data-action]').forEach((el) => {
    el.addEventListener('click', () => menuAction(el.dataset.action));
  });

  // The system menu is gone on Windows; these are the shortcuts it used to
  // carry, handled here so they keep working.
  document.addEventListener('keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey;
    if (!mod) return;
    if (e.key === 'o' || e.key === 'O') {
      e.preventDefault();
      addViaDialog();
    } else if (e.key === 'i' || e.key === 'I') {
      e.preventDefault();
      const focused = document.activeElement?.closest?.('.queue-item');
      if (focused) inspectItem(Number(focused.dataset.id));
      else inspectViaDialog();
    } else if (e.key === '+' || e.key === '=') {
      e.preventDefault();
      window.omnicast.zoom?.('in');
    } else if (e.key === '-') {
      e.preventDefault();
      window.omnicast.zoom?.('out');
    } else if (e.key === '0') {
      e.preventDefault();
      window.omnicast.zoom?.('reset');
    }
  });

  window.omnicast.onMenu((action) => menuAction(action));
}

/**
 * One dispatcher for both navigation paths: the macOS menu bar and the app's
 * own header. Two menus, one behaviour.
 */
function menuAction(action) {
  closeMenus();
  switch (action) {
    case 'add-files':
      addViaDialog();
      break;
    case 'add-folder':
      addFolderViaDialog();
      break;
    case 'choose-output':
      chooseOutputDir();
      break;
    case 'start':
      startConversion();
      break;
    case 'cancel':
      cancelConversion();
      break;
    case 'clear':
      clearQueue();
      break;
    case 'formats':
      $('formats-modal').classList.remove('hidden');
      break;
    case 'shortcuts':
      openShortcuts();
      break;
    case 'settings':
      openSettings();
      break;
    case 'about':
      openAbout();
      break;
    case 'inspect':
      inspectViaDialog();
      break;
    case 'sim':
      openSim();
      break;
    case 'resize':
      openResize();
      break;
    case 'kneeboard':
      openKneeboard();
      break;
    case 'rename':
      openRename();
      break;
    case 'duplicates':
      openDuplicates();
      break;
    case 'pdf':
      openPdf();
      break;
    case 'images':
      openImages();
      break;
    case 'archive':
      openArchive();
      break;
    case 'checksum':
      openChecksums();
      break;
    case 'quit':
      window.omnicast.quit?.();
      break;
    case 'zoom-in':
      window.omnicast.zoom?.('in');
      break;
    case 'zoom-out':
      window.omnicast.zoom?.('out');
      break;
    case 'zoom-reset':
      window.omnicast.zoom?.('reset');
      break;
    case 'fullscreen':
      window.omnicast.zoom?.('fullscreen');
      break;
    default:
      break;
  }
}

// --- header menus ---------------------------------------------------------

const NAV_BUTTONS = { file: 'nav-file', tools: 'nav-tools', view: 'nav-view' };

function wireNav() {
  for (const [name, buttonId] of Object.entries(NAV_BUTTONS)) {
    const button = $(buttonId);
    if (!button) continue;
    button.addEventListener('click', (e) => {
      e.stopPropagation();
      const menu = $(`${buttonId}-menu`);
      const open = !menu.classList.contains('hidden');
      closeMenus();
      if (!open) {
        menu.classList.remove('hidden');
        button.setAttribute('aria-expanded', 'true');
      }
    });
  }
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.nav-item')) closeMenus();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeMenus();
  });
  void NAV_BUTTONS;
}

function closeMenus() {
  for (const [name, buttonId] of Object.entries(NAV_BUTTONS)) {
    const menu = $(`${buttonId}-menu`);
    if (menu) menu.classList.add('hidden');
    const button = $(buttonId);
    if (button) button.setAttribute('aria-expanded', 'false');
    void name;
  }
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
    // Why a recognised file has no conversions (.bgl, .spb), so the row can say
    // it instead of showing a bare "Unsupported".
    unsupported: raw.unsupported || null,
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
// settings, presets and the recent files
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

/** Read what was saved last time: presets, how many files at once, text defaults. */
async function loadSettings() {
  const bridge = window.omnicast;
  if (typeof bridge.settings !== 'function') {
    renderPresets();
    return;
  }
  try {
    const data = await bridge.settings();
    state.presets = data.presets || [];
    state.concurrency = Math.min(8, Math.max(1, Number(data.concurrency) || 2));
    $('concurrency').value = String(state.concurrency);
    if (data.textEncoding) state.options.encoding = data.textEncoding;
    if (data.lineEnding) state.options.lineEnding = data.lineEnding;
    if (data.lastOutputDir && !state.outputDir) setOutputDir(data.lastOutputDir);
  } catch {
    /* defaults are fine */
  }
  renderPresets();
  applyTextDefaults();

  bridge.onSettings?.((next) => {
    if (next?.presets) {
      state.presets = next.presets;
      renderPresets();
    }
    if (Array.isArray(next?.recent)) {
      state.recent = next.recent;
      renderRecent();
    }
  });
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
    hint.textContent = state.globalTarget ? 'No files in the queue yet — add files first.' : '';
    return;
  }
  if (!state.globalTarget) {
    hint.textContent = `${unionTargets().size} formats available across ${state.items.length} files`;
    return;
  }
  const n = reachCount(state.globalTarget);
  const label = state.globalTarget.toUpperCase();
  hint.textContent =
    n === 0
      ? `No files in the queue can become ${label}`
      : n === state.items.length
        ? `all ${n} files can become ${label}`
        : `${n} of ${state.items.length} files can become ${label}`;
}

/** Push the currently chosen global format onto every file that can reach it. */
function applyGlobalTarget() {
  if (state.globalTarget) {
    const label = state.globalTarget.toUpperCase();
    if (!state.items.length) {
      log('info', `No files in the queue yet — add a file or folder first, then choose a format.`);
    } else {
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
      if (applied === 0) {
        log(
          'bad',
          `No files in the queue can become ${label}. Nothing was changed; pick a format the queued files support.`
        );
      } else {
        log(
          'info',
          `Target .${state.globalTarget}: ${applied} file${applied === 1 ? '' : 's'} set${
            unreachable ? `, ${unreachable} cannot reach it and were left alone` : ''
          }.`
        );
      }
    }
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
  const order = ['image', 'audio', 'video', 'doc', 'flight', 'data', 'archive', 'text'];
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
  if (!item.targets.length) {
    // A recognised file that no engine can touch says why, in the row's own
    // words: "Unsupported" alone is what made .bgl look like an unknown file.
    const reason = item.unsupported || null;
    return `<span class="bad">Cannot convert</span>${
      reason ? `<div class="hint result" title="${esc(reason)}">${esc(short(reason, 46))}</div>` : ''
    }`;
  }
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
  if (item.kind !== 'sequence' && item.path) {
    actions.appendChild(iconButton('i', 'Inspect this file — what it is and what it can become', () => showInspect(item.path)));
  }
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
  // Text output is one decision for everything that ends up as characters: the
  // encoding and the line endings. A .cfg for the simulator is the same question.
  const TEXT_TARGETS = new Set([
    'txt', 'md', 'html', 'csv', 'tsv', 'json', 'jsonl', 'xml', 'yaml', 'toml', 'ini', 'properties',
    'pln', 'flt', 'fxml', 'cfg', 'locpak', 'kneeboard', 'srt', 'vtt', 'ass', 'sbv', 'lrc', 'smi',
  ]);
  const wantText = [...targets].some((t) => TEXT_TARGETS.has(t));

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
  if (wantText) {
    rows.push(selectRow('encoding', 'Save text as', encodingChoices()));
    rows.push(
      selectRow('lineEnding', 'Line endings', [
        ['lf', 'Unix — LF'],
        ['crlf', 'Windows — CRLF'],
        ['cr', 'Classic Mac — CR'],
      ])
    );
    rows.push('<div class="hint">For text, config and data files. UTF-16 and Windows-1252 are read whatever they are saved as.</div>');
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
    encoding: state.options.encoding,
    lineEnding: state.options.lineEnding,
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
    // Remember what this file became, so the recent bar can repeat it.
    window.omnicast.recentRemember?.({
      path: item.path,
      name: item.name,
      format: item.format,
      target: item.target,
    })?.then?.(() => refreshRecent());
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
const updateState = { data: null, dismissed: false, seenVersion: null, engaged: false, installingSaid: false };

function wireUpdates() {
  // The update bridge is optional: the design harness and any older shell load
  // the same renderer, and a missing bridge must not take the whole UI down.
  if (typeof window.omnicast.updateState !== 'function' || typeof window.omnicast.onUpdateState !== 'function') {
    return;
  }

  $('btn-update-close').addEventListener('click', dismissUpdate);
  $('btn-update-later').addEventListener('click', dismissUpdate);
  $('btn-update-download').addEventListener('click', () => {
    // A download the user asked for must report its own failure, so remember
    // that the prompt was answered rather than merely shown.
    updateState.engaged = true;
    window.omnicast.downloadUpdate().catch(() => {});
  });
  // Only macOS reaches this: its update is a disk image. Downloading opens it,
  // and Install Omnicast.command replaces the app in Applications. Windows
  // installs by itself the moment the download finishes.
  $('btn-update-install').addEventListener('click', async () => {
    const res = await window.omnicast.installUpdate().catch(() => null);
    if (res && res.ok === false) toast('Cannot open the installer', res.error, 'bad');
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
  $('update-modal').classList.add('hidden');
}

function renderUpdate() {
  const s = updateState.data;
  if (!s) return;

  const installable = s.status === 'ready' || s.status === 'installing';
  const offered = s.status === 'available';

  const pill = $('btn-update-pill');
  pill.classList.toggle('hidden', !(installable || offered || s.status === 'downloading'));
  pill.classList.toggle('available', offered);
  $('update-pill-text').textContent = installable
    ? `Update ${s.latestVersion || ''} installing`
    : s.status === 'downloading'
      ? `Downloading update${s.latestVersion ? ` ${s.latestVersion}` : ''}`
      : `Update ${s.latestVersion || ''} available`;

  if (offered && updateState.seenVersion !== s.latestVersion) {
    updateState.seenVersion = s.latestVersion;
    updateState.dismissed = false;
    updateState.engaged = false;
  }

  // A downloaded update installs by itself, so there is nothing to ask. Say so
  // once, in a toast, and let the modal close.
  if (s.status === 'installing' && !updateState.installingSaid) {
    updateState.installingSaid = true;
    $('update-modal').classList.add('hidden');
    toast('Installing update', 'Omnicast will close and come back on the new version by itself.', 'ok');
    return;
  }

  // A failure the user asked for is reported; a failed *background* check stays
  // quiet, because nobody asked and Check for updates in Settings says so.
  const failedOnRequest = s.status === 'error' && updateState.engaged;
  const wanted = failedOnRequest || ((offered || s.status === 'downloading') && !updateState.dismissed);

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
  btnInstall.textContent = s.manualInstall ? 'Open the installer' : 'Install now';
  $('update-meta').classList.remove('hidden');

  if (s.status === 'available') {
    $('update-title').textContent = 'Update available';
    $('update-subtitle').textContent = s.releaseName
      ? String(s.releaseName)
      : 'A newer version of Omnicast is ready to download.';
    btnDownload.classList.remove('hidden');
    hint.textContent = s.manualInstall
      ? 'Omnicast will download the new disk image, clear its download flag, and open it. Double-click Install Omnicast.command in the disk image window. It replaces Omnicast in Applications and opens it. Nothing is uploaded.'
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
    $('update-title').textContent = `Omnicast ${s.latestVersion} is ready`;
    $('update-subtitle').textContent = s.manualInstall
      ? s.installerOpened
        ? 'The disk image is open and waiting.'
        : 'The disk image is ready in Downloads.'
      : 'Installing now.';
    if (s.manualInstall) btnInstall.classList.remove('hidden');
    btnLater.textContent = 'Later';
    hint.textContent = s.manualInstall
      ? s.installerOpened
        ? 'Double-click Install Omnicast.command in the disk image window. It copies the new app to Applications, clears the download quarantine flag, checks the signature, and opens it.'
        : 'Click Open the installer so Omnicast can clear the download flag and open the disk image without a warning. Then double-click Install Omnicast.command.'
      : 'Omnicast finishes any running batch, then closes and comes back on the new version by itself.';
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
// settings, about, dependencies
// ---------------------------------------------------------------------------

function encodingChoices() {
  const list = state.info?.encodings || [{ id: 'utf8', label: 'UTF-8' }];
  return list.map((e) => [e.id, e.label]);
}

/** Fill the Settings selects, and the ones the options panel builds. */
function renderEncodingChoices() {
  const select = $('set-encoding');
  if (select) select.innerHTML = encodingChoices().map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join('');
  applyTextDefaults();
}

function applyTextDefaults() {
  if ($('set-encoding')) $('set-encoding').value = state.options.encoding;
  if ($('set-eol')) $('set-eol').value = state.options.lineEnding;
}

function wireSettings() {
  $('settings-modal').addEventListener('click', (e) => {
    if (e.target.id === 'settings-modal') closeSettings();
  });
  $('btn-settings-close').addEventListener('click', closeSettings);
  $('btn-settings-update').addEventListener('click', () => {
    window.omnicast.checkForUpdate?.().catch(() => {});
  });
  $('btn-settings-diagnostics').addEventListener('click', () => {
    window.omnicast.diagnostics?.().catch(() => {});
  });
  $('set-encoding').addEventListener('change', (e) => {
    state.options.encoding = e.target.value;
    window.omnicast.setSettings?.({ textEncoding: e.target.value }).catch?.(() => {});
    renderOptions();
  });
  $('set-eol').addEventListener('change', (e) => {
    state.options.lineEnding = e.target.value;
    window.omnicast.setSettings?.({ lineEnding: e.target.value }).catch?.(() => {});
    renderOptions();
  });
}

function openSettings() {
  $('settings-modal').classList.remove('hidden');
  applyTextDefaults();
  renderDeps();
  if (!state.deps.length) refreshDependencies();
}

function closeSettings() {
  $('settings-modal').classList.add('hidden');
}

function openAbout() {
  if (state.info) {
    $('about-platform').textContent =
      state.info.platform === 'darwin'
        ? 'macOS build. Use Install Omnicast.command in the disk image, or right-click Open on first launch.'
        : `Windows build · Electron ${state.info.electron}`;
  }
  $('about-modal').classList.remove('hidden');
}

function wireAbout() {
  $('btn-about-close').addEventListener('click', () => $('about-modal').classList.add('hidden'));
  $('about-modal').addEventListener('click', (e) => {
    if (e.target.id === 'about-modal') $('about-modal').classList.add('hidden');
  });
}

/** Ask the main process what each part is for, then say it in words. */
async function refreshDependencies() {
  if (typeof window.omnicast.deps !== 'function') return;
  const deps = await window.omnicast.deps().catch(() => null);
  if (!Array.isArray(deps)) return;
  state.deps = deps;
  renderDeps();

  const missing = deps.filter((d) => !d.ok);
  const warn = $('dep-warning');
  if (!missing.length) {
    warn.classList.add('hidden');
    return;
  }
  // One warning, only when something is really missing. No unexplained dots.
  warn.innerHTML = `<b>${missing.map((m) => esc(m.label)).join(', ')}</b> ${
    missing.length === 1 ? 'is' : 'are'
  } not working, so some conversions will be refused.`;
  warn.classList.remove('hidden');
  for (const d of missing) log('bad', `${d.label}: ${d.detail || 'not available'}`);
}

function renderDeps() {
  const list = $('dep-list');
  if (!list) return;
  list.innerHTML = state.deps
    .map(
      (d) => `<li class="dep ${d.ok ? 'ok' : 'bad'}">
        <div class="dep-head"><span class="dep-name">${esc(d.label)}</span><span class="dep-state">${d.ok ? 'Working' : 'Not working'}</span></div>
        <p class="dep-purpose">${esc(d.purpose)}</p>
        ${d.ok ? '' : `<p class="dep-detail">${esc(d.detail || '')}</p>`}
      </li>`
    )
    .join('');
}

// ---------------------------------------------------------------------------
// recent files
// ---------------------------------------------------------------------------

function wireRecent() {
  $('btn-recent-clear').addEventListener('click', async () => {
    state.recent = [];
    renderRecent();
    await window.omnicast.recentClear?.().catch(() => {});
  });
}

async function refreshRecent() {
  if (typeof window.omnicast.recent !== 'function') return;
  const list = await window.omnicast.recent().catch(() => []);
  state.recent = Array.isArray(list) ? list : [];
  renderRecent();
}

function renderRecent() {
  const bar = $('recent-bar');
  const list = $('recent-list');
  if (!bar || !list) return;
  const items = (state.recent || []).filter((r) => r && r.path);
  bar.classList.toggle('hidden', items.length === 0);
  if (!items.length) {
    list.innerHTML = '';
    return;
  }

  list.innerHTML = items
    .map(
      (r, index) => `<button class="recent-chip${r.missing ? ' missing' : ''}" data-index="${index}" title="${esc(
        `${r.path}${r.missing ? ' — this file is no longer there' : ''}`
      )}">
        <span class="rc-name">${esc(r.name || basename(r.path))}</span>
        <span class="rc-meta">${esc((r.target || r.format || '').toUpperCase())}</span>
      </button>`
    )
    .join('');

  for (const chip of list.querySelectorAll('.recent-chip')) {
    chip.addEventListener('click', () => useRecent(items[Number(chip.dataset.index)]));
  }
}

/** Re-add a recent file, with the format it was last converted to. */
async function useRecent(entry) {
  if (!entry) return;
  if (entry.missing) {
    toast('That file has moved', entry.path, 'bad');
    return;
  }
  const before = state.items.length;
  await addPaths([entry.path]);
  if (state.items.length === before) return;
  if (entry.target) {
    state.globalTarget = entry.target;
    renderGlobalTargets();
    applyGlobalTarget();
  }
}

// ---------------------------------------------------------------------------
// inspect a file
// ---------------------------------------------------------------------------

function wireTools() {
  $('btn-inspect-close').addEventListener('click', () => $('inspect-modal').classList.add('hidden'));
  $('inspect-modal').addEventListener('click', (e) => {
    if (e.target.id === 'inspect-modal') $('inspect-modal').classList.add('hidden');
  });

  $('btn-sim-close').addEventListener('click', () => $('sim-modal').classList.add('hidden'));
  $('sim-modal').addEventListener('click', (e) => {
    if (e.target.id === 'sim-modal') $('sim-modal').classList.add('hidden');
  });
  $('btn-sim-choose').addEventListener('click', () => scanSimFolder());

  $('btn-resize-close').addEventListener('click', () => $('resize-modal').classList.add('hidden'));
  $('resize-modal').addEventListener('click', (e) => {
    if (e.target.id === 'resize-modal') $('resize-modal').classList.add('hidden');
  });
  $('btn-resize-run').addEventListener('click', runResize);

  $('btn-kneeboard-close').addEventListener('click', () => $('kneeboard-modal').classList.add('hidden'));
  $('kneeboard-modal').addEventListener('click', (e) => {
    if (e.target.id === 'kneeboard-modal') $('kneeboard-modal').classList.add('hidden');
  });
  $('btn-kneeboard-add').addEventListener('click', addKneeboardFiles);
  $('btn-kneeboard-queue').addEventListener('click', useQueueForKneeboard);
  $('btn-kneeboard-build').addEventListener('click', buildKneeboardPdf);

  wireAbout();
  wireEveryday();
}

// ---------------------------------------------------------------------------
// everyday tools: rename, duplicates, PDFs, pictures, archives, checksums
// ---------------------------------------------------------------------------

const ED = {
  rename: { items: [], dir: '', rows: [] },
  dup: null,
  pdf: [],
  images: [],
  archive: { items: [], open: null },
  checksum: { files: [], rows: [] },
};

let activeTool = null;

function toolRunId() {
  return `tool-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function showToolProgress(kind, text) {
  const bar = document.getElementById(`${kind}-progress`);
  if (!bar) return;
  bar.classList.remove('hidden');
  bar.querySelector('span').textContent = text || 'Working…';
}

function setToolFraction(kind, fraction, text) {
  const bar = document.getElementById(`${kind}-progress`);
  if (!bar) return;
  bar.classList.remove('hidden');
  const fill = bar.querySelector('i');
  if (fill) fill.style.width = `${Math.round(Math.max(0, Math.min(1, Number(fraction) || 0)) * 100)}%`;
  const label = bar.querySelector('span');
  if (label) label.textContent = text || 'Working…';
}

function hideToolProgress(kind) {
  document.getElementById(`${kind}-progress`)?.classList.add('hidden');
}

function setBusyButton(button, busy, busyText, idleText) {
  if (!button) return;
  button.disabled = busy;
  button.textContent = busy ? busyText : idleText;
}

/** Start a long tool run: returns the run id the main process knows. */
function beginTool(kind, cancelButton) {
  const id = toolRunId();
  activeTool = { id, kind };
  showToolProgress(kind, 'Starting…');
  cancelButton?.classList.remove('hidden');
  return id;
}

function endTool(kind, cancelButton) {
  activeTool = null;
  hideToolProgress(kind);
  cancelButton?.classList.add('hidden');
}

function failureBlock(message) {
  return `<div class="inspect-warn">${esc(message)}</div>`;
}

function wireEveryday() {
  window.omnicast.onToolProgress?.((p) => {
    if (!activeTool || !p) return;
    setToolFraction(activeTool.kind, p.fraction, p.text);
  });

  for (const [id, action] of [
    ['btn-rename-close', 'rename-modal'],
    ['btn-dup-close', 'dup-modal'],
    ['btn-pdf-close', 'pdf-modal'],
    ['btn-images-close', 'images-modal'],
    ['btn-archive-close', 'archive-modal'],
    ['btn-checksum-close', 'checksum-modal'],
  ]) {
    $(id).addEventListener('click', () => $(action).classList.add('hidden'));
    $(action).addEventListener('click', (e) => {
      if (e.target.id === action) $(action).classList.add('hidden');
    });
  }

  // --- rename ------------------------------------------------------------
  $('btn-rename-folder').addEventListener('click', async () => {
    const dir = await window.omnicast.pickInputFolder().catch(() => null);
    if (!dir) return;
    ED.rename.dir = dir;
    ED.rename.items = [];
    ED.rename.rows = [];
    $('rename-source').textContent = dir;
    $('rename-result').innerHTML = '';
    $('rename-hint').textContent = 'Press Preview to see the new names.';
  });
  $('btn-rename-files').addEventListener('click', async () => {
    const picked = await window.omnicast.pickFiles().catch(() => []);
    const paths = (picked || []).map((p) => p.path).filter(Boolean);
    if (!paths.length) return;
    ED.rename.dir = '';
    ED.rename.items = paths;
    ED.rename.rows = [];
    $('rename-source').textContent = `${paths.length} file${paths.length === 1 ? '' : 's'} chosen`;
    $('rename-result').innerHTML = '';
    $('rename-hint').textContent = 'Press Preview to see the new names.';
  });
  $('btn-rename-preview').addEventListener('click', previewRename);
  $('btn-rename-apply').addEventListener('click', applyRename);
  $('btn-rename-undo').addEventListener('click', undoRename);

  // --- duplicates --------------------------------------------------------
  $('btn-dup-scan').addEventListener('click', scanDuplicates);
  $('btn-dup-cancel').addEventListener('click', () => {
    if (activeTool) window.omnicast.cancelTool(activeTool.id);
  });

  // --- PDFs ---------------------------------------------------------------
  $('btn-pdf-add').addEventListener('click', addPdfFiles);
  $('btn-pdf-clear').addEventListener('click', () => {
    ED.pdf = [];
    renderPdfItems();
  });
  $('pdf-mode').addEventListener('change', renderPdfMode);
  $('btn-pdf-run').addEventListener('click', runPdf);

  // --- pictures -----------------------------------------------------------
  $('btn-images-queue').addEventListener('click', () => {
    ED.images = resizeCandidates();
    $('images-source').textContent = ED.images.length
      ? `${ED.images.length} picture${ED.images.length === 1 ? '' : 's'} from the queue`
      : 'The queue holds no pictures — choose files instead.';
  });
  $('btn-images-choose').addEventListener('click', async () => {
    const picked = await window.omnicast.pickFiles().catch(() => []);
    ED.images = (picked || []).map((p) => p.path).filter(Boolean);
    $('images-source').textContent = ED.images.length ? `${ED.images.length} picture${ED.images.length === 1 ? '' : 's'} chosen` : 'No pictures chosen.';
  });
  $('btn-images-run').addEventListener('click', runImageBatch);
  $('btn-images-cancel').addEventListener('click', () => activeTool && window.omnicast.cancelTool(activeTool.id));

  // --- archives -----------------------------------------------------------
  $('btn-archive-add-files').addEventListener('click', async () => {
    const picked = await window.omnicast.pickFiles().catch(() => []);
    for (const p of picked || []) if (p.path && !ED.archive.items.includes(p.path)) ED.archive.items.push(p.path);
    refreshArchiveSource();
  });
  $('btn-archive-add-folder').addEventListener('click', async () => {
    const dir = await window.omnicast.pickInputFolder().catch(() => null);
    if (dir && !ED.archive.items.includes(dir)) ED.archive.items.push(dir);
    refreshArchiveSource();
  });
  $('btn-archive-clear').addEventListener('click', () => {
    ED.archive.items = [];
    refreshArchiveSource();
  });
  $('btn-archive-create').addEventListener('click', createArchive);
  $('btn-archive-pick').addEventListener('click', pickArchive);
  $('btn-archive-extract').addEventListener('click', extractArchive);
  $('btn-archive-stop').addEventListener('click', () => activeTool && window.omnicast.cancelTool(activeTool.id));

  // --- checksums ----------------------------------------------------------
  $('btn-checksum-add').addEventListener('click', async () => {
    const picked = await window.omnicast.pickFiles().catch(() => []);
    for (const p of picked || []) if (p.path && !ED.checksum.files.includes(p.path)) ED.checksum.files.push(p.path);
    $('checksum-source').textContent = ED.checksum.files.length
      ? `${ED.checksum.files.length} file${ED.checksum.files.length === 1 ? '' : 's'} chosen`
      : 'No file chosen.';
  });
  $('btn-checksum-clear').addEventListener('click', () => {
    ED.checksum = { files: [], rows: [] };
    $('checksum-source').textContent = 'No file chosen.';
    $('checksum-result').innerHTML = '';
    $('checksum-compare-result').textContent = '';
  });
  $('btn-checksum-run').addEventListener('click', computeChecksums);
  $('btn-checksum-stop').addEventListener('click', () => activeTool && window.omnicast.cancelTool(activeTool.id));
  $('btn-checksum-compare').addEventListener('click', compareChecksum);
}

// --- rename -----------------------------------------------------------------

function openRename() {
  $('rename-modal').classList.remove('hidden');
  renderRenameRows();
}

function renameRules() {
  return {
    pattern: $('rename-pattern').value.trim() || '{name}',
    prefix: $('rename-prefix').value,
    suffix: $('rename-suffix').value,
    find: $('rename-find').value,
    replace: $('rename-replace').value,
    caseMode: $('rename-case').value,
    padding: Number($('rename-padding').value) || 0,
    start: Number($('rename-start').value) || 1,
    keepExtension: $('rename-keep-ext').checked,
  };
}

async function previewRename() {
  if (!ED.rename.dir && !ED.rename.items.length) {
    toast('Nothing to rename', 'Choose a folder or some files first.', 'bad');
    return;
  }
  const button = $('btn-rename-preview');
  setBusyButton(button, true, 'Reading…', 'Preview');
  const res = await window.omnicast
    .renamePreview({
      dir: ED.rename.dir || undefined,
      subfolders: $('rename-subfolders').checked,
      paths: ED.rename.items,
      rules: renameRules(),
    })
    .catch(() => null);
  setBusyButton(button, false, 'Reading…', 'Preview');

  if (!res || res.ok === false) {
    ED.rename.rows = [];
    $('rename-result').innerHTML = failureBlock(res?.error || 'The files could not be read.');
    $('rename-hint').textContent = '';
    return;
  }
  ED.rename.rows = res.rows;
  $('rename-hint').textContent = `${res.changed} will be renamed${res.blocked ? `, ${res.blocked} skipped` : ''}.`;
  renderRenameRows();
}

function renderRenameRows() {
  const rows = ED.rename.rows;
  if (!rows.length) {
    $('rename-result').innerHTML = '<div class="opt-empty">Nothing to show yet. Choose files and press Preview.</div>';
    return;
  }
  const shown = rows.slice(0, 300);
  $('rename-result').innerHTML = `
    <table class="info-table tool-table"><thead><tr><th>Now</th><th>After</th><th>State</th></tr></thead><tbody>${shown
      .map(
        (r) => `<tr class="${r.ok ? '' : 'row-skip'}"><td>${esc(basename(r.from))}</td><td>${esc(r.ok ? r.name : basename(r.from))}</td><td>${r.ok ? 'Rename' : esc(r.reason || 'Skipped')}</td></tr>`
      )
      .join('')}</tbody></table>
    ${rows.length > shown.length ? `<p class="hint">Showing the first ${shown.length} of ${rows.length}.</p>` : ''}`;
}

async function applyRename() {
  const rows = ED.rename.rows.filter((r) => r.ok);
  if (!rows.length) {
    toast('Nothing to rename', 'Preview the new names first, or the rules change nothing.', 'bad');
    return;
  }
  const button = $('btn-rename-apply');
  setBusyButton(button, true, 'Renaming…', 'Apply');
  const res = await window.omnicast.renameApply({ rows }).catch(() => null);
  setBusyButton(button, false, 'Renaming…', 'Apply');

  if (!res || res.ok === false) {
    $('rename-result').innerHTML = failureBlock(res?.error || 'The files could not be renamed.');
    return;
  }
  ED.rename.rows = [];
  $('rename-hint').textContent = `${res.renamed} renamed${res.skipped.length ? `, ${res.skipped.length} skipped` : ''}.`;
  $('rename-result').innerHTML = `
    <p class="hint">${res.renamed} file${res.renamed === 1 ? '' : 's'} renamed. Undo puts them back.</p>
    ${res.skipped.length ? `<div class="inspect-warn">${res.skipped.map((s) => esc(`${basename(s.path)}: ${s.reason}`)).join('<br>')}</div>` : ''}`;
  log('ok', `${res.renamed} file${res.renamed === 1 ? '' : 's'} renamed.`);
  toast('Renamed', `${res.renamed} file${res.renamed === 1 ? '' : 's'}`, 'ok');
}

async function undoRename() {
  const res = await window.omnicast.renameUndo({}).catch(() => null);
  if (!res || res.ok === false) {
    $('rename-result').innerHTML = failureBlock(res?.error || 'There is no rename to undo.');
    return;
  }
  ED.rename.rows = [];
  $('rename-hint').textContent = `${res.reverted} put back.`;
  $('rename-result').innerHTML = `<p class="hint">${res.reverted} file${res.reverted === 1 ? '' : 's'} put back to the old names.</p>${
    res.skipped.length ? `<div class="inspect-warn">${res.skipped.map((s) => esc(`${basename(s.path)}: ${s.reason}`)).join('<br>')}</div>` : ''
  }`;
  toast('Names put back', `${res.reverted} file${res.reverted === 1 ? '' : 's'}`, 'ok');
}

// --- duplicates -------------------------------------------------------------

function openDuplicates() {
  $('dup-modal').classList.remove('hidden');
  if (!ED.dup) $('dup-result').innerHTML = '<div class="opt-empty">Choose a folder and scan. Files are compared by their contents.</div>';
}

async function scanDuplicates() {
  const dir = await window.omnicast.pickInputFolder().catch(() => null);
  if (!dir) return;
  $('dup-path').textContent = dir;
  $('dup-result').innerHTML = '';
  $('dup-confirm').classList.add('hidden');

  const id = beginTool('dup', $('btn-dup-cancel'));
  setBusyButton($('btn-dup-scan'), true, 'Scanning…', 'Choose a folder and scan…');
  const res = await window.omnicast
    .findDuplicates({ runId: id, dir, subfolders: $('dup-subfolders').checked })
    .catch(() => null);
  setBusyButton($('btn-dup-scan'), false, 'Scanning…', 'Choose a folder and scan…');
  endTool('dup', $('btn-dup-cancel'));

  if (!res || res.ok === false) {
    ED.dup = null;
    $('dup-result').innerHTML = failureBlock(res?.error || 'That folder could not be scanned.');
    return;
  }
  ED.dup = res;
  renderDuplicates();
}

function renderDuplicates() {
  const res = ED.dup;
  if (!res) return;
  if (!res.groups.length) {
    $('dup-result').innerHTML = `<p class="hint">No duplicates. ${res.scanned} files were compared.</p>`;
    return;
  }

  const groups = res.groups
    .map((group, gi) => {
      const files = group.files
        .map(
          (file, fi) => `<tr>
            <td><label class="check"><input type="radio" name="dup-keep-${gi}" value="${esc(file.path)}" data-group="${gi}" ${fi === 0 ? 'checked' : ''} /> Keep</label></td>
            <td>${esc(file.rel)}</td>
            <td>${humanSize(group.size)}</td>
          </tr>`
        )
        .join('');
      return `<div class="dup-group" data-group="${gi}">
        <div class="dup-head"><b>${esc(group.files[0].name)}</b><span class="hint">${group.count} copies · ${humanSize(group.wasted)} wasted · ${esc(group.hash.slice(0, 12))}…</span></div>
        <table class="info-table tool-table"><tbody>${files}</tbody></table>
      </div>`;
    })
    .join('');

  $('dup-result').innerHTML = `
    <p class="hint">${res.groupCount} group${res.groupCount === 1 ? '' : 's'} · ${res.duplicateCount} spare cop${res.duplicateCount === 1 ? 'y' : 'ies'} · ${humanSize(res.wasted)} can be freed · ${res.scanned} files read.</p>
    ${groups}
    <div class="modal-actions"><span class="hint">Pick the copy to keep in each group.</span><button class="btn" id="btn-dup-delete">Delete the copies…</button></div>`;
  $('btn-dup-delete').addEventListener('click', confirmDuplicates);
}

function duplicatesToDelete() {
  const res = ED.dup;
  if (!res) return [];
  const plan = [];
  for (let gi = 0; gi < res.groups.length; gi += 1) {
    const group = res.groups[gi];
    const chosen = document.querySelector(`input[name="dup-keep-${gi}"]:checked`);
    const keep = chosen ? chosen.value : group.keep;
    const remove = group.files.map((f) => f.path).filter((p) => p !== keep);
    if (remove.length) plan.push({ keep, remove, size: group.size, wasted: group.wasted, name: group.files[0].name });
  }
  return plan;
}

function confirmDuplicates() {
  const plan = duplicatesToDelete();
  if (!plan.length) {
    toast('Nothing to delete', 'Pick one copy to delete in a group first.', 'bad');
    return;
  }
  const total = plan.reduce((sum, g) => sum + g.size * g.remove.length, 0);
  const list = plan
    .slice(0, 40)
    .map((g) => `<li><b>Keep</b> ${esc(g.keep)}<br>${g.remove.map((r) => `delete ${esc(r)}`).join('<br>')}</li>`)
    .join('');

  const box = $('dup-confirm');
  box.classList.remove('hidden');
  box.innerHTML = `
    <h4>These files will be deleted</h4>
    <ul class="sim-list">${list}</ul>
    ${plan.length > 40 ? `<p class="hint">…and ${plan.length - 40} more groups.</p>` : ''}
    <p class="hint">${plan.reduce((n, g) => n + g.remove.length, 0)} files · ${humanSize(total)} · this cannot be undone.</p>
    <div class="modal-actions">
      <button class="btn ghost" id="btn-dup-abort">Keep everything</button>
      <button class="btn primary danger" id="btn-dup-confirm">Delete ${plan.reduce((n, g) => n + g.remove.length, 0)} files</button>
    </div>`;
  $('btn-dup-abort').addEventListener('click', () => box.classList.add('hidden'));
  $('btn-dup-confirm').addEventListener('click', async () => {
    const gone = plan.map((g) => ({ keep: g.keep, remove: g.remove }));
    const res = await window.omnicast.deleteDuplicates({ groups: gone }).catch(() => null);
    box.classList.add('hidden');
    if (!res || res.ok === false) {
      $('dup-result').innerHTML = failureBlock(res?.error || 'The files could not be deleted.');
      return;
    }
    log('ok', `${res.deleted.length} duplicate files deleted, ${humanSize(res.freed)} freed.`);
    toast('Duplicates removed', `${res.deleted.length} files · ${humanSize(res.freed)} freed`, 'ok');
    $('dup-result').innerHTML = `<p class="hint">${res.deleted.length} deleted · ${humanSize(res.freed)} freed. Scan again to check.</p>${
      res.failed.length ? `<div class="inspect-warn">${res.failed.map((f) => esc(`${basename(f.path)}: ${f.error}`)).join('<br>')}</div>` : ''
    }`;
    ED.dup = null;
  });
}

// --- PDFs -------------------------------------------------------------------

function openPdf() {
  $('pdf-modal').classList.remove('hidden');
  renderPdfItems();
  renderPdfMode();
}

async function addPdfFiles() {
  const picked = await window.omnicast.pickFiles().catch(() => []);
  const paths = (picked || []).map((p) => p.path).filter((p) => p && /\.pdf$/i.test(p));
  if (!paths.length) {
    $('pdf-info').textContent = 'No PDF was picked. This tool takes .pdf files.';
    return;
  }
  ED.pdf = [...new Set([...ED.pdf, ...paths])];
  renderPdfItems();
  if (ED.pdf.length === 1) {
    const info = await window.omnicast.pdfInfo({ path: ED.pdf[0] }).catch(() => null);
    if (info && info.ok) {
      $('pdf-info').textContent = `${basename(ED.pdf[0])} · ${info.pages} page${info.pages === 1 ? '' : 's'} · ${humanSize(info.size)}${info.encrypted ? ' · encrypted' : ''}`;
    } else {
      $('pdf-info').textContent = info?.error || 'That PDF could not be read.';
    }
  } else {
    $('pdf-info').textContent = `${ED.pdf.length} PDFs chosen.`;
  }
  renderPdfMode();
}

function renderPdfItems() {
  const list = $('pdf-items');
  if (!list) return;
  if (!ED.pdf.length) {
    list.innerHTML = '<span class="hint">No PDFs yet. Add them in the order you want.</span>';
    return;
  }
  list.innerHTML = ED.pdf
    .map(
      (p, i) => `<span class="kb-item">${esc(basename(p))}
        <button class="kb-remove" data-move="up" data-index="${i}" title="Move up">↑</button>
        <button class="kb-remove" data-move="down" data-index="${i}" title="Move down">↓</button>
        <button class="kb-remove" data-move="remove" data-index="${i}" title="Remove">✕</button></span>`
    )
    .join('');
  for (const button of list.querySelectorAll('[data-move]')) {
    button.addEventListener('click', () => {
      const i = Number(button.dataset.index);
      const move = button.dataset.move;
      if (move === 'remove') ED.pdf.splice(i, 1);
      if (move === 'up' && i > 0) [ED.pdf[i - 1], ED.pdf[i]] = [ED.pdf[i], ED.pdf[i - 1]];
      if (move === 'down' && i < ED.pdf.length - 1) [ED.pdf[i + 1], ED.pdf[i]] = [ED.pdf[i], ED.pdf[i + 1]];
      renderPdfItems();
    });
  }
}

function renderPdfMode() {
  const mode = $('pdf-mode').value;
  $('pdf-range-row').classList.toggle('hidden', !(mode === 'extract' || mode === 'rotate'));
  $('pdf-degrees-row').classList.toggle('hidden', mode !== 'rotate');
  const hints = {
    merge: 'Several PDFs become one, in the order shown.',
    split: 'Each page becomes its own PDF. Put ranges like 1-3,4 to make one file per range.',
    extract: 'One range is copied into a new PDF.',
    rotate: 'Pages are turned. Leave the range empty to turn every page.',
    compress: 'The file is rebuilt to drop what it does not need.',
  };
  $('pdf-hint').textContent = hints[mode] || '';
}

async function runPdf() {
  const mode = $('pdf-mode').value;
  const button = $('btn-pdf-run');
  setBusyButton(button, true, 'Working…', 'Run');
  $('pdf-result').innerHTML = '';
  const first = ED.pdf[0];
  const finish = (res, okText) => {
    setBusyButton(button, false, 'Working…', 'Run');
    if (!res || res.ok === false) {
      $('pdf-result').innerHTML = failureBlock(res?.error || 'That did not work.');
      return;
    }
    log('ok', okText(res));
    toast('PDF toolkit', okText(res), 'ok');
    $('pdf-result').innerHTML = `<p class="hint">${esc(okText(res))}</p>
      <div class="modal-actions"><button class="btn" id="btn-pdf-open">Show it</button></div>`;
    const target = res.output || (res.written && res.written[0] && res.written[0].path);
    if (target) $('btn-pdf-open').addEventListener('click', () => window.omnicast.reveal(target));
  };

  if (mode === 'merge') {
    if (ED.pdf.length < 2) {
      setBusyButton(button, false, 'Working…', 'Run');
      $('pdf-result').innerHTML = failureBlock('Add at least two PDFs to merge.');
      return;
    }
    const output = await window.omnicast.pickSave({ title: 'Save the merged PDF', defaultPath: `${state.outputDir || state.info.documentsDir}/merged.pdf` }).catch(() => null);
    if (!output) return setBusyButton(button, false, 'Working…', 'Run');
    const res = await window.omnicast.pdfMerge({ paths: ED.pdf, output }).catch(() => null);
    finish(res, (r) => `Merged ${r.inputs} PDFs into ${r.pages} pages: ${basename(r.output)}`);
    return;
  }

  if (!first) {
    setBusyButton(button, false, 'Working…', 'Run');
    $('pdf-result').innerHTML = failureBlock('Add a PDF first.');
    return;
  }

  if (mode === 'split') {
    const dir = await window.omnicast.pickFolder(state.outputDir || undefined).catch(() => null);
    if (!dir) return setBusyButton(button, false, 'Working…', 'Run');
    const res = await window.omnicast.pdfSplit({ path: first, outputDir: dir, ranges: $('pdf-range').value.trim() }).catch(() => null);
    finish(res, (r) => `Split ${r.pages} pages into ${r.written.length} files in ${basename(dir)}`);
    return;
  }

  const output = await window.omnicast
    .pickSave({
      title: mode === 'compress' ? 'Save the smaller PDF' : mode === 'rotate' ? 'Save the rotated PDF' : 'Save the extracted pages',
      defaultPath: `${state.outputDir || state.info.documentsDir}/${basename(first).replace(/\.pdf$/i, '')}-${mode}.pdf`,
    })
    .catch(() => null);
  if (!output) return setBusyButton(button, false, 'Working…', 'Run');

  if (mode === 'extract') {
    const res = await window.omnicast.pdfExtract({ path: first, output, range: $('pdf-range').value.trim() }).catch(() => null);
    finish(res, (r) => `${r.pages} pages copied to ${basename(r.output)}`);
    return;
  }
  if (mode === 'rotate') {
    const res = await window.omnicast.pdfRotate({ path: first, output, degrees: Number($('pdf-degrees').value), pages: $('pdf-range').value.trim() }).catch(() => null);
    finish(res, (r) => `${r.pages} pages turned ${r.degrees}° → ${basename(r.output)}`);
    return;
  }
  const res = await window.omnicast.pdfCompress({ path: first, output }).catch(() => null);
  finish(res, (r) => `Shrunk from ${humanSize(r.before)} to ${humanSize(r.after)} (${r.percent}% smaller)`);
}

// --- pictures ---------------------------------------------------------------

function openImages() {
  $('images-modal').classList.remove('hidden');
  $('images-result').innerHTML = '';
  if (!ED.images.length) {
    ED.images = resizeCandidates();
    $('images-source').textContent = ED.images.length
      ? `${ED.images.length} picture${ED.images.length === 1 ? '' : 's'} from the queue`
      : 'The queue holds no pictures — choose files instead.';
  }
}

async function runImageBatch() {
  if (!ED.images.length) {
    toast('No pictures', 'Use the queue or choose pictures first.', 'bad');
    return;
  }
  const button = $('btn-images-run');
  const id = beginTool('images', $('btn-images-cancel'));
  setBusyButton(button, true, 'Working…', 'Run');
  $('images-result').innerHTML = '';

  const res = await window.omnicast
    .imageBatch({
      runId: id,
      paths: ED.images,
      outputDir: state.outputDir || '',
      resizeMode: $('images-resize').value,
      width: Number($('images-width').value) || 0,
      height: Number($('images-height').value) || 0,
      percent: Number($('images-percent').value) || 100,
      quality: Number($('images-quality').value) || 82,
      targetKB: Number($('images-target').value) || 0,
      format: $('images-format').value || '',
      stripMeta: $('images-strip').checked,
      watermark: { text: $('images-watermark').value, corner: $('images-corner').value },
    })
    .catch(() => null);

  setBusyButton(button, false, 'Working…', 'Run');
  endTool('images', $('btn-images-cancel'));

  if (!res) {
    $('images-result').innerHTML = failureBlock('The pictures could not be processed.');
    return;
  }
  if (res.ok === false && !res.done?.length) {
    $('images-result').innerHTML = failureBlock(res.error || 'No picture could be written.');
    return;
  }
  const done = res.done || [];
  const failed = res.failed || [];
  $('images-result').innerHTML = `
    <p class="hint">${done.length} written${failed.length ? `, ${failed.length} failed` : ''} · ${humanSize(res.before || 0)} → ${humanSize(res.after || 0)}</p>
    <table class="info-table tool-table"><thead><tr><th>New file</th><th>Before</th><th>After</th></tr></thead><tbody>${done
      .slice(0, 40)
      .map((d) => `<tr><td>${esc(basename(d.output))}</td><td>${humanSize(d.before)}</td><td>${humanSize(d.after)}</td></tr>`)
      .join('')}</tbody></table>
    ${failed.length ? `<div class="inspect-warn">${failed.map((f) => esc(`${basename(f.path)}: ${f.error}`)).join('<br>')}</div>` : ''}`;
  for (const d of done) log('ok', `${basename(d.input)} → ${basename(d.output)} (${humanSize(d.before)} → ${humanSize(d.after)})`);
  for (const f of failed) log('bad', `${basename(f.path)}: ${f.error}`);
  toast('Picture toolkit', `${done.length} picture${done.length === 1 ? '' : 's'} written`, done.length ? 'ok' : 'bad');
}

// --- archives ---------------------------------------------------------------

function openArchive() {
  $('archive-modal').classList.remove('hidden');
  refreshArchiveSource();
}

async function refreshArchiveSource() {
  if (!ED.archive.items.length) {
    $('archive-source').textContent = 'Nothing to pack yet.';
    $('archive-hint').textContent = '';
    return;
  }
  const info = await window.omnicast.archiveInspect({ paths: ED.archive.items }).catch(() => null);
  if (!info || info.ok === false) {
    $('archive-source').textContent = ED.archive.items.map((p) => basename(p)).join(', ');
    $('archive-hint').textContent = info?.error || '';
    return;
  }
  $('archive-source').textContent = `${ED.archive.items.length} entr${ED.archive.items.length === 1 ? 'y' : 'ies'} · ${info.files} files · ${humanSize(info.bytes)}`;
  $('archive-hint').textContent = info.sevenZip ? 'A password works on this computer (7-Zip found).' : 'A password needs 7-Zip, which this computer does not have.';
}

async function createArchive() {
  if (!ED.archive.items.length) {
    toast('Nothing to pack', 'Add files or a folder first.', 'bad');
    return;
  }
  const output = await window.omnicast
    .pickSave({ title: 'Save the archive', defaultPath: `${state.outputDir || state.info.documentsDir}/archive.zip`, filters: [{ name: 'Zip archive', extensions: ['zip'] }] })
    .catch(() => null);
  if (!output) return;

  const button = $('btn-archive-create');
  const id = beginTool('archive', $('btn-archive-stop'));
  setBusyButton(button, true, 'Packing…', 'Create a zip…');
  const res = await window.omnicast
    .archiveCreate({ runId: id, paths: ED.archive.items, output, password: $('archive-password').value })
    .catch(() => null);
  setBusyButton(button, false, 'Packing…', 'Create a zip…');
  endTool('archive', $('btn-archive-stop'));

  if (!res || res.ok === false) {
    $('archive-result').innerHTML = failureBlock(res?.error || 'The archive could not be made.');
    return;
  }
  $('archive-result').innerHTML = `<p class="hint">${basename(res.output)} · ${humanSize(res.size)}${res.encrypted ? ' · password protected' : ''}</p>
    <div class="modal-actions"><button class="btn" id="btn-archive-reveal">Show it</button></div>`;
  $('btn-archive-reveal').addEventListener('click', () => window.omnicast.reveal(res.output));
  log('ok', `Archive written: ${basename(res.output)} (${humanSize(res.size)}).`);
  toast('Archive made', `${basename(res.output)} · ${humanSize(res.size)}`, 'ok');
}

async function pickArchive() {
  const picked = await window.omnicast.pickFiles().catch(() => []);
  const file = (picked || []).map((p) => p.path).filter(Boolean)[0];
  if (!file) return;
  ED.archive.open = file;
  $('archive-open-info').textContent = 'Reading the archive…';
  $('archive-open-result').innerHTML = '';
  const res = await window.omnicast.archiveList({ path: file }).catch(() => null);
  if (!res || res.ok === false) {
    $('archive-open-info').textContent = res?.error || 'That archive could not be read.';
    return;
  }
  $('archive-open-info').textContent = `${basename(file)} · ${res.kind} · ${res.count ?? '?'} files · ${humanSize(res.size)}${res.note ? ` · ${res.note}` : ''}`;
  if (res.entries?.length) {
    $('archive-open-result').innerHTML = `<ul class="sim-list">${res.entries.slice(0, 12).map((e) => `<li>${esc(e.name)}</li>`).join('')}</ul>`;
  }
}

async function extractArchive() {
  if (!ED.archive.open) {
    toast('No archive', 'Choose an archive first.', 'bad');
    return;
  }
  const dir = await window.omnicast.pickFolder(state.outputDir || undefined).catch(() => null);
  if (!dir) return;
  const button = $('btn-archive-extract');
  const id = beginTool('archive', $('btn-archive-stop'));
  setBusyButton(button, true, 'Unpacking…', 'Extract to a folder…');
  const res = await window.omnicast
    .archiveExtract({ runId: id, path: ED.archive.open, outputDir: dir, overwrite: $('archive-overwrite').checked })
    .catch(() => null);
  setBusyButton(button, false, 'Unpacking…', 'Extract to a folder…');
  endTool('archive', $('btn-archive-stop'));

  if (!res || res.ok === false) {
    $('archive-open-result').innerHTML = failureBlock(res?.error || 'That archive could not be unpacked.');
    return;
  }
  $('archive-open-result').innerHTML = `<p class="hint">${res.written} file${res.written === 1 ? '' : 's'} written to ${esc(dir)}${
    res.skipped ? ` · ${res.skipped} left alone because the name was taken` : ''
  }</p>${res.skippedSample?.length ? `<p class="hint">Left alone: ${res.skippedSample.map((s) => esc(s)).join(', ')}</p>` : ''}`;
  log('ok', `Unpacked ${res.written} files into ${dir}${res.skipped ? `, ${res.skipped} skipped` : ''}.`);
  toast('Archive unpacked', `${res.written} files written`, 'ok');
}

// --- checksums --------------------------------------------------------------

function openChecksums() {
  $('checksum-modal').classList.remove('hidden');
}

function chosenAlgorithms() {
  const list = [];
  if ($('checksum-md5').checked) list.push('md5');
  if ($('checksum-sha1').checked) list.push('sha1');
  if ($('checksum-sha256').checked) list.push('sha256');
  return list;
}

async function computeChecksums() {
  if (!ED.checksum.files.length) {
    toast('No file', 'Add a file first.', 'bad');
    return;
  }
  const algorithms = chosenAlgorithms();
  if (!algorithms.length) {
    toast('No hash chosen', 'Tick at least one of MD5, SHA-1 or SHA-256.', 'bad');
    return;
  }

  const button = $('btn-checksum-run');
  const id = beginTool('checksum', $('btn-checksum-stop'));
  setBusyButton(button, true, 'Reading…', 'Compute');
  const res = await window.omnicast.checksums({ runId: id, paths: ED.checksum.files, algorithms }).catch(() => null);
  setBusyButton(button, false, 'Reading…', 'Compute');
  endTool('checksum', $('btn-checksum-stop'));

  if (!res || res.ok === false) {
    $('checksum-result').innerHTML = failureBlock(res?.error || 'The file could not be read.');
    return;
  }
  ED.checksum.rows = res.files.filter((f) => !f.error);
  $('checksum-result').innerHTML = `
    <table class="info-table tool-table"><thead><tr><th>File</th><th>Hash</th><th></th></tr></thead><tbody>${res.files
      .map((f) => {
        if (f.error) return `<tr class="row-skip"><td>${esc(f.name)}</td><td colspan="2">${esc(f.error)}</td></tr>`;
        const lines = res.algorithms.map((a) => `<div><b>${a.toUpperCase()}</b> <code>${esc(f[a] || '')}</code></div>`).join('');
        return `<tr><td>${esc(f.name)}<br><span class="hint">${humanSize(f.size)}</span></td><td>${lines}</td><td><button class="btn ghost small" data-copy="${esc(f.path)}">Copy</button></td></tr>`;
      })
      .join('')}</tbody></table>`;
  for (const button of document.querySelectorAll('#checksum-result [data-copy]')) {
    button.addEventListener('click', async () => {
      const file = res.files.find((f) => f.path === button.dataset.copy);
      if (!file) return;
      const text = res.algorithms.map((a) => file[a]).filter(Boolean).join('\n');
      await navigator.clipboard.writeText(text).catch(() => {});
      toast('Copied', 'The hash is on the clipboard.', 'ok');
    });
  }
  $('checksum-compare-result').textContent = '';
  log('ok', `Hashes computed for ${ED.checksum.rows.length} file${ED.checksum.rows.length === 1 ? '' : 's'}.`);
}

function compareChecksum() {
  const expected = $('checksum-expected').value.trim().toLowerCase();
  if (!expected) {
    $('checksum-compare-result').textContent = 'Paste the expected hash first.';
    return;
  }
  const rows = ED.checksum.rows;
  if (!rows.length) {
    $('checksum-compare-result').textContent = 'Compute a hash first.';
    return;
  }
  const hit = rows.find((row) => Object.values(row).some((v) => typeof v === 'string' && v.toLowerCase() === expected));
  if (hit) {
    $('checksum-compare-result').textContent = `Matches: ${hit.name}`;
    toast('Matches', `${hit.name} matches the hash.`, 'ok');
  } else {
    $('checksum-compare-result').textContent = 'Does not match. The file is different from the one this hash belongs to.';
    toast('Does not match', 'The hash is not the same.', 'bad');
  }
}

async function inspectViaDialog() {
  const items = await window.omnicast.pickFiles().catch(() => []);
  if (items && items[0] && items[0].path) await showInspect(items[0].path);
  if (items && items.length) refreshRecent();
}

function inspectItem(id) {
  const item = state.items.find((i) => i.id === id);
  if (!item) return;
  if (item.kind === 'sequence') {
    toast('That is a frame sequence', 'Inspect one of its pictures instead.', 'bad');
    return;
  }
  showInspect(item.path);
}

async function showInspect(path) {
  if (!path) return;
  $('inspect-modal').classList.remove('hidden');
  $('inspect-title').textContent = basename(path);
  $('inspect-body').innerHTML = '<div class="opt-empty">Reading the file…</div>';
  const res = await window.omnicast.inspectFile(path).catch(() => ({ ok: false, error: 'The file could not be read.' }));
  renderInspect(res, path);
}

function renderInspect(res, path) {
  const body = $('inspect-body');
  if (!res || res.ok === false) {
    body.innerHTML = `<div class="opt-empty">${esc(res?.error || 'The file could not be read.')}</div>`;
    return;
  }
  const i = res.info;

  const rows = [
    ['What it is', i.format ? `${i.formatLabel}` : 'Not recognised'],
    ['Found by', i.detection === 'magic' ? 'its contents' : i.detection === 'extension' ? 'its file name' : 'nothing certain'],
    ['Size', humanSize(i.size)],
    ['Modified', i.mtime ? new Date(i.mtime).toLocaleString() : '—'],
  ];
  if (i.dimensions && i.dimensions.width) {
    rows.push([
      'Pixels',
      `${i.dimensions.width} × ${i.dimensions.height}${i.dimensions.mipmaps ? ` · ${i.dimensions.mipmaps} mip level${i.dimensions.mipmaps === 1 ? '' : 's'}` : ''}${i.dimensions.compressed ? ' · compressed' : ''}`,
    ]);
  }
  if (i.plan) {
    rows.push(['Route', `${i.plan.waypoints} waypoint${i.plan.waypoints === 1 ? '' : 's'}${i.plan.title ? ` · ${i.plan.title}` : ''}`]);
  }
  if (i.head) rows.push(['First bytes', i.head]);

  const groups = new Map();
  for (const t of i.targets || []) {
    if (!groups.has(t.cat)) groups.set(t.cat, []);
    groups.get(t.cat).push(t);
  }
  const targetHtml = [...groups.entries()]
    .sort(byCategoryOrder)
    .map(
      ([cat, list]) => `<div class="inspect-group"><h5>${esc(CATEGORY_LABELS[cat] || cat)}</h5><div class="inspect-chips">${list
        .sort((a, b) => a.label.localeCompare(b.label))
        .map((t) => `<span class="chip" title="${esc(t.engines.join(' → '))}${t.steps > 1 ? ` (${t.steps} steps)` : ''}"><b>.${esc(t.ext)}</b> <small>${esc(t.label)}</small></span>`)
        .join('')}</div></div>`
    )
    .join('');

  body.innerHTML = `
    <table class="info-table">${rows
      .map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`)
      .join('')}</table>
    ${i.unsupported ? `<div class="inspect-warn">${esc(i.unsupported)}</div>` : ''}
    ${i.preview ? `<h4>What is inside</h4><pre class="preview">${esc(i.preview)}${i.truncatedPreview ? '\n…' : ''}</pre>` : ''}
    <h4>What it can become</h4>
    ${targetHtml || '<p class="hint">Nothing: no engine here can convert this type.</p>'}
    <div class="modal-actions">
      <span class="hint">${esc(path)}</span>
      <button class="btn primary" id="btn-inspect-add">Add to the queue</button>
    </div>`;

  const add = $('btn-inspect-add');
  if (add) {
    add.addEventListener('click', async () => {
      $('inspect-modal').classList.add('hidden');
      await addPaths([path]);
    });
  }
}

// ---------------------------------------------------------------------------
// sim toolkit
// ---------------------------------------------------------------------------

function openSim() {
  $('sim-modal').classList.remove('hidden');
  if (!state.sim) $('sim-body').innerHTML = '<div class="opt-empty">Choose a folder to scan.</div>';
}

async function scanSimFolder(dir) {
  const folderPath = dir || (await window.omnicast.pickInputFolder().catch(() => null));
  if (!folderPath) return;
  $('sim-path').textContent = folderPath;
  $('sim-body').innerHTML = '<div class="opt-empty">Reading the folder…</div>';

  const res = await window.omnicast.scanSim(folderPath).catch(() => null);
  if (!res || res.ok === false) {
    $('sim-body').innerHTML = `<div class="opt-empty">${esc(res?.error || 'That folder could not be read.')}</div>`;
    return;
  }
  state.sim = { ...res, path: folderPath };
  renderSim();
}

function renderSim() {
  const sim = state.sim;
  if (!sim) return;
  const groups = (sim.groups || [])
    .filter((g) => g.count)
    .map((g) => `<tr><td>${esc(g.label)}</td><td>.${esc(g.format)}</td><td>${g.count}</td><td>${humanSize(g.bytes)}</td></tr>`)
    .join('');

  const aircraft = (sim.aircraft || [])
    .slice(0, 12)
    .map(
      (a) => `<li><b>${esc(a.entries[0]?.title || basename(a.dir))}</b><span class="hint">${a.entries.length} livery${a.entries.length === 1 ? '' : 'ies'} · ${esc(basename(a.dir))}</span></li>`
    )
    .join('');

  $('sim-body').innerHTML = `
    <div class="sim-stats">
      <span><b>${sim.total}</b> files</span>
      <span><b>${humanSize(sim.bytes)}</b></span>
      <span><b>${(sim.aircraft || []).length}</b> aircraft</span>
      <span><b>${(sim.plans || []).length}</b> flight plans</span>
      <span><b>${(sim.textures || []).length}</b> textures</span>
      <span><b>${(sim.savedFlights || []).length}</b> saved flights</span>
      <span><b>${(sim.kneeboards || []).length}</b> kneeboards</span>
    </div>
    ${groups ? `<table class="info-table sim-table"><thead><tr><th>Type</th><th>Ext</th><th>Files</th><th>Size</th></tr></thead><tbody>${groups}</tbody></table>` : '<p class="hint">No files in that folder.</p>'}
    ${aircraft ? `<h4>Aircraft and liveries</h4><ul class="sim-list">${aircraft}</ul>` : ''}
    ${sim.unsupportedCount ? `<p class="hint">${sim.unsupportedCount} compiled file${sim.unsupportedCount === 1 ? ' is' : 's are'} recognised but cannot be converted (for example .bgl and .spb).</p>` : ''}
    <div class="modal-actions left">
      <button class="btn" id="btn-sim-plans">Add the flight plans</button>
      <button class="btn" id="btn-sim-textures">Textures → PNG</button>
      <button class="btn ghost" id="btn-sim-all">Add everything convertible</button>
    </div>`;

  const plans = (sim.plans || []).map((p) => p.path);
  const textures = (sim.textures || []).map((p) => p.path);
  $('btn-sim-plans').addEventListener('click', () => addSimPaths(plans, 'pln'));
  $('btn-sim-textures').addEventListener('click', () => addSimPaths(textures, 'png'));
  $('btn-sim-all').addEventListener('click', () =>
    addSimPaths([...plans, ...(sim.savedFlights || []).map((f) => f.path), ...textures], 'png')
  );
}

async function addSimPaths(paths, target) {
  if (!paths.length) {
    toast('Nothing to add', 'That folder holds none of those files.', 'bad');
    return;
  }
  $('sim-modal').classList.add('hidden');
  await addPaths(paths);
  if (target && state.info.formats.some((f) => f.ext === target)) {
    state.globalTarget = target;
    renderGlobalTargets();
    applyGlobalTarget();
  }
  toast('Added from the simulator folder', `${paths.length} file${paths.length === 1 ? '' : 's'} in the queue.`, 'ok');
}

// ---------------------------------------------------------------------------
// livery resizer
// ---------------------------------------------------------------------------

function openResize() {
  $('resize-modal').classList.remove('hidden');
  $('resize-result').innerHTML = '';
  const queued = resizeCandidates().length;
  $('resize-hint').textContent = queued
    ? `${queued} picture${queued === 1 ? '' : 's'} in the queue`
    : 'The queue holds no pictures — choose files instead.';
  if (!queued) $('resize-scope').value = 'choose';
}

function resizeCandidates() {
  return state.items
    .filter((i) => i.kind !== 'sequence' && i.format && (i.category === 'image' || i.format === 'dds'))
    .map((i) => i.path);
}

async function runResize() {
  const scope = $('resize-scope').value;
  let paths = scope === 'queue' ? resizeCandidates() : [];
  if (scope === 'choose') {
    const picked = await window.omnicast.pickFiles().catch(() => []);
    paths = (picked || []).map((p) => p.path).filter(Boolean);
  }
  if (!paths.length) {
    toast('No pictures', 'Add pictures to the queue, or choose files first.', 'bad');
    return;
  }

  const button = $('btn-resize-run');
  button.disabled = true;
  button.textContent = 'Resizing…';
  $('resize-result').innerHTML = '';

  const res = await window.omnicast
    .resizeImages({
      paths,
      size: Number($('resize-size').value) || 2048,
      format: $('resize-format').value,
      outputDir: state.outputDir || '',
    })
    .catch(() => null);

  button.disabled = false;
  button.textContent = 'Resize';

  if (!res) {
    $('resize-result').innerHTML = '<div class="inspect-warn">The pictures could not be resized.</div>';
    return;
  }
  const done = res.done || [];
  const failed = res.failed || [];
  $('resize-result').innerHTML = `
    <p class="hint">${done.length} resized${failed.length ? `, ${failed.length} left alone` : ''}.</p>
    <ul class="sim-list">${done
      .slice(0, 8)
      .map((d) => `<li><b>${esc(basename(d.output))}</b><span class="hint">${esc(basename(d.input))}</span></li>`)
      .join('')}</ul>
    ${failed.length ? `<div class="inspect-warn">${failed.map((f) => esc(`${basename(f.path)}: ${f.error}`)).join('<br>')}</div>` : ''}
    ${done[0] ? `<div class="modal-actions"><button class="btn" id="btn-resize-reveal">Show the folder</button></div>` : ''}`;
  if (done[0]) $('btn-resize-reveal').addEventListener('click', () => window.omnicast.reveal(done[0].output));

  for (const d of done) log('ok', `Resized ${basename(d.input)} → ${basename(d.output)}`);
  for (const f of failed) log('bad', `Resize ${basename(f.path)}: ${f.error}`);
  toast('Livery resizer', `${done.length} picture${done.length === 1 ? '' : 's'} written.`, done.length ? 'ok' : 'bad');
}

// ---------------------------------------------------------------------------
// kneeboard builder
// ---------------------------------------------------------------------------

function openKneeboard() {
  $('kneeboard-modal').classList.remove('hidden');
  $('kneeboard-result').innerHTML = '';
  if (!state.kneeboardItems.length) useQueueForKneeboard();
  else renderKneeboardItems();
}

function useQueueForKneeboard() {
  state.kneeboardItems = state.items.filter((i) => i.kind !== 'sequence' && i.path).map((i) => i.path);
  renderKneeboardItems();
}

async function addKneeboardFiles() {
  const picked = await window.omnicast.pickFiles().catch(() => []);
  for (const p of picked || []) {
    if (p.path && !state.kneeboardItems.includes(p.path)) state.kneeboardItems.push(p.path);
  }
  renderKneeboardItems();
}

function renderKneeboardItems() {
  const list = $('kneeboard-items');
  if (!state.kneeboardItems.length) {
    list.innerHTML = '<span class="hint">No pages yet. Add files, or use the queue.</span>';
    return;
  }
  list.innerHTML = state.kneeboardItems
    .map((p, i) => `<span class="kb-item">${esc(basename(p))}<button class="kb-remove" data-index="${i}" title="Remove this page">✕</button></span>`)
    .join('');
  for (const button of list.querySelectorAll('.kb-remove')) {
    button.addEventListener('click', () => {
      state.kneeboardItems.splice(Number(button.dataset.index), 1);
      renderKneeboardItems();
    });
  }
  $('kneeboard-hint').textContent = `${state.kneeboardItems.length} page${state.kneeboardItems.length === 1 ? '' : 's'}`;
}

async function buildKneeboardPdf() {
  if (!state.kneeboardItems.length) {
    toast('No pages', 'Add files to the kneeboard first.', 'bad');
    return;
  }
  const title = $('kneeboard-title').value.trim() || 'Flight kneeboard';
  const safeTitle = title.replace(/[<>:"/\\|?*]/g, '_').slice(0, 60);
  const output = await window.omnicast
    .pickSave({
      title: 'Save the kneeboard',
      defaultPath: `${state.outputDir || state.info.documentsDir}/${safeTitle}.pdf`,
    })
    .catch(() => null);
  if (!output) return;

  const button = $('btn-kneeboard-build');
  button.disabled = true;
  button.textContent = 'Building…';
  const res = await window.omnicast
    .buildKneeboard({ paths: state.kneeboardItems, output, title, pageSize: $('kneeboard-page').value })
    .catch(() => null);
  button.disabled = false;
  button.textContent = 'Build the PDF';

  if (!res || res.ok === false) {
    $('kneeboard-result').innerHTML = `<div class="inspect-warn">${esc(res?.error || 'The kneeboard could not be built.')}</div>`;
    return;
  }
  $('kneeboard-result').innerHTML = `<p class="hint">${res.pages} page${res.pages === 1 ? '' : 's'} written to ${esc(output)}</p>
    <div class="modal-actions"><button class="btn" id="btn-kneeboard-open">Open it</button></div>`;
  $('btn-kneeboard-open').addEventListener('click', () => window.omnicast.openPath(output));
  log('ok', `Kneeboard built: ${basename(output)} (${res.pages} pages).`);
  toast('Kneeboard built', `${res.pages} pages`, 'ok');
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

init().catch((err) => {
  document.body.innerHTML = `<pre style="padding:24px;color:#f87171">Failed to start Omnicast:\n${esc(err.stack || err.message)}</pre>`;
});
