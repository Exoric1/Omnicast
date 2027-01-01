'use strict';

const fsp = require('fs/promises');
const path = require('path');
const { writeText } = require('../util');
const text = require('./text');

/**
 * Office-ish document containers: Word (.docx), Excel (.xlsx), EPUB and RTF.
 *
 * docx, xlsx and epub are all zip archives with XML inside, which is why they
 * can all be handled in-process without shelling out to LibreOffice.
 */

// ---------------------------------------------------------------------------
// Word
// ---------------------------------------------------------------------------

async function docxread(input, inFmt, output, outFmt) {
  const mammoth = require('mammoth');
  const result = await mammoth.convertToHtml({ path: input }, {
    styleMap: [
      "p[style-name='Title'] => h1:fresh",
      "p[style-name='Heading 1'] => h1:fresh",
      "p[style-name='Heading 2'] => h2:fresh",
      "p[style-name='Heading 3'] => h3:fresh",
      // A quotation is a named style in Word, so the indented, italic
      // paragraph written below comes back as a blockquote rather than prose.
      "p[style-name='Quote'] => blockquote:fresh",
      "p[style-name='Intense Quote'] => blockquote:fresh",
    ],
  });
  const body = result.value || '';

  if (outFmt === 'html') {
    await writeText(output, text.wrapHtml(body));
  } else if (outFmt === 'md') {
    await writeText(output, await text.htmlToMarkdown(body));
  } else {
    await writeText(output, text.htmlToPlain(body));
  }
  return { outputPath: output };
}

async function docxwrite(input, inFmt, output, outFmt, opts) {
  const docx = require('docx');
  const raw = await fsp.readFile(input, 'utf8');

  let markdown;
  if (inFmt === 'html') markdown = await text.htmlToMarkdown(raw);
  else if (inFmt === 'md') markdown = raw;
  else markdown = raw;

  const blocks = parseBlocks(markdown, inFmt);
  const children = blocks.flatMap((b) => blockToChildren(docx, b, opts));

  const doc = new docx.Document({
    creator: opts?.author || 'Omnicast',
    title: opts?.title || path.basename(input, path.extname(input)),
    // The Quote style has to exist in styles.xml, not just be referenced: a
    // reader (mammoth included) resolves a paragraph's style through the style
    // part, and an undefined id comes back as an unnamed paragraph.
    styles: {
      paragraphStyles: [
        {
          id: 'Quote',
          name: 'Quote',
          basedOn: 'Normal',
          next: 'Normal',
          quickFormat: true,
          run: { italics: true, color: '57606A' },
          paragraph: { indent: { left: 360 } },
        },
      ],
    },
    numbering: {
      config: [
        {
          reference: 'omnicast-numbers',
          levels: [
            {
              level: 0,
              format: 'decimal',
              text: '%1.',
              alignment: 'start',
              style: { paragraph: { indent: { left: 720, hanging: 360 } } },
            },
          ],
        },
      ],
    },
    sections: [
      {
        properties: {},
        children: children.length ? children : [new docx.Paragraph('')],
      },
    ],
  });

  const buffer = await docx.Packer.toBuffer(doc);
  await fsp.writeFile(output, buffer);
  return { outputPath: output };
}

