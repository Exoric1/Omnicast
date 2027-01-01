'use strict';

const { BrowserWindow, session } = require('electron');
const fsp = require('fs/promises');
const path = require('path');
const { pathToFileURL, fileURLToPath } = require('url');
const { tempFile } = require('../core/util');

/**
 * HTML -> PDF using Chromium's real print engine.
 *
 * This lives outside the app bootstrap so it can be exercised headlessly (see
 * scripts/electron-check.js) and so the converter never has to know whether it
 * is running inside a windowed app.
 *
 * The hidden window renders untrusted content (an HTML file or a document
 * converted to HTML), so it runs in a session of its own that may load only
 * the generated page itself and data: URLs. Network requests and any other
 * local file are cancelled before they leave the app.
 */

const PAGE_SIZES = {
  a3: 'A3',
  a4: 'A4',
  a5: 'A5',
  letter: 'Letter',
  legal: 'Legal',
  tabloid: 'Tabloid',
  fit: 'A4',
};

// The generated pages this app is currently printing, as normalised paths.
const allowedPages = new Set();
let printSession = null;

function pageKey(file) {
  const resolved = path.resolve(file);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function lockedSession() {
  if (printSession) return printSession;
  const ses = session.fromPartition('omnicast-print');
  ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
  ses.setDisplayMediaRequestHandler((_request, callback) => callback({}));
  ses.webRequest.onBeforeRequest((details, callback) => {
    const url = String(details.url || '');
    if (url.startsWith('data:') || url === 'about:blank') {
      callback({ cancel: false });
      return;
    }
    if (url.startsWith('file:')) {
      try {
        callback({ cancel: !allowedPages.has(pageKey(fileURLToPath(url))) });
      } catch {
        callback({ cancel: true });
      }
      return;
    }
    callback({ cancel: true });
  });
  printSession = ses;
  return ses;
}

async function renderHtmlToPdf(html, outPath, opts = {}) {
  const htmlFile = tempFile('html');
  await fsp.writeFile(htmlFile, html, 'utf8');
  const pageUrl = pathToFileURL(htmlFile).href;

  const ses = lockedSession();
  allowedPages.add(pageKey(htmlFile));

  const win = new BrowserWindow({
    show: false,
    width: 1024,
    height: 1400,
    webPreferences: {
      session: ses,
      offscreen: true,
      javascript: false,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());

  try {
    await win.loadFile(htmlFile);
    // Let the layout settle: custom fonts and inline images resolve asynchronously.
    await new Promise((resolve) => setTimeout(resolve, 120));

    const marginIn = Math.max(0, Number(opts.margin ?? 14)) / 25.4;
    const data = await win.webContents.printToPDF({
      pageSize: PAGE_SIZES[String(opts.format || 'a4').toLowerCase()] || 'A4',
      landscape: Boolean(opts.landscape),
      printBackground: true,
      preferCSSPageSize: true,
      margins: {
        marginType: 'custom',
        top: marginIn,
        bottom: marginIn,
        left: marginIn,
        right: marginIn,
      },
    });

    await fsp.writeFile(outPath, data);
    return outPath;
  } finally {
    allowedPages.delete(pageKey(htmlFile));
    if (!win.isDestroyed()) win.destroy();
    fsp.unlink(htmlFile).catch(() => {});
  }
}

module.exports = { renderHtmlToPdf, PAGE_SIZES };
