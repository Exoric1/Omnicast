'use strict';

/**
 * Watch folder.
 *
 * One folder, one preset: anything dropped into it is converted, and the count
 * of what has been handled is kept. The rules that make this safe:
 *
 *   - a file is only picked up once it has stopped growing, because a copy or a
 *     download creates a file long before it is complete;
 *   - results written into the same folder are ignored, so the folder cannot
 *     feed on its own output;
 *   - each file is converted once per appearance (remembered by name + size +
 *     modified time), so a rename is noticed and a repeated event is not;
 *   - a failure is reported and counted, never retried in a loop.
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');

const { inspect } = require('../core/convert');
const { convertJob } = require('../core/convert');
const presets = require('../core/presets');

const SETTLE_MS = 1200; // a file must look the same for this long

class Watcher {
  /**
   * @param {object} opts
   * @param {(event: object) => void} [opts.onEvent]  forwarded to the window
   * @param {(count: number) => void} [opts.onHandled]  persists the count
   */
  constructor(opts = {}) {
    this.onEvent = opts.onEvent || (() => {});
    this.onHandled = opts.onHandled || (() => {});
    this.dir = '';
    this.preset = null;
    this.enabled = false;
    this.handled = 0;
    this.failed = 0;
    this.watcher = null;
    this.timer = null;
    this.busy = false;
    this.queue = [];
    this.seen = new Map();
    this.lastResult = null;
  }

  status() {
    return {
      enabled: this.enabled,
      dir: this.dir,
      preset: this.preset ? this.preset.name : '',
      presetId: this.preset ? this.preset.id : '',
      handled: this.handled,
      failed: this.failed,
      watching: Boolean(this.watcher),
      last: this.lastResult,
      queued: this.queue.length,
    };
  }

  /**
   * Start watching. Safe to call again with new settings.
   * @param {{dir: string, preset: object, handled?: number}} config
   */
  start(config) {
    this.stop();
    if (!config || !config.dir || !config.preset) return this.status();

    this.dir = path.resolve(config.dir);
    this.preset = config.preset;
    this.handled = Number(config.handled) || 0;
    this.failed = 0;
    this.enabled = true;
    this.seen.clear();

    try {
      this.watcher = fs.watch(this.dir, { recursive: true, persistent: false }, (_event, filename) => {
        if (!filename) return;
        const full = path.join(this.dir, String(filename));
        if (this.isOwnOutput(full)) return;
        this.schedule();
      });
      this.watcher.on('error', (err) => {
        this.onEvent({ type: 'watch-error', error: err.message });
      });
    } catch (err) {
      this.enabled = false;
      this.watcher = null;
      this.onEvent({ type: 'watch-error', error: err.message });
    }

    // Anything already sitting in the folder is handled too, so switching the
    // watch on does something useful straight away.
    this.schedule();
    return this.status();
  }

  stop() {
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        /* already closed */
      }
    }
    this.watcher = null;
    clearTimeout(this.timer);
    this.timer = null;
    this.enabled = false;
    this.queue = [];
    return this.status();
  }

  /** A file this app just wrote is not new work. */
  isOwnOutput(file) {
    if (!this.preset) return false;
    return file.toLowerCase().endsWith(`.${this.preset.target}`);
  }

  schedule() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.scan().catch(() => {});
    }, 350);
  }

  /** Look for files that are complete and not yet handled. */
  async scan() {
    if (!this.enabled || this.busy) return;
    this.busy = true;
    try {
      const found = [];
      await this.walkDir(this.dir, found, 0);

      for (const file of found) {
        let stat;
        try {
          stat = await fsp.stat(file);
        } catch {
          continue;
        }
        if (!stat.isFile() || stat.size === 0) continue;
        // Still being written: wait for the next pass.
        if (Date.now() - stat.mtimeMs < SETTLE_MS) {
          this.schedule();
          continue;
        }
        const key = `${file}|${stat.size}|${Math.round(stat.mtimeMs)}`;
        if (this.seen.has(key)) continue;
        this.seen.set(key, Date.now());
        this.queue.push({ path: file, key });
      }

      while (this.queue.length && this.enabled) {
        const next = this.queue.shift();
        await this.handle(next).catch(() => {});
      }
    } finally {
      this.busy = false;
    }
  }

  async walkDir(dir, out, depth) {
    if (depth > 6 || out.length > 500) return;
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name.startsWith('~$')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await this.walkDir(full, out, depth + 1);
      else if (entry.isFile() && !this.isOwnOutput(full)) out.push(full);
    }
  }

  /** Convert one file with the watched preset. */
  async handle(entry) {
    const info = inspect(entry.path);
    const name = path.basename(entry.path);

    if (!info.format || !info.targets.some((t) => t.ext === this.preset.target)) {
      this.failed += 1;
      this.lastResult = { name, ok: false, error: `${info.formatLabel || 'This file'} cannot become ${this.preset.target}.` };
      this.onEvent({ type: 'watch-skipped', name, error: this.lastResult.error, status: this.status() });
      return;
    }

    this.onEvent({ type: 'watch-start', name, status: this.status() });
    try {
      const res = await convertJob(
        {
          inputPath: entry.path,
          inputFormat: info.format,
          targetFormat: this.preset.target,
          outputDir: path.dirname(entry.path),
          conflictPolicy: 'rename',
          options: presets.cleanOptions(this.preset.options),
        },
        { onProgress: () => {} }
      );
      this.handled += 1;
      this.lastResult = { name, ok: true, output: res.primary };
      this.onHandled(this.handled);
      this.onEvent({
        type: 'watch-done',
        name,
        output: res.primary,
        status: this.status(),
      });
    } catch (err) {
      this.failed += 1;
      this.lastResult = { name, ok: false, error: err.message };
      this.onEvent({ type: 'watch-failed', name, error: err.message, status: this.status() });
    }
  }
}

module.exports = { Watcher };
