'use strict';

/**
 * Stat-keyed LRU cache for expensive, repeatable file inspections.
 *
 * An entry is valid only while the file's size, modification time, change time
 * and inode are unchanged. A missing or unreadable file is never cached, and a
 * scan is not cached if the file changed while it was being read.
 */

const fsp = require('fs/promises');

function clone(value) {
  if (value == null || typeof value !== 'object') return value;
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value));
  }
}

function signature(filePath, stat) {
  return [filePath, stat.size, stat.mtimeMs, stat.ctimeMs, stat.ino].join('|');
}

class StatCache {
  constructor({ max = 100, cloneValues = true } = {}) {
    this.max = Math.max(1, Number(max) || 100);
    this.cloneValues = cloneValues !== false;
    this.map = new Map();
    this.hits = 0;
    this.misses = 0;
    this.skipped = 0;
  }

  /** Current entries, newest use first (for stats and tests). */
  stats() {
    return {
      size: this.map.size,
      max: this.max,
      hits: this.hits,
      misses: this.misses,
      skipped: this.skipped,
      keys: [...this.map.keys()],
    };
  }

  clear() {
    this.map.clear();
  }

  delete(key) {
    return this.map.delete(key);
  }

  async getOrCompute(key, compute) {
    let stat;
    try {
      stat = await fsp.stat(key);
    } catch {
      this.map.delete(key);
      this.misses += 1;
      this.skipped += 1;
      return clone(await compute(key, null));
    }

    const sig = signature(key, stat);
    const hit = this.map.get(key);
    if (hit && hit.sig === sig) {
      this.hits += 1;
      // Refresh LRU position.
      this.map.delete(key);
      this.map.set(key, hit);
      return this.cloneValues ? clone(hit.value) : hit.value;
    }

    this.misses += 1;
    const value = await compute(key, stat);
    // Only cache when the file still has the exact signature after the scan.
    try {
      const after = await fsp.stat(key);
      if (signature(key, after) === sig) {
        this.map.delete(key);
        this.map.set(key, { sig, value });
        while (this.map.size > this.max) {
          const oldest = this.map.keys().next().value;
          this.map.delete(oldest);
        }
      }
    } catch {
      this.map.delete(key);
    }
    return clone(value);
  }
}

/** Wrap an async inspect(filePath) function with the cache. */
function createInspectCache(compute, options = {}) {
  const cache = new StatCache(options);
  return {
    inspectFile(filePath) {
      return cache.getOrCompute(String(filePath), compute);
    },
    clear() {
      cache.clear();
    },
    stats() {
      return cache.stats();
    },
    cache,
  };
}

module.exports = { StatCache, createInspectCache, signature };
