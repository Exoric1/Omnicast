'use strict';

/**
 * Omnicast 1.4 checks without a window.
 *
 * Covers the rules that are easy to break silently:
 *   - conversion targets: only formats the file, and every file in a mixed
 *     selection, can really reach;
 *   - the inspector scan: true type over a lying extension, writer, metadata,
 *     safety findings and previews;
 *   - settings: save, load, sanitise and reset;
 *   - conflict choices and the removed-tool/installer cleanup.
 *
 *   npm run check:1.4
 */

const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.join(__dirname, '..');
const { canConvertTo, commonTargets, targetProblem } = require('../src/core/targets');
const { inspectFile, previewFile } = require('../src/core/inspect');
const { inspect, resolveOutputPath, convertJob } = require('../src/core/convert');
const settingsStore = require('../src/core/settings');

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
}

let CRC_TABLE = null;
function crc32(buf) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let i = 0; i < 256; i += 1) {
      let c = i;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[i] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Insert a PNG tEXt chunk before IEND. */
function pngWithText(png, pairs) {
  let out = png;
  for (const [key, value] of pairs) {
    const data = Buffer.from(`${key}\0${value}`, 'latin1');
    const type = Buffer.from('tEXt', 'latin1');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([type, data])), 0);
    const chunk = Buffer.concat([len, type, data, crc]);
    const iend = out.lastIndexOf(Buffer.from('IEND', 'latin1')) - 4;
    out = Buffer.concat([out.subarray(0, iend), chunk, out.subarray(iend)]);
  }
  return out;
}

