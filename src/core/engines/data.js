'use strict';

const fsp = require('fs/promises');
const path = require('path');
const { readTextFile, writeTextEncoded } = require('../util');
const log = require('../log');
const text = require('./text');

/**
 * Structured data: JSON, CSV, TSV, YAML, XML, TOML, INI, Properties.
 *
 * The trick is a single normal form. Every format parses into a plain JS value,
 * every format serialises from one, so adding a format means writing two small
 * functions rather than N x N converters.
 */

async function run(input, inFmt, output, outFmt, opts, ctx) {
  // Whatever encoding the file was saved in; the output encoding is the user's
  // choice, and defaults to plain UTF-8. Property lists are read as bytes
  // because they may be binary (bplist00) rather than text.
  const writeOpts = opts || {};
  const raw = inFmt === 'plist' ? '' : await readTextFile(input);
  const value = inFmt === 'plist' ? parsePlist(await fsp.readFile(input)) : parse(raw, inFmt);

  if (outFmt === 'md') {
    const rows = inFmt === 'csv' || inFmt === 'tsv'
      ? parseDelimited(raw, inFmt === 'tsv' ? '\t' : ',', false)
      : recordsToRows(toRecords(value));
    await writeTextEncoded(output, require('./office').markdownTable(rows) + '\n', writeOpts);
    return { outputPath: output };
  }

  if (outFmt === 'txt') {
    await writeTextEncoded(output, toPlainData(value, inFmt), writeOpts);
    return { outputPath: output };
  }
  if (outFmt === 'html') {
    await writeTextEncoded(
      output,
      text.wrapHtml(`<pre>${text.escapeHtml(toPlainData(value, inFmt))}</pre>`),
      writeOpts
    );
    return { outputPath: output };
  }

  const serialised = serialise(value, outFmt, opts);
  await writeTextEncoded(output, serialised, writeOpts);
  return { outputPath: output };
}

/**
 * Any parsed value as readable plain text: a table when it is records, pretty
 * JSON when it is a tree. A YAML file read as text should look like data, not
 * like a serialised blob.
 */
function toPlainData(value, inFmt) {
  if (inFmt === 'csv' || inFmt === 'tsv') {
    const rows = parseDelimited(value, inFmt === 'tsv' ? '\t' : ',', false);
    return rows.map((r) => r.join('\t')).join('\n') + '\n';
  }
  const rows = recordsToRows(toRecords(value));
  if (rows.length && rows.every((r) => r.length > 1)) {
    const width = Math.max(...rows.map((r) => r.length));
    return rows
      .map((r) => [...r, ...Array(width - r.length).fill('')].map((c) => String(c ?? '')).join('\t'))
      .join('\n') + '\n';
  }
  return JSON.stringify(value, null, 2) + '\n';
}

// ---------------------------------------------------------------------------
// parsing
// ---------------------------------------------------------------------------

function parse(raw, fmt) {
  switch (fmt) {
    case 'json':
      return JSON.parse(stripBom(raw));
    case 'jsonl':
      return parseJsonl(raw);
    case 'yaml': {
      const yaml = require('js-yaml');
      return yaml.load(stripBom(raw));
    }
    case 'xml': {
      const { XMLParser } = require('fast-xml-parser');
      const parser = new XMLParser({
        ignoreAttributes: false,
        attributeNamePrefix: '@_',
        parseTagValue: true,
        parseAttributeValue: true,
        trimValues: true,
      });
      const parsed = parser.parse(stripBom(raw));
      // Drop the XML declaration noise if the parser surfaced it.
      delete parsed['?xml'];
      return parsed;
    }
    case 'csv':
      return parseDelimited(raw, ',', true);
    case 'tsv':
      return parseDelimited(raw, '\t', true);
    case 'toml': {
      const TOML = require('@iarna/toml');
      return TOML.parse(stripBom(raw));
    }
    case 'ini': {
      const ini = require('ini');
      return ini.parse(stripBom(raw));
    }
    case 'properties':
      return parseProperties(raw);
    case 'cfg': {
      const ini = require('ini');
      return ini.parse(stripBom(raw));
    }
    default:
      throw new Error(`data engine cannot read .${fmt}`);
  }
}

