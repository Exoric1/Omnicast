'use strict';

/**
 * Headless mode.
 *
 *   omnicast --in <file|folder> --to <format> --out <folder> [--preset name]
 *
 * Runs without a window and exits with a code a script can branch on. Nothing
 * here opens the queue: a folder becomes a list of jobs, the same runner the
 * window uses executes them, and the only output is a summary, an optional
 * failure log, and the exit code.
 *
 * Exit codes:
 *   0  everything converted
 *   1  at least one file failed
 *   2  the arguments do not make sense
 *   3  that conversion is not supported
 *   4  the input path does not exist
 *   5  no preset with that name
 */

const fs = require('fs');
const path = require('path');

const F = require('../core/formats');
const presets = require('../core/presets');
const { inspect } = require('../core/convert');
const { planFolder } = require('../core/folder');
const { runBatch, writeFailureLog } = require('../core/batch');

const EXIT = { OK: 0, FAILED: 1, USAGE: 2, REFUSED: 3, MISSING: 4, NO_PRESET: 5 };

const USAGE = `Omnicast — convert without opening a window

  omnicast --in <file|folder> --to <format> --out <folder> [options]

  --in        file or folder to convert (a folder is walked)
  --to        target format, e.g. mp4, png, mp3, pdf
  --out       folder for results (default: beside each original)
  --preset    a saved or built-in preset name, which sets the options too
  --overwrite replace existing files instead of keeping both
  --no-subfolders  flatten a folder instead of keeping its tree
  --skip-existing  leave out files whose result is already there
  --help      this text

Exit codes: 0 converted, 1 some failed, 2 bad arguments, 3 not supported,
            4 input missing, 5 no such preset.`;

/** True when this launch is a command-line run rather than the window. */
function isCliLaunch(argv) {
  if (argv.some((a) => a === '--in' || a === '-i' || a.startsWith('--in='))) return true;
  return argv.includes('--help') || argv.includes('-h');
}

function argValue(argv, name, short) {
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === name || (short && a === short)) return argv[i + 1] ?? null;
    if (a.startsWith(`${name}=`)) return a.slice(name.length + 1);
  }
  return null;
}

function hasFlag(argv, name) {
  return argv.includes(name);
}

/** Parse the arguments into something the runner understands. */
function parseArgs(argv) {
  const inPath = argValue(argv, '--in', '-i');
  const to = (argValue(argv, '--to', '-t') || '').toLowerCase().replace(/^\./, '');
  const out = argValue(argv, '--out', '-o');
  const presetName = argValue(argv, '--preset', '-p');

  return {
    inPath,
    to,
    out,
    presetName,
    overwrite: hasFlag(argv, '--overwrite'),
    keepTree: !hasFlag(argv, '--no-subfolders'),
    skipExisting: hasFlag(argv, '--skip-existing'),
    help: hasFlag(argv, '--help') || hasFlag(argv, '-h'),
  };
}

/**
 * Run a command-line conversion.
 *
 * @param {object} opts
 * @param {string[]} opts.argv
 * @param {object} opts.host          Electron-side helpers (the print engine)
 * @param {object[]} [opts.presets]   stored presets (built-ins are added here)
 * @param {(line: string) => void} [opts.write]
 * @returns {Promise<number>} exit code
 */
