# Omnicast

Omnicast file converter - releases and auto-update feed

A desktop file converter for Windows and macOS. Drop in any mix of files, pick what
you want them to become, and convert. Everything runs locally — no uploads, no
accounts, no terminal.

**Installers:** [the latest release](https://github.com/Exoric1/Omnicast/releases/latest) — one release carries both platforms:

- **Windows 10 and 11 (64-bit):** `Omnicast-Setup-<version>.exe` — double-click, install, launch from the Start menu.
- **macOS:** `Omnicast-<version>-mac-arm64.dmg` for Apple silicon, or
  `Omnicast-<version>-mac-x64.dmg` for an Intel Mac. Open the disk image, drag
  Omnicast into Applications, then open it.

The macOS build is not signed, so the first launch needs one extra step: right-click
**Omnicast** in Applications and choose **Open**, then **Open** again — or allow it in
**System Settings → Privacy & Security → Open Anyway**. macOS blocks any unsigned app
on a double-click; this is the normal way to open one you trust.

Installed copies keep themselves current: the app checks for a new release when it
opens, offers it in a popup, downloads it, and restarts into it. See
[Updates](#updates).

---

## What it converts

93 formats across seven families. The real trick is that conversions can **chain**:
a `.docx` reaches `.pdf` by way of HTML, and a `.csv` reaches `.jpg` by way of a
typeset PDF page.

| Family | Formats |
| --- | --- |
| **Images** | png, jpg, webp, avif, gif, bmp, tiff, ico, svg, ppm, pgm, pbm, tga, **exr, hdr** |
| **Audio** | mp3, wav, flac, ogg, opus, aac, m4a, m4b, wma, aiff, amr, mp2, ac3, eac3, au, **wv, tta, caf, spx, dsf** |
| **Video** | mp4, webm, mkv, avi, mov, wmv, flv, m4v, ogv, ts, **m2ts**, mpg, 3gp, 3g2, vob, f4v, **divx**, **rm**, **asf**, **dv**, **mxf**, **wtv**, **y4m**, **m2v**, **h264**, **hevc**, **av1, vp9** |
| **Documents** | pdf, docx, odt, ods, epub, rtf, **mobi, azw, azw3**, **cbz** |
| **Data** | json, jsonl, csv, tsv, yaml, xml, toml, ini, properties, xlsx |
| **Map packs** | **mappack** |
| **Text** | txt, md, html, srt, vtt, **ass, sbv, lrc, smi** |

`.mts`, `.m2t`, `.rmvb`, `.ssa` and `.ndjson` are accepted as the same formats as
`.m2ts`, `.rm`, `.ass` and `.jsonl`.

### Formats that were checked and are deliberately **not** listed

A format is only listed if a bundled engine can really convert it, and that was
proven with a real file. These were tried and refused:

| Asked for | Why it is not here |
| --- | --- |
| **heic, heif** | The bundled image engine has no HEVC decoder (verified: libheif reports "Support for this compression format has not been built in"), and ffmpeg cannot open the container either. |
| **jxl** | Neither bundled engine has a JPEG XL codec. |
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
- **Quick actions.** Two more buttons appear when a video is queued: *Pull audio*
  sets it to MP3, and *Frames* sets it to a PNG sequence.

### Audio the encoders really have

WavPack (`.wv`), True Audio (`.tta`), Apple CAF (`.caf`) and Speex (`.spx`)
convert both ways. `.dsf` (DSD) is a **source only**: the bundled ffmpeg decodes
it, but it has no DSD encoder, so a DSD file is never offered as a target.

### Subtitles

`.srt`, `.vtt`, `.ass`/`.ssa`, `.sbv` (SubViewer), `.lrc` (lyrics) and `.smi`
(SAMI) all convert to each other and to text, Markdown, HTML and PDF. ASS is
parsed properly: the events table is read through its own `Format:` line, the
text field keeps its commas, `{\an8}`-style override blocks are dropped and
`\N` becomes a line break. Writing ASS produces a real style table.

A movie can hand over the subtitle track it is carrying: `film.mkv → film.srt`.
The track is copied out, not guessed. A picture track (PGS on a Blu-ray, DVD
subpictures) is refused by name, because turning it into text needs OCR.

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
    bins.js           locates bundled ffmpeg/ffprobe, asar-aware
    util.js           temp space, child processes, progress parsing
    engines/
      ffmpeg.js       audio, video, raster images
      image.js        sharp transcoding, ICO assembly, potrace tracing
      pdf.js          PDF compose, extract, rasterise
      office.js       Word, Excel, EPUB, RTF
      kindle.js       MOBI / AZW / AZW3 bodies, HUFF-CDIC and PalmDOC decoding
      archive.js      map packs: index a pack, unpack it, or bundle a file into one
      data.js         JSON/CSV/YAML/XML/TOML/INI <-> one normal form
      text.js         Markdown, HTML, plain text, subtitles
      index.js        the engine registry
  main/
    index.js          window, IPC, menu, lifecycle
    printer.js        HTML -> PDF via Chromium's real print engine
    update.js         in-app updates: check, download, install, relaunch
    doctor.js         diagnostics
    preload.js        the (deliberately small) bridge to the renderer
  renderer/
    index.html, styles.css, app.js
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

### Folders, presets and the watch folder

* **A folder as a job.** *Folder* in the title bar (or <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>F</kbd>,
or dropping a folder onto the window) walks it and queues every file inside.
* **Presets.** Four are built in — *Smallest video*, *Lossless audio*, *Web image*
  and *Podcast MP3* — and **Save** stores the format and options you have now under
  a name of your own. They are kept between launches in
  `%APPDATA%\Omnicast\settings.json`.
* **Watch folder.** Choose a folder and a preset, switch it on, and anything
  dropped in is converted — with a count of what has been handled, which survives
  a restart. A file is only picked up once it has stopped growing, and results are
  never converted again by the folder that produced them.

### Quality controls

The options panel now carries a trim (start and end, in seconds), a resize with a
fit choice — *fit inside*, *padded*, *fill and crop*, *stretch*, *cover* — an
audio bitrate from 64 to 320 kbit/s, and **Remove metadata**. Each one is passed
to the engine that does the work (ffmpeg for audio and video, libvips for
pictures), not merely stored: the smoke suite converts with each of them and reads
the result back to see the shorter clip, the 64-pixel width and the missing title.

Writing a file in the format it already has is now offered too, named
`MP4 (re-encode)` and so on, which is what a trim or a resize of a single movie
needs. It never writes over the source file.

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

Shortcuts: <kbd>Ctrl</kbd>+<kbd>O</kbd> add files, <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>F</kbd>
add a folder, <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>O</kbd> choose the output folder,
<kbd>Ctrl</kbd>+<kbd>Enter</kbd> convert, <kbd>Esc</kbd> cancel, <kbd>F1</kbd> the
shortcut sheet. The same list is in **Help → Keyboard Shortcuts**.

---

## Updates

An installed copy updates itself. When Omnicast opens it asks the update source
whether there is a newer release; if there is, a popup names the version, shows
the release notes and offers **Download update**. Nothing is downloaded until you
say so, and nothing is ever uploaded.

### Where updates come from

The app needs exactly one thing to update itself: the address of a folder of
files on the web. The release files — `latest.yml` and the installer — are served
as plain static files from it. Anything that can serve a folder over HTTPS will
do: a bucket, Pages, or a directory on any web host. No server-side API is
involved.

The address is a **setting, not a build detail**. It comes from `build.publish` in
`package.json`, is written into the build's `resources/app-update.yml`, and an
installed copy can be pointed somewhere else from inside the app (Help → **Update
Source…**). Changing it takes effect immediately and never needs a reinstall.

The address this project ships with is its own release folder:

```
https://github.com/Exoric1/Omnicast/releases/latest/download/
```

GitHub serves the files attached to the newest release there, which is exactly the
shape the updater wants: on Windows it reads `latest.yml`, on macOS `latest-mac.yml`,
compares the version, and downloads the file named in it. Nothing else has to be
hosted, and a build made from this repository updates itself with nothing to
configure - the address is written into the build, so there is no link to paste.

The app always shows the address in force: Help → **Update Source…** lists it, and
a check reports which source answered. The diagnostics still warn if a source is
missing or unusable — see [Diagnostics](#diagnostics).

Once the download finishes — and its checksum matches the one the feed published —
the button becomes **Restart and install**. Clicking it closes Omnicast, runs the
installer silently, and reopens the app on the new version. *Not now* leaves the
download in place: it installs on the next normal quit anyway, so the update is
never lost, just deferred. The top bar carries a small pill while an update is
offered or waiting, so a dismissed popup can always be found again.

Two things it will not do: it will not restart out from under a running
conversion (the button says so and refuses), and it will not report a failure you
never asked for — a background check that fails stays quiet, while a download you
started that fails says why.

### On macOS

The Mac app checks the same release folder, offers the same popup and shows the same
pill. It differs in the last step, for an honest reason: **macOS applies an
automatic update only to a signed app**, and these builds are not signed. Instead of
pretending a silent install will work, the **Download update** button fetches the new
`Omnicast-<version>-mac-<arch>.dmg` into your Downloads folder, and **Open the
installer** opens it. Drag Omnicast into Applications and choose Replace. That is the
whole update, and the running version is always in **Help → About Omnicast** and
beside the title.

Silent, restart-into-it updates on macOS need an Apple Developer ID. Sign the app,
notarize it, and give the build `CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_ID`,
`APPLE_APP_SPECIFIC_PASSWORD` and `APPLE_TEAM_ID`. `build.mac.identity` is `null`,
which is how an unsigned build is asked for; remove that one line when there is a
certificate. No certificate, key or password belongs in this repository.

Help → **Check for Updates…** runs the same check on demand and reports the
answer in a dialog, including when the app is running from source and so has no
feed at all.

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
5. pushes the commit and the `v<version>` tag to `main`
6. the tag starts `.github/workflows/release.yml`, which builds the Mac app on a Mac
   and attaches `Omnicast-<version>-mac-arm64.dmg`, `Omnicast-<version>-mac-x64.dmg`,
   the two zips and `latest-mac.yml`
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

It needs a clean tree on `main` and the GitHub credential this machine already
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

That one script uploads a folder, merges the two architectures' manifests into the
single `latest-mac.yml` electron-updater reads (it picks the zip whose name carries
the machine's architecture, so one manifest has to hold both), refuses to publish
while a file is missing, and deletes the previous releases' installers. On a Mac,
`npm run check:mac-artifacts` opens the disk image and checks the app inside it: the
executable, the bundle version and identity, the zip's copy of the app, and each
file against the sha512 its manifest claims.

An installer that only exists in `dist/` is invisible to every installed copy, so
publishing means a release. `dist/` is scratch space and is git-ignored.

The update channel can be pointed somewhere else without rebuilding, which is how
the test suite exercises it:

```bash
OMNICAST_UPDATE_FEED=http://127.0.0.1:8973/ npm start
```

That escape hatch wins over both the saved setting and the build's own address,
which is what makes a staging feed reachable without touching anything else.
The ordinary way to move a feed is the in-app setting, not this.

### Verifying it

```bash
npx electron scripts/update-check.js
```

This serves a fake release from a local HTTP server, boots the real app with a
profile of its own, and drives the whole feature through the app's own controls:
the address built into the code is checked first, it is then typed into the app's
own field and saved, the local release is found from that setting, the notes
render, the download is fetched and checksum-verified on disk, the button becomes
*Restart and install*, a running conversion blocks the restart, and the hand-off to
the installer carries `isSilent=true, isForceRunAfter=true` — the arguments that
make it install quietly and come back up on the new version. The stub installer
means the real app is never replaced.

```bash
npm run check:packaged
```

The suite above runs from source, which cannot answer whether the *shipped*
binary behaves the same way. This one first checks that the package really
contains the source as edited — an installer built before the fix passes every
other check in this file — and then launches the packaged app twice, each time in
a profile of its own: once with no source saved, where the test server must see no
traffic at all (the app's own address is a release folder on the web, not this
server), and once with the source set the way the app sets it, where the server
must see the manifest request. That request can only come from the saved setting, and nothing is
downloaded until the user asks.

```bash
npm run check:update-read
```

This is the only check that uses the real address. It runs the *shipped* app's
`--check-update` with nothing saved, so the app reads
`https://github.com/Exoric1/Omnicast/releases/latest/download/latest.yml` and
reports `current` when the published release is the version it is running. It then
points the app at a local feed that offers a higher version, and checks that the
version is offered and that nothing is downloaded. Run it after a release: it fails
until that release's manifest is live.

---

## Development

```bash
npm install
npm start          # run the app
npm run dev        # run with devtools

npm run smoke          # 235 cases across every engine, plus the batch and CLI features
npm run matrix         # every target the planner offers, from every fixture
npm run matrix -- --source=clip.mp4 --target=mkv,webm --concurrency=4
npm run layout         # does the document still look like the document?
npx electron scripts/layout.js   # the same, with PDFs through Chromium
npm run check:electron # native modules + Chromium printing under Electron
npm run check:ui       # drives the real window end to end
npm run check:features # batches, presets, watch folder, cancel, 200 files
npm run check:update   # the in-app updater, against a local feed
npm run check:scale    # the window at 100%, 125% and 150% display scaling
npm run check          # smoke, electron, ui, features and update
npm run check:update-read # the shipped app against the published release

npm run preview:ui     # design harness: real UI in a browser, stubbed file IO
npm run dist           # build dist/Omnicast-Setup-<version>.exe (Windows)
npm run dist:mac       # build the macOS dmg and zip for this machine (macOS only)
npm run dist:mac:x64   # the same, for an Intel Mac
npm run dist:mac:arm64 # the same, for Apple silicon
npm run check:mac-artifacts  # is the app inside the disk image real? (macOS only)
npm run release        # bump, check, build, publish the release and the tag
```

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

- **In the app:** Help → **Run Diagnostics…**
- **From a shell:** `Omnicast.exe --doctor` prints a report and exits non-zero on failure.
  `--doctor-out=<path>` writes the JSON report somewhere specific.

One of the checks covers the update channel, because a packaged build that shipped
without its `app-update.yml` — or with no update source at all — looks perfectly
healthy while being quietly unable to update itself. That is exactly the kind of
failure a version check cannot see, so the diagnostics surface it rather than
reporting a feed that is not one.

Having *no* source is a **warning**, not a failure: nothing is broken, because the
source is a setting inside the app, so an install can be pointed at a release
folder at any time without a rebuild. A build with a source reads `PASS` and names
the address in force along with where it came from — the address built into the
app, the address set in the app, the environment, or the build. A source that *is*
set but unusable, or an `app-update.yml` missing from the package, is a hard
failure.

---

## Notes on packaging

- Native code (`sharp`, `@napi-rs/canvas`) is N-API based, so it runs under
  Electron without a rebuild — verified by the diagnostics check.
- `ffmpeg.exe`, `ffprobe.exe` and `pdfjs-dist` are unpacked out of `app.asar`
  (executables cannot run from inside an archive, and the ESM loader cannot read
  one). `bins.js` and `pdf.js` rewrite the paths accordingly.
- The installer is ~175 MB, dominated by the bundled FFmpeg binaries
  (80 MB ffmpeg + 61 MB ffprobe). `ffprobe` is only used for durations and stream
  detection; dropping it in favour of parsing `ffmpeg -i` output would cut roughly
  a third of the download.
- **macOS builds are unsigned**, so they run but cannot be updated silently: macOS
  will not let an unsigned app replace itself. The app downloads the new disk image
  and the user drags it into Applications. Add an Apple Developer ID to make a
  silent update possible; nothing else in the code needs to change.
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

MIT. Bundles FFmpeg (LGPL/GPL), libvips, pdf.js, Potrace and Chromium; see each
project's terms.
