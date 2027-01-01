'use strict';

const fsp = require('fs/promises');
const path = require('path');
const { ffmpegPath, ffprobePath } = require('../bins');
const { runProcess, parseTimestamp, tempFile, exists, ensureDir } = require('../util');
const F = require('../formats');

/**
 * ffmpeg: the workhorse for audio, video and raster images.
 *
 * One engine covers a large share of the graph. Beyond the encoder choices, the
 * interesting parts are the things that make real movie files work:
 *
 *  - Blu-ray remuxes carry several audio tracks, bitmap subtitle tracks
 *    (PGS), attachments and sometimes cover art. Letting ffmpeg pick streams
 *    itself is a coin toss, so every command maps `0:v:0` and `0:a:0`
 *    explicitly and decides per container what to do with subtitles.
 *  - A UHD/HDR source is 10-bit BT.2020 with a PQ transfer curve. Writing that
 *    straight into an 8-bit H.264 file (which is all a phone or TV will accept)
 *    yields grey, washed-out pictures, so HDR is tone-mapped down to BT.709.
 *  - Anything hand-picked like this can still fail on an unusual file, so the
 *    command is retried in simpler forms before giving up.
 */

// container -> encoder pair + quirks. `noCodecs` means the extra args already
// choose everything (ffmpeg's `-target` presets). `fmt` is passed as `-f` when
// the extension is not enough to select the muxer.
const VIDEO_TARGETS = {
  mp4: { v: 'libx264', a: 'aac', extra: ['-movflags', '+faststart', '-pix_fmt', 'yuv420p'] },
  m4v: { v: 'libx264', a: 'aac', extra: ['-pix_fmt', 'yuv420p'] },
  mov: { v: 'libx264', a: 'aac', extra: ['-pix_fmt', 'yuv420p'] },
  mkv: { v: 'libx264', a: 'aac', extra: ['-pix_fmt', 'yuv420p'] },
  webm: { v: 'libvpx-vp9', a: 'libopus', extra: ['-b:v', '0', '-crf', '32', '-pix_fmt', 'yuv420p'] },
  avi: { v: 'mpeg4', a: 'libmp3lame', extra: ['-q:v', '5'] },
  wmv: { v: 'wmv2', a: 'wmav2', extra: ['-q:v', '5'] },
  // FLV only carries 44.1/22.05/11.025 kHz audio, whatever the source was.
  flv: { v: 'flv1', a: 'libmp3lame', extra: ['-q:v', '5', '-ar', '44100'] },
  ogv: { v: 'libvpx', a: 'libvorbis', extra: ['-b:v', '1M', '-pix_fmt', 'yuv420p'] },
  ts: { v: 'libx264', a: 'aac', extra: ['-pix_fmt', 'yuv420p'] },
  mpg: { v: 'mpeg2video', a: 'mp2', extra: ['-q:v', '5'] },
  '3gp': { v: 'libx264', a: 'aac', extra: ['-pix_fmt', 'yuv420p', '-s', '640x480'] },
  '3g2': { v: 'libx264', a: 'aac', extra: ['-pix_fmt', 'yuv420p', '-s', '640x480'] },
  vob: { v: 'mpeg2video', a: 'mp2', extra: ['-q:v', '5'] },
  f4v: { v: 'libx264', a: 'aac', extra: ['-pix_fmt', 'yuv420p', '-movflags', '+faststart'] },

  // --- disc and legacy movie containers ------------------------------------
  // Same transport stream as .ts, plus the 4-byte timestamp prefix a Blu-ray
  // player expects.
  m2ts: { v: 'libx264', a: 'aac', extra: ['-pix_fmt', 'yuv420p', '-mpegts_m2ts_mode', '1'] },
  divx: { v: 'mpeg4', a: 'libmp3lame', extra: ['-q:v', '5', '-vtag', 'DIVX'], fmt: 'avi' },
  rm: { v: 'rv20', a: 'ac3', extra: [], fmt: 'rm' },
  asf: { v: 'wmv2', a: 'wmav2', extra: ['-q:v', '5'], fmt: 'asf' },
  // DV is a fixed-format tape codec; the preset sets size, rate, pixel format
  // and PCM audio in one go.
  dv: { a: 'pcm_s16le', noCodecs: true, extra: ['-target', 'pal-dv'], fmt: 'dv' },
  // MXF only implements 48 kHz audio, whatever the source's sample rate was.
  mxf: { v: 'mpeg2video', a: 'pcm_s16le', extra: ['-q:v', '5', '-strict', 'unofficial', '-ar', '48000'] },
  wtv: { v: 'mpeg2video', a: 'ac3', extra: ['-q:v', '5'] },

  // --- video-only streams (no audio track to map) ---------------------------
  y4m: { v: 'rawvideo', a: null, extra: ['-pix_fmt', 'yuv420p'], fmt: 'yuv4mpegpipe' },
  m2v: { v: 'mpeg2video', a: null, extra: ['-q:v', '5'], fmt: 'mpeg2video' },
  h264: { v: 'libx264', a: null, extra: ['-pix_fmt', 'yuv420p'], fmt: 'h264' },
  hevc: { v: 'libx265', a: null, extra: ['-pix_fmt', 'yuv420p'], fmt: 'hevc' },

  // --- next-generation codecs, in an IVF container --------------------------
  // IVF holds one video stream and nothing else, which is exactly what a
  // "give me AV1" or "give me VP9" request means. WebM still covers VP9 for
  // anything that has to play in a browser.
  av1: { v: 'libaom-av1', a: null, extra: ['-b:v', '0', '-crf', '34', '-cpu-used', '8', '-row-mt', '1', '-pix_fmt', 'yuv420p'], fmt: 'ivf' },
  vp9: { v: 'libvpx-vp9', a: null, extra: ['-b:v', '0', '-crf', '34', '-pix_fmt', 'yuv420p'], fmt: 'ivf' },

  // --- more containers and raw streams the bundled ffmpeg supports ---------
  nut: { v: 'libx264', a: 'aac', extra: ['-pix_fmt', 'yuv420p'], fmt: 'nut' },
  swf: { v: 'flv1', a: 'libmp3lame', extra: ['-q:v', '5', '-ar', '44100'], fmt: 'swf' },
  // Raw Motion JPEG is one video stream with no room for sound.
  mjpeg: { v: 'mjpeg', a: null, extra: ['-q:v', '3'], fmt: 'mjpeg' },
  // Id RoQ's audio codec only takes 22.05 kHz.
  roq: { v: 'roqvideo', a: 'roq_dpcm', extra: ['-ar', '22050'], fmt: 'roq' },
  // GXF is a broadcast exchange format: PAL/NTSC size and mono 48 kHz PCM.
  gxf: { v: 'mpeg2video', a: 'pcm_s16le', extra: ['-q:v', '5', '-s', '720x576', '-ac', '1', '-ar', '48000'], fmt: 'gxf' },
  // DNxHR's low-bandwidth profile accepts any frame size, unlike fixed DNxHD.
  dnxhd: { v: 'dnxhd', a: null, extra: ['-profile:v', 'dnxhr_lb', '-pix_fmt', 'yuv422p'], fmt: 'dnxhd' },
  h261: { v: 'h261', a: null, extra: ['-s', '352x288'], fmt: 'h261' },
  h263: { v: 'h263', a: null, extra: ['-s', '352x288'], fmt: 'h263' },
  m1v: { v: 'mpeg1video', a: null, extra: ['-r', '25', '-q:v', '5'], fmt: 'mpeg1video' },
};

