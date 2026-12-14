'use strict';

/**
 * Does the macOS build really hold a launchable app?
 *
 * A disk image that mounts and shows a folder proves nothing about whether the
 * app inside it runs, so this opens the image, mounts it, and looks at what is
 * there: the executable inside `Omnicast.app`, the version and bundle identity in
 * its Info.plist, and the unpacked darwin-x64 sharp binaries the image engine
 * needs. It also compares each file with the sha512 and size its update
 * manifest claims, which is the one thing an installed copy checks before it
 * trusts a download.
 *
 *   npm run check:mac-artifacts                # this machine's architecture
 *   npm run check:mac-artifacts -- --arch=x64
 *
 * It runs on macOS only, because mounting a disk image and reading a Mach-O
 * bundle need macOS tools. On another platform it says so and exits non-zero
 * rather than pretending to have checked anything.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

const argv = process.argv.slice(2);
const archArg = (argv.find((a) => a.startsWith('--arch=')) || '').slice('--arch='.length);
const ARCH = archArg || 'x64';

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
}

function sh(cmd, args, options = {}) {
  return execFileSync(cmd, args, { encoding: 'utf8', ...options });
}

function parseManifest(text) {
  const files = [];
  for (const block of text.split(/\n(?=\s*-\s+url:)/)) {
    const url = ((block.match(/^\s*-\s+url:\s*(.+)$/m) || [])[1] || '').trim().replace(/^['"]|['"]$/g, '');
    if (!url) continue;
    files.push({
      url,
      sha512: ((block.match(/^\s+sha512:\s*(.+)$/m) || [])[1] || '').trim().replace(/^['"]|['"]$/g, ''),
      size: Number(((block.match(/^\s+size:\s*(.+)$/m) || [])[1] || '0').trim()),
    });
  }
  return { version: ((text.match(/^version:\s*(.+)$/m) || [])[1] || '').trim(), files };
}

function main() {
  if (process.platform !== 'darwin') {
    console.error(
      `macOS build checks need macOS: this is ${process.platform}.\n` +
        'electron-builder cannot pack a Mac app here, so there is nothing to check.\n' +
        'The GitHub Actions release workflow runs this on a Mac.'
    );
    process.exit(2);
  }

  const dmg = path.join(DIST, `Omnicast-${VERSION}-mac-${ARCH}.dmg`);
  const manifest =
    [path.join(DIST, `latest-mac-${ARCH}.yml`), path.join(DIST, 'latest-mac.yml')].find((f) => fs.existsSync(f)) ||
    null;

  check(`${path.basename(dmg)} was built`, fs.existsSync(dmg));

  if (manifest) {
    const parsed = parseManifest(fs.readFileSync(manifest, 'utf8'));
    check(`the update manifest names v${VERSION}`, parsed.version === VERSION, `says ${parsed.version}`);
    for (const file of parsed.files) {
      const local = path.join(DIST, path.basename(file.url));
      if (!fs.existsSync(local)) {
        check(`${file.url} is beside the manifest`, false);
        continue;
      }
      const sha512 = require('crypto').createHash('sha512').update(fs.readFileSync(local)).digest('base64');
      check(
        `${file.url} matches its sha512 and size`,
        sha512 === file.sha512 && fs.statSync(local).size === file.size
      );
    }
  } else {
    check('an update manifest was written', false);
  }

  // --- the disk image, mounted -------------------------------------------
  if (fs.existsSync(dmg)) {
    const mount = fs.mkdtempSync(path.join(os.tmpdir(), 'omnicast-dmg-'));
    let attached = false;
    try {
      sh('hdiutil', ['attach', dmg, '-mountpoint', mount, '-nobrowse', '-readonly', '-noautoopen']);
      attached = true;
      check('the disk image mounts', true, mount);

      const app = path.join(mount, 'Omnicast.app');
      check('it holds Omnicast.app', fs.existsSync(app));

      const binary = path.join(app, 'Contents', 'MacOS', 'Omnicast');
      check('the app has its executable', fs.existsSync(binary), path.relative(mount, binary));
      if (fs.existsSync(binary)) {
        const out = sh('file', ['-b', binary]);
        const wanted = ARCH === 'arm64' ? 'arm64' : 'x86_64';
        check(`the executable is a ${ARCH} binary`, out.includes(wanted), out.trim());
      }

      // The image engine must be unpacked beside app.asar, not left inside it,
      // or the installed app cannot load sharp and every picture fails.
      const unpacked = path.join(app, 'Contents', 'Resources', 'app.asar.unpacked');
      const img = path.join(unpacked, 'node_modules', '@img');
      const list = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir) : []);
      const sharpNode = list(path.join(img, 'sharp-darwin-x64', 'lib')).find((f) => f.endsWith('.node'));
      const vipsDylib = list(path.join(img, 'sharp-libvips-darwin-x64', 'lib')).find((f) => f.endsWith('.dylib'));
      check('sharp darwin-x64 binary is unpacked in the app', Boolean(sharpNode), sharpNode || 'missing @img/sharp-darwin-x64/lib/*.node');
      check('sharp libvips darwin-x64 library is unpacked in the app', Boolean(vipsDylib), vipsDylib || 'missing @img/sharp-libvips-darwin-x64/lib/*.dylib');
      const stray = list(img).filter((n) => /sharp-(win32|linux|darwin-arm64)|sharp-libvips-(win32|linux|darwin-arm64)/.test(n));
      check('no other platform sharp binaries are shipped', stray.length === 0, stray.join(', '));

      const plist = path.join(app, 'Contents', 'Info.plist');
      if (fs.existsSync(plist)) {
        const version = sh('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleShortVersionString', plist]).trim();
        const id = sh('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleIdentifier', plist]).trim();
        check(`the bundle says version ${VERSION}`, version === VERSION, `says ${version}`);
        check('the bundle is com.omnicast.app', id === 'com.omnicast.app', id);
      } else {
        check('the app has an Info.plist', false);
      }
    } catch (err) {
      check('the disk image mounts', false, String(err.message || err).split('\n')[0]);
    } finally {
      if (attached) {
        try {
          sh('hdiutil', ['detach', mount, '-quiet']);
        } catch {
          /* the image is already gone */
        }
      }
      fs.rmSync(mount, { recursive: true, force: true });
    }
  }

  // --- is it signed? -----------------------------------------------------
  // Reported, never judged: an unsigned build is what this project ships on
  // purpose, and it updates by disk image instead of silently. Failing here
  // would fail every Mac build the release is supposed to produce.
  const bundle = [path.join(DIST, 'mac', 'Omnicast.app'), path.join(DIST, 'mac-x64', 'Omnicast.app')].find((p) =>
    fs.existsSync(p)
  );
  if (bundle) {
    let signature = 'unsigned';
    try {
      const info = sh('codesign', ['-dv', '--verbose=2', bundle], { stdio: ['ignore', 'pipe', 'pipe'] });
      signature = (info.match(/Authority=(.+)/) || [])[1] || 'signed';
    } catch (err) {
      const text = `${err.stdout || ''}${err.stderr || ''}`;
      signature = text.split('\n').find((l) => l.trim()) || 'unsigned';
    }
    console.log(`  note  signature: ${signature.trim()}`);
    console.log(
      signature === 'unsigned'
        ? '        this build updates by handing over the disk image, which is expected without an Apple identity'
        : '        signed: a silent update is possible once the updater trusts this identity'
    );
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} macOS build checks passed for ${ARCH}.`);
  process.exit(failed.length ? 1 : 0);
}

main();