/** Split markdown (or plain text) into styled blocks. */
function parseBlocks(src, inFmt) {
  const blocks = [];
  const lines = String(src).replace(/\r\n?/g, '\n').split('\n');
  let inCode = false;
  let code = [];
  let para = [];

  // Plain text has no syntax: an asterisk or underscore there is part of the
  // words. Anything else is markdown (or HTML already turned into markdown),
  // and its markers become real emphasis runs in the writer.
  const marked = inFmt !== 'txt';
  const flushPara = () => {
    if (para.length) {
      const body = stripInlineTags(para.join(' '), marked);
      blocks.push({ style: 'p', text: body.trim(), marked });
      para = [];
    }
  };
  const flushCode = () => {
    if (code.length) {
      blocks.push({ style: 'code', text: code.join('\n') });
      code = [];
    }
  };

  if (inFmt === 'txt') {
    let buf = [];
    for (const line of lines) {
      if (line.trim() === '') {
        if (buf.length) blocks.push({ style: 'p', text: buf.join('\n') });
        buf = [];
      } else buf.push(line);
    }
    if (buf.length) blocks.push({ style: 'p', text: buf.join('\n') });
    return blocks;
  }

  for (let li = 0; li < lines.length; li += 1) {
    const line = lines[li];
    if (/^\s*```/.test(line)) {
      if (inCode) {
        flushCode();
        inCode = false;
      } else {
        flushPara();
        inCode = true;
      }
      continue;
    }
    if (inCode) {
      code.push(line);
      continue;
    }

    // A table is several lines at once, so it is read whole rather than a line
    // at a time; otherwise the pipes end up as text in the document.
    const table = readTable(lines, li);
    if (table) {
      flushPara();
      blocks.push({ style: 'table', rows: table.rows, marked });
      li = table.last;
      continue;
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flushPara();
      const level = Math.min(heading[1].length, 4);
      blocks.push({ style: `h${level}`, text: stripInlineTags(heading[2], marked), marked });
      continue;
    }

    const bullet = /^\s*[-*+]\s+(.*)$/.exec(line);
    if (bullet) {
      flushPara();
      blocks.push({ style: 'bullet', text: stripInlineTags(bullet[1], marked), marked });
      continue;
    }

    const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (numbered) {
      flushPara();
      blocks.push({ style: 'number', text: stripInlineTags(numbered[1], marked), marked });
      continue;
    }

    const quote = /^\s*>\s?(.*)$/.exec(line);
    if (quote) {
      flushPara();
      blocks.push({ style: 'quote', text: stripInlineTags(quote[1], marked), marked });
      continue;
    }

    if (/^\s*([-*_]\s*){3,}$/.test(line)) {
      flushPara();
      blocks.push({ style: 'hr' });
      continue;
    }

    if (line.trim() === '') {
      flushPara();
      continue;
    }
    para.push(line.trim());
  }
  flushPara();
  flushCode();
  return blocks;
}

/** Strip inline markdown emphasis and tags, keeping the text. */
function inline(s) {
  return String(s)
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\(([^)]*)\)/g, '$1 ($2)')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(\*|_)(.*?)\1/g, '$2')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/~~(.*?)~~/g, '$1')
    .replace(/<[^>]+>/g, '')
    .trim();
}

/** Inline HTML out of the way; markdown markers stay for the writers to read. */
function stripInlineTags(s, marked) {
  const plain = String(s).replace(/<[^>]+>/g, '');
  return marked ? plain : plain.trim();
}

/**
 * Inline markdown -> styled text runs.
 *
 * `**bold**`, `*italic*`, `` `code` `` and links are instructions to the
 * reader, not words. Every writer in this file takes runs, so the marker never
 * reaches the output as text.
 *
 * @returns {{text: string, bold?: boolean, italics?: boolean, code?: boolean}[]}
 */
function inlineRuns(s, marked = true) {
  const source = String(s ?? '');
  if (!marked) return source ? [{ text: source }] : [];
  const runs = [];
  const pattern = /!\[([^\]]*)\]\([^)]*\)|\[([^\]]+)\]\(([^)]*)\)|(\*\*|__)(.+?)\4|(\*|_)(.+?)\6|`([^`]+)`|~~(.+?)~~/g;
  let last = 0;
  let m;
  const push = (text, style) => {
    if (text) runs.push({ text, ...style });
  };
  while ((m = pattern.exec(source))) {
    push(source.slice(last, m.index), {});
    if (m[2] !== undefined) push(m[3] ? `${m[2]} (${m[3]})` : m[2], {});
    else if (m[5] !== undefined) push(m[5], { bold: true });
    else if (m[7] !== undefined) push(m[7], { italics: true });
    else if (m[8] !== undefined) push(m[8], { code: true });
    else if (m[9] !== undefined) push(m[9], {});
    last = pattern.lastIndex;
  }
  push(source.slice(last), {});
  return runs;
}

/**
 * A GFM table starting at `lines[start]`, or null when the lines are not one.
 *
 * A table needs its `---` separator row: that is what tells a real table from a
 * paragraph that happens to contain a pipe character.
 */
function readTable(lines, start) {
  const rows = [];
  let seenSeparator = false;
  let i = start;
  while (i < lines.length) {
    const line = lines[i].trim();
    if (!/^\|.*\|$/.test(line)) break;
    const cells = line.replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
    if (cells.every((c) => /^:?-{2,}:?$/.test(c))) {
      seenSeparator = true;
      i += 1;
      continue;
    }
    rows.push(cells);
    i += 1;
  }
  if (!seenSeparator || !rows.length) return null;
  return { rows, last: i - 1 };
}

/** Pad every row out to the widest one, so a table is rectangular. */
const rectangular = (rows) => {
  const width = Math.max(...rows.map((r) => r.length));
  return rows.map((r) => [...r, ...new Array(Math.max(0, width - r.length)).fill('')]);
};

/** One block -> the Word objects it needs (a table is one object, not a run). */
function blockToChildren(docx, block, opts) {
  if (block.style === 'table') return [tableToDocx(docx, block.rows, block.marked)];
  return [blockToParagraph(docx, block, opts)];
}

/** Text runs for a block: emphasis becomes real bold/italic/mono runs. */
function runsFor(docx, blockText, marked, extra = {}) {
  const { TextRun } = docx;
  const runs = inlineRuns(blockText, marked);
  return (runs.length ? runs : [{ text: '' }]).map(
    (r) =>
      new TextRun({
        text: r.text,
        bold: r.bold || extra.bold,
        italics: r.italics || extra.italics,
        color: extra.color,
        font: r.code ? 'Consolas' : 'Calibri',
        size: extra.size || 22,
      })
  );
}

function blockToParagraph(docx, block, opts) {
  const { Paragraph, TextRun, HeadingLevel, AlignmentType } = docx;
  const runs = (extra) => runsFor(docx, block.text, block.marked !== false, extra);

  switch (block.style) {
    case 'h1':
      return new Paragraph({ children: runs({ bold: true, size: 36 }), heading: HeadingLevel.HEADING_1, spacing: { before: 240, after: 120 } });
    case 'h2':
      return new Paragraph({ children: runs({ bold: true, size: 30 }), heading: HeadingLevel.HEADING_2, spacing: { before: 200, after: 100 } });
    case 'h3':
      return new Paragraph({ children: runs({ bold: true, size: 26 }), heading: HeadingLevel.HEADING_3, spacing: { before: 180, after: 80 } });
    case 'h4':
      return new Paragraph({ children: runs({ bold: true, size: 24 }), heading: HeadingLevel.HEADING_4, spacing: { before: 160, after: 80 } });
    case 'bullet':
      return new Paragraph({ children: runs({}), bullet: { level: 0 } });
    case 'number':
      return new Paragraph({ children: runs({}), numbering: { reference: 'omnicast-numbers', level: 0 } });
    case 'quote':
      return new Paragraph({
        children: runs({ italics: true, color: '57606A' }),
        style: 'Quote',
        indent: { left: 360 },
        border: { left: { style: 'single', size: 12, color: 'D0D7DE', space: 8 } },
      });
    case 'code':
      return new Paragraph({
        children: block.text.split('\n').map((line, i) => new TextRun({ text: line, font: 'Consolas', size: 18, break: i === 0 ? 0 : 1 })),
        spacing: { before: 80, after: 160 },
      });
    case 'hr':
      return new Paragraph({ children: [new TextRun({ text: '', font: 'Calibri', size: 22 })], border: { bottom: { style: 'single', size: 6, color: 'D0D7DE', space: 1 } } });
    default:
      return new Paragraph({ children: runs({}), alignment: AlignmentType.LEFT, spacing: { after: 120 } });
  }
}

/** A markdown/HTML table as a real Word table, header row shaded. */
function tableToDocx(docx, rows, marked = true) {
  const { Table, TableRow, TableCell, Paragraph, TextRun, WidthType } = docx;
  const grid = rectangular(rows);
  const cell = (text, header) =>
    new TableCell({
      shading: header ? { fill: 'F3F4F6' } : undefined,
      margins: { top: 60, bottom: 60, left: 100, right: 100 },
      children: [
        new Paragraph({
          spacing: { after: 0 },
          children: inlineRuns(text, marked).map(
            (r) =>
              new TextRun({
                text: r.text,
                bold: Boolean(header) || r.bold,
                italics: r.italics,
                font: r.code ? 'Consolas' : 'Calibri',
                size: 22,
              })
          ),
        }),
      ],
    });
  return new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    rows: grid.map((r, i) => new TableRow({ tableHeader: i === 0, children: r.map((c) => cell(c, i === 0)) })),
  });
}

// ---------------------------------------------------------------------------
// Excel
// ---------------------------------------------------------------------------

async function loadWorkbook(input) {
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(input);
  return wb;
}

function sheetToRows(ws) {
  const rows = [];
  const width = Math.max(ws.columnCount || 0, ws.actualColumnCount || 0);
  ws.eachRow({ includeEmpty: true }, (row) => {
    const cells = [];
    for (let c = 1; c <= Math.max(width, 1); c += 1) {
      cells.push(cellValue(row.getCell(c)));
    }
    rows.push(cells);
  });
  return rows;
}

function cellValue(cell) {
  const v = cell?.value;
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'object') {
    if (v.text !== undefined) return String(v.text);
    if (v.result !== undefined) return v.result;
    if (v.richText) return v.richText.map((r) => r.text).join('');
    if (v.hyperlink) return v.text || v.hyperlink;
    if (v.formula !== undefined) return v.result ?? v.formula;
    return JSON.stringify(v);
  }
  return v;
}

async function sheetread(input, inFmt, output, outFmt, opts, ctx) {
  const wb = await loadWorkbook(input);
  const sheets = wb.worksheets;
  if (!sheets.length) throw new Error('The workbook contains no worksheets.');

  const onProgress = ctx?.onProgress || (() => {});
  const multiSheet = sheets.length > 1;

  if (outFmt === 'csv' || outFmt === 'tsv') {
    const delim = outFmt === 'tsv' ? '\t' : ',';
    const outputs = [];
    const dir = path.dirname(output);
    const base = path.basename(output, path.extname(output));
    const ext = path.extname(output);

    for (let i = 0; i < sheets.length; i += 1) {
      const rows = sheetToRows(sheets[i]);
      const target = multiSheet ? path.join(dir, `${base}-${safeSheetName(sheets[i].name)}${ext}`) : output;
      await writeText(target, rows.map((r) => r.map((c) => csvCell(c, delim)).join(delim)).join('\n') + '\n');
      outputs.push(target);
      onProgress((i + 1) / sheets.length);
    }
    return { outputPath: outputs[0], outputs };
  }

  if (outFmt === 'json') {
    const toObjects = (rows) => {
      if (!rows.length) return [];
      const [head, ...body] = rows;
      return body.map((r) => {
        const obj = {};
        head.forEach((h, i) => {
          const key = String(h ?? `column_${i + 1}`) || `column_${i + 1}`;
          obj[key] = r[i] ?? '';
        });
        return obj;
      });
    };
    const all = {};
    for (const ws of sheets) all[ws.name] = toObjects(sheetToRows(ws));
    const payload = multiSheet ? all : all[sheets[0].name];
    await writeText(output, JSON.stringify(payload, null, 2) + '\n');
    return { outputPath: output };
  }

  if (outFmt === 'html') {
    const body = sheets
      .map((ws, i) => {
        onProgress((i + 1) / sheets.length);
        const heading = multiSheet ? `<h2>${text.escapeHtml(ws.name)}</h2>` : '';
        return heading + require('./pdf').rowsToTable(sheetToRows(ws));
      })
      .join('\n');
    await writeText(output, text.wrapHtml(body));
    return { outputPath: output };
  }

  if (outFmt === 'md') {
    const body = sheets
      .map((ws, i) => {
        onProgress((i + 1) / sheets.length);
        const rows = sheetToRows(ws);
        const heading = multiSheet ? `## ${ws.name}\n\n` : '';
        return heading + markdownTable(rows);
      })
      .join('\n\n');
    await writeText(output, body);
    return { outputPath: output };
  }

  throw new Error(`sheetread cannot write .${outFmt}`);
}

function markdownTable(rows) {
  if (!rows.length) return '';
  const width = Math.max(...rows.map((r) => r.length));
  const pad = (r) => [...r, ...Array(width - r.length).fill('')];
  const [head, ...body] = rows;
  const esc = (c) => String(c ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
  return [
    `| ${pad(head).map(esc).join(' | ')} |`,
    `| ${Array(width).fill('---').join(' | ')} |`,
    ...body.map((r) => `| ${pad(r).map(esc).join(' | ')} |`),
  ].join('\n');
}

function safeSheetName(name) {
  return String(name).replace(/[^\w.-]+/g, '_').slice(0, 40) || 'sheet';
}

function csvCell(value, delim) {
  const s = value === null || value === undefined ? '' : String(value);
  if (s.includes(delim) || s.includes('"') || s.includes('\n') || s.includes('\r')) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

async function sheetwrite(input, inFmt, output, outFmt, opts) {
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Omnicast';
  wb.created = new Date();

  const raw = await fsp.readFile(input, 'utf8');
  const ws = wb.addWorksheet(opts?.sheetName || path.basename(input, path.extname(input)).slice(0, 28) || 'Sheet1');

  if (inFmt === 'json') {
    const parsed = JSON.parse(raw);
    const records = Array.isArray(parsed)
      ? parsed
      : typeof parsed === 'object' && parsed !== null
        ? Object.entries(parsed).map(([k, v]) => ({ key: k, value: typeof v === 'object' ? JSON.stringify(v) : v }))
        : [{ value: parsed }];

    const headers = [];
    for (const rec of records) {
      if (rec && typeof rec === 'object' && !Array.isArray(rec)) {
        for (const k of Object.keys(rec)) if (!headers.includes(k)) headers.push(k);
      }
    }
    if (!headers.length) headers.push('value');

    ws.addRow(headers);
    for (const rec of records) {
      if (Array.isArray(rec)) ws.addRow(rec);
      else if (rec && typeof rec === 'object') {
        ws.addRow(headers.map((h) => {
          const v = rec[h];
          return v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : v;
        }));
      } else ws.addRow([rec]);
    }
  } else {
    const delim = inFmt === 'tsv' ? '\t' : ',';
    const rows = require('./pdf').parseCsv(raw, delim);
    for (const row of rows) ws.addRow(row);
  }

  ws.getRow(1).font = { bold: true };
  ws.columns?.forEach((col) => {
    col.width = Math.min(48, Math.max(12, (col.header ? String(col.header).length : 12) + 4));
  });

  await wb.xlsx.writeFile(output);
  return { outputPath: output };
}

// ---------------------------------------------------------------------------
// EPUB
// ---------------------------------------------------------------------------

async function epubread(input, inFmt, output, outFmt) {
  const JSZip = require('jszip');
  const { XMLParser } = require('fast-xml-parser');
  const zip = await JSZip.loadAsync(await fsp.readFile(input));

  const containerEntry = zip.file('META-INF/container.xml');
  if (!containerEntry) throw new Error('Not a valid EPUB: missing META-INF/container.xml.');
  const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_' });
  const container = parser.parse(await containerEntry.async('string'));
  const opfPath = container?.container?.rootfiles?.rootfile?.['@_full-path']
    || container?.container?.rootfiles?.rootfile?.fullpath
    || findFirst(zip, /\.opf$/i);
  if (!opfPath) throw new Error('Not a valid EPUB: no package document found.');

  const opf = parser.parse(await zip.file(opfPath).async('string'));
  const pkg = opf.package || {};
  const baseDir = path.posix.dirname(opfPath);

  const manifest = toArray(pkg.manifest?.item);
  const spine = toArray(pkg.spine?.itemref).map((r) => r['@_idref']);
  const byId = new Map(manifest.map((i) => [i['@_id'], i]));

  const orderedIds = spine.length ? spine : manifest.map((i) => i['@_id']);
  const chunks = [];

  for (const id of orderedIds) {
    const item = byId.get(id);
    if (!item) continue;
    const href = item['@_href'];
    const full = baseDir && baseDir !== '.' ? `${baseDir}/${href}` : href;
    const entry = zip.file(full) || zip.file(decodeURIComponent(full));
    if (!entry) continue;
    chunks.push(spineToBody(await entry.async('string')));
  }

  const body = chunks.join('\n<hr>\n');
  if (outFmt === 'html') {
    await writeText(output, text.wrapHtml(body));
  } else if (outFmt === 'md') {
    await writeText(output, await text.htmlToMarkdown(body));
  } else {
    await writeText(output, text.htmlToPlain(body));
  }
  return { outputPath: output };
}

function toArray(v) {
  if (!v) return [];
  return Array.isArray(v) ? v : [v];
}

/**
 * A spine document is a complete XHTML file; keep only its readable body.
 * Without this, stylesheets (including the one the EPUB writer adds) end up
 * dumped as text in Markdown and plain-text output.
 */
function spineToBody(html) {
  const withoutHead = html
    .replace(/<\?xml[^>]*\?>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<head[\s\S]*?<\/head>/gi, '');
  const inner = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(withoutHead);
  return inner ? inner[1] : withoutHead;
}

function findFirst(zip, re) {
  const names = Object.keys(zip.files);
  return names.find((n) => re.test(n)) || null;
}

async function epubwrite(input, inFmt, output, outFmt, opts) {
  const JSZip = require('jszip');
  const raw = await fsp.readFile(input, 'utf8');

  let body;
  if (inFmt === 'html') body = raw;
  else if (inFmt === 'md') body = text.markdownToHtml(raw);
  else body = `<pre>${text.escapeHtml(raw)}</pre>`;

  // Pull out <body>...</body> if this is a full HTML document.
  const inner = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(body);
  const content = inner ? inner[1] : body;
  const title = opts?.title || path.basename(input, path.extname(input)) || 'Untitled';

  const zip = new JSZip();
  // The mimetype entry must be first and stored uncompressed for valid EPUBs.
  zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
  zip.file(
    'META-INF/container.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`
  );
  zip.file(
    'OEBPS/content.opf',
    `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">urn:uuid:${uuid()}</dc:identifier>
    <dc:title>${text.escapeHtml(title)}</dc:title>
    <dc:language>en</dc:language>
    <meta property="dcterms:modified">${new Date().toISOString().replace(/\.\d+Z$/, 'Z')}</meta>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="chapter1" href="chapter1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="chapter1"/>
  </spine>
</package>`
  );
  zip.file(
    'OEBPS/nav.xhtml',
    xhtml(title, `<nav xmlns:epub="http://www.idpf.org/2007/ops" epub:type="toc" id="toc">
      <h1>Contents</h1>
      <ol><li><a href="chapter1.xhtml">${text.escapeHtml(title)}</a></li></ol>
    </nav>`)
  );
  zip.file('OEBPS/chapter1.xhtml', xhtml(title, content));

  const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  await fsp.writeFile(output, buf);
  return { outputPath: output };
}

function xhtml(title, body) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="en">
<head><meta charset="utf-8"/><title>${text.escapeHtml(title)}</title>
<style>body{font-family:serif;line-height:1.55;margin:5%}pre{white-space:pre-wrap;font-family:monospace}img{max-width:100%}</style>
</head>
<body>
${body}
</body></html>`;
}

function uuid() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

// ---------------------------------------------------------------------------
// RTF
// ---------------------------------------------------------------------------

async function rtfread(input, inFmt, output, outFmt) {
  const raw = await fsp.readFile(input, 'latin1');
  const blocks = groupRtfBlocks(rtfToBlocks(raw));
  if (outFmt === 'txt') {
    await writeText(output, rtfToText(raw));
  } else if (outFmt === 'html') {
    await writeText(output, text.wrapHtml(rtfBlocksToHtml(blocks)));
  } else {
    await writeText(output, rtfBlocksToMarkdown(blocks));
  }
  return { outputPath: output };
}

/** RTF blocks -> HTML, grouping list runs into one list. */
function rtfBlocksToHtml(blocks) {
  const esc = (s) => text.escapeHtml(String(s ?? ''));
  const out = [];
  let open = null;
  const close = () => {
    if (open) out.push(open === 'ul' ? '</ul>' : '</ol>');
    open = null;
  };
  let number = 0;
  for (const b of blocks) {
    if (b.style === 'bullet' || b.style === 'number') {
      const tag = b.style === 'bullet' ? 'ul' : 'ol';
      if (open !== tag) {
        close();
        out.push(tag === 'ul' ? '<ul>' : '<ol>');
        open = tag;
      }
      out.push(`<li>${blockRuns(b, 'html')}</li>`);
      continue;
    }
    close();
    if (b.style === 'table') {
      const grid = rectangular(b.rows);
      const [head, ...body] = grid;
      out.push(
        `<table><thead><tr>${head.map((c) => `<th>${esc(c)}</th>`).join('')}</tr></thead>` +
          `<tbody>${body.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`
      );
      continue;
    }
    number = 0;
    // A heading is already bold in every target, so its own bold run is dropped
    // rather than nested (`# **Binder**` says the same thing twice).
    if (/^h[1-6]$/.test(b.style)) out.push(`<${b.style}>${esc(b.text)}</${b.style}>`);
    else if (b.style === 'quote') out.push(`<blockquote>${blockRuns(b, 'html')}</blockquote>`);
    else out.push(`<p>${blockRuns(b, 'html').replace(/\n/g, '<br>')}</p>`);
  }
  close();
  return out.join('\n');
}

/** RTF blocks -> markdown, keeping headings, lists and tables. */
function rtfBlocksToMarkdown(blocks) {
  const lines = [];
  let number = 0;
  for (const b of blocks) {
    if (b.style === 'table') {
      const grid = rectangular(b.rows).map((r) => r.map((c) => c.replace(/\|/g, '\\|')));
      const [head, ...body] = grid;
      lines.push(`| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`);
      for (const row of body) lines.push(`| ${row.join(' | ')} |`);
      lines.push('');
      continue;
    }
    if (b.style === 'bullet') {
      number = 0;
      lines.push(`- ${blockRuns(b, 'md')}`, '');
      continue;
    }
    if (b.style === 'number') {
      number += 1;
      lines.push(`${number}. ${blockRuns(b, 'md')}`, '');
      continue;
    }
    number = 0;
    const body = blockRuns(b, 'md');
    if (/^h[1-6]$/.test(b.style)) lines.push(`${'#'.repeat(Number(b.style[1]))} ${b.text}`, '');
    else if (b.style === 'quote') lines.push(`> ${body}`, '');
    else lines.push(body, '');
  }
  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n`;
}

/** RTF escaping: backslashes, braces, and anything outside the ANSI page. */
function rtfEscape(s) {
  return String(s ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/\{/g, '\\{')
    .replace(/\}/g, '\\}')
    .replace(/[^\x00-\x7f]/g, (ch) => {
      const code = ch.codePointAt(0);
      const signed = code > 32767 ? code - 65536 : code;
      return `\\u${signed}?`;
    });
}

/** Inline emphasis as RTF control words, each run closed again after itself. */
function rtfRuns(block) {
  const runs = inlineRuns(block.text, block.marked !== false);
  return (runs.length ? runs : [{ text: '' }])
    .map((run) => {
      const open = `${run.bold ? '\\b ' : ''}${run.italics ? '\\i ' : ''}${run.code ? '\\f1 ' : ''}`;
      if (!open) return rtfEscape(run.text);
      const close = `${run.bold ? '\\b0 ' : ''}${run.italics ? '\\i0 ' : ''}${run.code ? '\\f0 ' : ''}`;
      return `${open}${rtfEscape(run.text)}${close}`;
    })
    .join('');
}

/** Blocks -> RTF: headings stay headings, lists stay lists, tables stay tables. */
function blocksToRtf(blocks) {
  const out = [];
  let listNumber = 0;
  for (const b of blocks) {
    const size = { h1: 36, h2: 32, h3: 28, h4: 26 }[b.style];
    if (size) {
      out.push(`\\pard\\sa120\\sb240\\b\\fs${size} ${rtfRuns(b)}\\b0\\fs22\\par`);
      listNumber = 0;
      continue;
    }
    if (b.style === 'bullet') {
      // A real RTF bullet: the pntext group carries the marker itself.
      out.push(`{\\pntext\\f0 \\'B7\\tab}\\pard\\li360\\fi-360\\sa60 ${rtfRuns(b)}\\par`);
      continue;
    }
    if (b.style === 'number') {
      listNumber += 1;
      out.push(`{\\pntext\\f0 ${listNumber}.\\tab}\\pard\\li360\\fi-360\\sa60 ${rtfRuns(b)}\\par`);
      continue;
    }
    listNumber = 0;
    if (b.style === 'table') {
      for (const [i, row] of rectangular(b.rows).entries()) {
        const cells = row
          .map(
            (c) =>
              `\\intbl${i === 0 ? '\\b ' : ' '}${rtfEscape(c).replace(/\n/g, '\\line ')}${i === 0 ? '\\b0' : ''}\\cell `
          )
          .join('');
        out.push(`\\trowd\\trgaph108${cells}\\row`);
      }
      continue;
    }
    if (b.style === 'code') {
      out.push(`\\pard\\f1\\fs18 ${rtfEscape(b.text).replace(/\n/g, '\\line ')}\\f0\\fs22\\par`);
      continue;
    }
    if (b.style === 'quote') {
      out.push(`\\pard\\li360\\i ${rtfRuns(b)}\\i0\\par`);
      continue;
    }
    if (b.style === 'hr') {
      out.push('\\pard\\brdrb\\brdrs\\brdrw10\\par');
      continue;
    }
    out.push(`\\pard\\sa120 ${rtfRuns(b)}\\par`);
  }
  return out.join('\n');
}

async function rtfwrite(input, inFmt, output, outFmt) {
  const raw = await fsp.readFile(input, 'utf8');
  const markdown = inFmt === 'html' ? await text.htmlToMarkdown(raw) : raw;
  const blocks = parseBlocks(markdown, inFmt === 'txt' ? 'txt' : 'md');

  const rtf = `{\\rtf1\\ansi\\deff0\\ansicpg1252
{\\fonttbl{\\f0\\fswiss\\fcharset0 Calibri;}{\\f1\\fmodern\\fcharset0 Consolas;}}
\\viewkind4\\uc1
${blocksToRtf(blocks)}
}
`;
  await fsp.writeFile(output, rtf, 'latin1');
  return { outputPath: output };
}

/** A pragmatic RTF-to-text: control words, groups, hex escapes and unicode. */
/**
 * RTF -> blocks.
 *
 * RTF is a stream of control words, so structure has to be recovered while
 * reading rather than looked for afterwards: `\par` ends a paragraph, `\fs`
 * gives the size (in half-points), `\intbl`/`\cell`/`\row` mark table rows, and
 * a short paragraph set larger than the body text is a heading — which is how a
 * heading looks when it is not using a named style.
 *
 * @returns {{style: string, text?: string, rows?: string[][], cells?: string[]}[]}
 */
function rtfToBlocks(src) {
  const s = String(src);
  const blocks = [];
  let runs = [];
  let paraSize = 0;
  let inTable = false;
  // A paragraph reached through \li is indented; without a bullet or a number
  // in front of it that is a quotation, not prose.
  let indented = false;
  let i = 0;
  const stack = [];
  // Character properties are group state in RTF: a group's \b is undone when
  // the group closes, so the state is saved on { and restored on }.
  let state = { skip: 0, bold: 0, italics: 0, size: 0 };

  // Text arrives one character at a time; merging same-format characters into
  // one run is what keeps an emphasised phrase a phrase instead of one bold or
  // italic span per letter.
  const pushText = (t) => {
    if (!t) return;
    const bold = state.bold > 0;
    const italics = state.italics > 0;
    const last = runs[runs.length - 1];
    if (last && last.bold === bold && last.italics === italics) last.text += t;
    else runs.push({ text: t, bold, italics });
  };

  const skipDestinations = new Set([
    'fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object', 'themedata',
    'colorschememapping', 'latentstyles', 'datastore', 'generator', 'listtable',
    'listoverridetable', 'rsidtbl', 'mmathPr', 'xmlnstbl', 'filetbl', 'revtbl',
  ]);

  /** End the paragraph being read and classify it. */
  const flush = () => {
    const kept = trimRuns(runs);
    const text = runsToPlain(kept);
    const wasTable = inTable;
    const wasIndented = indented;
    const size = paraSize;
    runs = [];
    paraSize = 0;
    inTable = false;
    indented = false;
    if (!text) return;

    if (wasTable) {
      const cells = text.split('\t').map((c) => c.trim());
      while (cells.length && cells[cells.length - 1] === '') cells.pop();
      if (cells.length > 1) {
        blocks.push({ style: 'tableRow', cells });
        return;
      }
    }
    const bullet = /^[·•▪◦‣]\s*/.exec(text);
    const numbered = /^(\d{1,3})[.)]\s*/.exec(text);
    const marker = bullet || numbered;
    if (marker) {
      blocks.push({
        style: bullet ? 'bullet' : 'number',
        runs: trimRuns(sliceRuns(kept, marker[0].length)),
        text: text.slice(marker[0].length).trim(),
      });
      return;
    }
    if (wasIndented) {
      blocks.push({ style: 'quote', runs: kept, text });
      return;
    }
    const words = text.split(/\s+/).filter(Boolean).length;
    if (size >= 28 && words <= 14 && text.length <= 90) {
      blocks.push({ style: size >= 36 ? 'h1' : size >= 32 ? 'h2' : 'h3', runs: kept, text });
      return;
    }
    blocks.push({ style: 'p', runs: kept, text });
  };

  while (i < s.length) {
    const ch = s[i];

    if (ch === '{') {
      stack.push({ ...state });
      i += 1;
      continue;
    }
    if (ch === '}') {
      if (stack.length) state = stack.pop();
      i += 1;
      continue;
    }
    if (ch === '\\') {
      const rest = s.slice(i + 1);
      // Control symbol (single non-letter)
      if (rest[0] && !/[a-zA-Z]/.test(rest[0])) {
        const sym = rest[0];
        if (state.skip === 0) {
          if (sym === "'") {
            const hex = rest.slice(1, 3);
            const code = parseInt(hex, 16);
            if (!Number.isNaN(code)) pushText(cp1252(code));
            i += 4;
            continue;
          }
          if (sym === '*') {
            state.skip += 1;
            i += 2;
            continue;
          }
          if (sym === '~') pushText('\u00a0');
          if (sym === '-' || sym === '_') pushText('-');
          if (sym === '{' || sym === '}' || sym === '\\') pushText(sym);
        }
        i += 2;
        continue;
      }
      // Control word. `rest` starts *after* the backslash, so the pattern must
      // not expect one: with the backslash in there it never matched, and every
      // \word in the file came out as literal text.
      const m = /^([a-zA-Z]+)(-?\d+)? ?/.exec(rest);
      if (!m) {
        i += 1;
        continue;
      }
      const word = m[1];
      const arg = m[2] !== undefined ? parseInt(m[2], 10) : null;
      i += 1 + m[0].length;

      if (skipDestinations.has(word) && arg === null) {
        state.skip += 1;
        continue;
      }
      if (state.skip > 0) continue;

      switch (word) {
        case 'par':
        case 'sect':
        case 'row':
          // A paragraph, not a wrapped line: the distinction is the whole
          // difference between three paragraphs and one wall of text.
          flush();
          break;
        case 'line':
          pushText('\n');
          break;
        case 'fs':
          if (arg !== null) state.size = arg;
          break;
        case 'b':
          state.bold = arg === null ? 1 : arg;
          break;
        case 'i':
          state.italics = arg === null ? 1 : arg;
          break;
        case 'li':
          indented = true;
          break;
        case 'pard':
          // A paragraph properties reset: any earlier \li no longer applies.
          indented = false;
          break;
        case 'cell':
          pushText('\t');
          break;
        case 'intbl':
          inTable = true;
          break;
        case 'tab':
          pushText('\t');
          break;
        case 'page':
          flush();
          break;
        case 'u': {
          let code = arg === null ? 0 : arg;
          if (code < 0) code += 65536;
          pushText(String.fromCodePoint(code));
          // Skip the fallback character (e.g. the '?' after \uN).
          if (s[i] === '?') i += 1;
          break;
        }
        default:
          break;
      }
      continue;
    }

    if (state.skip === 0 && ch !== '\r') {
      pushText(ch);
      paraSize = Math.max(paraSize, state.size);
    }
    i += 1;
  }

  flush();
  return blocks;
}

