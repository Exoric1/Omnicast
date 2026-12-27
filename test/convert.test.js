'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('fs/promises');
const fs = require('fs');
const os = require('os');
const path = require('path');

const sharp = require('sharp');
const {
  inspect,
  convertJob,
  resolveOutputPath,
  plainOutputPath,
  friendlyError,
} = require('../src/core/convert');
const { runBatch, clampConcurrency } = require('../src/core/batch');

async function tmpDir() {
  return fsp.mkdtemp(path.join(os.tmpdir(), 'omnicast-convert-'));
}

async function makePng(file, width = 32, height = 24) {
  await sharp({
    create: { width, height, channels: 4, background: { r: 20, g: 120, b: 200, alpha: 1 } },
  })
    .png()
    .toFile(file);
}

test('inspect reports missing, unreadable and unrecognised files clearly', async () => {
  const dir = await tmpDir();
  try {
    const missing = inspect(path.join(dir, 'gone.png'));
    assert.equal(missing.missing, true);
    assert.equal(missing.error, 'This file is no longer there. It may have been moved or renamed.');
    assert.deepEqual(missing.targets, []);

    const unknown = path.join(dir, 'mystery.zzz');
    await fsp.writeFile(unknown, Buffer.from([0, 1, 2, 3, 4, 5, 0, 255, 0, 1]));
    const info = inspect(unknown);
    assert.equal(info.format, null);
    assert.match(info.error, /not recognised/i);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('inspect lists reachable targets for a real picture', async () => {
  const dir = await tmpDir();
  try {
    const png = path.join(dir, 'photo.png');
    await makePng(png);
    const info = inspect(png, 'win32');
    assert.equal(info.format, 'png');
    assert.equal(info.category, 'image');
    assert.ok(info.targets.some((t) => t.ext === 'jpg'));
    assert.ok(info.targets.some((t) => t.ext === 'pdf'));
    assert.ok(!info.targets.some((t) => t.ext === 'mp3'));
    assert.equal(info.missing, false);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('plain output path and conflict resolution never clobber the source', async () => {
  const dir = await tmpDir();
  try {
    const input = path.join(dir, 'photo.png');
    const existing = path.join(dir, 'photo.webp');
    await fsp.writeFile(input, 'source');
    await fsp.writeFile(existing, 'old result');

    assert.equal(plainOutputPath(input, 'webp', dir), existing);
    assert.equal(await resolveOutputPath(input, 'webp', { conflictPolicy: 'rename' }), path.join(dir, 'photo (1).webp'));
    assert.equal(await resolveOutputPath(input, 'webp', { conflictPolicy: 'overwrite' }), existing);
    assert.equal(
      await resolveOutputPath(input, 'webp', { conflictPolicy: 'ask', onConflict: async () => 'keep-both' }),
      path.join(dir, 'photo (1).webp')
    );
    await assert.rejects(
      resolveOutputPath(input, 'webp', { conflictPolicy: 'ask', onConflict: async () => 'skip' }),
      (err) => err.code === 'SKIP_EXISTING'
    );
    // Overwriting the source is never allowed; a numbered copy is chosen.
    await fsp.writeFile(path.join(dir, 'photo.png'), 'png');
    assert.notEqual(
      await resolveOutputPath(path.join(dir, 'photo.png'), 'png', { conflictPolicy: 'overwrite' }),
      path.join(dir, 'photo.png')
    );
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('convertJob converts a picture and reports the plan and timing', async () => {
  const dir = await tmpDir();
  try {
    const png = path.join(dir, 'input.png');
    const outDir = path.join(dir, 'out');
    await makePng(png, 40, 30);
    const res = await convertJob({
      inputPath: png,
      targetFormat: 'jpg',
      outputDir: outDir,
      conflictPolicy: 'overwrite',
      options: { quality: 80 },
    });
    assert.equal(res.ok, true);
    assert.equal(res.primary, path.join(outDir, 'input.jpg'));
    assert.ok(fs.statSync(res.primary).size > 100);
    const meta = await sharp(res.primary).metadata();
    assert.equal(meta.format, 'jpeg');
    assert.equal(meta.width, 40);
    assert.ok(Array.isArray(res.plan) && res.plan.length >= 1);
    assert.equal(res.plan[0].from, 'png');
    assert.equal(res.plan[res.plan.length - 1].to, 'jpg');
    assert.ok(res.elapsedMs >= 0);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('convertJob reports a moved or unreadable input with a refusal code', async () => {
  const dir = await tmpDir();
  try {
    await assert.rejects(
      convertJob({ inputPath: path.join(dir, 'gone.png'), targetFormat: 'jpg' }),
      (err) => err.code === 'MISSING' && /moved, renamed or deleted/i.test(err.message)
    );

    const folder = path.join(dir, 'folder');
    await fsp.mkdir(folder);
    await assert.rejects(
      convertJob({ inputPath: folder, targetFormat: 'jpg' }),
      (err) => err.code === 'UNREADABLE' && /not a file/i.test(err.message)
    );
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('a missing file in a batch fails once without retrying', async () => {
  const dir = await tmpDir();
  try {
    const out = path.join(dir, 'out');
    const { results, summary } = await runBatch(
      [
        {
          id: 1,
          inputPath: path.join(dir, 'missing.png'),
          targetFormat: 'jpg',
          outputDir: out,
        },
      ],
      { concurrency: 2, onProgress: () => {}, onItem: () => {} }
    );
    assert.equal(summary.failed, 1);
    assert.equal(summary.done, 0);
    assert.equal(results[0].code, 'MISSING');
    assert.equal(results[0].attempt, 1);
    assert.equal(results[0].retried, undefined);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('batch concurrency is clamped to 1..8', () => {
  assert.equal(clampConcurrency(0), 1);
  assert.equal(clampConcurrency(99), 8);
  assert.equal(clampConcurrency('not-a-number'), 2);
  assert.equal(clampConcurrency(3.4), 3);
});

test('friendly errors name common damage in plain words', () => {
  const err = new Error('moov atom not found');
  const msg = friendlyError(err);
  assert.match(msg, /incomplete or damaged/i);
  assert.equal(err.code, 'DAMAGED');
});

test('unmatched engine errors get a plain sentence and keep detail off the screen', () => {
  const odd = new Error('Invalid array length at C:\\Users\\Ryan\\AppData\\clip.mp4');
  const msg = friendlyError(odd, 'holiday clip.mp4');
  assert.equal(msg, 'Could not convert "holiday clip.mp4"; try another copy or choose another format.');
  assert.equal(odd.lastResort, true);
  assert.equal(odd.code, undefined);
  assert.match(odd.engineDetail, /Invalid array length/);
  assert.ok(!odd.engineDetail.includes('C:\\Users'));
  assert.ok(!/Invalid array length|sharp|ffmpeg|C:\\/i.test(msg));
  assert.equal(friendlyError(new Error(''), 'empty.bin'), 'Could not convert "empty.bin"; try another copy or choose another format.');

  const plain = new Error('This file has no subtitle track to extract.');
  assert.equal(friendlyError(plain, 'clip.mp4'), 'This file has no subtitle track to extract.');
  assert.equal(plain.lastResort, undefined);
});
