'use strict';

const fsp = require('fs/promises');
const path = require('path');
const { pathToFileURL } = require('url');
const { writeText } = require('../util');
const { unpacked } = require('../bins');

/**
 * PDF, four ways:
 *   img2pdf   images        -> a paginated PDF
 *   html2pdf  html/markup   -> a PDF (through Chromium when we're in the app)
 *   pdfimage  pdf           -> one raster file per page
 *   pdftext   pdf           -> txt / html / md
 *
 * The HTML path is the interesting one: inside Electron we hand the markup to a
 * hidden window and let Chromium's real print engine typeset it, which is the
 * difference between "a text dump" and "a document that looks right".
 */

// pdfjs is ESM-only; load it once, lazily, through a file URL so it also works
// from inside a packaged app.asar.
let pdfjsPromise = null;
function getPdfjs() {
  if (!pdfjsPromise) {
    const entry = unpacked(require.resolve('pdfjs-dist/legacy/build/pdf.mjs'));
    pdfjsPromise = import(pathToFileURL(entry).href);
  }
  return pdfjsPromise;
}

function assetDirs() {
  // In a packaged app these directories live beside the archive, not inside it.
  const root = unpacked(path.dirname(require.resolve('pdfjs-dist/package.json')));
  // These must be URL-style paths with a trailing slash, even on Windows.
  return {
    cMapUrl: `${pathToFileURL(path.join(root, 'cmaps')).href}/`,
    standardFontDataUrl: `${pathToFileURL(path.join(root, 'standard_fonts')).href}/`,
  };
}

/**
 * Open a PDF and hand back both the document and a disposer. pdf.js keeps its
 * worker alive behind the loading task, so that is what has to be torn down.
 */
async function openPdf(filePath) {
  const pdfjs = await getPdfjs();
  const data = new Uint8Array(await fsp.readFile(filePath));
  const { cMapUrl, standardFontDataUrl } = assetDirs();

  const task = pdfjs.getDocument({
    data,
    cMapUrl,
    cMapPacked: true,
    standardFontDataUrl,
    useSystemFonts: true,
    isEvalSupported: false,
    disableFontFace: true,
  });

  const doc = await task.promise;
  const dispose = async () => {
    try {
      await task.destroy();
    } catch {
      /* already gone */
    }
  };
  return { doc, dispose };
}

// ---------------------------------------------------------------------------
// images -> pdf
// ---------------------------------------------------------------------------

const PAGE_SIZES = {
  a4: [595.28, 841.89],
  a3: [841.89, 1190.55],
  letter: [612, 792],
  legal: [612, 1008],
};

async function img2pdf(input, inFmt, output, outFmt, opts, ctx) {
  const { PDFDocument } = require('pdf-lib');
  const sharp = require('sharp');
  const pdf = await PDFDocument.create();

  const pageSize = String(opts?.pageSize || 'fit').toLowerCase();
  const margin = Number(opts?.margin ?? 24);

  // pdf-lib only embeds PNG and JPEG directly; anything else goes through sharp.
  // The PDF compression setting decides how hard pictures are re-encoded; on
  // "high" a JPEG stays untouched and other pictures stay lossless PNG.
  let embedBuffer = await fsp.readFile(input);
  let kind = inFmt === 'jpg' ? 'jpg' : inFmt === 'png' ? 'png' : null;
  const compression = ['high', 'balanced', 'small'].includes(opts?.pdfCompression) ? opts.pdfCompression : 'high';

  if (kind && compression !== 'high') {
    const jpegQuality = compression === 'small' ? 60 : 80;
    embedBuffer = await sharp(input, { density: 384, failOn: 'none' })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: jpegQuality, mozjpeg: true })
      .toBuffer();
    kind = 'jpg';
  } else if (!kind) {
    embedBuffer = await sharp(input, { density: 384, failOn: 'none' })
      .flatten({ background: '#ffffff' })
      .png({ compressionLevel: 9 })
      .toBuffer();
    kind = 'png';
  }

  const img = kind === 'jpg' ? await pdf.embedJpg(embedBuffer) : await pdf.embedPng(embedBuffer);
  const iw = img.width;
  const ih = img.height;

  let pw;
  let ph;
  if (PAGE_SIZES[pageSize]) {
    [pw, ph] = PAGE_SIZES[pageSize];
  } else if (pageSize === 'image') {
    pw = iw;
    ph = ih;
  } else {
    pw = iw + margin * 2;
    ph = ih + margin * 2;
  }

  const page = pdf.addPage([pw, ph]);
  const maxW = pw - margin * 2;
  const maxH = ph - margin * 2;
  const scale = Math.min(maxW / iw, maxH / ih, pageSize === 'image' ? Infinity : 1e9);
  const w = Math.min(iw * scale, maxW);
  const h = Math.min(ih * scale, maxH);

  page.drawImage(img, {
    x: (pw - w) / 2,
    y: (ph - h) / 2,
    width: w,
    height: h,
  });

  await fsp.writeFile(output, await pdf.save({ useObjectStreams: true }));
  return { outputPath: output };
}