const AUDIO_TARGETS = {
  mp3: { a: 'libmp3lame', extra: ['-q:a', '2'] },
  wav: { a: 'pcm_s16le' },
  flac: { a: 'flac', extra: ['-compression_level', '5'] },
  ogg: { a: 'libvorbis', extra: ['-q:a', '5'] },
  opus: { a: 'libopus', extra: ['-b:a', '128k'] },
  aac: { a: 'aac', extra: ['-b:a', '192k'] },
  m4a: { a: 'aac', extra: ['-b:a', '192k'] },
  wma: { a: 'wmav2', extra: ['-b:a', '192k'] },
  aiff: { a: 'pcm_s16be' },
  amr: { a: 'libopencore_amrnb', extra: ['-ar', '8000', '-ac', '1', '-b:a', '12.2k'] },
  // MP2's bitrate table depends on the sample rate, so the engine picks it.
  mp2: { a: 'mp2' },
  ac3: { a: 'ac3', extra: ['-b:a', '192k'] },
  eac3: { a: 'eac3', extra: ['-b:a', '192k'] },
  au: { a: 'pcm_s16be' },
  m4b: { a: 'aac', extra: ['-b:a', '128k', '-movflags', '+faststart'] },
  // Lossless and legacy formats the bundled encoder set really has. Speex is
  // fixed at 16 kHz mono in this build, so it is resampled to that.
  wv: { a: 'wavpack' },
  tta: { a: 'tta' },
  caf: { a: 'pcm_s16le' },
  spx: { a: 'libspeex', extra: ['-ar', '16000', '-ac', '1'] },
  // More audio containers and codecs the bundled ffmpeg writes and reads.
  mka: { a: 'libvorbis', extra: ['-q:a', '5'], fmt: 'matroska' },
  w64: { a: 'pcm_s16le', fmt: 'w64' },
  voc: { a: 'pcm_s16le', fmt: 'voc' },
  // DCA (DTS) is marked experimental in this ffmpeg build.
  dts: { a: 'dca', extra: ['-strict', '-2', '-b:a', '768k'], fmt: 'dts' },
  sbc: { a: 'sbc', fmt: 'sbc' },
  sox: { a: 'pcm_s32le', fmt: 'sox' },
  mmf: { a: 'adpcm_yamaha', fmt: 'mmf' },
  ircam: { a: 'pcm_s16le', fmt: 'ircam' },
  // Dolby TrueHD is also marked experimental in this build.
  thd: { a: 'truehd', extra: ['-strict', '-2'], fmt: 'truehd' },
};

const IMAGE_TARGETS = {
  png: ['-frames:v', '1'],
  jpg: ['-frames:v', '1', '-q:v', '2'],
  webp: ['-frames:v', '1', '-q:v', '85'],
  bmp: ['-frames:v', '1'],
  tiff: ['-frames:v', '1'],
  tga: ['-frames:v', '1'],
  ppm: ['-frames:v', '1'],
  pgm: ['-frames:v', '1'],
  pbm: ['-frames:v', '1'],
  avif: ['-frames:v', '1', '-c:v', 'libaom-av1', '-crf', '30'],
  gif: ['-frames:v', '1'],
  // High dynamic range formats. They keep their float precision, so no
  // yuv420p conversion here.
  exr: ['-frames:v', '1'],
  hdr: ['-frames:v', '1'],
  // The extra raster formats. The encoder is named explicitly so the output is
  // the format that was asked for whichever path the file took to get here.
  jp2: ['-frames:v', '1', '-c:v', 'jpeg2000'],
  pcx: ['-frames:v', '1', '-c:v', 'pcx'],
  qoi: ['-frames:v', '1', '-c:v', 'qoi'],
  sgi: ['-frames:v', '1', '-c:v', 'sgi'],
  ras: ['-frames:v', '1', '-c:v', 'sunrast'],
  xbm: ['-frames:v', '1', '-c:v', 'xbm'],
  xwd: ['-frames:v', '1', '-c:v', 'xwd'],
  dpx: ['-frames:v', '1', '-c:v', 'dpx'],
  jls: ['-frames:v', '1', '-c:v', 'jpegls'],
  pfm: ['-frames:v', '1', '-c:v', 'pfm'],
  wbmp: ['-frames:v', '1', '-c:v', 'wbmp'],
  fits: ['-frames:v', '1', '-c:v', 'fits'],
};