/** A run list -> plain text. */
function runsToPlain(runs) {
  return runs.map((r) => r.text).join('');
}

/**
 * Put emphasis around the *core* of a run and leave its whitespace outside.
 * `** bold**` is not emphasis in markdown (the delimiter is followed by a
 * space), and Word drops a run whose whole text is whitespace, so a span that
 * swallowed its leading space would lose the emphasis it was meant to carry.
 */
function emphasize(text, wrap) {
  const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(text);
  if (!m || !m[2]) return text;
  return `${m[1]}${wrap(m[2])}${m[3]}`;
}

function runsToHtml(runs) {
  return runs
    .map((r) => {
      let s = text.escapeHtml(String(r.text ?? ''));
      if (r.italics) s = emphasize(s, (c) => `<em>${c}</em>`);
      if (r.bold) s = emphasize(s, (c) => `<strong>${c}</strong>`);
      return s;
    })
    .join('');
}

function runsToMarkdown(runs) {
  return runs
    .map((r) => {
      const t = String(r.text ?? '');
      if (r.bold && r.italics) return emphasize(t, (c) => `***${c}***`);
      if (r.bold) return emphasize(t, (c) => `**${c}**`);
      if (r.italics) return emphasize(t, (c) => `*${c}*`);
      return t;
    })
    .join('');
}

