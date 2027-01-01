'use strict';

const { readTextFile, writeTextEncoded } = require('../util');

/**
 * Text and markup: txt, md, html, and subtitle formats.
 *
 * Everything here is string-to-string, which makes it the most reliable part of
 * the app — no native code, no codecs, just parsing.
 */

async function run(input, inFmt, output, outFmt, opts, ctx) {
  // Any encoding in, because a text file saved by Notepad or a simulator is as
  // often UTF-16 or Windows-1252 as it is UTF-8.
  const raw = await readTextFile(input);
  let body;

  if (outFmt === 'html') {
    body = await toHtml(raw, inFmt, opts);
  } else if (outFmt === 'md') {
    body = await fromHtmlOrText(await asHtml(raw, inFmt, opts));
  } else if (outFmt === 'txt') {
    body = toPlainText(raw, inFmt);
  } else {
    throw new Error(`text engine cannot write .${outFmt}`);
  }

  await writeTextEncoded(output, body, opts || {});
  return { outputPath: output };
}

/** Normalise any markup/text input into HTML. */
async function asHtml(raw, inFmt, opts) {
  if (inFmt === 'html') return raw;
  if (inFmt === 'md') return markdownToHtml(raw);
  return `<pre>${escapeHtml(raw)}</pre>`;
}

async function toHtml(raw, inFmt, opts) {
  const body = await asHtml(raw, inFmt, opts);
  return wrapHtml(body);
}

function markdownToHtml(md) {
  const { marked } = require('marked');
  return marked.parse(md, { gfm: true, breaks: false });
}

/**
 * HTML -> Markdown, via turndown with GFM tables and fenced code.
 *
 * Turndown builds a DOM and walks it recursively, so a document with tens of
 * thousands of nested elements blows the stack (`node.textContent` alone is a
 * recursive walk in the DOM implementation). Real books converted by other
 * tools do contain that kind of markup, so the failure is caught and retried
 * with a flat, non-recursive pass rather than losing the conversion.
 */
async function htmlToMarkdown(html) {
  const source = stripNonContent(html);
  try {
    return await htmlToMarkdownTree(source);
  } catch (err) {
    if (!(err instanceof RangeError)) throw err;
    return htmlToPlainMarkdown(source);
  }
}

/**
 * Drop everything in a document that is instruction rather than words.
 *
 * A stylesheet is not part of the document: without this a converted file
 * opens with a paragraph of CSS, and the <head> title is not the book's text
 * either. Kindle books and the HTML this app writes itself both carry them.
 */
function stripNonContent(html) {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<head[\s\S]*?<\/head>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\?xml[\s\S]*?\?>/gi, '');
}

/** Markdown without a DOM: enough structure to read, no recursion. */
function htmlToPlainMarkdown(html) {
  const blocks = stripNonContent(html)
    .replace(/<(\/?)(h[1-6])[^>]*>/gi, (_m, close, tag) => (close ? '\n\n' : `\n\n${'#'.repeat(Number(tag[1]))} `))
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|section|article|blockquote|ul|ol|li|tr|figure|figcaption)>/gi, '\n\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return `${blocks}\n`;
}

/** The DOM-based path (turndown + its DOM implementation). */
async function htmlToMarkdownTree(html) {
  const TurndownService = require('turndown');
  const service = new TurndownService({
    headingStyle: 'atx',
    hr: '---',
    bulletListMarker: '-',
    codeBlockStyle: 'fenced',
    emDelimiter: '_',
  });

  // GFM tables.
  service.addRule('table', {
    filter: ['table'],
    replacement: (content, node) => tableToMarkdown(node),
  });
  service.addRule('strikethrough', {
    filter: (node) => node.nodeName === 'DEL' || node.nodeName === 'S',
    replacement: (content) => `~~${content}~~`,
  });
  service.keep(['sub', 'sup']);

  return service.turndown(html || '');
}

