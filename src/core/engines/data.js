'use strict';

const path = require('path');
const { readTextFile, writeTextEncoded } = require('../util');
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
  // choice, and defaults to plain UTF-8.
  const raw = await readTextFile(input);
  const writeOpts = opts || {};

  if (outFmt === 'md') {
    const rows = inFmt === 'csv' || inFmt === 'tsv'
      ? parseDelimited(raw, inFmt === 'tsv' ? '\t' : ',', false)
      : recordsToRows(toRecords(parse(raw, inFmt)));
    await writeTextEncoded(output, require('./office').markdownTable(rows) + '\n', writeOpts);
    return { outputPath: output };
  }

  const value = parse(raw, inFmt);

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
        throw new Error(`Line ${i + 1} is not valid JSON: ${err.message}`);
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
    if (fatal && !res.data.length) throw new Error(`Could not parse delimited file: ${fatal.message}`);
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

module.exports = { run, parse, serialise, toRecords, recordsToRows, toPlainData };
