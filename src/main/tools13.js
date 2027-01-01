'use strict';

/**
 * The 13 tools added on top of the converter: folder batch convert, Explorer /
 * Finder menu registration, target size mode, paste to convert, merge and split,
 * screen recorder export, audio studio, archive manager, PDF editor, image
 * editor, batch renamer, video trimmer, file shredder and checksum.
 *
 * Every job works on real files, reports plain errors and can be stopped. The
 * pure helpers are exported so the checks can run them without a window.
 */

const fsp = require('fs/promises');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { pathToFileURL } = require('url');
const { runProcess, humanSize } = require('../core/util');
const bins = require('../core/bins');
const { inspect, convertJob } = require('../core/convert');
const { toolError } = require('../core/plain-error');
const log = require('../core/log');
const everyday = require('./everyday');

const IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'webp', 'avif', 'tif', 'tiff', 'gif', 'bmp']);
const AUDIO_EXT = new Set(['mp3', 'm4a', 'aac', 'wav', 'flac', 'ogg', 'opus', 'wma']);
const VIDEO_EXT = new Set(['mp4', 'mov', 'mkv', 'webm', 'avi', 'm4v', 'ts', 'm2ts', 'mpg', 'mpeg', 'wmv', 'flv']);
const PDF_EXT = new Set(['pdf']);

const CANCELLED = 'Stopped at your request.';
const stopped = (signal) => Boolean(signal && signal.aborted);

function splitName(file) {
  const ext = path.extname(file);
  return { name: path.basename(file, ext), ext };
}

