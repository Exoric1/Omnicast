'use strict';

/**
 * Running several conversions at once, without letting one of them take the
 * batch down.
 *
 * The rules this file exists to keep:
 *   - a failing file never stops the queue (its error is recorded and the next
 *     worker picks up the next job);
 *   - the number of files in flight is the user's choice, from 1 to 8;
 *   - a cancel really stops work: the signal is passed to every engine, which
 *     kills its child process, and no new jobs start;
 *   - a failure that could be a wobble is retried once, by itself, before it is
 *     reported — but a refusal is never retried, because it will refuse again.
 */

const fsp = require('fs/promises');
const path = require('path');

const { convertJob } = require('./convert');
const log = require('./log');

/** Errors that are answers, not accidents: retrying them wastes the user's time. */
const REFUSAL_CODES = new Set([
  'UNSUPPORTED',
  'SAME_FORMAT',
  'UNKNOWN_SOURCE',
  'DAMAGED',
  'SKIP_EXISTING',
  'MISSING',
  'UNREADABLE',
]);

const MAX_CONCURRENCY = 8;

function clampConcurrency(n) {
  const value = Number(n);
  if (!Number.isFinite(value)) return 2;
  return Math.min(MAX_CONCURRENCY, Math.max(1, Math.round(value)));
}

/**
 * Run a batch.
 *
 * @param {object[]} jobs                     [{ id, inputPath, targetFormat, options, ... }]
 * @param {object}   ctx
 * @param {number}   [ctx.concurrency]        files in flight at once
 * @param {AbortSignal} [ctx.signal]
 * @param {(job: object, fraction: number, note: string, info: object) => void} [ctx.onProgress]
 * @param {(result: object) => void} [ctx.onItem]      called as each file finishes
 * @param {boolean}  [ctx.retry]              retry a non-refusal failure once (default true)
 * @param {boolean}  [ctx.stopOnError]
 * @returns {Promise<{results: object[], summary: object}>}
 */
async function runBatch(jobs, ctx = {}) {
  const list = Array.isArray(jobs) ? jobs : [];
  const concurrency = clampConcurrency(ctx.concurrency);
  const retry = ctx.retry !== false;
  const started = Date.now();

  const results = new Array(list.length);
  let next = 0;
  let stopped = false;
  let active = 0;

  const emit = (job, fraction, note, info) => {
    try {
      ctx.onProgress?.(job, fraction, note, info);
    } catch {
      /* the UI going away must not stop a conversion */
    }
  };

  async function worker() {
    while (true) {
      if (stopped || ctx.signal?.aborted) return;
      const index = next;
      next += 1;
      if (index >= list.length) return;
      const job = list[index];
      active += 1;

      results[index] = await runOne(job, { ...ctx, emit, retry, started, index });
      active -= 1;

      try {
        ctx.onItem?.(results[index]);
      } catch {
        /* ignore */
      }

      if (!results[index].ok && !results[index].cancelled && ctx.stopOnError) {
        stopped = true;
        return;
      }
      if (ctx.signal?.aborted) return;
    }
  }

  const workers = [];
  for (let i = 0; i < Math.min(concurrency, list.length); i += 1) workers.push(worker());
  await Promise.all(workers);

  // Jobs that never started because of a stop are reported, not silently lost.
  // They stay in the queue as ready files, so they are marked separately from
  // work that was actually running when the user stopped the batch.
  const aborted = Boolean(ctx.signal?.aborted);
  for (let i = 0; i < list.length; i += 1) {
    if (!results[i]) {
      results[i] = {
        job: list[i],
        ok: false,
        cancelled: true,
        notStarted: true,
        error: aborted ? 'Stopped before it started.' : 'Cancelled before it started.',
        code: 'CANCELLED',
      };
      if (!aborted) {
        try {
          ctx.onItem?.(results[i]);
        } catch {
          /* ignore */
        }
      }
    }
  }

  const summary = summarise(results, Date.now() - started);
  log.timing('batch', summary.elapsedMs, {
    total: summary.total,
    done: summary.done,
    failed: summary.failed,
    skipped: summary.skipped,
    cancelled: summary.cancelled,
    finished: summary.finished,
    left: summary.left,
  });
  return { results, summary };
}

