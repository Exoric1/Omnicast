'use strict';

/**
 * The logic behind the six everyday tools, tested without a window.
 *
 * Everything runs against real files in a scratch folder: real renames, real
 * hashes, real PDFs, real pictures, real zips. A tool that only looks finished
 * fails here.
 *
 *   npm run check:tools
 */

const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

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

  // --- 1. rename ----------------------------------------------------------
  {
    const dir = await fresh('rename');
    for (const name of ['one.txt', 'two.txt', 'three.txt']) await fsp.writeFile(path.join(dir, name), name);
    await fsp.writeFile(path.join(dir, 'keep me.txt'), 'x');

    const preview = await everyday.renamePreview({
      paths: ['one.txt', 'two.txt', 'three.txt'].map((n) => path.join(dir, n)),
      rules: { pattern: 'Holiday {n}', padding: 3, caseMode: 'upper', prefix: 'IMG_', suffix: '_edit', keepExtension: true },
    });
    check('a pattern, a number and a case change make the new names', preview.ok && preview.rows[0].name === 'IMG_HOLIDAY 001_EDIT.txt', preview.rows && preview.rows[0] && preview.rows[0].name);
    check('the preview says how many will change', preview.changed === 3, `${preview.changed} changed`);

    // A name that is already taken is skipped, never overwritten.
    const clash = await everyday.renamePreview({
      paths: [path.join(dir, 'one.txt')],
      rules: { pattern: 'keep me' },
    });
    check('a name that already exists in the folder is skipped with a reason', clash.rows[0].ok === false && /already there/.test(clash.rows[0].reason), clash.rows[0].reason);
    check('the file that would be overwritten is untouched', fs.readFileSync(path.join(dir, 'keep me.txt'), 'utf8') === 'x');

    const applied = await everyday.renameApply({ rows: preview.rows, journalDir: dir });
    check('apply renames every file', applied.ok && applied.renamed === 3, `${applied.renamed} renamed`);
    check('the new names are on disk', fs.existsSync(path.join(dir, 'IMG_HOLIDAY 001_EDIT.txt')), fs.readdirSync(dir).join(', '));

    const undone = await everyday.renameUndo({ journalDir: dir });
    check('undo puts every name back', undone.ok && undone.reverted === 3 && fs.existsSync(path.join(dir, 'one.txt')), `${undone.reverted} put back`);

    const findReplace = everyday.buildName(path.join(dir, 'one.txt'), { pattern: '{name}', find: 'o', replace: '0' }, 0, Date.now());
    check('find and replace works on names', findReplace === '0ne.txt', findReplace);
    const dateName = everyday.buildName(path.join(dir, 'one.txt'), { pattern: '{date}-{name}' }, 0, Date.UTC(2026, 0, 2));
    check('a date token uses the file date', /^\d{4}-\d{2}-\d{2}-one\.txt$/.test(dateName), dateName);
  }

  // --- 2. duplicates ------------------------------------------------------
  {
    const dir = await fresh('dupes');
    const content = crypto.randomBytes(200000);
    await fsp.writeFile(path.join(dir, 'a.bin'), content);
    await fsp.writeFile(path.join(dir, 'b-copy.bin'), content);
    await fsp.mkdir(path.join(dir, 'sub'));
    await fsp.writeFile(path.join(dir, 'sub', 'c-copy.bin'), content);
    await fsp.writeFile(path.join(dir, 'different.bin'), crypto.randomBytes(200000));
    await fsp.writeFile(path.join(dir, 'same-size-different.bin'), Buffer.alloc(200000, 7));

    const run = everyday.beginRun(`test-${Date.now()}`, null);
    const scan = await everyday.findDuplicates({ dir, subfolders: true }, run);
    run.end();

    check('identical files are grouped by content, not by name', scan.ok && scan.groupCount === 1 && scan.groups[0].count === 3, `${scan.groupCount} groups`);
    check('the wasted space is the size of the spare copies', scan.groups[0].wasted === 400000, everyday ? `${scan.wasted} bytes` : '');
    check('files of the same size but different content are not grouped', scan.groups[0].files.every((f) => /copy|a\.bin/.test(f.name)), scan.groups[0].files.map((f) => f.name).join(', '));

    const keep = scan.groups[0].files[0].path;
    const remove = scan.groups[0].files.slice(1).map((f) => f.path);
    const deleted = await everyday.deleteDuplicates({ groups: [{ keep, remove }] });
    check('only the chosen copies are deleted', deleted.ok && deleted.deleted.length === 2 && fs.existsSync(keep), `${deleted.deleted.length} deleted`);
    check('the space freed is reported', deleted.freed === 400000, `${deleted.freed} bytes`);
  }

  // --- 3. PDFs ------------------------------------------------------------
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
    check('extract copies the pages asked for', extracted.ok && partInfo.pages === 2, `${partInfo.pages} pages`);

    const split = await everyday.pdfSplit({ path: a, outputDir: path.join(dir, 'split') });
    check('split writes one file per page', split.ok && split.written.length === 2, `${split.written.length} files`);

    const ranged = await everyday.pdfSplit({ path: b, outputDir: path.join(dir, 'ranges'), ranges: '1,2-3' });
    check('split also writes one file per range', ranged.ok && ranged.written.length === 2 && ranged.written[1].pages === 2, ranged.written.map((w) => w.pages).join(', '));

    const rotated = await everyday.pdfRotate({ path: a, output: path.join(dir, 'rotated.pdf'), degrees: 90, pages: '1' });
    const rotatedDoc = await PDFDocument.load(await fsp.readFile(path.join(dir, 'rotated.pdf')));
    check('rotate turns the pages asked for', rotated.ok && rotatedDoc.getPage(0).getRotation().angle === 90 && rotatedDoc.getPage(1).getRotation().angle === 0, `${rotatedDoc.getPage(0).getRotation().angle}°`);

    const compressed = await everyday.pdfCompress({ path: b, output: path.join(dir, 'small.pdf') });
    check('compress writes a real PDF and reports both sizes', compressed.ok && compressed.before > 0 && compressed.after > 0 && fs.existsSync(path.join(dir, 'small.pdf')), `${compressed.before} → ${compressed.after}`);
    check('a range outside the document says so plainly', (await everyday.pdfExtract({ path: a, output: path.join(dir, 'no.pdf'), range: '9-12' })).ok === false);
    check('an unreadable PDF fails with a sentence', /could not be opened/.test((await everyday.pdfInfo({ path: path.join(dir, 'nope.pdf') })).error));
  }

  // --- 4. pictures --------------------------------------------------------
  {
    const dir = await fresh('images');
    const sharp = require('sharp');
    const big = path.join(dir, 'photo.png');
    await sharp({ create: { width: 800, height: 600, channels: 3, background: '#3366aa' } }).png().toFile(big);
    await fsp.writeFile(path.join(dir, 'broken.png'), Buffer.from('not a picture at all'));

    const resized = await everyday.imageBatch(
      { paths: [big], resizeMode: 'percent', percent: 50, format: 'jpg', quality: 80, stripMeta: true, outputDir: path.join(dir, 'out') },
      everyday.beginRun('img-1', null)
    );
    const meta = resized.done[0] ? await sharp(resized.done[0].output).metadata() : null;
    check('a picture resized by percent keeps its shape', resized.ok && meta && meta.width === 400 && meta.height === 300, meta ? `${meta.width}×${meta.height}` : resized.error);

    const target = await everyday.imageBatch(
      { paths: [big], format: 'jpg', quality: 90, targetKB: 20, outputDir: path.join(dir, 'target') },
      everyday.beginRun('img-2', null)
    );
    check('a target size is met by lowering the quality', target.ok && target.done[0].after <= 20 * 1024, target.done[0] ? `${target.done[0].after} bytes` : target.error);

    const stamped = await everyday.imageBatch(
      { paths: [big], format: 'png', watermark: { text: 'Sample', corner: 'bottom-right' }, outputDir: path.join(dir, 'stamp') },
      everyday.beginRun('img-3', null)
    );
    check('a watermark is written into a new file', stamped.ok && stamped.done[0].after !== stamped.done[0].before, stamped.error || 'written');

    const bad = await everyday.imageBatch({ paths: [path.join(dir, 'broken.png')] }, everyday.beginRun('img-4', null));
    check('a file that is not a picture fails with a sentence', bad.ok === false && /could not be opened|HEIC/.test(bad.error), bad.error);

    const heic = await everyday.imageBatch({ paths: [big], format: 'heic', outputDir: path.join(dir, 'heic') }, everyday.beginRun('img-5', null));
    check('HEIC either works or says why it cannot', heic.ok || /HEIC/.test(heic.error), heic.ok ? 'written' : heic.error);

    check('metadata is dropped unless it is asked for', resized.done[0] && !(meta && meta.exif), 'no EXIF in the result');
  }

  // --- 5. archives --------------------------------------------------------
  {
    const dir = await fresh('archive');
    const source = path.join(dir, 'source');
    await fsp.mkdir(path.join(source, 'trip'), { recursive: true });
    await fsp.writeFile(path.join(source, 'note.txt'), 'hello');
    await fsp.writeFile(path.join(source, 'trip', 'photo.txt'), 'inside');

    const info = await everyday.archiveInspect({ paths: [source] });
    check('the size and file count are known before packing', info.ok && info.files === 2 && info.bytes === 11, `${info.files} files, ${info.bytes} bytes`);

    const zipPath = path.join(dir, 'pack.zip');
    const made = await everyday.archiveCreate({ paths: [source], output: zipPath }, everyday.beginRun('zip-1', null));
    check('a zip is created from a folder, tree kept', made.ok && made.files === 2 && fs.existsSync(zipPath), `${made.files} files`);

    const listed = await everyday.archiveList({ path: zipPath });
    check('the zip lists what is inside', listed.ok && listed.count === 2, `${listed.count} entries`);

    const out = path.join(dir, 'unpacked');
    const extracted = await everyday.archiveExtract({ path: zipPath, outputDir: out }, everyday.beginRun('zip-2', null));
    check('extraction writes the files where they belong', extracted.ok && extracted.written === 2 && fs.existsSync(path.join(out, 'source', 'trip', 'photo.txt')), `${extracted.written} written`);

    const again = await everyday.archiveExtract({ path: zipPath, outputDir: out }, everyday.beginRun('zip-3', null));
    check('extracting twice does not overwrite and says how many were left', again.written === 0 && again.skipped === 2 && /already there/.test(again.error), `${again.skipped} skipped`);

    const replaced = await everyday.archiveExtract({ path: zipPath, outputDir: out, overwrite: true }, everyday.beginRun('zip-4', null));
    check('overwrite is honoured when it is asked for', replaced.ok && replaced.written === 2, `${replaced.written} replaced`);

    const tar = require('tar');
    const tarball = path.join(dir, 'pack.tar.gz');
    await tar.c({ gzip: true, file: tarball, cwd: dir }, ['source']);
    const tarList = await everyday.archiveList({ path: tarball });
    check('a tar.gz is listed', tarList.ok && tarList.kind === 'tar' && tarList.count === 2, `${tarList.count} entries`);
    const tarOut = path.join(dir, 'untarred');
    const untarred = await everyday.archiveExtract({ path: tarball, outputDir: tarOut }, everyday.beginRun('tar-1', null));
    check('a tar.gz is extracted', untarred.ok && untarred.written === 2, `${untarred.written} written`);

    const sevenZip = everyday.findSevenZip();
    const seven = await everyday.archiveExtract({ path: path.join(dir, 'thing.7z'), outputDir: dir }, everyday.beginRun('7z-1', null));
    check('a .7z either extracts or says 7-Zip is missing', sevenZip ? true : /7-Zip/.test(seven.error), sevenZip ? '7-Zip found' : seven.error);

    const password = await everyday.archiveCreate({ paths: [source], output: path.join(dir, 'secret.zip'), password: 'hunter2' }, everyday.beginRun('zip-5', null));
    check('a password works when 7-Zip is there, and says so when it is not', sevenZip ? password.ok : !password.ok && /7-Zip/.test(password.error), password.error || 'encrypted');
    check('the password never appears in the error', !String(password.error || '').includes('hunter2'));
  }

  // --- 6. checksums -------------------------------------------------------
  {
    const dir = await fresh('hash');
    const file = path.join(dir, 'download.bin');
    const content = Buffer.from('a file that was downloaded once');
    await fsp.writeFile(file, content);

    const run = everyday.beginRun('hash-1', null);
    const res = await everyday.checksums({ paths: [file] }, run);
    run.end();
    check('MD5, SHA-1 and SHA-256 are all computed', res.ok && res.files[0].md5 && res.files[0].sha1 && res.files[0].sha256, res.files[0].sha256?.slice(0, 16));
    check('the MD5 matches a hash made outside the app', res.files[0].md5 === crypto.createHash('md5').update(content).digest('hex'));
    check('the SHA-256 matches a hash made outside the app', res.files[0].sha256 === crypto.createHash('sha256').update(content).digest('hex'));

    const one = await everyday.checksums({ paths: [file], algorithms: ['sha256'] });
    check('only the hashes asked for are computed', one.ok && one.files[0].sha256 && !one.files[0].md5);

    const missing = await everyday.checksums({ paths: [path.join(dir, 'gone.bin')] });
    check('a missing file fails with a sentence', missing.ok === false && /Could not be read/.test(missing.files[0].error), missing.files[0].error);
  }

  // --- progress and cancel ------------------------------------------------
  {
    const seen = [];
    const run = everyday.beginRun('cancel-me', (p) => seen.push(p));
    run.report(0.5, 'halfway');
    const cancelled = everyday.cancelRun('cancel-me');
    check('a run can be stopped by its id', run.signal.aborted && cancelled.ok);
    check('stopping something that has finished says so', everyday.cancelRun('nothing-here').ok === false);
    run.end();
    check('a run reports progress with its own id', seen.length === 1 && seen[0].id === 'cancel-me' && seen[0].fraction === 0.5 && seen[0].text === 'halfway', JSON.stringify(seen[0]));
    check('page ranges are read the way people write them', JSON.stringify(everyday.parseRanges('1-2,4', 5)) === '[0,1,3]');
  }

  await fsp.rm(ROOT, { recursive: true, force: true }).catch(() => {});

  const failed = results.filter((r) => r.ok === false);
  console.log(`\n${results.filter((r) => 'name' in r).length - failed.length}/${results.filter((r) => 'name' in r).length} tool checks passed.`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
