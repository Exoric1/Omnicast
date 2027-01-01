'use strict';

/**
 * qpdf and pdfcpu wrappers.
 *
 * qpdf checks, repairs, linearizes and removes owner passwords. pdfcpu adds
 * watermarks, stamps, bookmarks, passwords, merges and splits. Every job writes
 * a new file, never overwrites its input, and every failure is one plain
 * sentence the window can show.
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { spawn } = require('child_process');
const { command, missingReason } = require('./extras');
const { runProcess } = require('./util');
const log = require('./log');

function baseName(file) {
  return path.basename(String(file || ''));
}

function stemOf(file) {
  const ext = path.extname(file);
  return path.basename(file, ext);
}

function engine(name, label) {
  const cmd = command(name);
  if (!cmd) throw new Error(missingReason(name, label));
  return cmd;
}

function uniquePath(target) {
  if (!fs.existsSync(target)) return target;
  const ext = path.extname(target);
  const dir = path.dirname(target);
  const name = path.basename(target, ext);
  for (let n = 2; n < 10000; n += 1) {
    const candidate = path.join(dir, `${name} (${n})${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  return path.join(dir, `${name}-${Date.now()}${ext}`);
}

/** A new output path beside the input unless the caller chose one. */
function outputFor(input, suffix, explicit) {
  const wanted = String(explicit || '').trim();
  if (wanted) return wanted;
  return uniquePath(path.join(path.dirname(input), `${stemOf(input)}${suffix}.pdf`));
}

/** Checks that a file exists and looks like a PDF. */
function requirePdf(file, verb = 'work on') {
  const target = String(file || '').trim();
  if (!target) throw new Error('Choose a PDF file first.');
  let stat;
  try {
    stat = fs.statSync(target);
  } catch {
    throw new Error(`The PDF "${baseName(target)}" does not exist.`);
  }
  if (!stat.isFile()) throw new Error(`"${baseName(target)}" is a folder, not a PDF file.`);
  let head = '';
  try {
    const fd = fs.openSync(target, 'r');
    const buf = Buffer.alloc(1024);
    const n = fs.readSync(fd, buf, 0, 1024, 0);
    fs.closeSync(fd);
    head = buf.slice(0, n).toString('latin1');
  } catch {
    head = '';
  }
  if (path.extname(target).toLowerCase() !== '.pdf' && !head.includes('%PDF-')) {
    throw new Error(`The file "${baseName(target)}" is not a PDF; choose a .pdf file.`);
  }
  return target;
}

function outBytes(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

/** A plain message for the common engine failures, keyed off the text. */
function engineError(err, name, action, next = 'try another copy of the PDF.') {
  const text = String((err && (err.stderr || err.message)) || err || '');
  if (/password/i.test(text)) {
    return `The PDF "${name}" needs its password; type the password and try again.`;
  }
  if (/not a pdf|can't find pdf header|invalid pdf|corrupt|damaged|can't find startxref/i.test(text)) {
    return `Could not ${action} "${name}"; the PDF may be damaged. Try Repair a copy first.`;
  }
  return `Could not ${action} "${name}"; ${next}`;
}

/** Run a command and capture both streams and the exit code without throwing. */
function capture(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
      if (stderr.length > 20000) stderr = stderr.slice(-20000);
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code == null ? -1 : code, stdout, stderr }));
  });
}

function runPdfcpu(cmd, args, cwd) {
  return runProcess(cmd.cmd, [...cmd.preArgs, '-c', 'disable', ...args], { cwd });
}

// ---------------------------------------------------------------------------
// qpdf
// ---------------------------------------------------------------------------

/**
 * Check a PDF's structure. A damaged file is a report, not a crash.
 * qpdf exit codes: 0 clean, 2 errors, 3 warnings.
 */
async function qpdfCheck(filePath) {
  const target = path.resolve(requirePdf(filePath));
  const cmd = engine('qpdf', 'qpdf');
  const name = baseName(target);
  let res;
  try {
    // An absolute path cannot be read as an option; `--` ends qpdf's options.
    res = await capture(cmd.cmd, [...cmd.preArgs, '--check', '--', target]);
  } catch (err) {
    log.warn('qpdf_check_failed', { error: (err && err.message) || String(err) });
    throw new Error(`Could not check "${name}"; the qpdf engine could not run on this build.`);
  }
  const report = [res.stdout, res.stderr]
    .join('\n')
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+$/, ''))
    .filter(Boolean)
    .join('\n')
    .trim();
  if (![0, 2, 3].includes(res.code)) {
    log.warn('qpdf_check_failed', { code: res.code, error: report.slice(0, 400) });
    throw new Error(`Could not check "${name}"; try another copy of the PDF.`);
  }
  return {
    ok: true,
    healthy: res.code === 0,
    warnings: res.code === 3,
    report: report || 'qpdf found no problems with this PDF.',
  };
}

