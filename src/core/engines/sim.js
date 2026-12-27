'use strict';

const fsp = require('fs/promises');
const path = require('path');
const { readTextFile, writeTextEncoded } = require('../util');
const log = require('../log');
const markup = require('./text');

/**
 * Flight-simulator files: flight plans (.pln), saved flights (.flt / .fxml),
 * config files (aircraft.cfg and friends), kneeboard indexes and MSFS
 * localisation packs (.locPak).
 *
 * They are all text underneath. .pln and .fxml are XML, .flt and .cfg are
 * section files like INI, and .locPak is JSON, so one model reads all of them
 * and one set of writers turns that model into records, documents, XML or a
 * flight plan the simulator will open again.
 */

const PLAN_TARGETS = ['json', 'xml', 'csv', 'tsv', 'md', 'html', 'txt', 'yaml', 'ini', 'cfg', 'flt', 'fxml', 'pln', 'locpak'];

// ---------------------------------------------------------------------------
// reading
// ---------------------------------------------------------------------------

function stripBom(s) {
  return String(s).replace(/^\uFEFF/, '');
}

/** "[fltsim.0]\ntitle=..." -> ordered sections. Comments are dropped. */
function parseSections(raw) {
  const sections = [];
  let current = { name: '', entries: [] };
  sections.push(current);

  for (const line of stripBom(raw).replace(/\r\n?/g, '\n').split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith(';') || t.startsWith('//') || t.startsWith('#')) continue;
    const header = /^\[([^\]]+)\]/.exec(t);
    if (header) {
      current = { name: header[1].trim(), entries: [] };
      sections.push(current);
      continue;
    }
    const eq = t.indexOf('=');
    if (eq === -1) current.entries.push([t, '']);
    else current.entries.push([t.slice(0, eq).trim(), t.slice(eq + 1).trim()]);
  }
  return sections.filter((s) => s.name || s.entries.length);
}

/** N47° 26' 56.00" / S12° 3' 4.50" -> decimal degrees, or null. */
function parseCoordinate(text) {
  const m = /^\s*([NSEW])\s*(\d+(?:\.\d+)?)\s*°?\s*(?:(\d+(?:\.\d+)?)\s*'?)?\s*(?:(\d+(?:\.\d+)?)\s*"?)?\s*$/i.exec(String(text || ''));
  if (!m) {
    const plain = Number(String(text || '').trim());
    return Number.isFinite(plain) ? plain : null;
  }
  const value = Number(m[2]) + Number(m[3] || 0) / 60 + Number(m[4] || 0) / 3600;
  return /[SW]/i.test(m[1]) ? -value : value;
}

/** "N47° 26' 56.00\",W122° 18' 30.00\",+000433.00" -> {lat, lon, alt}. */
function parseWorldPosition(value) {
  const parts = String(value || '').split(',');
  return {
    lat: parseCoordinate(parts[0]),
    lon: parseCoordinate(parts[1]),
    alt: Number(String(parts[2] || '').replace(/[^0-9.+-]/g, '')) || 0,
  };
}

function coordText(value, axis) {
  if (!Number.isFinite(value)) return '';
  const letter = axis === 'lat' ? (value < 0 ? 'S' : 'N') : value < 0 ? 'W' : 'E';
  const abs = Math.abs(value);
  const deg = Math.floor(abs);
  const minFull = (abs - deg) * 60;
  const min = Math.floor(minFull);
  const sec = ((minFull - min) * 60).toFixed(2).padStart(5, '0');
  return `${letter}${deg}° ${min}' ${sec}"`;
}

function worldPosition(w) {
  if (w.position) return w.position;
  if (!Number.isFinite(w.lat) || !Number.isFinite(w.lon)) return '';
  const alt = Math.round(Number(w.alt) || 0);
  const sign = alt < 0 ? '-' : '+';
  return `${coordText(w.lat, 'lat')},${coordText(w.lon, 'lon')},${sign}${String(Math.abs(alt)).padStart(6, '0')}.00`;
}

/** A .pln: its route, its title and one entry per waypoint. */
function parsePlan(raw) {
  const { XMLParser } = require('fast-xml-parser');
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    parseTagValue: false,
    trimValues: true,
  });

  let doc;
  try {
    doc = parser.parse(stripBom(raw));
  } catch (err) {
    log.warn('tool_error', { tool: 'sim_engine', action: 'parse flight plan XML', error: (err && err.message) || String(err) });
    throw err;
  }

  const root = doc['SimBase.Document'] || doc;
  const plan = root['FlightPlan.FlightPlan'] || doc['FlightPlan.FlightPlan'] || root;
  const rawWaypoints = plan.ATCWaypoint;
  const list = Array.isArray(rawWaypoints) ? rawWaypoints : rawWaypoints ? [rawWaypoints] : [];

  const waypoints = list.map((w) => {
    const position = typeof w.WorldPosition === 'string' ? w.WorldPosition : '';
    const parsed = parseWorldPosition(position);
    return {
      id: String(w['@_id'] ?? w.id ?? ''),
      type: String(w.ATCWaypointType ?? ''),
      ...parsed,
      position,
    };
  });

  return {
    kind: 'plan',
    title: String(plan.Title ?? ''),
    type: String(plan.FPType ?? ''),
    routeType: String(plan.RouteType ?? ''),
    cruiseAlt: String(plan.CruisingAlt ?? ''),
    waypoints,
  };
}

