'use strict';

/**
 * Every platform's files on one GitHub release, and a release that cannot go
 * out with only one platform.
 *
 * A release is built on two machines. `npm run release` on Windows builds the
 * installer; the macOS build needs macOS, so the `v<version>` tag starts a
 * GitHub Actions run that builds the single Intel disk image on a Mac and calls
 * this script. This script is the one place that:
 *
 *   - uploads a folder of build files to the release for a tag
 *   - writes the single `latest-mac.yml` that electron-updater reads
 *   - refuses to publish the release until every platform's files are on it
 *   - deletes the previous releases' installers, so only the newest release
 *     carries the big files
 *   - reads what GitHub actually serves back, at the address built into the app
 *
 *   node scripts/release-assets.js --tag=v1.3.2 --dir=dist
 *   node scripts/release-assets.js --tag=v1.3.2 --dir=dist/mac --keep-old
 *   node scripts/release-assets.js --tag=v1.3.2 --dir=dist --check-only
 *   node scripts/release-assets.js --tag=v1.3.2 --dir=artifacts --create
 *
 * The release stays a **draft** while anything is missing, and `/releases/latest`
 * never serves a draft, so an installed copy cannot be offered half a release.
 *
 * The GitHub token is the one this machine already pushes with, read from the
 * credential store, or `GITHUB_TOKEN` when a workflow supplies it. It is never
 * printed and never written to a file.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const OWNER = 'Exoric1';
const REPO = 'Omnicast';
const API = 'https://api.github.com';
const FEED = `https://github.com/${OWNER}/${REPO}/releases/latest/download`;

// One Mac installer: Intel (x64). The app ships a single .dmg for that target.
const MAC_ARCHES = ['x64'];

// ---------------------------------------------------------------------------
// what a complete release holds
// ---------------------------------------------------------------------------

function windowsFiles(version) {
  return [`Omnicast-Setup-${version}.exe`, 'latest.yml'];
}

function macFiles(version) {
  const files = [];
  for (const arch of MAC_ARCHES) {
    files.push(`Omnicast-${version}-mac-${arch}.dmg`);
  }
  files.push('latest-mac.yml');
  return files;
}

/** Every file a release must carry, by platform. */
function requiredFiles(version) {
  return { windows: windowsFiles(version), mac: macFiles(version) };
}

/** Files that are welcome but not required (differential-update data). */
function optionalFiles(version) {
  return [`Omnicast-Setup-${version}.exe.blockmap`];
}

const OLD_ASSET = /^(Omnicast-Setup-.*\.exe(\.blockmap)?|Omnicast-.*\.(dmg|zip|blockmap)|latest(-mac)?\.yml)$/;

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

function say(text) {
  process.stdout.write(`${text}\n`);
}

function sha512Base64(file) {
  return crypto.createHash('sha512').update(fs.readFileSync(file)).digest('base64');
}

function fail(message) {
  process.stderr.write(`\nrelease assets stopped: ${message}\n`);
  process.exit(1);
}

function githubToken() {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  let raw = '';
  try {
    raw = execFileSync('git', ['credential', 'fill'], {
      cwd: ROOT,
      encoding: 'utf8',
      input: 'protocol=https\nhost=github.com\n\n',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
    });
  } catch {
    fail(
      'no GitHub credential was found. Push once with "git push" to sign in, ' +
        'or run this from GitHub Actions, which supplies GITHUB_TOKEN.'
    );
  }
  const line = raw.split('\n').find((l) => l.startsWith('password='));
  const token = line ? line.slice('password='.length).trim() : '';
  if (!token) fail('the stored GitHub credential has no token.');
  return token;
}

async function api(pathname, { method = 'GET', body, token } = {}) {
  const res = await fetch(`${API}${pathname}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json, text };
}

async function uploadAsset(releaseId, file, token) {
  const name = path.basename(file);
  const blob = await fs.openAsBlob(file, { type: 'application/octet-stream' });
  const url = `https://uploads.github.com/repos/${OWNER}/${REPO}/releases/${releaseId}/assets?name=${encodeURIComponent(name)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(blob.size),
    },
    body: blob,
  });
  if (!res.ok) {
    const text = await res.text();
    fail(`uploading ${name} failed: HTTP ${res.status} ${text.slice(0, 300)}`);
  }
  const json = await res.json();
  say(`   uploaded ${name} (${(json.size / 1048576).toFixed(1)} MB)`);
  return json;
}

