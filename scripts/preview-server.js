'use strict';

/**
 * Design harness.
 *
 * Serves the real renderer in an ordinary browser, with `window.omnicast`
 * replaced by an in-page stub. The stub is built from the *real* format
 * registry and plan graph, so what you see is the true UI with true data —
 * only the file IO is faked. Useful for polishing layout without launching the
 * app repeatedly.
 *
 *   node scripts/preview-server.js [port]
 */

const http = require('http');
const fs = require('fs');
const path = require('path');

const F = require('../src/core/formats');
const { reachableTargets } = require('../src/core/plan');
const { ENGINE_INFO } = require('../src/core/engines');

const RENDERER = path.join(__dirname, '..', 'src', 'renderer');
const PORT = Number(process.argv[2]) || 4173;

const SAMPLE_FILES = [
  { name: 'holiday-photo.jpg', format: 'jpg', size: 4821004, dir: 'C:\\Users\\you\\Pictures' },
  { name: 'brand-logo.svg', format: 'svg', size: 18422, dir: 'C:\\Users\\you\\Desktop' },
  { name: 'quarterly-report.docx', format: 'docx', size: 284411, dir: 'C:\\Users\\you\\Documents' },
  { name: 'invoice-2026-09.pdf', format: 'pdf', size: 92183, dir: 'C:\\Users\\you\\Documents' },
  { name: 'customers.csv', format: 'csv', size: 40233, dir: 'C:\\Users\\you\\Documents' },
  { name: 'config.json', format: 'json', size: 2210, dir: 'C:\\Users\\you\\Desktop' },
  { name: 'meeting-notes.md', format: 'md', size: 5410, dir: 'C:\\Users\\you\\Documents' },
  { name: 'interview.mp4', format: 'mp4', size: 184002233, dir: 'C:\\Users\\you\\Videos' },
  { name: 'the.breadwinner.2017.bluray.ddp5.1.x265.10bit-LAMA.mkv', format: 'mkv', size: 12844933120, dir: 'C:\\Users\\you\\Videos' },
  { name: '00001.m2ts', format: 'm2ts', size: 28110422016, dir: 'C:\\Users\\you\\Videos\\BDMV\\STREAM' },
  { name: 'theme-song.flac', format: 'flac', size: 32881920, dir: 'C:\\Users\\you\\Music' },
  { name: 'podcast-ep12.mp3', format: 'mp3', size: 41200112, dir: 'C:\\Users\\you\\Music' },
  { name: 'screencap.gif', format: 'gif', size: 2104411, dir: 'C:\\Users\\you\\Pictures' },
  { name: 'captions.srt', format: 'srt', size: 8122, dir: 'C:\\Users\\you\\Videos' },
  { name: 'forest-arena.mappack', format: 'mappack', size: 18442233, dir: 'C:\\Users\\you\\Downloads' },
  { name: 'coastal-raid(2).mappack', format: 'mappack', size: 9218004, dir: 'C:\\Users\\you\\Downloads' },
  { name: 'budget.xlsx', format: 'xlsx', size: 71233, dir: 'C:\\Users\\you\\Documents' },
  { name: 'guide.epub', format: 'epub', size: 1201844, dir: 'C:\\Users\\you\\Documents' },
];

/** Build the same shape convert.js#inspect returns, using the real graph. */
function inspect(name, format, size, dir) {
  const meta = F.meta(format);
  const reach = reachableTargets(format);
  const targets = [];
  for (const [ext, steps] of reach) {
    const m = F.meta(ext);
    targets.push({
      ext,
      label: m.label,
      cat: m.cat,
      engines: steps.map((s) => s.engine),
      steps: steps.length,
    });
  }
  targets.sort((a, b) => a.cat.localeCompare(b.cat) || a.ext.localeCompare(b.ext));
  return {
    path: path.join(dir, name),
    name,
    dir,
    size,
    format,
    formatLabel: meta.label,
    category: meta.cat,
    detectedBy: 'magic',
    extension: name.split('.').pop(),
    targets,
    error: null,
  };
}

function buildInfoPayload() {
  return {
    version: '1.0.4-dev',
    electron: 'preview',
    chrome: 'preview',
    node: process.versions.node,
    platform: process.platform,
    ffmpeg: true,
    ffprobe: true,
    ffmpegError: null,
    formats: F.allTargets(),
    catalog: F.catalog(),
    engineInfo: ENGINE_INFO,
    homeDir: 'C:\\Users\\you\\Desktop',
    downloadsDir: 'C:\\Users\\you\\Downloads',
    picturesDir: 'C:\\Users\\you\\Pictures',
    musicDir: 'C:\\Users\\you\\Music',
    videosDir: 'C:\\Users\\you\\Videos',
    documentsDir: 'C:\\Users\\you\\Documents',
  };
}