// Speech codecs that refuse more than two channels. Anything multichannel has
// to be folded down before these encoders see it.
const STEREO_ONLY_AUDIO = new Set(['libmp3lame', 'wmav2', 'mp2', 'mp2fixed', 'libopencore_amrnb', 'libopus', 'libspeex']);
// Lossless encoders that must not be handed a bitrate target.
const LOSSLESS_AUDIO = new Set(['flac', 'wavpack', 'tta', 'alac']);
// Codecs whose bitrate comes from the codec itself (or has no bitrate option):
// asking for one is an outright failure, so no bitrate is injected.
const FIXED_RATE_AUDIO = new Set(['sbc', 'adpcm_yamaha', 'roq_dpcm']);

// Subtitle codecs that carry text (MP4's mov_text can hold these) and the ones
// that are bitmaps (PGS on Blu-ray, DVD and broadcast subs), which can only be
// copied into a container that understands them.
const TEXT_SUB_CODECS = new Set([
  'subrip', 'srt', 'ass', 'ssa', 'mov_text', 'webvtt', 'text', 'sami', 'microdvd',
  'mpl2', 'subviewer', 'subviewer1', 'jacosub', 'vplayer', 'stl', 'realtext', 'ttml', 'eia_608',
]);
const MPEGTS_SUB_CODECS = new Set(['dvb_subtitle', 'hdmv_pgs_subtitle']);

/** ffprobe metadata, best effort. */
async function probe(input) {
  const bin = ffprobePath();
  if (!bin || !exists(bin)) return null;
  try {
    const { stdout } = await runProcess(bin, [
      '-v', 'error',
      '-show_entries',
      'format=duration:stream=index,codec_type,codec_name,width,height,channels,channel_layout,sample_rate,pix_fmt,color_primaries,color_transfer,color_space',
      '-of', 'json',
      input,
    ]);
    const data = JSON.parse(stdout);
    const streams = data?.streams || [];
    const v = streams.find((s) => s.codec_type === 'video');
    const a = streams.find((s) => s.codec_type === 'audio');
    const subtitles = streams
      .filter((s) => s.codec_type === 'subtitle')
      .map((s, typeIndex) => ({ typeIndex, codec: s.codec_name }));
    const transfer = v?.color_transfer && v.color_transfer !== 'unknown' ? v.color_transfer : null;
    return {
      duration: Number(data?.format?.duration) || 0,
      hasVideo: Boolean(v),
      hasAudio: Boolean(a),
      width: v?.width,
      height: v?.height,
      pixFmt: v?.pix_fmt || null,
      channels: a?.channels || 0,
      sampleRate: Number(a?.sample_rate) || 0,
      // Raw transport streams frequently carry an audio track whose channel
      // layout is not signalled; ffprobe then reports the useless generic form
      // ("6 channels"), which strict encoders like aac reject.
      layoutKnown: Boolean(a?.channel_layout) && !/channels/i.test(String(a.channel_layout)),
      hdr: transfer === 'smpte2084' || transfer === 'arib-std-b67',
      color: {
        primaries: v?.color_primaries && v.color_primaries !== 'unknown' ? v.color_primaries : null,
        transfer,
        matrix: v?.color_space && v.color_space !== 'unknown' ? v.color_space : null,
      },
      subtitles,
    };
  } catch {
    return null;
  }
}

/**
 * A zscale/tonemap chain that brings PQ (or HLG) BT.2020 down to 8-bit BT.709.
 * The input properties are named explicitly because plenty of remuxes tag the
 * transfer curve but leave the primaries unset, and zscale then has no path to
 * work with.
 */
function toneMapFilter(meta) {
  if (!meta?.hdr) return null;
  const primaries = meta.color?.primaries || 'bt2020';
  const matrix = meta.color?.matrix || 'bt2020nc';
  return [
    `zscale=matrixin=${matrix}:transferin=${meta.color.transfer}:primariesin=${primaries}:t=linear:npl=100`,
    'format=gbrpf32le',
    'zscale=p=bt709',
    'tonemap=hable:desat=0',
    'zscale=t=bt709:m=bt709:r=tv',
    'format=yuv420p',
  ].join(',');
}

/**
 * What to do with subtitle tracks for a given target container.
 * Text subtitles survive into MP4/MOV (as mov_text); bitmap subtitles are kept
 * only where the container can store them as-is; everything else is dropped so
 * that one un-muxable track cannot fail the whole conversion.
 */