function tableToMarkdown(table) {
  const rows = [];
  const walk = (node) => {
    for (const child of node.childNodes || []) {
      if (child.nodeName === 'TR') {
        const cells = [];
        for (const cell of child.childNodes || []) {
          if (cell.nodeName === 'TD' || cell.nodeName === 'TH') {
            cells.push((cell.textContent || '').replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim());
          }
        }
        rows.push(cells);
      } else {
        walk(child);
      }
    }
  };
  walk(table);
  if (!rows.length) return '';
  const width = Math.max(...rows.map((r) => r.length));
  const pad = (r) => [...r, ...Array(width - r.length).fill('')];
  const [head, ...body] = rows;
  const lines = [
    `| ${pad(head).join(' | ')} |`,
    `| ${Array(width).fill('---').join(' | ')} |`,
    ...body.map((r) => `| ${pad(r).join(' | ')} |`),
  ];
  return `\n\n${lines.join('\n')}\n\n`;
}

/** HTML (or markdown) -> markdown, used when the input is either. */
async function fromHtmlOrText(html) {
  // Through the same path as everything else, so tables survive and a document
  // the DOM-based converter cannot handle still converts.
  return htmlToMarkdown(html);
}

/** Anything -> reasonable plain text. */
function toPlainText(raw, inFmt) {
  if (inFmt === 'txt') return raw;
  if (inFmt === 'md') return markdownToPlain(raw);
  if (inFmt === 'html') return htmlToPlain(raw);
  if (isSubtitle(inFmt)) {
    return parseSubtitle(raw, inFmt)
      .map((c) => c.text)
      .join('\n\n');
  }
  return raw;
}

