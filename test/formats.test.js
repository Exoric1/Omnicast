'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');

const F = require('../src/core/formats');
const { detect, describe, sniffBytes } = require('../src/core/detect');
const { planRoute, reachableTargets, transformEngine, impossibleReason } = require('../src/core/plan');
const { canConvertTo, commonTargets, targetProblem } = require('../src/core/targets');

async function tmpDir() {
  return fsp.mkdtemp(path.join(os.tmpdir(), 'omnicast-unit-'));
}

test('the 1.7.0 format coverage meets the platform targets', () => {
  const win = F.availableFormats('win32');
  const mac = F.availableFormats('darwin');
  assert.ok(win.length >= 140, `Windows has ${win.length} formats`);
  assert.ok(mac.length >= 130, `macOS has ${mac.length} formats`);
  const added = [
    'jp2', 'pcx', 'qoi', 'sgi', 'ras', 'xbm', 'xpm', 'xwd', 'dpx', 'jls', 'pfm', 'wbmp', 'fits', 'psd', 'apng',
    'mka', 'w64', 'voc', 'dts', 'sbc', 'sox', 'mmf', 'ircam', 'thd',
    'nut', 'swf', 'mjpeg', 'roq', 'h261', 'h263', 'm1v', 'gxf', 'dnxhd',
    'sub', 'odp',
  ];
  for (const key of added) {
    assert.ok(F.isFormat(key), `${key} is registered`);
    assert.ok(F.isAvailable(key, 'win32'), `${key} on Windows`);
    assert.ok(F.isAvailable(key, 'darwin'), `${key} on macOS`);
    assert.ok(F.meta(key).label && F.meta(key).cat, `${key} has a label and family`);
    assert.equal(F.canon(key), key);
  }
  assert.equal(F.canon('j2k'), 'jp2');
  assert.equal(F.canon('truehd'), 'thd');
  assert.ok(F.AUDIO_WRITE.includes('dts') && F.AUDIO_WRITE.includes('mka'));
  assert.ok(F.VIDEO_WRITE.includes('nut') && F.VIDEO_WRITE.includes('mjpeg'));
});

 test('1.7.0 read-only and new-route formats behave as sources and targets', () => {
  for (const key of ['psd', 'xpm', 'apng']) {
    assert.equal(transformEngine(key, 'win32'), null, `${key} is not re-encoded as itself`);
    assert.equal(planRoute('png', key, { platform: 'win32' }).ok, false, `${key} is not a target`);
    assert.equal(planRoute(key, 'png', { platform: 'win32' }).ok, true, `${key} -> png`);
  }
  assert.equal(planRoute('pcx', 'qoi', { platform: 'win32' }).steps[0].engine, 'ffmpeg');
  assert.equal(transformEngine('qoi', 'win32'), 'ffmpeg');
  assert.equal(planRoute('srt', 'sub', { platform: 'win32' }).steps[0].engine, 'subtitle');
  assert.equal(planRoute('sub', 'vtt', { platform: 'darwin' }).steps[0].engine, 'subtitle');
  const odp = planRoute('odp', 'md', { platform: 'win32' });
  assert.equal(odp.ok, true);
  assert.equal(odp.steps[0].engine, 'odfread');
  assert.equal(planRoute('odp', 'pdf', { platform: 'darwin' }).ok, true);
  assert.equal(planRoute('png', 'mjpeg', { platform: 'win32' }).ok, true);
  assert.equal(planRoute('mjpeg', 'mp4', { platform: 'win32' }).steps[0].engine, 'ffmpeg');
  assert.equal(planRoute('wav', 'dts', { platform: 'win32' }).steps[0].engine, 'ffmpeg');
  assert.equal(planRoute('dts', 'mp3', { platform: 'win32' }).steps[0].engine, 'ffmpeg');
});

 test('magic-byte sniffing identifies the new raster signatures', () => {
  assert.equal(sniffBytes(Buffer.from('qoif\0\0\0\x08\0\0\0\x08\x04\0')), 'qoi');
  assert.equal(sniffBytes(Buffer.from('8BPS\0\x01\0\0\0\0\0\0\0\x03\0\0\0\x08\0\0\0\x08\0\x08\0\x03')), 'psd');
  assert.equal(sniffBytes(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('\0\0\0\x08acTL')])), 'apng');
  assert.equal(sniffBytes(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xf7]), Buffer.alloc(8)])), 'jls');
  assert.equal(sniffBytes(Buffer.from([0x00, 0x00, 0x00, 0x0c, 0x6a, 0x50, 0x20, 0x20])), 'jp2');
  assert.equal(sniffBytes(Buffer.from('/* XPM */\nstatic char *x[] = {')), 'xpm');
});

 test('format registry exposes canonical keys and aliases', () => {
  assert.equal(F.isFormat('png'), true);
  assert.equal(F.isFormat('not-a-format'), false);
  assert.equal(F.canon('.JPEG'), 'jpg');
  assert.equal(F.canon('yml'), 'yaml');
  assert.equal(F.canon('unknown'), null);
  assert.equal(F.meta('mp4').cat, 'video');
  assert.equal(F.categoryOf('csv'), 'data');
  assert.ok(F.allTargets('win32').some((f) => f.ext === 'ico'));
  assert.ok(F.allTargets('win32').some((f) => f.ext === 'pln'));
});

test('platform lists hide unavailable formats without changing the registry', () => {
  assert.equal(F.isAvailable('ico', 'win32'), true);
  assert.equal(F.isAvailable('ico', 'darwin'), false);
  assert.equal(F.isAvailable('icns', 'darwin'), true);
  assert.equal(F.isAvailable('icns', 'win32'), false);
  assert.match(F.unavailableReason('ico', 'darwin'), /Windows-only/i);
  assert.equal(F.isFormat('ico'), true);
  assert.ok(F.catalog('win32').image.includes('ico'));
  assert.ok(!F.catalog('darwin').image.includes('ico'));
});

