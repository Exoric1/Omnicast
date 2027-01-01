'use strict';

/**
 * The extra engine tools: ExifTool, qpdf, pdfcpu and Typst.
 *
 * Every handler here is thin: the work lives in core modules, and the plain
 * errors they throw are turned into the usual one-sentence answer by the
 * shared `quick` wrapper in main/index.js.
 */

const exif = require('../core/exif');
const pdf = require('../core/pdf-tools');
const typst = require('../core/typst');

function registerIpc({ handle, quick }) {
  // --- ExifTool: view, edit and strip metadata ----------------------------
  handle('x:metaRead', quick((p) => exif.readMetadata(p && p.path)));
  handle('x:metaSave', quick((p) => exif.saveMetadata(p || {})));
  handle('x:metaStrip', quick((p) => exif.stripMetadata(p || {})));

  // --- qpdf: repair, check, unlock and linearize ---------------------------
  handle('x:pdfCheck', quick((p) => pdf.qpdfCheck(p && p.path)));
  handle('x:pdfRepair', quick((p) => pdf.qpdfRepair(p || {})));
  handle('x:pdfUnlock', quick((p) => pdf.qpdfDecrypt(p || {})));
  handle('x:pdfLinearize', quick((p) => pdf.qpdfLinearize(p || {})));

  // --- pdfcpu: watermark, stamp, passwords, bookmarks, merge, split --------
  handle('x:pdfMark', quick((p) => pdf.pdfcpuWatermark(p || {})));
  handle('x:pdfLock', quick((p) => pdf.pdfcpuEncrypt(p || {})));
  handle('x:pdfUnlockPdfcpu', quick((p) => pdf.pdfcpuDecrypt(p || {})));
  handle('x:pdfBookmarks', quick((p) => pdf.pdfcpuBookmarks(p || {})));
  handle('x:pdfMerge', quick((p) => pdf.pdfcpuMerge(p || {})));
  handle('x:pdfSplit', quick((p) => pdf.pdfcpuSplit(p || {})));

  // --- Typst: text or Markdown to a clean PDF ------------------------------
  handle('x:textToPdf', quick((p) => typst.textToPdf(p || {})));
}

module.exports = { registerIpc };