/** The release for a tag, draft or not. `null` when it does not exist. */
async function findRelease(tag, token) {
  const res = await api(`/repos/${OWNER}/${REPO}/releases/tags/${tag}`, { token });
  if (res.status === 200 && res.json) return res.json;
  if (res.status !== 404) fail(`reading release ${tag} failed: HTTP ${res.status}`);

  // A release still in draft does not answer its own tag address - the tag lookup
  // only knows published releases - so the list is searched instead. Without
  // this, a draft looks like a release that was never created, and the macOS
  // half of the release would stop at the first step.
  const list = await api(`/repos/${OWNER}/${REPO}/releases?per_page=30`, { token });
  if (list.status === 200 && Array.isArray(list.json)) {
    const draft = list.json.find((r) => r.tag_name === tag);
    if (draft) return draft;
  }
  return null;
}

/** Create the release for a tag as a draft, with no files on it yet. */
async function createDraftRelease(tag, token) {
  const version = tag.replace(/^v/, '');
  const body =
    `Omnicast ${version} for Windows 10 and 11 (x64) and for macOS (Intel x64).\n\n` +
    `**Windows:** \`Omnicast-Setup-${version}.exe\`\n` +
    `**macOS:** \`Omnicast-${version}-mac-x64.dmg\` — open the disk image and drag Omnicast to Applications.\n\n` +
    '**First run on Windows:** if a blue screen says "Windows protected your PC", click **More info**, then **Run anyway**. ' +
    'This happens because the app is new and not yet widely downloaded.\n\n' +
    '**First download on macOS:** open the disk image and drag Omnicast to Applications. ' +
    'The first time you open it, macOS may say it cannot check the app for malware. ' +
    'Right-click (or Control-click) Omnicast and choose **Open**, then choose **Open** again. ' +
    'If you do not see that choice, open System Settings, go to Privacy & Security, and click **Open Anyway**.\n\n' +
    'The installers and update manifests are attached to this release. ' +
    'Windows and Mac copies download updates themselves; on Mac the new disk image opens for you to drag the new app to Applications.';
  const created = await api(`/repos/${OWNER}/${REPO}/releases`, {
    method: 'POST',
    token,
    body: { tag_name: tag, name: `Omnicast ${version}`, body, draft: true, prerelease: false },
  });
  if (created.status >= 300 || !created.json) {
    fail(`creating release ${tag} failed: HTTP ${created.status} ${created.text.slice(0, 300)}`);
  }
  say(`   created draft release ${tag}`);
  return created.json;
}

/**
 * Wait for the release to exist.
 *
 * The tag is pushed before the release is created, so the macOS build can start
 * at once; this covers the few seconds in which the publish job can arrive
 * before the draft is there.
 */
async function waitForRelease(tag, token, seconds = 300) {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    const release = await findRelease(tag, token);
    if (release) return release;
    if (Date.now() > deadline) return null;
    say(`   waiting for the release ${tag} to be created…`);
    await new Promise((r) => setTimeout(r, 10000));
  }
}

// ---------------------------------------------------------------------------
// the macOS update manifest
// ---------------------------------------------------------------------------

/**
 * Read the parts of a `latest-mac.yml` this project writes.
 *
 * Only the shape electron-builder produces is understood, and only the fields
 * that matter: the version, the files it lists and the release date. A full YAML
 * parser is not required for a document with one list in it, and not depending
 * on one is what lets the publish job run without installing anything.
 */
