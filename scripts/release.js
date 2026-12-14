'use strict';

/**
 * One command per release, for both platforms.
 *
 *   npm run release                bump the patch version, check, build, publish
 *   npm run release -- --minor     bump the minor version instead
 *   npm run release -- --major     bump the major version instead
 *   npm run release -- --current   publish the version already in package.json
 *   npm run release -- --check     also run the full conversion matrix
 *   npm run release -- --skip-checks   build and publish without running checks
 *   npm run release -- --dry-run   do everything except touch GitHub
 *   npm run release -- --finish    publish the release now that both platforms are on it
 *   npm run release -- --wait      after pushing, wait for the macOS build to finish
 *
 * What it does, in order:
 *
 *   1. bumps the version and commits it
 *   2. runs the project's checks
 *   3. builds this machine's files (Windows: the installer and latest.yml;
 *      Mac: the single x64 disk image and latest-mac.yml)
 *   4. creates the GitHub release for the tag as a **draft** and attaches them
 *   5. pushes the commit and the `v<version>` tag
 *   6. the tag starts `.github/workflows/release.yml`, which builds the macOS
 *      disk image on a Mac and attaches it (see scripts/release-assets.js)
 *   7. when both platforms are attached, the release publishes itself, the
 *      previous releases' installers are removed, and the served manifests are
 *      read back
 *
 * A release is never public with only one platform: while anything is missing it
 * stays a draft, and `/releases/latest` does not serve a draft. That is what
 * keeps a half-built release away from every installed copy.
 *
 * The release is built from the branch that is checked out, for example
 * `1.3.6-mac-fixes`. No branch name is assumed, and `main` is never required.
 *
 * The macOS build cannot run on Windows (electron-builder refuses: "Build for
 * macOS is supported only on macOS"), and a Mac build made with Windows binaries
 * in node_modules would be a broken app, so a Mac does the packing. Everything
 * else - the version, the tag, the release, the Windows files, the checks - is
 * this machine's job.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const releaseAssets = require('./release-assets');

const ROOT = path.join(__dirname, '..');
const OWNER = 'Exoric1';
const REPO = 'Omnicast';
const DIST = path.join(ROOT, 'dist');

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
const FINISH = flag('--finish');
const KEEP_OLD = flag('--keep-old');
const WAIT_MINUTES = (() => {
  const hit = value('--wait');
  if (hit) return Number(hit) || 30;
  return flag('--wait') ? 30 : 0;
})();
const NOTES_FILE = value('--notes-file');

// ---------------------------------------------------------------------------
// building
// ---------------------------------------------------------------------------

/**
 * Build the Windows installer and prove that the manifest beside it is its own.
 *
 * Unchanged from the Windows-only release: this is the file the owner's PC
 * already installs from, so nothing about it moves.
 */
function buildWindows(version) {
  npm(['run', 'dist']);

  const installer = path.join(DIST, `Omnicast-Setup-${version}.exe`);
  const manifest = path.join(DIST, 'latest.yml');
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
}

/**
 * The image engine is a native binary that electron-builder must unpack beside
 * the archive. A Mac build without it installs and opens, then every picture
 * conversion fails, so the release stops here if the darwin-x64 files are not
 * in the unpacked app.
 */
function verifyMacSharp() {
  const roots = [
    path.join(DIST, 'mac', 'Omnicast.app', 'Contents', 'Resources', 'app.asar.unpacked'),
    path.join(DIST, 'mac-x64', 'Omnicast.app', 'Contents', 'Resources', 'app.asar.unpacked'),
    path.join(DIST, 'mac', 'app.asar.unpacked'),
  ];
  const unpacked = roots.find((r) => fs.existsSync(r));
  if (!unpacked) {
    fail('the unpacked Mac app was not found under dist/mac, so the darwin sharp binaries cannot be verified');
  }
  const img = path.join(unpacked, 'node_modules', '@img');
  const filesIn = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir) : []);
  const sharpNode = filesIn(path.join(img, 'sharp-darwin-x64', 'lib')).some((f) => f.endsWith('.node'));
  const vipsDylib = filesIn(path.join(img, 'sharp-libvips-darwin-x64', 'lib')).some((f) => f.endsWith('.dylib'));
  if (!sharpNode || !vipsDylib) {
    fail(
      'the Mac build is missing its darwin-x64 sharp binaries:\n' +
        `  @img/sharp-darwin-x64/lib/*.node: ${sharpNode ? 'present' : 'MISSING'}\n` +
        `  @img/sharp-libvips-darwin-x64/lib/*.dylib: ${vipsDylib ? 'present' : 'MISSING'}\n` +
        '  Run "npm run prepare:mac:sharp" before packing, and make sure the Mac build does not exclude @img/sharp-darwin*.'
    );
  }
  const groups = filesIn(img).filter((n) => /^(sharp|sharp-libvips)-/.test(n));
  process.stdout.write(`   sharp darwin-x64 payload present in ${path.relative(ROOT, unpacked)} (${groups.join(', ')})\n`);
}

