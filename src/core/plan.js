'use strict';

const F = require('./formats');

/**
 * The conversion graph.
 *
 * Instead of enumerating 60x60 pairs, we describe the *capabilities* each
 * engine has as edges in a graph. A conversion is then the shortest path from
 * the source format to the target format. That is what makes chaining possible:
 * a .docx reaches .pdf by going docx -> html -> pdf, reusing two engines that
 * each do one job well.
 */

const IMAGE_RASTER = ['png', 'jpg', 'webp', 'avif', 'gif', 'bmp', 'tiff', 'tga', 'ppm', 'pgm', 'pbm', 'ico', 'exr', 'hdr', 'jp2', 'pcx', 'qoi', 'sgi', 'ras', 'xbm', 'xpm', 'xwd', 'dpx', 'jls', 'pfm', 'wbmp', 'fits', 'psd', 'apng'];
const IMAGE_WRITABLE = ['png', 'jpg', 'webp', 'avif', 'gif', 'bmp', 'tiff', 'tga', 'ppm', 'pgm', 'pbm', 'exr', 'hdr', 'jp2', 'pcx', 'qoi', 'sgi', 'ras', 'xbm', 'xwd', 'dpx', 'jls', 'pfm', 'wbmp', 'fits'];
// Rasters libvips can decode. Everything else is normalised through ffmpeg
// before the sharp-backed engines touch it.
const IMAGE_SHARP_READ = ['png', 'jpg', 'webp', 'avif', 'heic', 'gif', 'tiff', 'bmp', 'svg'];
// Formats the rasteriser (sharp-backed) can genuinely write. Kept narrower than
// IMAGE_WRITABLE so pdf -> bmp/tga/ppm routes through a png intermediate instead
// of asking libvips for a codec it does not have.
const PDF_PAGE_IMAGE = ['png', 'jpg', 'webp', 'avif', 'gif', 'tiff'];
const DATA_PLAIN = ['json', 'csv', 'tsv', 'yaml', 'xml', 'plist', 'toml', 'ini', 'properties', 'jsonl'];
// Flight-sim text files and the formats they convert between.
const SIM_TEXT = ['pln', 'flt', 'fxml', 'cfg', 'kneeboard', 'locpak'];
const SIM_OUT = ['json', 'xml', 'csv', 'tsv', 'md', 'html', 'txt', 'yaml', 'ini', 'cfg', 'flt', 'fxml', 'pln', 'locpak'];
// Ordered richest-first. The planner takes the first route it finds, so a book
// or document heading for a Word file goes through its HTML (headings, lists,
// paragraphs, tables all survive) instead of being flattened to plain text.
const MARKUP = ['html', 'md', 'txt'];
const SUBTITLE = F.SUBTITLES;
// Subtitle tracks that can be pulled out of a movie file. The bitmap ones
// (PGS, DVD) need subtitle OCR, which is not built in, so only text tracks are
// offered.
const SUB_EXTRACT = ['srt', 'vtt'];
const SHEET = ['xlsx'];
// Rasters the bundled OCR engine can read: every picture except the source-only
// texture and Apple icon containers.
const OCR_IMAGES = F.IMAGES.filter((k) => !['dds', 'icns', 'jxl'].includes(k));

// A map pack is a container: something to put files into, or to read files out
// of. It is deliberately never a waypoint on the way to somewhere else, because
// `png -> mappack -> txt` would otherwise let a picture reach text — precisely
// the nonsense the graph refuses everywhere else, since the pack can describe
// the picture but not read it.
const CONTAINERS = ['mappack'];
const MANIFEST_TARGETS = ['json', 'csv', 'md', 'html', 'txt'];
// Everything the packer is willing to wrap.
// Compiled sim binaries (.bgl, .spb, .aig) have nothing to pack: they are
// recognised so the app can say why, not so they can be bundled.
const PACKABLE = Object.keys(F.FORMATS).filter((k) => k !== 'mappack' && !F.FORMATS[k].unsupported);