/** Drop leading and trailing whitespace across a whole run list. */
function trimRuns(runs) {
  const out = runs.map((r) => ({ ...r, text: String(r.text ?? '') }));
  while (out.length && !out[0].text.trim()) out.shift();
  while (out.length && !out[out.length - 1].text.trim()) out.pop();
  if (!out.length) return [];
  out[0].text = out[0].text.replace(/^\s+/, '');
  out[out.length - 1].text = out[out.length - 1].text.replace(/\s+$/, '');
  return out.filter((r) => r.text);
}

/** Remove the first n characters of a run list (an ordered/bullet marker). */
function sliceRuns(runs, n) {
  const out = [];
  let skip = n;
  for (const r of runs) {
    if (skip >= r.text.length) {
      skip -= r.text.length;
      continue;
    }
    out.push({ ...r, text: r.text.slice(skip) });
    skip = 0;
  }
  return out;
}

/** Blocks carry `runs` when they came from a rich source; fall back to text. */
function blockRuns(b, kind) {
  if (b.runs && b.runs.length) return kind === 'html' ? runsToHtml(b.runs) : runsToMarkdown(b.runs);
  const plain = String(b.text ?? '');
  return kind === 'html' ? text.escapeHtml(plain) : plain;
}

/** Flatten blocks back to plain text (used for .txt and by older callers). */
function rtfToText(src) {
  const lines = [];
  let number = 0;
  for (const b of groupRtfBlocks(rtfToBlocks(src))) {
    if (b.style === 'table') {
      for (const row of rectangular(b.rows)) lines.push(row.join('\t'));
      continue;
    }
    if (b.style === 'bullet') {
      lines.push(`- ${b.text}`);
      continue;
    }
    if (b.style === 'number') {
      number += 1;
      lines.push(`${number}. ${b.text}`);
      continue;
    }
    number = 0;
    lines.push(b.text);
  }
  return `${lines.join('\n\n')}\n`;
}