/**
 * Build the single Intel (x64) Mac installer on a Mac.
 *
 * The build installs the darwin-x64 sharp binaries before packing (see
 * `npm run prepare:mac:sharp`), so the unpacked app carries the image engine
 * for the architecture it is meant for.
 */
function buildMac(version) {
  npm(['run', 'dist:mac']);
  verifyMacSharp();

  for (const arch of releaseAssets.MAC_ARCHES) {
    const manifest = path.join(DIST, 'latest-mac.yml');
    if (!fs.existsSync(manifest)) fail(`dist/latest-mac.yml was not written for ${arch}`);
    const kept = path.join(DIST, `latest-mac-${arch}.yml`);
    fs.renameSync(manifest, kept);
  }

  const built = [];
  for (const arch of releaseAssets.MAC_ARCHES) {
    for (const name of releaseAssets.macFiles(version)) {
      if (!name.endsWith('.dmg')) continue;
      const file = path.join(DIST, name);
      if (!fs.existsSync(file)) fail(`${path.relative(ROOT, file)} was not built`);
      built.push(file);
    }
  }

  const merged = releaseAssets.assembleMacManifests(DIST, version);
  const { parsed, problems } = releaseAssets.checkManifestAgainstFiles(merged, DIST, version);
  if (problems.length) fail(`the macOS manifest does not match what was built:\n  - ${problems.join('\n  - ')}`);
  process.stdout.write(`   ${parsed.files.length} macOS files, Intel x64 in latest-mac.yml\n`);
  return built;
}

