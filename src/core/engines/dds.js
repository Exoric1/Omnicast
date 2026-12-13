'use strict';

const fsp = require('fs/promises');

/**
 * DirectDraw Surface (.dds) reader.
 *
 * Flight simulators keep every livery, texture and icon in DDS, and nothing else
 * bundled here can open one: libvips has no DDS loader and the bundled ffmpeg
 * has no DDS decoder. The formats a simulator really uses are DXT1, DXT3 and
 * DXT5 (BC1/BC2/BC3) plus plain uncompressed 32-bit surfaces, so those are
 * decoded here in plain JavaScript. A DDS comes out as a real image — PNG by
 * default — which is what a livery painter or a screenshot wants.
 *
 * Only the top mip level and the first face of a cube map are read: those are
 * what a picture of the texture means.
 */

const DXT1 = 0x31545844; // 'DXT1'
const DXT3 = 0x33545844;
const DXT5 = 0x35545844;
const DDPF_FOURCC = 0x4;
const DDPF_RGB = 0x40;
const DDPF_LUMINANCE = 0x20000;

const HEADER = 128;

function readHeader(buf) {
  if (buf.length < HEADER || buf.toString('latin1', 0, 4) !== 'DDS ') {
    const err = new Error('This file does not have a DirectDraw Surface header.');
    err.code = 'NOT_DDS';
    throw err;
  }
  return {
    height: buf.readUInt32LE(12),
    width: buf.readUInt32LE(16),
    depth: buf.readUInt32LE(24),
    mipmaps: Math.max(1, buf.readUInt32LE(28) || 1),
    pfFlags: buf.readUInt32LE(80),
    fourCC: buf.readUInt32LE(84),
    bitCount: buf.readUInt32LE(88),
    rMask: buf.readUInt32LE(92),
    gMask: buf.readUInt32LE(96),
    bMask: buf.readUInt32LE(100),
    aMask: buf.readUInt32LE(104),
  };
}

/** One 4x4 block of DXT1 colour: two RGB565 colours and 2-bit indices. */
function dxt1Block(src, out, outWidth, x, y, width, height) {
  const c0 = src.readUInt16LE(0);
  const c1 = src.readUInt16LE(2);
  const bits = src.readUInt32LE(4);

  const colours = [rgb565(c0), rgb565(c1), [0, 0, 0, 255], [0, 0, 0, 255]];
  if (c0 > c1) {
    colours[2] = mix(colours[0], colours[1], 1, 2);
    colours[3] = mix(colours[0], colours[1], 2, 1);
  } else {
    // The transparent mode: colour 3 is see-through black.
    colours[2] = mix(colours[0], colours[1], 1, 1);
    colours[3] = [0, 0, 0, 0];
  }

  for (let py = 0; py < 4; py += 1) {
    for (let px = 0; px < 4; px += 1) {
      const dx = x + px;
      const dy = y + py;
      if (dx >= width || dy >= height) continue;
      const code = (bits >> (2 * (4 * py + px))) & 0x3;
      const c = colours[code];
      const o = (dy * outWidth + dx) * 4;
      out[o] = c[0];
      out[o + 1] = c[1];
      out[o + 2] = c[2];
      out[o + 3] = c[3];
    }
  }
}

/** DXT3/DXT5 share the colour half; they differ only in the alpha block. */
function dxtColourBlock(src, out, outWidth, x, y, width, height, offset) {
  dxt1Block(src.subarray(offset), out, outWidth, x, y, width, height);
}

function dxt3Block(src, out, outWidth, x, y, width, height) {
  // 8 bytes of 4-bit alpha, then the DXT1 colour block.
  for (let py = 0; py < 4; py += 1) {
    for (let px = 0; px < 4; px += 1) {
      const dx = x + px;
      const dy = y + py;
      if (dx >= width || dy >= height) continue;
      const byte = src[py * 2 + Math.floor(px / 2)];
      const nibble = px % 2 === 0 ? byte & 0x0f : (byte >> 4) & 0x0f;
      const o = (dy * outWidth + dx) * 4;
      out[o + 3] = nibble * 17;
    }
  }
  dxtColourBlock(src, out, outWidth, x, y, width, height, 8);
}

