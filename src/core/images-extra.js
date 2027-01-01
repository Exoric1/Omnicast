'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { runProcess, tempFile } = require('./util');
const extras = require('./extras');

/**
 * Picture engines that sit beside sharp:
 *   - resvg: SVG to PNG, with sharp as the fallback.
 *   - libjxl (through @jsquash/jxl): JPEG XL output.
 *   - libheif (through heif-enc on Windows, sips on macOS): HEIC output.
 *   - oxipng: lossless PNG shrinking.
 *
 * Every helper says plainly when its engine is missing, so a build without one
 * still starts and the tool that needs it explains why it cannot run.
 */

const JXL_EFFORT = 4;

/** Write the sharp pipeline's pixels as a JPEG XL file. */
async function writeJxl(pipeline, output, quality) {
  let mod;
  try {
    mod = await import('@jsquash/jxl');
  } catch {
    throw new Error('JPEG XL output needs the JPEG XL encoder, which this build does not include.');
  }
  const encode = mod && (mod.encode || (mod.default && mod.default.encode));
  if (typeof encode !== 'function') {
    throw new Error('JPEG XL output needs the JPEG XL encoder, which this build does not include.');
  }
  const raw = await pipeline.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const data = new Uint8Array(raw.data.buffer, raw.data.byteOffset, raw.data.byteLength);
  const q = Math.max(1, Math.min(100, Math.round(Number(quality) || 90)));
  const out = await encode({ data, width: raw.info.width, height: raw.info.height }, { effort: JXL_EFFORT, quality: q });
  const bytes = Buffer.from(out || []);
  if (bytes.length < 16) throw new Error('The JPEG XL copy could not be written; try again or choose another format.');
  await fsp.writeFile(output, bytes);
  return { outputPath: output };
}

/** Write the sharp pipeline's pixels as a HEIC (HEVC) file. */
async function writeHeic(pipeline, output, quality) {
  const enc = extras.heicEncoder();
  if (!enc) throw new Error('HEIC output needs the HEIC encoder, which this build does not include.');
  const q = Math.max(1, Math.min(100, Math.round(Number(quality) || 90)));
  const tmp = tempFile('png');
  try {
    await pipeline.png({ compressionLevel: 6 }).toFile(tmp);
    if (enc.kind === 'heif-enc') {
      await runProcess(enc.bin, ['-q', String(q), tmp, '-o', output]);
    } else {
      // macOS: ImageIO writes HEIC through sips, with no extra download.
      await runProcess(enc.bin, ['-s', 'format', 'heic', tmp, '--out', output]);
    }
    if (!fs.existsSync(output) || fs.statSync(output).size < 16) {
      throw new Error('The HEIC copy could not be written; try again or choose another format.');
    }
    return { outputPath: output };
  } catch (err) {
    await fsp.rm(output, { force: true }).catch(() => {});
    if (err && err.message && /HEIC copy could not be written|HEIC encoder/i.test(err.message)) throw err;
    throw new Error('The HEIC copy could not be written; try again or choose another format.');
  } finally {
    await fsp.rm(tmp, { force: true }).catch(() => {});
  }
}

/**
 * SVG to PNG with resvg. Returns true when resvg wrote the file; false means
 * the caller should fall back to sharp (missing engine, or resvg declined).
 */
async function writeSvgPngWithResvg(input, output) {
  const bin = extras.binPath('resvg');
  if (!bin) return false;
  try {
    await runProcess(bin, [input, output]);
    if (fs.existsSync(output) && fs.statSync(output).size > 8) return true;
  } catch {
    /* fall back to sharp */
  }
  await fsp.rm(output, { force: true }).catch(() => {});
  return false;
}

/** True when resvg is bundled in this build. */
function hasResvg() {
  return Boolean(extras.binPath('resvg'));
}

/**
 * Decode a HEIC/HEIF photo to a PNG file sharp can read.
 *
 * The bundled libvips reads the container but carries no HEVC decoder, so the
 * pixels come from one of three places, in order: the bundled heif-dec helper
 * (Windows), macOS's own sips, or the bundled pure-JavaScript libheif decoder.
 */
async function decodeHeicToPng(input, output) {
  // 1. A bundled helper beside the other engines, when this build has one.
  const dir = extras.rootDir();
  const helper = path.join(dir, process.platform === 'win32' ? 'heif-dec.exe' : 'heif-dec');
  if (fs.existsSync(helper)) {
    try {
      await runProcess(helper, [input, output]);
      if (fs.existsSync(output) && fs.statSync(output).size > 8) return output;
    } catch {
      /* fall through to the other decoders */
    }
    await fsp.rm(output, { force: true }).catch(() => {});
  }
  // 2. macOS ships a HEIC decoder in ImageIO, reachable through sips.
  if (process.platform === 'darwin' && fs.existsSync('/usr/bin/sips')) {
    try {
      await runProcess('/usr/bin/sips', ['-s', 'format', 'png', input, '--out', output]);
      if (fs.existsSync(output) && fs.statSync(output).size > 8) return output;
    } catch {
      /* fall through */
    }
    await fsp.rm(output, { force: true }).catch(() => {});
  }
  // 3. The bundled WebAssembly-free libheif decoder: no system codec needed.
  let libheif;
  try {
    libheif = require('libheif-js');
  } catch {
    throw new Error('HEIC photos cannot be read here because the HEIC decoder is not included in this build.');
  }
  let images;
  try {
    const buf = await fsp.readFile(input);
    images = new libheif.HeifDecoder().decode(buf);
  } catch {
    images = null;
  }
  if (!Array.isArray(images) || !images.length) {
    throw new Error('The HEIC photo could not be read; it may be damaged or use a codec that is not supported.');
  }
  const img = images[0];
  const width = img.get_width();
  const height = img.get_height();
  if (!width || !height) throw new Error('The HEIC photo could not be read; it may be damaged or have no picture in it.');
  const pixels = { data: new Uint8Array(width * height * 4), width, height };
  await new Promise((resolve) => img.display(pixels, resolve));
  if (!pixels.data || !pixels.data.some((b) => b !== 0)) {
    throw new Error('The HEIC photo could not be read; it may be damaged or use a codec that is not supported.');
  }
  const sharp = require('sharp');
  await sharp(Buffer.from(pixels.data.buffer), { raw: { width, height, channels: 4 } }).png({ compressionLevel: 6 }).toFile(output);
  return output;
}

/**
 * Shrink a PNG without changing a single pixel, using oxipng.
 * @returns {Promise<{ok: boolean, reason: string}>}
 */
async function shrinkPng(file) {
  const bin = extras.binPath('oxipng');
  if (!bin) return { ok: false, reason: 'Lossless PNG shrinking needs the oxipng engine, which this build does not include.' };
  try {
    await runProcess(bin, ['-o', '2', '--strip', 'safe', file]);
    return { ok: true, reason: '' };
  } catch {
    return { ok: false, reason: 'The PNG could not be shrunk further, so it was kept as it is.' };
  }
}

/** True when oxipng is bundled in this build. */
function hasOxipng() {
  return Boolean(extras.binPath('oxipng'));
}

module.exports = { writeJxl, writeHeic, writeSvgPngWithResvg, decodeHeicToPng, shrinkPng, hasResvg, hasOxipng };
