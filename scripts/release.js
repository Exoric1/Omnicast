'use strict';

/**
 * One command per release.
 *
 *   npm run release                bump the patch version, check, build, publish
 *   npm run release -- --minor     bump the minor version instead
 *   npm run release -- --major     bump the major version instead
 *   npm run release -- --current   publish the version already in package.json
 *   npm run release -- --check     also run the full conversion matrix
 *   npm run release -- --skip-checks   build and publish without running checks
 *   npm run release -- --dry-run   do everything except touch GitHub
 *
 * What it does, in order:
 *
 *   1. bumps the version and commits it
 *   2. runs the project's checks
 *   3. builds the installer (dist/Omnicast-Setup-<version>.exe and latest.yml)
 *   4. pushes the commit and the `v<version>` tag
 *   5. creates the GitHub release and attaches those two files
 *   6. reads the release back and checks that the manifest served at
 *      releases/latest/download/latest.yml matches the installer it points at
 *
 * The installer and the manifest are the release's own files, served straight
 * from GitHub, so an installed copy updates from
 * https://github.com/Exoric1/Omnicast/releases/latest/download/ with nothing
 * else to host.
 *
 * The GitHub token comes from the credential this machine already uses for
 * `git push` (Git Credential Manager). It is never printed and never written to
 * a file. There is no other secret to set up.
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

// Node refuses to spawn npm.cmd directly on Windows, so npm is run through the
// script npm itself provides - which is exactly the npm that started this run.
const NPM_CLI = process.env.npm_execpath && /npm-cli\.js$/.test(process.env.npm_execpath) ? process.env.npm_execpath : null;

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

function step(text) {
  process.stdout.write(`\n== ${text}\n`);
}

function fail(message) {
  process.stderr.write(`\nrelease stopped: ${message}\n`);
  process.exit(1);
}

function run(cmd, args, options = {}) {
  process.stdout.write(`   $ ${cmd} ${args.join(' ')}\n`);
  return execFileSync(cmd, args, { cwd: ROOT, stdio: 'inherit', ...options });
}

/** `npm run <script>`, however npm has to be reached on this platform. */
function npm(args) {
  if (NPM_CLI) return run(process.execPath, [NPM_CLI, ...args]);
  // No npm around this process: let the shell resolve npm, which is how Windows
  // finds npm.cmd without Node refusing to spawn it.
  process.stdout.write(`   $ npm ${args.join(' ')}\n`);
  return execFileSync('npm', args, { cwd: ROOT, stdio: 'inherit', shell: true });
}

function capture(cmd, args, options = {}) {
  return execFileSync(cmd, args, { cwd: ROOT, encoding: 'utf8', ...options }).trim();
}

function git(args, options) {
  return capture('git', args, options);
}

/**
 * A commit needs a name and an address. The machine has neither configured, and
 * this script must not go changing git settings, so the identity is passed on
 * the command line for the one commit it makes.
 */
function identityArgs() {
  const name = (() => {
    try {
      return git(['config', '--get', 'user.name']);
    } catch {
      return '';
    }
  })();
  const email = (() => {
    try {
      return git(['config', '--get', 'user.email']);
    } catch {
      return '';
    }
  })();
  return [
    '-c',
    `user.name=${name || process.env.OMNICAST_GIT_NAME || OWNER}`,
    '-c',
    `user.email=${email || process.env.OMNICAST_GIT_EMAIL || `${OWNER}@users.noreply.github.com`}`,
  ];
}

function sha512Base64(bytes) {
  return crypto.createHash('sha512').update(bytes).digest('base64');
}

function bytes(file) {
  return fs.readFileSync(file);
}

/** The token this machine already pushes with, read from the credential store. */
function githubToken() {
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
      'this machine has no stored GitHub credential, so the release cannot be created.\n' +
        'Push once with "git push" to sign in, then run this again.'
    );
  }
  const line = raw.split('\n').find((l) => l.startsWith('password='));
  const token = line ? line.slice('password='.length).trim() : '';
  if (!token) fail('the stored GitHub credential has no token, so the release cannot be created.');
  return token;
}

