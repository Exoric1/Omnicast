'use strict';

/**
 * Offline image cleanup: simple background removal and upscaling.
 *
 * Background removal is a border-connected colour flood fill: it starts at the
 * edge of the picture and clears pixels close to the average border colour.
 * That works well on plain, solid or near-solid backgrounds (product photos,
 * scans, logos). Busy scenes with no clear edge colour are left alone rather
 * than guessed at, and the result says how many pixels were cleared.
 *
 * Upscaling resizes with the Lanczos filter and can sharpen gently afterwards.
 * Everything runs locally with sharp (libvips).
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { toolError } = require('./plain-error');
const imagesExtra = require('./images-extra');

const OUT_FORMATS = ['png', 'jpg', 'webp', 'avif'];

function clamp(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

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

/**
 * Clear the edge-connected background of raw RGBA pixels.
 *
 * @param {Buffer} data RGBA bytes (mutated)
 * @param {number} width
 * @param {number} height
 * @param {number} tolerance 0..100 (percent of the colour distance scale)
 * @returns {{removed: number, total: number, background: number[]}}
 */
function removeBackgroundRaw(data, width, height, tolerance) {
  const total = width * height;
  if (!Buffer.isBuffer(data) || data.length < total * 4) {
    throw new Error('The picture pixels could not be read.');
  }
  const threshold = Math.max(3, Math.round((clamp(tolerance, 0, 100, 30) / 100) * 170));
  const thresholdSq = threshold * threshold;

  // Average colour of the border ring.
  let sr = 0;
  let sg = 0;
  let sb = 0;
  let count = 0;
  const addBorder = (x, y) => {
    const i = (y * width + x) * 4;
    if (data[i + 3] === 0) return;
    sr += data[i];
    sg += data[i + 1];
    sb += data[i + 2];
    count += 1;
  };
  for (let x = 0; x < width; x += 1) {
    addBorder(x, 0);
    if (height > 1) addBorder(x, height - 1);
  }
  for (let y = 0; y < height; y += 1) {
    addBorder(0, y);
    if (width > 1) addBorder(width - 1, y);
  }
  if (!count) return { removed: 0, total, background: [255, 255, 255] };
  const mean = [Math.round(sr / count), Math.round(sg / count), Math.round(sb / count)];

  const matches = (p) => {
    const i = p * 4;
    if (data[i + 3] === 0) return true;
    const dr = data[i] - mean[0];
    const dg = data[i + 1] - mean[1];
    const db = data[i + 2] - mean[2];
    return dr * dr + dg * dg + db * db <= thresholdSq;
  };

  const visited = new Uint8Array(total);
  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;
  const seed = (p) => {
    if (visited[p]) return;
    if (!matches(p)) return;
    visited[p] = 1;
    queue[tail++] = p;
  };
  for (let x = 0; x < width; x += 1) {
    seed(x);
    seed((height - 1) * width + x);
  }
  for (let y = 0; y < height; y += 1) {
    seed(y * width);
    seed(y * width + width - 1);
  }

  let removed = 0;
  while (head < tail) {
    const p = queue[head++];
    const x = p % width;
    const y = (p - x) / width;
    data[p * 4 + 3] = 0;
    removed += 1;
    if (x > 0) seed(p - 1);
    if (x < width - 1) seed(p + 1);
    if (y > 0) seed(p - width);
    if (y < height - 1) seed(p + width);
  }
  return { removed, total, background: mean };
}

/**
 * Remove the background and/or upscale one picture.
 *
 * @param {object} payload { path, removeBackground, tolerance, scale, sharpen, format, quality, background, outputDir, overwrite }
 */