const EDGES = [
  // --- media (ffmpeg) ------------------------------------------------------
  // Audio and video targets are the ones ffmpeg can encode. A source-only
  // format (.dsf) starts a conversion but is never offered as a destination.
  { engine: 'ffmpeg', from: F.AUDIO_READ, to: F.AUDIO_WRITE },
  { engine: 'ffmpeg', from: F.VIDEO, to: F.VIDEO_WRITE },
  // Pictures, documents and the video-only streams have no sound in them, so
  // audio is only offered from containers that can carry a track.
  { engine: 'ffmpeg', from: F.VIDEO.filter((v) => !F.SILENT.includes(v)), to: F.AUDIO_WRITE },
  // Audio can become a video, but only in a container that has room for an
  // audio track (raw H.264/M2V/Y4M/IVF streams have none).
  { engine: 'ffmpeg', from: F.AUDIO_READ, to: F.VIDEO_WITH_AUDIO },
  { engine: 'ffmpeg', from: [...F.VIDEO, 'gif'], to: IMAGE_WRITABLE },
  { engine: 'ffmpeg', from: IMAGE_RASTER, to: F.VIDEO_WRITE },
  { engine: 'ffmpeg', from: IMAGE_RASTER, to: IMAGE_WRITABLE },
  { engine: 'ffmpeg', from: F.VIDEO, to: ['gif'] },
  // Text subtitle tracks out of a movie. Bitmap tracks are refused by the
  // engine with an explanation, not silently dropped. The raw single-stream
  // containers (IVF, raw H.264/HEVC, Y4M, M2V) have nowhere to keep a subtitle
  // track, so they are not offered as a source of one.
  { engine: 'ffmpeg', from: F.VIDEO.filter((v) => !F.VIDEO_ONLY.includes(v)), to: SUB_EXTRACT },

  // --- images (sharp) ------------------------------------------------------
  { engine: 'sharp', from: F.SHARP_IN, to: F.SHARP_OUT },

  // --- image -> icon (hand-rolled ICO writer) -------------------------------
  { engine: 'img2ico', from: IMAGE_RASTER, to: ['ico'] },

  // --- image -> svg (bitmap tracing) ---------------------------------------
  { engine: 'trace', from: ['png', 'jpg', 'webp', 'avif', 'gif', 'bmp', 'tiff'], to: ['svg'] },

  // --- picture -> text (OCR) -----------------------------------------------
  // Pictures become plain text with the bundled OCR engine. Markdown and HTML
  // are reached from that text through the ordinary text engine.
  { engine: 'ocr', from: OCR_IMAGES, to: ['txt'] },

  // --- anything visual/textual -> pdf --------------------------------------
  { engine: 'img2pdf', from: IMAGE_SHARP_READ, to: ['pdf'] },
  {
    engine: 'html2pdf',
    from: [...MARKUP, ...DATA_PLAIN, ...SUBTITLE, 'svg'],
    to: ['pdf'],
  },

  // --- pdf -> back out -----------------------------------------------------
  { engine: 'pdfimage', from: ['pdf'], to: PDF_PAGE_IMAGE },
  { engine: 'pdftext', from: ['pdf'], to: MARKUP },

  // --- word processing -----------------------------------------------------
  { engine: 'docxread', from: ['docx'], to: MARKUP },
  { engine: 'docxwrite', from: MARKUP, to: ['docx'] },

  // --- presentations -------------------------------------------------------
  // Slides become HTML/Markdown/text; HTML then chains to PDF and to one image
  // per slide through the PDF rasteriser, so .pptx reaches all of them.
  { engine: 'pptxread', from: ['pptx'], to: MARKUP },

  // --- ebooks --------------------------------------------------------------
  { engine: 'epubread', from: ['epub'], to: MARKUP },
  { engine: 'epubwrite', from: MARKUP, to: ['epub'] },
  { engine: 'kindleread', from: ['mobi', 'azw3', 'azw'], to: MARKUP },

  // --- open document (odt / ods) -------------------------------------------
  { engine: 'odfread', from: ['odt'], to: MARKUP },
  { engine: 'odfwrite', from: MARKUP, to: ['odt'] },
  { engine: 'odfread', from: ['ods'], to: ['csv', 'tsv', 'json', 'md', 'html'] },
  { engine: 'odfread', from: ['odp'], to: MARKUP },
  { engine: 'odfwrite', from: ['csv', 'tsv', 'json'], to: ['ods'] },

  // --- rtf -----------------------------------------------------------------
  { engine: 'rtfread', from: ['rtf'], to: MARKUP },
  { engine: 'rtfwrite', from: MARKUP, to: ['rtf'] },

  // --- structured data -----------------------------------------------------
  { engine: 'data', from: DATA_PLAIN, to: DATA_PLAIN },
  // Records and documents the other way: a JSON dump or an INI file is also
  // something to read as text or a table.
  { engine: 'data', from: DATA_PLAIN, to: ['txt', 'md', 'html'] },
  { engine: 'sheetread', from: SHEET, to: ['csv', 'tsv', 'json', 'html', 'md'] },
  { engine: 'sheetwrite', from: ['csv', 'tsv', 'json'], to: SHEET },
  { engine: 'data', from: ['csv', 'tsv'], to: ['md'] },

  // --- flight simulator files ---------------------------------------------
  // Flight plans, saved flights, aircraft.cfg, kneeboard indexes and
  // localisation packs all go through one model, so any of them reaches any of
  // the formats below. A route table, a checklist or a valid .pln again.
  { engine: 'sim', from: SIM_TEXT, to: SIM_OUT },
  { engine: 'sim', from: ['json', 'xml', 'md', 'ini', 'csv'], to: ['pln', 'flt', 'fxml', 'cfg', 'locpak'] },

  // --- simulator textures (own DXT decoder) --------------------------------
  // libvips and the bundled ffmpeg both refuse DDS, so this is a reader of our
  // own. Everything else follows from a PNG.
  { engine: 'ddsread', from: ['dds'], to: ['png', 'jpg', 'webp', 'tiff'] },

  // --- markup + subtitles --------------------------------------------------
  { engine: 'text', from: MARKUP, to: MARKUP },
  { engine: 'subtitle', from: SUBTITLE, to: [...SUBTITLE, ...MARKUP] },
  { engine: 'subtitle', from: MARKUP, to: SUBTITLE },

  // --- comics --------------------------------------------------------------
  // A .cbz is a zip of page images, so it becomes a paginated PDF directly.
  { engine: 'cbz2pdf', from: ['cbz'], to: ['pdf'] },

  // --- map packs -----------------------------------------------------------
  // Packing is one-way by design: any file can be wrapped, and a pack can be
  // read back out as an index (or, with the unpack option, as its contents).
  { engine: 'mappackwrite', from: PACKABLE, to: ['mappack'] },
  { engine: 'mappackread', from: ['mappack'], to: MANIFEST_TARGETS },
];