function parseManifest(text) {
  const version = ((text.match(/^version:\s*(.+)$/m) || [])[1] || '').trim();
  const releaseDate = ((text.match(/^releaseDate:\s*(.+)$/m) || [])[1] || '').trim();
  const files = [];
  for (const block of text.split(/\n(?=\s*-\s+url:)/)) {
    const url = ((block.match(/^\s*-\s+url:\s*(.+)$/m) || [])[1] || '').trim().replace(/^['"]|['"]$/g, '');
    if (!url) continue;
    const sha512 = ((block.match(/^\s+sha512:\s*(.+)$/m) || [])[1] || '').trim().replace(/^['"]|['"]$/g, '');
    const size = Number((((block.match(/^\s+size:\s*(.+)$/m) || [])[1] || '0').trim()));
    files.push({ url, sha512, size });
  }
  return { version, releaseDate, files };
}

/**
 * One manifest for the Intel x64 build.
 *
 * electron-builder writes `latest-mac.yml` naming the files it built. The
 * top-level `path` and `sha512` name the x64 disk image.
 */
function mergeManifests(parts) {
  if (!parts.length) fail('there are no macOS manifests to merge');
  const parsed = parts.map((p) =>
    typeof p === 'string' ? { parsed: parseManifest(p), arch: null } : { parsed: p.parsed || p, arch: p.arch || null }
  );
  const version = parsed[0].parsed.version;
  if (!version) fail('a macOS manifest has no version');
  for (const p of parsed) {
    if (p.parsed.version !== version) fail(`macOS manifests disagree on the version: ${version} and ${p.parsed.version}`);
  }

  // A build can list files for the other architecture too (electron-builder
  // packs every architecture its config names), and those copies are packed on
  // this machine with this machine's native modules. The numbers that belong to
  // a file are the ones from the manifest of that file's own architecture, so
  // an entry is replaced when the more specific manifest has it.
  const seen = new Map();
  for (const p of parsed) {
    for (const f of p.parsed.files) {
      const owner = /arm64/.test(f.url) ? 'arm64' : 'x64';
      const current = seen.get(f.url);
      if (!current || (p.arch === owner && current.arch !== owner)) seen.set(f.url, { ...f, arch: p.arch });
    }
  }
  const files = [...seen.values()].map(({ url, sha512, size }) => ({ url, sha512, size })).sort((a, b) => {
    const rank = (f) => `${/\.zip$/i.test(f.url) ? 0 : 1}${/arm64/.test(f.url) ? 1 : 0}`;
    return rank(a) < rank(b) ? -1 : rank(a) > rank(b) ? 1 : 0;
  });
  if (!files.length) fail('the macOS manifests list no files');

  const primary = files.find((f) => /\.dmg$/i.test(f.url) && !/arm64/.test(f.url)) || files[0];
  const lines = [`version: ${version}`, 'files:'];
  for (const f of files) {
    lines.push(`  - url: ${f.url}`);
    lines.push(`    sha512: "${f.sha512}"`);
    lines.push(`    size: ${f.size}`);
  }
  lines.push(`path: ${primary.url}`);
  lines.push(`sha512: "${primary.sha512}"`);
  const releaseDate = parsed[0].parsed.releaseDate;
  if (releaseDate) lines.push(`releaseDate: '${releaseDate.replace(/^['"]|['"]$/g, '')}'`);
  lines.push('');
  return lines.join('\n');
}

/** Do the manifest's own numbers match the files beside it? */
function checkManifestAgainstFiles(manifestText, dir, version) {
  const parsed = parseManifest(manifestText);
  if (parsed.version !== version) {
    fail(`latest-mac.yml says version ${parsed.version}, but this is ${version}`);
  }
  const problems = [];
  for (const f of parsed.files) {
    const file = path.join(dir, path.basename(f.url));
    if (!fs.existsSync(file)) {
      problems.push(`${f.url} is listed in latest-mac.yml but was not built`);
      continue;
    }
    if (sha512Base64(file) !== f.sha512) problems.push(`${f.url} does not match the sha512 in latest-mac.yml`);
    if (fs.statSync(file).size !== f.size) problems.push(`${f.url} does not match the size in latest-mac.yml`);
  }
  const dmgArches = parsed.files
    .map((f) => /\.dmg$/i.test(f.url) && (f.url.includes('arm64') ? 'arm64' : 'x64'))
    .filter(Boolean);
  for (const arch of MAC_ARCHES) {
    if (!dmgArches.includes(arch)) problems.push(`latest-mac.yml has no ${arch} disk image, so ${arch} Macs get no update`);
  }
  return { parsed, problems };
}

/**
 * Turn a folder that holds one architecture's build into one that holds both.
 *
 * `latest-mac-x64.yml` is what the CI job calls its manifest; it is merged into
 * `latest-mac.yml` and removed, so the folder holds exactly what a release
 * should carry.
 */
function assembleMacManifests(dir, version) {
  const partials = MAC_ARCHES.map((arch) => path.join(dir, `latest-mac-${arch}.yml`)).filter((f) =>
    fs.existsSync(f)
  );
  const target = path.join(dir, 'latest-mac.yml');
  if (!partials.length) {
    if (!fs.existsSync(target)) fail(`no macOS update manifest was found in ${path.relative(ROOT, dir)}`);
    return mergeManifests([fs.readFileSync(target, 'utf8')]);
  }
  const merged = mergeManifests(
    partials.map((file) => ({ ...parseManifest(fs.readFileSync(file, 'utf8')), arch: /arm64/.test(path.basename(file)) ? 'arm64' : 'x64' }))
  );
  fs.writeFileSync(target, merged, 'utf8');
  for (const f of partials) fs.rmSync(f, { force: true });
  say(`   merged ${partials.map((f) => path.basename(f)).join(' + ')} into latest-mac.yml`);
  return merged;
}

// ---------------------------------------------------------------------------
// upload a folder, then try to publish
// ---------------------------------------------------------------------------

/**
 * Upload everything in `dir` that belongs on the release, then publish it if
 * every platform is there.
 *
 * @returns {Promise<{published: boolean, missing: Record<string, string[]>}>}
 */
async function publishFromFolder({ tag, dir, token, keepOld = false, checkOnly = false, createIfMissing = false }) {
  const version = tag.replace(/^v/, '');
  let release = await findRelease(tag, token);
  if (!release) {
    if (!createIfMissing) {
      fail(`there is no release for ${tag} yet. "npm run release" creates it right after it pushes the tag.`);
    }
    release = await createDraftRelease(tag, token);
  }

  const wanted = requiredFiles(version);
  const onDisk = [];
  for (const f of [...wanted.windows, ...wanted.mac, ...optionalFiles(version)]) {
    const file = path.join(dir, f);
    if (fs.existsSync(file)) onDisk.push(file);
  }

  // The macOS manifest is rebuilt before upload and checked against the files
  // it names, so a manifest and a disk image can never disagree on the release.
  const macManifest = path.join(dir, 'latest-mac.yml');
  const anyMac = MAC_ARCHES.some((arch) => fs.existsSync(path.join(dir, `latest-mac-${arch}.yml`)));
  if (anyMac || (!checkOnly && fs.existsSync(macManifest))) {
    if (!checkOnly) {
      assembleMacManifests(dir, version);
    }
    if (fs.existsSync(macManifest)) {
      const { problems } = checkManifestAgainstFiles(fs.readFileSync(macManifest, 'utf8'), dir, version);
      if (problems.length) fail(`the macOS manifest does not match what was built:\n  - ${problems.join('\n  - ')}`);
      if (!onDisk.includes(macManifest)) onDisk.push(macManifest);
      say('   latest-mac.yml matches the x64 disk image beside it');
    }
  }

  if (!checkOnly && onDisk.length) {
    const currentAssets = release.assets || [];
    const names = new Set(currentAssets.map((a) => a.name));
    const replace = onDisk.filter((f) => names.has(path.basename(f)));
    for (const f of replace) {
      const asset = currentAssets.find((a) => a.name === path.basename(f));
      await api(`/repos/${OWNER}/${REPO}/releases/assets/${asset.id}`, { method: 'DELETE', token });
      say(`   replacing ${asset.name}`);
    }
    for (const f of onDisk) {
      if (replace.includes(f)) continue;
      await uploadAsset(release.id, f, token);
    }
  }

  // What the release carries now, not what this machine built: the Windows
  // installer came from the owner's PC and the macOS files from a Mac.
  const after = await api(`/repos/${OWNER}/${REPO}/releases/${release.id}`, { token });
  const have = new Set((after.json.assets || []).map((a) => a.name));
  const missing = {};
  for (const [platform, files] of Object.entries(wanted)) {
    const gaps = files.filter((f) => !have.has(f));
    if (gaps.length) missing[platform] = gaps;
  }

  if (Object.keys(missing).length) {
    say('');
    for (const [platform, gaps] of Object.entries(missing)) {
      say(`   still missing for ${platform}: ${gaps.join(', ')}`);
    }
    say(`   release ${tag} stays a DRAFT: it goes public only when every platform is on it.`);
    return { published: false, missing };
  }

  if (checkOnly) {
    say(`   release ${tag} has every file for every platform${after.json.draft ? ' (still a draft)' : ''}`);
    return { published: false, missing };
  }

  if (after.json.draft) {
    const patched = await api(`/repos/${OWNER}/${REPO}/releases/${release.id}`, {
      method: 'PATCH',
      token,
      body: { draft: false, prerelease: false },
    });
    if (patched.status >= 300) fail(`publishing ${tag} failed: HTTP ${patched.status} ${patched.text.slice(0, 300)}`);
    say(`   published ${tag}: ${patched.json.html_url}`);
  } else {
    say(`   ${tag} was already public`);
  }

  if (!keepOld) await removeOldInstallers(tag, token);

  await verifyServed(version, token);

  // Read the release itself one more time. A file that answers at its download
  // address but is no longer listed on the release is not on the release, and
  // that is worth catching here rather than from a bug report.
  const final = await findRelease(tag, token);
  const listed = new Set(((final && final.assets) || []).map((a) => a.name));
  const gone = Object.values(requiredFiles(version))
    .flat()
    .filter((name) => !listed.has(name));
  if (gone.length) fail(`${tag} is published but does not list ${gone.join(', ')}`);

  return { published: true, missing };
}

/** The files are useless on an older release but still count against the quota. */
async function removeOldInstallers(tag, token) {
  const list = await api(`/repos/${OWNER}/${REPO}/releases?per_page=50`, { token });
  if (list.status !== 200 || !Array.isArray(list.json)) {
    say('   could not read the older releases, so their installers were left alone');
    return;
  }
  for (const release of list.json) {
    if (release.tag_name === tag) continue;
    const old = (release.assets || []).filter((a) => OLD_ASSET.test(a.name));
    for (const asset of old) {
      const res = await api(`/repos/${OWNER}/${REPO}/releases/assets/${asset.id}`, { method: 'DELETE', token });
      if (res.status === 204) say(`   removed ${asset.name} from ${release.tag_name}`);
    }
  }
}

/** Read the address built into the app back, the way an installed copy does. */
async function verifyServed(version, token) {
  const win = await fetch(`${FEED}/latest.yml`, { redirect: 'follow' });
  if (!win.ok) fail(`${FEED}/latest.yml returned HTTP ${win.status}`);
  const winText = await win.text();
  const winVersion = ((winText.match(/^version:\s*(.+)$/m) || [])[1] || '').trim();
  if (winVersion !== version) fail(`${FEED}/latest.yml serves version ${winVersion}, not ${version}`);

  const mac = await fetch(`${FEED}/latest-mac.yml`, { redirect: 'follow' });
  if (!mac.ok) fail(`${FEED}/latest-mac.yml returned HTTP ${mac.status}`);
  const macText = await mac.text();
  const macManifest = parseManifest(macText);
  if (macManifest.version !== version) fail(`${FEED}/latest-mac.yml serves version ${macManifest.version}, not ${version}`);
  for (const arch of MAC_ARCHES) {
    if (!macManifest.files.some((f) => /\.dmg$/i.test(f.url) && (arch === 'arm64' ? f.url.includes('arm64') : !f.url.includes('arm64')))) {
      fail(`${FEED}/latest-mac.yml offers no ${arch} disk image`);
    }
  }

  for (const name of [...windowsFiles(version), ...macFiles(version)]) {
    const res = await fetch(`${FEED}/${name}`, { method: 'HEAD', redirect: 'follow' });
    if (!res.ok) fail(`${FEED}/${name} returned HTTP ${res.status}`);
  }
  say(`   ${FEED} serves ${version} for Windows and for Mac (x64 disk image)`);
}

// ---------------------------------------------------------------------------
// command line
// ---------------------------------------------------------------------------

if (require.main === module) {
  const argv = process.argv.slice(2);
  const value = (name, fallback = null) => {
    const hit = argv.find((a) => a.startsWith(`${name}=`));
    return hit ? hit.slice(name.length + 1) : fallback;
  };
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const tag = value('--tag', `v${pkg.version}`);
  const dir = path.resolve(ROOT, value('--dir', 'dist'));

  if (tag.replace(/^v/, '') !== pkg.version) {
    fail(`the tag says ${tag} but package.json says ${pkg.version}: check out the release's own commit`);
  }
  if (!fs.existsSync(dir)) fail(`${dir} does not exist`);

  (async () => {
    const token = githubToken();
    const create = argv.includes('--create');
    if (!create && !(await waitForRelease(tag, token))) fail(`no release for ${tag} was created within five minutes`);
    await publishFromFolder({
      tag,
      dir,
      token,
      keepOld: argv.includes('--keep-old'),
      checkOnly: argv.includes('--check-only'),
      createIfMissing: create,
    });
  })().catch((err) => {
    process.stderr.write(`\nrelease assets failed: ${err && err.stack ? err.stack : err}\n`);
    process.exit(1);
  });
}

module.exports = {
  OWNER,
  REPO,
  FEED,
  MAC_ARCHES,
  requiredFiles,
  optionalFiles,
  windowsFiles,
  macFiles,
  parseManifest,
  mergeManifests,
  checkManifestAgainstFiles,
  assembleMacManifests,
  publishFromFolder,
  createDraftRelease,
  findRelease,
  waitForRelease,
  githubToken,
  uploadAsset,
  api,
  sha512Base64,
};
