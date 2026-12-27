'use strict';

const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const JSZip = require('jszip');

const { canon, meta } = require('../formats');
const { safeName, ensureDir } = require('../util');
const { toolError } = require('../plain-error');

/**
 * Map packs (`.mappack`).
 *
 * A map pack is a container, not a medium. In the wild one is almost always a
 * zip holding map files, a folder tree and an index; some tools write an opaque
 * binary instead. Both are handled, because "it is a file type we should open"
 * is the whole point of supporting it:
 *
 * - **Reading** produces an index — what is inside, how big each part is, and
 *   what kind of file each part is — as JSON, CSV, Markdown, HTML or plain text.
 *   With the unpack option the contents are written out beside the index too.
 * - **Writing** wraps any single file into a pack: the file itself, plus an
 *   index describing it.
 *
 * Sizes and checksums come from the zip central directory rather than from
 * decompressing everything, so a multi-gigabyte pack is indexed as quickly as a
 * small one.
 */

// ---------------------------------------------------------------------------
// container sniffing
// ---------------------------------------------------------------------------

const ZIP_SIGNATURES = [
  [0x50, 0x4b, 0x03, 0x04], // local file header
  [0x50, 0x4b, 0x05, 0x06], // empty archive
  [0x50, 0x4b, 0x07, 0x08], // spanned archive
];

function isZip(buf) {
  return ZIP_SIGNATURES.some(
    (sig) => buf.length >= sig.length && sig.every((byte, i) => buf[i] === byte)
  );
}