function stripBom(s) {
  return String(s).replace(/^\uFEFF/, '');
}

/** One JSON value per line; blank lines are ignored. */
function parseJsonl(raw) {
  return stripBom(raw)
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line, i) => {
      try {
        return JSON.parse(line);
      } catch (err) {
        log.warn('tool_error', { tool: 'data_engine', action: 'parse JSON lines', line: i + 1, error: (err && err.message) || String(err) });
        throw err;
      }
    });
}

function parseDelimited(raw, delim, withHeader) {
  const Papa = require('papaparse');
  const res = Papa.parse(stripBom(raw), {
    delimiter: delim,
    header: withHeader,
    skipEmptyLines: 'greedy',
    dynamicTyping: false,
  });
  if (res.errors?.length) {
    const fatal = res.errors.find((e) => e.type === 'Delimiter' || e.code === 'UndetectableDelimiter');
    if (fatal && !res.data.length) {
      log.warn('tool_error', { tool: 'data_engine', action: 'parse delimited data', error: String(fatal.message || 'Delimited parse failed') });
      throw new Error(String(fatal.message || 'Delimited parse failed'));
    }
  }
  return res.data;
}

function parseProperties(raw) {
  const out = {};
  for (const line of stripBom(raw).replace(/\r\n?/g, '\n').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) out[trimmed] = '';
    else out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return out;
}

// ---------------------------------------------------------------------------
// Apple property lists (plist)
// ---------------------------------------------------------------------------

function decodeXmlEntities(s) {
  return String(s)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, '&');
}

/** Parse an XML property list or a binary bplist00 file into a JS value. */
function parsePlist(buf) {
  if (buf.length >= 8 && buf.toString('latin1', 0, 8) === 'bplist00') return parseBinaryPlist(buf);
  return parseXmlPlist(buf.toString('utf8'));
}