function uniquePath(target) {
  if (!fs.existsSync(target)) return target;
  const { name, ext } = splitName(target);
  const dir = path.dirname(target);
  for (let n = 2; n < 10000; n += 1) {
    const candidate = path.join(dir, `${name} (${n})${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  return path.join(dir, `${name}-${Date.now()}${ext}`);
}

const extOf = (p) => path.extname(String(p || '')).slice(1).toLowerCase();
const base64Of = (buf) => Buffer.from(buf).toString('base64');

function ffmpegBin() {
  const bin = bins.ffmpegPath();
  if (!bin || !fs.existsSync(bin)) throw new Error('The bundled FFmpeg binary is missing on this build.');
  return bin;
}

function ffprobeBin() {
  const bin = bins.ffprobePath();
  if (!bin || !fs.existsSync(bin)) throw new Error('The bundled FFprobe binary is missing on this build.');
  return bin;
}

async function ffmpeg(args, opts = {}) {
  const bin = ffmpegBin();
  return runProcess(bin, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], opts);
}

async function probeMedia(file) {
  const bin = ffprobeBin();
  const { stdout } = await runProcess(bin, [
    '-v', 'error',
    '-show_entries',
    'format=duration,bit_rate:stream=index,codec_type,codec_name,width,height,avg_frame_rate,r_frame_rate,pix_fmt,channels,sample_rate,bit_rate',
    '-of', 'json',
    file,
  ]);
  const data = JSON.parse(stdout || '{}');
  const streams = data.streams || [];
  const v = streams.find((s) => s.codec_type === 'video');
  const a = streams.find((s) => s.codec_type === 'audio');
  const fpsText = (v && (v.avg_frame_rate || v.r_frame_rate)) || '';
  let fps = 0;
  const m = /^(\d+)\/(\d+)$/.exec(fpsText);
  if (m && Number(m[2])) fps = Number(m[1]) / Number(m[2]);
  return {
    duration: Number(data?.format?.duration) || 0,
    bitrate: Number(data?.format?.bit_rate) || 0,
    hasVideo: Boolean(v),
    hasAudio: Boolean(a),
    videoCodec: v?.codec_name || null,
    audioCodec: a?.codec_name || null,
    width: Number(v?.width) || 0,
    height: Number(v?.height) || 0,
    pixFmt: v?.pix_fmt || null,
    fps,
    channels: Number(a?.channels) || 0,
    sampleRate: Number(a?.sample_rate) || 0,
  };
}

// ---------------------------------------------------------------------------
// 1. folder batch convert
// ---------------------------------------------------------------------------

async function folderScan(payload, ctx = {}) {
  const dir = String(payload?.dir || '').trim();
  if (!dir) return { ok: false, error: 'Choose a folder first.' };
  let folderDir = false;
  try {
    folderDir = fs.existsSync(dir) && fs.statSync(dir).isDirectory();
  } catch {
    folderDir = false;
  }
  if (!folderDir) return { ok: false, error: 'That folder does not exist.' };
  const folder = require('../core/folder');
  const target = String(payload?.target || '').toLowerCase().replace(/^\./, '');
  const recursive = payload?.recursive !== false;
  const outputDir = String(payload?.outputDir || '') || path.join(dir, 'converted');
  try {
    const plan = await folder.planFolder(
      { root: dir, target, outputDir, keepTree: payload?.keepTree === true, skipExisting: false, recursive },
      inspect
    );
    const files = plan.jobs.map((j) => ({ path: j.inputPath, relDir: j.relDir || '', format: j.inputFormat, target: j.targetFormat }));
    return { ok: true, dir, target, recursive, files, skipped: plan.skipped || [], truncated: Boolean(plan.truncated) };
  } catch (err) {
    return { ok: false, error: toolError(err, { action: 'scan', file: dir, next: 'check that the folder can be read, then try again.', tool: 'folder_batch' }) };
  }
}

async function folderBatch(payload, run, ctx = {}) {
  const dir = String(payload?.dir || '').trim();
  const target = String(payload?.target || '').toLowerCase().replace(/^\./, '');
  if (!dir) return { ok: false, error: 'Choose a folder first.' };
  if (!target) return { ok: false, error: 'Choose an output format first.' };
  const F = require('../core/formats');
  if (!F.isFormat(target)) return { ok: false, error: `"${target}" is not a format this app writes.` };
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return { ok: false, error: 'That folder does not exist.' };
  const recursive = payload?.recursive !== false;
  const keepTree = payload?.keepTree === true;
  const outputDir = String(payload?.outputDir || '') || path.join(dir, 'converted');
  const folder = require('../core/folder');
  let plan;
  try {
    plan = await folder.planFolder(
      { root: dir, target, outputDir, keepTree, skipExisting: Boolean(payload?.skipExisting), recursive },
      inspect
    );
  } catch (err) {
    return { ok: false, error: toolError(err, { action: 'scan', file: dir, next: 'check that the folder can be read, then try again.', tool: 'folder_batch' }) };
  }
  if (!plan.jobs.length) {
    return {
      ok: false,
      error: `No file in that folder can become ${target}.`,
      files: [],
      skipped: plan.skipped || [],
      summary: { done: 0, failed: 0, total: 0 },
    };
  }
  const jobs = plan.jobs.map((j, i) => ({ ...j, id: `folder-${i}` }));
  const options = {
    quality: Number(payload?.quality) || 90,
    keepMetadata: Boolean(payload?.keepMetadata),
    pdfCompression: payload?.pdfCompression || 'high',
    videoQuality: payload?.videoQuality || 'fast',
    encoding: payload?.encoding || 'utf8',
    lineEnding: payload?.lineEnding || 'lf',
  };
  const perFile = new Map();
  const { results, summary } = await require('../core/batch').runBatch(jobs, {
    concurrency: 2,
    signal: run?.signal,
    host: ctx.host,
    onProgress: (job, fraction, note) => {
      if (job?.id) perFile.set(job.id, { fraction, note: note || '' });
      const index = job?.id ? Number(String(job.id).split('-')[1]) || 0 : 0;
      run?.report(
        Math.min(0.99, (index + fraction) / jobs.length),
        `${job?.name || ''}${note ? ` ${note}` : ''}`.trim()
      );
    },
    onItem: () => {},
  });
  const files = results.map((r) => ({
    input: r.job?.inputPath || '',
    name: r.job?.name || path.basename(r.job?.inputPath || ''),
    ok: Boolean(r.ok),
    outputs: r.outputs || [],
    output: r.primary || (r.outputs && r.outputs[0]) || '',
    error: r.ok ? null : r.cancelled ? 'Stopped' : r.error,
  }));
  run?.report(1, 'Done');
  return {
    ok: summary.failed === 0 || summary.done > 0,
    cancelled: stopped(run?.signal),
    dir,
    target,
    outputDir,
    recursive,
    keepTree,
    files,
    summary,
    skipped: plan.skipped || [],
    truncated: Boolean(plan.truncated),
    error: summary.done ? null : files[0]?.error || 'No file was converted.',
  };
}

// ---------------------------------------------------------------------------
// 2. context menu registration (Explorer / Finder)
// ---------------------------------------------------------------------------

/** The file paths passed after --convert on a launch from the context menu. */
function parseOpenArgs(argv) {
  const list = Array.isArray(argv) ? argv : [];
  const out = [];
  for (let i = 0; i < list.length; i += 1) {
    if (list[i] === '--convert' || list[i] === '--convert-with-omnicast') {
      for (let j = i + 1; j < list.length; j += 1) {
        const a = String(list[j] || '');
        if (!a || a.startsWith('--')) break;
        out.push(a);
      }
    }
  }
  return [...new Set(out)];
}

const CONTEXT_KEY = 'OmnicastConvert';
const MAC_SERVICE_NAME = 'Convert with Omnicast';

function macServiceDir(home) {
  return path.join(home || os.homedir(), 'Library', 'Services', `${MAC_SERVICE_NAME}.workflow`);
}

function workflowXml(appPath) {
  const script = `for f in "$@"; do /usr/bin/open -a "${appPath}" --args --convert "$f"; done`;
  const escaped = script.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>AMApplicationBuild</key><string>523</string>
  <key>AMApplicationVersion</key><string>2.10</string>
  <key>AMDocumentVersion</key><string>2</string>
  <key>actions</key>
  <array>
    <dict>
      <key>action</key>
      <dict>
        <key>AMAccepts</key><dict><key>Container</key><string>List</string><key>Optional</key><true/><key>Types</key><array><string>com.apple.cocoa.string</string></array></dict>
        <key>AMActionVersion</key><string>2.0.3</string>
        <key>AMApplication</key><array><string>Automator</string></array>
        <key>AMParameterProperties</key><dict><key>COMMAND_STRING</key><dict/><key>CheckedForUserDefaultShell</key><dict/><key>inputMethod</key><dict/><key>shell</key><dict/><key>source</key><dict/></dict>
        <key>AMProvides</key><dict><key>Container</key><string>List</string><key>Types</key><array><string>com.apple.cocoa.string</string></array></dict>
        <key>ActionBundlePath</key><string>/System/Library/Automator/Run Shell Script.action</string>
        <key>ActionName</key><string>Run Shell Script</string>
        <key>ActionParameters</key>
        <dict>
          <key>COMMAND_STRING</key><string>${escaped}</string>
          <key>CheckedForUserDefaultShell</key><true/>
          <key>inputMethod</key><integer>1</integer>
          <key>shell</key><string>/bin/bash</string>
          <key>source</key><string></string>
        </dict>
        <key>BundleIdentifier</key><string>com.apple.RunShellScript</string>
        <key>CFBundleVersion</key><string>2.0.3</string>
        <key>CanShowSelectedItemsWhenRun</key><false/>
        <key>CanShowWhenRun</key><true/>
        <key>Category</key><array><string>AMCategoryUtilities</string></array>
        <key>Class Name</key><string>RunShellScriptAction</string>
        <key>InputUUID</key><string>2E4E6B52-3F2A-4D2E-9C5B-6A7B8C9D0E11</string>
        <key>Keywords</key><array><string>Shell</string><string>Script</string><string>Command</string><string>Run</string><string>Unix</string></array>
        <key>OutputUUID</key><string>2E4E6B52-3F2A-4D2E-9C5B-6A7B8C9D0E12</string>
        <key>UUID</key><string>2E4E6B52-3F2A-4D2E-9C5B-6A7B8C9D0E13</string>
        <key>UnlocalizedApplications</key><array><string>Automator</string></array>
        <key>arguments</key><dict/>
        <key>isViewVisible</key><integer>1</integer>
      </dict>
      <key>isViewVisible</key><integer>1</integer>
    </dict>
  </array>
  <key>workflowMetaData</key>
  <dict>
    <key>serviceApplicationBundleID</key><string>com.apple.finder</string>
    <key>serviceApplicationPath</key><string>/System/Library/CoreServices/Finder.app</string>
    <key>serviceInputTypeIdentifier</key><string>com.apple.Automator.fileSystemObject</string>
    <key>serviceOutputTypeIdentifier</key><string>com.apple.Automator.nothing</string>
    <key>serviceProcessesInput</key><integer>0</integer>
    <key>workflowTypeIdentifier</key><string>com.apple.Automator.servicesMenu</string>
  </dict>
</dict>
</plist>
`;
}

function workflowInfoPlist() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>NSServices</key>
  <array>
    <dict>
      <key>NSMenuItem</key>
      <dict><key>default</key><string>${MAC_SERVICE_NAME}</string></dict>
      <key>NSMessage</key><string>runWorkflowAsService</string>
      <key>NSRequiredContext</key><dict><key>NSApplicationIdentifier</key><string>com.apple.finder</string></dict>
      <key>NSSendFileTypes</key><array><string>public.item</string></array>
    </dict>
  </array>
</dict>
</plist>
`;
}

/** Plain command lines used on Windows; exported so the checks can read them. */
function windowsContextCommands(exePath) {
  const exe = exePath || process.execPath;
  const reg = 'reg.exe';
  const root = 'HKCU\\Software\\Classes';
  const command = `"${exe}" --convert "%1"`;
  return [
    { bin: reg, args: ['add', `${root}\\*\\shell\\OmnicastConvert`, '/ve', '/d', 'Convert with Omnicast', '/f'] },
    { bin: reg, args: ['add', `${root}\\*\\shell\\OmnicastConvert`, '/v', 'Icon', '/d', exe, '/f'] },
    { bin: reg, args: ['add', `${root}\\*\\shell\\OmnicastConvert\\command`, '/ve', '/d', command, '/f'] },
    { bin: reg, args: ['add', `${root}\\Directory\\shell\\OmnicastConvert`, '/ve', '/d', 'Convert with Omnicast', '/f'] },
    { bin: reg, args: ['add', `${root}\\Directory\\shell\\OmnicastConvert`, '/v', 'Icon', '/d', exe, '/f'] },
    { bin: reg, args: ['add', `${root}\\Directory\\shell\\OmnicastConvert\\command`, '/ve', '/d', command, '/f'] },
  ];
}

function windowsContextRemoveCommands() {
  const reg = 'reg.exe';
  const root = 'HKCU\\Software\\Classes';
  return [
    { bin: reg, args: ['delete', `${root}\\*\\shell\\OmnicastConvert`, '/f'] },
    { bin: reg, args: ['delete', `${root}\\Directory\\shell\\OmnicastConvert`, '/f'] },
  ];
}

async function contextStatus(platform = process.platform) {
  if (platform === 'win32') {
    try {
      const { stdout } = await runProcess('reg.exe', [
        'query', 'HKCU\\Software\\Classes\\*\\shell\\OmnicastConvert\\command', '/ve',
      ]);
      return { ok: true, registered: /--convert/i.test(stdout), platform };
    } catch {
      return { ok: true, registered: false, platform };
    }
  }
  if (platform === 'darwin') {
    return { ok: true, registered: fs.existsSync(macServiceDir()), platform, service: MAC_SERVICE_NAME };
  }
  return { ok: true, registered: false, platform, unsupported: true };
}

async function contextInstall(payload) {
  try {
    return await contextInstallInner(payload);
  } catch (err) {
    return { ok: false, error: toolError(err, { action: 'update the Explorer and Finder menu', subject: 'the menu entry', next: 'try again, or set it up again from Settings.', tool: 'context_menu' }) };
  }
}

async function contextInstallInner(payload) {
  const enable = payload?.enable !== false;
  const platform = process.platform;
  if (platform === 'win32') {
    const exe = process.execPath;
    if (enable) {
      const icon = [`/t`, 'REG_SZ'].length ? [`/d`, exe, '/f'] : [];
      void icon;
      // HKCU entries need no administrator rights.
      await runProcess('reg.exe', ['add', 'HKCU\\Software\\Classes\\*\\shell\\OmnicastConvert', '/ve', '/d', 'Convert with Omnicast', '/f']);
      await runProcess('reg.exe', ['add', 'HKCU\\Software\\Classes\\*\\shell\\OmnicastConvert', '/v', 'Icon', '/d', exe, '/f']);
      await runProcess('reg.exe', ['add', 'HKCU\\Software\\Classes\\*\\shell\\OmnicastConvert\\command', '/ve', '/d', `"${exe}" --convert "%1"`, '/f']);
      await runProcess('reg.exe', ['add', 'HKCU\\Software\\Classes\\Directory\\shell\\OmnicastConvert', '/ve', '/d', 'Convert with Omnicast', '/f']);
      await runProcess('reg.exe', ['add', 'HKCU\\Software\\Classes\\Directory\\shell\\OmnicastConvert', '/v', 'Icon', '/d', exe, '/f']);
      await runProcess('reg.exe', ['add', 'HKCU\\Software\\Classes\\Directory\\shell\\OmnicastConvert\\command', '/ve', '/d', `"${exe}" --convert "%1"`, '/f']);
      // Multi-select: Windows 11 shows the entry in the main context menu.
      await runProcess('reg.exe', ['add', 'HKCU\\Software\\Classes\\*\\shell\\OmnicastConvert', '/v', 'MultiSelectModel', '/d', 'Player', '/f']).catch(() => {});
      return { ok: true, registered: true, platform, message: 'Explorer now shows "Convert with Omnicast" when you right-click a file or folder.' };
    }
    for (const key of ['HKCU\\Software\\Classes\\*\\shell\\OmnicastConvert', 'HKCU\\Software\\Classes\\Directory\\shell\\OmnicastConvert']) {
      await runProcess('reg.exe', ['delete', key, '/f']).catch(() => {});
    }
    return { ok: true, registered: false, platform, message: 'The Explorer menu entry was removed.' };
  }
  if (platform === 'darwin') {
    const dir = macServiceDir();
    if (!enable) {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
      await runProcess('/System/Library/CoreServices/pbs', ['-update']).catch(() => {});
      return { ok: true, registered: false, platform, message: 'The Finder Quick Action was removed.' };
    }
    const appPath = appBundlePath();
    await fsp.mkdir(path.join(dir, 'Contents'), { recursive: true });
    await fsp.writeFile(path.join(dir, 'Contents', 'document.wflow'), workflowXml(appPath), 'utf8');
    await fsp.writeFile(path.join(dir, 'Contents', 'Info.plist'), workflowInfoPlist(), 'utf8');
    await runProcess('/System/Library/CoreServices/pbs', ['-update']).catch(() => {});
    return {
      ok: true,
      registered: true,
      platform,
      message: 'Finder now lists "Convert with Omnicast" under Quick Actions (right-click, Quick Actions, Customize to enable it).',
    };
  }
  return { ok: false, error: 'The Explorer and Finder menu can only be set up on Windows or macOS.' };
}

function appBundlePath() {
  if (process.platform === 'darwin' && process.execPath) {
    const idx = process.execPath.indexOf('.app/Contents/MacOS');
    if (idx > 0) return process.execPath.slice(0, idx + 4);
  }
  return process.execPath;
}

// ---------------------------------------------------------------------------
// 3. target size mode
// ---------------------------------------------------------------------------

function kindOf(file) {
  const info = inspect(file);
  const fmt = String(info.format || extOf(file) || '').toLowerCase();
  if (fmt === 'jpg') return IMAGE_EXT.has('jpg') ? 'image' : 'unknown';
  if (info.category === 'image' || IMAGE_EXT.has(fmt)) return 'image';
  if (info.category === 'audio' || AUDIO_EXT.has(fmt)) return 'audio';
  if (info.category === 'video' || VIDEO_EXT.has(fmt)) return 'video';
  if (fmt === 'pdf' || info.category === 'document' && fmt === 'pdf') return 'pdf';
  return 'unknown';
}

async function encodeImageToTarget(file, format, targetBytes, opts = {}) {
  const sharp = require('sharp');
  const meta = await sharp(file, { failOn: 'none' }).metadata();
  let baseWidth = meta.width || 1000;
  const fmt = format === 'jpeg' ? 'jpg' : format;
  const qLow = 20;
  const qHigh = 95;
  let best = null;
  let scale = 1;

  const render = async (width, quality) => {
    let p = sharp(file, { failOn: 'none' }).rotate();
    if (opts.keepMetadata) p = p.withMetadata();
    if (width && width < baseWidth) p = p.resize({ width: Math.max(32, Math.round(width)) });
    if (fmt === 'jpg') p = p.flatten({ background: '#ffffff' }).jpeg({ quality, mozjpeg: true });
    else if (fmt === 'webp') p = p.webp({ quality });
    else if (fmt === 'avif') p = p.avif({ quality: Math.max(1, quality) });
    else if (fmt === 'png') p = p.png({ compressionLevel: 9, palette: true, quality });
    else p = p.toFormat(fmt);
    return p.toBuffer();
  };

  for (let round = 0; round < 6; round += 1) {
    let low = qLow;
    let high = qHigh;
    let roundBest = null;
    for (let i = 0; i < 7; i += 1) {
      const q = Math.round((low + high) / 2);
      const buf = await render(baseWidth * scale, q);
      if (buf.length <= targetBytes) {
        roundBest = { buf, q, scale };
        low = q + 1;
      } else {
        high = q - 1;
      }
      if (low > high) break;
    }
    if (roundBest) {
      best = roundBest;
      break;
    }
    scale *= 0.82;
    if (baseWidth * scale < 64) break;
  }
  if (!best) best = { buf: await render(baseWidth * scale, qLow), q: qLow, scale };
  return best;
}

async function pdfRenderPages(file, scale, quality) {
  const sharp = require('sharp');
  const { createCanvas } = require('@napi-rs/canvas');
  const { unpacked } = bins;
  const pdfjs = await import(pathToFileURL(unpacked(require.resolve('pdfjs-dist/legacy/build/pdf.mjs'))).href);
  const root = unpacked(path.dirname(require.resolve('pdfjs-dist/package.json')));
  const data = new Uint8Array(await fsp.readFile(file));
  const task = pdfjs.getDocument({
    data,
    cMapUrl: `${pathToFileURL(path.join(root, 'cmaps')).href}/`,
    cMapPacked: true,
    standardFontDataUrl: `${pathToFileURL(path.join(root, 'standard_fonts')).href}/`,
    useSystemFonts: true,
    isEvalSupported: false,
    disableFontFace: true,
  });
  const doc = await task.promise;
  const jpegs = [];
  try {
    for (let i = 1; i <= doc.numPages; i += 1) {
      const page = await doc.getPage(i);
      const viewport = page.getViewport({ scale });
      const width = Math.max(1, Math.floor(viewport.width));
      const height = Math.max(1, Math.floor(viewport.height));
      const canvas = createCanvas(width, height);
      const canvasContext = canvas.getContext('2d');
      canvasContext.fillStyle = '#ffffff';
      canvasContext.fillRect(0, 0, width, height);
      // eslint-disable-next-line no-await-in-loop
      await page.render({ canvasContext, canvas: null, viewport }).promise;
      const raw = canvas.toBuffer('image/png');
      // eslint-disable-next-line no-await-in-loop
      const jpeg = await sharp(raw).flatten({ background: '#ffffff' }).jpeg({ quality, mozjpeg: true }).toBuffer();
      jpegs.push(jpeg);
      page.cleanup();
    }
  } finally {
    await task.destroy().catch(() => {});
  }
  return jpegs;
}

async function jpegsToPdf(jpegs) {
  const { PDFDocument } = require('pdf-lib');
  const out = await PDFDocument.create();
  for (const jpeg of jpegs) {
    const img = await out.embedJpg(jpeg);
    const w = img.width * 0.75;
    const h = img.height * 0.75;
    const page = out.addPage([w, h]);
    page.drawImage(img, { x: 0, y: 0, width: w, height: h });
  }
  out.setProducer('Omnicast');
  return Buffer.from(await out.save({ useObjectStreams: true }));
}

async function encodePdfToTarget(file, targetBytes, run) {
  const candidates = [
    { scale: 1.5, q: 85 }, { scale: 1.3, q: 75 }, { scale: 1.15, q: 65 }, { scale: 1.0, q: 55 },
    { scale: 0.85, q: 45 }, { scale: 0.7, q: 35 }, { scale: 0.55, q: 25 }, { scale: 0.42, q: 20 },
  ];
  let best = null;
  let bestMeta = null;
  for (const c of candidates) {
    if (stopped(run?.signal)) throw new Error(CANCELLED);
    // eslint-disable-next-line no-await-in-loop
    const jpegs = await pdfRenderPages(file, c.scale, c.q);
    // eslint-disable-next-line no-await-in-loop
    const pdf = await jpegsToPdf(jpegs);
    best = pdf;
    bestMeta = c;
    if (pdf.length <= targetBytes) break;
  }
  return { buffer: best, meta: bestMeta };
}

async function targetEstimate(payload) {
  const file = String(payload?.path || '');
  const targetBytes = Math.max(1024, Math.round(Number(payload?.targetMB) * 1024 * 1024));
  if (!file) return { ok: false, error: 'Choose a file first.' };
  if (!fs.existsSync(file)) return { ok: false, error: 'That file does not exist.' };
  const kind = kindOf(file);
  if (kind === 'unknown') return { ok: false, error: 'Target size mode works on images, audio, video and PDFs.' };
  const source = fs.statSync(file).size;
  try {
    if (source <= targetBytes) {
      return { ok: true, kind, sourceBytes: source, targetBytes, estimatedBytes: source, alreadyFits: true };
    }
    if (kind === 'image') {
      const sharp = require('sharp');
      const meta = await sharp(file, { failOn: 'none' }).metadata();
      // Quick trial at a mid quality to show an honest estimate.
      const trialTarget = targetBytes;
      const format = ['jpg', 'webp', 'avif', 'png'].includes(payload?.format) ? payload.format : 'jpg';
      const best = await encodeImageToTarget(file, format, trialTarget);
      return { ok: true, kind, sourceBytes: source, targetBytes, estimatedBytes: best.buf.length, width: meta.width, height: meta.height, quality: best.q, scale: best.scale };
    }
    if (kind === 'audio') {
      const meta = await probeMedia(file);
      const duration = meta.duration || 1;
      const format = ['mp3', 'm4a', 'wav'].includes(payload?.format) ? payload.format : 'mp3';
      const kbps = Math.max(24, Math.min(320, Math.floor((targetBytes * 8) / duration / 1000 * 0.96)));
      const estimatedBytes = format === 'wav' ? source : Math.round((kbps * 1000 * duration) / 8);
      return { ok: true, kind, sourceBytes: source, targetBytes, estimatedBytes, duration, bitrateKbps: kbps, format };
    }
    if (kind === 'video') {
      const meta = await probeMedia(file);
      const duration = meta.duration || 1;
      const audioKbps = meta.hasAudio ? 128 : 0;
      const totalKbps = Math.max(120, Math.floor((targetBytes * 8) / duration / 1000 * 0.95));
      const videoKbps = Math.max(80, totalKbps - audioKbps);
      const estimatedBytes = Math.round(((videoKbps + audioKbps) * 1000 * duration) / 8);
      return { ok: true, kind, sourceBytes: source, targetBytes, estimatedBytes, duration, videoKbps, audioKbps };
    }
    // PDF
    const { PDFDocument } = require('pdf-lib');
    const doc = await PDFDocument.load(await fsp.readFile(file), { ignoreEncryption: true });
    const first = await pdfRenderPages(file, 1.0, 55).catch(() => []);
    let estimatedBytes = targetBytes;
    if (first.length) {
      const single = first[0].length;
      const perPage = Math.max(2500, single);
      estimatedBytes = Math.min(source, Math.max(2048, Math.round(perPage * doc.getPageCount() * 0.98 + 1024)));
    }
    return { ok: true, kind, sourceBytes: source, targetBytes, estimatedBytes, pages: doc.getPageCount() };
  } catch (err) {
    return { ok: false, error: toolError(err, { action: 'estimate the size of', file, next: 'try another file or choose a different target.', tool: 'target_size' }) };
  }
}

async function targetRun(payload, run) {
  const file = String(payload?.path || '');
  const targetBytes = Math.max(1024, Math.round(Number(payload?.targetMB) * 1024 * 1024));
  if (!file) return { ok: false, error: 'Choose a file first.' };
  if (!fs.existsSync(file)) return { ok: false, error: 'That file does not exist.' };
  const kind = kindOf(file);
  if (kind === 'unknown') return { ok: false, error: 'Target size mode works on images, audio, video and PDFs.' };
  const outputDir = String(payload?.outputDir || '') || path.dirname(file);
  let source;
  const { name } = splitName(file);
  try {
    await fsp.mkdir(outputDir, { recursive: true });
    source = fs.statSync(file).size;
    if (source <= targetBytes && !payload?.force) {
      const copy = uniquePath(path.join(outputDir, `${name}-small${path.extname(file)}`));
      await fsp.copyFile(file, copy);
      return { ok: true, kind, output: copy, targetBytes, sourceBytes: source, actualBytes: source, withinTarget: true, note: 'The original already fits the target size, so it was copied.' };
    }
  } catch (err) {
    return { ok: false, error: toolError(err, { action: 'prepare the output folder for', file, next: 'choose another output folder or try again.', tool: 'target_size' }) };
  }
  try {
    if (kind === 'image') {
      const sharp = require('sharp');
      const format = ['jpg', 'webp', 'avif', 'png'].includes(payload?.format) ? payload.format : 'jpg';
      const best = await encodeImageToTarget(file, format, targetBytes, { keepMetadata: Boolean(payload?.keepMetadata) });
      const out = uniquePath(path.join(outputDir, `${name}-${Math.round(targetBytes / 1024)}kb.${format}`));
      await fsp.writeFile(out, best.buf);
      const actual = fs.statSync(out).size;
      run?.report(1, 'Done');
      return { ok: true, kind, output: out, targetBytes, sourceBytes: source, actualBytes: actual, withinTarget: actual <= targetBytes, quality: best.q, scale: best.scale };
    }
    if (kind === 'audio') {
      const meta = await probeMedia(file);
      const duration = meta.duration || 1;
      const format = ['mp3', 'm4a', 'wav'].includes(payload?.format) ? payload.format : 'mp3';
      const ext = format;
      const out = uniquePath(path.join(outputDir, `${name}-${Math.round(targetBytes / 1024)}kb.${ext}`));
      if (format === 'wav') {
        await ffmpeg(['-i', file, '-vn', '-c:a', 'pcm_s16le', out], { signal: run?.signal });
      } else {
        let kbps = Math.max(24, Math.min(320, Math.floor((targetBytes * 8) / duration / 1000 * 0.95)));
        let actual = 0;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const codec = format === 'm4a' ? ['-c:a', 'aac', '-b:a', `${kbps}k`, '-movflags', '+faststart'] : ['-c:a', 'libmp3lame', '-b:a', `${kbps}k`, '-id3v2_version', '3'];
          // eslint-disable-next-line no-await-in-loop
          await ffmpeg(['-i', file, '-vn', ...codec, out], { signal: run?.signal });
          // eslint-disable-next-line no-await-in-loop
          actual = fs.statSync(out).size;
          if (actual <= targetBytes) break;
          kbps = Math.max(16, Math.floor(kbps * 0.85));
        }
      }
      const actual = fs.statSync(out).size;
      run?.report(1, 'Done');
      return { ok: true, kind, output: out, targetBytes, sourceBytes: source, actualBytes: actual, withinTarget: actual <= targetBytes, format };
    }
    if (kind === 'video') {
      const meta = await probeMedia(file);
      const duration = meta.duration || 1;
      const out = uniquePath(path.join(outputDir, `${name}-${Math.round(targetBytes / 1024)}kb.mp4`));
      let totalKbps = Math.max(70, Math.floor((targetBytes * 8) / duration / 1000 * 0.9));
      let actual = 0;
      let videoKbps = 300;
      let audioKbps = 0;
      for (let attempt = 0; attempt < 7; attempt += 1) {
        audioKbps = meta.hasAudio ? Math.max(32, Math.min(128, Math.round(totalKbps * 0.18))) : 0;
        videoKbps = Math.max(32, totalKbps - audioKbps);
        const vf = [];
        if (videoKbps < 250) vf.push("scale='min(640,iw)':-2");
        else if (videoKbps < 600) vf.push("scale='min(1280,iw)':-2");
        const args = [
          '-i', file,
          '-c:v', 'libx264', '-preset', 'veryfast', '-b:v', `${videoKbps}k`, '-maxrate', `${Math.round(videoKbps * 1.15)}k`, '-bufsize', `${Math.round(videoKbps * 1.5)}k`,
          '-pix_fmt', 'yuv420p',
          ...(vf.length ? ['-vf', vf.join(',')] : []),
        ];
        if (meta.hasAudio) args.push('-c:a', 'aac', '-b:a', `${audioKbps}k`);
        else args.push('-an');
        args.push('-movflags', '+faststart', out);
        // eslint-disable-next-line no-await-in-loop
        await ffmpeg(args, {
          signal: run?.signal,
          onStderr: (chunk) => {
            const m = /time=(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(chunk);
            if (m) run?.report(Math.min(0.95, (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) / duration), 'Compressing');
          },
        });
        // eslint-disable-next-line no-await-in-loop
        actual = fs.statSync(out).size;
        if (actual <= targetBytes) break;
        totalKbps = Math.floor(totalKbps * 0.78);
        if (totalKbps < 55) break;
      }
      run?.report(1, 'Done');
      return { ok: true, kind, output: out, targetBytes, sourceBytes: source, actualBytes: actual, withinTarget: actual <= targetBytes, videoKbps };
    }
    // PDF
    const { buffer, meta } = await encodePdfToTarget(file, targetBytes, run);
    const out = uniquePath(path.join(outputDir, `${name}-${Math.round(targetBytes / 1024)}kb.pdf`));
    await fsp.writeFile(out, buffer);
    const actual = fs.statSync(out).size;
    run?.report(1, 'Done');
    return { ok: true, kind, output: out, targetBytes, sourceBytes: source, actualBytes: actual, withinTarget: actual <= targetBytes, renderScale: meta?.scale, quality: meta?.q };
  } catch (err) {
    if (err.name === 'AbortError' || stopped(run?.signal)) return { ok: false, cancelled: true, error: CANCELLED };
    return { ok: false, error: toolError(err, { action: 'compress', file, next: 'try a larger target size or another copy.', tool: 'target_size' }) };
  }
}

// ---------------------------------------------------------------------------
// 4. paste to convert
// ---------------------------------------------------------------------------

async function pasteConvert(payload) {
  const source = String(payload?.source || '');
  try {
    return await pasteConvertInner(payload);
  } catch (err) {
    return {
      ok: false,
      error: toolError(err, {
        action: 'convert',
        file: source,
        subject: 'the pasted image',
        next: 'copy the image again or save it as a file first.',
        tool: 'paste',
      }),
    };
  }
}

async function pasteConvertInner(payload) {
  const format = ['png', 'jpg', 'webp', 'pdf', 'bmp', 'tiff'].includes(payload?.format) ? payload.format : 'png';
  const outputDir = String(payload?.outputDir || '') || os.tmpdir();
  await fsp.mkdir(outputDir, { recursive: true });
  let source = String(payload?.source || '');
  if (!source) {
    const { clipboard } = require('electron');
    const img = clipboard.readImage();
    if (!img || img.isEmpty()) return { ok: false, error: 'The clipboard holds no image or screenshot. Copy one first.' };
    const tmpDir = path.join(os.tmpdir(), 'omnicast-paste');
    await fsp.mkdir(tmpDir, { recursive: true });
    source = path.join(tmpDir, `paste-${Date.now()}.png`);
    await fsp.writeFile(source, img.toPNG());
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const target = uniquePath(path.join(outputDir, `paste-${stamp}.${format}`));
  const sharp = require('sharp');
  const quality = Math.max(10, Math.min(100, Number(payload?.quality) || 90));
  const meta = await sharp(source, { failOn: 'none' }).metadata();
  let pipeline = sharp(source, { failOn: 'none' });
  if (!payload?.keepMetadata) pipeline = pipeline.rotate();
  if (payload?.stripMetadata !== false) {
    // Leaving metadata out is what strips EXIF, location and camera data.
  } else {
    pipeline = pipeline.withMetadata();
  }
  if (format === 'pdf') {
    const jpeg = await pipeline.flatten({ background: '#ffffff' }).jpeg({ quality }).toBuffer();
    const { PDFDocument } = require('pdf-lib');
    const doc = await PDFDocument.create();
    const img = await doc.embedJpg(jpeg);
    const page = doc.addPage([img.width * 0.75, img.height * 0.75]);
    page.drawImage(img, { x: 0, y: 0, width: page.getWidth(), height: page.getHeight() });
    await fsp.writeFile(target, await doc.save());
  } else if (format === 'jpg') {
    await pipeline.flatten({ background: '#ffffff' }).jpeg({ quality, mozjpeg: true }).toFile(target);
  } else if (format === 'webp') {
    await pipeline.webp({ quality }).toFile(target);
  } else if (format === 'bmp') {
    await pipeline.flatten({ background: '#ffffff' }).toFormat('bmp').toFile(target);
  } else if (format === 'tiff') {
    await pipeline.tiff({ quality }).toFile(target);
  } else {
    await pipeline.png({ compressionLevel: 9 }).toFile(target);
  }
  const size = fs.statSync(target).size;
  return { ok: true, source, temp: path.join(os.tmpdir(), 'omnicast-paste').length ? source.startsWith(path.join(os.tmpdir(), 'omnicast-paste')) : false, output: target, format, size, width: meta.width, height: meta.height };
}

// ---------------------------------------------------------------------------
// 5. merge and split (images join/split alongside the PDF toolkit)
// ---------------------------------------------------------------------------

async function imageMerge(payload) {
  const paths = (Array.isArray(payload?.paths) ? payload.paths : []).filter(Boolean);
  const output = String(payload?.output || '');
  if (paths.length < 2) return { ok: false, error: 'Add at least two images to join.' };
  if (!output) return { ok: false, error: 'Choose where to save the joined image.' };
  const direction = ['vertical', 'horizontal', 'grid'].includes(payload?.direction) ? payload.direction : 'vertical';
  const columns = Math.max(1, Math.min(20, Number(payload?.columns) || Math.ceil(Math.sqrt(paths.length))));
  const background = payload?.background || '#ffffff';
  const gap = Math.max(0, Math.min(200, Number(payload?.gap) || 0));
  try {
    const sharp = require('sharp');
    const metas = [];
    for (const p of paths) {
      // eslint-disable-next-line no-await-in-loop
      const meta = await sharp(p, { failOn: 'none' }).metadata();
      metas.push({ path: p, w: meta.width || 1, h: meta.height || 1 });
    }
    const maxW = Math.max(...metas.map((m) => m.w));
    const maxH = Math.max(...metas.map((m) => m.h));
    let width;
    let height;
    let places;
    if (direction === 'vertical') {
      width = maxW;
      height = metas.reduce((s, m) => s + m.h, 0) + gap * (metas.length - 1);
      let y = 0;
      places = metas.map((m) => {
        const place = { left: Math.round((maxW - m.w) / 2), top: Math.round(y) };
        y += m.h + gap;
        return place;
      });
    } else if (direction === 'horizontal') {
      width = metas.reduce((s, m) => s + m.w, 0) + gap * (metas.length - 1);
      height = maxH;
      let x = 0;
      places = metas.map((m) => {
        const place = { left: Math.round(x), top: Math.round((maxH - m.h) / 2) };
        x += m.w + gap;
        return place;
      });
    } else {
      const cols = Math.min(columns, metas.length);
      const rows = Math.ceil(metas.length / cols);
      width = cols * maxW + gap * (cols - 1);
      height = rows * maxH + gap * (rows - 1);
      places = metas.map((_m, i) => ({
        left: (i % cols) * (maxW + gap),
        top: Math.floor(i / cols) * (maxH + gap),
      }));
    }
    const composites = [];
    for (let i = 0; i < metas.length; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const buf = await sharp(metas[i].path, { failOn: 'none' }).toBuffer();
      composites.push({ input: buf, left: places[i].left, top: places[i].top });
    }
    await fsp.mkdir(path.dirname(output), { recursive: true });
    let pipeline = sharp({ create: { width, height, channels: 4, background } }).composite(composites);
    if (/\.jpe?g$/i.test(output)) pipeline = pipeline.flatten({ background }).jpeg({ quality: 92 });
    else if (/\.webp$/i.test(output)) pipeline = pipeline.webp({ quality: 92 });
    else pipeline = pipeline.png();
    await pipeline.toFile(output);
    const size = fs.statSync(output).size;
    return { ok: true, output, width, height, inputs: paths.length, size };
  } catch (err) {
    return { ok: false, error: toolError(err, { action: 'join the images into', file: output, next: 'try different pictures or another output name.', tool: 'image_merge' }) };
  }
}

async function imageSplit(payload) {
  const file = String(payload?.path || '');
  const outputDir = String(payload?.outputDir || '');
  if (!file) return { ok: false, error: 'Choose an image first.' };
  if (!outputDir) return { ok: false, error: 'Choose an output folder.' };
  const rows = Math.max(1, Math.min(50, Number(payload?.rows) || 2));
  const cols = Math.max(1, Math.min(50, Number(payload?.cols) || 2));
  if (rows * cols < 2) return { ok: false, error: 'Pick at least two parts (for example 2 rows or 2 columns).' };
  try {
    const sharp = require('sharp');
    const meta = await sharp(file, { failOn: 'none' }).metadata();
    const width = meta.width || 0;
    const height = meta.height || 0;
    if (!width || !height) return { ok: false, error: 'The image size could not be read.' };
    const { name, ext } = splitName(file);
    const outExt = ['.jpg', '.jpeg', '.png', '.webp', '.tif', '.tiff'].includes(ext.toLowerCase()) ? ext : '.png';
    await fsp.mkdir(outputDir, { recursive: true });
    const written = [];
    const cellW = Math.floor(width / cols);
    const cellH = Math.floor(height / rows);
    for (let r = 0; r < rows; r += 1) {
      for (let c = 0; c < cols; c += 1) {
        const left = c * cellW;
        const top = r * cellH;
        const w = c === cols - 1 ? width - left : cellW;
        const h = r === rows - 1 ? height - top : cellH;
        const target = uniquePath(path.join(outputDir, `${name}-part-r${r + 1}c${c + 1}${outExt}`));
        // eslint-disable-next-line no-await-in-loop
        await sharp(file, { failOn: 'none' }).extract({ left, top, width: w, height: h }).toFile(target);
        written.push({ path: target, width: w, height: h, row: r + 1, col: c + 1 });
      }
    }
    return { ok: true, written, rows, cols, width, height };
  } catch (err) {
    return { ok: false, error: toolError(err, { action: 'split', file, next: 'try another copy of the picture or fewer parts.', tool: 'image_split' }) };
  }
}

/** Join PDFs and/or images into one PDF, or images into one picture. */
async function mergeFiles(payload, run, ctx = {}) {
  const paths = (Array.isArray(payload?.paths) ? payload.paths : []).filter(Boolean);
  const output = String(payload?.output || '');
  if (paths.length < 2) return { ok: false, error: 'Add at least two files to join.' };
  if (!output) return { ok: false, error: 'Choose where to save the joined file.' };
  const outExt = extOf(output);
  if (['png', 'jpg', 'jpeg', 'webp'].includes(outExt)) {
    return imageMerge({ ...payload, output });
  }
  if (outExt !== 'pdf') return { ok: false, error: 'Choose a PDF or image output file.' };
  return everyday.makeBundle(
    { paths, mode: 'pdf', output, pageSize: payload?.pageSize || 'a4', margin: payload?.margin ?? 18, pdfCompression: payload?.pdfCompression || 'high' },
    run,
    ctx
  );
}

// ---------------------------------------------------------------------------
// 6. screen recorder export (renderer captures, main converts)
// ---------------------------------------------------------------------------

async function recordSave(payload) {
  const bytes = payload?.bytes;
  if (!bytes || !bytes.length) return { ok: false, error: 'The recording was empty.' };
  const dir = path.join(os.tmpdir(), 'omnicast-recordings');
  const file = path.join(dir, `recording-${Date.now()}.webm`);
  try {
    await fsp.mkdir(dir, { recursive: true });
    const buf = Buffer.from(bytes);
    await fsp.writeFile(file, buf);
    return { ok: true, path: file, size: buf.length };
  } catch (err) {
    return { ok: false, error: toolError(err, { action: 'save', subject: 'the recording', next: 'check that the temp folder can be written to, then try again.', tool: 'recorder' }) };
  }
}

async function recordExport(payload, run) {
  const file = String(payload?.path || '');
  const output = String(payload?.output || '');
  if (!file || !fs.existsSync(file)) return { ok: false, error: 'No recording to export.' };
  if (!output) return { ok: false, error: 'Choose where to save the recording.' };
  const format = payload?.format === 'gif' ? 'gif' : 'mp4';
  const meta = await probeMedia(file).catch(() => ({ duration: 0 }));
  const duration = meta.duration || 0;
  const start = Math.max(0, Number(payload?.trimStart) || 0);
  let end = Number(payload?.trimEnd) || 0;
  if (end && duration && end > duration) end = duration;
  if (end && end <= start) return { ok: false, error: 'The end time must be after the start time.' };
  const trim = ['-ss', String(start), ...(end ? ['-to', String(end)] : [])];
  try {
    await fsp.mkdir(path.dirname(output), { recursive: true });
    if (format === 'gif') {
      const fps = Math.max(5, Math.min(30, Number(payload?.gifFps) || 12));
      const width = Math.max(120, Math.min(1920, Number(payload?.gifWidth) || 640));
      const palette = "split[s0][s1];[s0]palettegen=max_colors=192[p];[s1][p]paletteuse=dither=bayer";
      await ffmpeg([...trim, '-i', file, '-vf', `fps=${fps},scale=${width}:-2:flags=lanczos,${palette}`, output], { signal: run?.signal });
    } else {
      await ffmpeg([...trim, '-i', file, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-an', output], { signal: run?.signal });
    }
    const size = fs.statSync(output).size;
    run?.report(1, 'Done');
    return { ok: true, output, format, size, duration };
  } catch (err) {
    if (err.name === 'AbortError' || stopped(run?.signal)) return { ok: false, cancelled: true, error: CANCELLED };
    return { ok: false, error: toolError(err, { action: 'export', file: output, next: 'try another format or another save folder.', tool: 'recorder' }) };
  }
}

// ---------------------------------------------------------------------------
// 7. audio studio
// ---------------------------------------------------------------------------

/** Pitch in semitones and tempo as a speed factor, read from the payload. */
function readShift(payload) {
  let pitchSemitones = 0;
  const rawPitch = payload ? payload.pitch : undefined;
  if (rawPitch !== undefined && rawPitch !== null && rawPitch !== '') {
    const n = Number(rawPitch);
    if (!Number.isFinite(n) || Math.abs(n) > 24) {
      return { error: 'Pitch change must be between -24 and 24 semitones.' };
    }
    pitchSemitones = n;
  }
  let tempo = 1;
  const rawTempo = payload ? payload.tempo : undefined;
  if (rawTempo !== undefined && rawTempo !== null && rawTempo !== '') {
    const n = Number(rawTempo);
    if (!Number.isFinite(n) || n < 0.25 || n > 4) {
      return { error: 'Tempo must be between 0.25 and 4 times the original speed.' };
    }
    tempo = n;
  }
  const pitchRatio = Math.pow(2, pitchSemitones / 12);
  const changed = Math.abs(pitchSemitones) > 0.0001 || Math.abs(tempo - 1) > 0.0001;
  return { shift: { pitchSemitones, tempo, pitchRatio, changed } };
}

let rubberbandAvailable = null;

/** Does the bundled FFmpeg carry the Rubber Band filter? Asked once per run. */
async function hasRubberband() {
  if (rubberbandAvailable !== null) return rubberbandAvailable;
  try {
    const { stdout, stderr } = await runProcess(ffmpegBin(), ['-hide_banner', '-filters']);
    const text = `${stdout || ''}\n${stderr || ''}`;
    rubberbandAvailable = /(^|\s)rubberband(\s|$)/m.test(text);
  } catch {
    rubberbandAvailable = false;
  }
  return rubberbandAvailable;
}

const cleanFactor = (value) => Number(Number(value).toFixed(4));

/**
 * One audio filter that shifts pitch and/or changes tempo.
 *
 * Rubber Band gives the cleanest result, so it is used when the bundled FFmpeg
 * has it. Without it, resampling plus atempo does the same job less smoothly
 * instead of failing.
 */
async function buildShiftFilter(shift) {
  if (!shift.changed) return { filter: '', engine: null };
  if (await hasRubberband()) {
    const options = [`tempo=${cleanFactor(shift.tempo)}`];
    if (Math.abs(shift.pitchRatio - 1) > 0.0001) options.push(`pitch=${cleanFactor(shift.pitchRatio)}`);
    options.push('transients=crisp', 'pitchq=quality', 'window=long');
    return { filter: `rubberband=${options.join(':')}`, engine: 'rubberband' };
  }
  // Fallback: resample to shift the pitch, then atempo to reach the tempo asked for.
  const parts = ['aresample=48000'];
  if (Math.abs(shift.pitchRatio - 1) > 0.0001) parts.push(`asetrate=${Math.round(48000 * shift.pitchRatio)}`, 'aresample=48000');
  let remaining = shift.tempo / shift.pitchRatio;
  while (remaining > 2.0001) {
    parts.push('atempo=2');
    remaining /= 2;
  }
  while (remaining < 0.4999) {
    parts.push('atempo=0.5');
    remaining /= 0.5;
  }
  if (Math.abs(remaining - 1) > 0.0001) parts.push(`atempo=${cleanFactor(remaining)}`);
  return { filter: parts.join(','), engine: 'atempo' };
}

async function audioStudio(payload, run) {
  const mode = ['cut', 'join', 'extract', 'normalize', 'convert'].includes(payload?.mode) ? payload.mode : 'convert';
  const paths = (Array.isArray(payload?.paths) ? payload.paths : []).filter(Boolean);
  if (!paths.length) return { ok: false, error: 'Add at least one audio or video file.' };
  if (mode === 'join' && paths.length < 2) return { ok: false, error: 'Add at least two files to join.' };
  const format = ['mp3', 'm4a', 'wav'].includes(payload?.format) ? payload.format : 'mp3';
  const outputDir = String(payload?.outputDir || '') || path.dirname(paths[0]);
  try {
    await fsp.mkdir(outputDir, { recursive: true });
  } catch (err) {
    return { ok: false, error: toolError(err, { action: 'prepare the output folder for', file: outputDir, next: 'choose another output folder or try again.', tool: 'audio' }) };
  }
  const lufs = Math.max(-30, Math.min(-8, Number(payload?.lufs) || -16));
  const normalize = mode === 'normalize' || payload?.normalize === true;
  const shiftCheck = readShift(payload);
  if (shiftCheck.error) return { ok: false, error: shiftCheck.error };
  const shift = shiftCheck.shift;
  const codecArgs = (fmt) => {
    if (fmt === 'wav') return ['-c:a', 'pcm_s16le'];
    if (fmt === 'm4a') return ['-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart'];
    return ['-c:a', 'libmp3lame', '-q:a', '2'];
  };
  const normFilter = normalize ? `loudnorm=I=${lufs}:TP=-1.5:LRA=11` : '';
  const shiftFilter = await buildShiftFilter(shift);
  const audioFilter = [shiftFilter.filter, normFilter].filter(Boolean).join(',');
  const shiftResult = shift.changed ? { engine: shiftFilter.engine, pitchSemitones: shift.pitchSemitones, tempo: shift.tempo } : {};
  try {
    let out;
    let outExt = format;
    if (mode === 'join') {
      out = uniquePath(path.join(outputDir, `joined-${Date.now()}.${outExt}`));
      const filters = [];
      const labels = [];
      paths.forEach((_p, i) => {
        filters.push(`[${i}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[a${i}]`);
        labels.push(`[a${i}]`);
      });
      let chain = `${labels.join('')}concat=n=${paths.length}:v=0:a=1`;
      if (audioFilter) chain += `,${audioFilter}`;
      filters.push(`${chain}[out]`);
      const args = [];
      for (const p of paths) args.push('-i', p);
      args.push('-filter_complex', filters.join(';'), '-map', '[out]', ...codecArgs(outExt), out);
      await ffmpeg(args, {
        signal: run?.signal,
        onStderr: () => run?.report(0.5, 'Joining audio'),
      });
    } else if (mode === 'cut') {
      const start = Math.max(0, Number(payload?.start) || 0);
      const end = Number(payload?.end) || 0;
      if (end && end <= start) return { ok: false, error: 'The end time must be after the start time.' };
      const source = paths[0];
      out = uniquePath(path.join(outputDir, `${splitName(source).name}-cut.${outExt}`));
      const args = ['-ss', String(start), ...(end ? ['-to', String(end)] : []), '-i', source, '-vn'];
      if (audioFilter) args.push('-af', audioFilter);
      args.push(...codecArgs(outExt), out);
      await ffmpeg(args, { signal: run?.signal });
    } else if (mode === 'extract') {
      const source = paths[0];
      out = uniquePath(path.join(outputDir, `${splitName(source).name}-audio.${outExt}`));
      const args = ['-i', source, '-vn'];
      if (audioFilter) args.push('-af', audioFilter);
      args.push(...codecArgs(outExt), out);
      await ffmpeg(args, { signal: run?.signal });
    } else {
      // convert or normalize: each file becomes its own result
      const results = [];
      for (let i = 0; i < paths.length; i += 1) {
        if (stopped(run?.signal)) return { ok: false, cancelled: true, error: CANCELLED, done: results };
        const source = paths[i];
        run?.report(i / paths.length, `${path.basename(source)} (${i + 1} of ${paths.length})`);
        const suffix = mode === 'normalize' ? '-loud' : '-audio';
        const target = uniquePath(path.join(outputDir, `${splitName(source).name}${suffix}.${outExt}`));
        const args = ['-i', source, '-vn'];
        if (audioFilter) args.push('-af', audioFilter);
        args.push(...codecArgs(outExt), target);
        // eslint-disable-next-line no-await-in-loop
        await ffmpeg(args, { signal: run?.signal });
        results.push({ input: source, output: target, size: fs.statSync(target).size });
      }
      run?.report(1, 'Done');
      return { ok: true, done: results, mode, format: outExt, output: results[0]?.output, size: results[0]?.size, outputDir, ...shiftResult };
    }
    const size = fs.statSync(out).size;
    run?.report(1, 'Done');
    return { ok: true, mode, format: outExt, output: out, outputDir, size, ...shiftResult };
  } catch (err) {
    if (err.name === 'AbortError' || stopped(run?.signal)) return { ok: false, cancelled: true, error: CANCELLED };
    return { ok: false, error: toolError(err, { action: 'process', file: paths[0], next: 'try another file or another output format.', tool: 'audio_studio' }) };
  }
}

// ---------------------------------------------------------------------------
// 8. archive manager
// ---------------------------------------------------------------------------

function sevenZipPath() {
  try {
    const mod = require('7zip-bin');
    const raw = typeof mod === 'string' ? mod : mod.path7za || mod['7za'];
    const candidate = bins.unpacked(raw);
    if (candidate && fs.existsSync(candidate)) {
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
      } catch {
        try {
          fs.chmodSync(candidate, 0o755);
        } catch {
          /* read-only location; try to run anyway */
        }
      }
      return candidate;
    }
  } catch {
    /* fall back to a system 7-Zip below */
  }
  for (const name of process.platform === 'win32' ? ['7z.exe', '7za.exe'] : ['7z', '7za']) {
    const dirs = (process.env.PATH || '').split(path.delimiter);
    for (const d of dirs) {
      const p = path.join(d, name);
      if (fs.existsSync(p)) return p;
    }
  }
  return null;
}

function sevenZipMessage(output, archiveFile = '') {
  const raw = String(output || '');
  const name = path.basename(String(archiveFile || '').trim());
  const safe = name.replace(/[\r\n\t"]/g, ' ').trim();
  const shown = safe ? `"${safe.length > 80 ? `${safe.slice(0, 77)}…` : safe}"` : 'the archive';
  if (/Wrong password|Can not open encrypted archive|Enter password/i.test(raw)) {
    return `Could not open ${shown}; it needs the right password. Check the password, then try again.`;
  }
  if (/Can ?not open the file as|Cannot open the file as|Is not archive|Headers Error|Data Error|Unsupported Method|Can ?not open|not supported archive/i.test(raw)) {
    return `Could not open ${shown}; the archive is damaged, not complete, or not a valid archive. Try another copy.`;
  }
  return null;
}

async function sevenZip(args, opts = {}) {
  const bin = sevenZipPath();
  if (!bin) throw new Error('7-Zip support is missing on this build. Reinstall Omnicast.');
  let res;
  const archiveFile = opts.archive || '';
  try {
    res = await runProcess(bin, args, opts);
  } catch (err) {
    const text = `${err.message || ''}\n${err.stderr || ''}`;
    const known = sevenZipMessage(text, archiveFile);
    if (known) {
      log.warn('tool_error', { tool: 'archive', action: 'open the archive', file: path.basename(archiveFile) || undefined, error: text.slice(0, 300) });
      const friendly = new Error(known);
      if (/password/i.test(known)) friendly.code = 'PASSWORD';
      throw friendly;
    }
    // Keep the tool's own text on the error so the caller logs it and shows
    // one plain sentence with the archive name.
    throw err;
  }
  const text = `${res.stdout || ''}\n${res.stderr || ''}`;
  const known = sevenZipMessage(text, archiveFile);
  if (known) {
    log.warn('tool_error', { tool: 'archive', action: 'open the archive', file: path.basename(archiveFile) || undefined, error: text.slice(0, 300) });
    const err = new Error(known);
    if (/password/i.test(known)) err.code = 'PASSWORD';
    throw err;
  }
  if (/ERROR:\s*(Can ?not open|Unsupported|Headers Error|Data Error)/i.test(text)) {
    throw new Error(text.split(/\r?\n/).find((l) => /ERROR:/i.test(l)) || text);
  }
  return { ...res, text };
}

function parseSevenZipList(text, archive) {
  const entries = [];
  for (const block of text.split(/\r?\n\s*\r?\n/)) {
    const map = {};
    for (const line of block.split(/\r?\n/)) {
      const idx = line.indexOf(' = ');
      if (idx > 0) map[line.slice(0, idx).trim()] = line.slice(idx + 3).trim();
    }
    if (!map.Path) continue;
    if (path.resolve(map.Path) === path.resolve(archive)) continue;
    if (map.Type && !map.Folder && map.Size === undefined) continue;
    if (map.Size === undefined && map.Folder === undefined && map.Attributes === undefined) continue;
    const folder = map.Folder === '+';
    entries.push({
      path: map.Path.replace(/\\/g, '/'),
      size: Number(map.Size) || 0,
      dir: folder,
      encrypted: map.Encrypted === '+',
      link: Boolean(map['Symbolic Link'] || map['Hard Link']),
    });
  }
  return entries;
}

async function archiveList(payload) {
  const file = String(payload?.path || '');
  if (!file) return { ok: false, error: 'Choose an archive first.' };
  if (!fs.existsSync(file)) return { ok: false, error: 'That archive does not exist.' };
  const password = String(payload?.password || '');
  const args = ['l', '-slt', password ? `-p${password}` : '-p-', '-sccUTF-8', '--', file];
  try {
    const { text } = await sevenZip(args, { archive: file });
    const entries = parseSevenZipList(text, file);
    const format = /Type = (7z|zip|tar|gzip|xz|bzip2|rar)/.exec(text)?.[1] || extOf(file) || 'archive';
    return { ok: true, path: file, format, entries, encrypted: entries.some((e) => e.encrypted), count: entries.filter((e) => !e.dir).length };
  } catch (err) {
    return { ok: false, error: toolError(err, { action: 'read', file, next: 'try another copy of the archive or check the password.', tool: 'archive' }) };
  }
}

function safeArchiveEntries(entries) {
  for (const e of entries) {
    const p = String(e.path || '');
    if (!p || p.includes('\0') || e.link) return false;
    if (p.startsWith('/') || p.startsWith('\\') || /^[A-Za-z]:/.test(p)) return false;
    const parts = p.split(/[\\/]/);
    if (parts.includes('..')) return false;
    // A colon in a name can mean a drive or an NTFS alternate data stream.
    if (parts.some((part) => part.includes(':'))) return false;
    if (
      process.platform === 'win32' &&
      parts.some((part) => /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))
    ) {
      return false;
    }
  }
  return true;
}

async function archiveExtract(payload, run) {
  const file = String(payload?.path || '');
  if (!file) return { ok: false, error: 'Choose an archive first.' };
  if (!fs.existsSync(file)) return { ok: false, error: 'That archive does not exist.' };
  const listed = await archiveList({ path: file, password: payload?.password });
  if (!listed.ok) return listed;
  if (!safeArchiveEntries(listed.entries)) return { ok: false, error: 'That archive contains unsafe paths, so it was not extracted.' };
  const outputDir = String(payload?.outputDir || '') || path.join(path.dirname(file), splitName(file).name);
  await fsp.mkdir(outputDir, { recursive: true });
  const password = String(payload?.password || '');
  const args = ['x', '-y', `-o${outputDir}`, password ? `-p${password}` : '-p-', '-sccUTF-8', '--', file];
  try {
    await sevenZip(args, {
      archive: file,
      signal: run?.signal,
      onStderr: () => run?.report(0.6, 'Extracting'),
    });
    run?.report(1, 'Done');
    return { ok: true, path: file, outputDir, extracted: listed.count };
  } catch (err) {
    if (err.name === 'AbortError' || stopped(run?.signal)) return { ok: false, cancelled: true, error: CANCELLED };
    return { ok: false, error: toolError(err, { action: 'extract', file, next: 'try another copy of the archive or check the password.', tool: 'archive' }) };
  }
}

async function packArchive(payload, run) {
  const paths = (Array.isArray(payload?.paths) ? payload.paths : []).filter(Boolean);
  const output = String(payload?.output || '');
  const format = payload?.format === '7z' ? '7z' : 'zip';
  if (!paths.length) return { ok: false, error: 'Add at least one file or folder.' };
  if (!output) return { ok: false, error: 'Choose where to save the archive.' };
  for (const p of paths) {
    if (!fs.existsSync(p)) {
      return { ok: false, error: `Could not find "${path.basename(p)}"; check that it is still in that folder, then try again.` };
    }
  }
  const abs = paths.map((p) => path.resolve(p));
  // Common parent, so the archive holds clean relative paths instead of the
  // whole drive tree.
  let base = path.dirname(abs[0]);
  for (const p of abs) {
    while (base && !(p === base || p.startsWith(base + path.sep))) base = path.dirname(base);
  }
  if (!base || base === path.parse(base).root) base = path.dirname(abs[0]);
  const rels = abs.map((p) => path.relative(base, p));
  try {
    await fsp.mkdir(path.dirname(output), { recursive: true });
  } catch (err) {
    return { ok: false, error: toolError(err, { action: 'create the archive', file: output, next: 'choose another save folder, then try again.', tool: 'archive' }) };
  }
  const password = String(payload?.password || '');
  const args = ['a', '-y', `-t${format}`];
  if (password) {
    args.push(`-p${password}`);
    if (format === '7z') args.push('-mhe=on');
    else args.push('-mem=AES256');
  }
  args.push('--', output, ...rels);
  try {
    await sevenZip(args, { archive: output, cwd: base, signal: run?.signal, onStderr: () => run?.report(0.5, 'Packing') });
    const size = fs.statSync(output).size;
    run?.report(1, 'Done');
    return { ok: true, output, format, inputs: paths.length, size, encrypted: Boolean(password) };
  } catch (err) {
    if (err.name === 'AbortError' || stopped(run?.signal)) return { ok: false, cancelled: true, error: CANCELLED };
    return { ok: false, error: toolError(err, { action: 'create the archive', file: output, next: 'choose another save folder or try again.', tool: 'archive' }) };
  }
}

// ---------------------------------------------------------------------------
// 9. PDF editor
// ---------------------------------------------------------------------------

async function pdfEditorInfo(payload) {
  const file = String(payload?.path || '');
  if (!file) return { ok: false, error: 'Choose a PDF first.' };
  const { PDFDocument } = require('pdf-lib');
  try {
    const doc = await PDFDocument.load(await fsp.readFile(file), { ignoreEncryption: true });
    const pages = doc.getPages().map((p, i) => ({
      index: i,
      width: Math.round(p.getWidth()),
      height: Math.round(p.getHeight()),
      rotation: p.getRotation().angle || 0,
    }));
    const fields = [];
    try {
      const form = doc.getForm();
      for (const f of form.getFields()) {
        const name = f.getName();
        const kind = f.constructor?.name || 'field';
        let value = '';
        try {
          if (typeof f.getText === 'function') value = f.getText() || '';
          else if (typeof f.isChecked === 'function') value = f.isChecked() ? 'true' : 'false';
        } catch {
          value = '';
        }
        fields.push({ name, kind: kind.replace(/Field$/, ''), value: String(value) });
      }
    } catch {
      /* no form */
    }
    return { ok: true, path: file, pages, fields, size: fs.statSync(file).size };
  } catch (err) {
    return { ok: false, error: toolError(err, { action: 'open', file, next: 'try another copy of the PDF.', tool: 'pdf_editor' }) };
  }
}

async function pdfEditorSave(payload, run) {
  const file = String(payload?.path || '');
  if (!file) return { ok: false, error: 'Choose a PDF first.' };
  const { PDFDocument, StandardFonts, rgb, degrees } = require('pdf-lib');
  try {
    const loaded = await PDFDocument.load(await fsp.readFile(file), { ignoreEncryption: true });
    const total = loaded.getPageCount();
    const order = (Array.isArray(payload?.order) ? payload.order : [])
      .map((n) => Number(n))
      .filter((n) => Number.isInteger(n) && n >= 0 && n < total);
    const finalOrder = order.length ? [...new Set(order)] : loaded.getPageIndices();
    const rotations = payload?.rotations && typeof payload.rotations === 'object' ? payload.rotations : {};
    const forms = payload?.forms && typeof payload.forms === 'object' ? payload.forms : {};
    const formApplied = [];

    // 1. Fill forms on the original first so field appearances are built.
    if (Object.keys(forms).length && loaded.getForm().getFields().length) {
      const form = loaded.getForm();
      for (const [name, value] of Object.entries(forms)) {
        try {
          const field = form.getFieldMaybe(name) || form.getFields().find((f) => f.getName() === name);
          if (!field) continue;
          if (typeof field.setText === 'function') {
            field.setText(String(value ?? ''));
            formApplied.push(name);
          } else if (typeof field.check === 'function' && typeof field.uncheck === 'function') {
            if (value === true || value === 'true') field.check();
            else field.uncheck();
            formApplied.push(name);
          }
        } catch {
          /* a field type we cannot fill is reported but does not stop the save */
        }
      }
      run?.report(0.4, 'Filling forms');
    }

    // 2. Collect page copies with rotation applied.
    const out = await PDFDocument.create();
    for (let i = 0; i < finalOrder.length; i += 1) {
      const originalIndex = finalOrder[i];
      const [copied] = await out.copyPages(loaded, [originalIndex]);
      const extra = Number(rotations[originalIndex] ?? rotations[String(originalIndex)]) || 0;
      if (extra) {
        const current = copied.getRotation().angle || 0;
        copied.setRotation(degrees(((current + extra) % 360 + 360) % 360));
      }
      out.addPage(copied);
    }
    run?.report(0.6, 'Applying rotation and order');

    // 3. Signatures on pages of the new document.
    const signatures = Array.isArray(payload?.signatures) ? payload.signatures : [];
    for (const sig of signatures) {
      const pageIndex = Math.max(0, Math.min(out.getPageCount() - 1, Number(sig?.page) || 0));
      const page = out.getPage(pageIndex);
      const pw = page.getWidth();
      const ph = page.getHeight();
      const wPct = Math.max(2, Math.min(100, Number(sig?.widthPct) || 28));
      const hPct = Math.max(2, Math.min(100, Number(sig?.heightPct) || 12));
      const xPct = Math.max(0, Math.min(100 - wPct, Number(sig?.xPct ?? 68)));
      const yPct = Math.max(0, Math.min(100 - hPct, Number(sig?.yPct ?? 84)));
      const w = (pw * wPct) / 100;
      const h = (ph * hPct) / 100;
      const x = (pw * xPct) / 100;
      const y = ph - (ph * (yPct + hPct)) / 100;
      if (sig?.dataUrl && /^data:image\/png;base64,/.test(sig.dataUrl)) {
        const png = Buffer.from(sig.dataUrl.slice('data:image/png;base64,'.length), 'base64');
        const img = await out.embedPng(png);
        page.drawImage(img, { x, y, width: w, height: h });
      } else if (String(sig?.text || '').trim()) {
        const font = await out.embedFont(StandardFonts.HelveticaOblique);
        const text = String(sig.text).slice(0, 120);
        const size = Math.max(8, Math.min(h * 0.7, (w / Math.max(1, text.length)) * 1.6));
        page.drawText(text, { x, y: y + Math.max(0, (h - size) / 2), size, font, color: rgb(0.08, 0.12, 0.2) });
      }
    }
    out.setProducer('Omnicast');
    const overwrite = payload?.overwrite === true;
    const output = overwrite ? file : String(payload?.output || '') || uniquePath(path.join(path.dirname(file), `${splitName(file).name}-edited.pdf`));
    if (!overwrite) await fsp.mkdir(path.dirname(output), { recursive: true });
    const bytes = await out.save();
    if (!overwrite && path.resolve(output) === path.resolve(file)) {
      return { ok: false, error: 'Choose a new name to keep the original PDF safe, or tick overwrite.' };
    }
    await fsp.writeFile(output, bytes);
    run?.report(1, 'Done');
    return { ok: true, output, pages: out.getPageCount(), order: finalOrder, forms: formApplied, signatures: signatures.length, size: bytes.length, overwritten: overwrite };
  } catch (err) {
    return { ok: false, error: toolError(err, { action: 'save', file, next: 'choose another save location or try again.', tool: 'pdf_editor' }) };
  }
}

// ---------------------------------------------------------------------------
// 10. image editor
// ---------------------------------------------------------------------------

async function imageEditInfo(payload) {
  const file = String(payload?.path || '');
  if (!file) return { ok: false, error: 'Choose an image first.' };
  try {
    const sharp = require('sharp');
    const meta = await sharp(file, { failOn: 'none' }).metadata();
    const stat = fs.statSync(file);
    return {
      ok: true,
      path: file,
      width: meta.width || 0,
      height: meta.height || 0,
      format: meta.format || extOf(file),
      size: stat.size,
      hasExif: Boolean(meta.exif && meta.exif.length),
      hasIcc: Boolean(meta.icc),
    };
  } catch (err) {
    return { ok: false, error: toolError(err, { action: 'open', file, next: 'try another copy or choose another picture.', tool: 'image_editor' }) };
  }
}

function annotationSvg(annotations, width, height) {
  const parts = [];
  for (const a of annotations || []) {
    const color = /^#[0-9a-fA-F]{3,8}$/.test(String(a?.color || '')) ? a.color : '#ff3b30';
    const stroke = Math.max(1, Math.min(60, Number(a?.size) || 4));
    if (a.type === 'pen' && Array.isArray(a.points) && a.points.length) {
      const pts = a.points.map((p) => `${Math.round(p.x)} ${Math.round(p.y)}`).join(' ');
      parts.push(`<polyline points="${pts}" fill="none" stroke="${color}" stroke-width="${stroke}" stroke-linecap="round" stroke-linejoin="round"/>`);
    } else if (a.type === 'rect') {
      const x = Math.min(a.x1, a.x2) * width;
      const y = Math.min(a.y1, a.y2) * height;
      const w = Math.abs(a.x2 - a.x1) * width;
      const h = Math.abs(a.y2 - a.y1) * height;
      parts.push(`<rect x="${Math.round(x)}" y="${Math.round(y)}" width="${Math.round(w)}" height="${Math.round(h)}" fill="none" stroke="${color}" stroke-width="${stroke}"/>`);
    } else if (a.type === 'arrow') {
      const x1 = a.x1 * width;
      const y1 = a.y1 * height;
      const x2 = a.x2 * width;
      const y2 = a.y2 * height;
      const ang = Math.atan2(y2 - y1, x2 - x1);
      const head = Math.max(10, stroke * 4);
      const p1 = `${x2 - head * Math.cos(ang - Math.PI / 6)} ${y2 - head * Math.sin(ang - Math.PI / 6)}`;
      const p2 = `${x2 - head * Math.cos(ang + Math.PI / 6)} ${y2 - head * Math.sin(ang + Math.PI / 6)}`;
      parts.push(`<line x1="${Math.round(x1)}" y1="${Math.round(y1)}" x2="${Math.round(x2)}" y2="${Math.round(y2)}" stroke="${color}" stroke-width="${stroke}" stroke-linecap="round"/>`);
      parts.push(`<polygon points="${Math.round(x2)},${Math.round(y2)} ${p1} ${p2}" fill="${color}"/>`);
    } else if (a.type === 'text' && String(a.text || '').trim()) {
      const x = a.x * width;
      const y = a.y * height;
      const fontSize = Math.max(12, stroke * 5);
      const safe = String(a.text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      parts.push(`<text x="${Math.round(x)}" y="${Math.round(y)}" font-family="Segoe UI, Helvetica, Arial, sans-serif" font-size="${fontSize}" font-weight="600" fill="${color}" stroke="#000" stroke-opacity="0.25" stroke-width="1">${safe}</text>`);
    }
  }
  if (!parts.length) return null;
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${parts.join('')}</svg>`);
}

async function imageEditSave(payload) {
  const file = String(payload?.path || '');
  if (!file) return { ok: false, error: 'Choose an image first.' };
  const info = await imageEditInfo({ path: file });
  if (!info.ok) return info;
  const format = ['png', 'jpg', 'webp', 'avif'].includes(payload?.format) ? payload.format : (['png', 'jpeg', 'jpg', 'webp', 'avif'].includes(info.format) ? (info.format === 'jpeg' ? 'jpg' : info.format) : 'png');
  const quality = Math.max(10, Math.min(100, Number(payload?.quality) || 90));
  const outputDir = String(payload?.outputDir || '') || path.dirname(file);
  const output = payload?.overwrite === true ? file : uniquePath(path.join(outputDir, `${splitName(file).name}-edited.${format}`));
  const rotate = ((Number(payload?.rotate) || 0) % 360 + 360) % 360;
  const crop = payload?.crop && typeof payload.crop === 'object' ? payload.crop : null;
  try {
    const sharp = require('sharp');
    let pipeline = sharp(file, { failOn: 'none' });
    if (crop) {
      const left = Math.max(0, Math.round(Number(crop.left) || 0));
      const top = Math.max(0, Math.round(Number(crop.top) || 0));
      const width = Math.max(1, Math.min(info.width - left, Math.round(Number(crop.width) || info.width)));
      const height = Math.max(1, Math.min(info.height - top, Math.round(Number(crop.height) || info.height)));
      pipeline = pipeline.extract({ left, top, width, height });
    }
    if (rotate) pipeline = pipeline.rotate(rotate);
    if (payload?.flipH || payload?.flipV) pipeline = pipeline.flip(Boolean(payload?.flipV)).flop(Boolean(payload?.flipH));
    const rw = Math.max(0, Math.round(Number(payload?.resizeWidth) || 0));
    const rh = Math.max(0, Math.round(Number(payload?.resizeHeight) || 0));
    if (rw || rh) pipeline = pipeline.resize({ width: rw || undefined, height: rh || undefined, fit: 'inside' });
    if (payload?.stripMeta !== false) {
      // No withMetadata call means EXIF, GPS and camera data are dropped.
    } else {
      pipeline = pipeline.withMetadata();
    }
    let buffer;
    if (format === 'jpg') buffer = await pipeline.flatten({ background: '#ffffff' }).jpeg({ quality, mozjpeg: true }).toBuffer();
    else if (format === 'webp') buffer = await pipeline.webp({ quality }).toBuffer();
    else if (format === 'avif') buffer = await pipeline.avif({ quality }).toBuffer();
    else buffer = await pipeline.png({ compressionLevel: 9 }).toBuffer();

    const finalMeta = await sharp(buffer).metadata();
    const svg = annotationSvg(payload?.annotations || [], finalMeta.width || info.width, finalMeta.height || info.height);
    if (svg) buffer = await sharp(buffer).composite([{ input: svg }]).toBuffer();

    await fsp.mkdir(path.dirname(output), { recursive: true });
    await fsp.writeFile(output, buffer);
    const check = await sharp(output, { failOn: 'none' }).metadata();
    return {
      ok: true,
      output,
      width: check.width,
      height: check.height,
      format,
      size: buffer.length,
      exifRemoved: payload?.stripMeta !== false && !(check.exif && check.exif.length),
      annotations: (payload?.annotations || []).length,
    };
  } catch (err) {
    return { ok: false, error: toolError(err, { action: 'save', file: output, next: 'choose another save folder or try again.', tool: 'image_editor' }) };
  }
}

// ---------------------------------------------------------------------------
// 11. batch renamer
// ---------------------------------------------------------------------------

const BAD_NAME = /[<>:"/\\|?*\u0000-\u001f]/;

function buildRenamePlan(payload) {
  const dir = String(payload?.dir || '');
  if (!dir) return { ok: false, error: 'Choose a folder first.' };
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return { ok: false, error: 'That folder does not exist.' };
  const mode = payload?.mode === 'number' ? 'number' : 'replace';
  const find = String(payload?.find || '');
  const replace = String(payload?.replace || '');
  const prefix = String(payload?.prefix || '');
  const suffix = String(payload?.suffix || '');
  const start = Math.max(0, Math.round(Number(payload?.start) || 1));
  const pad = Math.max(1, Math.min(8, Math.round(Number(payload?.pad) || 3)));
  const caseSensitive = payload?.caseSensitive === true;
  const onlyExt = String(payload?.onlyExt || '').toLowerCase().replace(/^\./, '');
  if (mode === 'replace' && !find) return { ok: false, error: 'Enter the text to find.' };

  // List files in the folder (not sub-folders), sorted for a stable preview.
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name).sort((a, b) => a.localeCompare(b));
  } catch (err) {
    return { ok: false, error: toolError(err, { action: 'read', file: dir, next: 'check that the folder can be read, then try again.', tool: 'renamer' }) };
  }
  const selected = entries.filter((name) => !onlyExt || extOf(name) === onlyExt);
  if (!selected.length) return { ok: false, error: 'That folder holds no files to rename.' };

  const existing = new Set(entries.map((n) => n.toLowerCase()));
  const moving = new Set(selected.map((n) => n.toLowerCase()));
  const used = new Set([...existing].filter((n) => !moving.has(n)));

  const rows = [];
  let number = start;
  for (const name of selected) {
    const { name: stem, ext } = splitName(name);
    let nextStem;
    if (mode === 'number') {
      nextStem = `${prefix}${String(number).padStart(pad, '0')}${suffix}`;
      number += 1;
    } else {
      const hay = caseSensitive ? stem : stem.toLowerCase();
      const needle = caseSensitive ? find : find.toLowerCase();
      nextStem = hay.includes(needle) ? stem.split(caseSensitive ? find : new RegExp(find.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi')).join(replace) : stem;
      nextStem = `${prefix}${nextStem}${suffix}`;
    }
    if (!nextStem || BAD_NAME.test(nextStem)) {
      rows.push({ from: name, to: '', status: 'bad', reason: 'The new name is empty or has a character Windows and macOS do not allow.' });
      continue;
    }
    let candidate = `${nextStem}${ext}`;
    let counter = 2;
    while (used.has(candidate.toLowerCase()) || candidate.toLowerCase() === name.toLowerCase() && false) {
      candidate = `${nextStem} (${counter})${ext}`;
      counter += 1;
    }
    used.add(candidate.toLowerCase());
    if (candidate === name) {
      rows.push({ from: name, to: name, status: 'same', reason: 'No change' });
    } else {
      const collision = counter > 2 || (existing.has(candidate.toLowerCase()) && !moving.has(candidate.toLowerCase())) || rows.some((r) => r.to.toLowerCase() === candidate.toLowerCase());
      rows.push({ from: name, to: candidate, status: 'ok', reason: collision ? 'Name was taken, so a number was added' : '' });
    }
  }
  return { ok: true, dir, mode, rows, changed: rows.filter((r) => r.status === 'ok').length };
}

async function applyRename(payload) {
  const plan = buildRenamePlan(payload);
  if (!plan.ok) return plan;
  const dir = plan.dir;
  const changes = plan.rows.filter((r) => r.status === 'ok' && r.to && r.from !== r.to);
  if (!changes.length) return { ok: false, error: 'Nothing to rename.' };
  // Never overwrite a file that is not also being moved in this same plan.
  const fromSet = new Set(changes.map((c) => c.from.toLowerCase()));
  for (const c of changes) {
    if (BAD_NAME.test(c.to) || c.to.includes('/') || c.to.includes('\\')) return { ok: false, error: `The new name "${c.to}" is not allowed.` };
    if (fs.existsSync(path.join(dir, c.to)) && !fromSet.has(c.to.toLowerCase())) {
      return { ok: false, error: `"${c.to}" already exists. Nothing was renamed.` };
    }
  }
  // Two phases through temporary names so swaps and chains cannot overwrite.
  const temps = [];
  const renamed = [];
  try {
    for (let i = 0; i < changes.length; i += 1) {
      const c = changes[i];
      const tmp = path.join(dir, `.omnicast-rename-${process.pid}-${Date.now()}-${i}.tmp`);
      // eslint-disable-next-line no-await-in-loop
      await fsp.rename(path.join(dir, c.from), tmp);
      temps.push({ tmp, c });
    }
    for (const t of temps) {
      await fsp.rename(t.tmp, path.join(dir, t.c.to));
      renamed.push({ from: t.c.from, to: t.c.to });
    }
    return { ok: true, dir, renamed, count: renamed.length };
  } catch (err) {
    // Best effort rollback of anything still on a temporary name.
    for (const t of temps) {
      try {
        if (fs.existsSync(t.tmp) && !fs.existsSync(path.join(dir, t.c.to))) await fsp.rename(t.tmp, path.join(dir, t.c.from));
      } catch {
        /* leave it for the user to see */
      }
    }
    return { ok: false, error: toolError(err, { action: 'rename', file: changes[0]?.from || dir, next: 'close any program using the files, then try again.', tool: 'renamer' }) };
  }
}

// ---------------------------------------------------------------------------
// 12. video trimmer
// ---------------------------------------------------------------------------

async function videoProbe(payload) {
  const file = String(payload?.path || '');
  if (!file || !fs.existsSync(file)) return { ok: false, error: 'Choose a video first.' };
  try {
    const meta = await probeMedia(file);
    return { ok: true, path: file, ...meta, duration: meta.duration, size: fs.statSync(file).size };
  } catch (err) {
    return { ok: false, error: toolError(err, { action: 'read', file, next: 'try another copy of the video.', tool: 'video' }) };
  }
}

async function keyframeTimes(file) {
  try {
    const { stdout } = await runProcess(ffprobeBin(), [
      '-v', 'error', '-select_streams', 'v:0', '-skip_frame', 'nokey',
      '-show_entries', 'frame=pts_time', '-of', 'csv=p=0', file,
    ]);
    return stdout
      .split(/\r?\n/)
      .map((s) => Number(s.trim().replace(/,$/, '')))
      .filter((n) => Number.isFinite(n))
      .sort((a, b) => a - b);
  } catch {
    return [];
  }
}

async function videoTrim(payload, run) {
  const file = String(payload?.path || '');
  if (!file || !fs.existsSync(file)) return { ok: false, error: 'Choose a video first.' };
  let meta;
  try {
    meta = await probeMedia(file);
  } catch (err) {
    return { ok: false, error: toolError(err, { action: 'read', file, next: 'try another copy of the video.', tool: 'video' }) };
  }
  const duration = meta.duration || 0;
  const start = Math.max(0, Number(payload?.start) || 0);
  let end = Number(payload?.end) || 0;
  if (end && duration && end > duration) end = duration;
  if (end && end <= start) return { ok: false, error: 'The end time must be after the start time.' };
  if (duration && start >= duration) return { ok: false, error: 'The start time is past the end of the clip.' };
  const outExt = ['mp4', 'mkv', 'mov', 'webm'].includes(extOf(payload?.output)) ? extOf(payload.output) : 'mp4';
  const outputDir = String(payload?.outputDir || '') || path.dirname(file);
  try {
    await fsp.mkdir(outputDir, { recursive: true });
  } catch (err) {
    return { ok: false, error: toolError(err, { action: 'prepare the output folder for', file, next: 'choose another output folder or try again.', tool: 'video' }) };
  }
  const output = String(payload?.output || '') || uniquePath(path.join(outputDir, `${splitName(file).name}-trim.${outExt}`));
  const mode = ['auto', 'copy', 'reencode'].includes(payload?.mode) ? payload.mode : 'auto';

  // Stream copy starts at the nearest keyframe at or before the cut, so a cut
  // is keyframe safe when the start sits on a keyframe (or at zero).
  let copySafe = mode === 'copy';
  if (mode === 'auto') {
    if (start === 0) copySafe = true;
    else {
      const keys = await keyframeTimes(file);
      copySafe = keys.some((k) => Math.abs(k - start) <= 0.25);
    }
    if (outExt === 'webm' && !['vp8', 'vp9', 'av1'].includes(meta.videoCodec || '')) copySafe = false;
    if (outExt === 'mp4' && !['h264', 'hevc', 'mpeg4', 'av1'].includes(meta.videoCodec || '')) copySafe = false;
  }
  const trimArgs = ['-ss', String(start), ...(end ? ['-to', String(end)] : [])];
  const crf = Math.max(14, Math.min(35, Number(payload?.crf) || 20));
  const encode = async () => {
    const args = [...trimArgs, '-i', file, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(crf), '-pix_fmt', 'yuv420p'];
    if (meta.hasAudio) args.push('-c:a', 'aac', '-b:a', '192k');
    else args.push('-an');
    if (outExt === 'mp4' || outExt === 'mov') args.push('-movflags', '+faststart');
    args.push(output);
    await ffmpeg(args, {
      signal: run?.signal,
      onStderr: (chunk) => {
        const m = /time=(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(chunk);
        if (m && duration) run?.report(Math.min(0.95, (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) / duration), 'Encoding');
      },
    });
  };

  try {
    let used = 'reencode';
    if (copySafe) {
      try {
        await ffmpeg([...trimArgs, '-i', file, '-c', 'copy', '-avoid_negative_ts', 'make_zero', ...(outExt === 'mp4' || outExt === 'mov' ? ['-movflags', '+faststart'] : []), output], { signal: run?.signal });
        used = 'copy';
      } catch (err) {
        if (err.name === 'AbortError' || stopped(run?.signal)) throw err;
        await encode();
        used = 'reencode';
      }
    } else {
      await encode();
    }
    const size = fs.statSync(output).size;
    run?.report(1, 'Done');
    return { ok: true, output, mode: used, start, end: end || duration, duration, size, fast: used === 'copy' };
  } catch (err) {
    if (err.name === 'AbortError' || stopped(run?.signal)) return { ok: false, cancelled: true, error: CANCELLED };
    return { ok: false, error: toolError(err, { action: 'trim', file, next: 'try another copy of the clip or a different start time.', tool: 'video' }) };
  }
}

async function videoJoin(payload, run) {
  const paths = (Array.isArray(payload?.paths) ? payload.paths : []).filter(Boolean);
  if (paths.length < 2) return { ok: false, error: 'Add at least two clips to join.' };
  for (const p of paths) {
    if (!fs.existsSync(p)) {
      return { ok: false, error: `Could not find "${path.basename(p)}"; check that it is still in that folder, then try again.` };
    }
  }
  const output = String(payload?.output || '');
  if (!output) return { ok: false, error: 'Choose where to save the joined clip.' };
  try {
    await fsp.mkdir(path.dirname(output), { recursive: true });
  } catch (err) {
    return { ok: false, error: toolError(err, { action: 'prepare the output folder for', file: output, next: 'choose another save folder or try again.', tool: 'video' }) };
  }
  const metas = [];
  for (const p of paths) {
    try {
      // eslint-disable-next-line no-await-in-loop
      metas.push(await probeMedia(p));
    } catch (err) {
      return { ok: false, error: toolError(err, { action: 'read', file: p, next: 'try another copy of the video.', tool: 'video' }) };
    }
  }
  const first = metas[0];
  const compatible = metas.every(
    (m) =>
      m.videoCodec === first.videoCodec &&
      m.audioCodec === first.audioCodec &&
      m.width === first.width &&
      m.height === first.height &&
      Math.abs(m.fps - first.fps) < 0.02 &&
      (m.pixFmt || '') === (first.pixFmt || '')
  );
  const total = metas.reduce((s, m) => s + (m.duration || 0), 0);
  let tmpDir;
  try {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'omnicast-join-'));
  } catch (err) {
    return { ok: false, error: toolError(err, { action: 'prepare a temporary folder for', file: paths[0], next: 'check that the temp folder has free space, then try again.', tool: 'video' }) };
  }
  try {
    let mode = 'copy';
    if (compatible && payload?.mode !== 'reencode') {
      // Concat demuxer copies the streams when every clip shares the same shape.
      const listFile = path.join(tmpDir, 'list.txt');
      const lines = paths.map((p) => `file '${path.resolve(p).replace(/\\/g, '/').replace(/'/g, "'\\''")}'`);
      await fsp.writeFile(listFile, `${lines.join('\n')}\n`, 'utf8');
      try {
        await ffmpeg(['-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', '-movflags', '+faststart', output], { signal: run?.signal });
      } catch (err) {
        if (err.name === 'AbortError' || stopped(run?.signal)) throw err;
        await reencodeJoin(paths, first, metas, output, run, payload);
        mode = 'reencode';
      }
    } else {
      await reencodeJoin(paths, first, metas, output, run, payload);
      mode = 'reencode';
    }
    const size = fs.statSync(output).size;
    run?.report(1, 'Done');
    return { ok: true, output, mode, inputs: paths.length, duration: total, size, fast: mode === 'copy' };
  } catch (err) {
    if (err.name === 'AbortError' || stopped(run?.signal)) return { ok: false, cancelled: true, error: CANCELLED };
    return { ok: false, error: toolError(err, { action: 'join the clips starting with', file: paths[0], next: 'try clips with the same shape and sound, or another output format.', tool: 'video' }) };
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function reencodeJoin(paths, first, metas, output, run, payload) {
  const w = first.width || 1280;
  const h = first.height || 720;
  const fps = first.fps && first.fps > 1 && first.fps < 121 ? Math.round(first.fps) : 30;
  const crf = Math.max(14, Math.min(35, Number(payload?.crf) || 20));
  const hasAudio = metas.every((m) => m.hasAudio);
  const filters = [];
  const labels = [];
  paths.forEach((_p, i) => {
    filters.push(`[${i}:v]scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${fps}[v${i}]`);
    labels.push(`[v${i}]`);
    if (hasAudio) filters.push(`[${i}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[a${i}]`);
  });
  const inputs = [];
  for (const p of paths) inputs.push('-i', p);
  let filter;
  if (hasAudio) {
    const concat = `${paths.map((_p, i) => `[v${i}][a${i}]`).join('')}concat=n=${paths.length}:v=1:a=1[v][a]`;
    filter = `${filters.join(';')};${concat}`;
  } else {
    const concat = `${labels.join('')}concat=n=${paths.length}:v=1:a=0[v]`;
    filter = `${filters.join(';')};${concat}`;
  }
  const args = [...inputs, '-filter_complex', filter, '-map', '[v]'];
  if (hasAudio) args.push('-map', '[a]');
  args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(crf), '-pix_fmt', 'yuv420p');
  if (hasAudio) args.push('-c:a', 'aac', '-b:a', '192k');
  else args.push('-an');
  args.push('-movflags', '+faststart', output);
  await ffmpeg(args, {
    signal: run?.signal,
    onStderr: () => run?.report(0.5, 'Joining clips'),
  });
}

// ---------------------------------------------------------------------------
// 13. file shredder and checksum
// ---------------------------------------------------------------------------

async function shredFiles(payload, run) {
  const paths = (Array.isArray(payload?.paths) ? payload.paths : []).filter(Boolean);
  if (!paths.length) return { ok: false, error: 'Choose at least one file to shred.' };
  const passes = Math.max(1, Math.min(7, Math.round(Number(payload?.passes) || 3)));
  const results = [];
  for (let i = 0; i < paths.length; i += 1) {
    if (stopped(run?.signal)) return { ok: false, cancelled: true, error: CANCELLED, results };
    const file = paths[i];
    run?.report(i / paths.length, `${path.basename(file)} (${i + 1} of ${paths.length})`);
    try {
      const stat = await fsp.stat(file);
      if (!stat.isFile()) {
        results.push({ path: file, ok: false, error: 'Only single files can be shredded.' });
        continue;
      }
      const handle = await fsp.open(file, 'r+');
      try {
        const chunk = 1024 * 1024;
        for (let pass = 0; pass < passes; pass += 1) {
          if (stopped(run?.signal)) throw new Error(CANCELLED);
          let pos = 0;
          while (pos < stat.size) {
            const size = Math.min(chunk, stat.size - pos);
            // eslint-disable-next-line no-await-in-loop
            await handle.write(crypto.randomBytes(size), 0, size, pos);
            pos += size;
          }
          // eslint-disable-next-line no-await-in-loop
          await handle.sync();
        }
        await handle.truncate(0);
      } finally {
        await handle.close();
      }
      const renamed = path.join(path.dirname(file), `.omnicast-shred-${crypto.randomBytes(6).toString('hex')}`);
      await fsp.rename(file, renamed);
      await fsp.unlink(renamed);
      results.push({ path: file, ok: true, passes, bytes: stat.size });
    } catch (err) {
      let msg;
      if (err && err.code === 'ENOENT') msg = 'That file does not exist.';
      else if (err && ['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) msg = 'That file is in use by another program, or cannot be written to.';
      else if (String((err && err.message) || '') === CANCELLED) msg = CANCELLED;
      else {
        msg = toolError(err, { action: 'shred', file, next: 'close any program using the file, then try again.', tool: 'shredder' });
      }
      results.push({ path: file, ok: false, error: msg });
    }
  }
  run?.report(1, 'Done');
  const done = results.filter((r) => r.ok);
  return { ok: done.length > 0, results, shredded: done.length, failed: results.length - done.length, passes, error: done.length ? null : results[0]?.error || 'No file was shredded.' };
}

async function checksumFile(payload, run) {
  const file = String(payload?.path || '');
  if (!file) return { ok: false, error: 'Choose a file first.' };
  if (!fs.existsSync(file)) return { ok: false, error: 'That file does not exist.' };
  const algorithm = ['sha256', 'sha1', 'md5', 'sha512'].includes(payload?.algorithm) ? payload.algorithm : 'sha256';
  try {
    const stat = await fsp.stat(file);
    if (!stat.isFile()) return { ok: false, error: 'Choose a single file, not a folder.' };
    const hash = crypto.createHash(algorithm);
    const stream = fs.createReadStream(file);
    await new Promise((resolve, reject) => {
      let read = 0;
      stream.on('data', (chunk) => {
        hash.update(chunk);
        read += chunk.length;
        if (stat.size) run?.report(Math.min(0.99, read / stat.size), `${algorithm.toUpperCase()} ${Math.round((read / stat.size) * 100)}%`);
      });
      stream.on('error', reject);
      stream.on('end', resolve);
    });
    run?.report(1, 'Done');
    return {
      ok: true,
      path: file,
      name: path.basename(file),
      size: stat.size,
      algorithm,
      hash: hash.digest('hex'),
    };
  } catch (err) {
    return { ok: false, error: toolError(err, { action: 'compute a checksum for', file, next: 'try another copy of the file.', tool: 'checksum' }) };
  }
}

// ---------------------------------------------------------------------------
// IPC registration (kept at the bottom so the pure helpers above can be used
// from plain Node without Electron).
// ---------------------------------------------------------------------------

function registerIpc({ handle, long, quick, host, getSettings, onIncoming }) {
  handle('t13:folderScan', quick((p) => folderScan(p)));
  handle('t13:folderRun', long((p, run) => folderBatch(p, run, { host })));
  handle('t13:contextStatus', () => contextStatus());
  handle('t13:contextInstall', quick((p) => contextInstall(p)));

  handle('t13:targetEstimate', quick((p) => targetEstimate(p)));
  handle('t13:targetRun', long((p, run) => targetRun(p, run)));

  handle('t13:paste', quick((p) => pasteConvert(p)));
  handle('t13:clipboardWrite', (_e, text) => {
    const { clipboard } = require('electron');
    clipboard.writeText(String(text || '').slice(0, 20000));
    return { ok: true };
  });

  handle('t13:mergeFiles', long((p, run) => mergeFiles(p, run, { host })));
  handle('t13:imageMerge', quick((p) => imageMerge(p)));
  handle('t13:imageSplit', quick((p) => imageSplit(p)));

  handle('t13:screenSources', async () => {
    try {
      const { desktopCapturer } = require('electron');
      const sources = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 240, height: 150 } });
      return {
        ok: true,
        sources: sources.map((s) => ({ id: s.id, name: s.name, thumbnail: s.thumbnail.toDataURL() })),
      };
    } catch (err) {
      return { ok: false, error: toolError(err, { action: 'list screens and windows for', subject: 'screen recording', next: 'check the screen recording permission, then try again.', tool: 'recorder' }) };
    }
  });
  handle('t13:recordSave', async (_e, payload) => {
    try {
      return await recordSave(payload);
    } catch (err) {
      return { ok: false, error: toolError(err, { action: 'save', subject: 'the recording', next: 'try recording again.', tool: 'recorder' }) };
    }
  });
  handle('t13:recordExport', long((p, run) => recordExport(p, run)));

  handle('t13:audio', long((p, run) => audioStudio(p, run)));

  handle('t13:archiveList', quick((p) => archiveList(p)));
  handle('t13:archiveExtract', long((p, run) => archiveExtract(p, run)));
  handle('t13:packArchive', long((p, run) => packArchive(p, run)));

  handle('t13:pdfInfo', quick((p) => pdfEditorInfo(p)));
  handle('t13:pdfSave', long((p, run) => pdfEditorSave(p, run)));

  handle('t13:imageInfo', quick((p) => imageEditInfo(p)));
  handle('t13:imageSave', quick((p) => imageEditSave(p)));
  handle('t13:imageRead', async (_e, p) => {
    const file = path.resolve(String(p || ''));
    const ext = extOf(file);
    const mime = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp', tif: 'image/tiff', tiff: 'image/tiff', avif: 'image/avif' }[ext] || 'image/png';
    try {
      const buf = await fsp.readFile(file);
      const sharp = require('sharp');
      // Downscale very large pictures for the preview canvas.
      let out = buf;
      let info = null;
      try {
        info = await sharp(buf, { failOn: 'none' }).metadata();
        if ((info.width || 0) > 2000) {
          out = await sharp(buf, { failOn: 'none' }).resize({ width: 2000 }).png().toBuffer();
        }
      } catch {
        /* use the original bytes */
      }
      return { ok: true, dataUrl: `data:${mime};base64,${base64Of(out)}`, width: info?.width || 0, height: info?.height || 0 };
    } catch (err) {
      return { ok: false, error: toolError(err, { action: 'read', file, next: 'try another copy or choose another picture.', tool: 'image_editor' }) };
    }
  });

  handle('t13:planRename', quick((p) => buildRenamePlan(p)));
  handle('t13:applyRename', quick((p) => applyRename(p)));

  handle('t13:videoProbe', quick((p) => videoProbe(p)));
  handle('t13:videoTrim', long((p, run) => videoTrim(p, run)));
  handle('t13:videoJoin', long((p, run) => videoJoin(p, run)));

  handle('t13:shred', long((p, run) => shredFiles(p, run)));
  handle('t13:checksum', long((p, run) => checksumFile(p, run)));

  handle('t13:settings', () => {
    const s = getSettings ? getSettings() : {};
    return {
      folderBatchRecursive: s.folderBatchRecursive !== false,
      folderBatchKeepTree: s.folderBatchKeepTree === true,
      targetSizeMB: Number(s.targetSizeMB) || 25,
      targetSizeFormat: s.targetSizeFormat || 'jpg',
      pasteFormat: s.pasteFormat || 'png',
      pasteStripMeta: s.pasteStripMeta !== false,
      recorderFps: Number(s.recorderFps) || 30,
      recorderGifWidth: Number(s.recorderGifWidth) || 640,
      recorderGifFps: Number(s.recorderGifFps) || 12,
      audioFormat: s.audioFormat || 'mp3',
      audioLufs: Number(s.audioLufs) || -16,
      archiveFormat: s.archiveFormat || 'zip',
      archiveExtractBeside: s.archiveExtractBeside !== false,
      imageEditorStripMeta: s.imageEditorStripMeta !== false,
      imageEditorQuality: Number(s.imageEditorQuality) || 90,
      renamerStart: Number(s.renamerStart) || 1,
      renamerPad: Number(s.renamerPad) || 3,
      videoTrimMode: s.videoTrimMode || 'auto',
      videoCrf: Number(s.videoCrf) || 20,
      shredPasses: Number(s.shredPasses) || 3,
      contextMenu: s.contextMenuInstalled === true,
    };
  });
  void onIncoming;
}

module.exports = {
  // 1
  folderScan,
  folderBatch,
  // 2
  parseOpenArgs,
  contextStatus,
  contextInstall,
  windowsContextCommands,
  windowsContextRemoveCommands,
  workflowXml,
  workflowInfoPlist,
  macServiceDir,
  // 3
  kindOf,
  targetEstimate,
  targetRun,
  // 4
  pasteConvert,
  // 5
  imageMerge,
  imageSplit,
  mergeFiles,
  // 6
  recordSave,
  recordExport,
  // 7
  audioStudio,
  // 8
  sevenZipPath,
  archiveList,
  archiveExtract,
  packArchive,
  // 9
  pdfEditorInfo,
  pdfEditorSave,
  // 10
  imageEditInfo,
  imageEditSave,
  annotationSvg,
  // 11
  buildRenamePlan,
  applyRename,
  // 12
  videoProbe,
  videoTrim,
  videoJoin,
  // 13
  shredFiles,
  checksumFile,
  uniquePath,
  registerIpc,
};
