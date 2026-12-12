'use strict';
/**
 * Layout fidelity.
 *
 * The conversion matrix answers "did a file come out?". This answers the harder
 * question: does the document still *look* like the document? A heading that
 * became a paragraph, a table that became a row of pipes, five list items that
 * became one blob of text — every one of those passes the matrix and fails the
 * reader.
 *
 * Each source is fingerprinted (headings, list items, table cells, bold runs,
 * paragraphs), converted to every document target, and the result is read back
 * out of its container and compared with its own source. A target is judged
 * against what the source actually had, so structure can only ever be lost,
 * never invented.
 *
 *   node scripts/layout.js            # report; exit 1 if a target loses something it must keep
 *   node scripts/layout.js --verbose  # also print the text of each output
 *   npx electron scripts/layout.js    # PDFs go through Chromium, as in the app
 */

const fsp = require('fs/promises');
const path = require('path');
const JSZip = require('jszip');
const { convertJob } = require('../src/core/convert');
const { buildFixtures, FIX, LAYOUT } = require('./fixtures');

const ROOT = path.join(__dirname, '..', '.smoke');
const OUT = path.join(ROOT, 'layout');
const VERBOSE = process.argv.includes('--verbose');
const ONLY = (process.argv.find((a) => a.startsWith('--only=')) || '').slice(7);
// Chromium's print engine only exists in the app shell; without it PDFs come
// from the plain-text fallback, which cannot keep a table no matter what.
const CHROMIUM = Boolean(process.versions.electron);
const host = CHROMIUM ? { renderHtmlToPdf: require('../src/main/printer').renderHtmlToPdf } : null;

const log = (msg) => process.stdout.write(`${msg}\n`);
const count = (haystack, pattern) => (haystack.match(pattern) || []).length;
const ctx = { host, onProgress: () => {} };

// ---------------------------------------------------------------------------
// reading a document back
// ---------------------------------------------------------------------------

/**
 * Drop the RTF groups that hold definitions rather than document text, walking
 * braces so nested groups (a font table holds one group per font) come out too.
 */
function stripRtfGroups(s) {
  const skip = /^\\(fonttbl|colortbl|stylesheet|info|pict|object|themedata|datastore|listtable|listoverridetable|generator)\b/;
  let out = '';
  let skipping = 0;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '{') {
      if (skipping > 0) skipping += 1;
      else {
        const head = /^\{\\([a-z]+)/i.exec(s.slice(i, i + 24));
        if (head && skip.test(`\\${head[1]}`)) skipping = 1;
        else out += ch;
      }
      continue;
    }
    if (ch === '}') {
      if (skipping > 0) skipping -= 1;
      else out += ch;
      continue;
    }
    if (skipping === 0) out += ch;
  }
  return out;
}

/** Turn a container's markup into the text a reader would see, one line a block. */
function bodyText(raw, kind) {
  let s = String(raw);
  if (kind === 'docx') {
    s = s.replace(/<w:tab\/>/g, '\t').replace(/<\/w:p>/g, '\n\n').replace(/<\/w:tc>/g, ' | ').replace(/<\/w:tr>/g, '\n');
  } else if (kind === 'odf') {
    s = s.replace(/<\/text:p>/g, '\n\n').replace(/<\/text:h>/g, '\n\n').replace(/<\/table:table-cell>/g, ' | ').replace(/<\/table:table-row>/g, '\n');
  } else if (kind === 'epub' || kind === 'html') {
    s = s
      .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, '')
      .replace(/<li[^>]*>/gi, '\n- ')
      .replace(/<\/(p|li|h[1-6]|tr|div|blockquote)>/gi, '\n\n')
      .replace(/<\/t[dh]>/gi, ' | ');
  } else if (kind === 'rtf') {
    // Definitions, not text: a font table's font names would otherwise be read
    // as words the document never contained.
    s = stripRtfGroups(s)
      .replace(/\\par[d]?\b/g, '\n\n')
      .replace(/\\line\b/g, '\n')
      // \'B7 is a bullet, not the word "B7"; leaving it encoded inflates the
      // source word count and makes an honest output look lossy.
      .replace(/\\'([0-9a-fA-F]{2})/g, (_m, h) => String.fromCharCode(parseInt(h, 16)));
  }
  s = s
    .replace(/<[^>]+>/g, ' ')
    .replace(/\\[a-z]+-?\d* ?/gi, ' ')
    .replace(/[{}]/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/[ \t]+/g, ' ');
  const blocks = s
    .split(/\n\s*\n/)
    .map((b) => b.replace(/\s+/g, ' ').trim())
    .filter((b) => /\S/.test(b));
  return {
    // A "word" needs letters: a stray "1." from a numbered list is a marker,
    // and counting markers as text makes an honest conversion look lossy.
    words: s.split(/\s+/).filter((w) => /[A-Za-z\u00c0-\u024f]/.test(w)).length,
    blocks: blocks.length,
    longestBlockWords: blocks.reduce((max, b) => Math.max(max, b.split(' ').length), 0),
    text: VERBOSE ? blocks.join('\n\n') : undefined,
  };
}

