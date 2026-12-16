'use strict';

/**
 * Icon, tray image and README preview check.
 *
 * Verifies the generated Windows icon (512×512 PNG and a 7-size ICO), the tray
 * icon, and the README preview image. Does not change the logo.
 *
 *   npm run icon && npm run check:icon
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const results = [];

function check(name, ok, detail) {
  results.push({ name, ok });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
}

function pngInfo(file) {
  try {
    const b = fs.readFileSync(file);
    const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if (b.length < 24 || !signature.every((v, i) => b[i] === v)) return null;
    return { width: b.readUInt32BE(16), height: b.readUInt32BE(20), bytes: b.length };
  } catch {
    return null;
  }
}

function icoInfo(file) {
  try {
    const b = fs.readFileSync(file);
    if (b.length < 6) return null;
    if (b.readUInt16LE(0) !== 0 || b.readUInt16LE(2) !== 1) return null;
    const count = b.readUInt16LE(4);
    const sizes = [];
    for (let i = 0; i < count; i += 1) {
      const at = 6 + i * 16;
      if (at + 16 > b.length) return null;
      const w = b[at] === 0 ? 256 : b[at];
      const h = b[at + 1] === 0 ? 256 : b[at + 1];
      if (w !== h) return null;
      sizes.push(w);
    }
    return { count, sizes, bytes: b.length };
  } catch {
    return null;
  }
}

const expectedIco = [16, 24, 32, 48, 64, 128, 256];

const iconPng = pngInfo(path.join(ROOT, 'build', 'icon.png'));
check('build/icon.png is a 512×512 PNG', Boolean(iconPng && iconPng.width === 512 && iconPng.height === 512), iconPng ? `${iconPng.width}×${iconPng.height}, ${iconPng.bytes}B` : 'missing — run npm run icon');

const iconIco = icoInfo(path.join(ROOT, 'build', 'icon.ico'));
check(
  'build/icon.ico carries all seven sizes',
  Boolean(iconIco && iconIco.count === expectedIco.length && expectedIco.every((s) => iconIco.sizes.includes(s))),
  iconIco ? `${iconIco.count} entries: ${iconIco.sizes.join(', ')}, ${iconIco.bytes}B` : 'missing — run npm run icon'
);

const tray = pngInfo(path.join(ROOT, 'src', 'assets', 'tray.png'));
check('the tray icon is a small 32×32 PNG', Boolean(tray && tray.width === 32 && tray.height === 32 && tray.bytes < 20 * 1024), tray ? `${tray.width}×${tray.height}, ${tray.bytes}B` : 'missing');

const previewPath = path.join(ROOT, 'docs', 'preview.png');
const preview = pngInfo(previewPath);
check(
  'docs/preview.png is a real, reasonably sized preview image',
  Boolean(preview && preview.width >= 600 && preview.width <= 1600 && preview.height >= 350 && preview.bytes < 900 * 1024),
  preview ? `${preview.width}×${preview.height}, ${preview.bytes}B` : 'missing'
);

const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
check('the README references the preview image', /docs\/preview\.png/.test(readme) && fs.existsSync(previewPath), 'linked');

const makeIcon = fs.readFileSync(path.join(ROOT, 'scripts', 'make-icon.js'), 'utf8');
check('the icon generator keeps the 7 standard ICO sizes', /icoSizes:\s*\[16,\s*24,\s*32,\s*48,\s*64,\s*128,\s*256\]/.test(makeIcon));

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} icon/README-image checks passed.`);
process.exit(failed.length ? 1 : 0);
