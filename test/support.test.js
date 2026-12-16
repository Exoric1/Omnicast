'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('fs/promises');
const fs = require('fs');
const os = require('os');
const path = require('path');

const log = require('../src/core/log');
const { StatCache, createInspectCache } = require('../src/core/cache');
const {
  validateJobsPayload,
  validateToolPayload,
  validateScanFolderPayload,
  cleanPath,
} = require('../src/core/validate');
const { isAllowedFeedUrl, feedPolicyReason, safeFeedUrl } = require('../src/core/feed-policy');

async function tmpDir() {
  return fsp.mkdtemp(path.join(os.tmpdir(), 'omnicast-support-'));
}

test('log redacts URLs, paths, tokens and private names', () => {
  const raw =
    'Failed at https://github.com/Exoric1/Omnicast/releases/download/x for C:\\Users\\Ryan\\secret.txt and /home/ryan/private.txt, token=' + 'ghp_' + 'abc123' + ' email a@b.com';
  const safe = log.redact(raw);
  assert.ok(!/github/i.test(safe));
  assert.ok(!/Exoric1/i.test(safe));
  assert.ok(!/ghp_/i.test(safe));
  assert.ok(!/a@b\.com/i.test(safe));
  assert.ok(!/Ryan/i.test(safe));
  assert.ok(safe.includes('<url>'));
  assert.ok(safe.includes('<path>'));
});

