'use strict';

const fsp = require('fs/promises');
const { writeTextEncoded, tempFile } = require('../util');

/**
 * OCR engine: pictures -> plain text through the bundled Tesseract engine.
 *
 * It is the first step of the picture -> text routes. Pictures sharp cannot
 * open (EXR, HDR and the like) are normalised to PNG through FFmpeg first.
 */
async function run(input, inFmt, output, outFmt, opts, ctx = {}) {
  if (outFmt !== 'txt') {
    throw new Error('The OCR engine writes plain text (.txt).');
  }
  const { ocrFile } = require('../ocr');
  let source = input;
  let format = inFmt;
  let tempPng = null;
  if (inFmt !== 'pdf' && !['png', 'jpg', 'webp', 'avif', 'gif', 'bmp', 'tiff', 'svg'].includes(inFmt)) {
    tempPng = tempFile('png');
    await require('./ffmpeg').run(input, inFmt, tempPng, 'png', {}, ctx);
    source = tempPng;
    format = 'png';
  }
  try {
    const res = await ocrFile(source, {
      format,
      signal: ctx && ctx.signal,
      onProgress: (p, note) => ctx && ctx.onProgress && ctx.onProgress(p, note),
    });
    await writeTextEncoded(output, `${res.text}\n`, opts || {});
    return { outputPath: output };
  } finally {
    if (tempPng) await fsp.rm(tempPng, { force: true }).catch(() => {});
  }
}

module.exports = { run };