/** Localisation packs are JSON: keep the object as it is. */
function parseJsonFile(raw, format) {
  try {
    return { kind: 'data', data: JSON.parse(stripBom(raw)), format };
  } catch (err) {
    // Not JSON after all: a kneeboard index written as a section file still reads.
    if (format === 'kneeboard') return planOrSectionsFrom(parseSections(raw), '');
    log.warn('tool_error', { tool: 'sim_engine', action: 'parse JSON data', format, error: (err && err.message) || String(err) });
    throw err;
  }
}

function planOrSectionsFrom(sections, fallbackTitle) {
  // A saved flight or a config file that carries coordinates is a flight plan
  // in disguise; turning it into one is the useful conversion.
  const waypoints = [];
  for (const section of sections) {
    const get = (key) => (section.entries.find(([k]) => k.toLowerCase() === key)?.[1] ?? '');
    const lat = Number(get('latitude') || get('lat'));
    const lon = Number(get('longitude') || get('lon'));
    if (Number.isFinite(lat) && Number.isFinite(lon) && (lat || lon)) {
      waypoints.push({
        id: get('id') || section.name || `WP${waypoints.length + 1}`,
        type: 'User',
        lat,
        lon,
        alt: Number(get('altitude') || get('alt')) || 0,
        position: '',
      });
    }
  }
  return { kind: 'sections', title: titleOf(sections) || fallbackTitle || '', sections, waypoints };
}

function titleOf(sections) {
  const preferred = sections.find((s) => /^(main|flightplan|general)$/i.test(s.name)) || sections[0];
  if (!preferred) return '';
  const hit = preferred.entries.find(([k]) => k.toLowerCase() === 'title');
  return hit ? hit[1] : '';
}

async function readModel(input, format) {
  const raw = await readTextFile(input);
  const fallbackTitle = path.basename(input, path.extname(input));

  if (format === 'pln') {
    const plan = parsePlan(raw);
    if (!plan.title) plan.title = fallbackTitle;
    return plan;
  }
  if (format === 'fxml') {
    // A saved-flight XML holds sections; a plan wrapped in XML is a plan.
    if (/<FlightPlan\.FlightPlan/i.test(raw)) return parsePlan(raw);
    return planOrSectionsFrom(parseSections(xmlToSections(raw)), fallbackTitle);
  }
  if (format === 'locpak' || format === 'kneeboard') {
    if (/^\s*[[{]/.test(stripBom(raw))) return parseJsonFile(raw, format);
    return planOrSectionsFrom(parseSections(raw), fallbackTitle);
  }
  // .flt and .cfg
  return planOrSectionsFrom(parseSections(raw), fallbackTitle);
}

/** <Section name="Main"><Title>x</Title></Section> -> sections. */
function xmlToSections(raw) {
  const { XMLParser } = require('fast-xml-parser');
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    parseTagValue: false,
    trimValues: true,
  });
  let doc;
  try {
    doc = parser.parse(stripBom(raw));
  } catch {
    return parseSections(raw);
  }
  const root = doc['SimBase.Document'] || doc;
  let blocks = root.Section;
  if (!blocks) return [];
  if (!Array.isArray(blocks)) blocks = [blocks];

  return blocks.map((block) => {
    const name = String(block['@_name'] ?? '');
    const entries = [];
    for (const [key, value] of Object.entries(block)) {
      if (key.startsWith('@_')) continue;
      if (value && typeof value === 'object') entries.push([key, JSON.stringify(value)]);
      else entries.push([key, String(value ?? '')]);
    }
    return { name, entries };
  });
}

// ---------------------------------------------------------------------------
// writing
// ---------------------------------------------------------------------------

