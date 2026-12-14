'use strict';

/**
 * Mac packaging hook: ad-hoc sign the app after it is packed and before the
 * disk image is built.
 *
 * There is no Apple Developer ID in this project, so electron-builder's normal
 * identity signing is turned off. A completely unsigned app downloaded with a
 * quarantine flag can be reported by macOS as damaged. Ad-hoc signing seals the
 * bundle without a certificate, so macOS sees a normal unsigned app and still
 * shows its usual unidentified-developer warning. It does not remove that
 * warning, and it does not enable silent self-updates.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

module.exports = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return;

  const projectDir = context.packager.projectDir;
  const helper = path.join(projectDir, 'build', 'Install Omnicast.command');
  if (!fs.existsSync(helper)) {
    throw new Error('build/Install Omnicast.command is missing; the Mac disk image needs it');
  }
  fs.chmodSync(helper, 0o755);

  const appName = `${context.packager.appInfo.productFilename}.app`;
  const appPath = path.join(context.appOutDir, appName);
  if (!fs.existsSync(appPath)) {
    throw new Error(`${appPath} was not found after packing`);
  }

  process.stdout.write(`  ad-hoc signing ${appName} (codesign --force --deep --sign -)\n`);
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', appPath], { stdio: 'inherit' });
};