function subtitlePlan(meta, outFmt) {
  const subs = meta?.subtitles || [];
  if (!subs.length) return { args: ['-sn'] };

  const keepOnly = (allowed, codec) => {
    const keep = subs.filter((s) => allowed.has(s.codec));
    if (!keep.length) return { args: ['-sn'] };
    const args = [];
    for (const s of keep) args.push('-map', `0:s:${s.typeIndex}`);
    args.push('-c:s', codec);
    return { args };
  };

  if (outFmt === 'mkv') {
    // Matroska keeps bitmap subtitles (PGS, DVD) verbatim but has no mov_text
    // mapping, so text tracks are re-encoded to SubRip instead of copied.
    const ordered = [
      ...subs.filter((s) => TEXT_SUB_CODECS.has(s.codec)),
      ...subs.filter((s) => !TEXT_SUB_CODECS.has(s.codec)),
    ];
    const args = [];
    for (const s of ordered) args.push('-map', `0:s:${s.typeIndex}`);
    ordered.forEach((s, i) => {
      args.push(`-c:s:${i}`, TEXT_SUB_CODECS.has(s.codec) ? 'srt' : 'copy');
    });
    return { args };
  }
  if (['mp4', 'm4v', 'mov', 'f4v', '3gp', '3g2', 'divx'].includes(outFmt)) {
    return keepOnly(TEXT_SUB_CODECS, 'mov_text');
  }
  if (outFmt === 'ts' || outFmt === 'm2ts') {
    return keepOnly(MPEGTS_SUB_CODECS, 'copy');
  }
  return { args: ['-sn'] };
}

/** Encoder tuning that follows the UI's "video quality" choice. */
function qualityArgs(v, opts) {
  const quality = opts?.videoQuality || 'fast';
  if (v === 'libx264' || v === 'libx265') {
    const preset = quality === 'best' ? 'slow' : quality === 'balanced' ? 'medium' : 'veryfast';
    const crf = quality === 'best' ? 20 : quality === 'balanced' ? 22 : 23;
    return ['-preset', preset, '-crf', String(crf)];
  }
  // VP8 and VP9 spend their time in the rate-distortion search; `cpu-used`
  // moves the speed/quality trade-off, which for a five-second clip out of a
  // picture is the difference between a moment and a minute and a half.
  if (v === 'libvpx' || v === 'libvpx-vp9') {
    const cpu = quality === 'best' ? 2 : quality === 'balanced' ? 4 : 5;
    return ['-cpu-used', String(cpu), '-row-mt', '1'];
  }
  return [];
}

/**
 * Trim arguments for the start and end of a clip, in seconds.
 *
 * Seek before the input when possible: ffmpeg then jumps instead of decoding
 * from the beginning, which matters on a two-hour movie. With re-encoding the
 * seek is still frame-accurate, so the result starts where it was asked to.
 */
function trimArgs(opts) {
  const start = Number(opts?.trimStart);
  const end = Number(opts?.trimEnd);
  const args = [];
  const hasStart = Number.isFinite(start) && start > 0;
  const hasEnd = Number.isFinite(end) && end > 0;
  if (hasStart) args.push('-ss', String(start));
  if (hasEnd) {
    if (hasStart) args.push('-t', String(Math.max(0.05, end - start)));
    else args.push('-to', String(end));
  }
  return args;
}

/** True when the user asked for any trimming at all. */
function hasTrim(opts) {
  const start = Number(opts?.trimStart);
  const end = Number(opts?.trimEnd);
  return (Number.isFinite(start) && start > 0) || (Number.isFinite(end) && end > 0);
}

/**
 * A scale filter for the requested size and fit.
 *
 * The four fits mean what they mean in every other tool: `inside` shrinks to
 * fit and keeps the shape, `cover` fills the box and crops the overflow,
 * `stretch` distorts to the exact box, `outside` grows to cover without crop.
 * `-2` (height only / width only) keeps the other side on an even number, which
 * every encoder here needs.
 */
function resizeFilter(opts) {
  const w = Number(opts?.maxWidth) || 0;
  const h = Number(opts?.maxHeight) || 0;
  if (w <= 0 && h <= 0) return null;
  const fit = opts?.resizeFit || 'inside';
  const both = w > 0 && h > 0;
  const W = w > 0 ? String(Math.round(w)) : '-2';
  const H = h > 0 ? String(Math.round(h)) : '-2';

  // Cropping to a box needs a real box. With one side left blank the shape is
  // kept anyway, so there is nothing to crop and a plain scale is the answer.
  if (both && fit === 'cover') return `scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H}`;
  if (both && fit === 'stretch') return `scale=${W}:${H}`;
  if (both && fit === 'outside') return `scale=${W}:${H}:force_original_aspect_ratio=increase`;
  // `inside` (and `contain`, its sharp name): never enlarge a small picture.
  if (!both) return `scale=${W}:${H}`;
  return `scale=${W}:${H}:force_original_aspect_ratio=decrease`;
}

/** Join the filters this conversion needs into one `-vf` string. */
function combineFilters(...parts) {
  const list = parts.filter(Boolean);
  return list.length ? list.join(',') : null;
}

/** Drop the container's metadata when the user asked for that. */
function metaArgs(opts) {
  return opts?.stripMetadata ? ['-map_metadata', '-1', '-map_chapters', '-1'] : [];
}

// Standard layouts by channel count, for sources that do not name one.
const LAYOUT_BY_CHANNELS = { 1: 'mono', 2: 'stereo', 3: '2.1', 4: 'quad', 5: '5.0', 6: '5.1', 7: '6.1', 8: '7.1' };

// The sample rates each output codec will accept. A DSD source decodes at 352
// kHz and a Speex one at 16 kHz, and an encoder given a rate outside its own
// table fails outright rather than resampling.
const RATE_RANGE = {
  aac: [8000, 96000],
  libmp3lame: [8000, 48000],
  mp2: [16000, 48000],
  wmav2: [8000, 48000],
  ac3: [32000, 48000],
  eac3: [32000, 48000],
  libvorbis: [8000, 48000],
  libopus: [8000, 48000],
  libspeex: [6000, 32000],
};

