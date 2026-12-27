'use strict';

/**
 * Music tag editor helpers.
 *
 * Tags are read through FFprobe and written through FFmpeg with stream copy
 * (`-c copy`), so the audio is never decoded or re-encoded. The written file
 * goes to a temporary name beside the original and is moved into place only
 * when FFmpeg succeeds, so a failed save cannot leave a half-written song.
 *
 * Cover art is written as an attached picture stream in MP3, M4A/M4B and FLAC.
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { toolError } = require('./plain-error');
const log = require('./log');
const os = require('os');
const { runProcess } = require('./util');
const { ffmpegPath, ffprobePath } = require('./bins');

const EDITABLE = new Set(['mp3', 'm4a', 'm4b', 'flac', 'ogg', 'opus', 'wav']);
const COVER_EDITABLE = new Set(['mp3', 'm4a', 'm4b', 'flac']);

const FIELD_LIMITS = { title: 200, artist: 200, album: 200, track: 16, year: 16 };

function extOf(p) {
  return path.extname(String(p || '')).slice(1).toLowerCase();
}

function ffmpegBin() {
  const bin = ffmpegPath();
  if (!bin || !fs.existsSync(bin)) throw new Error('The bundled FFmpeg binary is missing on this build.');
  return bin;
}

function ffprobeBin() {
  const bin = ffprobePath();
  if (!bin || !fs.existsSync(bin)) throw new Error('The bundled FFprobe binary is missing on this build.');
  return bin;
}

async function probe(file) {
  const { stdout } = await runProcess(ffprobeBin(), [
    '-v', 'error', '-show_format', '-show_streams', '-of', 'json', file,
  ]);
  try {
    return JSON.parse(stdout || '{}');
  } catch {
    throw new Error('That file could not be read as music. It may be damaged or not an audio file.');
  }
}

/** Read one tag value from the first place it appears, regardless of case. */
function tagValue(tagMaps, names) {
  for (const tags of tagMaps) {
    if (!tags || typeof tags !== 'object') continue;
    const lowered = {};
    for (const [k, v] of Object.entries(tags)) lowered[String(k).toLowerCase()] = v;
    for (const name of names) {
      const v = lowered[name];
      if (typeof v === 'string' && v.trim()) return v.trim();
      if (typeof v === 'number' && Number.isFinite(v)) return String(v);
      if (Array.isArray(v) && v.length && String(v[0]).trim()) return String(v[0]).trim();
    }
  }
  return '';
}

function tagsFromProbe(data) {
  const streams = Array.isArray(data.streams) ? data.streams : [];
  const audio = streams.find((s) => s.codec_type === 'audio');
  const maps = [data.format && data.format.tags, audio && audio.tags];
  const year = tagValue(maps, ['date', 'year', 'originaldate']);
  return {
    audio,
    tags: {
      title: tagValue(maps, ['title']),
      artist: tagValue(maps, ['artist']),
      album: tagValue(maps, ['album']),
      track: tagValue(maps, ['track', 'tracknumber']),
      year: year ? String(year).slice(0, 4) : '',
    },
    formatName: tagValue(maps, ['encoder']),
  };
}