// Magic numbers worth naming in an opaque pack. Deliberately short: this is a
// "what am I looking at" report, not a format detector.
const SIGNATURES = [
  { name: 'PNG image', bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  { name: 'JPEG image', bytes: [0xff, 0xd8, 0xff] },
  { name: 'GIF image', bytes: [0x47, 0x49, 0x46, 0x38] },
  { name: 'PDF document', bytes: [0x25, 0x50, 0x44, 0x46] },
  { name: 'Zip archive', bytes: [0x50, 0x4b, 0x03, 0x04] },
  { name: 'RIFF container', bytes: [0x52, 0x49, 0x46, 0x46] },
  { name: 'Ogg stream', bytes: [0x4f, 0x67, 0x67, 0x53] },
  { name: 'MPEG transport stream', bytes: [0x47] },
  { name: 'Matroska / WebM', bytes: [0x1a, 0x45, 0xdf, 0xa3] },
  { name: 'FLAC audio', bytes: [0x66, 0x4c, 0x61, 0x43] },
  { name: 'Mach-O binary', bytes: [0xcf, 0xfa, 0xed, 0xfe] },
  { name: 'ELF binary', bytes: [0x7f, 0x45, 0x4c, 0x46] },
  { name: 'Windows executable', bytes: [0x4d, 0x5a] },
  { name: 'SQLite database', bytes: [0x53, 0x51, 0x4c, 0x69, 0x74, 0x65] },
];

const TEXT_HEAD = 512 * 1024; // how much of an opaque pack we look at

// ---------------------------------------------------------------------------
// indexing
// ---------------------------------------------------------------------------

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * Read the zip index without decompressing anything.
 *
 * `_data` is JSZip's own bookkeeping for the central directory; every field is
 * optional, so each one is guarded and missing values simply become null rather
 * than a wrong number.
 */
function zipEntries(zip) {
  const entries = [];
  for (const name of Object.keys(zip.files)) {
    const entry = zip.files[name];
    const d = entry._data || {};
    entries.push({
      path: name,
      dir: Boolean(entry.dir),
      bytes: typeof d.uncompressedSize === 'number' ? d.uncompressedSize : null,
      compressed: typeof d.compressedSize === 'number' ? d.compressedSize : null,
      crc: typeof d.crc32 === 'number' ? d.crc32.toString(16).padStart(8, '0') : null,
      modified: entry.date instanceof Date && !Number.isNaN(entry.date.getTime()) ? entry.date.toISOString() : null,
      kind: describeEntry(name, entry.dir),
    });
  }
  return entries.sort((a, b) => a.path.localeCompare(b.path));
}

/** What kind of file an entry is, by its extension, in Omnicast's own terms. */
function describeEntry(name, isDir) {
  if (isDir) return 'folder';
  const ext = path.extname(name).slice(1);
  const key = canon(ext);
  if (!key) return ext ? `${ext} file` : 'file';
  return `${meta(key).label} (.${key})`;
}

/** Offsets of known magic numbers inside an opaque pack. */
function findSignatures(buf) {
  const head = buf.subarray(0, TEXT_HEAD);
  const findings = [];
  for (let i = 0; i < head.length; i += 1) {
    for (const sig of SIGNATURES) {
      const { bytes } = sig;
      if (i + bytes.length > head.length) continue;
      let hit = true;
      for (let j = 0; j < bytes.length; j += 1) {
        if (head[i + j] !== bytes[j]) {
          hit = false;
          break;
        }
      }
      if (hit) {
        findings.push({ offset: i, name: sig.name, detail: `${bytes.length} byte signature` });
        // Skip past this signature; adjacent scans would report every byte of it.
        i += bytes.length - 1;
      }
    }
    if (findings.length >= 64) break;
  }
  return findings;
}

/** Printable runs inside an opaque pack — often the only readable thing in it. */
function findStrings(buf) {
  const head = buf.subarray(0, TEXT_HEAD);
  const text = head.toString('latin1');
  const out = [];
  const seen = new Set();
  const re = /[\x20-\x7e]{6,}/g;
  let m;
  while ((m = re.exec(text)) && out.length < 40) {
    const value = m[0].trim();
    if (value.length < 6) continue;
    // Packed binaries are full of short repeated runs; the long ones are the
    // ones worth showing.
    if (seen.has(value)) continue;
    seen.add(value);
    out.push({ offset: m.index, name: 'Text', detail: value.slice(0, 96) });
  }
  return out;
}

function hexDump(buf, length = 64) {
  const lines = [];
  const slice = buf.subarray(0, length);
  for (let i = 0; i < slice.length; i += 16) {
    const chunk = slice.subarray(i, i + 16);
    const hex = [...chunk].map((b) => b.toString(16).padStart(2, '0')).join(' ');
    const ascii = [...chunk].map((b) => (b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : '.')).join('');
    lines.push(`${i.toString(16).padStart(6, '0')}  ${hex.padEnd(47)}  ${ascii}`);
  }
  return lines.join('\n');
}

/**
 * Everything we can say about a pack, as one plain object.
 * @returns {Promise<object>}
 */
async function inspectPack(file) {
  const buf = await fsp.readFile(file);
  const name = path.basename(file);

  const pack = {
    format: 'mappack',
    file: name,
    bytes: buf.length,
    sha256: sha256(buf),
    inspector: 'Omnicast',
    storage: null,
    summary: null,
    entries: [],
    findings: [],
    notes: [],
  };

  if (isZip(buf)) {
    pack.storage = 'zip';
    let zip;
    try {
      zip = await JSZip.loadAsync(buf);
    } catch (err) {
      // A zip header on something that will not open: report the bytes instead
      // of failing outright, because the file is still a file.
      pack.storage = 'binary';
      pack.notes.push(toolError(err, { action: 'open the zipped pack', file: name, next: 'try another copy of the file.', tool: 'archive' }));
    }
    if (zip) {
      pack.entries = zipEntries(zip);
      const files = pack.entries.filter((e) => !e.dir);
      const folders = pack.entries.length - files.length;
      const total = files.reduce((sum, e) => sum + (e.bytes || 0), 0);
      const kinds = {};
      for (const e of files) {
        const key = e.kind || 'file';
        kinds[key] = (kinds[key] || 0) + 1;
      }
      pack.summary = { files: files.length, folders, uncompressedBytes: total, kinds };
      return pack;
    }
  }

  pack.storage = 'binary';
  pack.findings = [...findSignatures(buf), ...findStrings(buf)];
  pack.summary = {
    files: 0,
    folders: 0,
    uncompressedBytes: 0,
    kinds: {},
    readableCharacters: pack.findings.filter((f) => f.name === 'Text').length,
  };
  pack.notes.push(
    'This pack is not a zip container, so its contents cannot be listed or extracted. ' +
      'The report below describes the bytes themselves.'
  );
  pack.header = hexDump(buf);
  return pack;
}

// ---------------------------------------------------------------------------
// rendering
// ---------------------------------------------------------------------------

/** The pack as a table: entries for a zip, findings for anything else. */
function tabulate(pack) {
  if (pack.storage === 'zip') {
    return {
      columns: ['Path', 'Kind', 'Bytes', 'Packed', 'CRC-32', 'Modified'],
      rows: pack.entries.map((e) => [
        e.path,
        e.kind,
        e.dir ? '-' : String(e.bytes ?? ''),
        e.dir ? '-' : String(e.compressed ?? ''),
        e.crc || '',
        e.modified ? e.modified.slice(0, 19).replace('T', ' ') : '',
      ]),
    };
  }
  return {
    columns: ['Offset', 'Signature', 'Detail'],
    rows: pack.findings.map((f) => [hexOffset(f.offset), f.name, f.detail || '']),
  };
}

function hexOffset(n) {
  return `0x${Number(n || 0).toString(16).padStart(6, '0')}`;
}

function summarize(pack) {
  const s = pack.summary || {};
  if (pack.storage === 'zip') {
    const kinds = Object.entries(s.kinds || {})
      .sort((a, b) => b[1] - a[1])
      .map(([k, n]) => `${n} × ${k}`)
      .join(', ');
    return (
      `${s.files} file${s.files === 1 ? '' : 's'} and ${s.folders} folder${s.folders === 1 ? '' : 's'}, ` +
      `${humanBytes(s.uncompressedBytes)} uncompressed` +
      (kinds ? ` — ${kinds}` : '')
    );
  }
  return `Opaque binary pack, ${humanBytes(pack.bytes)}, ${(pack.findings || []).length} findings`;
}

function humanBytes(bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let n = Number(bytes) || 0;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i += 1;
  }
  return `${n >= 10 || i === 0 ? Math.round(n) : n.toFixed(1)} ${units[i]}`;
}