// format -> [{to, engine}]
const ADJ = new Map();
for (const edge of EDGES) {
  for (const from of edge.from) {
    for (const to of edge.to) {
      if (from === to) continue;
      if (!ADJ.has(from)) ADJ.set(from, []);
      const list = ADJ.get(from);
      if (!list.some((e) => e.to === to && e.engine === edge.engine)) {
        list.push({ to, engine: edge.engine });
      }
    }
  }
}

const MAX_DEPTH = 3;

/**
 * Pairs that cannot work however many engines are chained.
 *
 * The graph is deliberately permissive so that chains can do surprising things
 * (a CSV reaches JPG by way of a typeset PDF page), but two of those chains are
 * nonsense: nothing without sound in it can be routed to an audio format, and
 * nothing without a text layer can be routed to text. Both would otherwise
 * "succeed" — image -> pdf -> text happily writes an empty file.
 */
function impossibleReason(src, dst) {
  const srcCat = F.categoryOf(src);
  const dstCat = F.categoryOf(dst);
  if (F.SILENT.includes(src) && dstCat === 'audio') {
    return srcCat === 'image'
      ? 'A still image carries no audio track.'
      : `${F.meta(src).label} cannot be turned into audio.`;
  }
  // A movie can hand over a subtitle track it is carrying, but it still has no
  // words of its own: pulling the picture's text out would need OCR, and its
  // sound would need speech-to-text. Neither is bundled.
  if (srcCat === 'video' && SUB_EXTRACT.includes(dst)) return null;
  // Pictures reach text through OCR. Plain text, Markdown and HTML are the
  // text forms OCR results are offered in; other textual formats are not.
  if (srcCat === 'image' && ['txt', 'md', 'html'].includes(dst)) return null;
  if (srcCat === 'image' && F.TEXTUAL_TARGETS.includes(dst)) {
    return `${F.meta(src).label} can only become plain text, Markdown or HTML through OCR.`;
  }
  if (['video', 'audio'].includes(srcCat) && F.TEXTUAL_TARGETS.includes(dst)) {
    return `${F.meta(src).label} has no text layer to extract (no speech-to-text engine is bundled).`;
  }
  // A comic archive holds pictures. Its text lives in the artwork, so the only
  // honest document it can become is a PDF of those pages — anything else would
  // be a PDF of pictures with the text extracted from it, which is nothing.
  if (src === 'cbz' && ['doc', 'data', 'text'].includes(dstCat) && dst !== 'pdf') {
    return 'A .cbz comic holds page images, not text, so it can only become a PDF of those pages.';
  }
  return null;
}

