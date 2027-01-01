'use strict';

/**
 * Generate the Omnicast icon from one vector source:
 *
 *   build/icon.png      512x512 app icon (Mac .icns comes from this)
 *   build/icon.ico      Windows app, taskbar and installer icon (7 sizes)
 *   src/assets/tray.png 32x32 tray icon
 *
 * The mark is two bold arrows pointing opposite ways — the shortest way to say
 * "convert one thing into another". It keeps its shape down to 16 pixels: a
 * deep blue-to-violet tile carries white arrows, so it stands out on both dark
 * and light taskbars.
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
const ASSETS = path.join(ROOT, 'src', 'assets');

const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="bg" x1="0.05" y1="0" x2="0.95" y2="1">
      <stop offset="0%" stop-color="#0284c7"/>
      <stop offset="48%" stop-color="#2563eb"/>
      <stop offset="100%" stop-color="#7c3aed"/>
    </linearGradient>
    <linearGradient id="gloss" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#ffffff" stop-opacity="0.20"/>
      <stop offset="55%" stop-color="#ffffff" stop-opacity="0"/>
    </linearGradient>
    <filter id="lift" x="-25%" y="-25%" width="150%" height="160%">
      <feDropShadow dx="0" dy="10" stdDeviation="12" flood-color="#0b1220" flood-opacity="0.28"/>
    </filter>
  </defs>

  <rect x="16" y="16" width="480" height="480" rx="116" fill="url(#bg)"/>
  <rect x="16" y="16" width="480" height="480" rx="116" fill="url(#gloss)"/>

  <g fill="#ffffff" filter="url(#lift)">
    <rect x="76" y="152" width="240" height="64" rx="32"/>
    <path d="M306 136 L424 184 L306 232 Z"/>
    <rect x="196" y="296" width="240" height="64" rx="32"/>
    <path d="M206 280 L88 328 L206 376 Z"/>
  </g>
</svg>`;

/**
 * Monochrome mark for the window header (and anywhere that draws the logo in
 * the current text colour). Same two arrows, no tile, viewBox 0 0 32 32.
 */
const MARK_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="21" height="21" aria-hidden="true">
  <g fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">
    <path d="M5 10.5h17"/>
    <path d="M17 5.5l5 5-5 5"/>
    <path d="M27 21.5H10"/>
    <path d="M15 16.5l-5 5 5 5"/>
  </g>
</svg>`;

async function main() {
  fs.mkdirSync(BUILD, { recursive: true });
  fs.mkdirSync(ASSETS, { recursive: true });
  const sharp = require('sharp');
  const { toIco } = require('../src/core/engines/image');

  const pngPath = path.join(BUILD, 'icon.png');
  await sharp(Buffer.from(ICON_SVG), { density: 384 })
    .resize(512, 512)
    .png({ compressionLevel: 9 })
    .toFile(pngPath);

  const icoPath = path.join(BUILD, 'icon.ico');
  await toIco(pngPath, icoPath, { icoSizes: [16, 24, 32, 48, 64, 128, 256] });

  const trayPath = path.join(ASSETS, 'tray.png');
  await sharp(Buffer.from(ICON_SVG), { density: 384 })
    .resize(32, 32)
    .png({ compressionLevel: 9 })
    .toFile(trayPath);

  const icoSize = fs.statSync(icoPath).size;
  const pngSize = fs.statSync(pngPath).size;
  const traySize = fs.statSync(trayPath).size;
  console.log(`build/icon.png      ${pngSize} bytes (512x512)`);
  console.log(`build/icon.ico      ${icoSize} bytes (7 sizes: 16, 24, 32, 48, 64, 128, 256)`);
  console.log(`src/assets/tray.png ${traySize} bytes (32x32)`);
  if (require.main === module) console.log(`\nheader mark:\n${MARK_SVG}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
