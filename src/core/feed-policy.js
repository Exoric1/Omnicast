'use strict';

/**
 * Update-feed URL policy.
 *
 * A shipped app talks to its update source over HTTPS only. The sole exception
 * is a loopback HTTP address for the local test harness, and that is allowed
 * only when an explicit test override is present. The URL itself is never
 * printed or returned to the window.
 */

const LOOPBACK = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);

function parseUrl(raw) {
  try {
    return new URL(String(raw || '').trim());
  } catch {
    return null;
  }
}

/** True when the address is HTTPS, or loopback HTTP explicitly allowed. */
function isAllowedFeedUrl(raw, { allowLoopbackHttp = false } = {}) {
  const u = parseUrl(raw);
  if (!u) return false;
  if (u.protocol === 'https:') return Boolean(u.hostname);
  if (allowLoopbackHttp && u.protocol === 'http:') return LOOPBACK.has(u.hostname.toLowerCase());
  return false;
}

/** A readable reason without echoing the address. */
function feedPolicyReason(raw, { allowLoopbackHttp = false } = {}) {
  const u = parseUrl(raw);
  if (!u) return 'The update source is not a valid address.';
  if (u.protocol === 'https:') return '';
  if (u.protocol === 'http:' && !allowLoopbackHttp) return 'The update source must use HTTPS.';
  if (u.protocol === 'http:') return 'Plain HTTP is allowed only for a loopback test server.';
  return 'The update source must use HTTPS.';
}

/** Validate and return the normalised URL, or null when refused. */
function safeFeedUrl(raw, opts = {}) {
  if (!isAllowedFeedUrl(raw, opts)) return null;
  const u = parseUrl(raw);
  return u.href;
}

module.exports = { LOOPBACK, isAllowedFeedUrl, feedPolicyReason, safeFeedUrl };
