'use strict';

/**
 * Typst wrapper: turn a plain text or Markdown file into a clean, styled PDF.
 *
 * The text is converted to Typst markup in this file, written to a temporary
 * `.typ` source and compiled by the bundled Typst binary. Everything runs
 * offline; the only fonts used are the ones already on the computer.
 */

const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { command, missingReason } = require('./extras');
const { runProcess, readTextFile } = require('./util');
const log = require('./log');

const TEXT_EXT = new Set(['txt', 'md', 'markdown', 'mdown', 'mkd', 'text']);

function baseName(file) {
  return path.basename(String(file || ''));
}

function stemOf(file) {
  const ext = path.extname(file);
  return path.basename(file, ext);
}

function escapeMarkup(text) {
  return String(text == null ? '' : text).replace(/[\\#$*_`<>@\[\]~]/g, (m) => `\\${m}`);
}

function typstString(text) {
  return `"${String(text == null ? '' : text)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t')}"`;
}

/** Inline Markdown: bold, italic, code and links. Everything else is escaped. */
function inline(text) {
  const source = String(text == null ? '' : text);
  const pattern = /(`+)([^`]*?)\1|\*\*([^*]+)\*\*|__([^_]+)__|\*([^*]+)\*|_([^_]+)_|\[([^\]]+)\]\(([^)\s]+)\)/g;
  let out = '';
  let last = 0;
  let m;
  while ((m = pattern.exec(source)) !== null) {
    out += escapeMarkup(source.slice(last, m.index));
    last = m.index + m[0].length;
    if (m[2] !== undefined) out += `#raw(${typstString(m[2])})`;
    else if (m[3] !== undefined) out += `#strong[${escapeMarkup(m[3])}]`;
    else if (m[4] !== undefined) out += `#strong[${escapeMarkup(m[4])}]`;
    else if (m[5] !== undefined) out += `#emph[${escapeMarkup(m[5])}]`;
    else if (m[6] !== undefined) out += `#emph[${escapeMarkup(m[6])}]`;
    else if (m[7] !== undefined && m[8] !== undefined) {
      const url = /^(https?:|mailto:)/i.test(m[8]) ? m[8] : '';
      out += url ? `#link(${typstString(url)})[${escapeMarkup(m[7])}]` : escapeMarkup(m[0]);
    }
  }
  out += escapeMarkup(source.slice(last));
  return out || '';
}

const STYLES = {
  clean: {
    font: '("Segoe UI", "Arial", "Helvetica", "Liberation Sans")',
    size: '11pt',
    margin: '(x: 2.2cm, y: 2.2cm)',
    headingColor: 'rgb("#1d3557")',
    h1: '20pt',
    h2: '15pt',
    h3: '12.5pt',
  },
  report: {
    font: '("Times New Roman", "Georgia", "Liberation Serif")',
    size: '12pt',
    margin: '(x: 2.5cm, y: 2.4cm)',
    headingColor: 'rgb("#111111")',
    h1: '18pt',
    h2: '14pt',
    h3: '12.5pt',
  },
};

function preamble(styleId) {
  const style = STYLES[styleId] || STYLES.clean;
  return [
    `#set page(paper: "a4", margin: ${style.margin})`,
    `#set text(font: ${style.font}, size: ${style.size}, lang: "en")`,
    '#set par(leading: 0.72em, spacing: 1.05em, justify: false)',
    `#show heading: set text(fill: ${style.headingColor}, weight: "bold")`,
    `#show heading.where(level: 1): set text(size: ${style.h1})`,
    `#show heading.where(level: 2): set text(size: ${style.h2})`,
    `#show heading.where(level: 3): set text(size: ${style.h3})`,
    '#show raw.where(block: true): set text(size: 9.5pt)',
    '#show raw.where(block: true): block.with(fill: luma(245), inset: 8pt, radius: 3pt, width: 100%)',
    '',
  ].join('\n');
}

