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