/** What a release attaches, and where each file comes from. */
function printPlan(version) {
  const wanted = releaseAssets.requiredFiles(version);
  const here = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'mac' : null;

  step('what this release attaches');
  for (const [platform, files] of Object.entries(wanted)) {
    for (const name of files) {
      const built = fs.existsSync(path.join(DIST, name));
      const source = built ? 'built here' : here === platform ? 'MISSING' : 'built by the Mac (GitHub Actions)';
      console.log(`   ${name.padEnd(42)} ${source}`);
    }
  }
  const extras = releaseAssets.optionalFiles(version).filter((f) => fs.existsSync(path.join(DIST, f)));
  for (const name of extras) console.log(`   ${name.padEnd(42)} built here (optional)`);
}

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

  // Build and push whatever branch is checked out. Never assume `main`: the fix
  // branch (for example `1.3.6-mac-fixes`) is a normal release source.
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch === 'HEAD' && !FINISH) {
    fail('HEAD is detached. Check out the release branch first, for example: git switch 1.3.6-mac-fixes');
  }
  const dirty = git(['status', '--porcelain']);
  if (dirty && !FINISH) {
    fail(`the working tree has uncommitted changes:\n${dirty}\n\nCommit them first: a release must be a commit you can point at.`);
  }
  process.stdout.write(`   branch ${branch}${dirty ? '' : ', clean tree'}\n`);

  const token = DRY_RUN ? null : releaseAssets.githubToken();
  if (!DRY_RUN) process.stdout.write('   GitHub credential found\n');

  // --- 1. version ---------------------------------------------------------
  step('version');
  if (!CURRENT && !FINISH) {
    process.stdout.write(`   bumping the ${LEVEL} version\n`);
    npm(['--no-git-tag-version', 'version', LEVEL]);
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const version = pkg.version;
  const tag = `v${version}`;
  process.stdout.write(`   version ${version}, tag ${tag}\n`);

  // --- finishing a release that was built in two places -------------------
  if (FINISH) {
    step('publish');
    const result = await releaseAssets.publishFromFolder({ tag, dir: DIST, token, keepOld: KEEP_OLD });
    if (!result.published) {
      fail(`release ${tag} is still a draft: it is missing ${Object.keys(result.missing).join(' and ')}.`);
    }
    return;
  }

  // --- 2. checks ----------------------------------------------------------
  if (!SKIP_CHECKS) {
    step('checks');
    npm(['run', 'check']);
    if (WITH_MATRIX) npm(['run', 'matrix']);
  } else {
    step('checks skipped');
  }

  // --- 3. build this machine's files --------------------------------------
  step('build');
  if (process.platform === 'win32') {
    buildWindows(version);
  } else if (process.platform === 'darwin') {
    buildMac(version);
  } else {
    fail(
      'this machine is neither Windows nor macOS, so it cannot build a release that installs anywhere.\n' +
        'Run "npm run release" on Windows or on a Mac.'
    );
  }

  printPlan(version);

  // --- 4. commit, and check the tag is free -------------------------------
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
    process.stdout.write(`   dry run: would push ${branch} and ${tag}, create the draft release, and let the Mac finish it\n`);
    console.log(`\ndry run finished: ${version} built and verified here, nothing was published.`);
    return;
  }

  // --- 5. push: the tag is what builds the other platform ------------------
  // The tag goes first. A draft created before its tag exists becomes a GitHub
  // placeholder ("untagged-…") that never attaches to the tag, so the release
  // is created once the tag is there. The macOS publish job waits for the
  // release to appear, which makes this order safe.
  step('push');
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

  // --- 6. the release, as a draft until every platform is on it -----------
  step('GitHub release (draft)');
  const notes = (() => {
    if (NOTES_FILE && fs.existsSync(path.resolve(ROOT, NOTES_FILE))) {
      return fs.readFileSync(path.resolve(ROOT, NOTES_FILE), 'utf8').trim();
    }
    let log = '';
    try {
      const previous = git(['describe', '--tags', '--abbrev=0', `${tag}^`], {
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      log = git(['log', `${previous}..HEAD`, '--pretty=- %s']).split('\n').slice(0, 40).join('\n');
    } catch {
      log = '';
    }
    const head =
      `Omnicast ${version} for Windows 10 and 11 (x64) and for macOS (Intel x64).\n\n` +
      `**Windows:** \`Omnicast-Setup-${version}.exe\` — installed copies update themselves.\n` +
      `**macOS:** \`Omnicast-${version}-mac-x64.dmg\` — one disk image for Intel Macs.`;
    const tail =
      'The Windows installer, the macOS disk image and the update manifests are attached to this release. ' +
      'Installed copies update from this release folder by themselves and ask before anything is installed.';
    return [head, log, tail].filter(Boolean).join('\n\n');
  })();

  let release = await releaseAssets.findRelease(tag, token);
  if (release) {
    process.stdout.write(`   release ${tag} already exists, updating it\n`);
    const patched = await releaseAssets.api(`/repos/${OWNER}/${REPO}/releases/${release.id}`, {
      method: 'PATCH',
      token,
      body: { name: `Omnicast ${version}`, body: notes, draft: true, prerelease: false },
    });
    if (patched.status >= 300) fail(`updating release ${tag} failed: HTTP ${patched.status}`);
    release = patched.json;
  } else {
    const created = await releaseAssets.api(`/repos/${OWNER}/${REPO}/releases`, {
      method: 'POST',
      token,
      body: { tag_name: tag, name: `Omnicast ${version}`, body: notes, draft: true, prerelease: false },
    });
    if (created.status >= 300 || !created.json) {
      fail(
        `creating the release failed: HTTP ${created.status} ${created.text.slice(0, 400)}\n` +
          'Check that the stored credential can write to this repository.'
      );
    }
    release = created.json;
  }
  process.stdout.write(`   draft ${tag}: ${release.html_url}\n`);

  step('upload');
  const mine = [...releaseAssets.requiredFiles(version)[process.platform === 'win32' ? 'windows' : 'mac']];
  const optional = releaseAssets.optionalFiles(version).filter((f) => fs.existsSync(path.join(DIST, f)));
  for (const name of [...mine, ...optional]) {
    const file = path.join(DIST, name);
    if (!fs.existsSync(file)) continue;
    const existing = (release.assets || []).find((a) => a.name === name);
    if (existing) {
      await releaseAssets.api(`/repos/${OWNER}/${REPO}/releases/assets/${existing.id}`, { method: 'DELETE', token });
      process.stdout.write(`   replacing ${name}\n`);
    }
    await releaseAssets.uploadAsset(release.id, file, token);
  }

  step('macOS build');
  process.stdout.write(
    `   the tag starts .github/workflows/release.yml, which builds the macOS files on a Mac\n` +
      `   watch: https://github.com/${OWNER}/${REPO}/actions\n`
  );

  if (WAIT_MINUTES > 0) {
    const deadline = Date.now() + WAIT_MINUTES * 60 * 1000;
    const everyPlatform = async () => {
      const current = await releaseAssets.findRelease(tag, token);
      const have = new Set(((current && current.assets) || []).map((a) => a.name));
      return Object.values(releaseAssets.requiredFiles(version))
        .flat()
        .every((name) => have.has(name));
    };
    while (Date.now() < deadline && !(await everyPlatform().catch(() => false))) {
      process.stdout.write('   waiting for the macOS build to finish…\n');
      await new Promise((r) => setTimeout(r, 20000));
    }
    if (!(await everyPlatform().catch(() => false))) {
      fail(`${tag} is still a draft after ${WAIT_MINUTES} minutes. Run "npm run release -- --finish" once the Mac has finished.`);
    }
  }

  // One look here too, so a Mac build that finished in the background (or
  // straight after the wait) is published without another command.
  const result = await releaseAssets.publishFromFolder({ tag, dir: DIST, token, keepOld: KEEP_OLD });
  if (!result.published) {
    process.stdout.write(
      `\n${tag} is a draft until the macOS files are on it.\n` +
        `When the Actions run finishes it publishes itself; to check by hand:\n` +
        `   npm run release -- --finish\n`
    );
  }
}

main().catch((err) => {
  process.stderr.write(`\nrelease failed: ${err && err.stack ? err.stack : err}\n`);
  process.exit(1);
});