/** Rebuild a damaged PDF into a new file. */
async function qpdfRepair(payload) {
  const target = path.resolve(requirePdf(payload && payload.path));
  const cmd = engine('qpdf', 'qpdf');
  const output = path.resolve(outputFor(target, '-repaired', payload && payload.output));
  const name = baseName(target);
  let res;
  try {
    res = await capture(cmd.cmd, [...cmd.preArgs, '--', target, output]);
  } catch (err) {
    log.warn('qpdf_repair_failed', { error: (err && err.message) || String(err) });
    throw new Error(engineError(err, name, 'repair'));
  }
  const bytes = outBytes(output);
  if (res.code === 2 || !bytes) {
    await fsp.rm(output, { force: true }).catch(() => {});
    log.warn('qpdf_repair_failed', { code: res.code, error: (res.stderr || '').slice(0, 400) });
    throw new Error(`Could not repair "${name}"; the file is too damaged to rebuild.`);
  }
  return {
    ok: true,
    output,
    bytes,
    note:
      res.code === 3
        ? 'qpdf rebuilt the file and reported warnings; check that every page looks right.'
        : 'qpdf rebuilt the PDF without warnings.',
  };
}

/** Remove a password from a PDF, given the open password or the owner one. */
async function qpdfDecrypt(payload) {
  const target = path.resolve(requirePdf(payload && payload.path));
  const cmd = engine('qpdf', 'qpdf');
  const output = path.resolve(outputFor(target, '-unlocked', payload && payload.output));
  const password = String((payload && payload.password) || '');
  const name = baseName(target);
  const args = [...cmd.preArgs];
  if (password) args.push(`--password=${password}`);
  args.push('--decrypt', '--', target, output);
  let res;
  try {
    res = await capture(cmd.cmd, args);
  } catch (err) {
    log.warn('qpdf_decrypt_failed', { error: (err && err.message) || String(err) });
    throw new Error(`Could not remove the password from "${name}"; try again.`);
  }
  const bytes = outBytes(output);
  if (!bytes) {
    await fsp.rm(output, { force: true }).catch(() => {});
    log.warn('qpdf_decrypt_failed', { code: res.code, error: (res.stderr || '').slice(0, 400) });
    if (/invalid password/i.test(`${res.stderr}\n${res.stdout}`)) {
      throw new Error(`That password did not open "${name}". Check it and try again.`);
    }
    throw new Error(
      /not encrypted|no password/i.test(`${res.stderr}\n${res.stdout}`)
        ? `"${name}" has no password to remove.`
        : engineError({ message: res.stderr }, name, 'remove the password from', 'the file may be damaged.')
    );
  }
  return { ok: true, output, bytes };
}

/** Rewrite a PDF for fast web viewing (linearized). */
async function qpdfLinearize(payload) {
  const target = path.resolve(requirePdf(payload && payload.path));
  const cmd = engine('qpdf', 'qpdf');
  const output = path.resolve(outputFor(target, '-linearized', payload && payload.output));
  const name = baseName(target);
  let res;
  try {
    res = await capture(cmd.cmd, [...cmd.preArgs, '--linearize', '--', target, output]);
  } catch (err) {
    log.warn('qpdf_linearize_failed', { error: (err && err.message) || String(err) });
    throw new Error(engineError(err, name, 'linearize'));
  }
  const bytes = outBytes(output);
  if (res.code === 2 || !bytes) {
    await fsp.rm(output, { force: true }).catch(() => {});
    log.warn('qpdf_linearize_failed', { code: res.code, error: (res.stderr || '').slice(0, 400) });
    throw new Error(engineError({ message: res.stderr }, name, 'linearize'));
  }
  return { ok: true, output, bytes };
}

// ---------------------------------------------------------------------------
// pdfcpu
// ---------------------------------------------------------------------------

/**
 * Map pdfcpu's last error line to a plain sentence. The engine writes its
 * reason after the last colon, e.g. "... please provide the correct password".
 */
function pdfcpuError(err, name, action) {
  const text = String((err && err.message) || err || '');
  if (/please provide the correct password|password/i.test(text)) {
    return `That password did not open "${name}". Check it and try again.`;
  }
  if (/no bookmarks available|no outlines/i.test(text)) {
    return `"${name}" has no bookmarks for that.`;
  }
  if (/already exists/i.test(text)) {
    return `Could not ${action} "${name}"; an output file with that name already exists. Try again.`;
  }
  if (/not a pdf|read.*header|invalid|damaged|corrupt/i.test(text)) {
    return `Could not ${action} "${name}"; the PDF may be damaged. Try Repair a copy first.`;
  }
  return `Could not ${action} "${name}"; try another copy of the PDF.`;
}

