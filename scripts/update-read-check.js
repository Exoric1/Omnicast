'use strict';

/**
 * Does the shipped app really read the release folder it is pointed at?
 *
 * The other update checks prove the mechanics against a local server. This one
 * asks the question the release page has to answer, with the real address:
 *
 *   A. the packaged app, with nothing set, reads the release folder compiled
 *      into the build, sees the published release, and reports `current` when
 *      that release is the version it is running. The address itself is never
 *      printed: the result says whether a source exists, not what it is.
 *
 *   B. the same app, pointed at a local feed that offers a higher version,
 *      reports `available` and names that version. It reads the manifest and
 *      nothing else: no installer is downloaded until the user asks.
 *
 *   C. a copy still running the previous release - the one already installed on
 *      the owner's PC - is offered this one: the published manifest names a
 *      version that is newer than that copy, which is the whole test the
 *      updater itself makes.
 *
 * It runs the app with `--check-update`, which prints JSON and exits, and gives
 * it a profile of its own, so a real installation is never touched.
 *
 *   npm run check:update-read
 *
 * Run it after `npm run release`: A fails when the release's manifest is not
 * live yet, which is exactly the failure worth catching.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const crypto = require('crypto');
const semver = require('semver');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const EXE = path.join(ROOT, 'dist', 'win-unpacked', 'Omnicast.exe');
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const PORT = Number(process.env.UPDATE_READ_PORT || 8975);
const FEED = `http://127.0.0.1:${PORT}/`;
const LIVE = 'https://github.com/Exoric1/Omnicast/releases/latest/download/latest.yml';
const NEXT = '99.0.1';
// What a machine that has not updated yet is running: the release before this
// one. The newest local tag below this version is the real answer; the
// arithmetic fallback covers a checkout with no tags.
const PREVIOUS = (() => {
  const [major, minor, patch] = VERSION.split('.').map(Number);
  try {
    const tags = execFileSync('git', ['tag', '--list', 'v*', '--sort=-v:refname'], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .split(/\r?\n/)
      .map((t) => t.trim().replace(/^v/, ''))
      .filter((v) => semver.valid(v));
    const older = tags.find((v) => semver.lt(v, VERSION));
    if (older) return older;
  } catch {
    /* no git or no tags: fall through */
  }
  if (patch > 0) return `${major}.${minor}.${patch - 1}`;
  return minor > 0 ? `${major}.${minor - 1}.0` : `${Math.max(0, major - 1)}.0.0`;
})();
const INSTALLER = `Omnicast-Setup-${NEXT}.exe`;

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
}

function scratch(name) {
  const dir = path.join(os.tmpdir(), `omnicast-update-read-${name}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Run the shipped app's own update check and read what it reports.
 *
 * Asynchronous on purpose: when the feed under test is the local server in this
 * same process, a blocking spawn would stop the process answering it.
 */
function checkUpdate(profile, env = {}) {
  return new Promise((resolve) => {
    const out = path.join(profile, 'update-check.json');
    const started = Date.now();
    let stderr = '';
    const child = spawn(EXE, [`--user-data-dir=${profile}`, '--check-update', `--check-update-out=${out}`], {
      env: { ...process.env, ...env },
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
    }, 150000);

    child.on('exit', (code) => {
      clearTimeout(timer);
      const ms = Date.now() - started;
      // A GUI binary chatters about NODE_OPTIONS; that is not the failure.
      const noise = stderr.replace(/NODE_OPTION[^\n]*\n?/g, '').trim().slice(0, 300);
      if (!fs.existsSync(out)) {
        resolve({ failed: `the app wrote no result (exit ${code}) ${noise}`, ms });
        return;
      }
      try {
        resolve({ ...JSON.parse(fs.readFileSync(out, 'utf8')), ms });
      } catch (err) {
        resolve({ failed: `the result was not JSON: ${err.message}`, ms });
      }
    });
  });
}

async function main() {
  if (!fs.existsSync(EXE)) {
    console.error(`the packaged app is not built: ${EXE}`);
    process.exit(1);
  }

  // --- A. the address built into the app, over the real network ------------
  const bare = scratch('builtin');
  const a = await checkUpdate(bare);
  if (a.failed) {
    check('the shipped app reads its built-in release folder', false, a.failed);
  } else {
    check(
      'the shipped app reads the release folder built into it',
      a.feedConfigured === true && !/^https?:/i.test(JSON.stringify(a)) && !/github/i.test(JSON.stringify(a)),
      `supported ${a.supported}, status ${a.status}, source named in the output: no`
    );
    check(
      `and reports no update when that release is v${VERSION}`,
      a.status === 'current' && String(a.currentVersion) === VERSION,
      `status ${a.status}, running ${a.currentVersion}, latest ${a.latestVersion}`
    );
    check(
      'and saved no installer while asking',
      !fs.readdirSync(bare).some((f) => /\.exe$/i.test(f)),
      `files in the profile: ${fs.readdirSync(bare).slice(0, 5).join(', ') || 'none'}`
    );
  }

  // --- B. a higher version is offered, not installed ----------------------
  const stub = crypto.randomBytes(2048);
  const sha512 = crypto.createHash('sha512').update(stub).digest('base64');
  const requests = [];
  const manifest = [
    `version: ${NEXT}`,
    'files:',
    `  - url: ${INSTALLER}`,
    `    sha512: ${sha512}`,
    `    size: ${stub.length}`,
    `path: ${INSTALLER}`,
    `sha512: ${sha512}`,
    'releaseDate: 2026-12-12T00:00:00.000Z',
    '',
  ].join('\n');

  const server = http.createServer((req, res) => {
    const url = req.url.split('?')[0];
    requests.push(url);
    if (url === '/latest.yml') {
      res.writeHead(200, { 'Content-Type': 'text/yaml' });
      res.end(manifest);
      return;
    }
    if (url === `/${INSTALLER}`) {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(stub.length) });
      res.end(stub);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));

  const pointed = scratch('higher');

  try {
    // The test-only variable points the same code at the local server; a shipped
    // app has no such setting at all.
    const b = await checkUpdate(pointed, { OMNICAST_UPDATE_FEED: FEED });
    if (b.failed) {
      check('a higher version is offered', false, b.failed);
    } else {
      check(
        'a higher version on the source is offered, with its number',
        b.status === 'available' && String(b.latestVersion) === NEXT,
        `status ${b.status}, running ${b.currentVersion}, offered ${b.latestVersion}`
      );
      check(
        'and nothing was downloaded before the user asks',
        requests.includes('/latest.yml') && !requests.includes(`/${INSTALLER}`),
        `requests: ${requests.join(', ') || '(none)'}`
      );
    }
  } finally {
    server.close();
    fs.rmSync(bare, { recursive: true, force: true });
    fs.rmSync(pointed, { recursive: true, force: true });
  }

  // --- C. the copy that is installed today is offered this release --------
  try {
    const res = await fetch(LIVE, { redirect: 'follow' });
    const text = await res.text();
    const live = ((text.match(/^version:\s*(.+)$/m) || [])[1] || '').trim();
    check(
      `a copy still running v${PREVIOUS} is offered v${live || '?'}`,
      res.ok && live === VERSION && semver.gt(live, PREVIOUS),
      `running ${PREVIOUS}, latest ${live}, status ${live && semver.gt(live, PREVIOUS) ? 'available' : 'current'}, nothing downloaded`
    );
  } catch (err) {
    check(`a copy still running v${PREVIOUS} is offered v${VERSION}`, false, err.message);
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} update-read checks passed.`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
