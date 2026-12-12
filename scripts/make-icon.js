'use strict';

/**
 * Generate build/icon.ico (and a PNG preview) from a vector source.
 *
 * electron-builder wants an .ico containing several sizes; we already have an
 * ICO writer in the image engine, so we reuse it rather than adding a toolchain.
 *
 *   node scripts/make-icon.js
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const BUILD = path.join(ROOT, 'build');

const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#38bdf8"/>
      <stop offset="55%" stop-color="#22d3ee"/>
      <stop offset="100%" stop-color="#a78bfa"/>
    </linearGradient>
    <linearGradient id="sheet" x1="0" y1="0" x2="0.4" y2="1">
      <stop offset="0%" stop-color="#0b1220"/>
      <stop offset="100%" stop-color="#131c2e"/>
    </linearGradient>
    <filter id="soft" x="-20%" y="-20%" width="140%" height="140%">
      <feDropShadow dx="0" dy="10" stdDeviation="14" flood-color="#020617" flood-opacity="0.45"/>
    </filter>
  </defs>

  <rect x="16" y="16" width="480" height="480" rx="112" fill="url(#bg)"/>

  <g filter="url(#soft)">
    <path d="M150 92h132l84 84v222a32 32 0 0 1-32 32H150a32 32 0 0 1-32-32V124a32 32 0 0 1 32-32z"
          fill="url(#sheet)"/>
    <path d="M282 92l84 84h-52a32 32 0 0 1-32-32z" fill="#38bdf8" opacity="0.85"/>
  </g>

  <path d="M256 344V206" fill="none" stroke="#38bdf8" stroke-width="30" stroke-linecap="round"/>
  <path d="M186 272l70-70 70 70" fill="none" stroke="#38bdf8" stroke-width="30"
        stroke-linecap="round" stroke-linejoin="round"/>

  <circle cx="150" cy="382" r="16" fill="#a78bfa"/>
  <circle cx="212" cy="382" r="16" fill="#38bdf8" opacity="0.7"/>
  <circle cx="274" cy="382" r="16" fill="#22d3ee" opacity="0.5"/>
</svg>`;

async function main() {
  fs.mkdirSync(BUILD, { recursive: true });
  const sharp = require('sharp');
  const { toIco } = require('../src/core/engines/image');

  const pngPath = path.join(BUILD, 'icon.png');
  await sharp(Buffer.from(ICON_SVG), { density: 384 })
    .resize(512, 512)
    .png({ compressionLevel: 9 })
    .toFile(pngPath);

  const icoPath = path.join(BUILD, 'icon.ico');
  await toIco(pngPath, icoPath, { icoSizes: [16, 24, 32, 48, 64, 128, 256] });

  const icoSize = fs.statSync(icoPath).size;
  const pngSize = fs.statSync(pngPath).size;
  console.log(`build/icon.png  ${pngSize} bytes`);
  console.log(`build/icon.ico  ${icoSize} bytes (7 sizes: 16, 24, 32, 48, 64, 128, 256)`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