/** Add a text watermark or stamp. */
async function pdfcpuWatermark(payload) {
  const target = path.resolve(requirePdf(payload && payload.path));
  const cmd = engine('pdfcpu', 'pdfcpu');
  const text = String((payload && payload.text) || '').trim();
  const kind = payload && payload.kind === 'stamp' ? 'stamp' : 'watermark';
  if (!text) throw new Error(kind === 'stamp' ? 'Type the stamp text first.' : 'Type the watermark text first.');
  if (text.length > 200) throw new Error('Keep the watermark text under 200 characters.');
  const dir = path.dirname(target);
  const output = path.resolve(outputFor(target, kind === 'stamp' ? '-stamped' : '-watermarked', payload && payload.output));
  const description =
    kind === 'stamp'
      ? 'pos:tr, scale:0.35 abs, op:0.6, rot:0'
      : 'diag:1, scale:0.5 rel, op:0.25';
  const args = [kind, 'add', '--mode', 'text', '--', text, description, target, output];
  try {
    await runPdfcpu(cmd, args, dir);
  } catch (err) {
    log.warn('pdfcpu_watermark_failed', { error: (err && err.message) || String(err) });
    throw new Error(pdfcpuError(err, baseName(target), kind === 'stamp' ? 'stamp' : 'watermark'));
  }
  const bytes = outBytes(output);
  if (!bytes) throw new Error(`Could not ${kind === 'stamp' ? 'stamp' : 'watermark'} "${baseName(target)}"; no PDF was written.`);
  return { ok: true, output, bytes, kind };
}

/** Add password protection (AES-256). */
async function pdfcpuEncrypt(payload) {
  const target = path.resolve(requirePdf(payload && payload.path));
  const cmd = engine('pdfcpu', 'pdfcpu');
  const userPassword = String((payload && payload.userPassword) || '');
  const ownerPassword = String((payload && payload.ownerPassword) || '') || userPassword;
  if (!ownerPassword) throw new Error('Type a password to lock the PDF.');
  const dir = path.dirname(target);
  const output = path.resolve(outputFor(target, '-locked', payload && payload.output));
  const args = [
    'encrypt',
    '--upw',
    userPassword,
    '--opw',
    ownerPassword,
    '--perm',
    'all',
    '--mode',
    'aes',
    '--key',
    '256',
    target,
    output,
  ];
  try {
    await runPdfcpu(cmd, args, dir);
  } catch (err) {
    log.warn('pdfcpu_encrypt_failed', { error: (err && err.message) || String(err) });
    throw new Error(pdfcpuError(err, baseName(target), 'lock'));
  }
  const bytes = outBytes(output);
  if (!bytes) throw new Error(`Could not lock "${baseName(target)}"; no PDF was written.`);
  return { ok: true, output, bytes, note: 'AES-256 encryption. Keep the password safe; it cannot be recovered.' };
}

/** Remove password protection from a PDF. */
async function pdfcpuDecrypt(payload) {
  const target = path.resolve(requirePdf(payload && payload.path));
  const cmd = engine('pdfcpu', 'pdfcpu');
  const password = String((payload && payload.password) || '');
  const dir = path.dirname(target);
  const output = path.resolve(outputFor(target, '-unlocked', payload && payload.output));
  const args = ['decrypt'];
  if (password) args.push('--upw', password);
  args.push(target, output);
  try {
    await runPdfcpu(cmd, args, dir);
  } catch (err) {
    await fsp.rm(output, { force: true }).catch(() => {});
    log.warn('pdfcpu_decrypt_failed', { error: (err && err.message) || String(err) });
    throw new Error(pdfcpuError(err, baseName(target), 'unlock'));
  }
  const bytes = outBytes(output);
  if (!bytes) {
    await fsp.rm(output, { force: true }).catch(() => {});
    throw new Error(`Could not unlock "${baseName(target)}"; check the password and try again.`);
  }
  return { ok: true, output, bytes };
}

