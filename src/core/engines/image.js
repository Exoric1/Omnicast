'use strict';

const fsp = require('fs/promises');
const { tempFile } = require('../util');
const imagesExtra = require('../images-extra');

/**
 * Images, handled by sharp (libvips) because it is dramatically faster and
 * higher quality than routing everything through ffmpeg.
 *
 * Two conversions here are hand-rolled:
 *   - ICO output: sharp has no ICO writer, but an ICO is just a small header
 *     followed by PNG payloads, so we build it directly and get crisp
 *     multi-resolution icons.
 *   - SVG output: requires tracing, delegated to potrace when available.
 */

function sharpLib() {
  // Resolved lazily so a missing native module surfaces as a friendly error.
  return require('sharp');
}

function qualityOf(opts, fallback) {
  const q = Number(opts?.quality);
  return Number.isFinite(q) && q > 0 && q <= 100 ? Math.round(q) : fallback;
}

// ---------------------------------------------------------------------------
// Apple icon (.icns)
// ---------------------------------------------------------------------------

/** Types in an .icns that hold a PNG payload, with the pixel size each is for. */
const ICNS_PNG_TYPES = {
  icp4: 16,
  icp5: 32,
  icp6: 64,
  ic07: 128,
  ic08: 256,
  ic09: 512,
  ic10: 1024,
  ic11: 32,
  ic12: 64,
  ic13: 256,
  ic14: 512,
};

/** The largest PNG payload in a PNG-based .icns file. */
function extractIcnsPng(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8 || buf.toString('latin1', 0, 4) !== 'icns') {
    throw new Error('Not a valid .icns file.');
  }
  const candidates = [];
  let offset = 8;
  while (offset + 8 <= buf.length) {
    const type = buf.toString('latin1', offset, offset + 4);
    const length = buf.readUInt32BE(offset + 4);
    if (length < 8 || offset + length > buf.length) break;
    const data = buf.subarray(offset + 8, offset + length);
    if (ICNS_PNG_TYPES[type] && data.length > 8 && data[0] === 0x89 && data.toString('latin1', 1, 4) === 'PNG') {
      candidates.push({ type, size: ICNS_PNG_TYPES[type], data });
    }
    offset += length;
  }
  if (!candidates.length) {
    throw new Error('This .icns holds no PNG image entries. Only PNG-based Apple icons can be read.');
  }
  candidates.sort((a, b) => b.size - a.size);
  return candidates[0].data;
}