test('magic-byte sniffing identifies real signatures', () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
  assert.equal(sniffBytes(png), 'png');
  assert.equal(sniffBytes(Buffer.from('%PDF-1.7\n')), 'pdf');
  assert.equal(sniffBytes(Buffer.from('GIF89a')), 'gif');
  assert.equal(sniffBytes(Buffer.from('fLaC\0\0\0')), 'flac');
  assert.equal(sniffBytes(Buffer.from('not a real signature')), null);
});

test('detect trusts content over a lying extension', async () => {
  const dir = await tmpDir();
  try {
    const lied = path.join(dir, 'not-really.pdf');
    await fsp.writeFile(lied, 'Hello plain text\nSecond line\n');
    const info = detect(lied);
    assert.equal(info.format, 'txt');
    assert.equal(info.source, 'magic');

    const html = path.join(dir, 'page.html');
    await fsp.writeFile(html, '<!doctype html><html><body>Hello</body></html>');
    assert.equal(detect(html).format, 'html');

    const srt = path.join(dir, 'captions.srt');
    await fsp.writeFile(srt, '1\n00:00:01,000 --> 00:00:02,000\nHello\n');
    assert.equal(detect(srt).format, 'srt');

    const json = path.join(dir, 'data.json');
    await fsp.writeFile(json, '{"hello":"world"}');
    assert.equal(detect(json).format, 'json');
    assert.equal(describe(json).label, 'JSON');
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('map packs are authoritative by extension', async () => {
  const dir = await tmpDir();
  try {
    const pack = path.join(dir, 'map.mappack');
    await fsp.writeFile(pack, Buffer.from('opaque-pack-bytes'));
    assert.equal(detect(pack).format, 'mappack');
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('planner finds direct and chained routes', () => {
  const mp3 = planRoute('wav', 'mp3', { platform: 'win32' });
  assert.equal(mp3.ok, true);
  assert.deepEqual(mp3.steps.map((s) => s.engine), ['ffmpeg']);

  const chain = planRoute('csv', 'jpg', { platform: 'win32' });
  assert.equal(chain.ok, true);
  assert.ok(chain.steps.length >= 2);
  assert.ok(chain.steps.some((s) => s.engine === 'html2pdf'));
  assert.ok(chain.steps.some((s) => s.engine === 'pdfimage'));

  const doc = planRoute('docx', 'pdf', { platform: 'win32' });
  assert.equal(doc.ok, true);
  assert.ok(doc.steps.some((s) => s.engine === 'docxread'));
  assert.ok(doc.steps.some((s) => s.engine === 'html2pdf'));
});

test('planner refuses impossible pairs and unavailable platform formats', () => {
  const imageToAudio = planRoute('png', 'mp3', { platform: 'win32' });
  assert.equal(imageToAudio.ok, false);
  assert.match(imageToAudio.reason, /no audio/i);
  const ocrRoute = planRoute('png', 'txt', { platform: 'win32' });
  assert.equal(ocrRoute.ok, true);
  assert.equal(ocrRoute.steps[0].engine, 'ocr');
  assert.match(impossibleReason('png', 'srt'), /only become plain text/i);

  const icoOnMac = planRoute('png', 'ico', { platform: 'darwin' });
  assert.equal(icoOnMac.ok, false);
  assert.match(icoOnMac.reason, /Windows-only/i);

  const same = planRoute('png', 'png', { platform: 'win32' });
  assert.equal(same.ok, false);
  const reencode = planRoute('png', 'png', { platform: 'win32', transform: true });
  assert.equal(reencode.ok, true);
  assert.equal(reencode.steps[0].engine, 'sharp');
  assert.equal(transformEngine('svg', 'win32'), null);
  assert.equal(transformEngine('dsf', 'win32'), null);
  assert.equal(transformEngine('png', 'win32'), 'sharp');
  assert.equal(transformEngine('mp4', 'win32'), 'ffmpeg');
});

test('reachable targets include chained formats and exclude nonsense', () => {
  const reach = reachableTargets('csv', 'win32');
  assert.ok(reach.has('json'));
  assert.ok(reach.has('pdf'));
  assert.ok(reach.has('jpg'));
  assert.ok(reach.has('mappack'));
  assert.ok(!reach.has('mp3'));
  const imageReach = reachableTargets('png', 'win32');
  assert.ok(imageReach.has('jpg'));
  assert.ok(!imageReach.has('mp3'));
  assert.ok(imageReach.has('txt'));
  assert.equal(imageReach.get('txt')[0].engine, 'ocr');
});

test('target helpers keep only shared reachable formats', () => {
  const a = { name: 'a.png', targets: [{ ext: 'jpg' }, { ext: 'pdf' }, { ext: 'webp' }] };
  const b = { name: 'b.txt', targets: [{ ext: 'pdf' }, { ext: 'md' }] };
  assert.equal(canConvertTo(a, 'jpg'), true);
  assert.equal(canConvertTo(a, 'md'), false);
  assert.equal(canConvertTo(null, 'jpg'), false);
  assert.deepEqual(commonTargets([a, b]).map((t) => t.ext), ['pdf']);
  assert.match(targetProblem([a, b], 'jpg'), /b\.txt/);
  assert.equal(targetProblem([a, b], 'pdf'), '');
  assert.match(targetProblem([], ''), /no files/i);
  assert.match(targetProblem([a], ''), /choose a format/i);
});
