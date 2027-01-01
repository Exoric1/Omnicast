'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Locate the engines bundled beside the app for the extra tools.
 *
 * The binaries live in `build/engines/<os>-<arch>/` in a checkout and are
 * copied to `resources/engines/` in a packaged build (see `extraResources` in
 * package.json). Every lookup returns null when an engine is missing, so a
 * build without one still starts and the tool that needs it says so plainly.
 */

const PLATFORM_DIR = process.platform === 'win32' ? 'win-x64' : process.platform === 'darwin' ? 'mac-x64' : null;

const FILES = {
  win32: {
    qpdf: 'qpdf.exe',
    pdfcpu: 'pdfcpu.exe',
    typst: 'typst.exe',
    oxipng: 'oxipng.exe',
    resvg: 'resvg.exe',
    exiftool: 'exiftool.exe',
    'heif-enc': 'heif-enc.exe',
  },
  darwin: {
    qpdf: 'qpdf',
    pdfcpu: 'pdfcpu',
    typst: 'typst',
    oxipng: 'oxipng',
    resvg: 'resvg',
    exiftool: 'exiftool.pl',
  },
};

function rootDir() {
  const resources = process.resourcesPath;
  if (resources && fs.existsSync(path.join(resources, 'engines'))) return path.join(resources, 'engines');
  return path.join(__dirname, '..', '..', 'build', 'engines', PLATFORM_DIR || 'unsupported');
}

const cache = new Map();

/** Absolute path of a bundled engine, or null when this build does not have it. */
function binPath(name) {
  if (cache.has(name)) return cache.get(name);
  const files = FILES[process.platform];
  const file = files && files[name];
  let found = null;
  if (file) {
    const candidate = path.join(rootDir(), file);
    if (fs.existsSync(candidate)) found = candidate;
  }
  cache.set(name, found);
  return found;
}

/**
 * How to run an engine. ExifTool on macOS is a Perl script, so the command is
 * the system Perl with the script as its first argument.
 */
function command(name) {
  const bin = binPath(name);
  if (!bin) return null;
  if (name === 'exiftool' && process.platform === 'darwin') {
    return { cmd: '/usr/bin/perl', preArgs: [bin], bin };
  }
  return { cmd: bin, preArgs: [], bin };
}

/** Plain-English reason for a missing engine, or '' when it is present. */
function missingReason(name, label) {
  if (binPath(name)) return '';
  return `The ${label || name} engine is not included in this build, so this tool cannot run. Install Omnicast from its installer to get it.`;
}

/** True when HEIC output can be written on this platform. */
function heicEncoder() {
  if (process.platform === 'win32') {
    const bin = binPath('heif-enc');
    return bin ? { kind: 'heif-enc', bin } : null;
  }
  if (process.platform === 'darwin' && fs.existsSync('/usr/bin/sips')) return { kind: 'sips', bin: '/usr/bin/sips' };
  return null;
}

/** Engines this build carries, for diagnostics and tests. */
function available() {
  const out = {};
  for (const key of ['qpdf', 'pdfcpu', 'typst', 'oxipng', 'resvg', 'exiftool', 'heif-enc']) out[key] = Boolean(binPath(key));
  out.heicOutput = Boolean(heicEncoder());
  return out;
}

module.exports = { binPath, command, missingReason, heicEncoder, available, rootDir };