/** Wrap resized PNG entries in an Apple .icns container. */
async function toIcns(input, output, opts, ctx) {
  const sharp = sharpLib();
  const sizes = [16, 32, 64, 128, 256, 512, 1024];
  const typeFor = { 16: 'icp4', 32: 'icp5', 64: 'icp6', 128: 'ic07', 256: 'ic08', 512: 'ic09', 1024: 'ic10' };
  const entries = [];
  for (const size of sizes) {
    const png = await sharp(input, { density: 384, failOn: 'none' })
      .resize(size, size, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .png({ compressionLevel: 9 })
      .toBuffer();
    const header = Buffer.alloc(8);
    header.write(typeFor[size], 0, 'latin1');
    header.writeUInt32BE(8 + png.length, 4);
    entries.push(header, png);
  }
  const body = Buffer.concat(entries);
  const head = Buffer.alloc(8);
  head.write('icns', 0, 'latin1');
  head.writeUInt32BE(8 + body.length, 4);
  await fsp.writeFile(output, Buffer.concat([head, body]));
  return { outputPath: output };
}

/** Read an .icns into a buffer sharp can open (the largest PNG entry). */
async function icnsInput(input) {
  return extractIcnsPng(await fsp.readFile(input));
}

// ---------------------------------------------------------------------------
// main image pipeline
// ---------------------------------------------------------------------------

async function run(input, inFmt, output, outFmt, opts, ctx = {}) {
  // sharp reads the HEIC container but has no HEVC decoder, so the pixels are
  // decoded to a temporary PNG first by the bundled HEIC decoder.
  if (inFmt === 'heic' && typeof input === 'string') {
    const png = tempFile('png');
    await imagesExtra.decodeHeicToPng(input, png);
    input = png;
    inFmt = 'png';
  }
  if (inFmt === 'icns') input = await icnsInput(input);
  if (outFmt === 'ico') return toIco(input, output, opts, ctx);
  if (outFmt === 'icns') return toIcns(input, output, opts, ctx);
  if (outFmt === 'svg') return trace(input, output, opts);

  // SVG to PNG goes through resvg when it is bundled: it draws text and
  // gradients more faithfully than the fallback rasteriser. A resize request
  // stays with sharp, which owns the fit rules.
  if (inFmt === 'svg' && outFmt === 'png' && !(Number(opts?.maxWidth) > 0) && !(Number(opts?.maxHeight) > 0)) {
    if (await imagesExtra.writeSvgPngWithResvg(input, output)) return { outputPath: output };
  }

  const sharp = sharpLib();
  const animated = inFmt === 'gif' || inFmt === 'webp' ? outFmt === 'gif' || outFmt === 'webp' : false;

  const isVector = inFmt === 'svg';
  let pipeline = sharp(input, {
    animated,
    density: isVector ? 384 : 72,
    failOn: 'none',
  }).rotate(); // honour EXIF orientation

  const width = Number(opts?.maxWidth) || undefined;
  const height = Number(opts?.maxHeight) || undefined;
  if (width || height) {
    // The four fits the UI offers, by their sharp names. `contain` pads to the
    // exact box, `cover` fills it and crops, `fill` distorts, `inside` shrinks
    // to fit. The first two stay still on a smaller picture; `fill` and
    // `cover` mean the box the user asked for, so they may enlarge.
    const fit = { inside: 'inside', contain: 'contain', cover: 'cover', stretch: 'fill', outside: 'outside' }[
      opts?.resizeFit || 'inside'
    ] || 'inside';
    pipeline = pipeline.resize({
      width,
      height,
      fit,
      background: opts?.background || { r: 0, g: 0, b: 0, alpha: 0 },
      withoutEnlargement: fit === 'inside' || fit === 'contain' || fit === 'outside',
    });
  }

  // sharp drops EXIF, GPS and the rest unless it is asked to keep them. The
  // keepExif setting asks for that on purpose; otherwise the old behaviour of
  // stripping camera data stays.
  if (opts?.keepMetadata === true) {
    try {
      pipeline = pipeline.withMetadata();
    } catch {
      /* some output formats cannot carry EXIF; the picture itself still writes */
    }
  }

  const q = qualityOf(opts, 90);

  // HEIC and JPEG XL are written from the same processed pixels as the sharp
  // formats, through their own bundled encoders.
  if (outFmt === 'jxl') return imagesExtra.writeJxl(pipeline, output, q);
  if (outFmt === 'heic') return imagesExtra.writeHeic(pipeline, output, q);

  switch (outFmt) {
    case 'png':
      pipeline = pipeline.png({ compressionLevel: 9, palette: Boolean(opts?.palette) });
      break;
    case 'jpg':
      pipeline = pipeline.flatten({ background: opts?.background || '#ffffff' }).jpeg({ quality: q, mozjpeg: true });
      break;
    case 'webp':
      pipeline = pipeline.webp({ quality: q });
      break;
    case 'avif':
      pipeline = pipeline.avif({ quality: q });
      break;
    case 'gif':
      pipeline = pipeline.gif();
      break;
    case 'tiff':
      pipeline = pipeline.tiff({ quality: q, compression: 'lzw' });
      break;
    default:
      throw new Error(`sharp cannot write .${outFmt}`);
  }

  await pipeline.toFile(output);
  return { outputPath: output };
}

/**
 * Build a multi-resolution .ico from any image. Windows picks the best size for
 * the context, so we embed the usual suspects.
 */
async function toIco(input, output, opts, ctx) {
  const sharp = sharpLib();
  const sizes = Array.isArray(opts?.icoSizes) && opts.icoSizes.length
    ? opts.icoSizes
    : [16, 24, 32, 48, 64, 128, 256];

  const source = sharp(input, { density: 384, failOn: 'none' });
  const meta = await source.metadata();
  const base = Math.min(meta.width || 256, meta.height || 256);

  const frames = [];
  for (const size of sizes) {
    // Never upscale beyond the source's smaller dimension (except tiny sources).
    const use = Math.min(size, Math.max(base, 16));
    const buf = await sharp(input, { density: 384, failOn: 'none' })
      .resize(use, use, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .png({ compressionLevel: 9 })
      .toBuffer();
    frames.push({ size: use, buf });
  }

  // Deduplicate identical sizes, keeping the largest of each.
  const bySize = new Map();
  for (const f of frames) bySize.set(f.size, f);
  const unique = [...bySize.values()].sort((a, b) => a.size - b.size);

  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(unique.length, 4);

  const dir = Buffer.alloc(16 * unique.length);
  let offset = header.length + dir.length;

  unique.forEach((frame, i) => {
    const p = i * 16;
    dir.writeUInt8(frame.size >= 256 ? 0 : frame.size, p + 0);
    dir.writeUInt8(frame.size >= 256 ? 0 : frame.size, p + 1);
    dir.writeUInt8(0, p + 2); // palette count
    dir.writeUInt8(0, p + 3); // reserved
    dir.writeUInt16LE(1, p + 4); // colour planes
    dir.writeUInt16LE(32, p + 6); // bits per pixel
    dir.writeUInt32LE(frame.buf.length, p + 8);
    dir.writeUInt32LE(offset, p + 12);
    offset += frame.buf.length;
  });

  await fsp.writeFile(output, Buffer.concat([header, dir, ...unique.map((f) => f.buf)]));
  return { outputPath: output };
}

/** Bitmap -> SVG vector trace. */
async function trace(input, output, opts) {
  let potrace;
  try {
    potrace = require('potrace');
  } catch {
    const err = new Error('SVG tracing is unavailable in this build (potrace not installed).');
    err.code = 'NO_TRACER';
    throw err;
  }

  // potrace's own image loaders are limited, so hand it a plain BMP produced by
  // sharp. That makes tracing work from every raster format we accept.
  let source = input;
  try {
    const sharp = sharpLib();
    source = tempFile('bmp');
    await sharp(input, { density: 300, failOn: 'none' }).flatten({ background: '#ffffff' }).toFile(source);
  } catch {
    source = input;
  }

  const svg = await new Promise((resolve, reject) => {
    potrace.trace(
      source,
      {
        threshold: Number(opts?.threshold) || 180,
        color: opts?.color || '#000000',
        background: opts?.background || 'transparent',
        turdSize: 2,
        optCurve: true,
      },
      (err, out) => (err ? reject(err) : resolve(out))
    );
  });

  await fsp.writeFile(output, svg, 'utf8');
  return { outputPath: output };
}

module.exports = { run, toIco, trace };
