'use strict';

const fsp = require('fs/promises');
const F = require('../formats');
const { tempFile } = require('../util');

const ffmpeg = require('./ffmpeg');
const image = require('./image');
const pdf = require('./pdf');
const office = require('./office');
const kindle = require('./kindle');
const data = require('./data');
const text = require('./text');
const archive = require('./archive');
const sim = require('./sim');
const dds = require('./dds');
const ocr = require('./ocr');

/**
 * The engine registry.
 *
 * Every engine exposes the same shape:
 *   (inputPath, inputFormat, outputPath, outputFormat, options, context)
 *     -> { outputPath, outputs? }
 *
 * A couple of engines need a small adapter because their natural input set is
 * narrower than the graph promises; those live here rather than leaking the
 * limitation into the planner.
 */

const REGISTRY = {
  ffmpeg: ffmpeg.run,
  sharp: image.run,
  trace: image.run,
  img2ico: icoAdapter,
  img2pdf: pdf.img2pdf,
  html2pdf: pdf.html2pdf,
  pdftext: pdf.pdftext,
  pdfimage: pdf.pdfimage,
  ocr: ocr.run,
  cbz2pdf: pdf.cbzToPdf,

  docxread: office.docxread,
  docxwrite: office.docxwrite,
  pptxread: office.pptxread,
  sheetread: office.sheetread,
  sheetwrite: office.sheetwrite,
  epubread: office.epubread,
  epubwrite: office.epubwrite,
  rtfread: office.rtfread,
  rtfwrite: office.rtfwrite,
  odfread: office.odfread,
  odfwrite: office.odfwrite,
  kindleread: kindle.kindleRead,

  data: data.run,
  text: text.run,
  subtitle: text.subtitleRun,
  sim: sim.run,
  ddsread: dds.run,

  mappackread: archive.mappackRead,
  mappackwrite: archive.mappackWrite,
};

/** Renderable-to-ICO adapter: normalise unusual rasters through ffmpeg first. */
async function icoAdapter(input, inFmt, output, outFmt, opts, ctx) {
  if (F.SHARP_IN.has(inFmt) || inFmt === 'svg') {
    return image.run(input, inFmt, output, outFmt, opts, ctx);
  }
  const png = tempFile('png');
  await ffmpeg.run(input, inFmt, png, 'png', opts, ctx);
  return image.run(png, 'png', output, 'ico', opts, ctx);
}

/** Copy without conversion (same format in and out). */
async function copyFile(input, output) {
  await fsp.copyFile(input, output);
  return { outputPath: output };
}

/** Friendly names + descriptions, used by the UI's engine list. */
const ENGINE_INFO = {
  ffmpeg: { label: 'FFmpeg', blurb: 'Audio, video, frames and raster images' },
  sharp: { label: 'libvips (sharp)', blurb: 'Image transcoding and resizing' },
  trace: { label: 'Potrace', blurb: 'Bitmap to SVG vector tracing' },
  img2ico: { label: 'Icon builder', blurb: 'Multi-resolution .ico assembly' },
  img2pdf: { label: 'PDF composer', blurb: 'Images into paginated PDFs' },
  html2pdf: { label: 'Chromium print engine', blurb: 'Markup and data to typeset PDF' },
  pdftext: { label: 'PDF reader', blurb: 'Extract text, HTML or Markdown from PDF' },
  pdfimage: { label: 'PDF rasteriser', blurb: 'Render PDF pages to images' },
  ocr: { label: 'OCR (Tesseract)', blurb: 'Read text from pictures and scans offline' },
  cbz2pdf: { label: 'Comic book composer', blurb: 'Lay .cbz pages out as a PDF' },
  docxread: { label: 'Mammoth', blurb: 'Read Word documents' },
  docxwrite: { label: 'docx', blurb: 'Write Word documents' },
  pptxread: { label: 'PowerPoint reader', blurb: 'Read slides, text, tables and pictures from .pptx' },
  sheetread: { label: 'ExcelJS', blurb: 'Read spreadsheets' },
  sheetwrite: { label: 'ExcelJS', blurb: 'Write spreadsheets' },
  epubread: { label: 'EPUB reader', blurb: 'Unpack EPUB spine' },
  epubwrite: { label: 'EPUB writer', blurb: 'Build valid EPUB 3 archives' },
  rtfread: { label: 'RTF reader', blurb: 'Parse Rich Text control words' },
  rtfwrite: { label: 'RTF writer', blurb: 'Emit Rich Text' },
  odfread: { label: 'OpenDocument reader', blurb: 'Read .odt text, .ods sheets and .odp slides' },
  odfwrite: { label: 'OpenDocument writer', blurb: 'Build .odt and .ods packages' },
  kindleread: { label: 'Kindle reader', blurb: 'Read MOBI, AZW and AZW3 (KF8) books' },
  data: { label: 'Structured data', blurb: 'JSON, JSONL, CSV, YAML, XML, TOML, INI' },
  text: { label: 'Markup', blurb: 'Markdown, HTML and plain text' },
  subtitle: { label: 'Subtitles', blurb: 'SubRip, WebVTT, ASS/SSA, SBV, LRC, SAMI and MicroDVD' },
  sim: { label: 'Flight simulator files', blurb: 'Flight plans, saved flights, aircraft.cfg and localisation packs' },
  ddsread: { label: 'Texture reader', blurb: 'DDS liveries and textures to PNG, JPEG, WebP or TIFF' },
  mappackread: { label: 'Map pack reader', blurb: 'Index a pack, and unpack its contents' },
  mappackwrite: { label: 'Map pack writer', blurb: 'Bundle a file into a .mappack' },
  exiftool: { label: 'ExifTool', blurb: 'Read, edit and strip photo, video and PDF metadata' },
  qpdf: { label: 'qpdf', blurb: 'Check, repair, unlock and linearize PDFs' },
  pdfcpu: { label: 'pdfcpu', blurb: 'PDF watermarks, stamps, passwords, bookmarks, merge and split' },
  typst: { label: 'Typst', blurb: 'Typeset text and Markdown into styled PDFs' },
  heif: { label: 'libheif', blurb: 'Read and write HEIC/HEIF photos' },
  oxipng: { label: 'oxipng', blurb: 'Lossless PNG shrinking' },
  resvg: { label: 'resvg', blurb: 'SVG to PNG rendering' },
  rubberband: { label: 'Rubber Band', blurb: 'Pitch and tempo changes in the audio studio' },
  jxl: { label: 'JPEG XL (libjxl)', blurb: 'Write .jxl images through WebAssembly' },
  sevenzip: { label: '7-Zip', blurb: 'Create and open ZIP and 7z archives' },
};

function get(engineId) {
  const fn = REGISTRY[engineId];
  if (!fn) throw new Error(`Unknown engine: ${engineId}`);
  return fn;
}

function has(engineId) {
  return Boolean(REGISTRY[engineId]);
}

module.exports = { REGISTRY, ENGINE_INFO, get, has, copyFile };