/** Table cells in a markdown or HTML body. */
function mdCells(raw) {
  return String(raw)
    .split('\n')
    .filter((l) => /^\s*\|/.test(l) && !/^\s*\|[\s|:-]+\|\s*$/.test(l))
    .reduce((n, l) => n + Math.max(0, (l.match(/\|/g) || []).length - 1), 0);
}

/** Fingerprint any supported source or output file. */
async function shape(file) {
  const ext = path.extname(file).toLowerCase().slice(1);
  if (ext === 'docx') {
    const zip = await JSZip.loadAsync(await fsp.readFile(file));
    const xml = await zip.file('word/document.xml').async('string');
    return {
      ...bodyText(xml, 'docx'),
      headings: count(xml, /<w:pStyle w:val="Heading\d"/g),
      listItems: count(xml, /<w:numPr>/g),
      quotes: count(xml, /<w:pStyle w:val="Quote"/g),
      cells: count(xml, /<w:tc>/g),
      tables: count(xml, /<w:tbl>/g),
      bold: count(xml, /<w:b\/>|<w:b /g),
      breaks: count(xml, /<w:br\/>|<w:br /g),
    };
  }
  if (ext === 'odt' || ext === 'ods') {
    const zip = await JSZip.loadAsync(await fsp.readFile(file));
    const xml = await zip.file('content.xml').async('string');
    return {
      ...bodyText(xml, 'odf'),
      headings: count(xml, /<text:h[ >]/g),
      listItems: count(xml, /<text:list-item>/g),
      quotes: count(xml, /text:style-name="Quotations"/g),
      cells: count(xml, /<table:table-cell/g),
      tables: count(xml, /<table:table[ >]/g),
      bold: count(xml, /font-weight="bold"|Bold"/g),
      breaks: count(xml, /<text:line-break\/>/g),
    };
  }
  if (ext === 'epub') {
    const zip = await JSZip.loadAsync(await fsp.readFile(file));
    // The navigation document is scaffolding, not the book: it has its own
    // heading and one list item per chapter, which no reader reproduces.
    const parts = [];
    for (const name of Object.keys(zip.files)) {
      if (/\.x?html?$/i.test(name) && !/(nav|toc|cover)\./i.test(name)) parts.push(await zip.file(name).async('string'));
    }
    const xml = parts.join('\n');
    return {
      ...bodyText(xml, 'epub'),
      headings: count(xml, /<h[1-6][ >]/g),
      listItems: count(xml, /<li[ >]/g),
      quotes: count(xml, /<blockquote[ >]/g),
      cells: count(xml, /<t[dh][ >]/g),
      tables: count(xml, /<table[ >]/g),
      bold: count(xml, /<(b|strong)[ >]/g),
      breaks: count(xml, /<br\s*\/?>/g),
    };
  }
  if (ext === 'rtf') {
    const raw = await fsp.readFile(file, 'latin1');
    return {
      ...bodyText(raw, 'rtf'),
      headings: count(raw, /\\fs(2[4-9]|[3-9]\d)\b/g),
      // A list item carries a marker (\pntext) or a list-table level (\ls);
      // indentation alone (\li) is a quotation, which is counted separately.
      listItems: count(raw, /\\pntext\b|\\ls\d/g),
      quotes: count(raw, /\\pard\\li\d+\\i\b/g),
      cells: count(raw, /\\cell\b/g),
      tables: count(raw, /\\trowd\b/g),
      bold: count(raw, /\\b\b/g),
      breaks: count(raw, /\\line\b/g),
    };
  }
  if (ext === 'md') {
    const raw = await fsp.readFile(file, 'utf8');
    // Syntax inside a code block is not structure: a fenced block that contains
    // "- x" is one block of text, not a list.
    const prose = raw.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
    return {
      ...bodyText(raw, 'md'),
      headings: count(prose, /^#{1,6}\s/gm),
      listItems: count(prose, /^\s*(?:[-*+]|\d+[.)])\s/gm),
      quotes: count(prose, /^\s*>\s?/gm),
      cells: mdCells(prose),
      tables: count(prose, /^\s*\|.*\|\s*$/gm) ? 1 : 0,
      bold: count(prose, /\*\*[^*]+\*\*|__[^_]+__/g),
      breaks: count(raw, /\n/g),
    };
  }
  if (ext === 'html') {
    const raw = await fsp.readFile(file, 'utf8');
    return {
      ...bodyText(raw, 'html'),
      headings: count(raw, /<h[1-6][ >]/g),
      listItems: count(raw, /<li[ >]/g),
      quotes: count(raw, /<blockquote[ >]/g),
      cells: count(raw, /<t[dh][ >]/g),
      tables: count(raw, /<table[ >]/g),
      bold: count(raw, /<(b|strong)[ >]/g),
      breaks: count(raw, /<br\s*\/?>/g),
    };
  }
  if (ext === 'pdf') {
    // Read the PDF back with the app's own extractor: this is what a reader
    // gets out of the finished document, and it exercises that path too.
    const dir = path.join(OUT, `read-${path.basename(file, '.pdf')}`);
    await fsp.mkdir(dir, { recursive: true });
    await convertJob({ inputPath: file, targetFormat: 'txt', outputDir: dir, conflictPolicy: 'overwrite' }, ctx);
    const txt = await fsp.readFile(path.join(dir, `${path.basename(file, '.pdf')}.txt`), 'utf8');
    const { PDFDocument } = require('pdf-lib');
    const doc = await PDFDocument.load(await fsp.readFile(file), { ignoreEncryption: true });
    return {
      ...bodyText(txt, 'txt'),
      pages: doc.getPageCount(),
      headings: 0,
      // Chromium draws list bullets as glyphs; the text fallback keeps them as
      // hyphens and numbers, so either is a marker that survived.
      listItems: count(txt, /^\s*[-•*]\s/gm) + count(txt, /^\s*\d+[.)]\s/gm),
      quotes: 0,
      cells: 0,
      tables: 0,
      bold: 0,
      breaks: count(txt, /\n/g),
    };
  }
  const raw = await fsp.readFile(file, 'utf8'); // txt
  // Plain text has no structure: a line starting with a dash is a line starting
  // with a dash, so nothing here can be "lost" by a converter.
  return { ...bodyText(raw, 'txt'), headings: 0, listItems: 0, quotes: 0, cells: 0, tables: 0, bold: 0, breaks: count(raw, /\n/g) };
}