/** Consecutive table rows are one table, not one per line. */
function groupRtfBlocks(blocks) {
  const out = [];
  for (const b of blocks) {
    const last = out[out.length - 1];
    if (b.style === 'tableRow') {
      if (last && last.style === 'table') last.rows.push(b.cells);
      else out.push({ style: 'table', rows: [b.cells] });
      continue;
    }
    out.push(b);
  }
  return out;
}

function cp1252(code) {
  if (code >= 0x80 && code <= 0x9f) {
    const table = '\u20ac\u0081\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\u008d\u017d\u008f\u0090\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\u009d\u017e\u0178';
    return table[code - 0x80] || String.fromCharCode(code);
  }
  return String.fromCharCode(code);
}

// ---------------------------------------------------------------------------
// OpenDocument (ODT text, ODS spreadsheet)
// ---------------------------------------------------------------------------

const ODF_MIME = {
  odt: 'application/vnd.oasis.opendocument.text',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
};

const ODF_NS =
  'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" ' +
  'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" ' +
  'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" ' +
  'xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" ' +
  'xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" ' +
  'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" ' +
  'xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0" ' +
  'xmlns:xlink="http://www.w3.org/1999/xlink"';

async function odfwrite(input, inFmt, output, outFmt, opts) {
  const raw = await fsp.readFile(input, 'utf8');
  const zip = new (require('jszip'))();

  if (outFmt === 'odt') {
    const markdown = inFmt === 'html' ? await text.htmlToMarkdown(raw) : raw;
    const body = blocksToOdt(parseBlocks(markdown, inFmt === 'txt' ? 'txt' : 'md'));
    await writeOdf(zip, output, 'odt', body, opts);
    return { outputPath: output };
  }

  if (outFmt === 'ods') {
    const rows = odsRowsFrom(raw, inFmt);
    const body = rowsToOdsXml(rows);
    await writeOdf(zip, output, 'ods', body, opts);
    return { outputPath: output };
  }

  throw new Error(`odfwrite cannot write .${outFmt}`);
}

/** Bundle a minimal, valid ODF package. */
async function writeOdf(zip, output, kind, body, opts) {
  const mime = ODF_MIME[kind];
  const title = text.escapeHtml(opts?.title || path.basename(output, path.extname(output)));

  // The mimetype entry must come first and be stored uncompressed.
  zip.file('mimetype', mime, { compression: 'STORE' });
  zip.file(
    'META-INF/manifest.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.2">
  <manifest:file-entry manifest:full-path="/" manifest:media-type="${mime}"/>
  <manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/>
  <manifest:file-entry manifest:full-path="styles.xml" manifest:media-type="text/xml"/>
  <manifest:file-entry manifest:full-path="meta.xml" manifest:media-type="text/xml"/>
</manifest:manifest>`
  );
  zip.file(
    'content.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<office:document-content ${ODF_NS} office:version="1.2">
  <office:body>
    <office:${kind === 'odt' ? 'text' : 'spreadsheet'}>
${body}
    </office:${kind === 'odt' ? 'text' : 'spreadsheet'}>
  </office:body>
</office:document-content>`
  );
  zip.file(
    'styles.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<office:document-styles ${ODF_NS} office:version="1.2">
  <office:styles>
    <style:style style:name="Standard" style:family="paragraph"/>
    <style:style style:name="Bold" style:family="text"><style:text-properties fo:font-weight="bold"/></style:style>
    <style:style style:name="Italic" style:family="text"><style:text-properties fo:font-style="italic"/></style:style>
    <style:style style:name="Mono" style:family="text"><style:text-properties style:font-name="Courier New"/></style:style>
    <style:style style:name="Preformatted_20_Text" style:family="paragraph"><style:text-properties style:font-name="Courier New"/></style:style>
    <style:style style:name="Quotations" style:family="paragraph"><style:paragraph-properties fo:margin-left="0.4in"/><style:text-properties fo:font-style="italic"/></style:style>
    <text:list-style style:name="L1"><text:list-level-style-bullet text:level="1" text:bullet-char="•"/></text:list-style>
    <text:list-style style:name="L2"><text:list-level-style-number text:level="1" style:num-format="1" style:num-suffix="."/></text:list-style>
  </office:styles>
</office:document-styles>`
  );
  zip.file(
    'meta.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<office:document-meta ${ODF_NS} xmlns:meta="urn:oasis:names:tc:opendocument:xmlns:meta:1.0" xmlns:dc="http://purl.org/dc/elements/1.1/" office:version="1.2">
  <office:meta>
    <dc:title>${title}</dc:title>
    <meta:generator>Omnicast</meta:generator>
  </office:meta>
</office:document-meta>`
  );

  const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  await fsp.writeFile(output, buf);
}