async function api(pathname, { method = 'GET', body, token, accept } = {}) {
  const res = await fetch(`${API}${pathname}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: accept || 'application/vnd.github+json',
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
  process.stdout.write(`   uploaded ${name} (${(json.size / 1048576).toFixed(1)} MB)\n`);
  return json;
}

// ---------------------------------------------------------------------------
// arguments
// ---------------------------------------------------------------------------

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const value = (name) => {
  const hit = argv.find((a) => a.startsWith(`${name}=`));
  return hit ? hit.slice(name.length + 1) : null;
};

const LEVEL = flag('--major') ? 'major' : flag('--minor') ? 'minor' : 'patch';
const CURRENT = flag('--current');
const SKIP_CHECKS = flag('--skip-checks');
const WITH_MATRIX = flag('--check');
const DRY_RUN = flag('--dry-run');
const NOTES_FILE = value('--notes-file');

// ---------------------------------------------------------------------------
// the run
// ---------------------------------------------------------------------------

async function main() {
  // --- 0. is this a repository that can release? --------------------------
  step('preflight');
  try {
    git(['rev-parse', '--git-dir']);
  } catch {
    fail('this folder is not a git repository. Run "git init" and add the remote first.');
  }

  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch !== 'main' && !flag('--any-branch')) {
    fail(`releases are cut from main, and this is "${branch}". Switch to main, or pass --any-branch.`);
  }
  const dirty = git(['status', '--porcelain']);
  if (dirty) {
    fail(`the working tree has uncommitted changes:\n${dirty}\n\nCommit them first: a release must be a commit you can point at.`);
  }
  process.stdout.write(`   branch ${branch}, clean tree\n`);

  const token = DRY_RUN ? null : githubToken();
  if (!DRY_RUN) process.stdout.write('   GitHub credential found\n');

  // --- 1. version ---------------------------------------------------------
  step('version');
  if (!CURRENT) {
    process.stdout.write(`   bumping the ${LEVEL} version\n`);
    npm(['--no-git-tag-version', 'version', LEVEL]);
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const version = pkg.version;
  const tag = `v${version}`;
  process.stdout.write(`   version ${version}, tag ${tag}\n`);

  // --- 2. checks ----------------------------------------------------------
  if (!SKIP_CHECKS) {
    step('checks');
    npm(['run', 'check']);
    if (WITH_MATRIX) npm(['run', 'matrix']);
  } else {
    step('checks skipped');
  }

  // --- 3. build -----------------------------------------------------------
  step('build');
  npm(['run', 'dist']);

  const installer = path.join(ROOT, 'dist', `Omnicast-Setup-${version}.exe`);
  const manifest = path.join(ROOT, 'dist', 'latest.yml');
  for (const file of [installer, manifest]) {
    if (!fs.existsSync(file)) fail(`${path.relative(ROOT, file)} was not built`);
  }

  const manifestText = fs.readFileSync(manifest, 'utf8');
  const manifestVersion = (manifestText.match(/^version:\s*(.+)$/m) || [])[1];
  if (!manifestVersion || manifestVersion.trim() !== version) {
    fail(`dist/latest.yml says version ${manifestVersion}, but package.json says ${version}`);
  }
  const expected = sha512Base64(bytes(installer));
  if (!manifestText.includes(expected)) {
    fail('dist/latest.yml names a sha512 that does not match the installer beside it');
  }
  const size = fs.statSync(installer).size;
  process.stdout.write(`   ${path.basename(installer)}, ${(size / 1048576).toFixed(1)} MB, manifest matches\n`);
  process.stdout.write(`   sha512 ${expected}\n`);

  // --- 4. commit, push, tag ----------------------------------------------
  step('commit and tag');
  const bumpCommit = CURRENT ? false : Boolean(git(['status', '--porcelain']));
  if (bumpCommit) {
    git(['add', '-A']);
    git([...identityArgs(), 'commit', '-m', `Release ${tag}`]);
    process.stdout.write(`   committed "Release ${tag}"\n`);
    if (DRY_RUN) process.stdout.write('   (dry run: commit kept locally, not pushed)\n');
  }

  let tagOnRemote = false;
  try {
    tagOnRemote = Boolean(git(['ls-remote', '--tags', 'origin', `refs/tags/${tag}`]));
  } catch {
    tagOnRemote = false;
  }
  if (tagOnRemote) fail(`the tag ${tag} already exists on origin. Bump the version for a new release.`);

  if (DRY_RUN) {
    process.stdout.write(`   dry run: would push ${branch} and ${tag}, then create the release\n`);
    console.log(`\ndry run finished: ${version} built and verified, nothing was published.`);
    return;
  }

  git(['push', 'origin', branch]);
  process.stdout.write(`   pushed ${branch}\n`);

  try {
    // `git tag` refuses to move an existing tag, which is what we want.
    git([...identityArgs(), 'tag', '-a', tag, '-m', `Omnicast ${version}`]);
  } catch {
    /* the tag already exists locally and points at the same commit */
  }
  git(['push', 'origin', tag]);
  process.stdout.write(`   pushed ${tag}\n`);

  // --- 5. the GitHub release ---------------------------------------------
  step('GitHub release');

  const notes = (() => {
    if (NOTES_FILE && fs.existsSync(path.resolve(ROOT, NOTES_FILE))) {
      return fs.readFileSync(path.resolve(ROOT, NOTES_FILE), 'utf8').trim();
    }
    let log = '';
    try {
      // The first release has no previous tag; that is not an error worth printing.
      const previous = git(['describe', '--tags', '--abbrev=0', `${tag}^`], {
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      log = git(['log', `${previous}..HEAD`, '--pretty=- %s']).split('\n').slice(0, 40).join('\n');
    } catch {
      log = '';
    }
    const head = `Omnicast ${version} for Windows 10 and 11 (x64).`;
    const tail =
      'The installer and latest.yml are attached to this release. Installed copies update ' +
      'from this release folder by themselves and ask before anything is installed.';
    return [head, log, tail].filter(Boolean).join('\n\n');
  })();

  let release = await api(`/repos/${OWNER}/${REPO}/releases/tags/${tag}`, { token });
  if (release.status === 200 && release.json) {
    process.stdout.write(`   release ${tag} already exists, updating it\n`);
    const patch = await api(`/repos/${OWNER}/${REPO}/releases/${release.json.id}`, {
      method: 'PATCH',
      token,
      body: { name: `Omnicast ${version}`, body: notes, draft: false, prerelease: false },
    });
    release = patch;
  } else {
    const created = await api(`/repos/${OWNER}/${REPO}/releases`, {
      method: 'POST',
      token,
      body: {
        tag_name: tag,
        name: `Omnicast ${version}`,
        body: notes,
        draft: false,
        prerelease: false,
      },
    });
    if (created.status >= 300 || !created.json) {
      fail(
        `creating the release failed: HTTP ${created.status} ${created.text.slice(0, 400)}\n` +
          'Check that the stored credential can write to this repository.'
      );
    }
    release = created;
  }

  const releaseId = release.json.id;
  process.stdout.write(`   ${release.json.html_url}\n`);

  // Uploading twice would leave two assets with the same name, so replace.
  for (const name of [path.basename(installer), path.basename(manifest)]) {
    const existing = (release.json.assets || []).find((a) => a.name === name);
    if (existing) {
      process.stdout.write(`   replacing ${name}\n`);
      await api(`/repos/${OWNER}/${REPO}/releases/assets/${existing.id}`, { method: 'DELETE', token });
    }
  }

  step('upload');
  await uploadAsset(releaseId, installer, token);
  await uploadAsset(releaseId, manifest, token);

  // --- 6. read it back ----------------------------------------------------
  step('verify');
  const after = await api(`/repos/${OWNER}/${REPO}/releases/${releaseId}`, { token });
  const names = (after.json.assets || []).map((a) => a.name);
  for (const name of [path.basename(installer), path.basename(manifest)]) {
    if (!names.includes(name)) fail(`${name} is not on the release`);
  }
  if (after.json.draft) fail('the release is still a draft, so /releases/latest would skip it');
  process.stdout.write(`   both files are on the release: ${names.join(', ')}\n`);

  // The app reads exactly this address, so it is the one worth testing.
  const served = await fetch(`${FEED}/latest.yml`, { redirect: 'follow' });
  if (!served.ok) fail(`the manifest at ${FEED}/latest.yml returned HTTP ${served.status}`);
  const servedText = await served.text();
  const servedVersion = (servedText.match(/^version:\s*(.+)$/m) || [])[1];
  if (!servedVersion || servedVersion.trim() !== version) {
    fail(`${FEED}/latest.yml serves version ${servedVersion}, not ${version}`);
  }
  if (!servedText.includes(expected)) {
    fail(`${FEED}/latest.yml does not carry the sha512 of the installer on this release`);
  }
  const servedInstaller = await fetch(`${FEED}/${path.basename(installer)}`, {
    method: 'HEAD',
    redirect: 'follow',
  });
  if (!servedInstaller.ok) fail(`${FEED}/${path.basename(installer)} returned HTTP ${servedInstaller.status}`);
  process.stdout.write(`   ${FEED}/latest.yml serves ${servedVersion} with the matching sha512\n`);

  console.log(`\nReleased Omnicast ${version}: ${release.json.html_url}`);
  console.log('Installed copies will find it at the address built into the app.');
}

main().catch((err) => {
  process.stderr.write(`\nrelease failed: ${err && err.stack ? err.stack : err}\n`);
  process.exit(1);
});