function buildStub() {
  const info = JSON.stringify(buildInfoPayload());
  const files = JSON.stringify(SAMPLE_FILES.map((f) => inspect(f.name, f.format, f.size, f.dir)));

  return `/* generated design stub - real format data, fake file IO */
(() => {
  const INFO = ${info};
  const FILES = ${files};
  const listeners = { progress: [], menu: [] };

  const emit = (channel, payload) => listeners[channel].forEach((fn) => fn(payload));

  const err = (m) => Promise.reject(new Error(m));

  window.omnicast = {
    info: () => Promise.resolve(INFO),
    addPaths: (paths) => Promise.resolve(
      (paths || []).map((p, i) => {
        const name = String(p).split(/[\\\\/]/).pop();
        const found = FILES.find((f) => f.name === name);
        return found || inspectFallback(name, i);
      })
    ),
    pickFiles: () => Promise.resolve(FILES.slice(0, 3)),
    pickFolder: () => Promise.resolve('C:\\\\Users\\\\you\\\\Downloads\\\\converted'),
    start: async (payload) => {
      const jobs = payload.jobs || [];
      const results = [];
      for (let i = 0; i < jobs.length; i += 1) {
        const job = jobs[i];
        for (let step = 0; step <= 12; step += 1) {
          const local = step / 12;
          const global = (i + local) / jobs.length;
          emit('progress', { progress: global, note: step < 6 ? 'Engine working' : 'Writing output', index: i, name: job.inputPath });
          await new Promise((r) => setTimeout(r, 34));
        }
        results.push({
          ok: true,
          outputs: [String(job.inputPath).replace(/\\.[^.]+$/, '') + '.' + job.targetFormat],
          primary: String(job.inputPath).replace(/\\.[^.]+$/, '') + '.' + job.targetFormat,
          bytes: Math.round(40000 + Math.random() * 900000),
          plan: [{ engine: 'sharp', from: 'png', to: job.targetFormat }],
          from: 'png',
          to: job.targetFormat,
          elapsedMs: Math.round(180 + Math.random() * 1400),
        });
      }
      return { ok: true, results };
    },
    cancel: () => Promise.resolve(true),
    reveal: () => Promise.resolve(true),
    openPath: () => Promise.resolve(true),
    tempDir: () => Promise.resolve('C:\\\\Temp'),
    pathForFile: (f) => (f && f.name) || null,
    onProgress: (cb) => { listeners.progress.push(cb); return () => { listeners.progress = listeners.progress.filter((f) => f !== cb); }; },
    onMenu: (cb) => { listeners.menu.push(cb); return () => { listeners.menu = listeners.menu.filter((f) => f !== cb); }; },
    onSettings: () => () => {},
    onSettingsProblem: () => () => {},
    onFatal: () => () => {},
    settings: () => Promise.resolve({ concurrency: 2, defaultOutputDir: '', lastOutputDir: '', askWhereToSave: false, conflictBehavior: 'rename', imageQuality: 90, pdfCompression: 'high', keepExif: false, minimizeToTray: false, showUpdatePrompt: true, textEncoding: 'utf8', lineEnding: 'lf', presets: [] }),
    setSettings: () => Promise.resolve({}),
    resetSettings: () => Promise.resolve({}),
    presetList: () => Promise.resolve([]),
    presetSave: () => Promise.resolve({ ok: false }),
    presetDelete: () => Promise.resolve({ ok: false }),
    pickInputFolder: () => Promise.resolve('C:\\\\Users\\\\you\\\\Documents'),
    scanFolder: () => Promise.resolve({ root: 'C:\\\\Users\\\\you\\\\Documents', files: FILES, skipped: [], truncated: false }),
    inspectFile: () => Promise.resolve({ ok: true, info: FILES[0] }),
    previewFile: () => Promise.resolve({ ok: true, kind: 'none' }),
    pickSave: () => Promise.resolve('C:\\\\Users\\\\you\\\\Downloads\\\\output.pdf'),
    pdfInfo: () => Promise.resolve({ ok: true, pages: 3, size: 92000 }),
    pdfMerge: () => Promise.resolve({ ok: true }),
    pdfExtract: () => Promise.resolve({ ok: true, output: 'C:\\\\Users\\\\you\\\\Downloads\\\\pages.pdf', pages: 2 }),
    pdfSplit: () => Promise.resolve({ ok: true, written: [{ path: 'C:\\\\Users\\\\you\\\\Downloads\\\\page-1.pdf', pages: 1 }] }),
    pdfRotate: () => Promise.resolve({ ok: true }),
    pdfDelete: () => Promise.resolve({ ok: true }),
    pdfCompress: () => Promise.resolve({ ok: true }),
    imageBatch: () => Promise.resolve({ ok: true }),
    makeBundle: () => Promise.resolve({ ok: true }),
    docsToText: () => Promise.resolve({ ok: true }),
    cancelTool: () => Promise.resolve({ ok: true }),
    recent: () => Promise.resolve([]),
    recentRemember: () => Promise.resolve(true),
    recentClear: () => Promise.resolve(true),
    logInfo: () => Promise.resolve({}),
    openLog: () => Promise.resolve({ ok: true }),
    openLogFolder: () => Promise.resolve({ ok: true }),
    clearLogs: () => Promise.resolve({ ok: true }),
    openDataFolder: () => Promise.resolve({ ok: true }),
    clearCache: () => Promise.resolve({ ok: true }),
    eraseAllData: () => Promise.resolve({ ok: true }),
    dataInfo: () => Promise.resolve({}),
    reportError: () => Promise.resolve({ ok: true }),
    updateState: () => Promise.resolve({ status: 'idle' }),
    downloadUpdate: () => Promise.resolve({ ok: true }),
    installUpdate: () => Promise.resolve({ ok: true }),
    updateLog: () => Promise.resolve([]),
    checkForUpdate: () => Promise.resolve({ ok: true }),
    zoom: () => Promise.resolve(0),
    quit: () => Promise.resolve(true),
    diagnostics: () => Promise.resolve(true),
    t13: {
      settings: () => Promise.resolve({ folderBatchRecursive: true, folderBatchKeepTree: false, targetSizeMB: 25, targetSizeFormat: 'jpg', pasteFormat: 'png', pasteStripMeta: true, recorderFps: 30, recorderGifWidth: 640, recorderGifFps: 12, audioFormat: 'mp3', audioLufs: -16, archiveFormat: 'zip', archiveExtractBeside: true, imageEditorStripMeta: true, imageEditorQuality: 90, renamerStart: 1, renamerPad: 3, videoTrimMode: 'auto', videoCrf: 20, shredPasses: 3 }),
      folderScan: () => Promise.resolve({ ok: true, files: FILES.slice(0, 4), skipped: [] }),
      folderRun: () => new Promise((r) => setTimeout(() => r({ ok: true, target: 'jpg', outputDir: 'C:\\\\Users\\\\you\\\\Downloads\\\\converted', files: FILES.slice(0, 3).map((f) => ({ input: f.path, name: f.name, ok: true, output: f.path.replace(/\\.[^.]+$/, '.jpg') })), summary: { done: 3, failed: 0 } }), 500)),
      contextStatus: () => Promise.resolve({ ok: true, registered: false, platform: 'win32' }),
      contextInstall: () => Promise.resolve({ ok: true, registered: true, message: 'Explorer now shows "Convert with Omnicast" when you right-click a file or folder.' }),
      targetEstimate: () => Promise.resolve({ ok: true, kind: 'image', sourceBytes: 4821004, targetBytes: 26214400, estimatedBytes: 4821004, alreadyFits: true }),
      targetRun: () => Promise.resolve({ ok: true, output: 'C:\\\\Users\\\\you\\\\Pictures\\\\holiday-photo-25000kb.jpg', sourceBytes: 4821004, actualBytes: 1900000, targetBytes: 26214400, withinTarget: true }),
      paste: () => Promise.resolve({ ok: false, error: 'The clipboard holds no image or screenshot. Copy one first.' }),
      clipboardWrite: () => Promise.resolve({ ok: true }),
      mergeFiles: () => Promise.resolve({ ok: true, output: 'C:\\\\Users\\\\you\\\\Downloads\\\\joined.pdf', pages: 4, inputs: 3 }),
      imageMerge: () => Promise.resolve({ ok: true, output: 'C:\\\\Users\\\\you\\\\Downloads\\\\joined.png', width: 800, height: 600, inputs: 2 }),
      imageSplit: () => Promise.resolve({ ok: true, written: [] }),
      screenSources: () => Promise.resolve({ ok: true, sources: [{ id: 'screen:0', name: 'Entire screen', thumbnail: '' }] }),
      selectSource: () => Promise.resolve(true),
      recordSave: () => Promise.resolve({ ok: true }),
      recordExport: () => Promise.resolve({ ok: true }),
      audio: () => Promise.resolve({ ok: true }),
      archiveList: () => Promise.resolve({ ok: true, format: 'zip', entries: [{ path: 'documents/report.pdf', size: 92000, dir: false, encrypted: false }, { path: 'photos/holiday.png', size: 4821004, dir: false, encrypted: false }], encrypted: false, count: 2 }),
      archiveExtract: () => Promise.resolve({ ok: true }),
      packArchive: () => Promise.resolve({ ok: true }),
      pdfInfo: () => Promise.resolve({ ok: true, pages: [{ index: 0, width: 595, height: 842, rotation: 0 }, { index: 1, width: 595, height: 842, rotation: 0 }, { index: 2, width: 595, height: 842, rotation: 0 }], fields: [{ name: 'Full name', kind: 'Text', value: '' }], size: 92000 }),
      pdfSave: () => Promise.resolve({ ok: true, output: 'C:\\\\Users\\\\you\\\\Documents\\\\report-edited.pdf', pages: 3, forms: ['Full name'], signatures: 1 }),
      imageInfo: () => Promise.resolve({ ok: true, width: 800, height: 600, format: 'png', size: 420000, hasExif: true }),
      imageRead: () => Promise.resolve({ ok: false, error: 'No preview in the design harness.' }),
      imageSave: () => Promise.resolve({ ok: true, output: 'C:\\\\Users\\\\you\\\\Downloads\\\\holiday-photo-edited.png', width: 800, height: 600, size: 380000, exifRemoved: true }),
      planRename: () => Promise.resolve({ ok: true, dir: 'C:\\\\Users\\\\you\\\\Documents', rows: [{ from: 'IMG_001.jpg', to: 'Trip 001.jpg', status: 'ok', reason: '' }, { from: 'IMG_002.jpg', to: 'Trip 002.jpg', status: 'ok', reason: '' }], changed: 2 }),
      applyRename: () => Promise.resolve({ ok: true, count: 2 }),
      videoProbe: () => Promise.resolve({ ok: true, duration: 42.5, width: 1920, height: 1080, videoCodec: 'h264', audioCodec: 'aac', hasAudio: true }),
      videoTrim: () => Promise.resolve({ ok: true, output: 'C:\\\\Users\\\\you\\\\Videos\\\\clip-trim.mp4', mode: 'copy', duration: 5, size: 4200000 }),
      videoJoin: () => Promise.resolve({ ok: true, output: 'C:\\\\Users\\\\you\\\\Videos\\\\joined.mp4', mode: 'copy', duration: 12, size: 9200000 }),
      shred: () => Promise.resolve({ ok: true, shredded: 1, results: [{ ok: true, path: 'C:\\\\Temp\\\\secret.txt', passes: 3, bytes: 1200 }] }),
      checksum: () => Promise.resolve({ ok: true, name: 'Omnicast-Setup-1.5.0.exe', size: 82000000, algorithm: 'sha256', hash: '3f2b8c1d9e4a7f6b0c5d2e1a8f7b6c5d4e3f2a1b0c9d8e7f6a5b4c3d2e1f0a9b' }),
      cancel: () => Promise.resolve({ ok: true }),
      onOpenFiles: () => () => {},
      onToolProgress: () => () => {},
    },
  };

  function inspectFallback(name, i) {
    const ext = (name.split('.').pop() || 'bin').toLowerCase();
    const fmt = INFO.formats.find((f) => f.ext === ext) ? ext : 'txt';
    const meta = INFO.formats.find((f) => f.ext === fmt);
    return {
      path: name, name, dir: 'C:\\\\Users\\\\you\\\\Downloads', size: 12000 + i * 3400,
      format: fmt, formatLabel: meta.label, category: meta.cat, detectedBy: 'extension',
      extension: ext, targets: FILES[0].targets, error: null,
    };
  }
})();`;
}

const app = http.createServer((req, res) => {
  const url = req.url.split('?')[0];

  if (url === '/' || url === '/index.html') {
    const html = fs.readFileSync(path.join(RENDERER, 'index.html'), 'utf8');
    // Inject the stub ahead of the real app code.
    const injected = html.replace('<script src="app.js"></script>', '<script src="/stub.js"></script>\n<script src="app.js"></script>');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(injected);
    return;
  }

  if (url === '/stub.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
    res.end(buildStub());
    return;
  }

  const file = path.join(RENDERER, path.basename(url));
  if (fs.existsSync(file) && fs.statSync(file).isFile()) {
    const type = file.endsWith('.css') ? 'text/css' : file.endsWith('.js') ? 'application/javascript' : 'text/plain';
    res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8` });
    res.end(fs.readFileSync(file));
    return;
  }

  res.writeHead(404);
  res.end('not found');
});

app.listen(PORT, '127.0.0.1', () => {
  console.log(`Omnicast design harness on http://127.0.0.1:${PORT}`);
  console.log('Real format registry and plan graph; file IO is stubbed.');
});