function escXml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function planXml(model) {
  const waypoints = (model.waypoints || [])
    .map(
      (w) => `        <ATCWaypoint id="${escXml(w.id || 'WP')}">
            <ATCWaypointType>${escXml(w.type || 'User')}</ATCWaypointType>
            <WorldPosition>${escXml(worldPosition(w))}</WorldPosition>
        </ATCWaypoint>`
    )
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<SimBase.Document Type="AceXML" version="1,0">
    <Descr>AceXML Document</Descr>
    <FlightPlan.FlightPlan>
        <Title>${escXml(model.title || 'Flight plan')}</Title>
        <FPType>${escXml(model.type || 'IFR')}</FPType>
        <RouteType>${escXml(model.routeType || 'LowAlt')}</RouteType>
        <CruisingAlt>${escXml(model.cruiseAlt || '9000')}</CruisingAlt>
${waypoints}
    </FlightPlan.FlightPlan>
</SimBase.Document>
`;
}

function sectionsXml(model) {
  const sections = model.sections || [];
  const blocks = sections
    .map((section) => {
      const body = section.entries
        .map(([k, v]) => `        <${safeTag(k)}>${escXml(v)}</${safeTag(k)}>`)
        .join('\n');
      return `    <Section name="${escXml(section.name || 'Main')}">
${body}
    </Section>`;
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<SimBase.Document Type="AceXML" version="1,0">
    <Descr>AceXML Document</Descr>
${blocks}
</SimBase.Document>
`;
}

function safeTag(name) {
  const clean = String(name || 'Value').replace(/[^A-Za-z0-9_.-]/g, '_');
  return /^[A-Za-z_]/.test(clean) ? clean : `_${clean}`;
}

function sectionsIni(model, header) {
  const lines = header ? [`; ${header}`, ''] : [];
  for (const section of model.sections || []) {
    lines.push(`[${section.name || 'Main'}]`);
    for (const [k, v] of section.entries) lines.push(`${k}=${v}`);
    lines.push('');
  }
  return lines.join('\n');
}

/** A saved flight: [Main] plus the same values a .flt carries. */
function flightText(model) {
  const sections = model.sections && model.sections.length
    ? model.sections
    : [
        {
          name: 'Main',
          entries: [
            ['Title', model.title || 'Flight'],
            ['Sim', 'FlightSim.0'],
            ['AppVersion', '1.3.5'],
          ],
        },
      ];
  return sectionsIni({ sections }, 'Saved flight written by Omnicast');
}

function tableRows(model) {
  if (model.kind === 'plan') {
    return [
      ['id', 'type', 'latitude', 'longitude', 'altitude'],
      ...(model.waypoints || []).map((w) => [
        w.id || '',
        w.type || '',
        Number.isFinite(w.lat) ? w.lat.toFixed(6) : '',
        Number.isFinite(w.lon) ? w.lon.toFixed(6) : '',
        Number.isFinite(w.alt) ? String(Math.round(w.alt)) : '',
      ]),
    ];
  }
  if (model.kind === 'sections') {
    return [
      ['section', 'key', 'value'],
      ...(model.sections || []).flatMap((s) => s.entries.map(([k, v]) => [s.name || 'Main', k, v])),
    ];
  }
  const { toRecords, recordsToRows } = require('./data');
  return recordsToRows(toRecords(model.data));
}

function delimited(rows, delim) {
  return (
    rows
      .map((row) =>
        row
          .map((cell) => {
            const s = String(cell ?? '');
            return s.includes(delim) || s.includes('"') || s.includes('\n')
              ? `"${s.replace(/"/g, '""')}"`
              : s;
          })
          .join(delim)
      )
      .join('\n') + '\n'
  );
}

function planObject(model) {
  if (model.kind === 'data') return model.data;
  if (model.kind === 'plan') {
    return {
      title: model.title,
      type: model.type,
      routeType: model.routeType,
      cruisingAlt: model.cruiseAlt,
      waypoints: (model.waypoints || []).map((w) => ({
        id: w.id,
        type: w.type,
        lat: Number.isFinite(w.lat) ? Number(w.lat.toFixed(6)) : null,
        lon: Number.isFinite(w.lon) ? Number(w.lon.toFixed(6)) : null,
        alt: Math.round(Number(w.alt) || 0),
      })),
    };
  }
  const out = {};
  for (const section of model.sections || []) {
    const name = section.name || 'Main';
    out[name] = Object.fromEntries(section.entries);
  }
  return out;
}