async function run(opts) {
  const write = opts.write || ((line) => process.stdout.write(`${line}\n`));
  const args = parseArgs(opts.argv);

  if (args.help && !args.inPath) {
    write(USAGE);
    return EXIT.OK;
  }
  if (!args.inPath) {
    write('Omnicast: --in is required.\n');
    write(USAGE);
    return EXIT.USAGE;
  }
  if (!args.to && !args.presetName) {
    write('Omnicast: --to or --preset is required.\n');
    write(USAGE);
    return EXIT.USAGE;
  }

  const available = presets.list(opts.presets || []);
  const preset = args.presetName ? presets.find(available, args.presetName) : null;
  if (args.presetName && !preset) {
    write(`Omnicast: no preset called "${args.presetName}". Known presets: ${available.map((p) => p.name).join(', ')}.`);
    return EXIT.NO_PRESET;
  }

  const target = (preset && preset.target) || args.to;
  if (!F.isFormat(target)) {
    write(`Omnicast: "${target}" is not a format this app writes.`);
    return EXIT.USAGE;
  }

  const input = path.resolve(args.inPath);
  if (!fs.existsSync(input)) {
    write(`Omnicast: ${input} does not exist.`);
    return EXIT.MISSING;
  }

  const options = { ...(preset ? presets.cleanOptions(preset.options) : {}) };
  const conflictPolicy = args.overwrite ? 'overwrite' : 'rename';

  const stat = fs.statSync(input);
  const startedAt = Date.now();
  let jobs = [];
  let skipped = [];

  if (stat.isDirectory()) {
    const plan = await planFolder(
      {
        root: input,
        target,
        outputDir: args.out ? path.resolve(args.out) : input,
        keepTree: args.keepTree,
        skipExisting: args.skipExisting,
      },
      inspect
    );
    jobs = plan.jobs;
    skipped = plan.skipped;
    if (plan.truncated) write('Omnicast: the folder holds more files than one run handles (5000); the rest were left out.');
  } else {
    const info = inspect(input);
    if (!info.format) {
      write(`Omnicast: ${info.error || 'this file type was not recognised.'}`);
      return EXIT.REFUSED;
    }
    if (!info.targets.some((t) => t.ext === target)) {
      write(`Omnicast: ${info.formatLabel || info.format} cannot be converted to ${target}.`);
      return EXIT.REFUSED;
    }
    jobs = [
      {
        inputPath: input,
        inputFormat: info.format,
        targetFormat: target,
        outputDir: args.out ? path.resolve(args.out) : undefined,
        name: path.basename(input),
        size: stat.size,
      },
    ];
  }

  if (!jobs.length) {
    write(`Nothing to convert. ${skipped.length} file${skipped.length === 1 ? '' : 's'} were left alone.`);
    for (const s of skipped.slice(0, 10)) write(`  skipped ${s.name}: ${s.reason}`);
    return EXIT.OK;
  }

  write(`Converting ${jobs.length} file${jobs.length === 1 ? '' : 's'} to ${target}${preset ? ` with the "${preset.name}" preset` : ''}…`);

  const { results, summary } = await runBatch(jobs, {
    concurrency: 2,
    host: opts.host,
    retry: true,
    onProgress: (job, fraction, note) => {
      if (!process.stdout.isTTY) return;
      write(`  ${Math.round(fraction * 100)}%  ${job.name || job.inputPath}${note ? `  ${note}` : ''}`);
    },
    onItem: (r) => {
      if (r.ok) write(`  ok    ${r.job.name || r.job.inputPath} → ${r.outputs.map((o) => path.basename(o)).join(', ')}`);
      else if (!r.cancelled) write(`  FAIL  ${r.job.name || r.job.inputPath}: ${r.error}`);
    },
  });

  const failures = results.filter((r) => !r.ok && !r.cancelled);
  if (failures.length) {
    const dir = args.out ? path.resolve(args.out) : stat.isDirectory() ? input : path.dirname(input);
    const logPath = await writeFailureLog(path.join(dir, 'omnicast-failures.txt'), {
      results,
      summary,
      startedAt,
      label: `${input} → ${target}`,
    }).catch(() => null);
    if (logPath) write(`Failure log: ${logPath}`);
  }

  const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
  write(
    `Done in ${seconds}s: ${summary.done} converted, ${skipped.length} skipped, ${summary.failed} failed.`
  );
  for (const s of skipped.slice(0, 10)) write(`  skipped ${s.name}: ${s.reason}`);

  return summary.failed > 0 ? EXIT.FAILED : EXIT.OK;
}

module.exports = { run, parseArgs, isCliLaunch, USAGE, EXIT };