/** Blocks from parseBlocks() -> ODF text body, grouping consecutive list items. */
function blocksToOdt(blocks) {
  const out = [];
  let i = 0;
  while (i < blocks.length) {
    const b = blocks[i];
    if (b.style === 'bullet' || b.style === 'number') {
      const kind = b.style;
      const items = [];
      while (i < blocks.length && blocks[i].style === kind) {
        items.push(blocks[i]);
        i += 1;
      }
      out.push(
        `<text:list text:style-name="${kind === 'number' ? 'L2' : 'L1'}">` +
          items.map((it) => `<text:list-item><text:p>${odtRuns(it)}</text:p></text:list-item>`).join('') +
          '</text:list>'
      );
      continue;
    }
    if (b.style === 'table') {
      out.push(tableToOdt(b));
      i += 1;
      continue;
    }
    if (/^h[1-6]$/.test(b.style)) {
      out.push(`<text:h text:outline-level="${b.style[1]}">${odtRuns(b)}</text:h>`);
    } else if (b.style === 'hr') {
      out.push('<text:p>————————</text:p>');
    } else if (b.style === 'code') {
      out.push(`<text:p text:style-name="Preformatted_20_Text">${odtText(b.text)}</text:p>`);
    } else if (b.style === 'quote') {
      out.push(`<text:p text:style-name="Quotations">${odtRuns(b)}</text:p>`);
    } else {
      out.push(`<text:p>${odtRuns(b)}</text:p>`);
    }
    i += 1;
  }
  return out.map((line) => `      ${line}`).join('\n');
}

/** A markdown/HTML table as a real ODF table, first row bold. */
function tableToOdt(block) {
  const grid = rectangular(block.rows);
  const rows = grid.map((row, r) => {
    const cells = row
      .map((cell) => {
        const runs = inlineRuns(cell, block.marked !== false);
        const inner = runs.length
          ? runs
              .map((run) => {
                const style = r === 0 || run.bold ? 'Bold' : run.italics ? 'Italic' : run.code ? 'Mono' : null;
                const t = odtText(run.text);
                return style ? `<text:span text:style-name="${style}">${t}</text:span>` : t;
              })
              .join('')
          : '';
        return `<table:table-cell office:value-type="string"><text:p>${inner}</text:p></table:table-cell>`;
      })
      .join('');
    return `<table:table-row>${cells}</table:table-row>`;
  });
  return `<table:table>${rows.join('')}</table:table>`;
}

function odtText(s) {
  return text.escapeHtml(String(s ?? '')).replace(/\n/g, '<text:line-break/>');
}

/** Inline emphasis -> ODF spans (the styles live in styles.xml). */
function odtRuns(block) {
  return inlineRuns(block.text, block.marked !== false)
    .map((run) => {
      const t = odtText(run.text);
      if (run.bold) return `<text:span text:style-name="Bold">${t}</text:span>`;
      if (run.italics) return `<text:span text:style-name="Italic">${t}</text:span>`;
      if (run.code) return `<text:span text:style-name="Mono">${t}</text:span>`;
      return t;
    })
    .join('');
}

/** Tabular rows for ODS from csv / tsv / json. */
function odsRowsFrom(raw, inFmt) {
  if (inFmt === 'csv' || inFmt === 'tsv') {
    return require('./pdf').parseCsv(raw, inFmt === 'tsv' ? '\t' : ',');
  }
  if (inFmt === 'json') {
    const data = require('./data');
    const value = JSON.parse(raw);
    return data.recordsToRows(data.toRecords(value));
  }
  throw new Error(`odfwrite cannot build a spreadsheet from .${inFmt}`);
}

function rowsToOdsXml(rows) {
  const cell = (v) => {
    if (typeof v === 'number' && Number.isFinite(v)) {
      return `<table:table-cell office:value-type="float" office:value="${v}"><text:p>${v}</text:p></table:table-cell>`;
    }
    const s = v === null || v === undefined ? '' : String(v);
    return `<table:table-cell office:value-type="string"><text:p>${text.escapeHtml(s)}</text:p></table:table-cell>`;
  };
  const body = rows
    .map((r) => `        <table:table-row>${(r || []).map(cell).join('')}</table:table-row>`)
    .join('\n');
  return `      <table:table table:name="Sheet1">\n${body}\n      </table:table>`;
}

async function odfread(input, inFmt, output, outFmt, opts) {
  const JSZip = require('jszip');
  const zip = await JSZip.loadAsync(await fsp.readFile(input));
  const entry = zip.file('content.xml');
  if (!entry) throw new Error('Not a valid OpenDocument file: missing content.xml.');
  const xml = await entry.async('string');

  if (inFmt === 'odt') {
    // Whether a list counts or bullets is not in content.xml: a list only names
    // a style, and the style in styles.xml says which it is.
    const stylesEntry = zip.file('styles.xml');
    const listStyles = stylesEntry ? parseOdfListStyles(await stylesEntry.async('string')) : {};
    const blocks = odtXmlToBlocks(xml, listStyles);
    if (outFmt === 'html') {
      await writeText(output, text.wrapHtml(odtBlocksToHtml(blocks)));
    } else if (outFmt === 'md') {
      await writeText(output, odtBlocksToMarkdown(blocks));
    } else {
      const parts = [];
      let n = 0;
      for (const b of blocks) {
        if (b.type === 'table') {
          n = 0;
          parts.push(rectangular(b.rows).map((r) => r.join('\t')).join('\n'));
          continue;
        }
        if (b.type === 'li') {
          n = b.ordered ? n + 1 : 0;
          parts.push(`${b.ordered ? `${n}.` : '-'} ${b.text}`);
          continue;
        }
        n = 0;
        parts.push(b.text);
      }
      await writeText(output, parts.join('\n\n').trim() + '\n');
    }
    return { outputPath: output };
  }

  if (inFmt === 'ods') {
    const tables = odsXmlToTables(xml);
    if (outFmt === 'json') {
      const payload =
        tables.length === 1
          ? rowsToObjects(tables[0].rows)
          : Object.fromEntries(tables.map((t) => [t.name, rowsToObjects(t.rows)]));
      await writeText(output, JSON.stringify(payload, null, 2) + '\n');
      return { outputPath: output };
    }
    const rows = tables.length === 1 ? tables[0].rows : tables.flatMap((t) => [[`# ${t.name}`], ...t.rows]);
    if (outFmt === 'csv' || outFmt === 'tsv') {
      const delim = outFmt === 'tsv' ? '\t' : ',';
      await writeText(output, rows.map((r) => r.map((c) => csvCell(c, delim)).join(delim)).join('\n') + '\n');
    } else if (outFmt === 'html') {
      await writeText(output, text.wrapHtml(require('./pdf').rowsToTable(rows)));
    } else {
      await writeText(output, markdownTable(rows) + '\n');
    }
    return { outputPath: output };
  }

  if (inFmt === 'odp') {
    const slides = odpSlides(xml);
    if (!slides.length) {
      throw new Error('This presentation holds no slides with text.');
    }
    if (outFmt === 'html') {
      const body = slides
        .map((s) => `<h2>${text.escapeHtml(s.title)}</h2>\n${s.paragraphs.map((p) => `<p>${text.escapeHtml(p)}</p>`).join('\n')}`)
        .join('\n');
      await writeText(output, text.wrapHtml(body));
    } else if (outFmt === 'md') {
      const body = slides
        .map((s) => `## ${s.title}\n\n${s.paragraphs.join('\n\n')}`)
        .join('\n\n');
      await writeText(output, body.trim() + '\n');
    } else {
      await writeText(output, slides.map((s) => `${s.title}\n\n${s.paragraphs.join('\n\n')}`).join('\n\n').trim() + '\n');
    }
    return { outputPath: output };
  }

  throw new Error(`odfread cannot read .${inFmt}`);
}

/** \r
 * OpenDocument Presentation (.odp) -> slides with their title and paragraphs.
 * A slide is a draw:page, and its words are text:p elements inside text boxes.
 * The slide name doubles as the heading, and inline markup is dropped.
 */
function odpSlides(xml) {
  const decode = (s) =>
    String(s)
      .replace(/<text:line-break\s*\/>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;|&apos;/g, "'")
      .replace(/&amp;/g, '&')
      .replace(/\s+/g, ' ')
      .trim();
  const slides = [];
  const pageRe = /<draw:page\b[^>]*>[\s\S]*?<\/draw:page>/gi;
  let pageMatch;
  while ((pageMatch = pageRe.exec(xml)) !== null) {
    const page = pageMatch[0];
    const name = (/\bdraw:name\s*=\s*"([^"]*)"/.exec(page) || [])[1];
    const paragraphs = [];
    const pRe = /<text:p\b[^>]*>([\s\S]*?)<\/text:p>/gi;
    let pMatch;
    while ((pMatch = pRe.exec(page)) !== null) {
      const body = decode(pMatch[1]);
      if (body) paragraphs.push(body);
    }
    if (!paragraphs.length) continue;
    slides.push({ title: name ? decode(name) : `Slide ${slides.length + 1}`, paragraphs });
  }
  return slides;
}

function rowsToObjects(rows) {
  if (!rows.length) return [];
  const [head, ...body] = rows;
  return body.map((r) => {
    const obj = {};
    head.forEach((h, i) => {
      const key = String(h ?? `column_${i + 1}`) || `column_${i + 1}`;
      obj[key] = r[i] ?? '';
    });
    return obj;
  });
}

/** Extract ordered heading / paragraph / list-item blocks from ODF content.xml. */
/**
 * ODT body -> blocks, in document order.
 *
 * A table is a block too. Its cells contain <text:p> elements, and reading
 * those as paragraphs of the document turns a table into a column of loose
 * lines with no cells; matching the table first consumes them.
 */