function markdown(model) {
  if (model.kind === 'plan') {
    const rows = tableRows(model);
    return [`# ${model.title || 'Flight plan'}`, '', `- Type: ${model.type || 'IFR'}`, `- Route: ${model.routeType || '—'}`, `- Cruise altitude: ${model.cruiseAlt || '—'}`, '', markupTable(rows), ''].join('\n');
  }
  const rows = tableRows(model);
  return [`# ${model.title || 'Simulator file'}`, '', markupTable(rows), ''].join('\n');
}

function markupTable(rows) {
  if (!rows.length) return '';
  const width = Math.max(...rows.map((r) => r.length));
  const pad = (r) => [...r, ...Array(width - r.length).fill('')];
  const [head, ...body] = rows;
  return [
    `| ${pad(head).map(String).join(' | ')} |`,
    `| ${Array(width).fill('---').join(' | ')} |`,
    ...body.map((r) => `| ${pad(r).map((c) => String(c).replace(/\|/g, '\\|')).join(' | ')} |`),
  ].join('\n');
}

function plainText(model) {
  if (model.kind === 'plan') {
    const lines = [
      model.title || 'Flight plan',
      `${model.waypoints?.length || 0} waypoints`,
      '',
      ...(model.waypoints || []).map(
        (w, i) =>
          `${String(i + 1).padStart(2, '0')}  ${w.id || `WP${i + 1}`}  ${w.type || 'User'}  ${
            Number.isFinite(w.lat) ? w.lat.toFixed(5) : '—'
          }, ${Number.isFinite(w.lon) ? w.lon.toFixed(5) : '—'}  ${Math.round(Number(w.alt) || 0)} ft`
      ),
    ];
    return lines.join('\n') + '\n';
  }
  return tableRows(model)
    .map((row) => row.join('\t'))
    .join('\n') + '\n';
}

function localisationPack(model) {
  const strings = model.kind === 'data' ? model.data?.Strings || model.data : planObject(model);
  return JSON.stringify(
    {
      LocalisationPackage: 1,
      Version: '1.0',
      Language: 'en-US',
      Strings: strings || {},
    },
    null,
    2
  ) + '\n';
}

async function run(input, inFmt, output, outFmt, opts = {}) {
  const model = await readModel(input, inFmt);
  const writeOpts = { encoding: opts.encoding, lineEnding: opts.lineEnding };

  if (outFmt === 'pln') {
    if (model.kind === 'data') throw new Error('This file holds no route, so it cannot become a flight plan.');
    if (!model.waypoints || !model.waypoints.length) {
      throw new Error('No waypoints were found in this file, so there is no route to write as a flight plan.');
    }
  }

  let body;
  switch (outFmt) {
    case 'json':
    case 'locpak':
      body = outFmt === 'locpak' ? localisationPack(model) : JSON.stringify(planObject(model), null, 2) + '\n';
      break;
    case 'yaml': {
      const yaml = require('js-yaml');
      body = yaml.dump(planObject(model), { indent: 2, lineWidth: 120, noRefs: true });
      break;
    }
    case 'csv':
    case 'tsv':
      body = delimited(tableRows(model), outFmt === 'tsv' ? '\t' : ',');
      break;
    case 'md':
      body = markdown(model);
      break;
    case 'html':
      body = markup.wrapHtml(`<pre>${markup.escapeHtml(plainText(model))}</pre>`, model.title || 'Simulator file');
      break;
    case 'txt':
      body = plainText(model);
      break;
    case 'ini':
    case 'cfg':
      body = sectionsIni(
        model.kind === 'plan'
          ? {
              sections: [
                {
                  name: 'FlightPlan',
                  entries: [
                    ['Title', model.title || 'Flight plan'],
                    ...(model.waypoints || []).map((w, i) => [
                      `Waypoint.${i}`,
                      `${w.id || `WP${i + 1}`} ${Number.isFinite(w.lat) ? w.lat.toFixed(5) : ''} ${Number.isFinite(w.lon) ? w.lon.toFixed(5) : ''}`,
                    ]),
                  ],
                },
              ],
            }
          : model,
        'Written by Omnicast'
      );
      break;
    case 'flt':
      body = flightText(model);
      break;
    case 'fxml':
      body = model.kind === 'plan' ? planXml(model) : sectionsXml(model);
      break;
    case 'pln':
      body = planXml(model);
      break;
    case 'xml':
      body = model.kind === 'plan' ? planXml(model) : sectionsXml(model);
      break;
    default:
      throw new Error(`This file cannot be written as .${outFmt}.`);
  }

  await writeTextEncoded(output, body, writeOpts);
  return { outputPath: output };
}

module.exports = {
  run,
  readModel,
  parseSections,
  parsePlan,
  parseCoordinate,
  worldPosition,
  planXml,
  PLAN_TARGETS,
};
