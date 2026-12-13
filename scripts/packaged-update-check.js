'use strict';

/**
 * Does the *packaged* build update from the source compiled into it?
 *
 * The main update check runs unpackaged with a development config, so it cannot
 * answer that on its own. This drives the real shipped binary instead, twice:
 *
 *   A. with nothing set — the build's own address is a release folder on the
 *      web, so this local test server must see nothing at all.
 *   B. with the test-only source variable set — the feed server must see the
 *      manifest request, which proves the same code reads a release folder.
 *
 * The app is given its own profile (`--user-data-dir`), so this never touches a
 * real installation's settings and never hands off to a running instance: the
 * single-instance lock is per profile.
 *
 *   npm run check:packaged
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const EXE = path.join(ROOT, 'dist', 'win-unpacked', 'Omnicast.exe');
const SCRATCH = path.join(ROOT, '.smoke', 'update', 'packaged');
const PORT = Number(process.env.PACKAGED_FEED_PORT || 8974);
const FEED = `http://127.0.0.1:${PORT}/`;
const VERSION = '99.0.0';
const INSTALLER = `Omnicast-Setup-${VERSION}.exe`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha512 = (buf) => crypto.createHash('sha512').update(buf).digest('base64');

if (!fs.existsSync(EXE)) {
  console.error(`the packaged app is not built: ${EXE}`);
  process.exit(1);
}

const stub = crypto.randomBytes(4096);
const manifest = [
  `version: ${VERSION}`,
  'files:',
  `  - url: ${INSTALLER}`,
  `    sha512: ${sha512(stub)}`,
  `    size: ${stub.length}`,
  `path: ${INSTALLER}`,
  `sha512: ${sha512(stub)}`,
  'releaseDate: 2026-10-14T00:00:00.000Z',
  '',
].join('\n');

const requests = [];
const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  requests.push(url);
  if (url === '/latest.yml' || url === '/latest-mac.yml' || url === '/latest-linux.yml') {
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

function profile(name, url) {
  const dir = path.join(SCRATCH, name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

async function launch(label, dir, waitMs, extraEnv = {}) {
  const from = requests.length;
  const env = { ...process.env, ...extraEnv };
  delete env.OMNICAST_UPDATE_DEV_CONFIG;
  // Only the second run points the build at this server; the first must be left
  // to its own compiled-in source.
  if (!extraEnv.OMNICAST_UPDATE_FEED) delete env.OMNICAST_UPDATE_FEED;

  const child = spawn(EXE, [`--user-data-dir=${dir}`], { stdio: 'ignore', env });
  const started = child.pid;
  await sleep(waitMs);
  const seen = requests.slice(from);
  // Only ever this tree: the app the user already has running is untouched.
  try {
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(started), '/T', '/F'], { stdio: 'ignore' });
    else child.kill('SIGKILL');
  } catch {
    /* already gone */
  }
  await sleep(2500);
  console.log(`${label}: pid ${started}, requests seen: ${seen.length ? seen.join(', ') : '(none)'}`);
  return seen;
}

async function main() {
  await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));
  console.log(`feed serving ${FEED} as v${VERSION}`);

  const failures = [];

  const bare = await launch('A. compiled-in source', profile('bare', null), 26000);
  if (bare.length) failures.push(`a packaged app asked this server with no source pointing at it (${bare.join(', ')})`);
  else console.log('   the build used its own source: this test server saw nothing');

  const pointed = await launch('B. pointed at it    ', profile('pointed', FEED), 26000, { OMNICAST_UPDATE_FEED: FEED });
  if (!pointed.includes('/latest.yml')) {
    failures.push(`a packaged app pointed at a source never asked it (saw ${pointed.join(', ') || 'nothing'})`);
  } else {
    console.log('   the packaged app read the manifest from the folder it was pointed at');
  }
  if (pointed.some((u) => u === `/${INSTALLER}`)) {
    failures.push('the installer was downloaded without the user asking');
  } else if (!failures.length) {
    console.log('   nothing was downloaded: an offer waits for the user');
  }

  server.close();
  if (failures.length) {
    console.log('\nFAILED');
    for (const f of failures) console.log(`  - ${f}`);
    process.exitCode = 1;
  } else {
    console.log('\nthe packaged build updates from its own source, and reads any folder it is pointed at');
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