/** `-ar` arguments that bring the sample rate inside a codec's own range. */
function rateArgs(codec, sampleRate) {
  const range = RATE_RANGE[codec];
  if (!range || !sampleRate) return [];
  const [min, max] = range;
  if (sampleRate >= min && sampleRate <= max) return [];
  return ['-ar', String(sampleRate > max ? max : min)];
}

// The highest bitrate each lossy encoder will accept. Asking for more is not a
// bigger file, it is an outright failure, so the request is capped here.
const BITRATE_MAX = {
  aac: 512,
  libmp3lame: 320,
  libvorbis: 500,
  libopus: 512,
  wmav2: 192,
  mp2: 384,
  ac3: 640,
  eac3: 6144,
};

/**
 * The bitrate the user picked, in the form the chosen encoder accepts, or null
 * to let the engine choose.
 *
 * `auto` means "pick for me", and every codec with a fixed rate (Speex, AMR) or
 * a lossless one (FLAC, WAV, WavPack) ignores the request rather than producing
 * something that is not what it claims.
 */
function preferredBitrate(opts, codec, sampleRate) {
  const raw = String(opts?.audioBitrate || 'auto').toLowerCase();
  if (raw === 'auto' || !/^\d{1,4}k$/.test(raw)) return null;
  if (codec.startsWith('pcm_') || LOSSLESS_AUDIO.has(codec) || FIXED_RATE_AUDIO.has(codec)) return null;
  if (codec === 'libspeex' || codec === 'libopencore_amrnb') return null;

  let kbps = Number(raw.slice(0, -1));
  if (kbps < 8) kbps = 8;
  const max = BITRATE_MAX[codec];
  if (max && kbps > max) kbps = max;
  // MP2 at 16 kHz has its own table and accepts nothing above 64 kbit/s.
  if (codec === 'mp2' && sampleRate > 0 && sampleRate <= 16000 && kbps > 64) kbps = 64;
  return `${kbps}k`;
}

/**
 * Drop an encoder's built-in quality or bitrate flag when the user chose a
 * bitrate: leaving both in place lets ffmpeg use the one it met first, which is
 * not the one the user asked for.
 */
function withBitrate(extra, opts) {
  const args = extra || [];
  if (String(opts?.audioBitrate || 'auto').toLowerCase() === 'auto') return args;
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '-q:a' || args[i] === '-b:a') {
      i += 1;
      continue;
    }
    out.push(args[i]);
  }
  return out;
}

/**
 * Channel count and bitrate for the audio track. Surround is kept when the
 * encoder and the user's setting allow it, and the bitrate grows with the
 * channel count instead of starving a 5.1 track at stereo rates.
 *
 * Transport streams often carry a track with no channel layout at all (ffprobe
 * just says "6 channels"). Encoders such as aac reject that outright, and
 * `-ac` alone does not fix it, so those tracks are pushed through an explicit
 * resample to a real layout.
 *
 * @returns {{args: string[], filter: string|null}}
 */
function audioPlan(codec, opts, meta, extra = []) {
  const args = [];
  if (!codec) return { args, filter: null };
  const channels = Math.max(1, Number(meta?.channels) || 2);
  const layoutKnown = meta?.layoutKnown !== false;
  const forcedStereo = STEREO_ONLY_AUDIO.has(codec);
  const wantsStereo = opts?.audioMode === 'stereo' || forcedStereo;

  let filter = null;
  if (wantsStereo) {
    args.push('-ac', '2');
  } else if (!layoutKnown) {
    const layout = LAYOUT_BY_CHANNELS[Math.min(channels, 8)] || '5.1';
    filter = `aresample=ochl=${layout}`;
    args.push('-ac', String(Math.min(channels, 8)));
  } else if (channels === 1) {
    // A mono track that names its layout can still reach the encoder with an
    // unspecified one (Speex and DSD both do), and aac then refuses "1
    // channels". Naming the count makes the layout unambiguous.
    args.push('-ac', '1');
  } else if (channels > 6) {
    args.push('-ac', '6');
  }

  // The bitrate has to suit the channels that end up in the file, not the ones
  // the source happened to have: asking libvorbis for 384 kbit/s of stereo is
  // an outright failure, not just a waste.
  const lossless = codec.startsWith('pcm_') || LOSSLESS_AUDIO.has(codec) || FIXED_RATE_AUDIO.has(codec);
  const outChannels = wantsStereo ? 2 : Math.min(channels, 6);
  const sampleRate = Number(meta?.sampleRate) || 0;
  args.push(...rateArgs(codec, sampleRate));
  const chosen = preferredBitrate(opts, codec, sampleRate);
  if (chosen) {
    args.push('-b:a', chosen);
  } else if (!lossless && !extra.includes('-b:a') && !extra.includes('-q:a')) {
    // MP2 at 16 kHz has its own (lower) bitrate table, so the usual stereo
    // rate is refused outright by the encoder.
    // A 16 kHz mono source cannot carry a 192 kbit/s stereo bitrate: Vorbis
    // refuses to set up and MP2 has its own lower table. Cap by sample rate.
    const lowRate = sampleRate > 0 && sampleRate < 24000;
    args.push('-b:a', lowRate ? '64k' : outChannels > 2 ? '384k' : '192k');
  }
  return { args, filter };
}

/**
 * Parse "frame= 123 ... time=00:00:04.20 speed=1.4x" progress lines.
 *
 * ffmpeg reports its own speed, which is the only honest number to show for a
 * re-encode: "1.4× realtime" means more than a guessed byte rate.
 */
