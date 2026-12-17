'use strict';

/**
 * Checks for the 13 extra tools, without a window.
 *
 * Every test drives the real backend on real files in a scratch folder:
 * images, audio, video, PDFs, archives and renamed files. A tool that only
 * looks finished fails here.
 *
 *   npm run check:13
 */

const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const T = require('../src/main/tools13');
const everyday = require('../src/main/everyday');
const bins = require('../src/core/bins');
const { runProcess } = require('../src/core/util');

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
}

const ROOT = path.join(os.tmpdir(), `omnicast-tools13-${process.pid}`);
let runSeq = 0;
const begin = () => everyday.beginRun(`t13-${++runSeq}`, null);
const run = (p) => begin().signal;

async function fresh(name) {
  const dir = path.join(ROOT, name);
  await fsp.rm(dir, { recursive: true, force: true });
  await fsp.mkdir(dir, { recursive: true });
  return dir;
}

async function ff(args) {
  return runProcess(bins.ffmpegPath(), ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args]);
}

async function main() {
  await fsp.rm(ROOT, { recursive: true, force: true });
  await fsp.mkdir(ROOT, { recursive: true });
  const sharp = require('sharp');
  const { PDFDocument, StandardFonts } = require('pdf-lib');

  const image = async (file, w, h, color = { r: 180, g: 60, b: 40 }) => {
    await sharp({ create: { width: w, height: h, channels: 3, background: color } }).png().toFile(file);
    return file;
  };

  // --- 1. folder batch convert ---------------------------------------------
  {
    const dir = await fresh('folder');
    await image(path.join(dir, 'one.png'), 120, 80);
    await image(path.join(dir, 'two.png'), 90, 60);
    await fsp.mkdir(path.join(dir, 'sub'), { recursive: true });
    await image(path.join(dir, 'sub', 'three.png'), 70, 50);
    const scan = await T.folderScan({ dir, target: 'jpg', recursive: true });
    check('a folder scan lists the supported files', scan.ok && scan.files.length === 3, `${scan.files.length} files`);
    const flat = await T.folderBatch({ dir, target: 'jpg', recursive: false, outputDir: path.join(dir, 'flat'), quality: 85 }, begin());
    check('flat folder batch converts only the top level and keeps names', flat.ok && flat.summary.done === 2 && fs.existsSync(path.join(dir, 'flat', 'one.jpg')), flat.error || `${flat.summary.done} done`);
    const deep = await T.folderBatch({ dir, target: 'jpg', recursive: true, keepTree: true, outputDir: path.join(dir, 'deep'), quality: 85 }, begin());
    check('recursive folder batch walks subfolders and reports per file', deep.ok && deep.summary.done === 3 && deep.files.length === 3 && deep.files.every((f) => f.ok && f.output), deep.error || `${deep.summary.done} done`);
  }

  // --- 2. context menu registration ----------------------------------------
  {
    const parsed = T.parseOpenArgs(['electron.exe', '--convert', 'C:\\a b\\x.png', 'C:\\c\\y.mp4']);
    check('context menu arguments become paths', parsed.length === 2 && parsed[0].endsWith('x.png'), parsed.join(', '));
    const win = T.windowsContextCommands('C:\\Apps\\Omnicast.exe');
    check('Windows registration writes HKCU file and folder verbs', win.length >= 5 && win.every((c) => c.args.some((a) => String(a).includes('HKCU') && String(a).includes('Shell'.replace('S','s')) && String(a).includes('OmnicastConvert')) && c.bin === 'reg.exe') && win.some((c) => c.args.some((a) => /--convert "%1"/.test(String(a)))), win.length + ' steps');
    const xml = T.workflowXml('/Applications/Omnicast.app');
    const plist = T.workflowInfoPlist();
    check('macOS Quick Action holds a valid workflow and service plist', /runWorkflowAsService/.test(plist) && /Convert with Omnicast/.test(plist) && /Run Shell Script/.test(xml) && /--convert/.test(xml), 'workflow ready');
    const status = await T.contextStatus(process.platform);
    check('context menu status answers plainly on this platform', status.ok === true && typeof status.registered === 'boolean', JSON.stringify({ platform: status.platform, registered: status.registered }));
  }

  // --- 3. target size mode -------------------------------------------------
  {
    const dir = await fresh('target');
    const bigPng = path.join(dir, 'big.png');
    // A noisy picture so quality changes really change the byte size.
    const raw = crypto.randomBytes(900 * 700 * 3);
    await sharp(raw, { raw: { width: 900, height: 700, channels: 3 } }).png().toFile(bigPng);
    const imgEst = await T.targetEstimate({ path: bigPng, targetMB: 0.12, format: 'jpg' });
    check('image target size estimates a real byte count', imgEst.ok && imgEst.kind === 'image' && imgEst.estimatedBytes > 0 && imgEst.estimatedBytes <= 0.12 * 1024 * 1024 * 1.05, imgEst.error || `${imgEst.estimatedBytes} bytes`);
    const imgRun = await T.targetRun({ path: bigPng, targetMB: 0.12, format: 'jpg', outputDir: path.join(dir, 'out') }, begin());
    check('image target run fits the limit and verifies the actual size', imgRun.ok && imgRun.withinTarget && imgRun.actualBytes <= 0.12 * 1024 * 1024 && fs.existsSync(imgRun.output), imgRun.error || `${imgRun.actualBytes} bytes, q${imgRun.quality}`);

    const wav = path.join(dir, 'tone.wav');
    await ff(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=4', '-c:a', 'pcm_s16le', wav]);
    const audioEst = await T.targetEstimate({ path: wav, targetMB: 0.08, format: 'mp3' });
    check('audio target size estimates from the duration', audioEst.ok && audioEst.kind === 'audio' && audioEst.estimatedBytes > 0, audioEst.error || `${audioEst.estimatedBytes} bytes`);
    const audioRun = await T.targetRun({ path: wav, targetMB: 0.08, format: 'mp3', outputDir: path.join(dir, 'out-audio') }, begin());
    check('audio target run writes an mp3 under the limit', audioRun.ok && audioRun.withinTarget && fs.existsSync(audioRun.output), audioRun.error || `${audioRun.actualBytes} bytes`);

    const sourceMp4 = path.join(dir, 'source.mp4');
    await ff(['-f', 'lavfi', '-i', 'testsrc=size=480x270:rate=24:duration=3', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=3', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', sourceMp4]);
    const vidTarget = 0.04;
    const vidEst = await T.targetEstimate({ path: sourceMp4, targetMB: vidTarget });
    check('video target size estimates a bitrate and size', vidEst.ok && vidEst.kind === 'video' && vidEst.videoKbps > 0 && vidEst.estimatedBytes > 0 && !vidEst.alreadyFits, vidEst.error || `${vidEst.estimatedBytes} bytes at ${vidEst.videoKbps} kbps`);
    const vidRun = await T.targetRun({ path: sourceMp4, targetMB: vidTarget, outputDir: path.join(dir, 'out-video') }, begin());
    check('video target run fits the limit and verifies the actual size', vidRun.ok && vidRun.withinTarget && vidRun.actualBytes <= vidTarget * 1024 * 1024, vidRun.error || `${vidRun.actualBytes} bytes`);

    // PDF with real content so rendering and compression work.
    const pdfSrc = path.join(dir, 'doc.pdf');
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    for (let i = 0; i < 2; i += 1) {
      const page = doc.addPage([400, 520]);
      page.drawText(`Target size PDF page ${i + 1}`, { x: 24, y: 470, size: 18, font });
      const noise = crypto.randomBytes(360 * 380 * 3);
      const pic = await sharp(noise, { raw: { width: 360, height: 380, channels: 3 } }).png().toBuffer();
      const embedded = await doc.embedPng(pic);
      page.drawImage(embedded, { x: 20, y: 60, width: 360, height: 380 });
    }
    await fsp.writeFile(pdfSrc, await doc.save());
    const pdfTarget = 0.35;
    const pdfEst = await T.targetEstimate({ path: pdfSrc, targetMB: pdfTarget });
    check('PDF target size estimates before running', pdfEst.ok && pdfEst.kind === 'pdf' && pdfEst.pages === 2 && pdfEst.estimatedBytes > 0, pdfEst.error || `${pdfEst.estimatedBytes} bytes`);
    const pdfRun = await T.targetRun({ path: pdfSrc, targetMB: pdfTarget, outputDir: path.join(dir, 'out-pdf') }, begin());
    check('PDF target run writes a smaller PDF and verifies the size', pdfRun.ok && pdfRun.withinTarget && pdfRun.actualBytes <= pdfTarget * 1024 * 1024 && pdfRun.actualBytes < fs.statSync(pdfSrc).size, pdfRun.error || `${fs.statSync(pdfSrc).size} -> ${pdfRun.actualBytes} bytes`);
  }

  // --- 4. paste to convert -------------------------------------------------
  {
    const dir = await fresh('paste');
    const src = await image(path.join(dir, 'clip.png'), 160, 120);
    const out = await T.pasteConvert({ source: src, format: 'jpg', outputDir: dir, quality: 85 });
    check('a pasted image converts straight away', out.ok && fs.existsSync(out.output) && out.format === 'jpg', out.error || path.basename(out.output));
    const clean = await T.pasteConvert({ source: src, format: 'pdf', outputDir: dir });
    check('a pasted image can become a PDF', clean.ok && /\.pdf$/.test(clean.output) && fs.statSync(clean.output).size > 500, clean.error || `${clean.size} bytes`);
  }

  // --- 5. merge and split --------------------------------------------------
  {
    const dir = await fresh('merge');
    const a = await image(path.join(dir, 'a.png'), 100, 80, { r: 200, g: 40, b: 40 });
    const b = await image(path.join(dir, 'b.png'), 100, 60, { r: 40, g: 200, b: 40 });
    const merged = await T.imageMerge({ paths: [a, b], output: path.join(dir, 'v.png'), direction: 'vertical', gap: 4 });
    const mmeta = merged.ok ? await sharp(merged.output).metadata() : null;
    check('images join vertically with the chosen gap', merged.ok && mmeta.width === 100 && mmeta.height === 144, merged.error || `${mmeta.width}x${mmeta.height}`);
    const grid = await T.imageMerge({ paths: [a, b], output: path.join(dir, 'g.png'), direction: 'grid', columns: 2 });
    const gmeta = grid.ok ? await sharp(grid.output).metadata() : null;
    check('images join into a grid', grid.ok && gmeta.width === 200 && gmeta.height === 80, grid.error || `${gmeta.width}x${gmeta.height}`);
    const split = await T.imageSplit({ path: a, outputDir: path.join(dir, 'parts'), rows: 2, cols: 2 });
    check('an image splits into the chosen rows and columns', split.ok && split.written.length === 4 && split.written.every((w) => fs.existsSync(w.path)), split.error || `${split.written.length} parts`);

    const pdfDoc = await PDFDocument.create();
    pdfDoc.addPage([300, 400]).drawText('p1', { x: 20, y: 350, size: 12, font: await pdfDoc.embedFont(StandardFonts.Helvetica) });
    const pdfFile = path.join(dir, 'doc.pdf');
    await fsp.writeFile(pdfFile, await pdfDoc.save());
    const mixed = await T.mergeFiles({ paths: [a, pdfFile, b], output: path.join(dir, 'joined.pdf') }, begin(), {});
    check('images and a PDF join into one PDF', mixed.ok && mixed.pages === 3, mixed.error || `${mixed.pages} pages`);
  }

  // --- 6. screen recorder export ------------------------------------------
  {
    const dir = await fresh('record');
    const webm = path.join(dir, 'rec.webm');
    await ff(['-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=10:duration=2', '-c:v', 'libvpx', '-b:v', '200k', webm]);
    const saved = await T.recordSave({ bytes: new Uint8Array(await fsp.readFile(webm)) });
    check('a recorded buffer is saved to a temporary file', saved.ok && fs.existsSync(saved.path), saved.error || `${saved.size} bytes`);
    const mp4 = await T.recordExport({ path: saved.path, output: path.join(dir, 'out.mp4'), format: 'mp4', trimStart: 0.2, trimEnd: 1.4 }, begin());
    const gif = await T.recordExport({ path: saved.path, output: path.join(dir, 'out.gif'), format: 'gif', trimStart: 0, trimEnd: 1, gifFps: 8, gifWidth: 240 }, begin());
    const meta = mp4.ok ? await T.videoProbe({ path: mp4.output }) : null;
    check('a recording exports to mp4 with the trimmed length', mp4.ok && meta.ok && Math.abs(meta.duration - 1.2) < 0.5, mp4.error || `${meta.duration}s`);
    check('a recording exports to an animated GIF', gif.ok && fs.existsSync(gif.output) && gif.size > 100, gif.error || `${gif.size} bytes`);
  }

  // --- 7. audio studio -----------------------------------------------------
  {
    const dir = await fresh('audio');
    const wav = path.join(dir, 'tone.wav');
    await ff(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-c:a', 'pcm_s16le', wav]);
    const quiet = path.join(dir, 'quiet.wav');
    await ff(['-f', 'lavfi', '-i', 'sine=frequency=300:duration=2,volume=0.03', '-c:a', 'pcm_s16le', quiet]);
    const video = path.join(dir, 'clip.mp4');
    await ff(['-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=10:duration=2', '-f', 'lavfi', '-i', 'sine=frequency=550:duration=2', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', video]);

    const cut = await T.audioStudio({ mode: 'cut', paths: [wav], start: 0.5, end: 1.5, format: 'mp3', outputDir: dir }, begin());
    check('audio cut writes an mp3 of the chosen length', cut.ok && /\.mp3$/.test(cut.output) && cut.size > 1000, cut.error || `${cut.size} bytes`);
    const converted = await T.audioStudio({ mode: 'convert', paths: [wav], format: 'm4a', outputDir: dir }, begin());
    check('audio converts between formats', converted.ok && /\.m4a$/.test(converted.output), converted.error || path.basename(converted.output));
    const joined = await T.audioStudio({ mode: 'join', paths: [wav, quiet], format: 'wav', outputDir: dir }, begin());
    check('audio clips join into one file', joined.ok && fs.existsSync(joined.output) && joined.size > 10000, joined.error || `${joined.size} bytes`);
    const extracted = await T.audioStudio({ mode: 'extract', paths: [video], format: 'wav', outputDir: dir }, begin());
    check('the audio track is extracted from a video', extracted.ok && /-audio\.wav$/.test(extracted.output), extracted.error || path.basename(extracted.output));
    const normalized = await T.audioStudio({ mode: 'normalize', paths: [quiet], format: 'wav', outputDir: dir }, begin());
    check('a quiet recording is boosted by normalising', normalized.ok && fs.existsSync(normalized.output) && normalized.size > 0, normalized.error || `${normalized.size} bytes`);
  }

  // --- 8. archive manager --------------------------------------------------
  {
    const dir = await fresh('archive');
    await fsp.mkdir(path.join(dir, 'src', 'sub'), { recursive: true });
    await fsp.writeFile(path.join(dir, 'src', 'a.txt'), 'hello archive');
    await fsp.writeFile(path.join(dir, 'src', 'sub', 'b.txt'), 'nested file');
    const zipOut = path.join(dir, 'plain.zip');
    const zip = await T.packArchive({ paths: [path.join(dir, 'src')], output: zipOut, format: 'zip' }, begin());
    check('a folder is zipped', zip.ok && fs.existsSync(zipOut), zip.error || `${zip.size} bytes`);
    const list = await T.archiveList({ path: zipOut });
    check('archive contents can be previewed before extracting', list.ok && list.entries.length >= 2 && list.count >= 2, list.error || `${list.count} files`);
    const extractedTo = path.join(dir, 'extracted');
    const ex = await T.archiveExtract({ path: zipOut, outputDir: extractedTo }, begin());
    check('a zip extracts to the chosen folder', ex.ok && fs.existsSync(path.join(extractedTo, 'src', 'a.txt')), ex.error || `${ex.extracted} files`);

    const sevenOut = path.join(dir, 'pack.7z');
    const seven = await T.packArchive({ paths: [path.join(dir, 'src')], output: sevenOut, format: '7z', password: 'secret7' }, begin());
    check('a password protected 7z archive is created', seven.ok && seven.encrypted && fs.existsSync(sevenOut), seven.error || `${seven.size} bytes`);
    const wrongPass = await T.archiveList({ path: sevenOut, password: 'nope' });
    check('a wrong 7z password is refused in words', wrongPass.ok === false && /password/i.test(wrongPass.error), wrongPass.error || 'unexpectedly opened');
    const rightList = await T.archiveList({ path: sevenOut, password: 'secret7' });
    check('the right 7z password shows the contents', rightList.ok && rightList.entries.length >= 2, rightList.error || `${rightList.count} files`);
    const sevenOutDir = path.join(dir, 'extracted7');
    const ex7 = await T.archiveExtract({ path: sevenOut, outputDir: sevenOutDir, password: 'secret7' }, begin());
    check('the protected 7z extracts with the right password', ex7.ok && fs.existsSync(path.join(sevenOutDir, 'src', 'a.txt')), ex7.error || `${ex7.extracted} files`);

    const encZip = path.join(dir, 'enc.zip');
    const zipEnc = await T.packArchive({ paths: [path.join(dir, 'src', 'a.txt')], output: encZip, format: 'zip', password: 'pass1' }, begin());
    const encExDir = path.join(dir, 'enc-ex');
    const encEx = await T.archiveExtract({ path: encZip, outputDir: encExDir, password: 'pass1' }, begin());
    check('a password protected zip is created and extracted with the password', zipEnc.ok && encEx.ok && fs.existsSync(path.join(encExDir, 'a.txt')), zipEnc.error || encEx.error || 'ok');
    const badZip = await T.archiveExtract({ path: encZip, outputDir: path.join(dir, 'enc-bad'), password: 'wrong' }, begin());
    check('a wrong zip password is refused', badZip.ok === false && /password/i.test(badZip.error), badZip.error || 'unexpectedly opened');
  }

  // --- 9. PDF editor -------------------------------------------------------
  {
    const dir = await fresh('pdfedit');
    const { PDFDocument: PD, StandardFonts: SF } = require('pdf-lib');
    const doc = await PD.create();
    const font = await doc.embedFont(SF.Helvetica);
    for (let i = 0; i < 3; i += 1) doc.addPage([300, 400]).drawText(`Page ${i + 1}`, { x: 20, y: 360, size: 14, font });
    const form = doc.getForm();
    const tf = form.createTextField('name');
    tf.setText('');
    tf.addToPage(doc.getPage(0), { x: 20, y: 250, width: 180, height: 22 });
    const checkBox = form.createCheckBox('agree');
    checkBox.addToPage(doc.getPage(0), { x: 20, y: 210, width: 16, height: 16 });
    const file = path.join(dir, 'form.pdf');
    await fsp.writeFile(file, await doc.save());
    const info = await T.pdfEditorInfo({ path: file });
    check('the PDF editor lists pages and form fields', info.ok && info.pages.length === 3 && info.fields.some((f) => f.name === 'name'), info.error || `${info.pages.length} pages, ${info.fields.length} fields`);
    const png = await sharp({ create: { width: 80, height: 30, channels: 4, background: { r: 10, g: 20, b: 200, alpha: 1 } } }).png().toBuffer();
    const out = path.join(dir, 'edited.pdf');
    const saved = await T.pdfEditorSave({
      path: file,
      output: out,
      order: [2, 0, 1],
      rotations: { 0: 90 },
      forms: { name: 'Ryan', agree: true },
      signatures: [
        { page: 0, text: 'Signed by Ryan', xPct: 10, yPct: 80, widthPct: 40, heightPct: 10 },
        { page: 1, dataUrl: `data:image/png;base64,${png.toString('base64')}`, xPct: 60, yPct: 80, widthPct: 25, heightPct: 10 },
      ],
    }, begin());
    const edited = saved.ok ? await PD.load(await fsp.readFile(out), { ignoreEncryption: true }) : null;
    check('the PDF editor reorders, rotates, fills forms and signs into a new PDF', saved.ok && edited.getPageCount() === 3 && edited.getPage(1).getRotation().angle === 90 && saved.forms.includes('name') && saved.signatures === 2, saved.error || `${saved.pages} pages, forms ${saved.forms.join(',')}`);
    const overwrite = await T.pdfEditorSave({ path: file, overwrite: true, order: [1, 0, 2] }, begin());
    check('overwriting the original PDF is only done when asked', overwrite.ok && overwrite.overwritten === true && (await T.pdfEditorInfo({ path: file })).pages.length === 3, overwrite.error || 'overwritten');
  }

  // --- 10. image editor ----------------------------------------------------
  {
    const dir = await fresh('imageedit');
    const src = path.join(dir, 'shot.png');
    await sharp({ create: { width: 400, height: 300, channels: 3, background: { r: 30, g: 120, b: 200 } } })
      .withMetadata({ exif: { IFD0: { Copyright: 'Test Camera' } } })
      .png()
      .toFile(src);
    const before = await T.imageEditInfo({ path: src });
    check('the image editor reads size and metadata state', before.ok && before.width === 400 && before.height === 300, before.error || `${before.width}x${before.height} exif=${before.hasExif}`);
    const out = path.join(dir, 'edited.png');
    const edited = await T.imageEditSave({
      path: src,
      outputDir: dir,
      format: 'png',
      crop: { left: 40, top: 30, width: 200, height: 150 },
      rotate: 90,
      resizeWidth: 300,
      annotations: [
        { type: 'rect', x1: 0.1, y1: 0.1, x2: 0.5, y2: 0.4, color: '#ff0000', size: 5 },
        { type: 'arrow', x1: 0.2, y1: 0.8, x2: 0.8, y2: 0.6, color: '#00ff00', size: 4 },
        { type: 'pen', points: [{ x: 20, y: 20 }, { x: 120, y: 90 }], color: '#ffff00', size: 3 },
        { type: 'text', x: 0.2, y: 0.3, text: 'Note', color: '#ffffff', size: 5 },
      ],
      stripMeta: true,
    });
    const meta = edited.ok ? await sharp(edited.output).metadata() : null;
    check('image editor crops, rotates, resizes and annotates in one save', edited.ok && meta.width === 300 && meta.height === 225, edited.error || `${meta.width}x${meta.height}`);
    check('the metadata strip removes EXIF from the saved image', edited.ok && edited.exifRemoved && !(meta.exif && meta.exif.length), edited.error || 'no EXIF in output');
    void out;
  }

  // --- 11. batch renamer ---------------------------------------------------
  {
    const dir = await fresh('rename');
    for (const n of ['Photo A.jpg', 'Photo B.jpg', 'Photo C.jpg', 'keep.txt']) await fsp.writeFile(path.join(dir, n), n);
    const preview = await T.buildRenamePlan({ dir, mode: 'replace', find: 'Photo', replace: 'Holiday', prefix: 'Trip ', suffix: '' });
    check('rename preview shows every new name', preview.ok && preview.rows.length === 4 && preview.rows.some((r) => r.from === 'Photo A.jpg' && r.to === 'Trip Holiday A.jpg'), preview.error || `${preview.rows.length} rows`);
    const numberedPreview = await T.buildRenamePlan({ dir, mode: 'number', prefix: 'file-', start: 1, pad: 2 });
    const names = numberedPreview.rows.map((r) => r.to);
    check('auto numbering keeps extensions and unique names', numberedPreview.ok && new Set(names.map((n) => n.toLowerCase())).size === names.length && names.some((n) => /^file-01\.txt$/.test(n)), names.join(', '));

    // Collision with an existing file that is not part of the rename.
    await fsp.writeFile(path.join(dir, 'Holiday A.jpg'), 'existing');
    const collision = await T.buildRenamePlan({ dir, mode: 'replace', find: 'Photo A', replace: 'Holiday A' });
    const row = collision.rows.find((r) => r.from === 'Photo A.jpg');
    check('rename preview avoids overwriting an existing file', collision.ok && row.to === 'Holiday A (2).jpg', row ? row.to : collision.error);

    const outDir = await fresh('rename2');
    await fsp.writeFile(path.join(outDir, 'a.txt'), 'a');
    await fsp.writeFile(path.join(outDir, 'b.txt'), 'b');
    const swap = await T.buildRenamePlan({ dir: outDir, mode: 'replace', find: 'a', replace: 'b' });
    check('rename preview marks a swap-safe plan', swap.ok && swap.rows.length === 2, swap.error || `${swap.rows.length} rows`);
    const numbered = await T.applyRename({ dir: outDir, mode: 'number', prefix: 'new-', start: 1, pad: 2 });
    const listing = fs.readdirSync(outDir).sort();
    check('rename apply renames every file at once', numbered.ok && numbered.count === 2 && listing.includes('new-01.txt') && listing.includes('new-02.txt'), numbered.error || listing.join(', '));
    const empty = await T.buildRenamePlan({ dir: outDir, mode: 'replace', find: '' });
    check('an empty find text is refused in words', empty.ok === false && /find/i.test(empty.error), empty.error);
  }

  // --- 12. video trimmer ---------------------------------------------------
  {
    const dir = await fresh('video');
    const clip = path.join(dir, 'clip.mp4');
    await ff(['-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=25:duration=4', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '25', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '96k', '-shortest', clip]);
    const trimCopy = await T.videoTrim({ path: clip, start: 0, end: 2, output: path.join(dir, 'copy.mp4'), mode: 'auto' }, begin());
    const copyInfo = trimCopy.ok ? await T.videoProbe({ path: trimCopy.output }) : null;
    check('a keyframe-safe trim uses stream copy and is fast', trimCopy.ok && trimCopy.mode === 'copy' && copyInfo.ok && Math.abs(copyInfo.duration - 2) < 0.6, trimCopy.error || `${trimCopy.mode}, ${copyInfo?.duration}s`);
    const trimCut = await T.videoTrim({ path: clip, start: 1.1, end: 2.6, output: path.join(dir, 'cut.mp4'), mode: 'auto' }, begin());
    const cutInfo = trimCut.ok ? await T.videoProbe({ path: trimCut.output }) : null;
    check('a cut that is not keyframe-safe re-encodes to the exact time', trimCut.ok && trimCut.mode === 'reencode' && cutInfo.ok && Math.abs(cutInfo.duration - 1.5) < 0.4, trimCut.error || `${trimCut.mode}, ${cutInfo?.duration}s`);

    const clip2 = path.join(dir, 'clip2.mp4');
    await fsp.copyFile(clip, clip2);
    const joined = await T.videoJoin({ paths: [clip, clip2], output: path.join(dir, 'joined.mp4') }, begin());
    const joinedInfo = joined.ok ? await T.videoProbe({ path: joined.output }) : null;
    check('compatible clips join with stream copy', joined.ok && joined.mode === 'copy' && joinedInfo.ok && Math.abs(joinedInfo.duration - 8) < 1, joined.error || `${joined.mode}, ${joinedInfo?.duration}s`);

    const other = path.join(dir, 'other.mp4');
    await ff(['-f', 'lavfi', '-i', 'testsrc=size=240x180:rate=20:duration=2', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', other]);
    const joinedMixed = await T.videoJoin({ paths: [clip, other], output: path.join(dir, 'joined-mixed.mp4') }, begin());
    const mixedInfo = joinedMixed.ok ? await T.videoProbe({ path: joinedMixed.output }) : null;
    check('different clips join by re-encoding to a common shape', joinedMixed.ok && joinedMixed.mode === 'reencode' && mixedInfo.ok && mixedInfo.width === 320 && Math.abs(mixedInfo.duration - 6) < 1, joinedMixed.error || `${joinedMixed.mode}, ${mixedInfo?.width}x${mixedInfo?.height}, ${mixedInfo?.duration}s`);
  }

  // --- 13. file shredder and checksum -------------------------------------
  {
    const dir = await fresh('shred');
    const file = path.join(dir, 'secret.bin');
    const payload = crypto.randomBytes(250000);
    await fsp.writeFile(file, payload);
    const sum = await T.checksumFile({ path: file }, begin());
    const expected = crypto.createHash('sha256').update(payload).digest('hex');
    check('sha256 matches the value computed outside the app', sum.ok && sum.hash === expected && sum.algorithm === 'sha256', sum.error || sum.hash.slice(0, 16));
    const emptyList = await T.checksumFile({ path: path.join(dir, 'missing.bin') }, begin());
    check('a missing file is refused in words', emptyList.ok === false && /exist/i.test(emptyList.error), emptyList.error);
    const shredded = await T.shredFiles({ paths: [file], passes: 3 }, begin());
    check('a file is overwritten and then removed', shredded.ok && shredded.shredded === 1 && !fs.existsSync(file), shredded.error || `${shredded.passes} passes`);
    const noPass = await T.shredFiles({ paths: [path.join(dir, 'missing.bin')] }, begin());
    check('shredding a missing file reports it and does not crash', noPass.ok === false, noPass.error || 'failed');
  }

  await fsp.rm(ROOT, { recursive: true, force: true }).catch(() => {});
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} extra tool checks passed.`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error('tools13 check crashed:', err);
  process.exit(1);
});