function dxt5Block(src, out, outWidth, x, y, width, height) {
  // Two reference alphas, then 16 3-bit indices packed into 6 bytes.
  const a0 = src[0];
  const a1 = src[1];
  const table = [a0, a1];
  if (a0 > a1) {
    for (let i = 1; i <= 6; i += 1) table.push(Math.round(((7 - i) * a0 + i * a1) / 7));
  } else {
    for (let i = 1; i <= 4; i += 1) table.push(Math.round(((5 - i) * a0 + i * a1) / 5));
    table.push(0, 255);
  }

  let indexBits = 0n;
  for (let i = 0; i < 6; i += 1) indexBits |= BigInt(src[2 + i]) << BigInt(8 * i);

  for (let py = 0; py < 4; py += 1) {
    for (let px = 0; px < 4; px += 1) {
      const dx = x + px;
      const dy = y + py;
      if (dx >= width || dy >= height) continue;
      const code = Number((indexBits >> BigInt(3 * (4 * py + px))) & 0x7n);
      const o = (dy * outWidth + dx) * 4;
      out[o + 3] = table[code] ?? 255;
    }
  }
  dxtColourBlock(src, out, outWidth, x, y, width, height, 8);
}

function rgb565(v) {
  const r = ((v >> 11) & 0x1f) * 255 / 31;
  const g = ((v >> 5) & 0x3f) * 255 / 63;
  const b = (v & 0x1f) * 255 / 31;
  return [Math.round(r), Math.round(g), Math.round(b), 255];
}

function mix(a, b, wa, wb) {
  return [
    Math.round((a[0] * wa + b[0] * wb) / (wa + wb)),
    Math.round((a[1] * wa + b[1] * wb) / (wa + wb)),
    Math.round((a[2] * wa + b[2] * wb) / (wa + wb)),
    255,
  ];
}

/** Pull the red/green/blue/alpha channel out of a masked 32-bit pixel. */
function maskedChannel(value, mask) {
  if (!mask) return 0;
  let shift = 0;
  while (((mask >> shift) & 1) === 0) shift += 1;
  const max = mask >>> shift;
  const raw = (value & mask) >>> shift;
  return Math.round((raw / max) * 255);
}

/**
 * Decode a DDS into straight RGBA.
 * @returns {{width: number, height: number, data: Buffer}}
 */