/** Export or import bookmarks as JSON. */
async function pdfcpuBookmarks(payload) {
  const target = path.resolve(requirePdf(payload && payload.path));
  const cmd = engine('pdfcpu', 'pdfcpu');
  const action = payload && payload.action === 'import' ? 'import' : 'export';
  const name = baseName(target);
  const dir = path.dirname(target);
  if (action === 'export') {
    const wanted = String(payload && payload.file || '').trim();
    const file = wanted ? path.resolve(wanted) : uniquePath(path.join(dir, `${stemOf(target)}-bookmarks.json`));
    try {
      await runPdfcpu(cmd, ['bookmarks', 'export', target, file], dir);
    } catch (err) {
      log.warn('pdfcpu_bookmarks_failed', { error: (err && err.message) || String(err) });
      throw new Error(pdfcpuError(err, name, 'export the bookmarks of'));
    }
    const bytes = outBytes(file);
    if (!bytes) throw new Error(`Could not export the bookmarks of "${name}"; no file was written.`);
    return { ok: true, action, file, bytes };
  }
  const rawJson = String((payload && payload.file) || '').trim();
  if (!rawJson) throw new Error('Choose a bookmarks JSON file to import first.');
  const json = path.resolve(rawJson);
  let jsonStat;
  try {
    jsonStat = fs.statSync(json);
  } catch {
    throw new Error(`The bookmarks file "${baseName(json)}" does not exist.`);
  }
  if (!jsonStat.isFile() || path.extname(json).toLowerCase() !== '.json') {
    throw new Error('Bookmarks must be imported from a .json file.');
  }
  const output = path.resolve(outputFor(target, '-bookmarked', payload && payload.output));
  try {
    await runPdfcpu(cmd, ['bookmarks', 'import', '--replace', target, json, output], dir);
  } catch (err) {
    log.warn('pdfcpu_bookmarks_failed', { error: (err && err.message) || String(err) });
    if (/invalid bookmark json|cannot unmarshal|parse bookmark/i.test(String((err && err.message) || err))) {
      throw new Error(`Could not read "${baseName(json)}" as bookmarks; use a file exported by Export bookmarks.`);
    }
    throw new Error(pdfcpuError(err, name, 'import the bookmarks into'));
  }
  const bytes = outBytes(output);
  if (!bytes) throw new Error(`Could not import the bookmarks into "${name}"; no PDF was written.`);
  return { ok: true, action, output, bytes };
}

/** Join several PDFs into one, in the order given. */
async function pdfcpuMerge(payload) {
  const cmd = engine('pdfcpu', 'pdfcpu');
  const paths = [...new Set((Array.isArray(payload && payload.paths) ? payload.paths : []).map((p) => String(p || '').trim()).filter(Boolean))];
  if (paths.length < 2) throw new Error('Choose at least two PDF files to merge.');
  const checked = paths.map((p) => path.resolve(requirePdf(p)));
  const first = checked[0];
  const output = path.resolve(outputFor(first, '-merged', payload && payload.output));
  try {
    await runPdfcpu(cmd, ['merge', output, ...checked], path.dirname(first));
  } catch (err) {
    log.warn('pdfcpu_merge_failed', { error: (err && err.message) || String(err) });
    throw new Error(pdfcpuError(err, baseName(first), 'merge'));
  }
  const bytes = outBytes(output);
  if (!bytes) throw new Error(`Could not merge the PDFs starting with "${baseName(first)}"; no PDF was written.`);
  return { ok: true, output, bytes, count: checked.length };
}

/** Split a PDF into pieces of a chosen page span (one page each by default). */
async function pdfcpuSplit(payload) {
  const target = path.resolve(requirePdf(payload && payload.path));
  const cmd = engine('pdfcpu', 'pdfcpu');
  const span = Math.max(1, Math.min(500, Math.round(Number(payload && payload.span) || 1)));
  const dir = path.dirname(target);
  const wantedDir = String(payload && payload.outputDir || '').trim();
  let outDir = path.resolve(wantedDir || path.join(dir, `${stemOf(target)}-split`));
  outDir = uniquePath(outDir);
  await fsp.mkdir(outDir, { recursive: true }).catch(() => {});
  try {
    await runPdfcpu(cmd, ['split', target, outDir, String(span)], dir);
  } catch (err) {
    log.warn('pdfcpu_split_failed', { error: (err && err.message) || String(err) });
    throw new Error(pdfcpuError(err, baseName(target), 'split'));
  }
  const outputs = fs
    .readdirSync(outDir)
    .filter((f) => f.toLowerCase().endsWith('.pdf'))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    .map((f) => path.join(outDir, f));
  if (!outputs.length) throw new Error(`Could not split "${baseName(target)}"; no PDFs were written.`);
  return { ok: true, outputDir: outDir, outputs, count: outputs.length, span };
}

module.exports = {
  qpdfCheck,
  qpdfRepair,
  qpdfDecrypt,
  qpdfLinearize,
  pdfcpuWatermark,
  pdfcpuEncrypt,
  pdfcpuDecrypt,
  pdfcpuBookmarks,
  pdfcpuMerge,
  pdfcpuSplit,
};