/**
 * Shortest conversion path from `src` to `dst`.
 * @returns {{ok: boolean, steps: {engine: string, from: string, to: string}[], reason?: string}}
 */
function planRoute(src, dst, opts = {}) {
  const platform = opts.platform || process.platform;
  if (!src || !dst) {
    return { ok: false, steps: [], reason: 'Could not determine the source format.' };
  }
  if (src === dst) {
    // Same format is normally nothing to do — but a trim, a resize, a chosen
    // bitrate or stripping metadata all need the file re-encoded through the
    // engine that owns that format, which is a real one-step conversion.
    if (opts.transform && F.isFormat(src) && F.isFormat(dst) && F.isAvailable(src, platform)) {
      const engine = transformEngine(src, platform);
      if (engine) return { ok: true, steps: [{ engine, from: src, to: dst }], sameFormat: true, transform: true };
    }
    return { ok: false, steps: [], reason: `Already ${F.meta(dst).label}.`, sameFormat: true };
  }
  if (!F.isFormat(src) || !F.isFormat(dst)) {
    return { ok: false, steps: [], reason: `Unsupported format (${src} -> ${dst}).` };
  }
  // The platform list is the one gate: a format hidden on this platform is not
  // planned, offered or converted here, whichever engine could handle it.
  if (!F.isAvailable(src, platform)) {
    return { ok: false, steps: [], reason: F.unavailableReason(src, platform) };
  }
  if (!F.isAvailable(dst, platform)) {
    return { ok: false, steps: [], reason: F.unavailableReason(dst, platform) };
  }

  const blocked = impossibleReason(src, dst);
  if (blocked) return { ok: false, steps: [], reason: blocked };

  const queue = [{ fmt: src, path: [] }];
  const seen = new Set([src]);

  while (queue.length) {
    const { fmt, path } = queue.shift();
    if (path.length >= MAX_DEPTH) continue;
    // Only the starting format may be expanded out of a container.
    if (CONTAINERS.includes(fmt) && fmt !== src) continue;

    for (const edge of ADJ.get(fmt) || []) {
      if (!F.isAvailable(edge.to, platform)) continue;
      // Never route back through the source format: the only routes that do are
      // degenerate round trips (mp4 -> png -> mp4, which is a one-frame video).
      if (edge.to === src) continue;
      // A subtitle track belongs to the file that holds it. Extracting one is
      // the first step or it is not a conversion at all — a remux in between
      // would already have dropped the track.
      if (SUB_EXTRACT.includes(edge.to) && path.length > 0) continue;
      // Entering a container only makes sense when it is the destination.
      if (CONTAINERS.includes(edge.to) && edge.to !== dst) continue;
      const step = { engine: edge.engine, from: fmt, to: edge.to };
      const nextPath = [...path, step];
      if (edge.to === dst) return { ok: true, steps: nextPath };
      if (!seen.has(edge.to)) {
        seen.add(edge.to);
        queue.push({ fmt: edge.to, path: nextPath });
      }
    }
  }

  return { ok: false, steps: [], reason: explain(src, dst) };
}