function decodeDds(buf) {
  const h = readHeader(buf);
  const { width, height } = h;
  if (!width || !height) throw new Error('This DirectDraw Surface has no size in its header.');
  if (width * height > 64 * 1024 * 1024) throw new Error('This DirectDraw Surface is too large to decode.');

  const out = Buffer.alloc(width * height * 4, 255);
  const body = buf.subarray(HEADER);

  if (h.pfFlags & DDPF_FOURCC) {
    const blockBytes = h.fourCC === DXT1 ? 8 : 16;
    const bx = Math.ceil(width / 4);
    const by = Math.ceil(height / 4);
    const needed = bx * by * blockBytes;
    if (body.length < needed) throw new Error('This DirectDraw Surface is cut short: its block data is missing.');
    if (h.fourCC !== DXT1 && h.fourCC !== DXT3 && h.fourCC !== DXT5) {
      const err = new Error(
        'This DirectDraw Surface uses a compression that is not supported (only DXT1, DXT3, DXT5 and uncompressed textures are read).'
      );
      err.code = 'UNSUPPORTED_DDS';
      throw err;
    }
    for (let y = 0; y < height; y += 4) {
      for (let x = 0; x < width; x += 4) {
        const block = (y / 4) * bx + x / 4;
        const src = body.subarray(block * blockBytes, block * blockBytes + blockBytes);
        if (h.fourCC === DXT1) dxt1Block(src, out, width, x, y, width, height);
        else if (h.fourCC === DXT3) dxt3Block(src, out, width, x, y, width, height);
        else dxt5Block(src, out, width, x, y, width, height);
      }
    }
    return { width, height, data: out };
  }

  if (h.pfFlags & (DDPF_RGB | DDPF_LUMINANCE)) {
    if (h.bitCount !== 32 && h.bitCount !== 24) {
      throw new Error(`This DirectDraw Surface uses ${h.bitCount}-bit pixels, which are not read here.`);
    }
    const step = h.bitCount / 8;
    if (body.length < width * height * step) throw new Error('This DirectDraw Surface is cut short.');
    const rMask = h.rMask || 0x00ff0000;
    const gMask = h.gMask || 0x0000ff00;
    const bMask = h.bMask || 0x000000ff;
    const aMask = h.aMask || 0;
    for (let i = 0; i < width * height; i += 1) {
      const at = i * step;
      const value =
        step === 4
          ? body.readUInt32LE(at)
          : body[at] | (body[at + 1] << 8) | (body[at + 2] << 16);
      const o = i * 4;
      out[o] = maskedChannel(value, rMask);
      out[o + 1] = maskedChannel(value, gMask);
      out[o + 2] = maskedChannel(value, bMask);
      out[o + 3] = aMask ? maskedChannel(value, aMask) : 255;
    }
    return { width, height, data: out };
  }

  throw new Error('This DirectDraw Surface has no pixel format that can be read here.');
}

/** Read the size of a DDS without decoding it (used by the inspector). */
async function ddsInfo(filePath) {
  const handle = await fsp.open(filePath, 'r');
  try {
    const head = Buffer.alloc(HEADER);
    const { bytesRead } = await handle.read(head, 0, HEADER, 0);
    if (bytesRead < HEADER) return null;
    const h = readHeader(head);
    return { width: h.width, height: h.height, mipmaps: h.mipmaps, compressed: Boolean(h.pfFlags & DDPF_FOURCC) };
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

/** DDS -> any image the rasteriser can write, honouring the resize options. */
async function run(input, inFmt, output, outFmt, opts = {}) {
  const sharp = require('sharp');
  const decoded = decodeDds(await fsp.readFile(input));

  let pipeline = sharp(decoded.data, {
    raw: { width: decoded.width, height: decoded.height, channels: 4 },
  });

  const width = Number(opts.maxWidth) || undefined;
  const height = Number(opts.maxHeight) || undefined;
  if (width || height) {
    const fit = { inside: 'inside', contain: 'contain', cover: 'cover', stretch: 'fill', outside: 'outside' }[
      opts.resizeFit || 'inside'
    ] || 'inside';
    pipeline = pipeline.resize({
      width,
      height,
      fit,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
      withoutEnlargement: fit === 'inside' || fit === 'contain' || fit === 'outside',
    });
  }

  const quality = Number(opts.quality) > 0 ? Math.min(100, Math.round(Number(opts.quality))) : 90;
  switch (outFmt) {
    case 'png':
      pipeline = pipeline.png({ compressionLevel: 9 });
      break;
    case 'jpg':
      pipeline = pipeline.flatten({ background: '#000000' }).jpeg({ quality, mozjpeg: true });
      break;
    case 'webp':
      pipeline = pipeline.webp({ quality });
      break;
    case 'tiff':
      pipeline = pipeline.tiff({ quality, compression: 'lzw' });
      break;
    default:
      throw new Error(`A DirectDraw Surface cannot be written as .${outFmt} here.`);
  }

  await pipeline.toFile(output);
  return { outputPath: output };
}

module.exports = { run, decodeDds, ddsInfo, readHeader };