/** List style name -> 'number' | 'bullet', read out of styles.xml. */
function parseOdfListStyles(xml) {
  const map = {};
  const re = /<text:list-style\b([^>]*)>([\s\S]*?)<\/text:list-style>/g;
  let m;
  while ((m = re.exec(xml)) !== null) {
    const name = (/style:name="([^"]*)"/.exec(m[1]) || [])[1];
    if (!name) continue;
    map[name] = /<text:list-level-style-number\b/.test(m[2]) ? 'number' : 'bullet';
  }
  return map;
}

function odtXmlToBlocks(xml, listStyles = {}) {
  const body = /<office:text\b[^>]*>([\s\S]*)<\/office:text>/.exec(xml);
  const scope = body ? body[1] : xml;
  const re =
    /<table:table\b[\s\S]*?<\/table:table>|<text:h\b([^>]*)>([\s\S]*?)<\/text:h>|<text:list\b([^>]*)>([\s\S]*?)<\/text:list>|<text:p\b([^>]*)>([\s\S]*?)<\/text:p>/g;
  const blocks = [];
  let m;
  while ((m = re.exec(scope)) !== null) {
    if (m[0].startsWith('<table:table')) {
      const rows = rowsFromTableXml(m[0]);
      if (rows.some((r) => r.some((c) => c !== ''))) blocks.push({ type: 'table', rows });
    } else if (m[1] !== undefined) {
      const level = Math.min(Math.max(Number((/text:outline-level="(\d+)"/.exec(m[1]) || [])[1] || 1), 1), 6);
      blocks.push({ type: 'h', level, text: inlineText(m[2]) });
    } else if (m[3] !== undefined) {
      const styleName = (/text:style-name="([^"]*)"/.exec(m[3]) || [])[1] || '';
      const ordered = (listStyles[styleName] || 'bullet') === 'number';
      const itemRe = /<text:list-item\b[^>]*>([\s\S]*?)<\/text:list-item>/g;
      let im;
      while ((im = itemRe.exec(m[4])) !== null) {
        const text = inlineText(im[1]);
        if (text) blocks.push({ type: 'li', ordered, text });
      }
    } else if (m[5] !== undefined) {
      // A quotation is a named style in OpenDocument, so it survives the trip.
      const quote = /text:style-name="(?:Quote|Quotations)"/.test(m[5] || '');
      const text = inlineText(m[6]);
      // A rule is written as a run of dashes; reading it back as a paragraph
      // would turn a separator into a line of text.
      const isRule = text.length >= 3 && /^[\u2014\u2013\u2015\u2212*=_-]+$/.test(text);
      blocks.push({ type: isRule ? 'hr' : quote ? 'quote' : 'p', text });
    }
  }
  return blocks.filter((b) => b.type === 'table' || b.text !== '' || b.type !== 'p');
}

/** ODT blocks -> HTML, grouping list runs and keeping tables. */
function odtBlocksToHtml(blocks) {
  const esc = (s) => text.escapeHtml(String(s ?? ''));
  const out = [];
  let inList = null;
  const closeList = () => {
    if (inList) out.push(`</${inList}>`);
    inList = null;
  };
  for (const b of blocks) {
    if (b.type === 'li') {
      const tag = b.ordered ? 'ol' : 'ul';
      if (inList !== tag) {
        closeList();
        out.push(`<${tag}>`);
        inList = tag;
      }
      out.push(`<li>${esc(b.text)}</li>`);
      continue;
    }
    closeList();
    if (b.type === 'table') out.push(require('./pdf').rowsToTable(rectangular(b.rows)));
    else if (b.type === 'hr') out.push('<hr>');
    else if (b.type === 'h') out.push(`<h${b.level}>${esc(b.text)}</h${b.level}>`);
    else if (b.type === 'quote') out.push(`<blockquote>${esc(b.text)}</blockquote>`);
    else out.push(`<p>${esc(b.text).replace(/\n/g, '<br>')}</p>`);
  }
  closeList();
  return out.join('\n');
}