/** Markdown to Typst markup. */
function markdownToTypst(source) {
  const lines = String(source || '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let paragraph = [];
  let list = null;

  const flushParagraph = () => {
    if (paragraph.length) {
      out.push(paragraph.map((l) => inline(l)).join(' '));
      paragraph = [];
    }
  };
  const flushList = () => {
    list = null;
    out.push('');
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();

    // Fenced code block.
    const fence = /^(```|~~~)\s*([A-Za-z0-9_+-]*)\s*$/.exec(trimmed);
    if (fence) {
      flushParagraph();
      flushList();
      const marker = fence[1];
      const code = [];
      for (i += 1; i < lines.length; i += 1) {
        if (lines[i].trim().startsWith(marker)) break;
        code.push(lines[i]);
      }
      out.push(`#raw(block: true, lang: none, ${typstString(code.join('\n'))})`);
      out.push('');
      continue;
    }

    if (!trimmed) {
      flushParagraph();
      flushList();
      continue;
    }

    const heading = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(trimmed);
    if (heading) {
      flushParagraph();
      flushList();
      const level = Math.min(3, Math.max(1, heading[1].length));
      out.push(`#heading(level: ${level}, outlined: true)[${inline(heading[2])}]`);
      out.push('');
      continue;
    }

    if (/^([-*_])(\s*\1){2,}\s*$/.test(trimmed)) {
      flushParagraph();
      flushList();
      out.push('#line(length: 100%, stroke: 0.5pt + luma(190))');
      out.push('');
      continue;
    }

    const bullet = /^[-*+]\s+(.*)$/.exec(line);
    if (bullet) {
      flushParagraph();
      if (list !== 'bullet') {
        flushList();
        list = 'bullet';
      }
      out.push(`- ${inline(bullet[1])}`);
      continue;
    }

    const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (numbered) {
      flushParagraph();
      if (list !== 'number') {
        flushList();
        list = 'number';
      }
      out.push(`+ ${inline(numbered[1])}`);
      continue;
    }

    const quote = /^\s*>\s?(.*)$/.exec(line);
    if (quote) {
      flushParagraph();
      flushList();
      out.push(`#quote(block: true)[${inline(quote[1])}]`);
      out.push('');
      continue;
    }

    if (list) out.push(`  ${inline(trimmed)}`);
    else paragraph.push(trimmed);
  }
  flushParagraph();
  return out.join('\n').trim();
}

/** Plain text to Typst markup: blank lines split paragraphs, single breaks stay. */
function plainTextToTypst(source) {
  const blocks = String(source || '')
    .replace(/\r\n?/g, '\n')
    .split(/\n\s*\n/)
    .map((b) => b.trim())
    .filter(Boolean);
  return blocks.map((block) => block.split('\n').map((l) => inline(l.trim())).join('#linebreak()')).join('\n\n');
}

function uniquePath(target) {
  if (!fs.existsSync(target)) return target;
  const ext = path.extname(target);
  const dir = path.dirname(target);
  const name = path.basename(target, ext);
  for (let n = 2; n < 10000; n += 1) {
    const candidate = path.join(dir, `${name} (${n})${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  return path.join(dir, `${name}-${Date.now()}${ext}`);
}

/**
 * Build a PDF from a text or Markdown file.
 *
 * @param {{path: string, output?: string, style?: string}} payload
 * @returns {Promise<{ok: true, output: string, bytes: number, pages?: number}>}
 */
async function textToPdf(payload) {
  const target = String((payload && payload.path) || '').trim();
  if (!target) throw new Error('Choose a text or Markdown file first.');
  let stat;
  try {
    stat = fs.statSync(target);
  } catch {
    throw new Error(`The file "${baseName(target)}" does not exist.`);
  }
  if (!stat.isFile()) throw new Error(`"${baseName(target)}" is a folder, not a file.`);
  const ext = path.extname(target).slice(1).toLowerCase();
  if (!TEXT_EXT.has(ext)) {
    throw new Error(`Typst turns text and Markdown into PDFs; choose a .txt or .md file, not "${baseName(target)}".`);
  }

  const cmd = command('typst');
  if (!cmd) throw new Error(missingReason('typst', 'Typst'));

  let raw;
  try {
    raw = await readTextFile(target);
  } catch {
    throw new Error(`Could not read "${baseName(target)}"; check that it is a plain text file and try again.`);
  }
  if (!raw || !raw.trim()) throw new Error(`The file "${baseName(target)}" is empty; add some text first.`);

  const styleId = STYLES[payload && payload.style] ? payload.style : 'clean';
  const isMarkdown = ['md', 'markdown', 'mdown', 'mkd'].includes(ext);
  let body = isMarkdown ? markdownToTypst(raw) : plainTextToTypst(raw);
  if (!isMarkdown) {
    const title = `#heading(level: 1, outlined: true)[${escapeMarkup(stemOf(target))}]\n\n`;
    body = (body ? title + body : `#heading(level: 1, outlined: true)[${escapeMarkup(stemOf(target))}]`).trim();
  }
  const source = `${preamble(styleId)}${body}\n`;

  const outDir = path.dirname(target);
  const output = String((payload && payload.output) || '').trim() || uniquePath(path.join(outDir, `${stemOf(target)}.pdf`));
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'omnicast-typst-'));
  try {
    await fsp.writeFile(path.join(tempDir, 'document.typ'), source, 'utf8');
    await runProcess(cmd.cmd, [...cmd.preArgs, 'compile', 'document.typ', output], { cwd: tempDir });
  } catch (err) {
    await fsp.rm(output, { force: true }).catch(() => {});
    log.warn('typst_compile_failed', { error: (err && err.message) || String(err) });
    throw new Error(`Could not build a PDF from "${baseName(target)}"; check that it is plain text or Markdown and try again.`);
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
  let bytes = 0;
  try {
    bytes = fs.statSync(output).size;
  } catch {
    bytes = 0;
  }
  if (!bytes) throw new Error(`Could not build a PDF from "${baseName(target)}"; no PDF was written.`);
  return { ok: true, output, bytes, style: styleId };
}

module.exports = { textToPdf };