function parseXmlPlist(xml) {
  const outer = /<plist\b[^>]*>([\s\S]*?)<\/plist>/i.exec(xml);
  const body = outer ? outer[1] : xml;
  const root = { tag: '#root', text: '', children: [] };
  const stack = [root];
  const tagRe = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<\s*(\/?)\s*([A-Za-z0-9:_-]+)([^>]*?)(\/?)>/g;
  let last = 0;
  let tm;
  while ((tm = tagRe.exec(body))) {
    const between = body.slice(last, tm.index);
    last = tagRe.lastIndex;
    if (between && stack.length > 1) stack[stack.length - 1].text += between;
    if (!tm[2]) continue;
    const closing = tm[1] === '/';
    const tag = tm[2].toLowerCase();
    const selfClose = tm[4] === '/';
    if (closing) {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const node = { tag, text: '', children: [] };
    stack[stack.length - 1].children.push(node);
    if (!selfClose) stack.push(node);
  }
  if (stack.length > 1) {
    // A malformed tail still yields the nodes read so far rather than nothing.
  }
  if (!root.children.length) throw new Error('This property list is empty or not a valid plist.');
  return plistNodeValue(root.children[0]);
}

function plistNodeValue(node) {
  switch (node.tag) {
    case 'dict': {
      const out = {};
      for (let i = 0; i + 1 < node.children.length; i += 2) {
        const key = decodeXmlEntities(node.children[i].text || '');
        out[key] = plistNodeValue(node.children[i + 1]);
      }
      return out;
    }
    case 'array':
      return node.children.map(plistNodeValue);
    case 'true':
      return true;
    case 'false':
      return false;
    case 'integer':
    case 'real': {
      const n = Number(String(node.text || '').trim());
      return Number.isFinite(n) ? n : 0;
    }
    case 'string':
    case 'date':
      return decodeXmlEntities(node.text || '');
    case 'data':
      return decodeXmlEntities(node.text || '').replace(/\s+/g, '');
    default:
      return node.children.length ? plistNodeValue(node.children[0]) : decodeXmlEntities(node.text || '');
  }
}

/** Binary property list (bplist00), the shape macOS writes by default. */
function parseBinaryPlist(buf) {
  const trailer = buf.length - 32;
  if (trailer < 8) throw new Error('This binary property list is cut short.');
  const offsetSize = buf[trailer + 6];
  const refSize = buf[trailer + 7];
  const numObjects = Number(buf.readBigUInt64BE(trailer + 8));
  const topObject = Number(buf.readBigUInt64BE(trailer + 16));
  const offsetTable = Number(buf.readBigUInt64BE(trailer + 24));
  const readUInt = (pos, size) => {
    let v = 0;
    for (let i = 0; i < size; i += 1) v = v * 256 + buf[pos + i];
    return v;
  };
  const offsets = [];
  for (let i = 0; i < numObjects; i += 1) offsets.push(readUInt(offsetTable + i * offsetSize, offsetSize));
  const cache = new Map();

  const parseObject = (index, depth = 0) => {
    if (depth > 100) throw new Error('This property list is nested too deeply.');
    if (cache.has(index)) return cache.get(index);
    let pos = offsets[index];
    if (pos === undefined) return null;
    const marker = buf[pos];
    pos += 1;
    const type = marker >> 4;
    const info = marker & 0x0f;
    const readLength = () => {
      if (info !== 0x0f) return info;
      const intMarker = buf[pos];
      pos += 1;
      const count = 1 << (intMarker & 0x0f);
      let len = 0;
      for (let i = 0; i < count; i += 1) len = len * 256 + buf[pos + i];
      pos += count;
      return len;
    };
    let value;
    switch (type) {
      case 0x0:
        value = info === 8 ? false : info === 9 ? true : null;
        break;
      case 0x1: {
        const count = 1 << info;
        let v = 0;
        for (let i = 0; i < count; i += 1) v = v * 256 + buf[pos + i];
        pos += count;
        value = v;
        break;
      }
      case 0x2: {
        const count = 1 << info;
        value = count === 4 ? buf.readFloatBE(pos) : buf.readDoubleBE(pos);
        pos += count;
        break;
      }
      case 0x3: {
        const seconds = buf.readDoubleBE(pos);
        pos += 8;
        value = new Date(Date.UTC(2001, 0, 1) + seconds * 1000).toISOString();
        break;
      }
      case 0x4: {
        const len = readLength();
        value = buf.subarray(pos, pos + len).toString('base64');
        pos += len;
        break;
      }
      case 0x5: {
        const len = readLength();
        value = buf.toString('latin1', pos, pos + len);
        pos += len;
        break;
      }
      case 0x6: {
        const len = readLength();
        let s = '';
        for (let i = 0; i < len; i += 1) s += String.fromCharCode(buf.readUInt16BE(pos + i * 2));
        pos += len * 2;
        value = s;
        break;
      }
      case 0x8: {
        const count = info + 1;
        let v = 0;
        for (let i = 0; i < count; i += 1) v = v * 256 + buf[pos + i];
        pos += count;
        value = v;
        break;
      }
      case 0xa:
      case 0xc: {
        const len = readLength();
        const arr = [];
        for (let i = 0; i < len; i += 1) {
          const ref = readUInt(pos, refSize);
          pos += refSize;
          arr.push(parseObject(ref, depth + 1));
        }
        value = arr;
        break;
      }
      case 0xd: {
        const len = readLength();
        const keyRefs = [];
        const valRefs = [];
        for (let i = 0; i < len; i += 1) {
          keyRefs.push(readUInt(pos, refSize));
          pos += refSize;
        }
        for (let i = 0; i < len; i += 1) {
          valRefs.push(readUInt(pos, refSize));
          pos += refSize;
        }
        const obj = {};
        for (let i = 0; i < len; i += 1) obj[String(parseObject(keyRefs[i], depth + 1))] = parseObject(valRefs[i], depth + 1);
        value = obj;
        break;
      }
      default:
        throw new Error(`This property list uses an unknown object type (0x${type.toString(16)}).`);
    }
    cache.set(index, value);
    return value;
  };

  return parseObject(topObject);
}

function plistToXml(value) {
  const esc = (s) =>
    String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  const render = (v, depth) => {
    const pad = '  '.repeat(depth);
    if (Array.isArray(v)) {
      if (!v.length) return `${pad}<array/>`;
      return `${pad}<array>\n${v.map((x) => render(x, depth + 1)).join('\n')}\n${pad}</array>`;
    }
    if (v && typeof v === 'object') {
      const keys = Object.keys(v);
      if (!keys.length) return `${pad}<dict/>`;
      const rows = keys.map(
        (k) => `${pad}  <key>${esc(k)}</key>\n${render(v[k], depth + 1)}`
      );
      return `${pad}<dict>\n${rows.join('\n')}\n${pad}</dict>`;
    }
    if (typeof v === 'boolean') return `${pad}<${v ? 'true' : 'false'}/>`;
    if (typeof v === 'number') {
      return `${pad}<${Number.isInteger(v) ? 'integer' : 'real'}>${v}</${Number.isInteger(v) ? 'integer' : 'real'}>`;
    }
    if (v === null || v === undefined) return `${pad}<string></string>`;
    return `${pad}<string>${esc(v)}</string>`;
  };
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n${render(value, 0)}\n</plist>\n`;
}

// ---------------------------------------------------------------------------
// normalising
// ---------------------------------------------------------------------------

/** Coerce any parsed value into an array of flat records (for tabular output). */
function toRecords(value) {
  if (value === null || value === undefined) return [];
  if (Array.isArray(value)) {
    if (!value.length) return [];
    if (value.every((v) => v && typeof v === 'object' && !Array.isArray(v))) return value;
    if (value.every(Array.isArray)) {
      const [head, ...body] = value;
      return body.map((row) => {
        const obj = {};
        head.forEach((h, i) => {
          obj[String(h)] = row[i] ?? '';
        });
        return obj;
      });
    }
    return value.map((v) => ({ value: flat(v) }));
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value);
    const allPrimitive = keys.every((k) => value[k] === null || typeof value[k] !== 'object');
    if (allPrimitive) return [{ key: 'key', value: 'value' }, ...keys.map((k) => ({ key: k, value: value[k] }))];
    return [{ value: flat(value) }];
  }
  return [{ value: value }];
}

function flat(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') return JSON.stringify(v);
  return v;
}

function recordsToRows(records) {
  if (!records.length) return [];
  const headers = [];
  for (const rec of records) {
    for (const k of Object.keys(rec || {})) if (!headers.includes(k)) headers.push(k);
  }
  return [headers, ...records.map((rec) => headers.map((h) => flat(rec?.[h])))];
}

// ---------------------------------------------------------------------------
// serialising
// ---------------------------------------------------------------------------

function serialise(value, fmt, opts) {
  switch (fmt) {
    case 'json':
      return JSON.stringify(value, null, Number(opts?.indent) >= 0 ? Number(opts?.indent) : 2) + '\n';
    case 'jsonl': {
      const list = Array.isArray(value) ? value : [value];
      return list.map((v) => JSON.stringify(v)).join('\n') + '\n';
    }
    case 'yaml': {
      const yaml = require('js-yaml');
      return yaml.dump(value, { indent: 2, lineWidth: 100, noRefs: true, sortKeys: false });
    }
    case 'xml': {
      const { XMLBuilder } = require('fast-xml-parser');
      const builder = new XMLBuilder({
        ignoreAttributes: false,
        attributeNamePrefix: '@_',
        format: true,
        indentBy: '  ',
        suppressEmptyNode: true,
      });
      const rootName = sanitizeTag(opts?.rootName || 'root');
      const payload = wrapForXml(value, rootName);
      return `<?xml version="1.0" encoding="UTF-8"?>\n${builder.build(payload)}\n`;
    }
    case 'csv':
      return delimited(value, ',');
    case 'tsv':
      return delimited(value, '\t');
    case 'toml': {
      const TOML = require('@iarna/toml');
      const safe = toTomlSafe(value);
      // TOML has no top-level array. A list of records is what a CSV or a JSON
      // array actually is, so it becomes an array of tables named after the
      // file — [[people]] — which is how TOML writes the same thing.
      return TOML.stringify(Array.isArray(safe) ? { [tableName(opts?.inputPath)]: safe } : safe);
    }
    case 'ini': {
      const ini = require('ini');
      const safe = toIniSafe(value);
      return ini.stringify(safe);
    }
    case 'properties':
      return stringifyProperties(toFlatObject(value));
    case 'cfg': {
      const ini = require('ini');
      return ini.stringify(toIniSafe(value));
    }
    case 'plist':
      return plistToXml(value);
    default:
      throw new Error(`data engine cannot write .${fmt}`);
  }
}

function delimited(value, delim) {
  const Papa = require('papaparse');
  const records = toRecords(value);
  if (!records.length) return '';
  const rows = recordsToRows(records);
  const out = rows.map((r) => r.map((c) => csvCell(c, delim)).join(delim)).join('\n');
  return out + '\n';
}

function csvCell(value, delim) {
  const s = value === null || value === undefined ? '' : String(value);
  if (s.includes(delim) || s.includes('"') || s.includes('\n') || s.includes('\r')) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function wrapForXml(value, rootName) {
  if (Array.isArray(value)) return { [rootName]: { item: value.map(xmlify) } };
  if (value && typeof value === 'object') {
    const keys = Object.keys(value);
    if (keys.length === 1) return { [sanitizeTag(keys[0])]: xmlify(value[keys[0]]) };
    return { [rootName]: xmlify(value) };
  }
  return { [rootName]: value };
}

function xmlify(v) {
  if (Array.isArray(v)) return { item: v.map(xmlify) };
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, val] of Object.entries(v)) out[sanitizeTag(k)] = xmlify(val);
    return out;
  }
  return v;
}

function sanitizeTag(name) {
  const s = String(name).replace(/[^A-Za-z0-9_.-]/g, '_');
  return /^[A-Za-z_]/.test(s) ? s : `_${s}`;
}

/** A TOML key derived from the input file name (people.csv -> people). */
function tableName(inputPath) {
  const base = inputPath ? path.basename(String(inputPath), path.extname(String(inputPath))) : '';
  const cleaned = base.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
  return cleaned || 'records';
}

/** TOML cannot express null; drop them and stringify nested arrays of tables. */
function toTomlSafe(value) {
  if (Array.isArray(value)) return value.map(toTomlSafe);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined || v === null) continue;
      out[k] = toTomlSafe(v);
    }
    return out;
  }
  return value;
}

/** INI is strictly two levels deep; deeper values become JSON strings. */
function toIniSafe(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { value: value ?? '' };
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined || v === null) out[k] = '';
    else if (typeof v === 'object') out[k] = JSON.stringify(v);
    else out[k] = v;
  }
  return out;
}

function toFlatObject(value) {
  if (!value || typeof value !== 'object') return { value: value ?? '' };
  if (Array.isArray(value)) return { items: JSON.stringify(value) };
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : v;
  }
  return out;
}

function stringifyProperties(obj) {
  const lines = [];
  for (const [k, v] of Object.entries(obj)) {
    lines.push(`${k}=${String(v).replace(/\n/g, '\\n')}`);
  }
  return lines.join('\n') + '\n';
}

module.exports = { run, parse, serialise, parsePlist, plistToXml, toRecords, recordsToRows, toPlainData };
