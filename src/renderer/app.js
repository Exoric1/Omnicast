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

// Compact rows: a denser queue for large batches, chosen in the View menu.
const COMPACT_KEY = 'omnicast.compactRows';

function applyCompactRows(on) {
  const next = Boolean(on);
  document.body.classList.toggle('compact', next);
  const item = $('view-compact-rows');
  if (item) item.setAttribute('aria-checked', next ? 'true' : 'false');
  try {
    localStorage.setItem(COMPACT_KEY, next ? '1' : '0');
  } catch {
    /* storage unavailable: the choice just will not persist */
  }
  return next;
}

function initCompactRows() {
  let saved = null;
  try {
    saved = localStorage.getItem(COMPACT_KEY);
  } catch {
    saved = null;
  }
  applyCompactRows(saved === '1');
}

initCompactRows();

const SETTINGS_DEFAULTS = {
  concurrency: 2,
  defaultOutputDir: '',
  lastOutputDir: '',
  askWhereToSave: false,
  conflictBehavior: 'rename',
  imageQuality: 90,
  pdfCompression: 'high',
  keepExif: false,
  minimizeToTray: false,
  showUpdatePrompt: true,
  textEncoding: 'utf8',
  lineEnding: 'lf',
};

const state = {
  info: null,
  items: [],
  globalTarget: '',
  outputDir: '',
  conflict: 'rename',
  settings: { ...SETTINGS_DEFAULTS },
  options: {
    keepMetadata: false,
    pdfCompression: 'high',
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
const pendingRecentEntries = [];
const previewCache = new Map();
const previewPending = new Set();
let loadingCount = 0;
let lastFocusedBeforeModal = null;
let lastErrorReportedAt = 0;

// ---------------------------------------------------------------------------
// boot
// ---------------------------------------------------------------------------

async function init() {
  // Controls first: the window is already on screen, so nothing waits for the
  // catalogue, the settings file or a probe. That is what makes a restart feel
  // instant instead of showing a dead frame.
  wireEvents();
  wireModalA11y();
  wireErrorScreen();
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
  $('about-version').textContent = `Version ${state.info.version}`;
  renderAboutEngines();

  log('info', 'Omnicast ready.');
  window.omnicast.usable?.()?.catch?.(() => {});

  // Everything below lands whenever it lands, and updates its own part of the
  // window when it does.
  refreshDependencies();
  refreshRecent();
  loadSettings();
  restoreSession().catch?.(() => {});
}

/** Bring back the queue after the app was killed mid-batch. */
async function restoreSession() {
  if (typeof window.omnicast.restoreSession !== 'function') return;
  const res = await window.omnicast.restoreSession().catch(() => null);
  if (!res || !res.ok || !Array.isArray(res.items) || !res.items.length) return;

  const globalOut = typeof res.ui?.outputDir === 'string' ? res.ui.outputDir : '';
  if (globalOut && !state.outputDir) setOutputDir(globalOut, { fromSettings: true });

  let added = 0;
  for (const raw of res.items) {
    if (!raw || !raw.path) continue;
    if (state.items.some((i) => i.path === raw.path && i.kind === 'file')) continue;
    let item = itemFrom(raw);
    if (Array.isArray(raw.inputPaths) && raw.inputPaths.length > 1) {
      const label = String(raw.format || '').toUpperCase();
      item.kind = 'sequence';
      item.sequence = raw.inputPaths;
      item.name = `${raw.inputPaths.length} ${label} images`;
      item.formatLabel = `${label} sequence`;
      item.category = 'image';
      item.detectedBy = 'sequence';
    }
    const saved = raw.restored || {};
    item.target = raw.saveTarget && item.targets.some((t) => t.ext === raw.saveTarget) ? raw.saveTarget : '';
    const itemOut = raw.jobOutputDir || '';
    if (itemOut && itemOut !== globalOut) item.restoredOutputDir = itemOut;
    item.status = 'ready';
    item.progress = 0;
    item.outputs = [];
    item.plan = [];
    item.error = null;
    if (saved.status === 'done' && Array.isArray(saved.outputs) && saved.outputs.length) {
      item.status = 'done';
      item.progress = 1;
      item.outputs = saved.outputs;
      item.plan = saved.plan || [];
    } else if (saved.status === 'skipped') {
      item.status = 'skipped';
      item.error = saved.error || 'Skipped — a file with that name already exists.';
    } else if (saved.status === 'error') {
      item.status = 'error';
      item.error = saved.error || raw.error || 'Conversion failed.';
    } else if (raw.error) {
      item.status = 'error';
      item.error = raw.error;
    }
    state.items.push(item);
    added += 1;
  }
  if (!added) return;
  if (res.notice) {
    setQueueNotice(res.notice, 'info');
    log('info', res.notice);
  }
  renderQueue();
  renderGlobalTargets();
  renderOptions();
  updateStatus();
}

function wireEvents() {
  $('btn-add').addEventListener('click', addViaDialog);
  wireNav();
  wireSettings();
  wireTools();
  wireRecent();
  wireDataControls();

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

  // --- folders, presets, settings ------------------------------------------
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
    queueLastOutputDirSave(state.outputDir);
  });

  // This control is a per-batch choice; the saved default stays in Settings.
  $('conflict').addEventListener('change', (e) => {
    state.conflict = e.target.value;
  });

  $('formats-modal').addEventListener('click', (e) => {
    if (e.target.id === 'formats-modal') $('formats-modal').classList.add('hidden');
  });

  wireDragAndDrop();

  document.addEventListener('keydown', (e) => {
    if (e.key === 'F11') {
      e.preventDefault();
      window.omnicast.zoom?.('fullscreen');
      return;
    }
    if (e.key === 'Escape') {
      if (!closeTopModal() && state.busy) cancelConversion();
    }
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      startConversion();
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
      if (e.shiftKey) chooseOutputDir();
      else addViaDialog();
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
    case 'open-output':
      openOutputFolder();
      break;
    case 'compact-rows':
      applyCompactRows(!document.body.classList.contains('compact'));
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
    case 'settings':
      openSettings();
      break;
    case 'about':
      openAbout();
      break;
    case 'inspect':
      inspectViaDialog();
      break;
    case 'pdf':
      openPdf();
      break;
    case 'images':
      openImages();
      break;
    case 'bundle':
      openBundle();
      break;
    case 'totext':
      openTextTool();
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

/** The menu items a keyboard user can reach right now (expanded groups only). */
function menuItems(menu) {
  return [...menu.querySelectorAll('[role="menuitem"], [role="menuitemcheckbox"]')].filter((el) => el.offsetParent !== null);
}

/** Open or close one group inside a menu, keeping aria-expanded in step. */
function setMenuGroup(button, open) {
  const sub = button.nextElementSibling;
  if (!sub || !sub.classList.contains('nav-sub')) return;
  button.setAttribute('aria-expanded', open ? 'true' : 'false');
  sub.classList.toggle('hidden', !open);
}

function closeMenuGroups(menu) {
  menu.querySelectorAll('.nav-group-btn').forEach((button) => setMenuGroup(button, false));
}

function wireNav() {
  document.querySelectorAll('.nav-pop .nav-group-btn').forEach((button) => {
    button.addEventListener('click', (e) => {
      e.stopPropagation();
      const menu = button.closest('.nav-pop');
      const open = button.getAttribute('aria-expanded') !== 'true';
      closeMenuGroups(menu);
      setMenuGroup(button, open);
    });
  });
  for (const [name, buttonId] of Object.entries(NAV_BUTTONS)) {
    const button = $(buttonId);
    const menu = $(`${buttonId}-menu`);
    if (!button || !menu) continue;
    button.addEventListener('click', (e) => {
      e.stopPropagation();
      const open = !menu.classList.contains('hidden');
      closeMenus();
      if (!open) {
        closeMenuGroups(menu);
        menu.classList.remove('hidden');
        button.setAttribute('aria-expanded', 'true');
        if (name === 'file') renderFileTab(true);
      }
    });
    button.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      e.preventDefault();
      closeMenus();
      closeMenuGroups(menu);
      menu.classList.remove('hidden');
      button.setAttribute('aria-expanded', 'true');
      if (name === 'file') renderFileTab(true);
      const items = menuItems(menu);
      (e.key === 'ArrowDown' ? items[0] : items[items.length - 1])?.focus();
    });
    menu.addEventListener('keydown', (e) => {
      const items = menuItems(menu);
      if (!items.length) return;
      const index = items.indexOf(document.activeElement);
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        items[(index + 1) % items.length].focus();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        items[(index - 1 + items.length) % items.length].focus();
      } else if (e.key === 'ArrowRight') {
        const group = document.activeElement?.closest?.('.nav-group-btn');
        if (group) {
          e.preventDefault();
          setMenuGroup(group, true);
          const first = menuItems(menu).find((el) => el.closest('.nav-sub') === group.nextElementSibling);
          if (first) first.focus();
        }
      } else if (e.key === 'ArrowLeft') {
        const sub = document.activeElement?.closest?.('.nav-sub');
        const group = sub?.previousElementSibling;
        if (group && group.classList.contains('nav-group-btn')) {
          e.preventDefault();
          setMenuGroup(group, false);
          group.focus();
        }
      } else if (e.key === 'Home') {
        e.preventDefault();
        items[0].focus();
      } else if (e.key === 'End') {
        e.preventDefault();
        items[items.length - 1].focus();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        closeMenus();
        button.focus();
      } else if (e.key === 'Tab') {
        closeMenus();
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

function openOutputFolder() {
  const dir = String(state.outputDir || '').trim();
  if (!dir) {
    toast('No output folder', 'No output folder is chosen yet. Click Browse beside Save to.');
    return;
  }
  window.omnicast.openPath?.(dir).catch?.(() => {});
}

function closeMenus() {
  for (const [name, buttonId] of Object.entries(NAV_BUTTONS)) {
    const menu = $(`${buttonId}-menu`);
    if (menu) {
      menu.classList.add('hidden');
      closeMenuGroups(menu);
    }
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

function showLoading(text = 'Reading files…') {
  loadingCount += 1;
  const el = $('loading-state');
  if (!el) return;
  if (text) $('loading-text').textContent = text;
  el.classList.remove('hidden');
}

function hideLoading() {
  loadingCount = Math.max(0, loadingCount - 1);
  if (!loadingCount) $('loading-state')?.classList.add('hidden');
}

function setQueueNotice(message, kind = '') {
  const el = $('queue-notice');
  if (!el) return;
  if (!message) {
    el.className = 'queue-notice hidden';
    el.textContent = '';
    return;
  }
  el.className = `queue-notice ${kind}`.trim();
  el.textContent = message;
  el.classList.remove('hidden');
}

async function addViaDialog() {
  showLoading('Reading files…');
  try {
    const items = await window.omnicast.pickFiles();
    if (items && items.length) await ingest(items);
  } catch (err) {
    reportUiError('Could not add files', err?.message || 'The file picker could not read those files.');
    toast('Could not add files', 'Those files could not be read. Check that they still exist, then try again.', 'bad');
  } finally {
    hideLoading();
  }
}

async function addPaths(paths) {
  if (!paths || !paths.length) return;
  showLoading('Reading files…');
  try {
    const items = await window.omnicast.addPaths(paths);
    if (Array.isArray(items)) await ingest(items);
  } catch (err) {
    reportUiError('Could not add files', err?.message || 'Those files could not be read.');
    toast('Could not add files', 'Those files could not be read. Check that they still exist, then try again.', 'bad');
  } finally {
    hideLoading();
  }
}

async function chooseOutputDir() {
  const dir = await window.omnicast.pickFolder(state.outputDir || state.info.downloadsDir);
  if (dir) setOutputDir(dir);
}

let lastOutputDirTimer = null;

/** Save the chosen output folder after a short pause, so the next launch opens there. */
function queueLastOutputDirSave(dir) {
  const clean = dir || '';
  state.settings.lastOutputDir = clean;
  if (lastOutputDirTimer) clearTimeout(lastOutputDirTimer);
  lastOutputDirTimer = setTimeout(() => {
    lastOutputDirTimer = null;
    window.omnicast.setSettings?.({ lastOutputDir: state.settings.lastOutputDir || '' }).catch?.(() => {});
  }, 250);
}

function setOutputDir(dir, options = {}) {
  const clean = dir || '';
  const changed = state.outputDir !== clean;
  state.outputDir = clean;
  $('outdir').value = state.outputDir;
  $('btn-reset-out').classList.toggle('hidden', state.outputDir === '');
  updateStatus();
  if (!options.fromSettings && changed) queueLastOutputDirSave(clean);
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

  for (let index = 0; index < items.length; index += 1) {
    const raw = items[index];
    if (!raw || !raw.path) continue;
    // Let the window repaint on a huge drop instead of freezing while rows are built.
    if (index > 0 && index % 100 === 0) await new Promise((resolve) => setTimeout(resolve, 0));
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

  if (added) setQueueNotice('');

  if (fromDisc) {
    log('info', `Picked the main movie out of ${fromDisc} disc folder${fromDisc === 1 ? '' : 's'}.`);
  }

  if (added) {
    log('info', `Added ${added} file${added === 1 ? '' : 's'}${skipped ? `, ${skipped} already queued` : ''}.`);
  } else if (skipped) {
    log('info', `${skipped} file${skipped === 1 ? '' : 's'} already in the queue.`);
  }

  // A drop that changes nothing still needs an answer: without it the same
  // file can be dropped again and again with no sign that it was already there.
  if (!added && skipped && !folders.length) {
    toast('Already in the queue', `${skipped} file${skipped === 1 ? ' is' : 's are'} already in the list; nothing was added.`);
  } else if (added && skipped) {
    toast('Files added', `${added} added; ${skipped} already in the queue.`, 'ok');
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
  showLoading('Reading folder…');
  let res = null;
  try {
    res = await window.omnicast.scanFolder({ dir, target: state.globalTarget, keepTree: state.keepTree }).catch(() => null);
  } finally {
    hideLoading();
  }
  if (!res || res.error) {
    const message = res?.error || 'The folder could not be read. It may have been moved, or you may not have permission to open it.';
    setQueueNotice(message, 'bad');
    log('bad', message);
    toast('Could not read that folder', message, 'bad');
    return;
  }
  const before = state.items.length;
  for (let index = 0; index < (res.files || []).length; index += 1) {
    if (index > 0 && index % 100 === 0) await new Promise((resolve) => setTimeout(resolve, 0));
    const file = res.files[index];
    if (state.items.some((i) => i.path === file.path)) continue;
    state.items.push(itemFrom({ ...file, root: res.root }));
  }
  const added = state.items.length - before;

  if (res.truncated) {
    log('bad', 'That folder holds more than 5000 files; the rest were left out.');
  }
  if (!added) {
    const skipped = res.skipped || [];
    const reasonText = skipped.slice(0, 3).map((s) => `${s.name}: ${s.reason}`).join(' · ');
    const empty = !(res.files || []).length;
    const message = empty
      ? `This folder has no files Omnicast can convert.${reasonText ? ` ${reasonText}` : ''}`
      : 'Every file in that folder is already in the queue.';
    setQueueNotice(message, 'info');
    toast(empty ? 'That folder has no convertible files' : 'Nothing new in that folder', message, 'bad');
    // The reasons are still worth showing: an empty result is often one big
    // file format the app refuses.
    for (const s of skipped.slice(0, 3)) log('bad', `${s.name}: ${s.reason}`);
    return;
  }
  setQueueNotice('');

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

/** Put the saved preference values into the controls and apply them at once. */
function applySettingsSlice(data, initial = false) {
  if (!data || typeof data !== 'object') return;
  const before = state.settings;
  const next = { ...state.settings };
  for (const key of Object.keys(SETTINGS_DEFAULTS)) {
    if (key in data) next[key] = data[key];
  }
  state.settings = next;

  state.concurrency = Math.min(8, Math.max(1, Number(next.concurrency) || 2));
  if ($('concurrency')) $('concurrency').value = String(state.concurrency);
  state.conflict = next.conflictBehavior;
  if ($('conflict')) $('conflict').value = state.conflict;
  state.options.encoding = next.textEncoding;
  state.options.lineEnding = next.lineEnding;
  state.options.quality = Number(next.imageQuality) || 90;
  state.options.pdfCompression = next.pdfCompression;
  state.options.keepMetadata = Boolean(next.keepExif);

  // The default output folder takes effect straight away. On a later settings
  // save it only overrides the field when the default itself changed.
  if (Object.prototype.hasOwnProperty.call(data, 'defaultOutputDir')) {
    if (initial) {
      if (next.defaultOutputDir) setOutputDir(next.defaultOutputDir, { fromSettings: true });
      else if (next.lastOutputDir && !state.outputDir) setOutputDir(next.lastOutputDir, { fromSettings: true });
    } else if (before.defaultOutputDir !== next.defaultOutputDir) {
      setOutputDir(next.defaultOutputDir || '');
    }
  } else if (initial && next.lastOutputDir && !state.outputDir) {
    setOutputDir(next.lastOutputDir, { fromSettings: true });
  }

  renderSettingsControls();
  applyTextDefaults();
  if (state.info) {
    renderGlobalTargets();
    renderOptions();
    renderUpdate();
  }
  if (initial) renderPresets();
}

function renderSettingsControls() {
  const s = state.settings;
  if ($('set-default-outdir')) $('set-default-outdir').value = s.defaultOutputDir || '';
  if ($('set-ask-save')) $('set-ask-save').checked = Boolean(s.askWhereToSave);
  if ($('set-conflict')) $('set-conflict').value = s.conflictBehavior;
  if ($('set-image-quality')) $('set-image-quality').value = String(s.imageQuality);
  if ($('set-pdf-compression')) $('set-pdf-compression').value = s.pdfCompression;
  if ($('set-keep-exif')) $('set-keep-exif').checked = Boolean(s.keepExif);
  if ($('set-minimize-tray')) $('set-minimize-tray').checked = Boolean(s.minimizeToTray);
  if ($('set-show-update')) $('set-show-update').checked = s.showUpdatePrompt !== false;
  if ($('set-encoding')) $('set-encoding').value = s.textEncoding;
  if ($('set-eol')) $('set-eol').value = s.lineEnding;
  if ($('images-strip')) $('images-strip').checked = !s.keepExif;
}

/** Save one preference and make it take effect in this window now. */
function changeSetting(patch) {
  state.settings = { ...state.settings, ...patch };
  for (const key of Object.keys(patch)) {
    if (key === 'textEncoding') state.options.encoding = patch[key];
    if (key === 'lineEnding') state.options.lineEnding = patch[key];
    if (key === 'imageQuality') state.options.quality = Number(patch[key]) || 90;
    if (key === 'pdfCompression') state.options.pdfCompression = patch[key];
    if (key === 'keepExif') state.options.keepMetadata = Boolean(patch[key]);
    if (key === 'conflictBehavior') state.conflict = patch[key];
    if (key === 'defaultOutputDir') setOutputDir(patch[key] || '');
    if (key === 'lastOutputDir') state.settings.lastOutputDir = patch[key];
  }
  if ($('conflict') && 'conflictBehavior' in patch) $('conflict').value = patch.conflictBehavior;
  if ($('images-strip') && 'keepExif' in patch) $('images-strip').checked = !patch.keepExif;
  renderSettingsControls();
  applyTextDefaults();
  if (state.info) {
    renderOptions();
    renderUpdate();
  }
  window.omnicast.setSettings?.(patch).catch?.(() => {});
}

/** Read what was saved last time: presets, preferences, text defaults. */
async function loadSettings() {
  const bridge = window.omnicast;
  if (typeof bridge.settings !== 'function') {
    renderPresets();
    return;
  }
  try {
    const data = await bridge.settings();
    state.presets = data.presets || [];
    applySettingsSlice(data, true);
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
    if (next && Object.keys(SETTINGS_DEFAULTS).some((key) => key in next)) {
      applySettingsSlice(next, false);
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

  const allCan = !state.items.length || state.items.every((item) => item.targets.some((t) => t.ext === preset.target));
  const label = preset.target.toUpperCase();
  if (allCan) {
    state.globalTarget = preset.target;
    for (const item of state.items) item.target = preset.target;
  } else {
    state.globalTarget = '';
  }

  renderGlobalTargets();
  renderQueue();
  renderOptions();
  updateGlobalHint();
  updateStatus();

  if (allCan) {
    log('info', `Preset "${preset.name}": ${state.items.length} file${state.items.length === 1 ? '' : 's'} set to ${label}.`);
    toast(`Preset: ${preset.name}`, `${state.items.length} file${state.items.length === 1 ? '' : 's'} → ${label}`, 'ok');
  } else {
    log('bad', `Preset "${preset.name}": not every file in the queue can become ${label}. The targets were left alone.`);
    toast(`Preset: ${preset.name}`, `Not every file can become ${label}. Nothing was changed.`, 'bad');
  }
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

// ---------------------------------------------------------------------------
// target selection
// ---------------------------------------------------------------------------

/**
 * Only the targets every queued file can really reach.
 *
 * A mixed selection therefore never offers a format that would fail on one of
 * its files or silently leave it out. With one file this is just that file's
 * own target list.
 */
function commonTargets() {
  if (!state.items.length) return [];
  const first = state.items[0].targets || [];
  return first.filter((t) => state.items.every((item) => (item.targets || []).some((x) => x.ext === t.ext)));
}

function canReachTarget(ext) {
  return Boolean(ext) && state.items.length > 0 && state.items.every((i) => (i.targets || []).some((t) => t.ext === ext));
}

function reachCount(ext) {
  return canReachTarget(ext) ? state.items.length : 0;
}

function renderGlobalTargets() {
  const select = $('target');
  const previous = state.globalTarget;
  const hasItems = state.items.length > 0;
  const source = hasItems ? commonTargets() : state.info.formats;

  const groups = new Map();
  for (const t of source) {
    if (!groups.has(t.cat)) groups.set(t.cat, []);
    groups.get(t.cat).push(t);
  }

  let html = hasItems && !source.length ? '<option value="">No common format</option>' : '<option value="">Choose a format…</option>';
  // Keep the same order the queued files' target lists use, so every file's
  // own dropdown and the shared toolbar dropdown read the same way.
  for (const [cat, list] of groups.entries()) {
    html += `<optgroup label="${esc(CATEGORY_LABELS[cat] || cat)}">`;
    for (const t of list) {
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
  select.disabled = state.busy || (hasItems && !source.length);

  updateGlobalHint();
}

function updateGlobalHint() {
  const hint = $('common-hint');
  if (!state.items.length) {
    hint.textContent = state.globalTarget ? 'No files in the queue yet — add files first.' : '';
    return;
  }
  const common = commonTargets();
  if (!state.globalTarget) {
    hint.textContent = common.length
      ? `${common.length} format${common.length === 1 ? '' : 's'} supported by all ${state.items.length} files`
      : `No format is supported by all ${state.items.length} files`;
    return;
  }
  const label = state.globalTarget.toUpperCase();
  hint.textContent = canReachTarget(state.globalTarget)
    ? `all ${state.items.length} files can become ${label}`
    : `No common format: choose one every file supports`;
}

/** Push the chosen format onto every file. Only a common target gets here. */
function applyGlobalTarget() {
  if (state.globalTarget) {
    const label = state.globalTarget.toUpperCase();
    if (!state.items.length) {
      log('info', `No files in the queue yet — add a file or folder first, then choose a format.`);
      state.globalTarget = '';
    } else if (!canReachTarget(state.globalTarget)) {
      log('bad', `Not every file can become ${label}. Pick a format every file supports.`);
      state.globalTarget = '';
    } else {
      for (const item of state.items) item.target = state.globalTarget;
      log('info', `Target .${state.globalTarget}: all ${state.items.length} file${state.items.length === 1 ? '' : 's'} set.`);
    }
  }
  renderGlobalTargets();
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
  // One way to add files while the empty panel is on screen: the panel itself.
  $('btn-add').classList.toggle('hidden', !has);

  $('queue-count').textContent = `${state.items.length} file${state.items.length === 1 ? '' : 's'}`;
  renderQueueSummary();
  updateQuickActions();

  if (!has) {
    list.innerHTML = '';
    renderFileTab(!$('nav-file-menu').classList.contains('hidden'));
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
    // A quick way to check a file without aiming for the small Inspect icon.
    li.addEventListener('dblclick', (e) => {
      if (e.target.closest('button, select, input, a')) return;
      if (item.kind !== 'sequence' && item.path) showInspect(item.path);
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
    select.title = select.options[select.selectedIndex]?.text || 'Choose a format for this file';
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
  renderFileTab(!$('nav-file-menu').classList.contains('hidden'));
  updateStatus();
}

// ---------------------------------------------------------------------------
// the File tab: what each loaded file is and what it can become
// ---------------------------------------------------------------------------

function previewHtml(preview) {
  if (!preview) return '<span class="thumb-wait">…</span>';
  if (preview.kind === 'image' && preview.dataUrl) {
    return `<img src="${esc(preview.dataUrl)}" alt="" />`;
  }
  if (preview.kind === 'text') {
    return `<pre>${esc(String(preview.text || '').slice(0, 180))}</pre>`;
  }
  if (preview.kind === 'document' || preview.kind === 'media') {
    return `<span class="thumb-label">${esc(preview.label || '')}${
      preview.text ? `<small>${esc(String(preview.text).slice(0, 70))}</small>` : ''
    }</span>`;
  }
  return `<span class="thumb-label">${esc(preview.label || 'No preview')}</span>`;
}

function updatePreviewSlot(filePath, preview) {
  for (const slot of document.querySelectorAll('.file-thumb')) {
    if (slot.dataset.preview === filePath) slot.innerHTML = previewHtml(preview);
  }
}

function loadPreview(filePath) {
  if (previewCache.has(filePath) || previewPending.has(filePath)) return;
  if (typeof window.omnicast.previewFile !== 'function') {
    previewCache.set(filePath, { ok: true, kind: 'none', label: 'No preview' });
    return;
  }
  previewPending.add(filePath);
  window.omnicast
    .previewFile(filePath)
    .then((preview) => {
      previewCache.set(filePath, preview || { ok: true, kind: 'none', label: 'No preview' });
      updatePreviewSlot(filePath, previewCache.get(filePath));
    })
    .catch(() => {
      previewCache.set(filePath, { ok: true, kind: 'none', label: 'No preview' });
      updatePreviewSlot(filePath, previewCache.get(filePath));
    })
    .finally(() => previewPending.delete(filePath));
}

function renderFileTab(loadPreviews = false) {
  const list = $('file-tab-list');
  if (!list) return;
  const count = $('file-tab-count');
  if (count) count.textContent = state.items.length ? `${state.items.length} loaded` : '';
  if (!state.items.length) {
    list.innerHTML =
      '<div class="opt-empty">No files loaded yet. Add files from the top bar, then open this tab to see what each file is and what it can become.</div>';
    return;
  }

  list.innerHTML = state.items
    .map((item) => {
      const targets = item.targets || [];
      const shown = targets.slice(0, 8);
      const more = targets.length - shown.length;
      const preview = previewCache.get(item.path);
      return `<div class="file-card" data-id="${item.id}">
        <div class="file-thumb" data-preview="${esc(item.path)}">${previewHtml(preview)}</div>
        <div class="file-card-body">
          <div class="file-card-name" title="${esc(item.path)}">${esc(item.name)}</div>
          <div class="file-card-meta"><span class="tag">${esc(item.formatLabel || 'Unknown')}</span><span>${humanSize(item.size)}</span>${
            item.kind === 'sequence' ? `<span>${item.sequence?.length || 0} frames</span>` : ''
          }</div>
          <div class="file-card-targets">${
            shown.length
              ? shown
                  .map(
                    (t) =>
                      `<span class="chip tiny" title="${esc(t.engines ? t.engines.join(' → ') : '')}">.<b>${esc(t.ext)}</b></span>`
                  )
                  .join('') + (more > 0 ? `<span class="hint">+${more} more</span>` : '')
              : `<span class="hint">${esc(item.unsupported || 'No conversions available')}</span>`
          }</div>
        </div>
        <div class="file-card-actions">
          ${item.kind !== 'sequence' && item.path ? `<button class="btn ghost small" data-inspect-path="${esc(item.path)}">Inspect</button>` : ''}
        </div>
      </div>`;
    })
    .join('');

  for (const button of list.querySelectorAll('[data-inspect-path]')) {
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      showInspect(button.dataset.inspectPath);
    });
  }

  if (loadPreviews) {
    for (const item of state.items) {
      if (item.kind !== 'sequence' && item.path) loadPreview(item.path);
    }
  }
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
  if (item.status === 'error') {
    const full = item.error || 'Conversion failed.';
    return `<span class="bad" title="${esc(full)}" aria-label="${esc(full)}">${esc(short(full, 40))}</span>`;
  }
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
  b.type = 'button';
  b.className = 'icon-btn';
  b.textContent = glyph;
  b.title = title;
  b.setAttribute('aria-label', title);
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
        ['cover', 'Fill the box, crop the extra'],
        ['stretch', 'Stretch to the exact size'],
        ['outside', 'Cover the box without cropping'],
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
    rows.push('<div class="hint">Used for every text, config and data file Omnicast writes. Input files are read in any common encoding.</div>');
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

  // Ask where to save once per batch when that preference is on.
  if (state.settings.askWhereToSave) {
    const dir = await window.omnicast
      .pickFolder(state.outputDir || state.settings.defaultOutputDir || state.info.downloadsDir)
      .catch(() => null);
    if (!dir) return;
    setOutputDir(dir);
  }

  await runItems(pending);
}

/** Where one file's result goes, honouring the folder tree. */
function outputDirForItem(item) {
  if (item.restoredOutputDir) return item.restoredOutputDir;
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
    pdfCompression: state.settings.pdfCompression || 'high',
    keepMetadata: Boolean(state.settings.keepExif),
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
  // Patch the existing rows instead of rebuilding every target dropdown: on a
  // 200-file queue a full rebuild is a visible freeze at both ends of the run.
  for (const item of pending) patchItemRow(item);
  renderQueueSummary();
  updateQuickActions();
  updateStatus();
  $('batch-summary').classList.add('hidden');

  $('progress-wrap').classList.remove('hidden');
  setProgress(0, 'Starting…', `${pending.length} file${pending.length === 1 ? '' : 's'}`);

  const byId = new Map(pending.map((i) => [i.id, i]));
  const started = Date.now();
  let etaSmooth = null;

  const repaintTotal = () => {
    // A failed or skipped file is finished: it counts toward the bar at once,
    // so the percent and "N of M files finished" never disagree.
    const finished = pending.filter((i) => i.status === 'done' || i.status === 'error' || i.status === 'skipped').length;
    const busy = pending.filter((i) => i.status === 'busy');
    const partial = pending.reduce(
      (sum, i) =>
        sum +
        (i.status === 'done' || i.status === 'error' || i.status === 'skipped'
          ? 1
          : i.status === 'busy'
            ? Number(i.progress) || 0
            : 0),
      0
    );
    const fraction = pending.length ? partial / pending.length : 0;
    const left = busy.length;

    // Time left comes from real work only: a file that failed in 10ms must not
    // make the remaining files look almost done.
    const workDone = pending.reduce(
      (sum, i) => sum + (i.status === 'done' ? 1 : i.status === 'busy' ? Number(i.progress) || 0 : 0),
      0
    );
    const workTotal = pending.filter((i) => i.status !== 'error' && i.status !== 'skipped').length;
    const workFraction = workTotal ? workDone / workTotal : 0;
    const elapsed = Date.now() - started;
    let etaMs = null;
    if (workFraction > 0.02 && workFraction < 1 && elapsed >= 600) {
      const raw = (elapsed / workFraction) * (1 - workFraction);
      etaSmooth = etaSmooth === null ? raw : etaSmooth * 0.3 + raw * 0.7;
      etaMs = etaSmooth;
    }

    const labelBits = [`${Math.round(fraction * 100)}% — ${finished} of ${pending.length} files finished`];
    if (etaMs !== null && etaMs >= 1000) labelBits.push(`about ${formatEta(etaMs)} left`);
    setProgress(
      fraction,
      labelBits.join(' · '),
      left > 1 ? `${left} converting at once` : left === 1 ? '1 converting' : ''
    );
  };
  // Keep the overall time left counting down between engine progress events.
  const etaTimer = setInterval(() => {
    if (state.busy) repaintTotal();
  }, 500);

  // Engine events can arrive in bursts (200 small files finishing together).
  // Keep the latest state per row and paint at most once per 40 ms instead of
  // rebuilding the queue summary for every single event.
  const progressQueue = new Map();
  const itemQueue = new Map();
  let liveTimer = 0;
  const flushLive = () => {
    liveTimer = 0;
    for (const item of progressQueue.values()) updateItemProgress(item);
    progressQueue.clear();
    for (const res of itemQueue.values()) {
      const item = byId.get(res.id);
      if (!item) continue;
      applyResult(item, res);
      patchItemRow(item);
    }
    itemQueue.clear();
    renderQueueSummary();
    repaintTotal();
  };
  const scheduleLive = () => {
    if (liveTimer) return;
    liveTimer = setTimeout(flushLive, 40);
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
    progressQueue.set(item.id, item);
    scheduleLive();
  });

  unsubscribeItem = window.omnicast.onItem((res) => {
    if (!res || res.id === null || res.id === undefined) return;
    if (!byId.has(res.id)) return;
    itemQueue.set(res.id, res);
    scheduleLive();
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
    outputDir: state.outputDir || '',
    failureLogDir: state.outputDir || pending.find((i) => i.root)?.root || '',
  };

  let response;
  try {
    response = await window.omnicast.start(payload);
  } catch (err) {
    window.omnicast?.reportError?.({ message: `Conversion request failed: ${err?.message || err}` })?.catch?.(() => {});
    response = {
      ok: false,
      error: 'The conversion could not start. Check the files and try again.',
      results: [],
      summary: null,
    };
  }
  clearInterval(etaTimer);
  if (liveTimer) clearTimeout(liveTimer);
  liveTimer = 0;
  progressQueue.clear();
  itemQueue.clear();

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
  for (const item of pending) patchItemRow(item);
  renderQueueSummary();
  updateQuickActions();
  updateStatus();
  if (!$('nav-file-menu').classList.contains('hidden')) renderFileTab(false);
  renderOptions();

  // One recent-list write for the whole batch, not one per completed file.
  const recentEntries = pendingRecentEntries.splice(0);
  if (recentEntries.length) {
    const saved =
      typeof window.omnicast.recentRememberMany === 'function'
        ? window.omnicast.recentRememberMany(recentEntries)
        : Promise.all(recentEntries.map((entry) => window.omnicast.recentRemember?.(entry)));
    saved?.then?.(() => refreshRecent())?.catch?.(() => {});
  }

  const summary = response.summary || null;
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  const left = summary ? summaryLeft(summary) : 0;
  const finishedCount = summary ? summaryFinished(summary) : 0;

  if (!summary && response.error) {
    log('bad', response.error);
    toast('Conversion failed', response.error, 'bad');
    showError('Conversion failed', response.error);
  }

  const sampleOutput = pending.filter((i) => i.status === 'done' && i.outputs?.length).flatMap((i) => i.outputs)[0] || null;
  if (summary && !opts.single) showSummary(summary, response.failureLog, { folder: state.outputDir || '', sampleOutput });

  if (summary && left > 0) {
    toast(
      'Batch stopped',
      `${summary.done} converted · ${left} left ready${summary.failed ? ` · ${summary.failed} failed` : ''}.`,
      summary.failed ? 'bad' : 'ok'
    );
    log(
      'info',
      `Batch stopped at your request: ${summary.done} converted, ${summary.skipped || 0} skipped, ${summary.failed} failed, ${left} left ready, ${seconds}s.`
    );
  } else if (summary && summary.done) {
    toast(
      `${summary.done} file${summary.done === 1 ? '' : 's'} converted`,
      `${summary.failed ? `${summary.failed} failed · ` : ''}${
        summary.skipped ? `${summary.skipped} skipped · ` : ''
      }finished in ${seconds}s`,
      summary.failed ? 'bad' : 'ok'
    );
    log(
      'info',
      `Batch complete: ${summary.done} converted, ${summary.skipped || 0} skipped, ${summary.failed} failed, ${seconds}s.`
    );
  } else if (summary && summary.failed) {
    toast('Nothing converted', 'Every file failed. See the activity log and the failure report.', 'bad');
  } else if (summary && summary.skipped && !summary.cancelled) {
    toast('Everything was skipped', `${summary.skipped} file${summary.skipped === 1 ? ' was' : 's were'} already converted.`, 'ok');
  }

  if (summary && left > 0) {
    const total = pending.length;
    const fraction = total ? finishedCount / total : 0;
    setProgress(
      fraction,
      `${Math.round(fraction * 100)}% — ${finishedCount} of ${total} files finished · stopped`,
      ''
    );
  } else {
    setProgress(1, '', '');
  }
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
    // Remember what this file became, so the recent bar can repeat it. During
    // a batch these are collected and saved once when the batch ends.
    const recentEntry = {
      path: item.path,
      name: item.name,
      format: item.format,
      target: item.target,
    };
    if (state.busy && typeof window.omnicast.recentRememberMany === 'function') {
      pendingRecentEntries.push(recentEntry);
    } else {
      window.omnicast.recentRemember?.(recentEntry)?.then?.(() => refreshRecent());
    }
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

/** Files that finished: converted, failed or skipped. Stopped files are not here. */
function summaryFinished(summary) {
  if (!summary) return 0;
  if (Number.isFinite(Number(summary.finished))) return Number(summary.finished);
  return (Number(summary.done) || 0) + (Number(summary.failed) || 0) + (Number(summary.skipped) || 0);
}

/** Files back in the queue as ready after a stop. */
function summaryLeft(summary) {
  if (!summary) return 0;
  if (summary.left !== undefined) return Math.max(0, Number(summary.left) || 0);
  return Math.max(0, Number(summary.cancelled) || 0);
}

/**
 * The end-of-batch summary: what worked, what did not, and where the failure
 * report is.
 */
function showSummary(summary, failureLog, where = {}) {
  const el = $('batch-summary');
  el.innerHTML = '';
  const left = summaryLeft(summary);
  const parts = [
    ['ok', `${summary.done} converted`],
    summary.skipped ? ['skip', `${summary.skipped} skipped`] : null,
    summary.failed ? ['bad', `${summary.failed} failed`] : null,
    left ? ['stop', `Stopped · ${left} left ready`] : null,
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

  // The next thing most people do after a batch is open the results. One
  // click here beats hunting for the row's small reveal button.
  if (summary.done && (where.folder || where.sampleOutput)) {
    const openFolder = document.createElement('button');
    openFolder.className = 'btn ghost small';
    openFolder.textContent = where.folder ? 'Open output folder' : 'Show converted file';
    openFolder.title = where.folder ? 'Open the folder with the converted files' : 'Show the converted file in its folder';
    openFolder.addEventListener('click', async () => {
      if (where.folder) {
        const res = await window.omnicast.openPath(where.folder).catch((err) => err?.message || 'The folder could not be opened.');
        if (res !== true) toast('Could not open folder', typeof res === 'string' ? res : 'Try opening the folder from File Explorer.', 'bad');
      } else if (where.sampleOutput) {
        window.omnicast.reveal?.(where.sampleOutput);
      }
    });
    el.appendChild(openFolder);
  }

  if (summary.failed) {
    const logOpen = document.createElement('button');
    logOpen.className = 'btn ghost small';
    logOpen.textContent = 'Open error log';
    logOpen.title = 'Open the local error log';
    logOpen.addEventListener('click', openLocalLog);
    el.appendChild(logOpen);
  }

  if (failureLog) {
    const open = document.createElement('button');
    open.className = 'btn ghost small';
    open.textContent = 'Open failure report';
    open.title = failureLog;
    open.addEventListener('click', () => window.omnicast.openPath(failureLog));
    el.appendChild(open);
  }

  const dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.className = 'icon-btn';
  dismiss.textContent = '✕';
  dismiss.title = 'Hide the summary';
  dismiss.setAttribute('aria-label', 'Hide the summary');
  dismiss.addEventListener('click', () => el.classList.add('hidden'));
  el.appendChild(dismiss);

  el.classList.remove('hidden');
  state.summary = summary;
}

/** Patch one row in place after it finishes, without rebuilding the queue. */
function patchItemRow(item) {
  const li = document.querySelector(`.queue-item[data-id="${item.id}"]`);
  if (!li) return;
  li.draggable = !state.busy;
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
  $('target').disabled = busy || (state.items.length > 0 && commonTargets().length === 0);
}

function setProgress(fraction, label, total) {
  const clamped = Math.max(0, Math.min(1, Number(fraction) || 0));
  $('progress-fill').style.width = `${clamped * 100}%`;
  if (label !== undefined) $('progress-label').textContent = label;
  if (total !== undefined) $('progress-total').textContent = total;
  $('progress-wrap')?.setAttribute('aria-valuenow', String(Math.round(clamped * 100)));
  $('progress-wrap')?.setAttribute('aria-valuetext', `${$('progress-label')?.textContent || ''} ${$('progress-total')?.textContent || ''}`.trim());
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
        Pairs that make no sense are refused, not faked: audio has no pixels, an image is not tabular data,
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
  return state.items.length ? commonTargets() : state.info.formats;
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
      html += `<button class="picker-chip cat-${esc(t.cat)}" data-ext="${esc(t.ext)}" title="${esc(
        `${t.label} (.${t.ext})`
      )}" data-key="${esc(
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
  // Only macOS reaches this: its update is a disk image. Downloading clears
  // the download flag and opens the disk image; the new app is dragged to
  // Applications. Windows installs by itself when the download finishes.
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
  const showPrompt = state.settings.showUpdatePrompt !== false;
  if (!showPrompt) {
    pill.classList.add('hidden');
    $('update-modal').classList.add('hidden');
    return;
  }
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
  btnInstall.textContent = s.manualInstall ? 'Open the disk image' : 'Install now';
  $('update-meta').classList.remove('hidden');

  if (s.status === 'available') {
    $('update-title').textContent = 'Update available';
    $('update-subtitle').textContent = s.releaseName
      ? String(s.releaseName)
      : 'A newer version of Omnicast is ready to download.';
    btnDownload.classList.remove('hidden');
    hint.textContent = s.manualInstall
      ? 'Omnicast will download the new disk image, clear its download flag, and open it. Nothing is uploaded.'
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
      ? 'The new version was downloaded and is opening now.'
      : 'Installing now.';
    if (s.manualInstall) btnInstall.classList.remove('hidden');
    btnLater.textContent = 'Later';
    hint.textContent = s.manualInstall
      ? 'The new version was downloaded, its download flag was cleared, and the disk image is opening now.'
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
    err.textContent = s.error || 'The update could not be downloaded. Check your connection and try again.';
    btnDownload.classList.remove('hidden');
    btnDownload.textContent = 'Try again';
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
    checkForUpdatesFromSettings();
  });
  $('btn-settings-diagnostics').addEventListener('click', () => {
    window.omnicast.diagnostics?.().catch(() => {});
  });
  $('set-encoding').addEventListener('change', (e) => {
    changeSetting({ textEncoding: e.target.value });
    renderOptions();
  });
  $('set-eol').addEventListener('change', (e) => {
    changeSetting({ lineEnding: e.target.value });
    renderOptions();
  });
  $('set-default-outdir').addEventListener('change', (e) => {
    changeSetting({ defaultOutputDir: e.target.value.trim() });
  });
  $('btn-set-default-outdir').addEventListener('click', async () => {
    const dir = await window.omnicast
      .pickFolder(state.settings.defaultOutputDir || state.outputDir || state.info.downloadsDir)
      .catch(() => null);
    if (dir) changeSetting({ defaultOutputDir: dir });
  });
  $('set-ask-save').addEventListener('change', (e) => {
    changeSetting({ askWhereToSave: e.target.checked });
  });
  $('set-conflict').addEventListener('change', (e) => {
    changeSetting({ conflictBehavior: e.target.value });
  });
  $('set-image-quality').addEventListener('change', (e) => {
    const value = Math.min(100, Math.max(50, Math.round(Number(e.target.value) || 90)));
    e.target.value = String(value);
    changeSetting({ imageQuality: value });
  });
  $('set-pdf-compression').addEventListener('change', (e) => {
    changeSetting({ pdfCompression: e.target.value });
  });
  $('set-keep-exif').addEventListener('change', (e) => {
    changeSetting({ keepExif: e.target.checked });
  });
  $('set-minimize-tray').addEventListener('change', (e) => {
    changeSetting({ minimizeToTray: e.target.checked });
  });
  $('set-show-update').addEventListener('change', (e) => {
    changeSetting({ showUpdatePrompt: e.target.checked });
  });
  $('btn-settings-reset').addEventListener('click', async () => {
    const res = await window.omnicast.resetSettings?.().catch(() => null);
    if (!res) return;
    state.presets = res.presets || state.presets;
    applySettingsSlice(res, true);
    setOutputDir(res.defaultOutputDir || '');
    renderPresets();
    renderOptions();
    log('info', 'Settings reset to their defaults.');
    toast('Settings reset', 'Every setting is back to its default.', 'ok');
  });
}

function openSettings() {
  $('settings-modal').classList.remove('hidden');
  renderSettingsControls();
  applyTextDefaults();
  loadDataInfo();
}

/**
 * The Settings button always answers. It used to only start a check and drop
 * the result, so "up to date" or a failed check looked like a dead button.
 * The answer is a toast, and the same line is kept beside the button.
 */
async function checkForUpdatesFromSettings() {
  const btn = $('btn-settings-update');
  const hint = $('settings-update-hint');
  if (btn.disabled) return;
  btn.disabled = true;
  btn.textContent = 'Checking…';
  try {
    const s = await window.omnicast.checkForUpdate?.();
    if (!s || typeof s.status !== 'string') {
      if (hint) hint.textContent = 'No update information was returned. Try again later.';
      toast('Check for updates', 'No update information was returned. Try again later.', 'bad');
      return;
    }
    updateState.data = s;
    if (s.status === 'available') {
      updateState.dismissed = false;
      updateState.engaged = false;
    }
    // Redraw first, so an old popup or pill never stays on the screen after the
    // check has found something else.
    renderUpdate();
    if (s.status === 'available') {
      if (hint) hint.textContent = `Omnicast ${s.latestVersion || ''} is available.`.replace(/\s+/g, ' ');
      if ($('update-modal').classList.contains('hidden')) {
        toast('Update available', `Omnicast ${s.latestVersion || ''} is ready to download.`, 'ok');
      }
      return;
    }
    if (s.status === 'current') {
      const msg = `Omnicast ${s.currentVersion || ''} is up to date.`.replace(/\s+/g, ' ');
      if (hint) hint.textContent = msg;
      toast('Up to date', msg, 'ok');
      return;
    }
    if (s.status === 'error') {
      if (hint) hint.textContent = 'Could not check for updates. Check your internet connection, then try again.';
      toast('Could not check for updates', s.error || 'Check your internet connection, then try again.', 'bad');
      return;
    }
    if (s.status === 'unsupported') {
      if (hint) hint.textContent = 'This copy cannot check for updates. Install Omnicast from its installer.';
      return;
    }
    // "downloading", "ready" or "installing": the update popup says the rest.
    updateState.dismissed = false;
    renderUpdate();
  } catch (err) {
    if (hint) hint.textContent = 'Could not check for updates. Check your internet connection, then try again.';
    toast('Could not check for updates', 'Check your internet connection, then try again.', 'bad');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Check for updates';
  }
}

function closeSettings() {
  $('settings-modal').classList.add('hidden');
}

/** Show where Omnicast keeps its settings, log and cache (all local). */
async function loadDataInfo() {
  const el = $('settings-data-info');
  if (!el) return;
  const info = await window.omnicast.dataInfo?.().catch(() => null);
  if (!info || info.ok === false) {
    el.textContent = 'Storage locations are unavailable.';
    return;
  }
  el.innerHTML = `
    <div><span class="hint">App data</span><code>${esc(info.userDataDir || '')}</code></div>
    <div><span class="hint">Error log</span><code>${esc(info.logFile || '')}</code></div>
    <div><span class="hint">Cache</span><span class="hint">${esc(info.cache || '')}</span></div>`;
}

async function openLocalLog() {
  const res = await window.omnicast.openLog?.().catch(() => null);
  if (!res || res.ok === false) {
    toast('Could not open the error log', res?.error || 'Open Settings to see where it is stored.', 'bad');
    return res || { ok: false };
  }
  return res;
}

function wireDataControls() {
  if (!$('btn-data-open')) return;
  $('btn-data-open').addEventListener('click', async () => {
    const res = await window.omnicast.openDataFolder?.().catch(() => null);
    if (!res || res.ok === false) toast('Could not open the app data folder', res?.error || 'Try again.', 'bad');
  });
  $('btn-data-logs').addEventListener('click', openLocalLog);
  $('btn-data-clear-cache').addEventListener('click', async () => {
    const res = await window.omnicast.clearCache?.().catch(() => null);
    if (!res || res.ok === false) {
      toast('Cache not cleared', res?.error || 'Try again.', 'bad');
      return;
    }
    previewCache.clear();
    log('info', 'Inspection and temporary caches cleared.');
    toast('Cache cleared', 'Temporary caches and cached inspections were cleared.', 'ok');
    loadDataInfo();
  });
  $('btn-data-clear-logs').addEventListener('click', async () => {
    const res = await window.omnicast.clearLogs?.().catch(() => null);
    if (!res || res.ok === false) {
      toast('Logs not cleared', res?.error || 'The log could not be cleared.', 'bad');
      return;
    }
    log('info', 'Local error log cleared.');
    toast('Logs cleared', 'The local error log is empty.', 'ok');
    loadDataInfo();
  });
  $('btn-data-erase').addEventListener('click', async () => {
    const ok = window.confirm(
      'Erase all Omnicast app data on this computer?\n\nThis clears settings, presets, recent files, caches and logs. It does not touch your converted files or the files you added.'
    );
    if (!ok) return;
    const res = await window.omnicast.eraseAllData?.({ confirm: true }).catch(() => null);
    if (!res || res.ok === false) {
      toast('App data not erased', res?.error || 'Try again.', 'bad');
      return;
    }
    previewCache.clear();
    state.items = [];
    state.summary = null;
    state.recent = [];
    state.presets = res.settings?.presets || [];
    applySettingsSlice(res.settings || {}, true);
    setOutputDir('');
    renderPresets();
    renderRecent();
    renderQueue();
    renderOptions();
    renderSettingsControls();
    renderLog();
    loadDataInfo();
    log('info', 'All local app data was erased.');
    toast('App data erased', 'Settings, presets, recent files, caches and logs were cleared.', 'ok');
  });
}

// ---------------------------------------------------------------------------
// error screen, modal focus handling
// ---------------------------------------------------------------------------

async function showError(title, detail) {
  const modal = $('error-modal');
  if (!modal) return;
  $('error-title').textContent = title || 'Something went wrong';
  $('error-message').textContent = detail || 'Omnicast could not finish that action.';
  $('error-log-path').textContent = state.info?.logPath || 'Loading error log location…';
  modal.classList.remove('hidden');
  if (!state.info?.logPath) {
    const info = await window.omnicast.logInfo?.().catch(() => null);
    if (info && info.logFile) $('error-log-path').textContent = info.logFile;
    else $('error-log-path').textContent = 'Open Settings → Storage and privacy to see the log location.';
  }
}

function hideError() {
  $('error-modal')?.classList.add('hidden');
}

function wireErrorScreen() {
  $('btn-error-close')?.addEventListener('click', hideError);
  $('error-modal')?.addEventListener('click', (e) => {
    if (e.target.id === 'error-modal') hideError();
  });
  $('btn-error-open-log')?.addEventListener('click', openLocalLog);
  $('btn-error-open-folder')?.addEventListener('click', async () => {
    const res = await window.omnicast.openLogFolder?.().catch(() => null);
    if (!res || res.ok === false) toast('Could not show the log folder', res?.error || 'Try again.', 'bad');
  });
  window.omnicast.onFatal?.((info) => {
    showError(info?.title || 'Omnicast hit an error', info?.message || 'The app reported an error.');
  });
}

/** Log and show a renderer failure, once, with the local log location. */
function reportUiError(title, detail) {
  const technical = String(detail || 'Unknown error').slice(0, 500);
  try {
    state.log.push({ kind: 'bad', message: `${title}. Details are in the local error log.`, at: new Date() });
    if (state.log.length > 400) state.log.shift();
    renderLog();
  } catch {
    /* the UI may not be ready yet */
  }
  window.omnicast?.reportError?.({ message: `${title}: ${technical}` })?.catch?.(() => {});
  if (Date.now() - lastErrorReportedAt < 500) return;
  lastErrorReportedAt = Date.now();
  showError(title, 'Something went wrong. Check the file or action and try again. Details are in the local error log.');
}

/** Close the topmost open modal, or return false when none is open. */
function closeTopModal() {
  const open = [...document.querySelectorAll('.modal')].filter((m) => !m.classList.contains('hidden'));
  if (!open.length) return false;
  const top = open[open.length - 1];
  if (top.id === 'update-modal') dismissUpdate();
  else if (top.id === 'preset-modal') closePresetSave();
  else if (top.id === 'settings-modal') closeSettings();
  else if (top.id === 'error-modal') hideError();
  else top.classList.add('hidden');
  return true;
}

/** Keyboard focus enters each modal, stays inside it and returns when it closes. */
function wireModalA11y() {
  const selectors =
    'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';
  const focusables = (modal) => [...modal.querySelectorAll(selectors)].filter((el) => el.offsetParent !== null);
  const open = new Set();

  // Move each dialog's primary, danger and stop/cancel row out of the scrolling
  // body into a pinned footer. Rows owned by a Merge/Split or Video Trim/Join
  // sub-panel follow that panel's hidden state.
  const footerActionSelector = '.btn.primary, .btn.danger, .btn[id$="-cancel"]';
  const syncFooter = (modal) => {
    const footer = modal.querySelector(':scope > .modal-card > .modal-footer');
    if (!footer) return;
    for (const row of footer.querySelectorAll(':scope > .modal-actions')) {
      const subName = row.dataset.footerSub;
      if (!subName) continue;
      const sub = [...modal.querySelectorAll('.t13-sub[data-t13-sub]')].find((el) => el.dataset.t13Sub === subName);
      row.classList.toggle('hidden', !sub || sub.classList.contains('hidden'));
    }
    const visible = [...footer.children].some((row) => !row.classList.contains('hidden'));
    footer.classList.toggle('hidden', !visible);
  };

  const installFooter = (modal) => {
    const card = modal.querySelector('.modal-card');
    const body = modal.querySelector('.modal-body');
    if (!card || !body) return;
    const rows = [...body.querySelectorAll('.modal-actions')].filter(
      (row) => !row.closest('.settings-row') && row.querySelector(footerActionSelector)
    );
    let footer = card.querySelector(':scope > .modal-footer');
    if (!footer) {
      if (!rows.length) return;
      footer = document.createElement('div');
      footer.className = 'modal-footer hidden';
      card.appendChild(footer);
    }
    for (const row of rows) {
      const sub = row.closest('.t13-sub[data-t13-sub]');
      if (sub) row.dataset.footerSub = sub.dataset.t13Sub;
      else delete row.dataset.footerSub;
      row.classList.add('modal-footer-row');
      footer.appendChild(row);
    }
    syncFooter(modal);
  };

  const footerPending = new Set();
  const queueFooterInstall = (modal) => {
    if (footerPending.has(modal)) return;
    footerPending.add(modal);
    setTimeout(() => {
      footerPending.delete(modal);
      installFooter(modal);
    }, 0);
  };

  const subObserver = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      const target = mutation.target;
      if (target instanceof HTMLElement) {
        const modal = target.closest('.modal');
        if (modal) syncFooter(modal);
      }
    }
  });
  document.querySelectorAll('.t13-sub[data-t13-sub]').forEach((sub) =>
    subObserver.observe(sub, { attributes: true, attributeFilter: ['class'] })
  );

  document.querySelectorAll('.modal').forEach((modal) => {
    installFooter(modal);
    const body = modal.querySelector('.modal-body');
    if (!body) return;
    new MutationObserver(() => queueFooterInstall(modal)).observe(body, { childList: true, subtree: true });
  });

  document.querySelectorAll('.modal').forEach((modal) => {
    modal.addEventListener('keydown', (e) => {
      if (e.key === 'Tab') {
        const list = focusables(modal);
        if (!list.length) {
          e.preventDefault();
          return;
        }
        const first = list[0];
        const last = list[list.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeTopModal();
      }
    });
  });

  const observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      const modal = mutation.target;
      if (!(modal instanceof HTMLElement) || !modal.classList.contains('modal')) continue;
      const visible = !modal.classList.contains('hidden');
      if (visible && !open.has(modal.id)) {
        open.add(modal.id);
        syncFooter(modal);
        lastFocusedBeforeModal = document.activeElement;
        setTimeout(() => {
          const list = focusables(modal);
          if (list.length) list[0].focus({ preventScroll: true });
          else {
            const card = modal.querySelector('.modal-card');
            card?.setAttribute('tabindex', '-1');
            card?.focus({ preventScroll: true });
          }
        }, 0);
      } else if (!visible && open.has(modal.id)) {
        open.delete(modal.id);
        if (lastFocusedBeforeModal && document.contains(lastFocusedBeforeModal)) {
          try {
            lastFocusedBeforeModal.focus({ preventScroll: true });
          } catch {
            /* the old control may be gone */
          }
        }
        lastFocusedBeforeModal = null;
      }
    }
  });
  document.querySelectorAll('.modal').forEach((m) => observer.observe(m, { attributes: true, attributeFilter: ['class'] }));
}

function renderAboutEngines() {
  const tbody = document.querySelector('#about-engines tbody');
  if (!tbody || !state.info || !state.info.engineInfo) return;
  tbody.innerHTML = Object.entries(state.info.engineInfo)
    .map(([id, meta]) => `<tr><td>${esc(id)}</td><td>${esc(meta.label)}</td><td>${esc(meta.blurb)}</td></tr>`)
    .join('');
}

function openAbout() {
  renderAboutEngines();
  if (state.info) {
    $('about-platform').textContent =
      state.info.platform === 'darwin'
        ? 'macOS (Intel x64).'
        : state.info.platform === 'win32'
          ? 'Windows (64-bit).'
          : String(state.info.platform);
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

  wireAbout();
  wireEveryday();
}

// ---------------------------------------------------------------------------
// everyday tools: PDFs, pictures, bundle and documents-to-text
// ---------------------------------------------------------------------------

const ED = {
  pdf: [],
  images: [],
  bundle: [],
  text: [],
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
    ['btn-pdf-close', 'pdf-modal'],
    ['btn-images-close', 'images-modal'],
    ['btn-bundle-close', 'bundle-modal'],
    ['btn-text-close', 'text-modal'],
  ]) {
    $(id).addEventListener('click', () => $(action).classList.add('hidden'));
    $(action).addEventListener('click', (e) => {
      if (e.target.id === action) $(action).classList.add('hidden');
    });
  }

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

  // --- many files -> PDF or images ----------------------------------------
  $('btn-bundle-add').addEventListener('click', addBundleFiles);
  $('btn-bundle-queue').addEventListener('click', useQueueForBundle);
  $('btn-bundle-clear').addEventListener('click', () => {
    ED.bundle = [];
    renderBundleItems();
  });
  $('bundle-mode').addEventListener('change', renderBundleMode);
  $('btn-bundle-run').addEventListener('click', runBundle);
  $('btn-bundle-cancel').addEventListener('click', () => activeTool && window.omnicast.cancelTool(activeTool.id));

  // --- documents -> text ---------------------------------------------------
  $('btn-text-add').addEventListener('click', addTextFiles);
  $('btn-text-choose').addEventListener('click', async () => {
    const dir = await window.omnicast.pickFolder($('text-outdir').value || state.outputDir || state.info.documentsDir).catch(() => null);
    if (dir) $('text-outdir').value = dir;
  });
  $('btn-text-run').addEventListener('click', runTextTool);
  $('btn-text-cancel').addEventListener('click', () => activeTool && window.omnicast.cancelTool(activeTool.id));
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

function updatePdfRunState() {
  const button = $('btn-pdf-run');
  if (button) button.disabled = ED.pdf.length === 0;
}

function renderPdfItems() {
  const list = $('pdf-items');
  if (!list) return;
  if (!ED.pdf.length) {
    list.innerHTML = '<span class="hint">No PDFs yet. Add them in the order you want.</span>';
    if ($('pdf-info')) $('pdf-info').textContent = '';
    updatePdfRunState();
    return;
  }
  list.innerHTML = ED.pdf
    .map(
      (p, i) => `<span class="kb-item" title="${esc(basename(p))}">${esc(basename(p))}
        <button class="kb-remove" data-move="up" data-index="${i}" title="Move up" aria-label="Move up">↑</button>
        <button class="kb-remove" data-move="down" data-index="${i}" title="Move down" aria-label="Move down">↓</button>
        <button class="kb-remove" data-move="remove" data-index="${i}" title="Remove" aria-label="Remove">✕</button></span>`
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
  updatePdfRunState();
}

function renderPdfMode() {
  const mode = $('pdf-mode').value;
  if ($('pdf-items-label')) $('pdf-items-label').textContent = mode === 'merge' ? 'PDFs in order' : 'PDF files';
  updatePdfRunState();
  $('pdf-range-row').classList.toggle('hidden', !(mode === 'extract' || mode === 'rotate' || mode === 'delete'));
  $('pdf-degrees-row').classList.toggle('hidden', mode !== 'rotate');
  $('pdf-range-row').querySelector('label').textContent =
    mode === 'delete' ? 'Pages to delete' : mode === 'rotate' ? 'Pages to turn' : 'Page range';
  $('pdf-range').placeholder = mode === 'delete' ? '2,5-7' : '1-3,5';
  if (mode === 'delete') $('pdf-range').value = $('pdf-range').value || '';
  const hints = {
    merge: 'Several PDFs become one, in the order shown.',
    split: 'Each page becomes its own PDF. Put ranges like 1-3,4 to make one file per range.',
    extract: 'One range is copied into a new PDF.',
    rotate: 'Pages are turned. Leave the range empty to turn every page.',
    delete: 'The pages in the range are removed from a new copy. The original is untouched.',
    compress: 'The file is rebuilt to drop what it does not need.',
  };
  $('pdf-hint').textContent = hints[mode] || '';
}

async function runPdf() {
  const mode = $('pdf-mode').value;
  const button = $('btn-pdf-run');
  const resetButton = () => {
    setBusyButton(button, false, 'Working…', 'Run');
    updatePdfRunState();
  };
  setBusyButton(button, true, 'Working…', 'Run');
  $('pdf-result').innerHTML = '';
  const first = ED.pdf[0];
  const finish = (res, okText) => {
    resetButton();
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
      resetButton();
      $('pdf-result').innerHTML = failureBlock('Add at least two PDFs to merge.');
      return;
    }
    const output = await window.omnicast.pickSave({ title: 'Save the merged PDF', defaultPath: `${state.outputDir || state.info.documentsDir}/merged.pdf` }).catch(() => null);
    if (!output) return resetButton();
    const res = await window.omnicast.pdfMerge({ paths: ED.pdf, output }).catch(() => null);
    finish(res, (r) => `Merged ${r.inputs} PDFs into ${r.pages} pages: ${basename(r.output)}`);
    return;
  }

  if (!first) {
    resetButton();
    $('pdf-result').innerHTML = failureBlock('Add a PDF first.');
    return;
  }

  if (mode === 'split') {
    const dir = await window.omnicast.pickFolder(state.outputDir || undefined).catch(() => null);
    if (!dir) return resetButton();
    const res = await window.omnicast.pdfSplit({ path: first, outputDir: dir, ranges: $('pdf-range').value.trim() }).catch(() => null);
    finish(res, (r) => `Split ${r.pages} pages into ${r.written.length} files in ${basename(dir)}`);
    return;
  }

  const title =
    mode === 'compress'
      ? 'Save the smaller PDF'
      : mode === 'rotate'
        ? 'Save the rotated PDF'
        : mode === 'delete'
          ? 'Save the PDF without those pages'
          : 'Save the extracted pages';
  const output = await window.omnicast
    .pickSave({
      title,
      defaultPath: `${state.outputDir || state.info.documentsDir}/${basename(first).replace(/\.pdf$/i, '')}-${mode}.pdf`,
    })
    .catch(() => null);
  if (!output) return resetButton();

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
  if (mode === 'delete') {
    if (!$('pdf-range').value.trim()) {
      resetButton();
      $('pdf-result').innerHTML = failureBlock('Type which pages to delete, for example 2,5-7.');
      return;
    }
    const res = await window.omnicast.pdfDelete({ path: first, output, pages: $('pdf-range').value.trim() }).catch(() => null);
    finish(res, (r) => `Deleted ${r.removed} page${r.removed === 1 ? '' : 's'}; ${r.pages} remain in ${basename(r.output)}`);
    return;
  }
  const res = await window.omnicast.pdfCompress({ path: first, output }).catch(() => null);
  finish(res, (r) => `Shrunk from ${humanSize(r.before)} to ${humanSize(r.after)} (${r.percent}% smaller)`);
}

// --- pictures ---------------------------------------------------------------

/** Files in the queue the Picture toolkit can open as pictures. */
function resizeCandidates() {
  return state.items
    .filter((i) => i && i.path && !i.isFolder && !i.error && i.kind !== 'sequence' && i.category === 'image' && i.format)
    .map((i) => i.path);
}

function openImages() {
  $('images-modal').classList.remove('hidden');
  $('images-result').innerHTML = '';
  $('images-quality').value = String(state.settings.imageQuality || 90);
  $('images-strip').checked = !state.settings.keepExif;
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
      quality: Number($('images-quality').value) || state.settings.imageQuality || 90,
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

// --- many files -> PDF or images --------------------------------------------

function openBundle() {
  $('bundle-modal').classList.remove('hidden');
  $('bundle-result').innerHTML = '';
  renderBundleItems();
  renderBundleMode();
}

async function addBundleFiles() {
  const picked = await window.omnicast.pickFiles().catch(() => []);
  const paths = (picked || []).map((p) => p.path).filter(Boolean);
  if (!paths.length) return;
  ED.bundle = [...new Set([...ED.bundle, ...paths])];
  renderBundleItems();
}

function useQueueForBundle() {
  ED.bundle = state.items.filter((i) => i.kind === 'file' && i.path).map((i) => i.path);
  renderBundleItems();
  if (!ED.bundle.length) toast('Empty queue', 'Add files to the queue first, or choose files here.', 'bad');
}

function renderBundleItems() {
  const list = $('bundle-items');
  if (!list) return;
  $('bundle-status').textContent = ED.bundle.length
    ? `${ED.bundle.length} file${ED.bundle.length === 1 ? '' : 's'} in the list`
    : 'Nothing in the list yet.';
  if (!ED.bundle.length) {
    list.innerHTML = '<span class="hint">No files yet. Add them in the order you want the pages.</span>';
    return;
  }
  list.innerHTML = ED.bundle
    .map(
      (p, i) => `<span class="kb-item" title="${esc(basename(p))}">${esc(basename(p))}
        <button class="kb-remove" data-move="up" data-index="${i}" title="Move up" aria-label="Move up">↑</button>
        <button class="kb-remove" data-move="down" data-index="${i}" title="Move down" aria-label="Move down">↓</button>
        <button class="kb-remove" data-move="remove" data-index="${i}" title="Remove" aria-label="Remove">✕</button></span>`
    )
    .join('');
  for (const button of list.querySelectorAll('[data-move]')) {
    button.addEventListener('click', () => {
      const i = Number(button.dataset.index);
      const move = button.dataset.move;
      if (move === 'remove') ED.bundle.splice(i, 1);
      if (move === 'up' && i > 0) [ED.bundle[i - 1], ED.bundle[i]] = [ED.bundle[i], ED.bundle[i - 1]];
      if (move === 'down' && i < ED.bundle.length - 1) [ED.bundle[i + 1], ED.bundle[i]] = [ED.bundle[i], ED.bundle[i + 1]];
      renderBundleItems();
    });
  }
}

function renderBundleMode() {
  const images = $('bundle-mode').value === 'images';
  $('bundle-format-row').classList.toggle('hidden', !images);
  $('bundle-page').closest('.settings-row').classList.toggle('hidden', images);
  $('bundle-hint').textContent = images
    ? 'Each picture becomes one image; a PDF becomes one image per page. Written into one folder you choose.'
    : 'Everything is joined into one PDF in the order shown. PDFs keep their pages; pictures, text and documents become pages.';
}

async function runBundle() {
  if (!ED.bundle.length) {
    toast('Nothing to bundle', 'Add files first.', 'bad');
    return;
  }
  const mode = $('bundle-mode').value === 'images' ? 'images' : 'pdf';
  const button = $('btn-bundle-run');
  const payload = {
    paths: ED.bundle,
    mode,
    pageSize: $('bundle-page').value || 'a4',
    format: $('bundle-format').value || 'png',
    quality: Number(state.settings.imageQuality) || 90,
    pdfCompression: state.settings.pdfCompression || 'high',
    keepMetadata: Boolean(state.settings.keepExif),
    encoding: state.options.encoding,
    lineEnding: state.options.lineEnding,
  };
  if (mode === 'pdf') {
    const output = await window.omnicast
      .pickSave({
        title: 'Save the combined PDF',
        defaultPath: `${state.outputDir || state.info.documentsDir}/combined.pdf`,
      })
      .catch(() => null);
    if (!output) return;
    payload.output = output;
  } else {
    const dir = await window.omnicast
      .pickFolder(state.outputDir || state.settings.defaultOutputDir || state.info.picturesDir)
      .catch(() => null);
    if (!dir) return;
    payload.outputDir = dir;
  }

  const id = beginTool('bundle', $('btn-bundle-cancel'));
  payload.runId = id;
  setBusyButton(button, true, 'Working…', 'Run');
  $('bundle-result').innerHTML = '';
  const res = await window.omnicast.makeBundle(payload).catch(() => null);
  setBusyButton(button, false, 'Working…', 'Run');
  endTool('bundle', $('btn-bundle-cancel'));

  if (!res || res.ok === false) {
    if (res?.cancelled) {
      $('bundle-result').innerHTML = `<p class="hint">Stopped.</p>`;
      return;
    }
    $('bundle-result').innerHTML = failureBlock(res?.error || 'Nothing could be written.');
    if (res?.failed?.length) {
      $('bundle-result').innerHTML += `<div class="inspect-warn">${res.failed.map((f) => esc(`${basename(f.path)}: ${f.error}`)).join('<br>')}</div>`;
    }
    return;
  }
  const failed = res.failed || [];
  const summary = mode === 'pdf'
    ? `${res.inputs} file${res.inputs === 1 ? '' : 's'} → ${res.pages} page${res.pages === 1 ? '' : 's'} in ${basename(res.output)}`
    : `${res.done.length} image${res.done.length === 1 ? '' : 's'} written to ${esc(res.outputDir)}`;
  $('bundle-result').innerHTML = `<p class="hint">${esc(summary)}${failed.length ? ` · ${failed.length} skipped` : ''}</p>
    ${failed.length ? `<div class="inspect-warn">${failed.map((f) => esc(`${basename(f.path)}: ${f.error}`)).join('<br>')}</div>` : ''}`;
  log('ok', `Many files → ${mode === 'pdf' ? 'PDF' : 'images'}: ${summary}`);
  toast(mode === 'pdf' ? 'PDF written' : 'Images written', summary, 'ok');
}

// --- documents -> text -------------------------------------------------------

function openTextTool() {
  $('text-modal').classList.remove('hidden');
  $('text-result').innerHTML = '';
  $('text-outdir').value = state.outputDir || state.settings.defaultOutputDir || state.settings.lastOutputDir || '';
  renderTextItems();
}

async function addTextFiles() {
  const picked = await window.omnicast.pickFiles().catch(() => []);
  const paths = (picked || []).map((p) => p.path).filter(Boolean);
  if (!paths.length) return;
  ED.text = [...new Set([...ED.text, ...paths])];
  renderTextItems();
}

function renderTextItems() {
  $('text-source').textContent = ED.text.length
    ? `${ED.text.length} document${ED.text.length === 1 ? '' : 's'} chosen: ${ED.text.slice(0, 4).map(basename).join(', ')}${ED.text.length > 4 ? ', …' : ''}`
    : 'No documents chosen.';
  $('text-hint').textContent = ED.text.length ? '' : 'Add PDFs, Word files, slides, ebooks, spreadsheets or plain text.';
}

async function runTextTool() {
  if (!ED.text.length) {
    toast('No documents', 'Add documents first.', 'bad');
    return;
  }
  let outputDir = $('text-outdir').value.trim();
  if (!outputDir) {
    outputDir = await window.omnicast.pickFolder(state.settings.defaultOutputDir || state.info.documentsDir).catch(() => null);
    if (!outputDir) return;
    $('text-outdir').value = outputDir;
  }
  const button = $('btn-text-run');
  const id = beginTool('text', $('btn-text-cancel'));
  setBusyButton(button, true, 'Working…', 'Extract text');
  $('text-result').innerHTML = '';
  const res = await window.omnicast
    .docsToText({
      runId: id,
      paths: ED.text,
      format: $('text-format').value || 'txt',
      outputDir,
      encoding: state.options.encoding,
      lineEnding: state.options.lineEnding,
      conflictPolicy: state.conflict,
    })
    .catch(() => null);
  setBusyButton(button, false, 'Working…', 'Extract text');
  endTool('text', $('btn-text-cancel'));

  if (!res) {
    $('text-result').innerHTML = failureBlock('The documents could not be read.');
    return;
  }
  if (res.ok === false && !res.done?.length) {
    if (res.cancelled) {
      $('text-result').innerHTML = '<p class="hint">Stopped.</p>';
      return;
    }
    $('text-result').innerHTML = failureBlock(res.error || 'No document could be read as text.');
    if (res.failed?.length) {
      $('text-result').innerHTML += `<div class="inspect-warn">${res.failed.map((f) => esc(`${basename(f.path)}: ${f.error}`)).join('<br>')}</div>`;
    }
    return;
  }
  const done = res.done || [];
  const failed = res.failed || [];
  $('text-result').innerHTML = `
    <p class="hint">${done.length} text file${done.length === 1 ? '' : 's'} written${failed.length ? `, ${failed.length} failed` : ''} in ${esc(res.outputDir || outputDir)}</p>
    <table class="info-table tool-table"><thead><tr><th>Document</th><th>Text file</th></tr></thead><tbody>${done
      .slice(0, 40)
      .map((d) => `<tr><td>${esc(basename(d.input))}</td><td>${esc(basename(d.output))}</td></tr>`)
      .join('')}</tbody></table>
    ${failed.length ? `<div class="inspect-warn">${failed.map((f) => esc(`${basename(f.path)}: ${f.error}`)).join('<br>')}</div>` : ''}`;
  for (const d of done) log('ok', `${basename(d.input)} → ${basename(d.output)}`);
  toast('Text extracted', `${done.length} file${done.length === 1 ? '' : 's'} written`, 'ok');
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
    ['True type', i.typeSummary || i.trueType || i.formatLabel || 'Unknown binary file'],
    ['Found by', i.foundBy || 'the file contents'],
    ['Program that wrote it', i.writer ? `${i.writer}${i.writerSource ? ` (from ${i.writerSource})` : ''}` : 'Not recorded in the file'],
    ['Size', i.sizeText || humanSize(i.size)],
    ['Modified', i.modified || i.modifiedText || (i.mtime ? new Date(i.mtime).toLocaleString() : '—')],
  ];
  if (i.created || i.createdText) rows.push(['Created', i.created || i.createdText]);
  if (i.width && i.height) {
    const extra = [i.colorSpace, i.hasAlpha ? 'has transparency' : ''].filter(Boolean).join(' · ');
    rows.push(['Resolution', `${i.width} × ${i.height} pixels${extra ? ` · ${extra}` : ''}`]);
  }
  if (i.pages) rows.push(['Pages', `${i.pages} page${i.pages === 1 ? '' : 's'}${i.encrypted ? ' · encrypted' : ''}`]);
  if (i.durationSeconds) {
    const total = Math.round(i.durationSeconds);
    const mins = Math.floor(total / 60);
    const secs = total % 60;
    const extra = [i.codec, i.sampleRate ? `${i.sampleRate} Hz` : '', i.channels ? `${i.channels} channel${i.channels === 1 ? '' : 's'}` : '']
      .filter(Boolean)
      .join(' · ');
    rows.push(['Length', `${mins}:${String(secs).padStart(2, '0')}${extra ? ` · ${extra}` : ''}`]);
  }
  if (i.hasText !== null && i.hasText !== undefined) {
    rows.push(['Has text', i.hasText ? 'Yes — it holds text that can be copied or pulled out.' : 'No visible text found.', i.textNote]);
  }
  if (i.layers) rows.push(['Layers or parts', `${i.layers}${i.layersNote ? ` — ${i.layersNote}` : ''}`]);
  else if (i.layersNote) rows.push(['Layers or parts', i.layersNote]);
  if (i.title) rows.push(['Title', i.title]);
  if (i.author) rows.push(['Author', i.author]);

  const safety = i.safety || { level: 'clear', line: 'No macros, scripts, embedded programs or links were found.' };
  const safetyLevel = safety.level === 'danger' || safety.level === 'warn' ? 'warn' : safety.level === 'clear' ? 'clear' : 'caution';
  const notes = [...(i.notes || [])];
  if (i.extensionMismatch && !notes.some((n) => /extension says/i.test(n))) {
    notes.unshift(`The file name ends in .${i.extension}, but the contents are ${i.trueLabel || i.trueType || 'a different type'}.`);
  }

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
        .map((t) => `<span class="chip" title="${esc((t.engines || []).join(' → '))}${t.steps > 1 ? ` (${t.steps} steps)` : ''}"><b>.${esc(t.ext)}</b> <small>${esc(t.label)}</small></span>`)
        .join('')}</div></div>`
    )
    .join('');

  body.innerHTML = `
    <div class="inspect-safety ${safetyLevel}"><strong>Safety</strong><span>${esc(safety.line)}</span></div>
    <table class="info-table">${rows
      .filter((r) => r[1] !== undefined && r[1] !== null && r[1] !== '')
      .map(([k, v, note]) => `<tr><th>${esc(k)}</th><td>${esc(v)}${note && String(v) !== String(note) ? `<div class="hint">${esc(note)}</div>` : ''}</td></tr>`)
      .join('')}</table>
    ${notes.map((n) => `<div class="inspect-warn">${esc(n)}</div>`).join('')}
    ${i.unsupported ? `<div class="inspect-warn">${esc(i.unsupported)}</div>` : ''}
    ${i.preview ? `<h4>What is inside</h4><pre class="preview">${esc(i.preview)}${i.truncatedPreview ? '\n…' : ''}</pre>` : ''}
    <h4>What it can become</h4>
    ${targetHtml || '<p class="hint">Nothing: no engine here can convert this type.</p>'}
    ${i.head ? `<details class="inspect-raw"><summary>First bytes (raw detail)</summary><code>${esc(i.head)}</code></details>` : ''}
    <div class="modal-actions">
      <span class="hint" title="${esc(path)}">${esc(path)}</span>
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
// log + toasts
// ---------------------------------------------------------------------------

let logRenderTimer = 0;

function renderLogSoon() {
  if (logRenderTimer) return;
  logRenderTimer = setTimeout(() => {
    logRenderTimer = 0;
    renderLog();
    const el = $('log');
    if (el) el.scrollTop = el.scrollHeight;
  }, 60);
}

function log(kind, message) {
  state.log.push({ kind, message, at: new Date() });
  if (state.log.length > 400) state.log.shift();
  if (state.busy) {
    renderLogSoon();
    return;
  }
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
  el.title = 'Click to dismiss';
  el.innerHTML = `<div class="t-title">${esc(title)}</div><div class="t-body">${esc(body)}</div>`;
  el.addEventListener('click', () => el.remove());
  $('toasts').appendChild(el);
  setTimeout(() => {
    el.style.transition = 'opacity .25s ease';
    el.style.opacity = '0';
    setTimeout(() => el.remove(), 260);
  }, kind === 'bad' ? 9000 : 4200);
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

window.addEventListener('error', (event) => {
  const message = event?.error?.message || event?.message || 'Unknown window error';
  reportUiError('The window hit an error', message);
});

window.addEventListener('unhandledrejection', (event) => {
  const reason = event?.reason;
  const message = reason?.message || (typeof reason === 'string' ? reason : 'Unknown promise failure');
  reportUiError('An action failed', message);
});

init().catch((err) => {
  reportUiError('Omnicast could not start', err?.message || String(err));
});