test('log writes rotated files and never writes secrets or raw contents', async () => {
  const dir = await tmpDir();
  try {
    log.configure({ dir, maxBytes: 4096 });
    log.info('startup', { version: '1.4.0' });
    for (let i = 0; i < 80; i += 1) {
      log.error('conversion_failed', {
        message: 'failed at https://example.com/x for /Users/private/file.txt token=secret123',
        count: i,
      });
    }
    log.timing('conversion', 123.4, { from: 'png', to: 'jpg', ok: true });
    const files = log.listFiles();
    assert.ok(files.length >= 2, 'a rotated generation was created');
    assert.ok(files.some((f) => f.name.endsWith('.1')));
    const tail = log.readTail(100000) + fs.readFileSync(path.join(dir, 'omnicast.log.1'), 'utf8');
    assert.ok(!/example\.com/.test(tail));
    assert.ok(!/secret123/.test(tail));
    assert.ok(!/\/Users\/private/.test(tail));
    assert.match(tail, /conversion/);
    assert.match(tail, /elapsedMs=123/);

    assert.equal(log.clear(), true);
    assert.equal(log.readTail(), '');
  } finally {
    log.configure({ dir: null });
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('inspection cache hits unchanged files and misses changed or missing files', async () => {
  const dir = await tmpDir();
  try {
    const file = path.join(dir, 'sample.txt');
    await fsp.writeFile(file, 'one');
    let calls = 0;
    const cache = createInspectCache(async (p) => {
      calls += 1;
      const text = await fsp.readFile(p, 'utf8');
      return { path: p, text, calls };
    });
    const first = await cache.inspectFile(file);
    const second = await cache.inspectFile(file);
    assert.equal(first.text, 'one');
    assert.equal(second.text, 'one');
    assert.equal(calls, 1);
    assert.equal(cache.stats().hits, 1);

    // Returned objects are copies, so callers cannot poison the cached value.
    second.text = 'mutated';
    assert.equal((await cache.inspectFile(file)).text, 'one');

    await fsp.writeFile(file, 'two changed content');
    const changed = await cache.inspectFile(file);
    assert.equal(changed.text, 'two changed content');
    assert.equal(calls, 2);

    await fsp.rm(file);
    let missingCalls = 0;
    const missingCache = createInspectCache(async () => {
      missingCalls += 1;
      return { missing: true };
    });
    await missingCache.inspectFile(file);
    await missingCache.inspectFile(file);
    assert.equal(missingCalls, 2, 'missing files are not cached');
    assert.equal(missingCache.stats().size, 0);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('stat cache evicts least recently used entries and clears', async () => {
  const dir = await tmpDir();
  try {
    const cache = new StatCache({ max: 2 });
    for (const name of ['a', 'b', 'c']) {
      const file = path.join(dir, name);
      await fsp.writeFile(file, name);
      await cache.getOrCompute(file, async () => ({ name }));
    }
    assert.equal(cache.stats().size, 2);
    assert.ok(!cache.stats().keys.includes(path.join(dir, 'a')));
    cache.clear();
    assert.equal(cache.stats().size, 0);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('conversion payload validation rejects bad paths, formats and shapes', () => {
  const goodPath = path.resolve('sample.png');
  const good = validateJobsPayload({
    jobs: [
      {
        id: 1,
        inputPath: goodPath,
        targetFormat: 'jpg',
        outputDir: path.resolve('out'),
        conflictPolicy: 'rename',
        options: { quality: 80, remove: true, name: 'ok' },
      },
    ],
    concurrency: 99,
    failureLogDir: '',
  });
  assert.equal(good.jobs.length, 1);
  assert.equal(good.jobs[0].outputDir, path.resolve('out'));
  assert.equal(good.concurrency, 8);
  assert.equal(good.failureLogDir, '');

  assert.throws(() => validateJobsPayload(null), /not an object/i);
  assert.throws(() => validateJobsPayload({ jobs: 'nope' }), /list/i);
  assert.throws(() => validateJobsPayload({ jobs: [{ inputPath: 'relative.png', targetFormat: 'jpg' }] }), /absolute/i);
  assert.throws(
    () => validateJobsPayload({ jobs: [{ inputPath: goodPath, targetFormat: 'exe' }] }),
    /known format/i
  );
  assert.throws(
    () => validateJobsPayload({ jobs: [{ inputPath: goodPath, targetFormat: 'jpg', conflictPolicy: 'delete' }] }),
    /conflictPolicy/i
  );
  assert.throws(
    () => validateJobsPayload({ jobs: [{ inputPath: goodPath, targetFormat: 'jpg', options: { nested: { a: 1 } } }] }),
    /unsupported value/i
  );
  assert.throws(() => cleanPath('x\0y'), /absolute|invalid/i);
});

test('tool and folder payload validation strips dangerous keys and checks paths', () => {
  const clean = validateToolPayload(
    JSON.parse(
      JSON.stringify({
        path: path.resolve('doc.pdf'),
        paths: [path.resolve('a.pdf'), path.resolve('b.pdf')],
        runId: 'tool-1',
        __proto__: { polluted: true },
      })
    )
  );
  assert.equal(clean.runId, 'tool-1');
  assert.equal(clean.paths.length, 2);
  assert.equal({}.polluted, undefined);
  assert.throws(() => validateToolPayload({ path: 'relative.pdf' }), /absolute/i);
  assert.throws(() => validateToolPayload({ paths: 'not-a-list' }), /list/i);
  assert.throws(() => validateToolPayload('nope'), /object/i);

  const scan = validateScanFolderPayload({ dir: path.resolve('folder'), target: 'pdf', keepTree: false });
  assert.equal(scan.dir, path.resolve('folder'));
  assert.equal(scan.target, 'pdf');
  assert.equal(scan.keepTree, false);
  assert.equal(scan.recursive, true);
  assert.throws(() => validateScanFolderPayload({ dir: path.resolve('folder'), target: 'exe' }), /known format/i);
});

test('update feed policy requires HTTPS and allows loopback HTTP only for tests', () => {
  assert.equal(isAllowedFeedUrl('https://updates.example.org/releases/'), true);
  assert.equal(isAllowedFeedUrl('http://updates.example.org/releases/'), false);
  assert.equal(isAllowedFeedUrl('http://127.0.0.1:8973/'), false);
  assert.equal(isAllowedFeedUrl('http://127.0.0.1:8973/', { allowLoopbackHttp: true }), true);
  assert.equal(isAllowedFeedUrl('http://localhost:8973/', { allowLoopbackHttp: true }), true);
  assert.equal(isAllowedFeedUrl('http://10.0.0.2:8973/', { allowLoopbackHttp: true }), false);
  assert.equal(isAllowedFeedUrl('ftp://example.org/'), false);
  assert.equal(isAllowedFeedUrl('not a url'), false);
  assert.match(feedPolicyReason('http://example.org/'), /HTTPS/i);
  assert.equal(safeFeedUrl('https://example.org/feed'), 'https://example.org/feed');
  assert.equal(safeFeedUrl('http://example.org/feed'), null);
});
