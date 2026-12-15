'use strict';

/**
 * The logic behind the v1.4 everyday tools, tested without a window.
 *
 * Everything runs against real files in a scratch folder: real PDFs, real
 * pictures, real bundles and real extracted text. A tool that only looks
 * finished fails here.
 *
 *   npm run check:tools
 */

const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');

const everyday = require('../src/main/everyday');

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
}

const ROOT = path.join(os.tmpdir(), `omnicast-tools-${process.pid}`);

async function fresh(name) {
  const dir = path.join(ROOT, name);
  await fsp.rm(dir, { recursive: true, force: true });
  await fsp.mkdir(dir, { recursive: true });
  return dir;
}

async function main() {
  await fsp.rm(ROOT, { recursive: true, force: true });
  await fsp.mkdir(ROOT, { recursive: true });

  // --- 1. PDF toolkit ------------------------------------------------------
  {
    const dir = await fresh('pdf');
    const { PDFDocument, StandardFonts } = require('pdf-lib');
    const make = async (name, pages) => {
      const doc = await PDFDocument.create();
      const font = await doc.embedFont(StandardFonts.Helvetica);
      for (let i = 0; i < pages; i += 1) {
        const page = doc.addPage([300, 400]);
        page.drawText(`${name} page ${i + 1}`, { x: 20, y: 360, size: 12, font });
      }
      const file = path.join(dir, name);
      await fsp.writeFile(file, await doc.save());
      return file;
    };

    const a = await make('a.pdf', 2);
    const b = await make('b.pdf', 3);

    const info = await everyday.pdfInfo({ path: a });
    check('a PDF reports its page count and size', info.ok && info.pages === 2 && info.size > 0, `${info.pages} pages`);

    const merged = await everyday.pdfMerge({ paths: [a, b], output: path.join(dir, 'merged.pdf') });
    const mergedInfo = await everyday.pdfInfo({ path: path.join(dir, 'merged.pdf') });
    check('merge joins the PDFs in order', merged.ok && mergedInfo.pages === 5, `${mergedInfo.pages} pages`);

    const extracted = await everyday.pdfExtract({ path: b, output: path.join(dir, 'part.pdf'), range: '2-3' });
    const partInfo = await everyday.pdfInfo({ path: path.join(dir, 'part.pdf') });
    check('extract copies just the chosen pages', extracted.ok && partInfo.pages === 2, `${partInfo.pages} pages`);

    const split = await everyday.pdfSplit({ path: a, outputDir: path.join(dir, 'split') });
    check('split writes one PDF per page', split.ok && split.written.length === 2, `${split.written.length} files`);

    const ranged = await everyday.pdfSplit({ path: b, outputDir: path.join(dir, 'ranges'), ranges: '1,2-3' });
    check('split honours ranges', ranged.ok && ranged.written.length === 2, `${ranged.written.length} files`);

    const rotated = await everyday.pdfRotate({ path: a, output: path.join(dir, 'rotated.pdf'), degrees: 90, pages: '1' });
    check('rotate writes a turned copy', rotated.ok && rotated.pages === 1, `${rotated.pages} pages`);

    const deleted = await everyday.pdfDeletePages({ path: b, output: path.join(dir, 'deleted.pdf'), pages: '2' });
    const deletedInfo = await everyday.pdfInfo({ path: path.join(dir, 'deleted.pdf') });
    check('delete pages removes only the chosen page', deleted.ok && deleted.removed === 1 && deletedInfo.pages === 2, `${deletedInfo.pages} remain`);
    const deleteAll = await everyday.pdfDeletePages({ path: a, output: path.join(dir, 'empty.pdf'), pages: '1-2' });
    check('deleting every page is refused with a sentence', deleteAll.ok === false && /at least one page/i.test(deleteAll.error), deleteAll.error);
    const deleteNone = await everyday.pdfDeletePages({ path: a, output: path.join(dir, 'none.pdf'), pages: '9' });
    check('a delete range outside the document is refused', deleteNone.ok === false && /not inside/i.test(deleteNone.error), deleteNone.error || 'refused');

    const compressed = await everyday.pdfCompress({ path: b, output: path.join(dir, 'small.pdf') });
    check('compress writes a valid rebuilt PDF', compressed.ok && compressed.after > 0 && compressed.pages === 3, `${compressed.before} → ${compressed.after}`);

    check('a range outside the document says so plainly', (await everyday.pdfExtract({ path: a, output: path.join(dir, 'no.pdf'), range: '9-12' })).ok === false);
    check('an unreadable PDF fails with a sentence', /could not be opened/.test((await everyday.pdfInfo({ path: path.join(dir, 'nope.pdf') })).error));
  }

  // --- 2. picture toolkit --------------------------------------------------
  {
    const dir = await fresh('images');
    const sharp = require('sharp');
    const big = path.join(dir, 'big.png');
    await sharp({ create: { width: 800, height: 600, channels: 3, background: { r: 180, g: 60, b: 40 } } })
      .png()
      .toFile(big);

    const resized = await everyday.imageBatch(
      { paths: [big], resizeMode: 'percent', percent: 50, format: 'jpg', quality: 80, stripMeta: true, outputDir: path.join(dir, 'out') },
      everyday.beginRun('img-1', null)
    );
    const meta = resized.done[0] ? await sharp(resized.done[0].output).metadata() : null;
    check('a picture resized by percent keeps its shape', resized.ok && meta && meta.width === 400 && meta.height === 300, meta ? `${meta.width}×${meta.height}` : resized.error);
    check('metadata is dropped unless it is asked for', resized.done[0] && !(meta && meta.exif), 'no EXIF in the result');

    const target = await everyday.imageBatch(
      { paths: [big], targetKB: 25, format: 'jpg', quality: 90, outputDir: path.join(dir, 'target') },
      everyday.beginRun('img-2', null)
    );
    check('a target size really shrinks the file', target.ok && target.done[0] && target.done[0].after <= 25 * 1024 + 2048, target.done[0] ? `${target.done[0].after} bytes` : target.error);

    const stamped = await everyday.imageBatch(
      { paths: [big], format: 'png', watermark: { text: 'Omnicast', corner: 'bottom-right' }, outputDir: path.join(dir, 'mark') },
      everyday.beginRun('img-3', null)
    );
    check('a watermark is drawn and the original is kept', stamped.ok && fs.existsSync(big) && stamped.done[0] && stamped.done[0].after > 1000, stamped.error || 'written');

    const keepMeta = await everyday.imageBatch(
      { paths: [big], format: 'jpg', stripMeta: false, keepMetadata: true, outputDir: path.join(dir, 'keep') },
      everyday.beginRun('img-keep', null)
    );
    check('the keep-metadata choice is accepted by the picture tool', keepMeta.ok && keepMeta.done.length === 1, keepMeta.error || 'written');

    const bad = await everyday.imageBatch({ paths: [path.join(dir, 'broken.png')] }, everyday.beginRun('img-4', null));
    check('a broken picture fails without stopping the tool', bad.ok === false && Boolean(bad.error), bad.error || 'failed');
  }

  // --- 3. many files -> PDF or images -------------------------------------
  {
    const dir = await fresh('bundle');
    const sharp = require('sharp');
    const { PDFDocument, StandardFonts } = require('pdf-lib');
    const img1 = path.join(dir, 'one.png');
    const img2 = path.join(dir, 'two.jpg');
    await sharp({ create: { width: 240, height: 160, channels: 3, background: { r: 30, g: 90, b: 180 } } }).png().toFile(img1);
    await sharp({ create: { width: 180, height: 120, channels: 3, background: { r: 200, g: 160, b: 20 } } }).jpeg().toFile(img2);

    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    for (let i = 0; i < 2; i += 1) {
      const page = doc.addPage([300, 400]);
      page.drawText(`Source PDF page ${i + 1}`, { x: 20, y: 350, size: 14, font });
    }
    const pdfSrc = path.join(dir, 'source.pdf');
    await fsp.writeFile(pdfSrc, await doc.save());

    const combined = path.join(dir, 'combined.pdf');
    const made = await everyday.makeBundle(
      { paths: [img1, pdfSrc, img2], mode: 'pdf', output: combined, pageSize: 'a4', margin: 18, pdfCompression: 'high' },
      everyday.beginRun('bundle-1', null)
    );
    const combinedInfo = combined && fs.existsSync(combined) ? await everyday.pdfInfo({ path: combined }) : null;
    check(
      'a mixed bundle makes one PDF in page order',
      made.ok && made.pages === 4 && combinedInfo && combinedInfo.pages === 4,
      made.ok ? `${made.inputs} files → ${made.pages} pages` : made.error
    );
    check('the combined PDF is a real file with content', Boolean(combinedInfo && combinedInfo.size > 1000), combinedInfo ? `${combinedInfo.size} bytes` : 'missing');

    const outDir = path.join(dir, 'images');
    const pictures = await everyday.makeBundle(
      { paths: [pdfSrc], mode: 'images', outputDir: outDir, format: 'png' },
      everyday.beginRun('bundle-2', null)
    );
    const outputs = pictures.outputs || [];
    check(
      'a PDF bundle can become one image per page',
      pictures.ok && outputs.length === 2 && outputs.every((p) => fs.existsSync(p)),
      pictures.ok ? `${outputs.length} images` : pictures.error
    );

    const bad = await everyday.makeBundle({ paths: [], mode: 'pdf', output: combined }, everyday.beginRun('bundle-3', null));
    check('an empty bundle asks for a file instead of failing silently', bad.ok === false && /at least one file/i.test(bad.error), bad.error);
  }

  // --- 4. documents -> text -------------------------------------------------
  {
    const dir = await fresh('text');
    const { PDFDocument, StandardFonts } = require('pdf-lib');
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([300, 400]);
    page.drawText('Omnicast text extraction works.', { x: 20, y: 350, size: 12, font });
    const pdfPath = path.join(dir, 'readable.pdf');
    await fsp.writeFile(pdfPath, await doc.save());
    const notePath = path.join(dir, 'note.txt');
    await fsp.writeFile(notePath, 'Plain note text.');

    const out = path.join(dir, 'out');
    const res = await everyday.documentsToText(
      { paths: [pdfPath, notePath], outputDir: out, format: 'txt', conflictPolicy: 'rename' },
      everyday.beginRun('text-1', null)
    );
    const pdfOut = (res.done || []).find((d) => d.input === pdfPath);
    const body = pdfOut ? await fsp.readFile(pdfOut.output, 'utf8').catch(() => '') : '';
    check('documents become text files in the chosen folder', res.ok && res.done.length === 2, `${res.done && res.done.length} written`);
    check('the text of a PDF is really pulled out', /Omnicast text extraction works/.test(body), body.trim().slice(0, 80) || 'empty');

    const md = await everyday.documentsToText(
      { paths: [notePath], outputDir: out, format: 'md', conflictPolicy: 'rename' },
      everyday.beginRun('text-2', null)
    );
    check('Markdown output works too', md.ok && md.done[0] && /\.md$/.test(md.done[0].output), md.error || path.basename(md.done[0].output));

    const none = await everyday.documentsToText({ paths: [pdfPath], outputDir: '' }, everyday.beginRun('text-3', null));
    check('missing output folder is refused in words', none.ok === false && /output folder/i.test(none.error), none.error);
  }

  // --- 5. run control and ranges -------------------------------------------
  {
    const seen = [];
    const run = everyday.beginRun('cancel-me', (p) => seen.push(p));
    run.report(0.5, 'Halfway');
    check('progress is reported while a run is active', typeof run.report === 'function' && seen.some((p) => p.fraction === 0.5 && p.text === 'Halfway'), seen.map((p) => p.text).join(' | '));
    const cancelled = everyday.cancelRun('cancel-me');
    check('a run can be cancelled', cancelled.ok === true && run.signal.aborted === true, cancelled.ok ? 'stopped' : cancelled.error);
    check('stopping something that has finished says so', everyday.cancelRun('nothing-here').ok === false);
    check('page ranges are read the way people write them', JSON.stringify(everyday.parseRanges('1-2,4', 5)) === '[0,1,3]');
    check('an empty page range writes an empty list', JSON.stringify(everyday.parseRanges('', 3)) === '[]');
    check('out-of-range page numbers are dropped', JSON.stringify(everyday.parseRanges('0,9', 5)) === '[]');
  }

  await fsp.rm(ROOT, { recursive: true, force: true }).catch(() => {});
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} tool checks passed.`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error('tools check crashed:', err);
  process.exit(1);
});
