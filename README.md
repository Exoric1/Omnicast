# Omnicast

**Omnicast file converter** is an offline desktop app for Windows and macOS that
converts 100+ file formats — images, audio, video, PDFs, Office documents,
subtitles, ebooks, data files and flight-sim files — by chaining small bundled
engines. Drop in any mix of files, pick what you want them to become, and convert.
Everything runs locally: no uploads, no accounts, no API keys and no terminal.


## What's new in 1.7.0

**Download 1.7.0:** [Omnicast v1.7.0 on GitHub](https://github.com/Exoric1/Omnicast/releases/tag/v1.7.0) — the Windows setup, the Mac disk image and both update manifests are on that release. The [latest release](https://github.com/Exoric1/Omnicast/releases/latest) link always serves the newest version.

- **143 formats, 35 of them new.** 141 formats work on Windows and 132 on Mac.
  New pictures: JPEG 2000, PCX, QOI, SGI, Sun raster, XBM, XPM, XWD, DPX,
  JPEG-LS, PFM, WBMP, FITS, Photoshop PSD and animated PNG. New audio: Matroska
  audio, Wave64, Creative Voice, DTS, SBC, SoX, MMF, IRCAM and Dolby TrueHD. New
  video: NUT, SWF, motion JPEG, Id RoQ, H.261, H.263, MPEG-1 video, GXF and
  DNxHD. Documents add OpenDocument Presentation (read) and text adds MicroDVD
  subtitles. Each format is proven with a real conversion.
- **Useful menus, no dead items.** **File** now opens a folder, opens the output
  folder and shows the Files list. **View** carries **Compact rows** (a denser
  queue for large batches), zoom in, zoom out, actual size and full screen. The
  duplicate Choose output folder, Clear the queue and Quit entries are gone.
  F11 now opens full screen, and Ctrl+Shift+O chooses the output folder.
- **One way to do each thing.** The Add files button appears only once files
  are queued, so the empty panel is the only place to add the first file. The
  toolbar If a file exists, image quality and text encoding controls are
  per-batch overrides; Settings keeps the saved defaults. About lists every
  bundled engine, from ExifTool, qpdf, pdfcpu, Typst, libheif, oxipng, resvg,
  Rubber Band and libjxl to Tesseract, 7-Zip and FFmpeg.
- **Text corrections.** Removed stale claims and filler text across the app and
  this README. Fixed the tool counts, the update wording for Mac, the false
  messages about HEIC, JPEG XL and OCR, and the engine list in About.
- **New icon.** Two bold arrows pointing opposite ways on a blue-violet tile.
  It replaces the old mark in the window, taskbar, installer, tray and the Mac
  .icns.
- **Security hardening.** The renderer now runs sandboxed. The hidden print
  window may load only its own page. Open file refuses programs and scripts.
  Screen capture records only the screen you chose. The Mac update verifies the
  published checksum. Packaged builds accept the test feed override only on
  localhost. Temp folders are safer and path checks are stricter.
- **Nothing removed.** Every earlier tool, conversion, shortcut and setting
  still works.


**Installers:** [the latest release](https://github.com/Exoric1/Omnicast/releases/latest) — one release carries both platforms:

- **Windows 10 and 11 (64-bit):** `Omnicast-Setup-<version>.exe` — double-click, install, launch from the Start menu.
- **macOS:** `Omnicast-<version>-mac-x64.dmg` (one disk image for Intel Macs). Open the disk image
  and drag **Omnicast** into **Applications**. On the first download from a browser, macOS may say
  it cannot check the app for malware: right-click (or Control-click) **Omnicast**, choose
  **Open**, then choose **Open** again. You can also allow it in **System Settings → Privacy &
  Security → Open Anyway**.

The Mac app is **ad-hoc signed** (`codesign --force --deep --sign -`), not signed with an Apple
Developer ID and not notarized. Ad-hoc signing seals the app so macOS sees a normal unsigned app
rather than calling it damaged, but **the first browser download can still show the warning**.
Updates made from inside the app are warning-free: the app removes the download flag from its own
disk image before it opens the new version.

Installed copies keep themselves current: the app checks for a new release when it
opens and offers it in a popup. Windows downloads it and restarts into the new
version by itself. On Mac the app downloads the new disk image, clears its download
flag and opens it, so the new app can be dragged to Applications. See [Updates](#updates).

---

## Quick start

### Use the app

1. Download the installer for your platform from [the latest release](https://github.com/Exoric1/Omnicast/releases/latest).
   Windows uses `Omnicast-Setup-<version>.exe`; Intel Macs use
   `Omnicast-<version>-mac-x64.dmg`.
2. Install it: run the Windows setup, or open the Mac disk image and drag
   **Omnicast** into **Applications**. The first launch may need **More info → Run
   anyway** on Windows or right-click **Open** on macOS because the builds are not
   signed with a paid certificate.
3. Drop files into the window, choose a target format and output folder, then press
   **Convert**. See [Using it](#using-it) for the full tour.

Installed copies update themselves from the release channel. Nothing else needs
to be installed or configured.

### Run from source

Requirements: Node.js 22 or newer (Node 24 is what the checks run on) and npm.
No account, key or paid service is needed.

```bash
git clone https://github.com/Exoric1/Omnicast.git
cd Omnicast
npm ci --include=optional
npm start
```

`npm start` opens the app; `npm run dev` opens it with developer tools. The first
launch downloads the Electron binary; after that everything except the update
check works with no network connection.

---

## Privacy, local data and the error log

**Files are processed locally.** Omnicast converts on this computer and does not
upload file contents, names, previews or metadata anywhere. There are no accounts,
no analytics, no tracking and no cookies in the desktop app. The only network
request the app makes is the update check over HTTPS (and the update download you
explicitly ask for). The update source address is compiled into the build and is
never shown in the window or logs.

**No personal data is collected by the project.** Terms: the app is provided as-is
under the [MIT licence](#licence); bundled third-party engines keep their own terms.

### Where data is stored

| What | Where |
| --- | --- |
| Settings, presets, recent files | `settings.json` in the app data folder: `%APPDATA%\Omnicast` on Windows, `~/Library/Application Support/Omnicast` on macOS |
| Error and timing log | `logs/omnicast.log` in the app data folder, rotated at 512 KB with three old generations kept |
| Caches | Chromium caches in the app data folder; file inspections are held in memory only, and temporary conversion files go in the temp folder |
| Your files | Wherever you keep them; Omnicast writes converted files to the folder you choose |

**Settings → Storage and privacy** shows the exact folders on this computer and has
buttons to **Open app data folder**, **Open error log**, **Clear cache**, **Clear logs**
and **Erase app data…**. Erasing asks for confirmation first and clears settings,
presets, recent files, caches and logs; it never touches your source files or
converted outputs. The CLI has the same writable state in the same app data folder.

### Error log and error screen

The app writes a small local rotating log (`omnicast.log`, 512 KB × 3 files) with
startup timings, window-ready timing, conversion timings and failures. Lines are
redacted before writing: URLs, absolute paths, e-mail addresses, tokens and the
publisher name are replaced, and file contents are never logged. There is no
external error service and no telemetry.

When something fails, the window shows an error screen naming what failed, the
local log path, and buttons to **Open error log**, **Show log folder** and **Close**.
Failed conversion rows keep their plain-language reason and the batch summary links
to the same local log (and to `omnicast-failures.txt` beside the results when a batch
has failures). Queue-level states cover missing or moved files, unreadable files,
empty folders, failed rows, a loading indicator while files are read, and live
progress with Stop for long jobs. Nothing is sent anywhere automatically.

### Accessibility

The window is keyboard usable: every control can be reached with Tab, dialogs trap
focus and return it when closed, Escape closes the top dialog, menus support arrow
keys, icon buttons carry text labels for screen readers, progress exposes an ARIA
value, and both themes keep a visible focus ring and readable contrast. The layout
is checked at 880×620, 1180×780 and 1600×1000 windows and at 125%/150% display
scaling.

---

## What it converts

143 formats across eight families: **141 on Windows and 132 on Mac**. The Windows
build keeps its full list; the Mac build hides Windows-only types (ICO, DDS and
the flight-sim family) and adds Mac types (.icns, .plist). PowerPoint (.pptx) is
read as a source on both. The real trick is that conversions can **chain**:
a `.docx` reaches `.pdf` by way of HTML, a `.csv` reaches `.jpg` by way of a
typeset PDF page, and a `.pln` flight plan reaches PDF through an HTML table of its
waypoints.

| Family | Formats |
| --- | --- |
| **Images** | png, jpg, webp, avif, **heic**, **jxl** (write), gif, bmp, tiff, ico, icns (Mac), svg, ppm, pgm, pbm, tga, **exr, hdr**, **jp2, pcx, qoi, sgi, ras, xbm, xpm, xwd, dpx, jls, pfm, wbmp, fits, psd, apng** |
| **Audio** | mp3, wav, flac, ogg, opus, aac, m4a, m4b, wma, aiff, amr, mp2, ac3, eac3, au, **wv, tta, caf, spx, dsf**, **mka, w64, voc, dts, sbc, sox, mmf, ircam, thd** |
| **Video** | mp4, webm, mkv, avi, mov, wmv, flv, m4v, ogv, ts, **m2ts**, mpg, 3gp, 3g2, vob, f4v, **divx**, **rm**, **asf**, **dv**, **mxf**, **wtv**, **y4m**, **m2v**, **h264**, **hevc**, **av1, vp9**, **nut, swf, mjpeg, roq, h261, h263, m1v, gxf, dnxhd** |
| **Documents** | pdf, docx, odt, ods, **odp**, epub, rtf, **mobi, azw, azw3**, **cbz**, pptx (read) |
| **Data** | json, jsonl, csv, tsv, yaml, xml, plist (Mac), toml, ini, properties, xlsx |
| **Map packs** | **mappack** |
| **Flight simulator** | pln, flt, fxml, cfg, kneeboard, locPak, dds, and the compiled bgl / spb / aig (recognised and refused by name) |
| **Text** | txt, md, html, srt, vtt, **ass, sbv, lrc, smi, sub** |

A few formats are sources only: .dsf, .dds, .cbz, .pptx, .psd, .xpm and .apng
are read but not written. JPEG XL (.jxl) is written only. `mxf` and `m2ts` are
listed once; `mts`, `m2t`, `rmvb`, `ssa`, `ndjson`, `j2k`, `jpegls`, `truehd`
and `mjpg` are accepted as the same formats.

### Flight simulator files

MSFS, FSX and Prepar3D users get their own family:

* **`.pln` flight plans** are read by their XML, not their name. A plan becomes a
  waypoint table (CSV, TSV, JSON), a document (MD, HTML, TXT, PDF) or   a new `.pln`
  with the same route. The coordinates are converted between the sim's
  `N47° 26' 56.00"` form and decimal degrees.
* **`.flt` and `.fxml` saved flights** are read as section files; a position in one
  becomes a one-waypoint flight plan.
* **`.cfg` files**, `aircraft.cfg` included, are read as sections and written as
  INI, JSON, XML, YAML, CSV or text. Livery titles and `atc_id` are understood.
* **`.locPak` localisation packs** are JSON, and become CSV, JSON, YAML or text.
  **`.kneeboard`** indexes are read as JSON or as sections.
* **`.dds` textures** are decoded by a reader built into the app (DXT1, DXT3,
  DXT5 and uncompressed 32-bit) and written as PNG, JPEG, WebP or TIFF. Nothing
  else bundled can open a DDS, which is why this one is hand-written.
* **`.bgl`, `.spb` and `.aig`** are compiled binaries. They are recognised as such
  and refused in a sentence that says what they are, rather than appearing as an
  unknown file.

### Formats that were checked and are deliberately **not** listed

A format is only listed if a bundled engine can really convert it, and that was
proven with a real file. These were tried and refused:

| Asked for | Why it is not here |
| --- | --- |
| **dng, cr2, cr3, nef, arw** | No camera-raw developer is bundled, so there is no decoder for any of them. |
| **ape** | ffmpeg can decode Monkey's Audio, but nothing bundled can *write* one, so a test file could not be produced. Unverified means unlisted. |
| **dff** | The bundled ffmpeg has no DSDIFF reader. `.dsf` does work, and is listed. |
| **cbr** | RAR needs `unrar`, which is not bundled. Save the comic as `.cbz` instead. |

Each of these is recognised by extension and refused by name with that
explanation, rather than being silently mis-detected.

### Movies

Everything a film usually arrives in converts to MP4 and back: MKV, M2TS, MPEG-TS
(plus VOB, AVI, WMV/ASF, DivX, RealMedia, WTV, DV, MXF, FLV, 3GP, OGV, MOV), and
the video-only streams used for authoring (H.264, HEVC, MPEG-2 video, YUV4MPEG).
A whole Blu-ray or DVD folder can be dropped in — Omnicast picks the feature clip
out of `BDMV/STREAM` (or `VIDEO_TS`) by itself.

Blu-ray remuxes are handled properly rather than approximately:

- **HDR is tone-mapped.** A UHD rip is 10-bit BT.2020 with a PQ (or HLG) curve.
  Writing that straight into an 8-bit H.264 file gives washed-out, grey pictures,
  so it is converted down to BT.709 instead — and the output is tagged as such.
- **Surround is kept.** DD+/AC-3/DTS/TrueHD 5.1 stays 5.1 (AAC in MP4), at a
  bitrate that suits the channel count. Choose *Downmix to stereo* if the target
  player cannot handle surround; speech-only codecs (MP3, WMA, Opus, MP2, AMR)
  are folded down automatically.
- **The right tracks are picked.** A remux typically holds several audio tracks,
  bitmap subtitles (PGS), attachments and sometimes cover art. Streams are mapped
  explicitly, text subtitles survive into MP4 as `mov_text` (and into MKV as
  SubRip), and tracks a container cannot hold are dropped instead of failing the
  conversion.
- **Odd tracks still work.** Transport streams often carry an audio track with no
  channel layout at all, which strict encoders reject; those are resampled to a
  real layout first.

`.iso` disc images are the one thing that cannot be read directly — mount or open
the image and add the clip from its `BDMV/STREAM` folder (or drop the folder).
Omnicast says exactly that instead of failing silently.

Some things genuinely cannot be converted, and the app says so rather than
producing junk: audio has no pixels, an image is not tabular data, and no
speech-to-text engine is bundled. The planner refuses those pairs up front
rather than chaining into a dead end — a still image is not offered as a source
for audio, and nothing without a text layer (a picture, a movie) is offered as a
source for text, because the honest answer is an empty file. Everything else
finds a route or explains the refusal in plain language.

### Books

Amazon's Kindle formats are readable offline: `.mobi`, `.azw` and `.azw3` (KF8)
become Markdown, text, HTML, EPUB, Word or PDF. Both compression schemes are
implemented — PalmDOC, and the HUFF/CDIC Huffman-with-dictionary scheme that
older and DRM-stripped books use — along with the KF8 "flows" table, which is
what keeps a book's stylesheets out of its text.

- **A "combo" file is read properly.** Books that carry both an old MOBI and a
  modern KF8 version are read from the KF8 part, which has the better markup.
- **Metadata is kept.** Title, author and language come out of the EXTH header.
- **Encrypted books are refused, not mangled.** Purchased books are wrapped in
  Amazon's DRM; the app says which encryption type it found and stops, because
  the text is unreadable without the key that was issued to that device.
- **A book is identified by its bytes.** An AZW3 that has lost its extension is
  still recognised as AZW3, since the container says so.

### Pictures, frames and codecs

- **HDR stills.** `.exr` (OpenEXR) and `.hdr` (Radiance) convert to and from every
  other image. libvips in this build reads neither, so both go through ffmpeg;
  the planner knows that, which is why an `.exr` reaches `.pdf` by way of a PNG.
- **AV1 and VP9.** Both codecs are written for real (libaom and libvpx) into an
  IVF container, and WebM still produces VP9 for anything that has to play in a
  browser.
- **A movie becomes frames.** Tick *Every frame, as a numbered image sequence*
  and each video is written out as `name-0001.png` and its siblings in a folder
  of its own — up to 6,000 frames per file.
- **Frames become a movie.** Drop a run of pictures and press *Images → video*:
  they are sorted by name (numerically, so frame 10 follows frame 9), and become
  one clip at the frame rate in the options panel.
- **Quick actions.** *Pull audio* and *Frames* appear when a video is queued;
  *Pull audio* sets it to MP3 and *Frames* to a PNG sequence.

### Audio the encoders really have

WavPack (`.wv`), True Audio (`.tta`), Apple CAF (`.caf`), Speex (`.spx`), Matroska
audio (`.mka`), Wave64 (`.w64`), Creative Voice (`.voc`), DTS, SBC, SoX, MMF,
IRCAM and Dolby TrueHD (`thd`) convert both ways. `.dsf` (DSD) is a **source
only**: the bundled ffmpeg decodes it, but it has no DSD encoder, so a DSD file
is never offered as a target.

### Subtitles

`.srt`, `.vtt`, `.ass`/`.ssa`, `.sbv` (SubViewer), `.lrc` (lyrics), `.smi`
(SAMI) and `.sub` (MicroDVD) all convert to each other and to text, Markdown,
HTML and PDF. ASS is
parsed properly: the events table is read through its own `Format:` line, the
text field keeps its commas, `{\an8}`-style override blocks are dropped and
`\N` becomes a line break. Writing ASS produces a real style table.

A movie can hand over the subtitle track it is carrying: `film.mkv → film.srt`.
The track is copied out, not guessed. A picture track (PGS on a Blu-ray, DVD
subpictures) is refused by name, because turning those into text needs subtitle
OCR, which is not built in.

`.srt` and `.vtt` convert to each other and to text, Markdown, HTML and PDF.
Scene-release subtitles from the usual places arrive with CRLF endings, ASS
positioning blocks such as `{\an8}`, italics inside cues and cues that wrap onto
two lines — all of that is normalised rather than passed through, and a cue that
is nothing but a positioning block is dropped instead of becoming a line of
punctuation.

### Comic archives

A `.cbz` is a zip of page images, so it becomes a PDF with one page per picture.
Pages are ordered numerically rather than alphabetically, or page 10 would land
before page 2. WebP, GIF and AVIF pages are transcoded first, so a mixed archive
still comes out whole. A comic holds pictures, not text, so text targets are
refused rather than produced empty.

### Map packs

A `.mappack` is a container rather than a medium — a pack holds map files and an
index describing them — so Omnicast handles it in both directions:

- **Pack a file.** Any file can be wrapped into a `.mappack`. The pack holds the
  file plus `mappack.json`, an index listing what is inside, its size, its CRC-32
  and its SHA-256.
- **Read a pack.** A pack converts to JSON, CSV, Markdown, HTML or plain text: an
  index of what is inside, what kind of file each part is (in Omnicast's own
  terms — "PNG (.png)"), and how big it is. Chaining applies, so a pack also
  reaches PDF by way of its index.
- **Unpack a pack.** With *Also extract the files inside each pack* ticked in the
  options panel, the packed files are written out beside the index as well.

Both shapes of pack found in the wild are handled. Almost all of them are zip
containers, listed straight from the zip index — which is why a multi-gigabyte
pack is indexed as quickly as a small one. Some tools write an opaque binary
instead; rather than failing, those produce a byte report naming the signatures
and readable strings inside them, and say plainly that nothing can be extracted.

A pack is recognised from its extension, and — if the extension has been lost —
from the index marker inside it, so a renamed pack is still opened rather than
rejected.

The pack is deliberately never used as a *waypoint*: nothing routes `png →
mappack → txt`, because a pack can describe a picture but cannot read one, and
allowing it would let a picture reach text by a side door. Packing is a
destination or a starting point, never a step on the way to somewhere else.

### Chained conversions reach further than you'd expect

Because the planner searches a graph, both of these work:

- `customers.csv → customers.jpg` — CSV is rendered as a table, typeset to PDF, then rasterised.
- `theme-song.flac → theme-song.jpg` — the audio becomes a video with a live waveform, and a frame is grabbed.
- `notes.docx → notes.odt` — Word is read to HTML, which the OpenDocument writer packs into a real `.odt`.
- `book.azw3 → book.docx` — the book is read to HTML, and the HTML's headings, lists and paragraphs become Word styles instead of one long run of text.
- `terrain.mappack → terrain.pdf` — the pack's index becomes JSON, and the JSON is typeset to a PDF.

When several routes reach the same target, the planner prefers the one that keeps
the most structure: documents hand each other HTML (or Markdown) rather than
plain text, so headings and paragraphs survive the trip.

---

## How it works

```
src/
  core/
    formats.js        the format registry (one source of truth)
    detect.js         magic-byte sniffing, with extension fallback
    plan.js           the capability graph + shortest-path route finder
    disc.js           finds the feature clip inside a Blu-ray/DVD folder
    convert.js        orchestrator: plan, run engines, resolve output paths
    inspect.js        content scan: true type, metadata, safety line, preview
    targets.js        shared reachable targets and compatibility checks
    presets.js        built-in and saved presets
    settings.js       settings defaults, validation and atomic save/load
    log.js            local rotating redacted log and timing entries
    cache.js          stat-keyed LRU inspect cache (never caches missing/changed files)
    validate.js       IPC payload validation and path checks
    feed-policy.js    HTTPS-only update feed policy (loopback HTTP for tests only)
    bins.js           locates bundled ffmpeg/ffprobe, asar-aware
    extras.js         locates the bundled qpdf, pdfcpu, typst, oxipng, resvg, ExifTool and libheif engines
    exif.js           ExifTool: read, edit and strip metadata
    pdf-tools.js      qpdf repair/check/unlock/linearize and pdfcpu watermark/stamp/lock/bookmarks/merge/split
    typst.js          text or Markdown to a styled PDF
    images-extra.js   HEIC read/write, JXL output, resvg SVG to PNG and oxipng shrinking
    ocr.js            Tesseract OCR for pictures and scanned PDFs
    image-cleanup.js  background removal, upscaling and PNG shrinking
    recovery.js       resumes or cleans up interrupted batches safely
    media-tags.js     music tag read/write
    util.js           temp space, child processes, progress parsing
    engines/
      ffmpeg.js       audio, video, raster images
      image.js        sharp transcoding, ICO assembly, potrace tracing
      pdf.js          PDF compose, extract, rasterise
      office.js       Word, Excel, EPUB, RTF
      kindle.js       MOBI / AZW / AZW3 bodies, HUFF-CDIC and PalmDOC decoding
      archive.js      map packs: index a pack, unpack it, or bundle a file into one
      dds.js          built-in DDS texture decoder
      data.js         JSON/CSV/YAML/XML/TOML/INI/plist <-> one normal form
      text.js         Markdown, HTML, plain text, subtitles
      index.js        the engine registry and friendly engine names
  main/
    index.js          window, IPC, menu, lifecycle
    printer.js        HTML -> PDF via Chromium's real print engine
    update.js         in-app updates: check, download, install, relaunch
    extras.js         IPC for the extra engine tools
    everyday.js       IPC for the everyday tools
    tools13.js        IPC for the extra tool panels
    tools15.js        IPC for OCR, watch folders, subtitles, tags and image cleanup
    cli.js            the headless command line
    doctor.js         diagnostics
    preload.js        the (deliberately small) bridge to the renderer
  renderer/
    index.html, styles.css, accessibility.css, app.js, tools13.js, tools15.js, extras.js
scripts/              checks, fixtures, icons, preview and release tooling
test/                 node:test unit tests for formats, routing, conversion, validation and support modules
.github/workflows/    ci.yml (tests + builds on push/PR) and release.yml (publishes a tag)
```

The interface is plain DOM with no framework: the whole UI is one state object
rendered into a handful of containers, which keeps a 200-file queue predictable
and avoids re-render storms during progress updates. `styles.css` is built on a
single set of custom properties, so the dark and light themes are the same
stylesheet with two sets of values rather than two stylesheets.

Rather than enumerating every source/target pair, `plan.js` describes what each
engine *can* do as edges in a graph and then runs a breadth-first search for the
shortest chain. That is why chaining, reachability reporting and "this pair is
impossible, and here is why" all fall out of one small module.

The highest-value engine is `printer.js`: Markdown, HTML, CSV and Word all end up
as an HTML document that Chromium typesets. In a quick check, Markdown → PDF went
from a 1.4 KB plain-text dump to a 53 KB properly laid out document.

---

## Using it

1. **Drop files** anywhere in the window, or press <kbd>Ctrl</kbd>+<kbd>O</kbd>.
   Blu-ray and DVD folders can be dropped too — the main movie is picked out of
   them automatically.
2. **Pick a target** from the toolbar dropdown to set every file at once, or use a
   row's own dropdown to override one file. The toolbar only offers formats that at
   least one queued file can actually reach, and tells you how many qualify.
3. **Choose where to save** — each file's own folder by default, or one shared
   folder. Existing files are kept by default (`name (1).ext`).
4. **Convert.** Watch per-file progress. Each row then shows the name of the
   file it produced (or the reason it could not), with buttons to open it or show
   it in its folder.

The toolbar reads as a three-step pipeline — pick a format, choose where it goes,
decide what happens when a name is taken — and the magnifier beside the format
dropdown opens a searchable palette of everything worth offering, with the number
of queued files that can reach each one written underneath it.

Options appear in the side panel based on what you are converting: image quality
and max width, PDF page size and margins, PDF render DPI, still-clip length,
tracing threshold, whether to extract the contents of a map pack, and — for video —
encode speed and whether to keep surround.

Queued files are colour-coded by family, so a long queue can be read at a glance.
Three quick actions appear when they apply: *Pull audio*, *Frames* and
*Images → video*.

Above the rows: **Preset** applies a saved format-and-options pair to the whole
queue in one click, **Files at once** sets how many convert in parallel (1–8),
**Keep folders** decides whether a converted folder keeps its tree, and **Skip
done files** leaves out anything whose result is already there. Rows can be
dragged into a different order, or moved with <kbd>Ctrl</kbd>+<kbd>↑</kbd> /
<kbd>Ctrl</kbd>+<kbd>↓</kbd> while a row has focus.

A batch ends with a summary above the rows — converted, skipped, failed, how
long it took — and, when something failed, a button that opens
`omnicast-failures.txt` beside the results, listing each file with its reason.

### The window's own menu

The system menu bar is gone. **File**, **Tools** and **View** sit in the app's own
header, in the same theme as everything else. **File** carries **Add a folder…**,
**Open output folder** and a **Files** tab that shows each loaded file's real name,
size, type, a preview or thumbnail where possible, and a short list of what it can
become. **Tools** starts with **Inspect a file**, then five short group buttons:
**PDF & pictures**, **Batch & convert**, **Documents & text**, **Media**, and
**Files & safety**. A click on a group opens its tools in place, and only one
group is open at a time, so the menu stays short. **View** carries **Compact rows**
(a denser queue for large batches, remembered between launches), zoom in, zoom
out, actual size and full screen. **Formats** stays a button on the top bar, and
**Settings** and **About** are buttons beside it. When a menu, the queue, Settings
or any tool panel is taller than the window, it scrolls so every item stays
reachable, even in a short window or at high display scaling.

On macOS the platform menu bar stays, because that is where a Mac user looks for
those. It carries the same actions, plus the standard Edit menu.

Hotkeys: <kbd>Ctrl</kbd>+<kbd>O</kbd> to add files,
<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>O</kbd> to choose the output folder,
<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>F</kbd> to add a folder,
<kbd>Ctrl</kbd>+<kbd>Enter</kbd> to convert, <kbd>Ctrl</kbd>+<kbd>I</kbd> to inspect
the focused file, <kbd>F11</kbd> for full screen, and <kbd>Ctrl</kbd>+<kbd>+</kbd> /
<kbd>Ctrl</kbd>+<kbd>−</kbd> / <kbd>Ctrl</kbd>+<kbd>0</kbd> to zoom.

### Folders and presets

* **A folder as a job.** *File → Add a folder…* (or <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>F</kbd>,
  or dropping a folder onto the window) walks it and queues every file inside.
* **Presets.** Four are built in — *Smallest video*, *Lossless audio*, *Web image*
  and *Podcast MP3* — and **Save** stores the format and options you have now under
  a name of your own. They are kept between launches in
  `%APPDATA%\Omnicast\settings.json`.
* **Recent files.** The bar under the header lists the last eight files, newest
  first, each with the format it was last converted to. One click puts it back in
  the queue with that format already chosen; a file that has since moved is shown
  struck through, and *Clear* forgets the list.

### Settings and About

**Settings** holds the saved defaults, applied as soon as they change: default
output folder, ask where to save before a batch, what to do when a file already
exists (add a number, overwrite, or ask), default image quality, PDF compression
(high, balanced or smallest), keep photo metadata (EXIF and GPS), default text
encoding and line endings, minimise to the tray, and whether to show the update
prompt. The controls in the toolbar and options panel are per-batch overrides and
do not change these defaults. **Storage and privacy** shows where local data lives and
lets you open or clear it (see [Privacy, local data and the error log](#privacy-local-data-and-the-error-log)).
**Reset to defaults** puts preferences back. **Check for updates** and **Run
diagnostics** stay; the old dependency status block is gone. When something is
really missing, one warning still appears above the queue naming what is affected.

**About** carries the app name, version, platform, the full list of bundled
engines (with what each one is used for) and a short privacy statement: files are
converted on this computer, nothing is uploaded, and no accounts, analytics or
personal data are collected.

### File tab and conversion choices

**File → Files** shows every loaded file with its real name, size, true type, a
thumbnail for pictures or a text snippet where possible, and a short list of what it
can become. It does not repeat the main Add files or Convert buttons.

When files are loaded, the format lists offer only targets those files can really
reach. A mixed selection offers only formats every file in it supports, and never
leaves a file out or offers a target that would fail.

### Inspect

* **Inspect a file** (*Tools → Inspect a file…*, or the `i` on any row) scans the
  file itself: magic bytes and structure, plus embedded metadata where useful. It
  says the true type even when the extension lies, how that was found, the program
  that wrote it when recorded, size and dates, resolution or length or page count,
  whether it has text or layers, and a plain safety line from the scan — macros,
  scripts, embedded programs or links, or none. Raw first bytes are kept only in a
  collapsed detail, not shown as the main answer. Every format it can become is
  listed with the engine chain.

### Tools

The everyday tools stay in **Tools**, each in its own panel. The old removed
tools stay gone: find duplicates, sim toolkit, livery resizer, kneeboard builder,
supported formats in Tools and the keyboard shortcuts sheet.

* **PDF toolkit** (*Tools → PDF & pictures → PDF toolkit…*). Merge in order, split into one file per
  page or range, extract a range, rotate pages by 90, 180 or 270 degrees, delete
  pages, or shrink a file by rebuilding it. Page count and file size are shown before
  you run, and every result is a new file.
* **Picture toolkit** (*Tools → PDF & pictures → Picture toolkit…*). Resize by pixels or percent,
  compress to a quality or a target file size, remove camera data (EXIF and GPS),
  add a text watermark in a chosen corner, and change the format. The table shows the
  size before and after each file.
* **Many files → PDF or images** (*Tools → Batch & convert → Many files → PDF or images…*). Mix
  pictures, PDFs, text and documents in one list. Make one PDF in page order (A4,
  Letter or fit to content), or write one image per page or file.
* **Documents → text** (*Tools → Documents & text → Documents → text…*). Pull readable text out of PDFs,
  Word files, slides, ebooks, spreadsheets, OpenDocument files and plain text,
  written as `.txt` or `.md` into a folder you choose.

Long jobs report progress in the panel and have a **Stop** button that cancels the
work at once, so the window never freezes.

### Extra tool panels

A second group in **Tools** adds 14 more panels. Most take their saved defaults
from **Settings → Extra tools**.

* **Folder batch convert** (*Tools → Batch & convert → Folder batch convert…*). Point at a folder,
  pick an output format and convert every supported file inside. Choose
  subfolders on or off, keep the folder tree or flatten it, and see progress plus
  a per-file result list. Original file names are kept.
* **Explorer and Finder menu** (*Tools → Files & safety → Explorer and Finder menu…*). Adds
  **Convert with Omnicast** to the Windows Explorer right-click menu or Finder
  Quick Actions on macOS. Selected files and folders open in Omnicast ready to
  convert, and a second launch hands the paths to the window that is already open.
* **Target size mode** (*Tools → Batch & convert → Target size mode…*). Set a maximum size in MB
  for an image, audio file, video or PDF. Omnicast estimates the output first,
  then adjusts quality, resolution or bitrate to fit and verifies the real size.
* **Paste to convert** (*Tools → Batch & convert → Paste to convert…* or Ctrl+V / Cmd+V). Copied
  screenshots and images are saved to a temporary file and converted right away.
* **Merge and split** (*Tools → PDF & pictures → Merge and split…*). Join PDFs and images into one
  PDF, join images vertically, side by side or in a grid, split a PDF by page
  ranges or extract chosen pages, and split an image into a grid of parts.
* **Screen recorder** (*Tools → Media → Screen recorder…*). Record the whole screen or
  one window, preview it, trim the start and end, then export MP4 or an animated
  GIF. Uses Chromium screen capture and the bundled FFmpeg.
* **Audio studio** (*Tools → Media → Audio studio…*). Cut and join audio, extract the
  audio from a video, boost quiet recordings with loudness normalisation, change
  pitch and speed with Rubber Band quality, and convert between MP3, M4A and WAV.
* **Archive manager** (*Tools → Files & safety → Archive manager…*). Create ZIP and 7z archives
  from files and folders, preview contents before extracting, and use a password
  (ZIP AES-256 and 7z encrypted headers). Unsafe paths are refused.
* **PDF editor** (*Tools → PDF & pictures → PDF editor…*). Rotate, reorder and delete pages, fill
  in form fields, and add a typed or drawn signature. Saves as a new PDF unless
  overwrite is ticked.
* **Image editor** (*Tools → PDF & pictures → Image editor…*). Crop, rotate, resize, mark up a
  screenshot with pen, rectangle, arrow or text, and strip EXIF, location and
  camera data before saving.
* **Batch renamer** (*Tools → Files & safety → Batch renamer…*). Rename a folder with find and
  replace or auto numbering. Every new name is previewed first, collisions get a
  number, and existing files are never overwritten.
* **Video trimmer** (*Tools → Media → Video trimmer…*). Trim a clip by start and end, or
  join clips. Stream copy is used when the cut is keyframe-safe or the clips are
  compatible, with a sensible re-encode fallback.
* **File shredder** (*Tools → Files & safety → File shredder…*). Overwrites each file with random
  data for one to seven passes, then removes it. This is permanent.
* **Checksum** (*Tools → Files & safety → Checksum…*). Computes SHA-256 (and SHA-512, SHA-1 or
  MD5) for a file and compares it with a published value.

### More tools: OCR, watch folders, subtitles, music tags and image cleanup

* **OCR** (*Tools → Documents & text → OCR text from pictures and scans…*). Reads words from
  pictures, scans and image-only PDFs into readable text with the bundled
  offline Tesseract engine and bundled English language data. Every picture
  format the image engine can decode is accepted, including PSD, XPM, APNG and
  HEIC. Save results as
  plain text or Markdown beside each file or in a chosen folder, see the text in
  the panel and copy it. A file that is not a picture or PDF, or a picture with
  no readable words, is reported plainly instead of writing an empty file.
  Pictures also offer **Text**, **Markdown** and **HTML** as queue targets
  through OCR; a PDF with no text layer now becomes text through OCR as well.
* **Watch folders** (*Tools → Batch & convert → Watch folders…*). Choose folders to watch, pick a
  saved preset and an output folder, then start or stop watching. New supported
  files dropped into a watched folder are converted with that preset and saved
  to the chosen output. The panel lists every watched folder and a log of each
  conversion with a **Show file** button. Files already in the folder are left
  alone, and the output folder is never watched back. The watch list and its
  start/stop state are kept between launches.
* **Burn subtitles into video** (*Tools → Media → Burn subtitles into video…*). Burn an
  `.srt`, `.vtt` or `.ass` file into a video as visible words, with a chosen font
  and size. The picture is re-encoded and the sound is copied. An empty or
  unreadable subtitle file is refused in plain words.
* **Music tag editor** (*Tools → Media → Music tag editor…*). View and edit title, artist,
  album, track, year and cover art on MP3, M4A, FLAC, OGG, Opus and WAV files.
  Saving copies the audio streams without re-encoding; the file is replaced only
  when the save succeeds. Cover art works in MP3, M4A and FLAC, and can be
  chosen from a picture or removed.
* **Image cleanup** (*Tools → PDF & pictures → Image cleanup…*, also reachable from the
  Image editor). Remove a plain or near-plain background with a tolerance control and
  upscale pictures 2×, 3× or 4× with the Lanczos filter and optional gentle
  sharpening. Works offline with the bundled image engine, outputs PNG, JPEG,
  WebP or AVIF, shows how many pixels were cleared and previews the result.
  Tick **Shrink PNG without quality loss** to run the bundled oxipng on the
  result, or on its own, and see the size before and after.

### Extra engine tools

Four more panels use engines bundled for Windows and macOS, so they work offline:

* **Metadata editor** (*Tools → PDF & pictures → Metadata editor…*). View camera,
  dates, location, author, title, keywords and PDF or video details for photos,
  videos and PDFs with bundled ExifTool. Edit the friendly fields and save them,
  or **Remove metadata** to write a clean copy with every tag stripped; the
  original file is never changed.
* **PDF repair and check** (*Tools → PDF & pictures → PDF repair and check…*).
  Check a PDF's structure with bundled qpdf, rebuild a damaged file into a new
  copy, remove an owner password (type the open password if one is needed), or
  linearize it for fast web viewing.
* **PDF studio** (*Tools → PDF & pictures → PDF studio…*). With bundled pdfcpu:
  add a text watermark or stamp, lock a PDF with AES-256 passwords, unlock one,
  export and import bookmarks as JSON, merge PDFs, and split by pages per file.
  Every action writes a new file.
* **Text or Markdown → PDF** (*Tools → Documents & text → Text or Markdown → PDF…*).
  Turn a `.txt` or `.md` file into a clean styled PDF with bundled Typst. Markdown
  headings, lists, bold, italic, links and code blocks are kept, with two styles.

HEIC/HEIF and AVIF work as real inputs and outputs in the conversions and the
picture tools. HEIC files are decoded offline (bundled libheif tools on Windows,
`sips` on macOS), AVIF is read and written by the bundled image engine, HEIC
output uses bundled `heif-enc` on Windows or `sips` on macOS, and JPEG XL output
uses libjxl compiled to WebAssembly. SVG to PNG prefers the bundled resvg, with
sharp as a fallback when resvg is missing. Every engine that is absent from a
build is named in a one-sentence error instead of failing silently.

### Text files: encoding and line endings

Any conversion that writes characters — txt, md, html, csv, tsv, json, xml, yaml,
ini, cfg, pln, flt, locpak and the subtitle formats — offers two extra choices:

* **Save text as**: UTF-8, UTF-8 with BOM, UTF-16 LE, UTF-16 BE, Windows-1252 or
  Latin-1. Input is read correctly whatever it was saved as, including UTF-16 with
  no BOM.
* **Line endings**: Unix (LF), Windows (CRLF) or Classic Mac (CR).

A file can also be rewritten as itself (`CSV (re-encode)`), which is how an
encoding-only change is made. The same two defaults are in **Settings → Text
files**, so they apply to every conversion without touching the panel each time.

### Quality controls

The options panel now carries a trim (start and end, in seconds), a resize with a
fit choice — *fit inside*, *padded*, *fill and crop*, *stretch*, *cover* — an
audio bitrate from 64 to 320 kbit/s, and **Remove metadata**. Each one is passed
to the engine that does the work (ffmpeg for audio and video, libvips for
pictures), not merely stored: the smoke suite converts with each of them and reads
the result back to see the shorter clip, the 64-pixel width and the missing title.

Writing a file in the format it already has is now offered too, named
`MP4 (re-encode)` and so on, which is what a trim or a resize of a single movie
needs. It never writes over the source file. SVG is the exception: it is a vector
source that is not re-encoded in place.

### The command line

```
omnicast --in <file|folder> --to <format> --out <folder> [--preset name]
```

Runs with no window and exits with a code a script can branch on: `0` converted,
`1` some failed, `2` bad arguments, `3` that conversion is not supported, `4`
input missing, `5` no such preset. `--in` accepts a folder, which is walked and
converted with its tree kept; `--overwrite` replaces existing files,
`--no-subfolders` flattens, `--skip-existing` leaves out finished results, and
`--help` prints the lot. Failures are written to `omnicast-failures.txt` beside
the results. A start with no arguments is the ordinary window, exactly as before.

The sun button in the title bar switches between the dark and light interface and
remembers the choice. Both themes keep their contrast at Windows display scaling
of 125% and 150%: the queue rows, toolbar and side panels re-flow at narrower
widths instead of clipping, and a short window hides the drop zone's prose rather
than its buttons.

Hotkeys are handled directly by the window and the macOS menu bar; the old
Keyboard shortcuts sheet and its Tools entry are gone.

---

## Updates

An installed copy updates itself. When Omnicast opens it asks its update source
whether there is a newer release; if there is, a popup names the version, shows
the release notes and offers **Download update**. Nothing is downloaded until you
say so, and nothing is ever uploaded.

### Where updates come from

The app needs exactly one thing to update itself: the address of a folder of files
on the web. The release files — `latest.yml` and the installer — are served as plain
static files from it. No server-side API is involved.

The address is **compiled into the build** and is not a setting. There is no field,
button, saved file or command-line flag for it in the app, and nothing in the window
— not the About box, not a log line, not an error message — ever names it. It comes
from `build.publish` in `package.json` and reaches the running app through the
build's own `resources/app-update.yml`. That file is the one place to change it, and
a build made from this repository updates itself with nothing to configure.

The only override is `OMNICAST_UPDATE_FEED`, which exists for the release tests to
point a build at a local server. It is never set on a user's machine. Every feed
must be HTTPS; the updater refuses plain HTTP except the loopback test server
(`127.0.0.1` or `localhost`), and redirects are checked by the same HTTPS policy.
In a packaged build the override is accepted only for the loopback test server;
release builds and the default code path only ever use the HTTPS feed.

Once the download finishes — and its checksum matches the one the release published
— **it installs by itself** on Windows. There is no restart question: Omnicast closes,
runs the installer silently, and comes back on the new version. If a batch is running,
the install waits for it to finish, so the queue is never lost. The top bar carries a
small pill while an update is offered or downloading, so a dismissed popup can
always be found again.

A restart is fast because nothing slow happens before the window: the window opens
first, and the settings file, the dependency check and the update check all arrive
after the first paint. Only one window ever opens; a second launch focuses the one
that is already there.

Two things it will not do: it will not restart out from under a running conversion,
and it will not report a failure you never asked for — a background check that fails
stays quiet, while a download you started that fails says why.

### On macOS

The Mac app checks the same release folder, offers the same popup and shows the same
pill. It differs in the last step, for an honest reason: **electron-updater's Mac
updater needs an app signed by an Apple Developer ID to install an update in
place**, and these builds are ad-hoc signed only. Instead of pretending a silent
install will work, the **Download update** button fetches the new
`Omnicast-<version>-mac-x64.dmg` into your Downloads folder and verifies it against
the sha512 published in `latest-mac.yml` before it is used. Before it opens the
disk image, the app runs `xattr -dr com.apple.quarantine` on that `.dmg` with a child
process. This needs no admin rights and makes the new disk image open **without a
malware warning**. The prompt says the new version was downloaded and is opening now;
**Open the disk image** clears the flag and opens it again if it was closed. Drag the
new Omnicast to Applications, replacing the old copy. That is the whole update, and
the running version is always in **About** and beside the title.

Silent, restart-into-it updates on macOS need an Apple Developer ID. Sign the app,
notarize it, and give the build `CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_ID`,
`APPLE_APP_SPECIFIC_PASSWORD` and `APPLE_TEAM_ID`. `build.mac.identity` is `null`,
which turns off identity signing; `scripts/after-pack.js` still ad-hoc signs the app.
Remove the `identity: null` line when there is a certificate. No certificate, key or
password belongs in this repository.

**Settings → Check for updates** runs the same check on demand and reports the
answer in a dialog, including when the app is running from source and so has no
source at all.

### Publishing a release

One command:

```bash
npm run release
```

It builds every platform and puts them on one release, in this order:

1. bumps the patch version in `package.json` and commits it
2. runs `npm run check`
3. builds this machine's files — on Windows `dist/Omnicast-Setup-<version>.exe` and
   `dist/latest.yml`
4. creates the GitHub release for that tag as a **draft**, and attaches those files
5. pushes the commit and the `v<version>` tag to the checked-out branch (`main`)
6. the tag starts `.github/workflows/release.yml`, which builds the Mac app on a Mac
   and attaches `Omnicast-<version>-mac-x64.dmg` and `latest-mac.yml`
7. when both platforms are attached the release publishes itself, the older
   releases' installers are removed, and the manifests served at the address in the
   app are read back

A Mac builds the Mac app because electron-builder refuses to build macOS anywhere
else (`Build for macOS is supported only on macOS`), and a Mac app packed with the
Windows copies of sharp, canvas and ffmpeg would be broken on the machine it is for.

A release is a **draft** while anything is missing, and `/releases/latest` never
serves a draft, so no installed copy is ever offered half a release.

```bash
npm run release -- --minor         # 1.3.2 -> 1.4.0
npm run release -- --major
npm run release -- --current       # publish the version already in package.json
npm run release -- --check         # also run the full conversion matrix first
npm run release -- --dry-run       # build and verify, publish nothing; prints every file
npm run release -- --wait          # after pushing, wait for the Mac build, then publish
npm run release -- --finish        # publish the draft now that both platforms are on it
npm run release -- --skip-checks   # build and publish without the checks
```

It needs a clean tree on the branch you are releasing (for example `main`) and the GitHub credential this machine already
uses for `git push`. The token is read from that credential store, never printed
and never written to a file; inside Actions the workflow uses its own
`GITHUB_TOKEN`. Release notes come from the commits since the last tag, or from
`--notes-file=notes.md`.

If the Actions run did not start — Actions switched off, or a job failed — the
release stays a draft and serves nothing. Run the workflow by hand (Actions →
Release → Run workflow, give it the tag), or build the Mac files yourself and attach
them:

```bash
npm run release:assets -- --tag=v1.3.2 --dir=dist-mac
```

That one script uploads a folder, writes the single `latest-mac.yml`
electron-updater reads for the x64 disk image, refuses to publish while a file is
missing, and deletes the previous releases' installers. On a Mac,
`npm run check:mac-artifacts` opens the disk image and checks the app inside it: the
executable, the bundle version and identity, the unpacked darwin-x64 sharp
binaries, the ad-hoc code signature, that the old `Install Omnicast.command`,
`README.txt` and `READ ME.txt` helpers are not shipped, and each file against the
sha512 its manifest claims.

An installer that only exists in `dist/` is invisible to every installed copy, so
publishing means a release. `dist/` is scratch space and is git-ignored.

The update channel can be pointed somewhere else without rebuilding, which is how
the test suite exercises it:

```bash
OMNICAST_UPDATE_FEED=http://127.0.0.1:8973/ npm start
```

That test-only escape hatch wins over the build's own address; an HTTP override is
accepted only for loopback, so a real staging feed must be an HTTPS URL. There is
no in-app setting, field or button to change the feed: the ordinary way to move it
is `build.publish` in `package.json` (and the `app-update.yml` electron-builder
writes into the build).

### Verifying it

```bash
npx electron scripts/update-check.js
```

This serves a fake release from a local HTTP loopback server, boots the real app
with a profile of its own, and drives the whole feature through the app's own
controls: it checks that the updater works with the source built into the build,
that there is no field, button or bridge to change the source, and that no window
text names the source, repository or account. The test-only `OMNICAST_UPDATE_FEED`
variable points the harness at the local release, the notes render, the download is
fetched and checksum-verified on disk, the button becomes *Restart and install*, a
running conversion blocks the restart, and the hand-off to the installer carries
`isSilent=true, isForceRunAfter=true` — the arguments that make it install quietly
and come back up on the new version. The stub installer means the real app is never
replaced.

```bash
npm run check:packaged
```

The suite above runs from source, which cannot answer whether the *shipped*
binary behaves the same way. This one first checks that the package really
contains the source as edited — an installer built before the fix passes every
other check in this file — and then launches the packaged app twice, each time in
a profile of its own: once with only the source compiled into the build, where the
test server must see no traffic at all (the app's own address is a release folder
on the web, not this server), and once pointed at the local test server with the
test-only `OMNICAST_UPDATE_FEED` override, where the server must see the manifest
request. Nothing is downloaded until the user asks.

```bash
npm run check:update-read
```

This is the only check that uses the real address. It runs the *shipped* app's
`--check-update` using only the feed compiled into the build, so the app reads
`https://github.com/Exoric1/Omnicast/releases/latest/download/latest.yml` and
reports `current` when the published release is the version it is running. It then
uses the test-only `OMNICAST_UPDATE_FEED` loopback override to point the app at a
local feed that offers a higher version, and checks that the version is offered and
that nothing is downloaded. Run it after a release: it fails until that release's
manifest is live.

### Rolling back a bad release

Tags and release assets are immutable once users have them: never move a tag or
overwrite the files of a release people already installed. Installed copies compare
versions and only update upward, so rolling back means publishing a **new higher
patch version built from good code**, with matching installers and update manifests.

1. Pick the last good tag (for example `v1.4.0`) and note the release commit to undo
   (`git log --oneline --decorate`). If the bad release is still a draft or was never
   published, delete the draft instead — no installed copy has seen it.
2. Starting from the good code, create a rollback version higher than the bad one
   (for example `1.4.2` after a bad `1.4.1`):

   ```bash
   git checkout -b rollback/v1.4.2 v1.4.0
   npm version 1.4.2 --no-git-tag-version   # must be higher than the bad version
   git commit -am "Prepare rollback release 1.4.2"
   npm run release -- --current             # builds, tags, publishes on GitHub
   ```

   On `main`, also revert the bad change (`git revert <bad-release-commit>`) so the
   next normal release includes the fix. `npm run release -- --current` rebuilds the
   Windows installer and `latest.yml`, pushes the new tag, creates the draft release
   and lets `.github/workflows/release.yml` build the Mac dmg and `latest-mac.yml`.
   The publish job only makes the release public when both platforms' installers and
   manifests are attached, then it checks that `/releases/latest/download/` serves the
   new version. Existing installs of the bad version are offered this higher version
   and move off it; older installs see the same new version.
3. If the bad release is public and you need the channel pointed at older code
   immediately, mark the bad GitHub Release as a **prerelease** (or draft) so
   `/releases/latest` falls back, then publish the rollback release from step 2. Do
   not rely on the older release still having its installers: publishing removes old
   releases' installers to save space, so the rollback release must carry freshly
   built `Omnicast-Setup-<version>.exe`, `latest.yml`, `Omnicast-<version>-mac-x64.dmg`
   and `latest-mac.yml` for the higher rollback version.
4. Check the result: `npm run check:update-read` reads the live latest manifests and
   must report the rollback version as current/served; `npm run check:mac-artifacts`
   on a Mac confirms the dmg matches its `latest-mac.yml` sha512 and size.

If only one platform is wrong, the same flow applies: fix the code, bump the patch
version, and publish a complete release for both platforms. A release stays a draft
(and serves nothing) until both are present.

---

## Development

```bash
npm install
npm start          # run the app
npm run dev        # run with devtools

npm test               # unit tests (node:test): formats, routing, conversion,
                       # settings, presets, validation, caching, feed policy, log
npm run check:app-smoke # boots main+window, opens a file list, converts, checks log timings
npm run check:regression # opening/saving, Inspect+safety, settings, updater, data controls
npm run check:window   # 880/1180/1600 widths, loading/empty states, slow-job progress
npm run icon           # regenerate build/icon.png, build/icon.ico and src/assets/tray.png
npm run check:icon     # icon sizes, tray icon and README preview image
npm run smoke          # 305 cases across every engine, plus the batch and CLI features
npm run matrix         # every target the planner offers, from every fixture
npm run matrix -- --source=clip.mp4 --target=mkv,webm --concurrency=4
npm run layout         # does the document still look like the document?
npx electron scripts/layout.js   # the same, with PDFs through Chromium
npm run check:electron # native modules + Chromium printing under Electron
npm run check:ui       # drives the real window end to end
npm run check:features # batches, presets, sim files, the tools, cancel, 200 files
npm run check:tools    # PDFs, pictures, bundles, documents-to-text, cancel
npm run check:1.4      # conversion targets, inspect scan, settings persistence
npm run check:update   # the in-app updater, against a local feed
npm run check:scale    # the window at 100%, 125% and 150% display scaling
npm run check          # smoke, electron, tools, ui, features and update
npm run check:packaged # packaged source matches + packaged update check
npm run check:update-read # the shipped app against the published release

npm run preview:ui     # design harness: real UI in a browser, stubbed file IO
npm run dist           # build dist/Omnicast-Setup-<version>.exe and latest.yml (Windows)
npm run dist:mac       # build the macOS x64 dmg and latest-mac.yml (macOS only)
npm run dist:mac:x64   # the same, for an Intel Mac
npm run check:mac-artifacts  # is the app inside the disk image real, with sharp unpacked? (macOS only)
npm run release        # bump, check, build, publish the release and the tag
```

The new app checks (`check:app-smoke`, `check:regression`, `check:window`) each use a
private profile folder under `.smoke/`, so they do not read or change your real
Omnicast settings. The older `check:features` keeps using Electron's test profile
(`%APPDATA%\Electron` on Windows), as before.

### CI, builds and artifacts

`.github/workflows/ci.yml` runs on every push and pull request (and by hand):

- **Windows:** `npm ci --include=optional`, `npm run icon`, `npm test`,
  `check:1.4`, `check:tools`, `check:icon`, then `npm run dist`. It verifies that
  `dist/Omnicast-Setup-<version>.exe` and `dist/latest.yml` exist, agree on the
  version, and that the manifest sha512 matches the installer. It uploads them as
  workflow artifacts; it publishes nothing.
- **macOS (Intel x64 runner):** `npm ci --include=optional`, `npm test`, `check:1.4`,
  `check:tools`, `npm run dist:mac`, then `check:icon` and
  `check:mac-artifacts -- --arch=x64` (mounts the dmg, checks the app, sharp
  binaries, ad-hoc signature, absence of `README.txt`/`Install Omnicast.command`,
  and the manifest hashes). It uploads the dmg and `latest-mac-x64.yml` as artifacts.

`.github/workflows/release.yml` is unchanged in purpose: pushing a `v<version>` tag
(or running it by hand with a tag) builds both platforms and calls
`scripts/release-assets.js` to attach the Windows installer, Mac dmg, `latest.yml`
and `latest-mac.yml` to the GitHub Release. It publishes the release only when
every required file for both platforms is present. Secrets stay in GitHub's own
`GITHUB_TOKEN` for the release job; CI needs no repository secrets.

**Build requirements:** Node 22+ and npm; Windows for the `.exe`, macOS for the
`.dmg` (electron-builder cannot cross-build Mac without macOS). The Windows build
runs `npm run icon` first and packs `src/**/*` plus `package.json`, with the bundled
engines copied in through `build.extraResources` (`build/engines/<os>-<arch>` to
`resources/engines`); only the `en-US` Electron locale is bundled. The Mac build runs `prepare:mac:sharp` so the
dmg contains darwin-x64 sharp binaries. Build output goes to `dist/` (git-ignored).
`docs/preview.png` is a compressed screenshot of the real window (1164×741, 30 KB)
and is made from `.smoke/shots/scale-100.png` after `npm run check:scale`.

### What the tests cover

- **Unit (`npm test`):** format registry and platform availability, magic-byte
  detection (including a lying extension), conversion routing and chain rules,
  same-format re-encoding, reachable targets, plain and conflict-checked output
  paths, a real PNG → JPEG conversion, missing/unreadable inputs, batch refusal
  and retry rules, settings sanitise/save/load, presets, IPC validation, feed
  HTTPS policy, log redaction/rotation and stat-keyed inspection cache hits/misses.
- **App smoke (`check:app-smoke`):** boots the real main process and window with a
  private profile, opens a file list, observes the loading state, converts a file
  and confirms startup/conversion timing entries in the redacted local log.
- **Regression (`check:regression`):** locks file opening (including moved-file
  wording), saving a conversion, format info, Inspect and safety scanning, settings
  persistence and reset, update state and hidden source, local data clearing.
- **Window/progress (`check:window`):** three window sizes with no overflow or
  clipped rows, loading and empty-folder notices, and a slow AV1 conversion while
  counting animation frames and progress movements before cancelling cleanly.
- **New tools (`check:15`):** offline OCR on a picture and an image-only PDF
  (also through the queue), watch-folder preset conversion with start/stop and
  log, subtitle burning verified on a real video frame, music tags on MP3, M4A,
  FLAC and OGG with an audio-stream hash proving no re-encode, and background
  removal plus upscaling on real pictures.
- **Existing suites:** `npm run smoke` (305 conversions and CLI cases), matrix,
  layout, tools, UI, features, 1.4, update and scale checks.

**Dependency audit:** `npm audit fix --no-fund` was applied during the cleanup;
remaining transitive advisories need semver-major/breaking `--force` downgrades and
are left alone rather than forcing broken trees. No production secret or token is
stored in the repository or renderer bundle; update credentials live only in the
local OS credential store/GitHub Actions token.

The smoke suite checks the conversions we thought of; `npm run matrix` checks the
ones we did not. It asks the planner what each fixture can become and then
converts it to **every** one of those targets, verifying the result is a real,
non-empty file whose bytes are the format that was asked for (and that a media
file really contains the kind of stream it promised). It writes
`.smoke/matrix.json` with a pass/fail line per pair, and exits non-zero if
anything failed.

One target needs a caveat: **subtitle extraction** is offered for every movie,
because whether a subtitle track is inside it is a property of the file rather
than of the format. A fixture that carries no text track is listed as `SKIP`
with the reason, not counted as a failure — the same movie with a track is
converted and checked.

Those two suites answer "did a file come out?". `npm run layout` answers the
harder question — does it still *look* like the source? A layout fixture with a
heading, bold and italic runs, three bullets, two numbered items, a quotation, a
table and a rule is converted to every document target, and each result is read
back out of its container (or out of the ZIP, or back through the PDF text
extractor) and compared with what the source actually had. A target is judged
only against the structure its source carried, so structure can be lost but
never invented; a heading that became a paragraph, a table that became a row of
pipes, or five list items that became one blob each fail the check.

The smoke suite builds its own fixtures, including structurally real Kindle books
(Palm database, MOBI header, EXTH metadata, PalmDOC and HUFF/CDIC text records)
and a scene-release subtitle. It also uses a genuine, full-length AZW3 book if one
is sitting at `.smoke/kindle/pride.azw3` — Project Gutenberg's Kindle download of
*Pride and Prejudice* will do; without it, that one case is skipped and says so.

### Diagnostics

The app can verify its own installation — every check loads a real component or
performs a real conversion, because the failures worth catching (a native module
built for the wrong runtime, a binary left inside the asar archive) are invisible
to a version check.

- **In the app:** Settings → **Run diagnostics**
- **From a shell:** `Omnicast.exe --doctor` prints a report and exits non-zero on failure.
  `--doctor-out=<path>` writes the JSON report somewhere specific.

One of the checks covers the update channel, because a packaged build that shipped
without its `app-update.yml` — or with no source compiled in — looks perfectly
healthy while being quietly unable to update itself. That is exactly the kind of
failure a version check cannot see.

Having *no* source is a **warning**, not a failure, and the report never prints the
address: it says whether a source exists, not what it is. A source that *is* set but
unusable, or an `app-update.yml` missing from the package, is a hard failure.

---

## Notes on packaging

- Native code (`sharp`, `@napi-rs/canvas`) is N-API based, so it runs under
  Electron without a rebuild — verified by the diagnostics check.
- `ffmpeg.exe`, `ffprobe.exe` and `pdfjs-dist` are unpacked out of `app.asar`
  (executables cannot run from inside an archive, and the ESM loader cannot read
  one). `bins.js` and `pdf.js` rewrite the paths accordingly. The offline OCR
  engine (`tesseract.js`, `tesseract.js-core`, its small runtime modules and the
  bundled `@tesseract.js-data/eng` language data) is unpacked for the same reason:
  the OCR worker thread runs from `app.asar.unpacked`.
- The Windows installer is about 273 MB and the Mac disk image about 319 MB. Most
  of that is the bundled engines folder (about 182 MB on Windows: FFmpeg, ffprobe,
  qpdf, pdfcpu, Typst, ExifTool, libheif and the rest), packed into
  `resources/engines` outside the asar archive so each program can be run.
- **macOS builds are ad-hoc signed**, not signed with an Apple Developer ID or
  notarized. Ad-hoc signing (`scripts/after-pack.js`) avoids the "damaged" report,
  but the first browser download still needs right-click Open, and macOS will not
  let an ad-hoc signed app replace itself. For in-app updates, the app clears the
  download quarantine flag from the new `.dmg` before opening it, and the user drags
  the new app to Applications. Add an Apple Developer ID to make a silent update
  possible; nothing else in the code needs to change.
- Each Mac architecture is packed on a machine of that architecture. The native
  modules (`sharp`, `@napi-rs/canvas`) and the bundled `ffmpeg` are single
  architecture, so an Intel build made on an Apple silicon Mac would be broken on
  the machine it is for. That is why the workflow uses one Mac per architecture.
- Updates are not code-signed, so electron-updater verifies the SHA-512 of what
  it downloads but not an Authenticode publisher. That is because no
  `publisherName` is written into `app-update.yml`: with no publisher configured,
  electron-updater skips the signature check by itself, so nothing needs to be
  disabled for unsigned builds. Set `win.publisherName` (which also writes
  `publisherName` into `app-update.yml`) once there is a certificate, and the
  check turns on with it.
- The app is per-user (`perMachine: false`) and updates in place without a UAC
  prompt. An update never re-asks where to install: electron-updater passes no
  `/D=`, so NSIS reuses the directory chosen at first install.

## Licence

MIT. Bundles FFmpeg (LGPL/GPL, including Rubber Band), libvips, pdf.js, pdf-lib,
Potrace, Chromium, ExifTool, qpdf, pdfcpu, Typst, libheif, oxipng, resvg, libjxl,
Tesseract OCR, 7-Zip, docx, mammoth, exceljs, jszip and other libraries named in
`package.json`; see each project's terms.