function progressReporter(onProgress, duration) {
  let lastEmit = 0;
  return (chunk) => {
    // `-progress` prints out_time=00:00:04.20; the older human stats print
    // time=00:00:04.20. Both are read, because the retry paths use both.
    const m = /(?:out_)?time=(\d+:\d+:\d+(?:\.\d+)?)/g;
    let hit = null;
    let cur;
    while ((cur = m.exec(chunk)) !== null) hit = cur[1];
    if (!hit) return;
    const now = Date.now();
    if (duration > 0 && now - lastEmit > 120) {
      lastEmit = now;
      const speeds = /speed=\s*([\d.]+)\s*x/g;
      let speed = null;
      let s;
      while ((s = speeds.exec(chunk)) !== null) speed = Number(s[1]);
      onProgress(Math.min(0.99, parseTimestamp(hit) / duration), null, speed ? { speed } : null);
    }
  };
}

/**
 * Try each command in order, returning as soon as one succeeds. The first
 * command is the full-fidelity one; the later ones drop the tone-map filter or
 * the subtitles so an exotic stream cannot block an otherwise fine conversion.
 */
async function runAttempts(bin, attempts, report, ctx) {
  let firstError = null;
  for (const args of attempts) {
    try {
      await runProcess(bin, args, { onStderr: report, signal: ctx.signal });
      return;
    } catch (err) {
      if (err.name === 'AbortError' || ctx.signal?.aborted) throw err;
      if (!firstError) firstError = err;
    }
  }
  throw firstError || new Error('ffmpeg could not complete this conversion.');
}

function dedupe(attempts) {
  const seen = new Set();
  const out = [];
  for (const args of attempts) {
    const key = JSON.stringify(args);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(args);
  }
  return out;
}

/**
 * Copy a text subtitle track out of a movie file.
 *
 * A bitmap track (PGS on Blu-ray, DVD subpictures) is pictures, not text, so it
 * is refused with an explanation rather than OCR'd by something that is not
 * bundled. Tracks are tried in order until one yields cues.
 */
async function extractSubtitles(bin, input, output, outFmt, meta, ctx) {
  const subs = meta?.subtitles || [];
  if (!subs.length) throw new Error('This file has no subtitle track to extract.');

  const usable = subs.filter((s) => TEXT_SUB_CODECS.has(s.codec));
  if (!usable.length) {
    throw new Error(
      `This file's subtitle track is ${subs[0].codec} — a picture (bitmap) track. Turning that into text needs subtitle OCR, which is not built in.`
    );
  }

  const codec = outFmt === 'vtt' ? 'webvtt' : 'srt';
  let firstError = null;
  for (const track of usable) {
    const args = [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
      '-i', input,
      '-map', `0:s:${track.typeIndex}`,
      '-vn', '-an', '-dn',
      '-c:s', codec,
      output,
    ];
    try {
      await runProcess(bin, args, { signal: ctx.signal });
      const stat = await fsp.stat(output).catch(() => null);
      if (stat && stat.size > 0) return;
      firstError = firstError || new Error('The subtitle track came out empty.');
    } catch (err) {
      if (err.name === 'AbortError' || ctx.signal?.aborted) throw err;
      firstError = firstError || err;
    }
  }
  throw firstError || new Error('The subtitle track could not be read.');
}

/**
 * Write every frame as a numbered image. The frames go in a folder beside the
 * requested file, so a two-hour film does not bury its own folder.
 */
async function framesOut(bin, input, output, outFmt, opts, meta, tone, report, ctx) {
  const ext = outFmt === 'jpg' ? 'jpg' : outFmt;
  const base = path.basename(output, path.extname(output));
  const dir = path.join(path.dirname(output), `${base}-frames`);
  await ensureDir(dir);

  const pattern = path.join(dir, `${base}-%04d.${ext}`);
  const args = [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    ...trimArgs(opts),
    '-i', input,
    '-map', '0:v:0?', '-an', '-sn', '-dn',
  ];
  const filters = combineFilters(tone, resizeFilter(opts));
  if (filters) args.push('-vf', filters);
  // Passthrough keeps one file per source frame; the default would drop frames
  // that repeat, which is the opposite of what "every frame" means.
  args.push('-fps_mode', 'passthrough', '-start_number', '1');
  const tuning = (IMAGE_TARGETS[outFmt] || []).filter((a) => a !== '-frames:v' && a !== '1');
  args.push(...tuning);
  if (Number(opts?.maxFrames) > 0) args.push('-frames:v', String(opts.maxFrames));
  args.push(pattern);

  await runAttempts(bin, [args], report, ctx);

  const files = (await fsp.readdir(dir))
    .filter((f) => f.startsWith(`${base}-`) && f.endsWith(`.${ext}`))
    .sort();
  const outputs = files.map((f) => path.join(dir, f));
  if (!outputs.length) throw new Error('No frames were written.');
  return { outputPath: outputs[0], outputs };
}