/** ODT blocks -> markdown, keeping headings, lists and tables. */
function odtBlocksToMarkdown(blocks) {
  const lines = [];
  let inList = false;
  let ordered = false;
  let number = 0;
  for (const b of blocks) {
    if (b.type === 'table') {
      inList = false;
      lines.push(markdownTable(rectangular(b.rows)), '');
      continue;
    }
    if (b.type === 'li') {
      // A change of list kind restarts the count: the numbers after a bullet
      // run are a new list, not a continuation of the bullets.
      if (!inList || b.ordered !== ordered) number = 0;
      ordered = b.ordered;
      inList = true;
      number = b.ordered ? number + 1 : 0;
      lines.push(b.ordered ? `${number}. ${b.text}` : `- ${b.text}`);
      continue;
    }
    if (inList) lines.push('');
    inList = false;
    if (b.type === 'quote') lines.push(`> ${b.text}`, '');
    else if (b.type === 'hr') lines.push('---', '');
    else lines.push(b.type === 'h' ? `${'#'.repeat(b.level)} ${b.text}` : b.text, '');
  }
  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n`;
}

/** Flatten ODF inline markup to plain text, honouring explicit breaks/spaces. */
function inlineText(src) {
  const s = String(src)
    .replace(/<text:line-break\s*\/>/g, '\n')
    .replace(/<text:tab\s*\/>/g, '\t')
    .replace(/<text:s\s*\/>/g, ' ')
    .replace(/<text:s\b[^>]*text:c="(\d+)"[^>]*\/>/g, (_m, n) => ' '.repeat(Number(n) || 1))
    .replace(/<[^>]+>/g, '');
  return decodeEntities(s).trim();
}

function decodeEntities(s) {
  return String(s)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, '&');
}

/** Extract every table (and its rows) from ODF spreadsheet content.xml. */
function odsXmlToTables(xml) {
  const tables = [];
  const tableRe = /<table:table\b([^>]*)>([\s\S]*?)<\/table:table>/g;
  let tm;
  while ((tm = tableRe.exec(xml)) !== null) {
    const name = (/(?:table:name)="([^"]*)"/.exec(tm[1]) || [])[1] || `Sheet${tables.length + 1}`;
    tables.push({ name, rows: rowsFromTableXml(tm[2]) });
  }
  return tables;
}

function rowsFromTableXml(tableXml) {
  const rows = [];
  const rowRe = /<table:table-row\b[^>]*>([\s\S]*?)<\/table:table-row>/g;
  let rm;
  while ((rm = rowRe.exec(tableXml)) !== null) {
    rows.push(cellsFromRowXml(rm[1]));
  }
  return rows;
}

function cellsFromRowXml(rowXml) {
  const cells = [];
  const cellRe = /<table:table-cell\b([^>]*?)(\/>|>([\s\S]*?)<\/table:table-cell>)/g;
  let cm;
  while ((cm = cellRe.exec(rowXml)) !== null) {
    const attrs = cm[1] || '';
    const inner = cm[3] || '';
    const repeat = Math.min(Number((/table:number-columns-repeated="(\d+)"/.exec(attrs) || [])[1] || 1), 4096);
    const valueAttr = /office:value="([^"]*)"/.exec(attrs);
    const dateAttr = /office:date-value="([^"]*)"/.exec(attrs);
    const boolAttr = /office:boolean-value="([^"]*)"/.exec(attrs);
    let value;
    if (valueAttr) value = Number(valueAttr[1]);
    else if (dateAttr) value = dateAttr[1];
    else if (boolAttr) value = boolAttr[1] === 'true';
    else value = decodeEntities(inlineText(inner));
    for (let i = 0; i < repeat; i += 1) cells.push(value);
  }
  return cells;
}

// ---------------------------------------------------------------------------
// PowerPoint (.pptx)
// ---------------------------------------------------------------------------

/** Resolve a relationship target against its part's folder. */
function resolvePart(baseDir, target) {
  const parts = `${baseDir ? `${baseDir}/` : ''}${target}`.replace(/\\/g, '/').split('/');
  const out = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return out.join('/');
}

/** Parse OOXML .rels XML into rId -> resolved part path. */
function parsePptxRels(xml, baseDir) {
  const map = new Map();
  const re = /<Relationship\b[^>]*>/g;
  let m;
  while ((m = re.exec(xml))) {
    const id = (/\bId="([^"]+)"/.exec(m[0]) || [])[1];
    const target = (/\bTarget="([^"]+)"/.exec(m[0]) || [])[1];
    if (id && target) map.set(id, resolvePart(baseDir, target));
  }
  return map;
}

function pptxParagraphs(xml) {
  const out = [];
  const pRe = /<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g;
  let m;
  while ((m = pRe.exec(xml))) {
    const inner = m[1];
    const parts = [];
    const runRe = /<a:t\b[^>]*>([\s\S]*?)<\/a:t>|<a:br\b[^>]*\/>/g;
    let r;
    while ((r = runRe.exec(inner))) {
      if (r[0].startsWith('<a:br')) parts.push('\n');
      else parts.push(decodeEntities(r[1]));
    }
    const value = parts.join('').replace(/[ \t]+\n/g, '\n').trim();
    const list = /<a:buAutoNum\b/.test(inner) ? 'ordered' : /<a:buChar\b|<a:buBlip\b/.test(inner) ? 'bullet' : null;
    out.push({ text: value, list });
  }
  return out;
}

function pptxTables(xml) {
  const tables = [];
  const tblRe = /<a:tbl\b[\s\S]*?<\/a:tbl>/g;
  let tm;
  while ((tm = tblRe.exec(xml))) {
    const rows = [];
    const trRe = /<a:tr\b[\s\S]*?<\/a:tr>/g;
    let rm;
    while ((rm = trRe.exec(tm[0]))) {
      const cells = [];
      const tcRe = /<a:tc\b[\s\S]*?<\/a:tc>/g;
      let cm;
      while ((cm = tcRe.exec(rm[0]))) {
        cells.push(pptxParagraphs(cm[0]).map((p) => p.text).filter(Boolean).join('\n'));
      }
      rows.push(cells);
    }
    if (rows.length) tables.push(rows);
  }
  return tables;
}

/** One slide's XML -> ordered blocks (title, paragraphs, lists, tables) and image refs. */
function parsePptxSlide(xml, slideRels) {
  const blocks = [];
  const images = [];
  const shapeRe = /<p:(sp|pic|graphicFrame)\b[\s\S]*?<\/p:\1>/g;
  let sm;
  let sawShape = false;
  while ((sm = shapeRe.exec(xml))) {
    sawShape = true;
    const chunk = sm[0];
    if (sm[1] === 'pic') {
      const embed = (/<a:blip\b[^>]*\br:embed="([^"]+)"/.exec(chunk) || [])[1];
      const alt = (/<p:cNvPr\b[^>]*\bdescr="([^"]*)"/.exec(chunk) || [])[1] || '';
      if (embed && slideRels.has(embed)) images.push({ target: slideRels.get(embed), alt: decodeEntities(alt) });
      continue;
    }
    if (sm[1] === 'graphicFrame') {
      for (const rows of pptxTables(chunk)) blocks.push({ type: 'table', rows });
      continue;
    }
    const isTitle = /<p:ph\b[^>]*\btype="(?:title|ctrTitle)"/.test(chunk);
    for (const para of pptxParagraphs(chunk)) {
      if (!para.text) continue;
      if (isTitle && !blocks.some((b) => b.type === 'title')) blocks.push({ type: 'title', text: para.text });
      else blocks.push({ type: para.list === 'ordered' ? 'number' : para.list === 'bullet' ? 'bullet' : 'para', text: para.text });
    }
  }
  if (!sawShape) {
    for (const para of pptxParagraphs(xml)) if (para.text) blocks.push({ type: 'para', text: para.text });
  }
  return { blocks, images };
}

async function readPptxSlides(zip) {
  const presentationEntry = zip.file('ppt/presentation.xml');
  let slidePaths = [];
  if (presentationEntry) {
    const presentationXml = await presentationEntry.async('string');
    const relsEntry = zip.file('ppt/_rels/presentation.xml.rels');
    const rels = relsEntry ? parsePptxRels(await relsEntry.async('string'), 'ppt') : new Map();
    const ids = [];
    const re = /<p:sldId\b[^>]*\br:id="([^"]+)"[^>]*>/g;
    let m;
    while ((m = re.exec(presentationXml))) ids.push(m[1]);
    for (const id of ids) {
      const target = rels.get(id);
      if (target && zip.file(target)) slidePaths.push(target);
    }
  }
  if (!slidePaths.length) {
    slidePaths = Object.keys(zip.files)
      .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
      .sort((a, b) => Number((a.match(/slide(\d+)\.xml$/i) || [])[1]) - Number((b.match(/slide(\d+)\.xml$/i) || [])[1]));
  }

  const MIME = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    svg: 'image/svg+xml',
    bmp: 'image/bmp',
    avif: 'image/avif',
  };
  const mediaCache = new Map();
  const slides = [];
  for (const slidePath of slidePaths) {
    const slideXml = await zip.file(slidePath).async('string');
    const relsPath = slidePath.replace(/\/([^/]+)$/, '/_rels/$1.rels');
    const relsEntry = zip.file(relsPath);
    const slideRels = relsEntry ? parsePptxRels(await relsEntry.async('string'), path.posix.dirname(slidePath)) : new Map();
    const parsed = parsePptxSlide(slideXml, slideRels);
    const titleBlock = parsed.blocks.find((b) => b.type === 'title');
    const title = titleBlock ? titleBlock.text : '';
    const slidesImages = [];
    for (const ref of parsed.images) {
      const ext = path.posix.extname(ref.target).slice(1).toLowerCase();
      const mime = MIME[ext];
      const entry = mime ? zip.file(ref.target) : null;
      if (!entry) continue;
      let cached = mediaCache.get(ref.target);
      if (!cached) {
        cached = { data: (await entry.async('nodebuffer')).toString('base64'), mime };
        mediaCache.set(ref.target, cached);
      }
      slidesImages.push({ name: path.posix.basename(ref.target), alt: ref.alt, ...cached });
    }
    slides.push({ index: slides.length + 1, title, blocks: parsed.blocks.filter((b) => b.type !== 'title'), images: slidesImages });
  }
  return slides;
}

async function pptxread(input, inFmt, output, outFmt, opts, ctx = {}) {
  const JSZip = require('jszip');
  const zip = await JSZip.loadAsync(await fsp.readFile(input));
  const slides = await readPptxSlides(zip);
  if (!slides.length) throw new Error('This PowerPoint file holds no slides.');
  const onProgress = ctx?.onProgress || (() => {});
  const title = opts?.title || path.basename(input, path.extname(input));
  const esc = (s) => text.escapeHtml(String(s ?? ''));

  if (outFmt === 'txt') {
    const lines = [];
    slides.forEach((slide) => {
      lines.push(`Slide ${slide.index}`);
      if (slide.title) lines.push(slide.title);
      for (const b of slide.blocks) {
        if (b.type === 'table') for (const row of b.rows) lines.push(row.join('\t'));
        else lines.push(b.type === 'bullet' ? `- ${b.text}` : b.type === 'number' ? `1. ${b.text}` : b.text);
      }
      lines.push('');
      onProgress(slide.index / slides.length);
    });
    await writeText(output, `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n`);
    return { outputPath: output };
  }

  if (outFmt === 'md') {
    const lines = [];
    slides.forEach((slide) => {
      lines.push(`## ${slide.title || `Slide ${slide.index}`}`, '');
      for (const b of slide.blocks) {
        if (b.type === 'table') lines.push(markdownTable(b.rows), '');
        else if (b.type === 'bullet') lines.push(`- ${b.text}`, '');
        else if (b.type === 'number') lines.push(`1. ${b.text}`, '');
        else lines.push(b.text, '');
      }
      onProgress(slide.index / slides.length);
    });
    await writeText(output, `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n`);
    return { outputPath: output };
  }

  if (outFmt === 'html') {
    const sections = slides
      .map((slide) => {
        const parts = [`<h2>${esc(slide.title || `Slide ${slide.index}`)}</h2>`];
        for (const b of slide.blocks) {
          if (b.type === 'table') parts.push(require('./pdf').rowsToTable(b.rows));
          else if (b.type === 'bullet') parts.push(`<p class="pptx-bullet">• ${esc(b.text)}</p>`);
          else if (b.type === 'number') parts.push(`<p class="pptx-bullet">1. ${esc(b.text)}</p>`);
          else parts.push(`<p>${esc(b.text).replace(/\n/g, '<br>')}</p>`);
        }
        for (const img of slide.images) {
          parts.push(`<figure><img src="data:${img.mime};base64,${img.data}" alt="${esc(img.alt || img.name)}"></figure>`);
        }
        return `<section class="pptx-slide">\n${parts.join('\n')}\n</section>`;
      })
      .join('\n');
    onProgress(1);
    const html = `<!doctype html>
<html><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>
  body { font: 16px/1.55 -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; color: #111827; margin: 0; }
  .pptx-slide { page-break-after: always; break-after: page; padding-bottom: 1rem; }
  .pptx-slide:last-child { page-break-after: auto; break-after: auto; }
  h2 { margin: .2em 0 .6em; font-size: 1.6em; }
  .pptx-bullet { margin: .25em 0 .25em 1em; }
  figure { margin: .8em 0; }
  img { max-width: 100%; max-height: 70vh; }
  table { border-collapse: collapse; width: 100%; margin: .8em 0; }
  th, td { border: 1px solid #d0d7de; padding: 5px 8px; text-align: left; vertical-align: top; }
</style></head>
<body>${sections}</body></html>`;
    await writeText(output, html);
    return { outputPath: output };
  }

  throw new Error(`pptxread cannot write .${outFmt}`);
}

module.exports = {
  docxread,
  docxwrite,
  pptxread,
  docxwrite,
  sheetread,
  sheetwrite,
  epubread,
  epubwrite,
  rtfread,
  rtfwrite,
  rtfToText,
  rtfToBlocks,
  odfread,
  odfwrite,
  sheetToRows,
  parseBlocks,
  markdownTable,
  csvCell,
};
