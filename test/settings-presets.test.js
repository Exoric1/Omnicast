'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');

const settingsStore = require('../src/core/settings');
const presets = require('../src/core/presets');

async function tmpDir() {
  return fsp.mkdtemp(path.join(os.tmpdir(), 'omnicast-settings-'));
}

test('settings sanitise known fields and fall back on bad input', () => {
  const defaults = settingsStore.defaults();
  assert.equal(defaults.imageQuality, 90);
  assert.equal(defaults.concurrency, 2);
  assert.equal(defaults.conflictBehavior, 'rename');

  const cleaned = settingsStore.sanitise({
    concurrency: 500,
    imageQuality: 1,
    conflictBehavior: 'explode',
    pdfCompression: 'tiny',
    askWhereToSave: 'yes',
    defaultOutputDir: 42,
    textEncoding: 'utf99',
    lineEnding: 'mixed',
    presets: [{ name: 'Mine', target: 'pdf' }, { name: '', target: 'jpg' }, null],
    recent: [{ path: 'C:/a.txt', name: 'a.txt', at: 5 }, { path: '' }],
  });
  assert.equal(cleaned.concurrency, 8);
  assert.equal(cleaned.imageQuality, 50);
  assert.equal(cleaned.conflictBehavior, 'rename');
  assert.equal(cleaned.pdfCompression, 'high');
  assert.equal(cleaned.askWhereToSave, false);
  assert.equal(cleaned.defaultOutputDir, '');
  assert.equal(cleaned.textEncoding, 'utf8');
  assert.equal(cleaned.lineEnding, 'lf');
  assert.equal(cleaned.presets.length, 1);
  assert.equal(cleaned.recent.length, 1);
});

test('settings save, load and update round-trip atomically', async () => {
  const dir = await tmpDir();
  try {
    const saved = await settingsStore.save(dir, { ...settingsStore.defaults(), imageQuality: 73, pdfCompression: 'small' });
    assert.equal(saved.imageQuality, 73);
    const loaded = await settingsStore.load(dir);
    assert.equal(loaded.problem, null);
    assert.equal(loaded.data.imageQuality, 73);
    assert.equal(loaded.data.pdfCompression, 'small');
    assert.equal(settingsStore.exists(dir), true);
    const updated = await settingsStore.update(dir, { keepExif: true });
    assert.equal(updated.keepExif, true);
    assert.equal((await settingsStore.load(dir)).data.keepExif, true);

    await fsp.writeFile(settingsStore.settingsPath(dir), '{broken');
    const corrupt = await settingsStore.load(dir);
    assert.ok(corrupt.problem);
    assert.equal(corrupt.data.imageQuality, 90);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('presets clean options, normalise and apply only where reachable', () => {
  const cleaned = presets.cleanOptions({
    quality: 80,
    maxWidth: '1920',
    stripMetadata: true,
    unknown: 'ignored',
    nested: { bad: true },
  });
  assert.deepEqual(cleaned, { quality: 80, maxWidth: '1920', stripMetadata: true });

  assert.equal(presets.normalise({ name: 'x', target: 'not-real' }).ok, false);
  assert.equal(presets.normalise({ name: '', target: 'pdf' }).ok, false);
  const ok = presets.normalise({ name: 'Web', target: 'webp', options: { quality: 82, unknown: 1 } });
  assert.equal(ok.ok, true);
  assert.equal(ok.preset.id, 'web');
  assert.equal(ok.preset.options.quality, 82);
  assert.equal('unknown' in ok.preset.options, false);

  const list = presets.list([{ name: 'Mine', target: 'pdf', options: { quality: 70 } }]);
  assert.equal(list[0].builtin, true);
  assert.ok(list.some((p) => p.name === 'Mine' && p.builtin === false));
  assert.ok(presets.find(list, 'web-image'));
  assert.ok(presets.find(list, 'Web image'));

  const applied = presets.applyTo(
    { target: 'webp', options: { quality: 82 } },
    [
      { targets: [{ ext: 'webp' }] },
      { targets: [{ ext: 'mp3' }] },
    ],
    { quality: 90, margin: 18 }
  );
  assert.equal(applied.target, 'webp');
  assert.equal(applied.options.quality, 82);
  assert.equal(applied.options.margin, 18);
  assert.equal(applied.applied, 1);
  assert.equal(applied.missed, 1);

  assert.throws(() => presets.fromCurrent('', 'pdf', {}), /Cannot save this preset/);
  assert.equal(presets.fromCurrent('My PDF', 'pdf', { landscape: true }).target, 'pdf');
});
