'use strict';

/**
 * Prove the packaged build really contains the source as edited, rather than a
 * stale copy: an installer that shipped yesterday's renderer would pass every
 * other check in the suite.
 *
 *   npm run check:packaged
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const asar = require('@electron/asar');

const ASAR = 'dist/win-unpacked/resources/app.asar';
const FILES = [
  'src/renderer/index.html',
  'src/renderer/styles.css',
  'src/renderer/accessibility.css',
  'src/renderer/app.js',
  'src/renderer/tools13.js',
  'src/renderer/tools15.js',
  'src/core/formats.js',
  'src/core/ocr.js',
  'src/core/media-tags.js',
  'src/core/image-cleanup.js',
  'src/core/watch.js',
  'src/core/detect.js',
  'src/core/plan.js',
  'src/core/inspect.js',
  'src/core/convert.js',
  'src/core/batch.js',
  'src/core/recovery.js',
  'src/core/folder.js',
  'src/core/log.js',
  'src/core/cache.js',
  'src/core/validate.js',
  'src/core/feed-policy.js',
  'src/core/presets.js',
  'src/core/settings.js',
  'src/core/engines/ffmpeg.js',
  'src/core/engines/image.js',
  'src/core/engines/archive.js',
  'src/core/engines/ocr.js',
  'src/core/engines/index.js',
  'src/main/index.js',
  'src/main/preload.js',
  'src/main/tools13.js',
  'src/main/tools15.js',
  'src/main/update.js',
  'src/main/doctor.js',
  'src/main/cli.js',
  'src/main/tools.js',
];

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
// extractFile resolves against the archive using the host separator, and a
// Windows-built archive is indexed with backslashes.
const packedName = (p) => p.split('/').join(path.sep);

let same = 0;
const diff = [];
for (const file of FILES) {
  let packed = null;
  try {
    packed = asar.extractFile(ASAR, packedName(file));
  } catch (err) {
    diff.push(`${file} (absent)`);
    continue;
  }
  if (sha(fs.readFileSync(file)) === sha(packed)) same += 1;
  else diff.push(`${file} (bytes differ)`);
}

console.log(`source files byte-identical inside the asar: ${same}/${FILES.length}`);
for (const d of diff) console.log(`  - ${d}`);

try {
  const pkg = JSON.parse(asar.extractFile(ASAR, packedName('package.json')).toString());
  console.log('packaged package.json:', `v${pkg.version}`, '| main:', pkg.main);
  console.log('  production dependencies kept:', Object.keys(pkg.dependencies || {}).length);
  console.log('  electron-updater bundled:', Boolean((pkg.dependencies || {})['electron-updater']));
  console.log('  jszip bundled (map packs):', Boolean((pkg.dependencies || {})['jszip']));
} catch (err) {
  console.log('could not read the packaged package.json:', err.message);
  diff.push('package.json');
}

process.exitCode = diff.length ? 1 : 0;