// ---------------------------------------------------------------------------
// markup / data -> pdf
// ---------------------------------------------------------------------------

async function html2pdf(input, inFmt, output, outFmt, opts, ctx) {
  const html = await toHtmlDocument(input, inFmt, opts);

  // Preferred path: Chromium's print engine, available inside the app.
  if (ctx?.host?.renderHtmlToPdf) {
    try {
      await ctx.host.renderHtmlToPdf(html, output, {
        format: opts?.pageSize && opts.pageSize !== 'fit' ? opts.pageSize : 'A4',
        landscape: Boolean(opts?.landscape),
        margin: Number(opts?.margin ?? 14),
      });
      return { outputPath: output };
    } catch (err) {
      if (!opts?.allowFallback) throw err;
    }
  }

  // Fallback: a plain but correctly paginated text PDF via pdf-lib.
  await textPdf(htmlToText(html), output, opts);
  return { outputPath: output };
}

async function toHtmlDocument(input, inFmt, opts) {
  const raw = await fsp.readFile(input, 'utf8');
  const body = await toHtmlBody(raw, inFmt, opts);
  const title = escapeHtml(path.basename(input, path.extname(input)));
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>${title}</title>
<style>
  :root { color-scheme: light; }
  body { font: 15px/1.6 -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
         color: #111827; margin: 0; padding: 0; }
  h1,h2,h3,h4 { line-height: 1.25; margin: 1.2em 0 .5em; }
  h1 { font-size: 1.9em; border-bottom: 1px solid #e5e7eb; padding-bottom: .3em; }
  code, pre { font-family: "Cascadia Mono", Consolas, "SF Mono", monospace; font-size: .88em; }
  pre { background: #f6f8fa; padding: 12px 14px; border-radius: 8px; overflow: auto;
        white-space: pre-wrap; word-break: break-word; }
  code { background: #f1f3f5; padding: 1px 5px; border-radius: 4px; }
  pre code { background: none; padding: 0; }
  /* Chromium draws a native list bullet as a marker glyph the PDF text layer
     does not carry, so an unordered list loses its markers the moment the page
     is read back. Drawing the bullet ourselves puts it in the text. */
  ul { list-style: none; padding-left: 1.4em; }
  ul > li::before { content: "\\2022\\00a0"; margin-left: -1.1em; }
  table { border-collapse: collapse; width: 100%; margin: 1em 0; font-size: .92em; }
  th, td { border: 1px solid #d0d7de; padding: 6px 10px; text-align: left; vertical-align: top; }
  th { background: #f6f8fa; font-weight: 600; }
  blockquote { border-left: 3px solid #d0d7de; margin: 1em 0; padding: 0 1em; color: #57606a; }
  img, svg { max-width: 100%; }
  hr { border: none; border-top: 1px solid #e5e7eb; margin: 1.6em 0; }
  @page { margin: 14mm; }
</style></head>
<body>${body}</body></html>`;
}

async function toHtmlBody(raw, inFmt, opts) {
  const F = require('../formats');
  if (inFmt === 'html') return raw;
  if (inFmt === 'md') {
    const { marked } = require('marked');
    return marked.parse(raw, { gfm: true, breaks: false });
  }
  if (inFmt === 'svg') return raw;
  if (inFmt === 'txt') return `<pre>${escapeHtml(raw)}</pre>`;
  if (inFmt === 'csv' || inFmt === 'tsv') return csvToTable(raw, inFmt === 'tsv' ? '\t' : ',');
  if (inFmt === 'json') {
    try {
      return `<pre>${escapeHtml(JSON.stringify(JSON.parse(raw), null, 2))}</pre>`;
    } catch {
      return `<pre>${escapeHtml(raw)}</pre>`;
    }
  }
  if (inFmt === 'jsonl') {
    try {
      const rows = raw
        .replace(/\r\n?/g, '\n')
        .split('\n')
        .filter((l) => l.trim() !== '')
        .map((l) => JSON.parse(l));
      const pretty = rows.map((r) => JSON.stringify(r)).join('\n');
      return `<pre>${escapeHtml(pretty)}</pre>`;
    } catch {
      return `<pre>${escapeHtml(raw)}</pre>`;
    }
  }
  if (require('./text').isSubtitle(inFmt)) {
    const { parseSubtitle } = require('./text');
    const cues = parseSubtitle(raw, inFmt);
    return `<div>${cues
      .map(
        (c) =>
          `<p><strong>${escapeHtml(c.time)}</strong><br>${escapeHtml(c.text).replace(/\n/g, '<br>')}</p>`
      )
      .join('\n')}</div>`;
  }
  return `<pre>${escapeHtml(raw)}</pre>`;
}

/** Minimal CSV parser good enough for rendering (quotes + embedded newlines). */
function parseCsv(text, delim) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else quoted = false;
      } else field += ch;
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === delim) {
      row.push(field);
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch !== '\r') {
      field += ch;
    }
  }
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function rowsToTable(rows) {
  if (!rows || !rows.length) return '<p><em>Empty sheet.</em></p>';
  const [head, ...body] = rows;
  return `<table><thead><tr>${head
    .map((c) => `<th>${escapeHtml(cellText(c))}</th>`)
    .join('')}</tr></thead><tbody>${body
    .map((r) => `<tr>${r.map((c) => `<td>${escapeHtml(cellText(c))}</td>`).join('')}</tr>`)
    .join('')}</tbody></table>`;
}

function cellText(c) {
  if (c === null || c === undefined) return '';
  if (c instanceof Date) return c.toISOString().slice(0, 10);
  if (typeof c === 'object') return c.text ?? c.result ?? JSON.stringify(c);
  return String(c);
}

function csvToTable(text, delim) {
  return rowsToTable(parseCsv(text, delim));
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function htmlToText(html) {
  return String(html)
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    // List markers are text a reader can see, so they are put back rather than
    // dropped with the tags; ordered lists are numbered before the pass that
    // turns the remaining list items into bullets.
    .replace(/<ol[^>]*>([\s\S]*?)<\/ol>/gi, (_m, inner) => {
      let n = 0;
      return inner.replace(/<li[^>]*>/gi, () => `\n${(n += 1)}. `);
    })
    .replace(/<li[^>]*>/gi, '\n• ')
    .replace(/<\/(p|div|h[1-6]|li|tr|table|pre|blockquote)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/t[dh]>/gi, '\t')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Last-resort PDF: monospaced-ish text flow using pdf-lib's standard fonts. */
async function textPdf(text, output, opts) {
  const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const size = 11;
  const leading = size * 1.45;
  const margin = 56;

  const [pw, ph] = PAGE_SIZES[String(opts?.pageSize || 'a4').toLowerCase()] || PAGE_SIZES.a4;
  const maxWidth = pw - margin * 2;

  const lines = [];
  for (const rawLine of sanitizeForWinAnsi(text).split('\n')) {
    if (rawLine === '') {
      lines.push('');
      continue;
    }
    let current = '';
    for (const word of rawLine.split(/(\s+)/)) {
      const test = current + word;
      if (font.widthOfTextAtSize(test, size) > maxWidth && current) {
        lines.push(current.trimEnd());
        current = word.trimStart();
      } else {
        current = test;
      }
    }
    lines.push(current.trimEnd());
  }

  let page = pdf.addPage([pw, ph]);
  let y = ph - margin;
  for (let i = 0; i < lines.length; i += 1) {
    if (y < margin) {
      page = pdf.addPage([pw, ph]);
      y = ph - margin;
    }
    const line = lines[i];
    if (line) {
      const isHeading = /^#{1,3}\s/.test(line) && i > 0;
      page.drawText(line, { x: margin, y, size, font: isHeading ? bold : font, color: rgb(0.07, 0.09, 0.13) });
    }
    y -= leading;
  }

  await fsp.writeFile(output, await pdf.save({ useObjectStreams: true }));
  return output;
}

/** pdf-lib standard fonts are WinAnsi; swap anything unrepresentable. */
function sanitizeForWinAnsi(text) {
  return String(text)
    .replace(/\u00a0/g, ' ')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u2022/g, '*')
    .replace(/\t/g, '    ')
    .replace(/[^\x09\x0a\x20-\x7e\xa1-\xff]/g, '?');
}

// ---------------------------------------------------------------------------
// comic archive -> pdf
// ---------------------------------------------------------------------------

const COMIC_PAGE = /\.(jpe?g|png|webp|avif|gif|bmp|tiff)$/i;

/**
 * A .cbz is a zip of page images, so the pages are embedded in name order —
 * numerically, not alphabetically, or page 10 lands before page 2.
 */
async function cbzToPdf(input, inFmt, output, outFmt, opts, ctx = {}) {
  const JSZip = require('jszip');
  const sharp = require('sharp');
  const { PDFDocument } = require('pdf-lib');
  const onProgress = ctx.onProgress || (() => {});

  const zip = await JSZip.loadAsync(await fsp.readFile(input));
  const pages = Object.keys(zip.files)
    .filter((name) => !zip.files[name].dir)
    .filter((name) => COMIC_PAGE.test(name))
    // Editor leftovers and Apple's resource forks are not pages.
    .filter((name) => !/(^|\/)(__MACOSX|\.[^/]*)$/.test(name))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));

  if (!pages.length) {
    throw new Error('This .cbz holds no page images, so there is nothing to lay out.');
  }

  const pdf = await PDFDocument.create();
  const margin = Math.max(0, Number(opts?.margin) || 0);

  for (let i = 0; i < pages.length; i += 1) {
    ctx.signal?.throwIfAborted?.();
    const name = pages[i];
    const raw = await zip.files[name].async('nodebuffer');

    // pdf-lib embeds PNG and JPEG directly. Anything else (webp, gif, avif)
    // is transcoded first so every page ends up in the PDF.
    let kind = /\.jpe?g$/i.test(name) ? 'jpg' : /\.png$/i.test(name) ? 'png' : null;
    let data = raw;
    if (!kind) {
      data = await sharp(raw, { failOn: 'none' }).png({ compressionLevel: 9 }).toBuffer();
      kind = 'png';
    }

    let image;
    try {
      image = kind === 'jpg' ? await pdf.embedJpg(data) : await pdf.embedPng(data);
    } catch {
      data = await sharp(raw, { failOn: 'none' }).png({ compressionLevel: 9 }).toBuffer();
      image = await pdf.embedPng(data);
    }

    const page = pdf.addPage([image.width + margin * 2, image.height + margin * 2]);
    page.drawImage(image, { x: margin, y: margin, width: image.width, height: image.height });
    onProgress((i + 1) / pages.length);
  }

  await fsp.writeFile(output, await pdf.save({ useObjectStreams: true }));
  return { outputPath: output };
}

// ---------------------------------------------------------------------------
// pdf -> text / html / md
// ---------------------------------------------------------------------------

async function pdftext(input, inFmt, output, outFmt, opts, ctx) {
  const { doc, dispose } = await openPdf(input);
  const pages = [];
  const onProgress = ctx?.onProgress || (() => {});

  for (let i = 1; i <= doc.numPages; i += 1) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    pages.push(textFromItems(content.items));
    onProgress(i / doc.numPages);
    page.cleanup();
  }
  await dispose();

  // A PDF with no text layer is a scan or a picture. The bundled OCR engine
  // reads its pages so a scan still becomes real text; if there are no words
  // on the pages either, OCR says so plainly instead of writing an empty file.
  if (!pages.some((p) => p.trim())) {
    const ocr = require('../ocr');
    const res = await ocr.ocrFile(input, {
      format: 'pdf',
      signal: ctx?.signal,
      onProgress: (p, note) => onProgress(Math.min(0.99, 0.15 + 0.85 * (Number(p) || 0)), note),
    });
    pages.length = 0;
    for (const page of res.pages) pages.push(page.text);
  }

  if (outFmt === 'txt') {
    await writeText(output, pages.join('\n\n'));
    return { outputPath: output };
  }

  const title = escapeHtml(path.basename(input, '.pdf'));
  const html = `<!doctype html>
<html><head><meta charset="utf-8"><title>${title}</title>
<style>
body{font:16px/1.65 -apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;color:#111827;max-width:44rem;margin:2.5rem auto;padding:0 1.25rem}
.page{border-bottom:1px solid #e5e7eb;padding-bottom:1.5rem;margin-bottom:1.5rem}
.page:last-child{border-bottom:none}
.page-num{font:600 11px/1 ui-monospace,Menlo,Consolas,monospace;letter-spacing:.08em;text-transform:uppercase;color:#9ca3af;margin-bottom:.75rem}
p{margin:0 0 .85em;white-space:pre-wrap}
</style></head><body>
<h1>${title}</h1>
${pages
  .map((t, i) => `<section class="page"><div class="page-num">Page ${i + 1}</div>${pdfTextToHtml(t)}</section>`)
  .join('')}
</body></html>`;

  if (outFmt === 'html') {
    await writeText(output, html);
    return { outputPath: output };
  }

  // md
  const { htmlToMarkdown } = require('./text');
  await writeText(output, await htmlToMarkdown(html));
  return { outputPath: output };
}

/**
 * Extracted PDF text -> HTML blocks.
 *
 * A bullet or a "1." is the only thing telling a list from a paragraph once the
 * page is text, and a PDF stores it as a drawn glyph rather than as structure.
 * Detecting the mark and rebuilding <ul>/<ol> is what keeps a list a list when
 * the page becomes HTML, markdown or Word; without it the marker is escaped as
 * literal punctuation and the items collapse into prose.
 */
function pdfTextToHtml(text) {
  const out = [];
  let list = null;
  let para = [];
  const flushPara = () => {
    if (para.length) {
      out.push(`<p>${escapeHtml(para.join('\n'))}</p>`);
      para = [];
    }
  };
  const closeList = () => {
    if (list) out.push(`</${list}>`);
    list = null;
  };

  for (const rawLine of String(text).split('\n')) {
    const line = rawLine.trim();
    if (!line) {
      flushPara();
      closeList();
      continue;
    }
    const bullet = /^(?:[\u2022\u00b7\u2023\u25aa\u25e6\u25cf\u25cb*+\u2043-])\s+/.exec(line);
    const numbered = /^(\d{1,3})[.)]\s+/.exec(line);
    if (bullet || numbered) {
      flushPara();
      const tag = bullet ? 'ul' : 'ol';
      if (list !== tag) {
        closeList();
        out.push(`<${tag}>`);
        list = tag;
      }
      out.push(`<li>${escapeHtml(line.slice((bullet || numbered)[0].length).trim())}</li>`);
      continue;
    }
    closeList();
    para.push(line);
  }
  flushPara();
  closeList();
  return out.join('\n');
}

/** Rebuild readable lines from pdf.js text items using their positions. */
function textFromItems(items) {
  const lines = [];
  let line = '';
  let lastY = null;

  for (const item of items) {
    if (typeof item.str !== 'string') continue;
    const y = item.transform ? Math.round(item.transform[5]) : lastY;
    const x = item.transform ? item.transform[4] : 0;

    if (lastY !== null && y !== null && Math.abs(y - lastY) > 2) {
      lines.push(line.trimEnd());
      line = '';
      // Blank line when there's a clear vertical gap (new paragraph).
      if (Math.abs(y - lastY) > 16) lines.push('');
      if (item.str === '' && x === 0) continue;
    }
    if (line && !line.endsWith(' ') && !item.str.startsWith(' ')) {
      const looksLikeSpace = item.width > 0 && /[\s]/.test(item.str[0] || '');
      line += looksLikeSpace ? '' : ' ';
    }
    line += item.str;
    if (item.hasEOL) {
      lines.push(line.trimEnd());
      line = '';
    }
    lastY = y;
  }
  if (line.trim()) lines.push(line.trimEnd());

  return lines
    .join('\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ---------------------------------------------------------------------------
// pdf -> images
// ---------------------------------------------------------------------------

async function pdfimage(input, inFmt, output, outFmt, opts, ctx) {
  const { createCanvas } = require('@napi-rs/canvas');
  const sharp = require('sharp');
  const { doc, dispose } = await openPdf(input);
  const onProgress = ctx?.onProgress || (() => {});
  const scale = Number(opts?.scale) || Math.max(1, (Number(opts?.dpi) || 150) / 72);

  const onlyFirst = opts?.firstPageOnly === true;
  const total = onlyFirst ? 1 : doc.numPages;

  const dir = path.dirname(output);
  const base = path.basename(output, path.extname(output));
  const ext = path.extname(output);
  const outputs = [];

  for (let i = 1; i <= total; i += 1) {
    const page = await doc.getPage(i);
    const viewport = page.getViewport({ scale });
    const width = Math.max(1, Math.floor(viewport.width));
    const height = Math.max(1, Math.floor(viewport.height));

    const canvas = createCanvas(width, height);
    const canvasContext = canvas.getContext('2d');
    canvasContext.fillStyle = '#ffffff';
    canvasContext.fillRect(0, 0, width, height);

    await page.render({ canvasContext, canvas: null, viewport }).promise;

    const raw = canvas.toBuffer('image/png');
    const target = total === 1 ? output : path.join(dir, `${base}-page-${String(i).padStart(3, '0')}${ext}`);

    if (outFmt === 'png') {
      await fsp.writeFile(target, raw);
    } else if (outFmt === 'jpg') {
      await sharp(raw).flatten({ background: '#ffffff' }).jpeg({ quality: 92 }).toFile(target);
    } else {
      await sharp(raw).toFormat(outFmt).toFile(target);
    }

    outputs.push(target);
    page.cleanup();
    onProgress(i / total);
  }

  await dispose();
  return { outputPath: outputs[0], outputs };
}

module.exports = { openPdf, img2pdf, html2pdf, pdftext, pdfimage, cbzToPdf, textPdf, toHtmlDocument, parseCsv, rowsToTable, escapeHtml, htmlToText, pdfTextToHtml, PAGE_SIZES };