async function main() {
  const TMP = path.join(os.tmpdir(), `omnicast-v14-${process.pid}`);
  await fsp.rm(TMP, { recursive: true, force: true });
  await fsp.mkdir(TMP, { recursive: true });

  // -------------------------------------------------------------------------
  // 1. conversion targets: intersection for a mixed selection
  // -------------------------------------------------------------------------
  {
    const pngItem = {
      name: 'photo.png',
      targets: [
        { ext: 'jpg', label: 'JPEG', cat: 'image' },
        { ext: 'pdf', label: 'PDF', cat: 'doc' },
        { ext: 'webp', label: 'WebP', cat: 'image' },
      ],
    };
    const txtItem = {
      name: 'notes.txt',
      targets: [
        { ext: 'pdf', label: 'PDF', cat: 'doc' },
        { ext: 'md', label: 'Markdown', cat: 'text' },
      ],
    };
    const both = commonTargets([pngItem, txtItem]);
    check('a mixed selection offers only formats every file supports', both.length === 1 && both[0].ext === 'pdf', both.map((t) => t.ext).join(', '));
    check('a single file keeps only its own real targets', canConvertTo(pngItem, 'webp') && !canConvertTo(pngItem, 'md') && commonTargets([pngItem]).length === 3);
    check('an impossible target is reported with the files that block it', /notes\.txt/.test(targetProblem([pngItem, txtItem], 'jpg')) && targetProblem([pngItem, txtItem], 'pdf') === '');
    check('an empty selection offers nothing and says why', commonTargets([]).length === 0 && /no files/i.test(targetProblem([], 'jpg')));
    check('a missing choice is reported', /choose a format/i.test(targetProblem([pngItem], '')));
  }

  // Real inspected files: every common target is in both files' lists.
  {
    const sharp = require('sharp');
    const pngPath = path.join(TMP, 'real.png');
    const txtPath = path.join(TMP, 'real.txt');
    await sharp({ create: { width: 20, height: 20, channels: 4, background: { r: 20, g: 40, b: 60, alpha: 1 } } })
      .png()
      .toFile(pngPath);
    await fsp.writeFile(txtPath, 'A short real text file.\n');
    const pngInfo = inspect(pngPath);
    const txtInfo = inspect(txtPath);
    const common = commonTargets([pngInfo, txtInfo]);
    check(
      'real files share only the formats both can reach',
      common.length > 0 && common.every((t) => canConvertTo(pngInfo, t.ext) && canConvertTo(txtInfo, t.ext)),
      `${common.length} common: ${common.slice(0, 5).map((t) => t.ext).join(', ')}`
    );
    const onlyPng = pngInfo.targets.find((t) => !canConvertTo(txtInfo, t.ext));
    check(
      'a format only one file can reach is not in the mixed list',
      !onlyPng || !common.some((t) => t.ext === onlyPng.ext),
      onlyPng ? `.${onlyPng.ext} stays out` : 'all overlap'
    );
  }

  // -------------------------------------------------------------------------
  // 2. inspect scan
  // -------------------------------------------------------------------------
  {
    const sharp = require('sharp');
    const base = await sharp({ create: { width: 64, height: 40, channels: 4, background: { r: 120, g: 80, b: 30, alpha: 1 } } })
      .png()
      .toBuffer();
    const pngPath = path.join(TMP, 'picture.png');
    await fsp.writeFile(pngPath, pngWithText(base, [['Software', 'PaintTest 1.0'], ['Author', 'Test Author']]));
    const info = await inspectFile(pngPath);
    check(
      'an image scan reads its true type, size and resolution',
      info.trueFormat === 'png' && info.width === 64 && info.height === 40 && Boolean(info.sizeText),
      `${info.trueFormat} ${info.width}×${info.height}`
    );
    check(
      'the program that wrote the image is read from its embedded metadata',
      info.writer === 'PaintTest 1.0' && /embedded|metadata/i.test(info.writerSource),
      `${info.writer} (${info.writerSource})`
    );
    check(
      'an image scan says it has no text and shows a clear safety line',
      info.hasText === false && info.safety.level === 'clear' && /no macros/i.test(info.safety.line),
      info.safety.line
    );
    check('an image scan reports its dates and found-by source', Boolean(info.foundBy && info.modified), `${info.foundBy}; ${info.modified}`);
    const preview = await previewFile(pngPath);
    check('the File tab gets a real image thumbnail', preview.ok && preview.kind === 'image' && /^data:image\/jpeg;base64,/.test(preview.dataUrl));
  }

  {
    // Plain text pretending to be a PDF.
    const lied = path.join(TMP, 'not-really.pdf');
    await fsp.writeFile(lied, 'Hello from plain text.\nThis is the second line.\n');
    const info = await inspectFile(lied);
    check(
      'a lying extension is caught by the contents',
      info.trueFormat === 'txt' && info.extensionMismatch === true && /\.pdf/.test(info.typeSummary) && /wrong/i.test(info.typeSummary),
      info.typeSummary
    );
    check(
      'plain text is found by its readable text, has text and is clear',
      /readable text|signature|structure/i.test(info.foundBy) && info.hasText === true && info.safety.level === 'clear',
      `${info.foundBy}; ${info.textNote}`
    );
    check('the scan keeps a text preview but leaves raw bytes in detail', /Hello from plain text/.test(info.preview || '') && typeof info.head === 'string' && info.head.length > 0);
  }

  {
    // HTML with a script and a link: the safety line must warn in plain words.
    const html = path.join(TMP, 'page.html');
    await fsp.writeFile(html, '<html><body><script>alert(1)</script><a href="https://example.com/x">go</a><p>Some readable words.</p></body></html>');
    const info = await inspectFile(html);
    check(
      'HTML scripts and links are found and named in the safety line',
      info.trueFormat === 'html' &&
        info.findings.scripts === true &&
        info.findings.links === true &&
        info.safety.level === 'danger' &&
        /script/i.test(info.safety.line) &&
        /link/i.test(info.safety.line),
      info.safety.line
    );
    check('HTML with script and links is marked as unsafe and has text', info.safety.level === 'danger' && info.hasText === true);
  }

  {
    // A Word file with a macro part and an external link.
    const JSZip = require('jszip');
    const zip = new JSZip();
    zip.file('[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
    zip.file('word/document.xml', '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Hello from a Word file</w:t></w:r></w:p></w:body></w:document>');
    zip.file('docProps/app.xml', '<?xml version="1.0"?><Properties><Application>Test Word Writer</Application><Pages>3</Pages></Properties>');
    zip.file('docProps/core.xml', '<?xml version="1.0"?><cp:coreProperties><dc:creator>Test Author</dc:creator></cp:coreProperties>');
    zip.file('word/vbaProject.bin', Buffer.from('macro bytes'));
    zip.file('word/_rels/document.xml.rels', '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com/x" TargetMode="External"/></Relationships>');
    const docx = path.join(TMP, 'macro.docx');
    await fsp.writeFile(docx, await zip.generateAsync({ type: 'nodebuffer' }));
    const info = await inspectFile(docx);
    check(
      'a Word scan reads pages, text and the program that wrote it',
      info.trueFormat === 'docx' && info.pages === 3 && info.hasText === true && info.writer === 'Test Word Writer',
      `${info.trueFormat}, ${info.pages} pages, ${info.writer}`
    );
    check(
      'macros and external links inside an Office file raise a plain warning',
      info.findings.macros === true && info.findings.links === true && info.safety.level === 'danger' && /macro/i.test(info.safety.line) && /link/i.test(info.safety.line),
      info.safety.line
    );
  }

  {
    const { PDFDocument, StandardFonts } = require('pdf-lib');
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    doc.setCreator('Test PDF Writer');
    doc.setTitle('Scan Test PDF');
    for (let i = 0; i < 2; i += 1) {
      const page = doc.addPage([300, 400]);
      page.drawText(`Page ${i + 1} readable words`, { x: 24, y: 350, size: 12, font });
    }
    const pdfPath = path.join(TMP, 'scan.pdf');
    await fsp.writeFile(pdfPath, await doc.save());
    const info = await inspectFile(pdfPath);
    check(
      'a PDF scan reads pages, text, title and writer',
      info.trueFormat === 'pdf' && info.pages === 2 && info.hasText === true && info.title === 'Scan Test PDF' && /Test PDF Writer/.test(info.writer),
      `${info.pages} pages, writer ${info.writer}, text ${info.hasText}`
    );
    check('a clean PDF gets a clear safety line and PDF targets', info.safety.level === 'clear' && info.targets.some((t) => t.ext === 'txt') && info.targets.some((t) => t.ext === 'png'));
  }

  {
    let handled = false;
    let detail = '';
    try {
      const missing = await inspectFile(path.join(TMP, 'no-such-file.bin'));
      handled = Boolean(missing) && !missing.trueFormat && missing.sizeText === '0 B';
      detail = `unknown type, ${missing.sizeText}`;
    } catch (err) {
      handled = /ENOENT|no such file|not exist/i.test(err.message);
      detail = err.message;
    }
    check('a missing file is reported safely instead of crashing the app', handled, detail || 'handled');
  }

  // -------------------------------------------------------------------------
  // 3. settings: persistence, sanitising, reset and conflict choices
  // -------------------------------------------------------------------------
  {
    const userData = path.join(TMP, 'userdata');
    const defaults = settingsStore.defaults();
    const wanted = {
      ...defaults,
      defaultOutputDir: path.join(TMP, 'out'),
      askWhereToSave: true,
      conflictBehavior: 'ask',
      imageQuality: 74,
      pdfCompression: 'small',
      keepExif: true,
      minimizeToTray: true,
      showUpdatePrompt: false,
      textEncoding: 'utf16le',
      lineEnding: 'crlf',
      concurrency: 4,
    };
    const saved = await settingsStore.save(userData, wanted);
    const loaded = await settingsStore.load(userData);
    check(
      'every preference saves and loads between launches',
      loaded.problem === null &&
        loaded.data.defaultOutputDir === wanted.defaultOutputDir &&
        loaded.data.askWhereToSave === true &&
        loaded.data.conflictBehavior === 'ask' &&
        loaded.data.imageQuality === 74 &&
        loaded.data.pdfCompression === 'small' &&
        loaded.data.keepExif === true &&
        loaded.data.minimizeToTray === true &&
        loaded.data.showUpdatePrompt === false &&
        loaded.data.textEncoding === 'utf16le' &&
        loaded.data.lineEnding === 'crlf' &&
        loaded.data.concurrency === 4,
      JSON.stringify({
        quality: loaded.data.imageQuality,
        pdf: loaded.data.pdfCompression,
        conflict: loaded.data.conflictBehavior,
        tray: loaded.data.minimizeToTray,
      })
    );
    check('saved settings are kept on disk as JSON', JSON.parse(await fsp.readFile(path.join(userData, settingsStore.FILE), 'utf8')).imageQuality === 74 && saved.imageQuality === 74);

    const dirty = settingsStore.sanitise({
      conflictBehavior: 'explode',
      imageQuality: 999,
      pdfCompression: 'tiny',
      keepExif: 'yes',
      askWhereToSave: 1,
      minimizeToTray: 'nope',
      showUpdatePrompt: 'always',
      concurrency: 500,
      textEncoding: 'utf99',
      lineEnding: 'mixed',
      defaultOutputDir: 42,
    });
    check(
      'bad stored values fall back to safe settings',
      dirty.conflictBehavior === 'rename' &&
        dirty.imageQuality === 100 &&
        dirty.pdfCompression === 'high' &&
        dirty.keepExif === false &&
        dirty.askWhereToSave === false &&
        dirty.minimizeToTray === false &&
        dirty.showUpdatePrompt === true &&
        dirty.concurrency === 8 &&
        dirty.textEncoding === 'utf8' &&
        dirty.lineEnding === 'lf' &&
        dirty.defaultOutputDir === '',
      `quality ${dirty.imageQuality}, concurrency ${dirty.concurrency}`
    );
    check('the low end of image quality is clamped too', settingsStore.sanitise({ imageQuality: 1 }).imageQuality === 50);

    const reset = await settingsStore.save(userData, settingsStore.defaults());
    const afterReset = (await settingsStore.load(userData)).data;
    check(
      'reset returns every preference to its default',
      reset.defaultOutputDir === '' &&
        reset.askWhereToSave === false &&
        reset.conflictBehavior === 'rename' &&
        reset.imageQuality === 90 &&
        reset.pdfCompression === 'high' &&
        reset.keepExif === false &&
        reset.minimizeToTray === false &&
        reset.showUpdatePrompt === true &&
        afterReset.imageQuality === 90
    );

    const corruptDir = path.join(TMP, 'corrupt');
    await fsp.mkdir(corruptDir, { recursive: true });
    await fsp.writeFile(path.join(corruptDir, settingsStore.FILE), '{ not json');
    const corrupt = await settingsStore.load(corruptDir);
    check('a corrupt settings file falls back to defaults with a problem note', corrupt.data.imageQuality === 90 && Boolean(corrupt.problem));
  }

  {
    const dir = path.join(TMP, 'conflict');
    await fsp.mkdir(dir, { recursive: true });
    const input = path.join(dir, 'source.txt');
    const existing = path.join(dir, 'source.md');
    await fsp.writeFile(input, 'new');
    await fsp.writeFile(existing, 'old');
    const total = await fsp.stat(existing).then((s) => s.size);

    const overwritten = await resolveOutputPath(input, 'md', { conflictPolicy: 'ask', onConflict: async () => 'overwrite' });
    check('conflict "ask" can choose overwrite', overwritten === existing);
    let skipped = null;
    try {
      await resolveOutputPath(input, 'md', { conflictPolicy: 'ask', onConflict: async () => 'skip' });
    } catch (err) {
      skipped = err;
    }
    check('conflict "ask" can choose skip', skipped && skipped.code === 'SKIP_EXISTING');
    const numbered = await resolveOutputPath(input, 'md', { conflictPolicy: 'ask', onConflict: async () => 'keep-both' });
    check('conflict "ask" can keep both by adding a number', numbered === path.join(dir, 'source (1).md'));
    const renamed = await resolveOutputPath(input, 'md', { conflictPolicy: 'rename' });
    check('conflict "add a number" never overwrites', renamed === numbered);
    const forced = await resolveOutputPath(input, 'md', { conflictPolicy: 'overwrite' });
    check('conflict "overwrite" targets the existing file', forced === existing && total > 0);
  }

  // -------------------------------------------------------------------------
  // 3b. the preference values really change conversion output
  // -------------------------------------------------------------------------
  {
    const sharp = require('sharp');
    const dir = path.join(TMP, 'options');
    await fsp.mkdir(dir, { recursive: true });
    const photo = path.join(dir, 'photo.jpg');
    await sharp({ create: { width: 400, height: 300, channels: 3, background: { r: 130, g: 90, b: 50 } } })
      .jpeg({ quality: 90 })
      .withMetadata({ orientation: 6 })
      .toFile(photo);

    const stripped = await convertJob({
      inputPath: photo,
      targetFormat: 'jpg',
      outputDir: path.join(dir, 'strip'),
      conflictPolicy: 'rename',
      options: { quality: 85, keepMetadata: false },
    });
    const kept = await convertJob({
      inputPath: photo,
      targetFormat: 'jpg',
      outputDir: path.join(dir, 'keep'),
      conflictPolicy: 'rename',
      options: { quality: 85, keepMetadata: true },
    });
    const stripMeta = await sharp(stripped.primary).metadata();
    const keepMeta = await sharp(kept.primary).metadata();
    check('the keep-metadata setting really keeps or drops EXIF', !stripMeta.exif && Boolean(keepMeta.exif), `off: ${Boolean(stripMeta.exif)}, on: ${Boolean(keepMeta.exif)}`);

    const noisy = Buffer.alloc(400 * 300 * 3);
    for (let i = 0; i < noisy.length; i += 1) noisy[i] = ((i * 2654435761) >>> 24) & 255;
    const pic = path.join(dir, 'noise.png');
    await sharp(noisy, { raw: { width: 400, height: 300, channels: 3 } }).png().toFile(pic);
    const high = await convertJob({ inputPath: pic, targetFormat: 'pdf', outputDir: path.join(dir, 'high'), conflictPolicy: 'overwrite', options: { pdfCompression: 'high' } });
    const balanced = await convertJob({ inputPath: pic, targetFormat: 'pdf', outputDir: path.join(dir, 'balanced'), conflictPolicy: 'overwrite', options: { pdfCompression: 'balanced' } });
    const small = await convertJob({ inputPath: pic, targetFormat: 'pdf', outputDir: path.join(dir, 'small'), conflictPolicy: 'overwrite', options: { pdfCompression: 'small' } });
    const sizes = [high, balanced, small].map((r) => fs.statSync(r.primary).size);
    check(
      'the PDF compression setting changes the written PDF',
      sizes[0] !== sizes[1] && sizes[0] !== sizes[2] && sizes[2] < sizes[1],
      `high ${sizes[0]}, balanced ${sizes[1]}, small ${sizes[2]} bytes`
    );
  }

  // -------------------------------------------------------------------------
  // 4. removed tools, hidden update source, About and installer cleanup
  // -------------------------------------------------------------------------
  {
    const html = await fsp.readFile(path.join(ROOT, 'src/renderer/index.html'), 'utf8');
    const js = await fsp.readFile(path.join(ROOT, 'src/renderer/app.js'), 'utf8');
    const main = await fsp.readFile(path.join(ROOT, 'src/main/index.js'), 'utf8');
    const preload = await fsp.readFile(path.join(ROOT, 'src/main/preload.js'), 'utf8');
    const update = await fsp.readFile(path.join(ROOT, 'src/main/update.js'), 'utf8');
    const pkg = JSON.parse(await fsp.readFile(path.join(ROOT, 'package.json'), 'utf8'));
    const releaseAssets = await fsp.readFile(path.join(ROOT, 'scripts/release-assets.js'), 'utf8');
    const forbiddenIds = [
      'sim-modal',
      'resize-modal',
      'kneeboard-modal',
      'rename-modal',
      'dup-modal',
      'archive-modal',
      'checksum-modal',
      'shortcuts-modal',
      'dep-list',
    ];
    const leftovers = forbiddenIds.filter((id) => html.includes(`id="${id}"`) || js.includes(`$('${id}')`));
    check('removed tool panels, shortcuts and the status block are gone', leftovers.length === 0, leftovers.join(', ') || 'none');
    check(
      'the Tools menu keeps only PDF, picture, bundle and document tools',
      /id="nav-tools-menu"[\s\S]*?PDF toolkit[\s\S]*?Picture toolkit[\s\S]*?Many files[\s\S]*?Documents/.test(html) &&
        !/Sim toolkit|Livery resizer|Kneeboard builder|Find duplicates|Archive tool|Checksum checker|Keyboard shortcuts/i.test(html),
      'menu cleaned'
    );
    const removedBridge = ['scanSim', 'resizeImages', 'buildKneeboard', 'renamePreview', 'findDuplicates', 'archiveCreate', 'checksums', 'openShortcuts'].filter(
      (name) => main.includes(name) || preload.includes(name) || js.includes(name)
    );
    check('removed tool handlers and bridge calls are gone from code', removedBridge.length === 0, removedBridge.join(', ') || 'none');
    check(
      'the File tab is not a duplicate add/start panel',
      !/id="btn-file-tab-add"|id="btn-file-tab-convert"/.test(html) && html.includes('id="file-tab-list"') && js.includes('previewFile(')
    );
    const aboutJs = js.slice(js.indexOf('function openAbout()'), js.indexOf('function wireAbout()'));
    const aboutHtml = html.slice(html.indexOf('id="about-modal"'), html.indexOf('id="inspect-modal"'));
    check(
      'the About dialog has no Windows build number or Electron line',
      !/Electron \$\{|electronVersion|process\.versions\.electron/i.test(js) &&
        !/Windows build/i.test(aboutJs) &&
        !/electron/i.test(aboutHtml) &&
        !/windows build/i.test(aboutHtml),
      'about clean'
    );
    check('the update source stays hidden in the UI', !/Exoric1|github\.com/i.test(html) && !/Exoric1|github\.com/i.test(js));
    check(
      'the Mac update prompt says the new version was downloaded and is opening now',
      /downloaded and is opening now/.test(js) && !/Install Omnicast\.command/.test(js) && !/Install Omnicast\.command/.test(update)
    );
    check(
      'the disk image build no longer ships the Mac helper or READ ME',
      pkg.build.dmg.contents.length === 2 &&
        !pkg.build.dmg.contents.some((c) => /Install Omnicast|READ ME/.test(c.path || c.name || '')) &&
        !fs.existsSync(path.join(ROOT, 'build/Install Omnicast.command')) &&
        !fs.existsSync(path.join(ROOT, 'build/READ ME.txt'))
    );
    check(
      'the Mac build check expects both old files to be absent',
      /no longer ships the old Install Omnicast\.command helper/.test(await fsp.readFile(path.join(ROOT, 'scripts/verify-mac-build.js'), 'utf8')) &&
        /no longer ships READ ME\.txt/.test(await fsp.readFile(path.join(ROOT, 'scripts/verify-mac-build.js'), 'utf8'))
    );
    check(
      'the release body gives first-download macOS and Windows SmartScreen steps in plain words',
      /More info/.test(releaseAssets) &&
        /Run anyway/.test(releaseAssets) &&
        /Right-click \(or Control-click\)/.test(releaseAssets) &&
        /Open Anyway/.test(releaseAssets) &&
        !/Install Omnicast\.command/.test(releaseAssets.replace(/const helper[^\n]*/g, ''))
    );
    check('the release check script is wired into package.json', pkg.scripts['check:1.4'] === 'node scripts/v14-check.js' && pkg.version === '1.5.0');
  }

  await fsp.rm(TMP, { recursive: true, force: true }).catch(() => {});
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} v1.4 checks passed.`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error('v1.4 check crashed:', err);
  process.exit(1);
});