/**
 * The engine that can rewrite a file in its own format.
 * Only formats with an encoder in this build qualify; the rest keep refusing
 * "already that format", which is honest.
 */
function transformEngine(fmt, platform = process.platform) {
  const meta = F.meta(fmt);
  if (!meta) return null;
  if (!F.isAvailable(fmt, platform)) return null;
  // A format this build can only read (.dsf has no encoder here) cannot be
  // rewritten as itself, so it must not be offered that way either.
  if (meta.readOnly) return null;
  if (meta.unsupported) return null;
  if (meta.cat === 'image') {
    if (fmt === 'svg') return null;
    // Newer raster formats that libvips cannot open are re-encoded by the same
    // ffmpeg path that wrote them.
    return F.SHARP_IN.has(fmt) ? 'sharp' : 'ffmpeg';
  }
  if (meta.cat === 'audio' || meta.cat === 'video') return 'ffmpeg';
  // Re-writing a text file as itself is how an encoding or line-ending change
  // is made: same format, different bytes.
  if (meta.cat === 'flight') return 'sim';
  if (meta.cat === 'data') return 'data';
  if (meta.cat === 'text') return 'text';
  return null;
}

/** Every format reachable from `src`, with the engine chain that gets there. */
function reachableTargets(src, platform = process.platform) {
  const out = new Map();
  if (!F.isAvailable(src, platform)) return out;
  const queue = [{ fmt: src, path: [] }];
  const seen = new Set([src]);

  while (queue.length) {
    const { fmt, path } = queue.shift();
    if (path.length >= MAX_DEPTH) continue;
    // A pack is reported as a destination, but its own edges are not walked:
    // see the note on CONTAINERS.
    if (CONTAINERS.includes(fmt) && fmt !== src) continue;
    for (const edge of ADJ.get(fmt) || []) {
      if (!F.isAvailable(edge.to, platform)) continue;
      if (edge.to === src) continue;
      if (impossibleReason(src, edge.to)) continue;
      if (SUB_EXTRACT.includes(edge.to) && path.length > 0) continue;
      const nextPath = [...path, { engine: edge.engine, from: fmt, to: edge.to }];
      if (!out.has(edge.to)) out.set(edge.to, nextPath);
      if (!seen.has(edge.to)) {
        seen.add(edge.to);
        queue.push({ fmt: edge.to, path: nextPath });
      }
    }
  }
  return out;
}

/**
 * A human explanation for why a pair cannot be converted, phrased in terms of
 * the categories involved rather than "error: no edge".
 */
function explain(src, dst) {
  const a = F.categoryOf(src);
  const b = F.categoryOf(dst);
  const pairs = {
    'audio:image': 'Audio has no pixels to extract. Convert it to video first if you want a visual.',
    'audio:doc': 'There is no way to express sound as a document.',
    'audio:data': 'Sound is not structured records.',
    'image:audio': 'A still image carries no audio track.',
    'image:data': 'An image is not tabular data.',
    'video:data': 'Video is not tabular data.',
    'data:audio': 'Records cannot be turned into sound.',
    'data:video': 'Records cannot be turned into video.',
    'doc:audio': 'Documents cannot be turned into audio.',
    'doc:video': 'Documents cannot be turned into video.',
    'video:text': 'Video has no text layer to extract (no speech-to-text engine is bundled).',
    'audio:text': 'Audio has no text layer to extract (no speech-to-text engine is bundled).',
  };
  const key = `${a}:${b}`;
  if (pairs[key]) return pairs[key];
  if (a === b) return `This ${a} conversion is not in Omnicast's engine set.`;
  return `No engine path from ${F.meta(src).label} to ${F.meta(dst).label}.`;
}

module.exports = {
  planRoute,
  transformEngine,
  reachableTargets,
  impossibleReason,
  EDGES,
  ADJ,
  IMAGE_RASTER,
  IMAGE_WRITABLE,
  IMAGE_SHARP_READ,
  PDF_PAGE_IMAGE,
  DATA_PLAIN,
  SIM_TEXT,
  SIM_OUT,
  OCR_IMAGES,
  MARKUP,
  SUBTITLE,
  SUB_EXTRACT,
  CONTAINERS,
  MANIFEST_TARGETS,
};