async function run(input, inFmt, output, outFmt, opts, ctx) {
  const bin = ffmpegPath();
  if (!bin) throw new Error('ffmpeg binary is not available in this build.');

  const onProgress = ctx.onProgress || (() => {});
  const meta = await probe(input);
  const duration = meta?.duration || 0;
  const report = progressReporter(onProgress, duration);
  const inCat = F.categoryOf(inFmt);
  const outCat = F.categoryOf(outFmt);
  // `-progress pipe:2` is what makes a progress bar real: without it, an
  // error-only log says nothing until the file is finished.
  const header = ['-hide_banner', '-loglevel', 'error', '-nostats', '-progress', 'pipe:2', '-nostdin', '-y'];
  const tone = toneMapFilter(meta);

  // --- a subtitle track out of a movie -------------------------------------
  // A movie has no text of its own, but it often carries a text subtitle track.
  // That is a real conversion: the cues are copied out, not guessed.
  if (outCat === 'text') {
    await extractSubtitles(bin, input, output, outFmt, meta, ctx);
    onProgress(1);
    return { outputPath: output };
  }

  // --- a still frame out of anything visual ---------------------------------
  if (outCat === 'image') {
    // "Every frame" turns the picture board into a numbered sequence instead
    // of one still. The frames land in a folder beside the requested file.
    if (opts?.allFrames && inCat === 'video') {
      return framesOut(bin, input, output, outFmt, opts, meta, tone, report, ctx);
    }
    const attempts = [];
    const scale = resizeFilter(opts);
    for (const vf of tone ? [tone, null] : [null]) {
      const args = [...header];
      // Input seeking: a frame grab from a 30 GB remux starts decoding at the
      // requested timestamp instead of walking there from the beginning. A
      // trim start is exactly such a timestamp, so it wins when it is set.
      if (inCat === 'video') {
        const start = Number(opts?.trimStart);
        args.push('-ss', String(Number.isFinite(start) && start > 0 ? start : duration > 0 ? Math.min(duration * 0.1, 5) : 1));
      }
      args.push('-i', input, '-map', '0:v:0?', '-an', '-sn', '-dn');
      const filters = combineFilters(vf, scale);
      if (filters) args.push('-vf', filters);
      args.push(...(IMAGE_TARGETS[outFmt] || ['-frames:v', '1']), output);
      attempts.push(args);
    }
    await runAttempts(bin, dedupe(attempts), report, ctx);
    onProgress(1);
    return { outputPath: output };
  }

  // --- video -> animated gif ------------------------------------------------
  if (inCat === 'video' && outFmt === 'gif') {
    const size = Number(opts?.maxWidth) > 0 ? `${Math.round(Number(opts.maxWidth))}:-1` : '480:-1';
    const args = [
      ...header, ...trimArgs(opts), '-i', input, '-map', '0:v:0?', '-an', '-sn', '-dn',
      '-vf', `fps=12,scale=${size}:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=192[p];[s1][p]paletteuse=dither=bayer`,
      '-loop', '0', output,
    ];
    await runAttempts(bin, [args], report, ctx);
    onProgress(1);
    return { outputPath: output };
  }

  // --- still images -> video clip ------------------------------------------
  if (inCat === 'image' && outCat === 'video') {
    const target = VIDEO_TARGETS[outFmt] || VIDEO_TARGETS.mp4;
    // A queued sequence of frames becomes a clip at the chosen rate. The list
    // is written for the concat demuxer so any file names work, not just ones
    // that happen to be numbered.
    if (Array.isArray(opts?.imageSequence) && opts.imageSequence.length > 1) {
      const list = tempFile('txt');
      const rate = Math.max(1, Number(opts.frameRate) || 25);
      const body = opts.imageSequence
        .map((p) => `file '${String(p).replace(/\\/g, '/').replace(/'/g, "'\\''")}'\nduration ${(1 / rate).toFixed(4)}`)
        .join('\n');
      await fsp.writeFile(list, `${body}\n`);
      const seqArgs = [
        ...header,
        '-f', 'concat', '-safe', '0', '-i', list,
        '-vf', `fps=${rate},pad=ceil(iw/4)*4:ceil(ih/4)*4`,
        '-an', '-sn', '-dn',
        '-c:v', target.v, ...target.extra,
        ...qualityArgs(target.v, opts),
      ];
      if (target.fmt) seqArgs.push('-f', target.fmt);
      seqArgs.push('-vsync', 'cfr', output);
      await runAttempts(bin, [seqArgs], report, ctx);
      onProgress(1);
      return { outputPath: output };
    }
    const args = [
      ...header,
      '-loop', '1', '-framerate', '25', '-i', input,
      '-map', '0:v:0?', '-t', String(opts.imageClipSeconds || 5), '-an', '-sn', '-dn',
    ];
    if (target.noCodecs) args.push(...target.extra);
    else {
      // Pictures are whatever shape they are: a scanned page (1240x1753) or a
      // traced SVG (1707x1067). Widths that are not a multiple of 2 (H.264,
      // HEVC, VP8/9) or 4 (RealVideo) are refused outright by those encoders,
      // so the frame is padded up to a multiple of four first. Padding beats
      // scaling: nothing is resampled, and the colour is the usual black bar.
      args.push('-vf', 'pad=ceil(iw/4)*4:ceil(ih/4)*4');
      args.push('-c:v', target.v, ...target.extra);
      args.push(...qualityArgs(target.v, opts));
    }
    if (target.fmt) args.push('-f', target.fmt);
    args.push(output);
    await runAttempts(bin, [args], report, ctx);
    onProgress(1);
    return { outputPath: output };
  }

  // --- audio -> video (waveform card) --------------------------------------
  if (inCat === 'audio' && outCat === 'video') {
    await audioToVideo(input, output, outFmt, opts, meta, report, ctx);
    onProgress(1);
    return { outputPath: output };
  }

  // --- video -> video -------------------------------------------------------
  if (outCat === 'video') {
    const target = VIDEO_TARGETS[outFmt] || VIDEO_TARGETS.mp4;
    const videoOnly = !target.a || meta?.hasAudio === false;
    const subs = subtitlePlan(meta, outFmt);
    const audio = audioPlan(target.a, opts, meta, target.extra || []);

    const scale = resizeFilter(opts);
    const build = (vf, subArgs) => {
      const args = [...header, ...trimArgs(opts), '-i', input, '-map', '0:v:0?'];
      if (!videoOnly) args.push('-map', '0:a:0?');
      args.push(...subArgs);
      const filters = combineFilters(vf, scale);
      if (filters) args.push('-vf', filters);
      if (audio.filter && !videoOnly) args.push('-af', audio.filter);
      if (target.noCodecs) {
        args.push(...target.extra, ...(videoOnly ? ['-an'] : []));
      } else {
        args.push('-c:v', target.v);
        if (videoOnly) args.push('-an');
        else {
          args.push('-c:a', target.a);
          args.push(...audio.args);
        }
        args.push(...target.extra);
        args.push(...qualityArgs(target.v, opts));
      }
      args.push(...metaArgs(opts));
      if (target.fmt) args.push('-f', target.fmt);
      args.push(output);
      return args;
    };

    // Best attempt first, then progressively simpler ones.
    const attempts = dedupe([
      build(tone, subs.args),
      build(null, subs.args),
      build(tone, ['-sn']),
      build(null, ['-sn']),
    ]);
    await runAttempts(bin, attempts, report, ctx);
    onProgress(1);
    return { outputPath: output };
  }

  // --- anything -> audio ----------------------------------------------------
  if (outCat === 'audio') {
    // A video file with no audio track (a screen recording, a silent clip) has
    // nothing to extract, and ffmpeg's answer to that is an unwritable file.
    if (meta && meta.hasAudio === false) {
      throw new Error('This file has no audio track to extract.');
    }
    const target = AUDIO_TARGETS[outFmt] || AUDIO_TARGETS.mp3;
    const extra = withBitrate(target.extra, opts);
    const audio = audioPlan(target.a, opts, meta, extra);
    const args = [
      ...header, ...trimArgs(opts), '-i', input, '-map', '0:a:0?', '-vn', '-sn', '-dn',
      ...(audio.filter ? ['-af', audio.filter] : []),
      '-c:a', target.a,
      ...audio.args,
      ...extra,
      ...metaArgs(opts),
      ...(target.fmt ? ['-f', target.fmt] : []),
      output,
    ];
    await runAttempts(bin, [args], report, ctx);
    onProgress(1);
    return { outputPath: output };
  }

  const args = [...header, '-i', input, '-map', '0:v:0?', '-map', '0:a:0?', '-sn', '-dn', output];
  await runAttempts(bin, [args], report, ctx);
  onProgress(1);
  return { outputPath: output };
}