function renderJson(pack) {
  return `${JSON.stringify(pack, null, 2)}\n`;
}

function csvCell(value) {
  const s = value == null ? '' : String(value);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function renderCsv(pack) {
  const { columns, rows } = tabulate(pack);
  // The pack name travels in every row: a bare table of paths does not say
  // which pack it came from once the file has been moved or several have been
  // concatenated together.
  const header = ['Pack', ...columns];
  const body = rows.map((r) => [pack.file, ...r]);
  return `${[header, ...body].map((r) => r.map(csvCell).join(',')).join('\n')}\n`;
}

function renderText(pack) {
  const { columns, rows } = tabulate(pack);
  const widths = columns.map((c, i) =>
    Math.max(c.length, ...rows.map((r) => String(r[i] ?? '').length))
  );
  const line = (cells) =>
    cells.map((c, i) => String(c ?? '').padEnd(widths[i])).join('  ').trimEnd();
  const out = [
    `Map pack: ${pack.file}`,
    summarize(pack),
    `SHA-256: ${pack.sha256}`,
    '',
    line(columns),
    widths.map((w) => '-'.repeat(w)).join('  '),
    ...rows.map(line),
  ];
  if (pack.header) out.push('', 'Header', '------', pack.header);
  for (const note of pack.notes || []) out.push('', `Note: ${note}`);
  return `${out.join('\n')}\n`;
}

function renderMarkdown(pack) {
  const { columns, rows } = tabulate(pack);
  const out = [
    `# ${pack.file}`,
    '',
    summarize(pack),
    '',
    '| Field | Value |',
    '| --- | --- |',
    `| Storage | ${pack.storage === 'zip' ? 'zip container' : 'opaque binary'} |`,
    `| Size | ${humanBytes(pack.bytes)} |`,
    `| SHA-256 | \`${pack.sha256}\` |`,
    '',
    `## ${pack.storage === 'zip' ? 'Contents' : 'Findings'}`,
    '',
    `| ${columns.join(' | ')} |`,
    `| ${columns.map(() => '---').join(' | ')} |`,
    ...rows.map((r) => `| ${r.map((c) => String(c ?? '').replace(/\|/g, '\\|')).join(' | ')} |`),
  ];
  if (pack.header) out.push('', '### Header', '', '```', pack.header, '```');
  for (const note of pack.notes || []) out.push('', `> ${note}`);
  return `${out.join('\n')}\n`;
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderHtml(pack) {
  const { columns, rows } = tabulate(pack);
  const cells = (values, tag = 'td') =>
    values.map((v) => `<${tag}>${escapeHtml(v)}</${tag}>`).join('');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>${escapeHtml(pack.file)} — map pack</title>
<style>
  body { font: 13px/1.55 system-ui, -apple-system, "Segoe UI", sans-serif; color: #14181f; margin: 32px; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  p.lead { color: #5b6473; margin: 0 0 20px; }
  table { border-collapse: collapse; width: 100%; font-size: 12px; }
  th, td { text-align: left; padding: 6px 10px; border-bottom: 1px solid #e2e6ee; }
  th { background: #f4f6fa; text-transform: uppercase; font-size: 10px; letter-spacing: .08em; color: #5b6473; }
  td:nth-child(n + 3) { font-family: ui-monospace, Consolas, monospace; }
  code { font-family: ui-monospace, Consolas, monospace; }
  pre { background: #f4f6fa; padding: 12px; border-radius: 8px; font-size: 11px; overflow-x: auto; }
  footer { margin-top: 22px; color: #5b6473; font-size: 11px; }
</style>
</head>
<body>
  <h1>${escapeHtml(pack.file)}</h1>
  <p class="lead">${escapeHtml(summarize(pack))}</p>
  <table>
    <thead><tr>${cells(columns, 'th')}</tr></thead>
    <tbody>${rows.map((r) => `<tr>${cells(r)}</tr>`).join('')}</tbody>
  </table>
  ${pack.header ? `<h2>Header</h2><pre>${escapeHtml(pack.header)}</pre>` : ''}
  <footer>Indexed by Omnicast · SHA-256 <code>${escapeHtml(pack.sha256.slice(0, 32))}…</code></footer>
</body>
</html>
`;
}

const RENDERERS = {
  json: renderJson,
  csv: renderCsv,
  md: renderMarkdown,
  html: renderHtml,
  txt: renderText,
};

// ---------------------------------------------------------------------------
// unpacking
// ---------------------------------------------------------------------------

/**
 * Where an entry should land on disk, or null to leave it in the pack.
 *
 * Two things are tidied up, both of which only apply to packs we wrote:
 * the pack's own index is skipped (it *is* the conversion's output, so writing
 * it a second time inside the contents folder is pure noise), and the `payload/`
 * wrapper the writer adds is stripped so the files land where you would expect
 * them rather than one level down inside a folder nobody asked for.
 */
function planExtraction(zip) {
  const names = Object.keys(zip.files);
  const isOwnIndex = (n) => n.replace(/\\/g, '/').toLowerCase() === 'mappack.json';
  const wrapped = names.some((n) => !zip.files[n].dir && n.replace(/\\/g, '/').startsWith('payload/'));

  return (name) => {
    if (isOwnIndex(name)) return null;
    const clean = name.replace(/\\/g, '/');
    if (wrapped && clean.startsWith('payload/')) {
      const rest = clean.slice('payload/'.length);
      return rest || null;
    }
    return clean;
  };
}

/**
 * One entry-name segment that is safe to create on disk as-is.
 *
 * Names from an archive are never rewritten into something "nicer": a name
 * that cannot be used safely is dropped, so a hostile entry can not land on
 * top of an honest file with the same name.
 */
function safeSegment(segment) {
  if (!segment || segment === '.' || segment === '..') return false;
  if (segment.includes('/') || segment.includes('\\') || segment.includes(':') || segment.includes('\0')) return false;
  if (process.platform === 'win32') {
    if (/[*?"<>|]/.test(segment)) return false;
    if (/[. ]$/.test(segment)) return false;
    if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment)) return false;
  }
  return true;
}

/**
 * Write a pack's contents into `destDir`.
 *
 * Entry names come from the archive, so they are treated as hostile: anything
 * absolute, empty, climbing out of the destination, or using a name Windows
 * cannot hold as a normal file is dropped rather than written, and the
 * destination is re-checked after joining.
 */
async function extract(zip, destDir, mapName = (n) => n) {
  const written = [];
  const skipped = [];
  const destRoot = path.resolve(destDir);
  for (const name of Object.keys(zip.files)) {
    const entry = zip.files[name];
    if (entry.dir) continue;

    // JSZip tidies dangerous names while loading the zip and keeps the
    // original in `unsafeOriginalName`. Check the name the archive really
    // held, so a climbing entry is dropped instead of landing on a safe file.
    const original = String(entry.unsafeOriginalName || name).replace(/\\/g, '/');
    if (original.startsWith('/') || /^[A-Za-z]:/.test(original) || original.split('/').includes('..')) {
      skipped.push(name);
      continue;
    }

    const mapped = mapName(name);
    if (mapped == null) {
      skipped.push(name);
      continue;
    }

    const clean = mapped.replace(/\\/g, '/');
    if (clean.startsWith('/') || /^[A-Za-z]:/.test(clean)) {
      skipped.push(name);
      continue;
    }
    const parts = clean.split('/');
    if (parts.includes('..')) {
      skipped.push(name);
      continue;
    }
    const segments = parts.filter((s) => s && s !== '.');
    if (!segments.length) continue;
    if (segments.some((s) => !safeSegment(s))) {
      skipped.push(name);
      continue;
    }

    const target = path.join(destRoot, ...segments);
    const rel = path.relative(destRoot, target);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      skipped.push(name);
      continue;
    }

    await ensureDir(path.dirname(target));
    await fsp.writeFile(target, await entry.async('nodebuffer'));
    written.push(target);
  }
  return { written, skipped };
}

// ---------------------------------------------------------------------------
// engines
// ---------------------------------------------------------------------------

/**
 * `mappack -> index`. The requested format decides how the index is rendered,
 * so a pack can become readable text, a table, or a typeset PDF by chaining.
 */
async function mappackRead(input, inFmt, output, outFmt, opts = {}, ctx = {}) {
  const pack = await inspectPack(input);
  const render = RENDERERS[outFmt];
  if (!render) throw new Error(`A map pack index cannot be written as .${outFmt}.`);

  await ensureDir(path.dirname(output));
  await fsp.writeFile(output, render(pack), 'utf8');

  const outputs = [output];
  const notes = [`Indexed ${pack.file}: ${summarize(pack)}`];

  // Unpacking is opt-in. Without it a pack is only read, never written out, so
  // a conversion cannot surprise anybody with a directory full of files.
  if (opts.unpack && pack.storage === 'zip') {
    const buf = await fsp.readFile(input);
    const zip = await JSZip.loadAsync(buf);
    const destDir = path.join(
      path.dirname(output),
      `${safeName(path.basename(input, path.extname(input)))}_contents`
    );
    const { written, skipped } = await extract(zip, destDir, planExtraction(zip));
    outputs.push(...written);
    notes.push(
      `Unpacked ${written.length} file${written.length === 1 ? '' : 's'} into ${destDir}` +
        (skipped.length
          ? `, skipping ${skipped.length} entr${skipped.length === 1 ? 'y' : 'ies'} that could not be written safely`
          : '')
    );
  } else if (opts.unpack && pack.storage !== 'zip') {
    notes.push('Nothing was unpacked: this pack is not a zip container.');
  }

  ctx.onProgress?.(1, outputs.length > 1 ? `Unpacked ${outputs.length - 1} files` : 'Indexed');
  return { outputPath: output, outputs, notes };
}

/** Wrap one file into a map pack, with an index describing it. */
async function mappackWrite(input, inFmt, output, outFmt, opts = {}, ctx = {}) {
  const buf = await fsp.readFile(input);
  const name = safeName(path.basename(input));
  const entryPath = `payload/${name}`;
  const info = meta(inFmt);

  const manifest = {
    format: 'mappack',
    version: 1,
    generator: 'Omnicast',
    created: new Date().toISOString(),
    summary: { files: 1, folders: 1, uncompressedBytes: buf.length, kinds: { [info ? info.label : inFmt]: 1 } },
    entries: [
      {
        path: entryPath,
        dir: false,
        bytes: buf.length,
        compressed: null,
        crc: crc32(buf),
        modified: new Date().toISOString(),
        kind: `${info ? info.label : inFmt} (.${inFmt})`,
        sha256: sha256(buf),
      },
    ],
    source: { name, format: inFmt, bytes: buf.length },
  };

  const zip = new JSZip();
  zip.file('mappack.json', `${JSON.stringify(manifest, null, 2)}\n`);
  zip.file(entryPath, buf);

  ctx.onProgress?.(0.4, 'Packing');
  const out = await zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });
  await ensureDir(path.dirname(output));
  await fsp.writeFile(output, out);
  return { outputPath: output };
}

/** CRC-32, the checksum a zip actually records. */
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return ((c ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0');
}

module.exports = { mappackRead, mappackWrite, inspectPack, isZip, summarize };