/** Pull the attached cover picture out as a PNG data URL, or null. */
async function coverDataUrl(file, data) {
  const streams = Array.isArray(data.streams) ? data.streams : [];
  const cover = streams.find(
    (s) => s.codec_type === 'video' && (s.disposition && Number(s.disposition.attached_pic) === 1)
  ) || streams.find((s) => s.codec_type === 'video');
  if (!cover || cover.index === undefined) return null;
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'omnicast-cover-'));
  const out = path.join(dir, 'cover.png');
  try {
    await runProcess(ffmpegBin(), [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
      '-i', file, '-map', `0:${cover.index}`, '-frames:v', '1', '-f', 'image2', out,
    ]);
    let buf = await fsp.readFile(out);
    try {
      const sharp = require('sharp');
      const meta = await sharp(buf).metadata();
      if ((meta.width || 0) > 900) {
        buf = await sharp(buf).resize({ width: 900, withoutEnlargement: true }).png().toBuffer();
      }
    } catch {
      /* use the bytes FFmpeg wrote */
    }
    return `data:image/png;base64,${buf.toString('base64')}`;
  } catch {
    return null;
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Read the tags, audio details and cover art of one music file.
 */
async function readTags(filePath) {
  const file = path.resolve(String(filePath || ''));
  if (!file) throw new Error('Choose a music file first.');
  if (!fs.existsSync(file)) throw new Error('That file does not exist.');
  let data;
  const shown = path.basename(file);
  try {
    data = await probe(file);
  } catch (err) {
    log.warn('tool_error', { tool: 'music_tags', action: 'read music tags from', file: shown, error: (err && err.message) || String(err) });
    throw new Error(`The music file "${shown}" could not be read. It may be damaged or not an audio file. Try another copy.`);
  }
  const { audio, tags } = tagsFromProbe(data);
  if (!audio) throw new Error(`The music file "${shown}" holds no audio track. Choose a file with sound.`);
  const ext = extOf(file);
  const cover = await coverDataUrl(file, data);
  const stat = fs.statSync(file);
  return {
    ok: true,
    path: file,
    name: path.basename(file),
    format: ext,
    editable: EDITABLE.has(ext),
    coverEditable: COVER_EDITABLE.has(ext),
    tags,
    cover,
    hasCover: Boolean(cover),
    duration: Number(data.format && data.format.duration) || 0,
    codec: audio.codec_name || '',
    bitrate: Number((data.format && data.format.bit_rate) || audio.bit_rate) || 0,
    size: stat.size,
  };
}

function cleanField(key, value) {
  if (value === undefined || value === null) return '';
  const text = String(typeof value === 'number' ? value : value)
    .replace(/[\r\n\0]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.slice(0, FIELD_LIMITS[key] || 200);
}

/**
 * Save tags and (optionally) cover art in place without touching the audio.
 *
 * @param {object} payload { path, tags: {title, artist, album, track, year}, coverPath?, removeCover? }
 * @returns {Promise<object>} the freshly read tags and cover
 */
async function writeTags(payload) {
  const file = path.resolve(String(payload && payload.path ? payload.path : ''));
  if (!file) throw new Error('Choose a music file first.');
  if (!fs.existsSync(file)) throw new Error('That file does not exist.');
  const ext = extOf(file);
  if (!EDITABLE.has(ext)) {
    const label = ext ? `.${ext}` : 'That file type';
    throw new Error(
      `The file type ${label} cannot store music tags. Omnicast edits MP3, M4A, FLAC, OGG, Opus and WAV tags without re-encoding the audio.`
    );
  }
  let source;
  const shown = path.basename(file);
  try {
    source = await probe(file);
  } catch (err) {
    log.warn('tool_error', { tool: 'music_tags', action: 'save the tags for', file: shown, error: (err && err.message) || String(err) });
    throw new Error(`The music file "${shown}" could not be read. It may be damaged or not an audio file. Try another copy.`);
  }
  const before = tagsFromProbe(source);
  if (!before.audio) throw new Error(`The music file "${shown}" holds no audio track. Choose a file with sound.`);

  const raw = payload && typeof payload.tags === 'object' && payload.tags ? payload.tags : {};
  const tags = {};
  for (const key of Object.keys(FIELD_LIMITS)) tags[key] = cleanField(key, raw[key]);

  const coverPath = String((payload && payload.coverPath) || '').trim();
  const removeCover = Boolean(payload && payload.removeCover);
  if (coverPath && !COVER_EDITABLE.has(ext)) {
    throw new Error('Cover art can be saved in MP3, M4A and FLAC files only.');
  }
  if (coverPath && !fs.existsSync(coverPath)) throw new Error('The cover picture you chose does not exist.');

  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'omnicast-tags-'));
  const out = path.join(path.dirname(file), `.${path.basename(file, path.extname(file))}.tagging-${process.pid}${path.extname(file)}`);
  let coverJpg = null;
  try {
    if (coverPath) {
      try {
        const sharp = require('sharp');
        coverJpg = path.join(dir, 'cover.jpg');
        await sharp(coverPath, { failOn: 'none' })
          .rotate()
          .resize({ width: 1200, height: 1200, fit: 'inside', withoutEnlargement: true })
          .flatten({ background: '#ffffff' })
          .jpeg({ quality: 90 })
          .toFile(coverJpg);
      } catch (err) {
        throw new Error('The cover picture could not be read. Choose a JPEG, PNG or WebP image.');
      }
    }

    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-i', file];
    if (coverJpg) args.push('-i', coverJpg);
    if (coverJpg) {
      args.push('-map', '0:a', '-map', '1:v', '-c', 'copy', '-disposition:v:0', 'attached_pic');
    } else if (removeCover) {
      args.push('-map', '0:a', '-c', 'copy');
    } else {
      args.push('-map', '0', '-c', 'copy');
    }
    if (ext === 'mp3') args.push('-id3v2_version', '3');
    args.push(
      '-metadata', `title=${tags.title}`,
      '-metadata', `artist=${tags.artist}`,
      '-metadata', `album=${tags.album}`,
      '-metadata', `track=${tags.track}`,
      '-metadata', `date=${tags.year}`
    );
    args.push(out);

    try {
      await runProcess(ffmpegBin(), args);
    } catch (err) {
      throw new Error(toolError(err, { action: 'save the tags for', file, next: 'close any program that is using the file, then try again.', tool: 'music_tags' }));
    }
    if (!fs.existsSync(out) || fs.statSync(out).size === 0) {
      throw new Error('The tags could not be saved: the audio file was not written.');
    }
    const after = await probe(out).catch(() => null);
    const afterAudio = after ? tagsFromProbe(after).audio : null;
    if (!afterAudio) throw new Error('The tags could not be saved: the rewritten file has no audio track.');
    try {
      fs.renameSync(out, file);
    } catch (err) {
      if (['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) {
        throw new Error('The file is in use by another program. Close it, then save the tags again.');
      }
      throw err;
    }
  } finally {
    await fsp.rm(out, { force: true }).catch(() => {});
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  const updated = await readTags(file);
  return { ...updated, saved: true, audioCopied: true };
}

module.exports = {
  EDITABLE,
  COVER_EDITABLE,
  tagsFromProbe,
  readTags,
  writeTags,
};