function markdownToPlain(md) {
  let s = md;
  s = s.replace(/```[\s\S]*?```/g, (block) => block.replace(/```[^\n]*\n?/g, ''));
  s = s.replace(/^\s{0,3}(#{1,6})\s+(.*)$/gm, '$2');
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  s = s.replace(/(\*\*|__)(.*?)\1/g, '$2');
  s = s.replace(/(\*|_)(.*?)\1/g, '$2');
  s = s.replace(/`([^`]+)`/g, '$1');
  s = s.replace(/^\s{0,3}>\s?/gm, '');
  s = s.replace(/^\s*[-*+]\s+/gm, '- ');
  s = s.replace(/^\s*\d+\.\s+/gm, (m) => m.trim() + ' ');
  s = s.replace(/^\s{0,3}([-*_]\s*){3,}$/gm, '');
  return s.replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

function htmlToPlain(html) {
  return stripNonContent(html)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|section|article|h[1-6]|li|tr|blockquote|pre)>/gi, '\n')
    .replace(/<\/t[dh]>/gi, '\t')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim() + '\n';
}

function wrapHtml(body, title = 'Document') {
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>
body{font:16px/1.65 -apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;color:#111827;max-width:46rem;margin:2.5rem auto;padding:0 1.25rem}
pre{background:#f6f8fa;padding:14px;border-radius:8px;overflow:auto}
code{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:.9em}
table{border-collapse:collapse;width:100%}
th,td{border:1px solid #d0d7de;padding:6px 10px;text-align:left}
img{max-width:100%}
</style></head>
<body>
${body}
</body></html>`;
}

// ---------------------------------------------------------------------------
// subtitles
// ---------------------------------------------------------------------------

/** Formats that hold cues rather than prose. */
const SUB_FORMATS = new Set(['srt', 'vtt', 'ass', 'sbv', 'lrc', 'smi', 'sub']);

function isSubtitle(fmt) {
  return SUB_FORMATS.has(fmt);
}

/** Parse any subtitle dialect into the same cue list. */
function parseSubtitle(text, fmt) {
  if (fmt === 'ass') return parseAss(text);
  if (fmt === 'sbv') return parseSbv(text);
  if (fmt === 'lrc') return parseLrc(text);
  if (fmt === 'smi') return parseSami(text);
  if (fmt === 'sub') return parseMicroDvd(text);
  return parseSrtVtt(text, fmt);
}

/** Write cues in the requested dialect. */
function writeSubtitle(cues, fmt) {
  if (fmt === 'ass') return writeAss(cues);
  if (fmt === 'sbv') return writeSbv(cues);
  if (fmt === 'lrc') return writeLrc(cues);
  if (fmt === 'smi') return writeSami(cues);
  if (fmt === 'sub') return writeMicroDvd(cues);
  if (fmt === 'vtt') {
    return ['WEBVTT', ...cues.map((c) => `${c.start} --> ${c.end}\n${c.text}`)].join('\n\n') + '\n';
  }
  return (
    cues
      .map((c, i) => `${i + 1}\n${c.start.replace('.', ',')} --> ${c.end.replace('.', ',')}\n${c.text}`)
      .join('\n\n') + '\n'
  );
}

/** "00:00:01.250" -> 1250 ms. Unknown times count as zero. */
function timeToMs(t) {
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?$/.exec(String(t).trim());
  if (!m) return 0;
  const ms = Number(String(m[4] || '0').padEnd(3, '0'));
  return ((Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000) + ms;
}

function msToTime(ms) {
  const total = Math.max(0, Math.round(ms));
  const h = Math.floor(total / 3600000);
  const m = Math.floor((total % 3600000) / 60000);
  const s = Math.floor((total % 60000) / 1000);
  const milli = total % 1000;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(milli).padStart(3, '0')}`;
}

/** SRT / WebVTT: blocks of a timing line followed by cue text. */
function parseSrtVtt(text, fmt) {
  const normalised = String(text).replace(/\r\n?/g, '\n').replace(/^\uFEFF/, '');
  const blocks = normalised.split(/\n{2,}/);
  const cues = [];

  for (const block of blocks) {
    const lines = block.split('\n').filter((l) => l.trim() !== '');
    if (!lines.length) continue;
    if (/^WEBVTT/i.test(lines[0])) {
      lines.shift();
      if (!lines.length) continue;
    }
    // The first line is either the timing itself (SubRip cues with no index are
    // common) or a label: the numeric cue counter in SRT, or the cue identifier
    // WebVTT allows. Either way the timing is the line after it.
    let i = lines[0].includes('-->') ? 0 : 1;
    const timing = lines[i];
    if (!timing || !timing.includes('-->')) continue;

    const [startRaw, endRaw] = timing.split('-->').map((s) => s.trim());
    const start = normaliseTime(startRaw);
    const end = normaliseTime((endRaw || '').split(/\s+/)[0]);
    const body = stripCueMarkup(lines.slice(i + 1).join('\n'));
    if (!body) continue;

    cues.push({ start, end, time: `${start} --> ${end}`, text: body });
  }
  return cues;
}

/**
 * SubStation Alpha (.ass / .ssa).
 *
 * The events section is a comma-separated table whose last field is the text
 * itself, so the split has to stop after the known field count — a line of
 * dialogue can contain commas. Times are `H:MM:SS.cc`.
 */
function parseAss(text) {
  const lines = String(text).replace(/\r\n?/g, '\n').replace(/^\uFEFF/, '').split('\n');
  const cues = [];
  let fields = null;
  let inEvents = false;

  for (const raw of lines) {
    const line = raw.trim();
    if (/^\[events\]/i.test(line)) {
      inEvents = true;
      continue;
    }
    if (/^\[/.test(line)) {
      inEvents = false;
      continue;
    }
    if (!inEvents) continue;

    if (/^format\s*:/i.test(line)) {
      fields = line
        .slice(line.indexOf(':') + 1)
        .split(',')
        .map((f) => f.trim().toLowerCase());
      continue;
    }
    if (!/^dialogue\s*:/i.test(line)) continue;

    const order = fields && fields.length ? fields : ['layer', 'start', 'end', 'style', 'name', 'marginl', 'marginr', 'marginv', 'effect', 'text'];
    const startAt = order.indexOf('start');
    const endAt = order.indexOf('end');
    const textAt = order.indexOf('text');
    const head = line.slice(line.indexOf(':') + 1).split(',');
    if (startAt < 0 || endAt < 0 || textAt < 0 || head.length <= textAt) continue;

    // Rejoin everything from the text field onwards: those commas are speech.
    const body = head.slice(textAt).join(',');
    const start = normaliseTime(head[startAt].trim());
    const end = normaliseTime(head[endAt].trim());
    const spoken = stripCueMarkup(body);
    if (!spoken) continue;
    cues.push({ start, end, time: `${start} --> ${end}`, text: spoken });
  }
  return cues;
}

/** SubViewer (.sbv): "0:00:01.000,0:00:03.000" then the line. */
function parseSbv(text) {
  const normalised = String(text).replace(/\r\n?/g, '\n').replace(/^\uFEFF/, '');
  const cues = [];
  for (const block of normalised.split(/\n{2,}/)) {
    const lines = block.split('\n').filter((l) => l !== '');
    if (!lines.length) continue;
    const m = /^(\d?\d:\d{2}:\d{2}[.,]\d{1,3})\s*,\s*(\d?\d:\d{2}:\d{2}[.,]\d{1,3})/.exec(lines[0].trim());
    if (!m) continue;
    const start = normaliseTime(m[1]);
    const end = normaliseTime(m[2]);
    const body = stripCueMarkup(lines.slice(1).join('\n'));
    if (!body) continue;
    cues.push({ start, end, time: `${start} --> ${end}`, text: body });
  }
  return cues;
}

/**
 * LRC lyrics: "[mm:ss.xx]line". A line carries no end time, so each cue ends
 * where the next one starts (or four seconds later for the last).
 */
function parseLrc(text) {
  const normalised = String(text).replace(/\r\n?/g, '\n').replace(/^\uFEFF/, '');
  const found = [];
  for (const line of normalised.split('\n')) {
    const m = /^\s*((?:\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?\])+)\s*(.*)$/.exec(line);
    if (!m) continue;
    const stamps = m[1].match(/\d{1,3}:\d{2}(?:[.:]\d{1,3})?/g) || [];
    const body = m[2].trim();
    for (const stamp of stamps) {
      // [mm:ss.xx] has no hours: the first part is minutes.
      const parts = /^(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?$/.exec(stamp);
      if (!parts) continue;
      const ms = Number(parts[1]) * 60000 + Number(parts[2]) * 1000 + Number(String(parts[3] || '0').padEnd(3, '0'));
      found.push({ at: ms, text: body });
    }
  }
  found.sort((a, b) => a.at - b.at);
  return found.map((cue, i) => {
    const next = found[i + 1];
    const start = msToTime(cue.at);
    const end = msToTime(next && next.at > cue.at ? next.at : cue.at + 4000);
    return { start, end, time: `${start} --> ${end}`, text: cue.text };
  }).filter((c) => c.text);
}

/**
 * SAMI (.smi): "<SYNC Start=1000><P Class=ENCC>line".
 * Each sync point starts a caption; the next one ends it.
 */
function parseSami(text) {
  const normalised = String(text).replace(/\r\n?/g, '\n').replace(/^\uFEFF/, '');
  const marks = [];
  const re = /<sync\s+start\s*=\s*"?(\d+)"?[^>]*>([\s\S]*?)(?=<sync\s|$)/gi;
  let m;
  while ((m = re.exec(normalised)) !== null) {
    const at = Number(m[1]);
    const body = stripCueMarkup(
      m[2]
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/p[^>]*>/gi, '\n')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
    );
    marks.push({ at, text: body });
  }
  return marks
    .map((mark, i) => {
      const next = marks[i + 1];
      if (!mark.text) return null;
      const start = msToTime(mark.at);
      const end = msToTime(next && next.at > mark.at ? next.at : mark.at + 3000);
      return { start, end, time: `${start} --> ${end}`, text: mark.text };
    })
    .filter(Boolean);
}

/**
 * MicroDVD (.sub): "{start}{end}line", with frame numbers at 25 fps and a pipe
 * between two lines of one cue. Inline `{Y:i}` style tags are not words.
 */
function parseMicroDvd(text) {
  const normalised = String(text).replace(/\r\n?/g, '\n').replace(/^\uFEFF/, '');
  const cues = [];
  for (const raw of normalised.split('\n')) {
    const m = /^\s*\{(\d+)\}\{(\d+)\}(.*)$/.exec(raw);
    if (!m) continue;
    const body = stripCueMarkup(
      m[3]
        .replace(/\{[a-zA-Z]:[^}]*\}/g, '')
        .split('|')
        .join('\n')
    );
    if (!body) continue;
    const start = msToTime(Number(m[1]) * 40);
    const end = msToTime(Number(m[2]) * 40);
    cues.push({ start, end, time: `${start} --> ${end}`, text: body });
  }
  return cues;
}

/** Cues -> MicroDVD at 25 fps (the frame rate the format assumes by default). */
function writeMicroDvd(cues) {
  const frame = (t) => Math.round(timeToMs(t) / 40);
  return (
    cues
      .map((c) => `{${frame(c.start)}}{${frame(c.end)}}${String(c.text).replace(/\n/g, '|')}`)
      .join('\n') + '\n'
  );
}

/** Cues -> ASS, with a style table every player understands. */
function writeAss(cues) {
  const stamp = (t) => {
    const ms = timeToMs(t);
    const h = Math.floor(ms / 3600000);
    const m = Math.floor((ms % 3600000) / 60000);
    const s = Math.floor((ms % 60000) / 1000);
    const cs = Math.floor((ms % 1000) / 10);
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
  };
  const events = cues.map((c) => {
    const body = String(c.text).replace(/\n/g, '\\N');
    return `Dialogue: 0,${stamp(c.start)},${stamp(c.end)},Default,,0,0,0,,${body}`;
  });
  return [
    '[Script Info]',
    '; Written by Omnicast',
    'ScriptType: v4.00+',
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    'PlayResX: 1920',
    'PlayResY: 1080',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    'Style: Default,Arial,54,&H00FFFFFF,&H000000FF,&H00000000,&H64000000,0,0,0,0,100,100,0,0,1,2,1,2,60,60,50,1',
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ...events,
    '',
  ].join('\n');
}

/** Cues -> SubViewer. */
function writeSbv(cues) {
  const stamp = (t) => {
    const ms = timeToMs(t);
    const h = Math.floor(ms / 3600000);
    const m = Math.floor((ms % 3600000) / 60000);
    const s = Math.floor((ms % 60000) / 1000);
    const milli = ms % 1000;
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(milli).padStart(3, '0')}`;
  };
  return cues.map((c) => `${stamp(c.start)},${stamp(c.end)}\n${c.text}`).join('\n\n') + '\n';
}

/** Cues -> LRC lyrics (one timestamp per line, no end times in the format). */
function writeLrc(cues) {
  const stamp = (t) => {
    const ms = timeToMs(t);
    const m = Math.floor(ms / 60000);
    const s = (ms % 60000) / 1000;
    return `${String(m).padStart(2, '0')}:${s.toFixed(2).padStart(5, '0')}`;
  };
  return cues.map((c) => `[${stamp(c.start)}]${String(c.text).replace(/\n/g, ' ')}`).join('\n') + '\n';
}

/**
 * Cues -> SAMI.
 *
 * A .smi really is an HTML body wrapped in `<SAMI>`/`<HEAD>`/`<BODY>` tags, and
 * starting with `<!doctype html>` instead would make the result read back as a
 * web page rather than as subtitles.
 */
function writeSami(cues) {
  const body = cues
    .map(
      (c) =>
        `<SYNC Start=${timeToMs(c.start)}><P Class=ENCC>${escapeHtml(c.text).replace(/\n/g, '<br>')}\n<SYNC Start=${timeToMs(c.end)}><P Class=ENCC>&nbsp;`
    )
    .join('\n');
  return `<SAMI>
<HEAD>
<TITLE>Subtitles</TITLE>
<STYLE TYPE="text/css">
<!--
P { margin-left: 8pt; margin-right: 8pt; margin-bottom: 2pt; margin-top: 2pt; font-size: 20pt; text-align: center; font-family: Arial; font-weight: normal; color: white; }
.ENCC { Name: English; lang: en-US; }
BODY { background-color: black; }
-->
</STYLE>
</HEAD>
<BODY>
${body}
</BODY>
</SAMI>
`;
}

/**
 * Cue text -> plain text.
 *
 * Two markup dialects have to come out here: the HTML-ish tags SubRip and
 * WebVTT allow (`<i>`, `<font color=...>`, `<v Speaker>`) and the ASS/SSA
 * override blocks that scene-release subtitles are full of — `{\an8}` for
 * top-positioned signs, `{\i1}`, `{\pos(...)}`. Those are instructions to the
 * renderer, not words, so leaving them in would put "{an8}" in the transcript.
 */
function stripCueMarkup(raw) {
  return String(raw)
    .replace(/\{\\[^}]*\}/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/\\N/g, '\n')
    .replace(/\\h/g, ' ')
    .trim();
}

function normaliseTime(t) {
  const s = String(t).trim().replace(',', '.');
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?$/.exec(s);
  if (!m) return s;
  const h = m[1] ? String(m[1]).padStart(2, '0') : '00';
  // ASS writes centiseconds, SRT writes milliseconds. Padding to three keeps
  // every output a valid SRT/VTT time as well as the one it is written as.
  const ms = m[4] ? `.${String(m[4]).padEnd(3, '0')}` : '';
  return `${h}:${m[2].padStart(2, '0')}:${m[3]}${ms}`;
}

/**
 * Prose -> cues.
 *
 * Text and markup have no timings, so a paragraph becomes one cue: three
 * seconds of reading time, one after another. That is how a transcript becomes
 * a subtitle file, and it is better than writing an empty one.
 */
function cuesFromMarkup(raw, fmt) {
  const plain = fmt === 'txt' ? raw : toPlainText(raw, fmt);
  const paragraphs = String(plain)
    .replace(/\r\n?/g, '\n')
    .split(/\n\s*\n/)
    .flatMap((block) => block.split('\n'))
    .map((line) => line.trim())
    .filter((line) => line && !/^[-=*_#]{3,}$/.test(line));

  const SPOKEN = 3000;
  return paragraphs.map((text, i) => {
    const start = msToTime(i * SPOKEN);
    const end = msToTime(i * SPOKEN + SPOKEN - 400);
    return { start, end, time: `${start} --> ${end}`, text };
  });
}

async function subtitleRun(input, inFmt, output, outFmt, opts = {}) {
  const raw = await readTextFile(input);
  const cues = isSubtitle(inFmt) ? parseSubtitle(raw, inFmt) : cuesFromMarkup(raw, inFmt);

  if (isSubtitle(outFmt)) {
    if (!cues.length) {
      throw new Error('No cues were found in this file, so there is nothing to convert.');
    }
    await writeTextEncoded(output, writeSubtitle(cues, outFmt), opts);
    return { outputPath: output };
  }

  if (outFmt === 'html') {
    const body = `<div class="transcript">${cues
      .map(
        (c) =>
          `<p><strong>${escapeHtml(c.time)}</strong><br>${escapeHtml(c.text).replace(/\n/g, '<br>')}</p>`
      )
      .join('\n')}</div>`;
    await writeTextEncoded(output, wrapHtml(body), opts);
    return { outputPath: output };
  }

  // txt / md: keep the timings, drop the cue machinery.
  const body = cues
    .map((c) => (outFmt === 'md' ? `**${c.time}**\n\n${c.text}` : `${c.time}\n${c.text}`))
    .join('\n\n');
  await writeTextEncoded(output, `${body}\n`, opts);
  return { outputPath: output };
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

module.exports = {
  run,
  subtitleRun,
  parseSubtitle,
  writeSubtitle,
  cuesFromMarkup,
  isSubtitle,
  SUB_FORMATS,
  timeToMs,
  msToTime,
  markdownToHtml,
  markdownToPlain,
  htmlToMarkdown,
  htmlToMarkdownTree,
  htmlToPlainMarkdown,
  htmlToPlain,
  toPlainText,
  wrapHtml,
  escapeHtml,
};
