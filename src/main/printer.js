'use strict';

const { BrowserWindow } = require('electron');
const fsp = require('fs/promises');
const { tempFile } = require('../core/util');

/**
 * HTML -> PDF using Chromium's real print engine.
 *
 * This lives outside the app bootstrap so it can be exercised headlessly (see
 * scripts/electron-check.js) and so the converter never has to know whether it
 * is running inside a windowed app.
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

async function renderHtmlToPdf(html, outPath, opts = {}) {
  const htmlFile = tempFile('html');
  await fsp.writeFile(htmlFile, html, 'utf8');

  const win = new BrowserWindow({
    show: false,
    width: 1024,
    height: 1400,
    webPreferences: {
      offscreen: true,
      javascript: false,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  try {
    await win.loadFile(htmlFile);
    // Let the layout settle: custom fonts and images resolve asynchronously.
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
    if (!win.isDestroyed()) win.destroy();
    fsp.unlink(htmlFile).catch(() => {});
  }
}

module.exports = { renderHtmlToPdf, PAGE_SIZES };