/**
 * Turn an audio track into a video with a moving waveform over a dark
 * background. Falls back to a plain colour card if the filter is unavailable in
 * this ffmpeg build.
 */
async function audioToVideo(input, output, outFmt, opts, meta, report, ctx = {}) {
  const bin = ffmpegPath();
  const target = VIDEO_TARGETS[outFmt] || VIDEO_TARGETS.mp4;
  // The waveform clip carries the source audio, so it needs the same channel
  // and sample-rate handling a plain audio conversion gets — a mono Speex or a
  // DSD track would otherwise reach the AAC encoder unconverted.
  const extra = withBitrate(target.extra, opts);
  const audio = audioPlan(target.a, opts, meta, extra);
  const w = 1280;
  const h = 720;
  const bg = '0x0d1117';
  const accent = '0x38bdf8';

  const filter =
    `color=c=${bg}:s=${w}x${h}:r=25[bg];` +
    `[0:a]showwaves=s=${w}x${Math.round(h / 2)}:mode=cline:rate=25:colors=${accent}[wv];` +
    `[bg][wv]overlay=(W-w)/2:(H-h)/2:shortest=1[v]`;

  // `noCodecs` targets (the DV preset) choose their own codecs through `extra`.
  // `audio.args` comes first so a target's own `-ar` still wins. The resample
  // filter is skipped here because the fancy path already builds one for video.
  const codecArgs = target.noCodecs
    ? target.extra
    : ['-c:v', target.v, '-c:a', target.a, ...audio.args, ...extra, ...qualityArgs(target.v, opts)];

  const fancy = [
    '-hide_banner', '-loglevel', 'error', '-nostats', '-progress', 'pipe:2', '-nostdin', '-y',
    ...trimArgs(opts),
    '-i', input,
    '-filter_complex', filter,
    '-map', '[v]', '-map', '0:a:0?',
    ...codecArgs,
    ...metaArgs(opts),
    ...(target.fmt ? ['-f', target.fmt] : []),
    '-shortest', output,
  ];

  try {
    await runProcess(bin, fancy, { onStderr: report, signal: ctx.signal });
    return;
  } catch (err) {
    if (err.name === 'AbortError' || ctx.signal?.aborted) throw err;
    /* fall through to the plain card */
  }

  const plain = [
    '-hide_banner', '-loglevel', 'error', '-nostats', '-progress', 'pipe:2', '-nostdin', '-y',
    '-f', 'lavfi', '-i', `color=c=${bg}:s=${w}x${h}:r=25`,
    ...trimArgs(opts),
    '-i', input,
    '-map', '0:v', '-map', '1:a:0?',
    ...codecArgs,
    ...metaArgs(opts),
    ...(target.fmt ? ['-f', target.fmt] : []),
    '-shortest', '-pix_fmt', 'yuv420p', output,
  ];
  await runProcess(bin, plain, { onStderr: report, signal: ctx.signal });
}

/** Copy bytes; used when source and target format already match. */
async function copy(input, output) {
  await fsp.copyFile(input, output);
  return { outputPath: output };
}

module.exports = { run, probe, copy, tempFile, VIDEO_TARGETS, AUDIO_TARGETS, extractSubtitles, framesOut };
