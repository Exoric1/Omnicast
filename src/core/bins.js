'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Locate the bundled native binaries.
 *
 * When the app is packaged, node_modules live inside `app.asar`, but executables
 * cannot be run from inside an archive. electron-builder unpacks the ones we
 * listed into `app.asar.unpacked`, so we rewrite the path.
 */

function unpacked(p) {
  if (!p) return p;
  return p.replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`);
}

let cache = null;

function resolveBins() {
  if (cache) return cache;

  let ffmpeg = null;
  let ffprobe = null;
  let ffmpegError = null;

  try {
    const mod = require('ffmpeg-static');
    const candidate = unpacked(typeof mod === 'string' ? mod : mod?.default);
    if (candidate && fs.existsSync(candidate)) ffmpeg = candidate;
    else ffmpegError = `bundled ffmpeg missing at ${candidate}`;
  } catch (e) {
    ffmpegError = `ffmpeg-static not installed: ${e.message}`;
  }

  try {
    const mod = require('ffprobe-static');
    const candidate = unpacked(mod?.path || mod?.default);
    if (candidate && fs.existsSync(candidate)) ffprobe = candidate;
  } catch {
    /* optional */
  }

  cache = { ffmpeg, ffprobe, ffmpegError };
  return cache;
}

function ffmpegPath() {
  return resolveBins().ffmpeg;
}

function ffprobePath() {
  return resolveBins().ffprobe;
}

function hasFfmpeg() {
  return Boolean(resolveBins().ffmpeg);
}

module.exports = { resolveBins, ffmpegPath, ffprobePath, hasFfmpeg, unpacked };