async function cleanupImage(payload) {
  const file = path.resolve(String((payload && payload.path) || ''));
  if (!file) throw new Error('Choose an image first.');
  if (!fs.existsSync(file)) throw new Error('That image does not exist.');
  const sharp = require('sharp');
  const removeBackground = Boolean(payload && payload.removeBackground);
  const scale = Math.round(clamp(payload && payload.scale, 1, 4, 1));
  const sharpen = Boolean(payload && payload.sharpen) && scale > 1;
  const optimizePng = Boolean(payload && payload.optimizePng);
  if (!removeBackground && scale === 1 && !sharpen && !optimizePng) {
    throw new Error('Turn on background removal or pick an upscale size first.');
  }
  if (optimizePng && payload && payload.format && payload.format !== 'png') {
    throw new Error('Lossless shrinking works on PNG output only. Pick PNG as the output format.');
  }
  const tolerance = clamp(payload && payload.tolerance, 0, 100, 30);
  const format = OUT_FORMATS.includes(payload && payload.format) ? payload.format : 'png';
  const quality = Math.round(clamp(payload && payload.quality, 10, 100, 92));
  const background = /^#[0-9a-fA-F]{6}$/.test(String((payload && payload.background) || ''))
    ? payload.background
    : '#ffffff';
  const outputDir = String((payload && payload.outputDir) || '').trim() || path.dirname(file);

  let sourceWidth = 0;
  let sourceHeight = 0;
  let removedPixels = 0;
  let pipeline;
  try {
    let meta = await sharp(file, { failOn: 'none' }).metadata();
    if (!meta.width || !meta.height) throw new Error('no size');
    let width = meta.width;
    let height = meta.height;
    if (meta.orientation >= 5 && meta.orientation <= 8) {
      [width, height] = [height, width];
    }
    sourceWidth = width;
    sourceHeight = height;

    if (removeBackground) {
      const raw = await sharp(file, { failOn: 'none' }).rotate().ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      const rawWidth = raw.info.width;
      const rawHeight = raw.info.height;
      const channels = raw.info.channels;
      if (channels !== 4) throw new Error('The picture could not be prepared for background removal.');
      const result = removeBackgroundRaw(raw.data, rawWidth, rawHeight, tolerance);
      removedPixels = result.removed;
      sourceWidth = rawWidth;
      sourceHeight = rawHeight;
      pipeline = sharp(raw.data, { raw: { width: rawWidth, height: rawHeight, channels: 4 } });
    } else {
      pipeline = sharp(file, { failOn: 'none' }).rotate();
    }

    if (scale > 1) {
      pipeline = pipeline.resize({
        width: Math.max(1, Math.round(sourceWidth * scale)),
        height: Math.max(1, Math.round(sourceHeight * scale)),
        kernel: 'lanczos3',
      });
      if (sharpen) pipeline = pipeline.sharpen({ sigma: 0.7 });
    }

    await fsp.mkdir(outputDir, { recursive: true });
    const onlyShrink = optimizePng && !removeBackground && scale === 1 && !sharpen;
    const suffix = onlyShrink ? 'shrunk' : 'cleaned';
    const target = path.join(outputDir, `${splitName(file).name}-${suffix}.${format}`);
    const output = payload && payload.overwrite === true ? target : uniquePath(target);
    const sizeBefore = onlyShrink ? fs.statSync(file).size : 0;

    if (onlyShrink) {
      // Nothing but the encoding changes: copy the PNG bytes and let oxipng
      // re-pack the same pixels in a smaller file.
      await sharp(file, { failOn: 'none' }).png({ compressionLevel: 9 }).toFile(output);
    } else if (format === 'jpg') {
      await pipeline.flatten({ background }).jpeg({ quality, mozjpeg: true }).toFile(output);
    } else if (format === 'webp') {
      await pipeline.webp({ quality }).toFile(output);
    } else if (format === 'avif') {
      await pipeline.avif({ quality }).toFile(output);
    } else {
      await pipeline.png({ compressionLevel: 9 }).toFile(output);
    }

    let shrinkNote = '';
    if (optimizePng && format === 'png') {
      const shrunk = await imagesExtra.shrinkPng(output);
      if (!shrunk.ok) shrinkNote = shrunk.reason;
    }

    const finalMeta = await sharp(output).metadata();
    const stat = fs.statSync(output);
    const notes = [];
    if (removeBackground && removedPixels === 0) {
      notes.push('No background pixels were cleared. Raise the tolerance and run again.');
    }
    if (shrinkNote) notes.push(shrinkNote);
    return {
      ok: true,
      output,
      bytes: stat.size,
      width: finalMeta.width || Math.round(sourceWidth * scale),
      height: finalMeta.height || Math.round(sourceHeight * scale),
      sourceWidth,
      sourceHeight,
      removeBackground,
      scale,
      tolerance,
      removedPixels,
      optimizePng: Boolean(optimizePng && format === 'png'),
      sizeBefore: sizeBefore || undefined,
      note: notes.join(' '),
    };
  } catch (err) {
    if (err && err.message && /choose background removal/i.test(err.message)) throw err;
    if (err && err.message && /picture pixels could not be read/i.test(err.message)) throw err;
    throw new Error(toolError(err, { action: 'clean up', file, next: 'try another copy of the picture or choose another format.', tool: 'image_cleanup' }));
  }
}

module.exports = { OUT_FORMATS, removeBackgroundRaw, cleanupImage };
