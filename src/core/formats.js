'use strict';

/**
 * The format registry.
 *
 * Every format Omnicast understands, what category it belongs to, the MIME it
 * maps to and a human label. Engines reference these keys, never extensions
 * directly, so there is exactly one source of truth for "what is a wav".
 */

// category -> formats. `doc` means "a real document container", `data` means
// "structured records", `text` means "markup / plain text".
const FORMATS = {
  // ---- images -------------------------------------------------------------
  png: { cat: 'image', mime: 'image/png', label: 'PNG' },
  jpg: { cat: 'image', mime: 'image/jpeg', label: 'JPEG', aliases: ['jpeg', 'jfif'] },
  webp: { cat: 'image', mime: 'image/webp', label: 'WebP' },
  avif: { cat: 'image', mime: 'image/avif', label: 'AVIF' },
  // HEIC (HEVC inside HEIF) is read by libvips and written with libheif
  // (heif-enc on Windows, sips on macOS). The .heif extension maps here too.
  heic: { cat: 'image', mime: 'image/heic', label: 'HEIC', aliases: ['heif'] },
  // JPEG XL is an output format here: the encoder is bundled as WebAssembly.
  jxl: { cat: 'image', mime: 'image/jxl', label: 'JPEG XL' },
  gif: { cat: 'image', mime: 'image/gif', label: 'GIF' },
  bmp: { cat: 'image', mime: 'image/bmp', label: 'BMP' },
  tiff: { cat: 'image', mime: 'image/tiff', label: 'TIFF', aliases: ['tif'] },
  ico: { cat: 'image', mime: 'image/x-icon', label: 'Icon' },
  // Apple's icon container. PNG-based .icns entries are read and written on the
  // Mac build; the Windows list keeps its .ico entry exactly as it was.
  icns: { cat: 'image', mime: 'image/icns', label: 'Apple icon (.icns)' },
  svg: { cat: 'image', mime: 'image/svg+xml', label: 'SVG' },
  ppm: { cat: 'image', mime: 'image/x-portable-pixmap', label: 'PPM' },
  pgm: { cat: 'image', mime: 'image/x-portable-graymap', label: 'PGM' },
  pbm: { cat: 'image', mime: 'image/x-portable-bitmap', label: 'PBM' },
  tga: { cat: 'image', mime: 'image/x-tga', label: 'TGA' },
  // DirectDraw Surface: the texture format flightsim liveries and scenery are
  // stored in. It is read through a small DXT decoder of our own (see
  // engines/dds.js), so it is a source only — a livery is kept in DDS by the
  // sim, and a PNG is what people want out of it.
  dds: { cat: 'image', mime: 'image/vnd-ms.dds', label: 'DirectDraw Surface', readOnly: true },
  // High dynamic range rasters. libvips in this build has no OpenEXR or
  // Radiance reader, so these two go through ffmpeg, which reads and writes
  // both (verified against files ffmpeg produced itself).
  exr: { cat: 'image', mime: 'image/x-exr', label: 'OpenEXR' },
  hdr: { cat: 'image', mime: 'image/vnd.radiance', label: 'Radiance HDR', aliases: ['rgbe'] },

  // ---- more raster formats the bundled ffmpeg reads and writes -----------
  // Each one was proven with a real file in both directions, except the
  // read-only sources (Photoshop, XPM and animated PNG), which ffmpeg decodes
  // but has no encoder for in this build.
  jp2: { cat: 'image', mime: 'image/jp2', label: 'JPEG 2000', aliases: ['j2k'] },
  pcx: { cat: 'image', mime: 'image/x-pcx', label: 'PCX' },
  qoi: { cat: 'image', mime: 'image/qoi', label: 'QOI' },
  sgi: { cat: 'image', mime: 'image/x-sgi', label: 'SGI image' },
  ras: { cat: 'image', mime: 'image/x-cmu-raster', label: 'Sun raster', aliases: ['sunrast'] },
  xbm: { cat: 'image', mime: 'image/x-xbitmap', label: 'XBM' },
  xpm: { cat: 'image', mime: 'image/x-xpixmap', label: 'XPM', readOnly: true },
  xwd: { cat: 'image', mime: 'image/x-xwindowdump', label: 'XWD' },
  dpx: { cat: 'image', mime: 'image/x-dpx', label: 'DPX' },
  jls: { cat: 'image', mime: 'image/x-jls', label: 'JPEG-LS', aliases: ['jpegls'] },
  pfm: { cat: 'image', mime: 'image/x-pfm', label: 'PFM' },
  wbmp: { cat: 'image', mime: 'image/vnd.wap.wbmp', label: 'WBMP' },
  fits: { cat: 'image', mime: 'image/fits', label: 'FITS' },
  psd: { cat: 'image', mime: 'image/vnd.adobe.photoshop', label: 'Photoshop (PSD)', readOnly: true },
  apng: { cat: 'image', mime: 'image/apng', label: 'Animated PNG (APNG)', readOnly: true },

  // ---- audio --------------------------------------------------------------
  mp3: { cat: 'audio', mime: 'audio/mpeg', label: 'MP3' },
  wav: { cat: 'audio', mime: 'audio/wav', label: 'WAV' },
  flac: { cat: 'audio', mime: 'audio/flac', label: 'FLAC' },
  ogg: { cat: 'audio', mime: 'audio/ogg', label: 'OGG' },
  opus: { cat: 'audio', mime: 'audio/opus', label: 'Opus' },
  aac: { cat: 'audio', mime: 'audio/aac', label: 'AAC' },
  m4a: { cat: 'audio', mime: 'audio/mp4', label: 'M4A' },
  wma: { cat: 'audio', mime: 'audio/x-ms-wma', label: 'WMA' },
  aiff: { cat: 'audio', mime: 'audio/aiff', label: 'AIFF' },
  amr: { cat: 'audio', mime: 'audio/amr', label: 'AMR' },
  mp2: { cat: 'audio', mime: 'audio/mpeg', label: 'MP2' },
  ac3: { cat: 'audio', mime: 'audio/ac3', label: 'AC-3' },
  eac3: { cat: 'audio', mime: 'audio/eac3', label: 'E-AC-3' },
  au: { cat: 'audio', mime: 'audio/basic', label: 'AU', aliases: ['snd'] },
  m4b: { cat: 'audio', mime: 'audio/mp4', label: 'M4B audiobook' },
  // Lossless and legacy formats the bundled ffmpeg both reads and writes.
  wv: { cat: 'audio', mime: 'audio/x-wavpack', label: 'WavPack' },
  tta: { cat: 'audio', mime: 'audio/x-tta', label: 'True Audio' },
  caf: { cat: 'audio', mime: 'audio/x-caf', label: 'Apple CAF' },
  spx: { cat: 'audio', mime: 'audio/x-speex', label: 'Speex', aliases: ['speex'] },
  // DSD in a .dsf container. ffmpeg decodes it but has no DSD encoder in this
  // build, so it is a source only: listing it as a target would be a lie.
  dsf: { cat: 'audio', mime: 'audio/x-dsf', label: 'DSD (DSF)', readOnly: true },
  // More audio containers and codecs the bundled ffmpeg writes and reads.
  mka: { cat: 'audio', mime: 'audio/x-matroska', label: 'Matroska Audio' },
  w64: { cat: 'audio', mime: 'audio/x-w64', label: 'Wave64' },
  voc: { cat: 'audio', mime: 'audio/x-voc', label: 'Creative Voice' },
  dts: { cat: 'audio', mime: 'audio/vnd.dts', label: 'DTS audio' },
  sbc: { cat: 'audio', mime: 'audio/sbc', label: 'SBC audio' },
  sox: { cat: 'audio', mime: 'audio/x-sox', label: 'SoX audio' },
  mmf: { cat: 'audio', mime: 'audio/x-mmf', label: 'MMF (Yamaha SMAF)' },
  ircam: { cat: 'audio', mime: 'audio/x-ircam', label: 'IRCAM' },
  thd: { cat: 'audio', mime: 'audio/true-hd', label: 'Dolby TrueHD', aliases: ['truehd'] },

  // ---- video --------------------------------------------------------------
  mp4: { cat: 'video', mime: 'video/mp4', label: 'MP4' },
  webm: { cat: 'video', mime: 'video/webm', label: 'WebM' },
  mkv: { cat: 'video', mime: 'video/x-matroska', label: 'MKV' },
  avi: { cat: 'video', mime: 'video/x-msvideo', label: 'AVI' },
  mov: { cat: 'video', mime: 'video/quicktime', label: 'MOV' },
  wmv: { cat: 'video', mime: 'video/x-ms-wmv', label: 'WMV' },
  flv: { cat: 'video', mime: 'video/x-flv', label: 'FLV' },
  m4v: { cat: 'video', mime: 'video/x-m4v', label: 'M4V' },
  ogv: { cat: 'video', mime: 'video/ogg', label: 'OGV', aliases: ['ogm'] },
  ts: { cat: 'video', mime: 'video/mp2t', label: 'MPEG-TS' },
  mpg: { cat: 'video', mime: 'video/mpeg', label: 'MPEG', aliases: ['mpeg'] },
  '3gp': { cat: 'video', mime: 'video/3gpp', label: '3GP' },
  '3g2': { cat: 'video', mime: 'video/3gpp2', label: '3G2' },
  vob: { cat: 'video', mime: 'video/dvd', label: 'DVD VOB' },
  f4v: { cat: 'video', mime: 'video/x-f4v', label: 'F4V' },
  // Blu-ray, AVCHD and set-top-box transport streams (the files that live in
  // a disc's BDMV/STREAM folder) plus the other containers a movie arrives in.
  m2ts: { cat: 'video', mime: 'video/mp2t', label: 'Blu-ray M2TS', aliases: ['mts', 'm2t', 'trp'] },
  divx: { cat: 'video', mime: 'video/x-msvideo', label: 'DivX', aliases: ['xvid'] },
  rm: { cat: 'video', mime: 'application/vnd.rn-realmedia', label: 'RealMedia', aliases: ['rmvb'] },
  asf: { cat: 'video', mime: 'video/x-ms-asf', label: 'ASF' },
  dv: { cat: 'video', mime: 'video/dv', label: 'DV', aliases: ['dif'] },
  mxf: { cat: 'video', mime: 'application/mxf', label: 'MXF' },
  wtv: { cat: 'video', mime: 'video/x-ms-wtv', label: 'WTV' },
  y4m: { cat: 'video', mime: 'video/x-yuv4mpeg', label: 'YUV4MPEG', aliases: ['yuv4mpeg'] },
  m2v: { cat: 'video', mime: 'video/mpeg', label: 'MPEG-2 Video' },
  h264: { cat: 'video', mime: 'video/h264', label: 'H.264 raw', aliases: ['264', 'avc'] },
  hevc: { cat: 'video', mime: 'video/hevc', label: 'HEVC raw', aliases: ['265', 'h265'] },
  // Next-generation codecs in an IVF container. WebM already carries VP9, so
  // these two exist for the case that asks for the codec itself.
  av1: { cat: 'video', mime: 'video/av1', label: 'AV1 video (IVF)' },
  vp9: { cat: 'video', mime: 'video/vp9', label: 'VP9 video (IVF)' },
  // More movie containers and raw video streams the bundled ffmpeg encodes
  // and decodes. The raw streams hold one video track and no sound.
  nut: { cat: 'video', mime: 'video/x-nut', label: 'NUT' },
  swf: { cat: 'video', mime: 'application/x-shockwave-flash', label: 'Flash (SWF)' },
  mjpeg: { cat: 'video', mime: 'video/x-mjpeg', label: 'Motion JPEG', aliases: ['mjpg'] },
  roq: { cat: 'video', mime: 'video/x-roq', label: 'Id RoQ' },
  h261: { cat: 'video', mime: 'video/h261', label: 'H.261 raw' },
  h263: { cat: 'video', mime: 'video/h263', label: 'H.263 raw' },
  m1v: { cat: 'video', mime: 'video/mpeg', label: 'MPEG-1 Video' },
  gxf: { cat: 'video', mime: 'video/x-gxf', label: 'GXF' },
  dnxhd: { cat: 'video', mime: 'video/dnxhd', label: 'DNxHD / DNxHR' },

  // ---- documents ----------------------------------------------------------
  pdf: { cat: 'doc', mime: 'application/pdf', label: 'PDF' },
  docx: { cat: 'doc', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', label: 'Word' },
  pptx: { cat: 'doc', mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', label: 'PowerPoint' },
  odt: { cat: 'doc', mime: 'application/vnd.oasis.opendocument.text', label: 'OpenDocument Text' },
  ods: { cat: 'doc', mime: 'application/vnd.oasis.opendocument.spreadsheet', label: 'OpenDocument Sheet' },
  odp: { cat: 'doc', mime: 'application/vnd.oasis.opendocument.presentation', label: 'OpenDocument Presentation' },
  epub: { cat: 'doc', mime: 'application/epub+zip', label: 'EPUB' },
  mobi: { cat: 'doc', mime: 'application/x-mobipocket-ebook', label: 'Kindle MOBI', aliases: ['prc'] },
  azw3: { cat: 'doc', mime: 'application/vnd.amazon.ebook', label: 'Kindle AZW3', aliases: ['kf8'] },
  azw: { cat: 'doc', mime: 'application/vnd.amazon.ebook', label: 'Kindle AZW' },
  rtf: { cat: 'doc', mime: 'application/rtf', label: 'RTF' },
  // A comic archive is a zip of page images. Read-only source: it becomes a
  // paginated PDF. (.cbr is RAR, which nothing bundled can open.)
  cbz: { cat: 'doc', mime: 'application/vnd.comicbook+zip', label: 'Comic book (CBZ)' },

  // ---- structured data ----------------------------------------------------
  json: { cat: 'data', mime: 'application/json', label: 'JSON' },
  csv: { cat: 'data', mime: 'text/csv', label: 'CSV' },
  tsv: { cat: 'data', mime: 'text/tab-separated-values', label: 'TSV' },
  yaml: { cat: 'data', mime: 'application/yaml', label: 'YAML', aliases: ['yml'] },
  xml: { cat: 'data', mime: 'application/xml', label: 'XML' },
  // Apple property lists (XML and binary bplist00) are a Mac data format: read
  // them as JSON/YAML/XML/etc and write XML plists from the same values.
  plist: { cat: 'data', mime: 'application/x-plist', label: 'Apple property list' },
  toml: { cat: 'data', mime: 'application/toml', label: 'TOML' },
  ini: { cat: 'data', mime: 'text/plain', label: 'INI' },
  properties: { cat: 'data', mime: 'text/plain', label: 'Properties' },
  jsonl: { cat: 'data', mime: 'application/x-ndjson', label: 'JSON Lines', aliases: ['ndjson'] },
  xlsx: { cat: 'data', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', label: 'Excel', sheet: true },

  // ---- map packs and other bundles -----------------------------------------
  // A map pack is a container, not a medium: a `.mappack` holds one or more
  // files plus an index describing them. Registered so that the packs people
  // already have are recognised and can be read, and so a conversion can be
  // bundled into one.
  mappack: { cat: 'archive', mime: 'application/x-mappack', label: 'Map pack' },

  // ---- text / markup ------------------------------------------------------
  txt: { cat: 'text', mime: 'text/plain', label: 'Text' },
  md: { cat: 'text', mime: 'text/markdown', label: 'Markdown', aliases: ['markdown'] },
  html: { cat: 'text', mime: 'text/html', label: 'HTML', aliases: ['htm'] },
  srt: { cat: 'text', mime: 'application/x-subrip', label: 'SubRip' },
  vtt: { cat: 'text', mime: 'text/vtt', label: 'WebVTT' },
  // MicroDVD: `{start}{end}` frame numbers, one cue per line.
  sub: { cat: 'text', mime: 'text/x-microdvd', label: 'MicroDVD' },
  // The rest of the subtitle dialects people actually have on disk. All five
  // convert to each other and to text/markup through the same cue model.
  ass: { cat: 'text', mime: 'text/x-ass', label: 'ASS/SSA subtitle', aliases: ['ssa'] },
  sbv: { cat: 'text', mime: 'text/x-subviewer', label: 'SubViewer (SBV)' },
  lrc: { cat: 'text', mime: 'text/x-lrc', label: 'LRC lyrics' },
  smi: { cat: 'text', mime: 'application/x-sami', label: 'SAMI', aliases: ['sami'] },

  // ---- flight simulator files (MSFS, FSX, Prepar3D) ------------------------
  // The files people actually find in a simulator install. Text and XML ones
  // convert between each other, to records and to documents; the compiled
  // binaries say plainly that they cannot be converted, which is more useful
  // than "unknown file".
  pln: { cat: 'flight', mime: 'application/xml', label: 'Flight plan (.pln)' },
  flt: { cat: 'flight', mime: 'text/plain', label: 'Saved flight (.flt)' },
  fxml: { cat: 'flight', mime: 'application/xml', label: 'Saved flight (.fxml)' },
  cfg: { cat: 'flight', mime: 'text/plain', label: 'Sim config / aircraft.cfg' },
  kneeboard: { cat: 'flight', mime: 'application/json', label: 'Kneeboard (.kneeboard)' },
  locpak: { cat: 'flight', mime: 'application/json', label: 'Localisation pack (.locPak)' },
  spb: {
    cat: 'flight',
    mime: 'application/octet-stream',
    label: 'MSFS binary (.spb)',
    unsupported: 'A .spb is a compiled binary that only the simulator can read. Export it from the sim or its SDK tool, then add the exported file.',
  },
  aig: {
    cat: 'flight',
    mime: 'application/octet-stream',
    label: 'AIG flight plan (.aig)',
    unsupported: 'A .aig is a compiled AI-traffic schedule. Export it as text from the AIG tool, then add that file.',
  },
  bgl: {
    cat: 'flight',
    mime: 'application/octet-stream',
    label: 'Scenery (BGL)',
    unsupported: 'A .bgl is compiled scenery for the simulator. It is not a document or a picture, so there is nothing here to convert. Use the sim' +
      ' SDK tools to compile or decompile it.',
  },
};

// alias -> canonical key
const ALIAS = {};
for (const [key, def] of Object.entries(FORMATS)) {
  ALIAS[key] = key;
  for (const a of def.aliases || []) ALIAS[a] = key;
}

const IMAGES = keysOf('image');
const AUDIO = keysOf('audio');
const VIDEO = keysOf('video');
const DOCS = keysOf('doc');
const DATA = keysOf('data');
const TEXT = keysOf('text');
const ARCHIVE = keysOf('archive');
const FLIGHT = keysOf('flight');
// Flight-sim files that hold readable text and can be converted both ways.
const FLIGHT_TEXT = ['pln', 'flt', 'fxml', 'cfg', 'kneeboard', 'locpak'];
// Flight-sim files that are compiled binaries: detected, named, never offered.
const FLIGHT_BINARY = FLIGHT.filter((k) => FORMATS[k].unsupported);

// Video containers that carry no audio track, so nothing may be mapped into
// them. Kept here (rather than in the planner) because both the planner and the
// ffmpeg engine need the same answer.
const VIDEO_ONLY = ['m2v', 'y4m', 'h264', 'hevc', 'av1', 'vp9', 'mjpeg', 'h261', 'h263', 'm1v', 'dnxhd'];
const VIDEO_WITH_AUDIO = VIDEO.filter((v) => !VIDEO_ONLY.includes(v));

// Formats that can never hold an audio track: images, documents, records, text,
// the video-only streams above, and GIF (which is a picture sequence). Asking
// ffmpeg to extract audio from one of these produces an unwritable file, so the
// planner does not offer audio targets from them at all.
const SILENT = [...IMAGES, ...DOCS, ...DATA, ...TEXT, ...FLIGHT, ...VIDEO_ONLY, 'gif'];

// Targets that only mean anything when the source has words in it. A picture or
// a movie has no text layer, and chaining one to PDF and extracting anyway
// produces an empty file rather than text.
const TEXTUAL_TARGETS = ['txt', 'md', 'html', 'docx', 'odt', 'epub', 'rtf', 'srt', 'vtt', 'sub', 'ass', 'sbv', 'lrc', 'smi'];

// The subtitle dialects, in the order the planner prefers them.
const SUBTITLES = ['srt', 'vtt', 'ass', 'sbv', 'lrc', 'smi', 'sub'];

// Every audio format ffmpeg can decode, and the subset it can also encode.
// A source-only format (`readOnly`) may start a conversion but is never offered
// as a target.
const AUDIO_READ = AUDIO;
const AUDIO_WRITE = AUDIO.filter((a) => !FORMATS[a].readOnly);
const VIDEO_WRITE = VIDEO.filter((v) => !FORMATS[v].readOnly);

// Rasters ffmpeg decodes and encodes. libvips cannot read exr or hdr, so the
// planner treats those as ffmpeg-only instead of promising sharp can touch them.
const IMAGE_FF_READ = ['png', 'jpg', 'webp', 'avif', 'gif', 'bmp', 'tiff', 'tga', 'ppm', 'pgm', 'pbm', 'ico', 'exr', 'hdr', 'jp2', 'pcx', 'qoi', 'sgi', 'ras', 'xbm', 'xpm', 'xwd', 'dpx', 'jls', 'pfm', 'wbmp', 'fits', 'psd', 'apng'];
const IMAGE_FF_WRITE = ['png', 'jpg', 'webp', 'avif', 'gif', 'bmp', 'tiff', 'tga', 'ppm', 'pgm', 'pbm', 'exr', 'hdr', 'jp2', 'pcx', 'qoi', 'sgi', 'ras', 'xbm', 'xwd', 'dpx', 'jls', 'pfm', 'wbmp', 'fits'];
// Rasters that only ffmpeg can read (no libvips decoder in this build).
const IMAGE_FF_ONLY = ['exr', 'hdr', 'jp2', 'pcx', 'qoi', 'sgi', 'ras', 'xbm', 'xpm', 'xwd', 'dpx', 'jls', 'pfm', 'wbmp', 'fits', 'psd', 'apng'];

// Formats ffmpeg can reasonably read and write.
const FF_IN = new Set([...AUDIO_READ, ...VIDEO, IMAGE_FF_READ, 'svg']);
const FF_OUT = new Set([...AUDIO_WRITE, ...VIDEO_WRITE, IMAGE_FF_WRITE]);

// Formats sharp reads / writes. .icns is handled by image.js on top of sharp
// (extracting its PNG entry on read, wrapping PNG entries on write).
const SHARP_IN = new Set(['png', 'jpg', 'webp', 'avif', 'heic', 'gif', 'tiff', 'svg', 'bmp', 'icns']);
const SHARP_OUT = new Set(['png', 'jpg', 'webp', 'avif', 'heic', 'jxl', 'gif', 'tiff', 'icns']);

// The one platform list. Windows keeps every format it had; the Mac build hides
// the Windows-only entries (Windows icon, DirectDraw textures and the MSFS/FSX/
// Prepar3D simulator family) and adds the Mac-only formats the engines handle.
const WINDOWS_ONLY_FORMATS = ['ico', 'dds', 'pln', 'flt', 'fxml', 'cfg', 'kneeboard', 'locpak', 'spb', 'aig', 'bgl'];
const MAC_ONLY_FORMATS = ['icns', 'plist'];
const PLATFORM_FORMATS = {
  win32: Object.keys(FORMATS).filter((k) => !MAC_ONLY_FORMATS.includes(k)),
  darwin: Object.keys(FORMATS).filter((k) => !WINDOWS_ONLY_FORMATS.includes(k)),
};
const PLATFORM_SETS = Object.fromEntries(
  Object.entries(PLATFORM_FORMATS).map(([platform, list]) => [platform, new Set(list)])
);

function platformKey(platform = process.platform) {
  return platform === 'darwin' ? 'darwin' : 'win32';
}

/** Canonical format keys that this platform's build offers, in registry order. */
function availableFormats(platform = process.platform) {
  return PLATFORM_FORMATS[platformKey(platform)].slice();
}

function isAvailable(key, platform = process.platform) {
  return PLATFORM_SETS[platformKey(platform)].has(key);
}

function unavailableReason(key, platform = process.platform) {
  const label = (FORMATS[key] && FORMATS[key].label) || key;
  if (platformKey(platform) === 'darwin' && WINDOWS_ONLY_FORMATS.includes(key)) {
    return `${label} is a Windows-only file type and is not available in the Mac build.`;
  }
  if (platformKey(platform) !== 'darwin' && MAC_ONLY_FORMATS.includes(key)) {
    return `${label} is a Mac-only file type and is not available in the Windows build.`;
  }
  return `${label} is not available in this build.`;
}

function keysOf(cat) {
  return Object.keys(FORMATS).filter((k) => FORMATS[k].cat === cat);
}

function isFormat(key) {
  return Object.prototype.hasOwnProperty.call(FORMATS, key);
}

function canon(ext) {
  if (!ext) return null;
  const e = String(ext).toLowerCase().replace(/^\./, '').trim();
  return ALIAS[e] || null;
}

function meta(key) {
  return FORMATS[key] || null;
}

function categoryOf(key) {
  return key && FORMATS[key] ? FORMATS[key].cat : null;
}

/** Every canonical format key the platform offers, grouped, for the UI. */
function catalog(platform = process.platform) {
  const available = PLATFORM_SETS[platformKey(platform)];
  const pick = (list) => list.filter((key) => available.has(key));
  return {
    image: pick(IMAGES),
    audio: pick(AUDIO),
    video: pick(VIDEO),
    doc: pick(DOCS),
    data: pick(DATA),
    archive: pick(ARCHIVE),
    text: pick(TEXT),
    flight: pick(FLIGHT),
  };
}

/** Human list of the platform's target formats with labels + categories. */
function allTargets(platform = process.platform) {
  return availableFormats(platform).map((key) => ({
    ext: key,
    label: FORMATS[key].label,
    cat: FORMATS[key].cat,
  }));
}

module.exports = {
  FORMATS,
  ALIAS,
  IMAGES,
  AUDIO,
  VIDEO,
  VIDEO_WITH_AUDIO,
  VIDEO_ONLY,
  VIDEO_WRITE,
  AUDIO_READ,
  AUDIO_WRITE,
  SILENT,
  SUBTITLES,
  TEXTUAL_TARGETS,
  IMAGE_FF_READ,
  IMAGE_FF_WRITE,
  IMAGE_FF_ONLY,
  DOCS,
  DATA,
  TEXT,
  ARCHIVE,
  FLIGHT,
  FLIGHT_TEXT,
  FLIGHT_BINARY,
  FF_IN,
  FF_OUT,
  SHARP_IN,
  SHARP_OUT,
  WINDOWS_ONLY_FORMATS,
  MAC_ONLY_FORMATS,
  PLATFORM_FORMATS,
  platformKey,
  availableFormats,
  isAvailable,
  unavailableReason,
  canon,
  meta,
  isFormat,
  categoryOf,
  catalog,
  allTargets,
};