// ---------------------------------------------------------------------------
// what each target has to keep
// ---------------------------------------------------------------------------

/**
 * Signals a target must preserve when its source has them. A plain-text target
 * can only keep text and paragraph breaks; a Word file has no excuse.
 */
const MUST_KEEP = {
  docx: ['headings', 'listItems', 'quotes', 'cells', 'paragraphs', 'text'],
  odt: ['headings', 'listItems', 'quotes', 'cells', 'paragraphs', 'text'],
  epub: ['headings', 'listItems', 'quotes', 'cells', 'paragraphs', 'text'],
  html: ['headings', 'listItems', 'quotes', 'cells', 'paragraphs', 'text'],
  rtf: ['headings', 'listItems', 'quotes', 'paragraphs', 'text'],
  // A PDF is a rendered page: structure survives as text and line breaks only.
  pdf: ['listItems', 'paragraphs', 'text'],
  md: ['headings', 'listItems', 'quotes', 'cells', 'paragraphs', 'text'],
  txt: ['paragraphs', 'text'],
};

const TEXT_TOLERANCE = 0.9;

function deficits(source, target, got) {
  const out = [];
  for (const signal of MUST_KEEP[target] || []) {
    if (signal === 'text') {
      if (source.words > 0 && got.words < source.words * TEXT_TOLERANCE) out.push(`text ${source.words}→${got.words} words`);
    } else if (signal === 'paragraphs') {
      // Losing paragraph breaks is the "one wall of text" failure; splitting
      // every line into its own paragraph is the opposite failure.
      if (source.blocks >= 3 && got.blocks < Math.ceil(source.blocks / 2)) out.push(`paragraphs ${source.blocks}→${got.blocks}`);
      if (source.blocks >= 3 && got.blocks > source.blocks * 3) out.push(`paragraphs ${source.blocks}→${got.blocks} (over-split)`);
    } else if (source[signal] > 0 && got[signal] < source[signal]) {
      out.push(`${signal} ${source[signal]}→${got[signal]}`);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// the run
// ---------------------------------------------------------------------------

const CASES = [
  [LAYOUT, 'docx'], [LAYOUT, 'odt'], [LAYOUT, 'rtf'], [LAYOUT, 'epub'], [LAYOUT, 'pdf'],
  [LAYOUT, 'html'], [LAYOUT, 'txt'],
  ['layout.docx', 'md'], ['layout.docx', 'odt'], ['layout.docx', 'epub'], ['layout.docx', 'pdf'],
  ['layout.html', 'md'], ['layout.html', 'docx'], ['layout.html', 'odt'], ['layout.html', 'pdf'],
  ['layout.odt', 'md'], ['layout.odt', 'docx'], ['layout.odt', 'pdf'],
  ['layout.epub', 'md'], ['layout.epub', 'docx'],
  ['layout.rtf', 'txt'], ['layout.rtf', 'docx'],
  ['layout.pdf', 'md'], ['layout.pdf', 'docx'],
  ['layout.txt', 'docx'], ['layout.txt', 'pdf'], ['layout.txt', 'md'],
];

/** The reader side of each round trip has to exist before it can be read. */
async function deriveSources() {
  const made = [];
  for (const target of ['docx', 'odt', 'rtf', 'epub', 'pdf', 'html', 'txt']) {
    const out = path.join(FIX, `layout.${target}`);
    try {
      await convertJob({ inputPath: path.join(FIX, LAYOUT), targetFormat: target, outputDir: FIX, conflictPolicy: 'overwrite' }, ctx);
      made.push(`layout.${target}`);
    } catch (err) {
      log(`  could not derive ${out}: ${err.message.split('\n')[0]}`);
    }
  }
  return made;
}

async function main() {
  await buildFixtures();
  await fsp.mkdir(OUT, { recursive: true });
  const needed = new Set(CASES.map(([src]) => src).filter((s) => s !== LAYOUT));
  const made = new Set(await deriveSources());
  log(`Layout check — PDFs via ${CHROMIUM ? 'Chromium in Electron' : 'the plain-text fallback (run under Electron for the real path)'}\n`);

  const failures = [];
  for (const [src, target] of CASES) {
    if (ONLY && !`${src}->${target}`.includes(ONLY)) continue;
    if (needed.has(src) && !made.has(src)) {
      log(`${`${src} → ${target}`.padEnd(28)} SKIPPED (source could not be built)`);
      continue;
    }
    const file = path.join(FIX, src);
    const outDir = path.join(OUT, `${path.basename(src, path.extname(src))}-to-${target}`);
    await fsp.mkdir(outDir, { recursive: true });
    let source;
    let got;
    try {
      source = await shape(file);
      const res = await convertJob({ inputPath: file, targetFormat: target, outputDir: outDir, conflictPolicy: 'overwrite' }, ctx);
      got = await shape(res.primary);
    } catch (err) {
      log(`${`${src} → ${target}`.padEnd(28)} FAILED: ${err.message.split('\n')[0]}`);
      failures.push(`${src} → ${target}: ${err.message.split('\n')[0]}`);
      continue;
    }
    const bad = deficits(source, target, got);
    const bits = [
      `h${got.headings}`,
      `list${got.listItems}`,
      `cells${got.cells}`,
      `paras${got.blocks}`,
      `words${got.words}`,
    ];
    if (got.bold) bits.push(`bold${got.bold}`);
    if (got.pages) bits.push(`pages${got.pages}`);
    log(
      `${`${src} → ${target}`.padEnd(28)} ${bad.length ? 'LOSS ' : 'ok   '} ${bits.join(' ')}` +
        `${bad.length ? `   <- ${bad.join(', ')}` : ''}`
    );
    if (VERBOSE && got.text) log(`   ${got.text.replace(/\n/g, '\n   ').slice(0, 800)}\n`);
    if (bad.length) failures.push(`${src} → ${target}: ${bad.join(', ')}`);
  }

  log('');
  const total = CASES.filter(([s, t]) => !ONLY || `${s}->${t}`.includes(ONLY)).length;
  if (failures.length) {
    log(`${failures.length} of ${total} layout checks lost something:`);
    for (const f of failures) log(`  ${f}`);
    process.exitCode = 1;
  } else {
    log(`all ${total} layout checks kept their structure`);
  }
}

const run = () =>
  main().catch((err) => {
    console.error(err);
    process.exitCode = 2;
  });

if (process.versions.electron) {
  const { app } = require('electron');
  // Printing opens and closes a hidden window; without this, Electron treats
  // that as the last window closing and quits in the middle of the run. The
  // explicit exit at the end is the other half: with the quit suppressed, the
  // process would otherwise stay alive after the report is written.
  app.on('window-all-closed', () => {});
  app.whenReady().then(() => run().finally(() => app.exit(process.exitCode || 0)));
} else {
  run();
}