/** One job, with the single automatic retry. */
async function runOne(job, ctx) {
  const attempt = async (n) => {
    const t0 = Date.now();
    let lastFraction = 0;
    let lastAt = t0;

    try {
      const res = await convertJob(job, {
        signal: ctx.signal,
        host: ctx.host,
        onScratch: ctx.onScratch,
        onProgress: (fraction, note, info) => {
          const clamped = Math.max(0, Math.min(1, Number(fraction) || 0));
          lastFraction = clamped;
          const now = Date.now();
          const elapsed = now - t0;
          // Speed and time-left are derived here, once, so every engine gets
          // them without having to know anything about the UI.
          const speed = info?.speed || null;
          const etaMs = clamped > 0.02 && clamped < 1 ? Math.round((elapsed / clamped) * (1 - clamped)) : null;
          const bytesPerSecond =
            !speed && clamped > 0.02 && job.size ? (job.size * clamped) / Math.max(0.2, elapsed / 1000) : null;
          ctx.emit(job, clamped, note, {
            speed,
            etaMs,
            elapsedMs: elapsed,
            bytesPerSecond,
            attempt: n,
            stalled: now - lastAt > 15000,
          });
          lastAt = now;
        },
      });

      const elapsedMs = Date.now() - t0;
      log.timing('conversion_job', elapsedMs, {
        target: job?.targetFormat || '',
        attempt: n,
        ok: true,
        engineCount: res.plan?.length || 0,
      });
      return {
        job,
        ok: true,
        outputs: res.outputs,
        primary: res.primary,
        bytes: res.bytes,
        plan: res.plan,
        elapsedMs,
        attempt: n,
      };
    } catch (err) {
      const cancelled = Boolean(ctx.signal?.aborted) || err.name === 'AbortError' || err.code === 'ABORT_ERR';
      const elapsedMs = Date.now() - t0;
      if (!cancelled && err.code !== 'SKIP_EXISTING') {
        log.warn('conversion_job_failed', {
          target: job?.targetFormat || '',
          code: err.code || 'ERROR',
          attempt: n,
          elapsedMs,
          error: err.message || 'Conversion failed.',
        });
      }
      return {
        job,
        ok: false,
        skipped: err.code === 'SKIP_EXISTING',
        error: err.message || 'Conversion failed.',
        code: err.code || 'ERROR',
        cancelled,
        elapsedMs,
        attempt: n,
        fraction: lastFraction,
      };
    }
  };

  const first = await attempt(1);
  if (first.ok || first.cancelled || !ctx.retry || REFUSAL_CODES.has(first.code)) return first;

  // One quiet retry: a busy disk or a locked file often clears by itself.
  ctx.emit(job, 0, 'Retrying…', { speed: null, etaMs: null, elapsedMs: 0, retrying: true, attempt: 2 });
  const second = await attempt(2);
  second.retried = true;
  return second;
}

function summarise(results, elapsedMs) {
  const count = (fn) => results.filter(fn).length;
  const done = count((r) => r.ok);
  const failed = count((r) => !r.ok && !r.cancelled && !r.skipped);
  const skipped = count((r) => r.skipped);
  const cancelled = count((r) => !r.ok && r.cancelled);
  return {
    total: results.length,
    done,
    failed,
    skipped,
    // Stopped files are neither finished nor failed: they return to the queue.
    cancelled,
    notStarted: count((r) => !r.ok && r.cancelled && r.notStarted),
    finished: done + failed + skipped,
    left: cancelled,
    retried: count((r) => r.retried && r.ok),
    elapsedMs,
  };
}

/**
 * Write the failure log next to the results.
 *
 * Plain text, one block per failure, so it can be read in Notepad and quoted in
 * a bug report without any tooling.
 *
 * @param {string} file
 * @param {{summary: object, results: object[], startedAt?: number, label?: string}} data
 * @returns {Promise<string|null>} the path written, or null when nothing failed
 */
async function writeFailureLog(file, data) {
  const failures = (data.results || []).filter((r) => !r.ok && !r.cancelled && !r.skipped);
  if (!failures.length) return null;

  const when = new Date(data.startedAt || Date.now());
  const lines = [
    'Omnicast — files that did not convert',
    `Written: ${when.toISOString()}`,
    data.label ? `Batch: ${data.label}` : null,
    `Files: ${data.summary?.total ?? failures.length} · converted ${data.summary?.done ?? 0} · failed ${failures.length}`,
    '',
  ].filter((l) => l !== null);

  failures.forEach((r, i) => {
    lines.push(`${i + 1}. ${r.job?.inputPath || r.job?.name || '(unknown file)'}`);
    lines.push(`   target: ${r.job?.targetFormat || '?'}`);
    lines.push(`   error:  ${String(r.error || 'unknown').replace(/\r?\n/g, '\n           ')}`);
    if (r.retried) lines.push('   retried once');
    lines.push('');
  });

  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, `${lines.join('\n')}\n`, 'utf8');
  return file;
}

module.exports = { runBatch, summarise, writeFailureLog, clampConcurrency, MAX_CONCURRENCY, REFUSAL_CODES };
