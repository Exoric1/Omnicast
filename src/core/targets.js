'use strict';

/**
 * Conversion-target rules shared by the window and the tests.
 *
 * A single file may only offer targets that its own format can really reach.
 * A selection of several files may only offer the targets that every file in
 * the selection can reach. That second rule is why a mixed queue never offers
 * a format that would silently leave half the files alone or fail on them.
 */

/** True when this item can really be converted to `ext`. */
function canConvertTo(item, ext) {
  if (!item || !ext || !Array.isArray(item.targets)) return false;
  return item.targets.some((t) => t && t.ext === ext);
}

/**
 * Only the formats every item in the list supports.
 *
 * Returns target objects in the order they first appear. An empty selection
 * returns an empty list; the window uses the format catalogue in that case.
 */
function commonTargets(items) {
  const list = Array.isArray(items) ? items.filter(Boolean) : [];
  if (!list.length) return [];
  const first = Array.isArray(list[0].targets) ? list[0].targets : [];
  const out = [];
  for (const target of first) {
    if (!target || !target.ext) continue;
    if (list.every((item) => canConvertTo(item, target.ext))) out.push(target);
  }
  return out;
}

/** Why a chosen target cannot be used for the whole list (empty string = fine). */
function targetProblem(items, ext) {
  const list = Array.isArray(items) ? items.filter(Boolean) : [];
  if (!list.length) return 'There are no files to convert.';
  if (!ext) return 'Choose a format to convert to.';
  const missing = list.filter((item) => !canConvertTo(item, ext));
  if (!missing.length) return '';
  const names = missing.slice(0, 3).map((item) => item.name || item.path || 'a file');
  return `Cannot convert ${names.join(', ')}${missing.length > 3 ? ` and ${missing.length - 3} more` : ''} to ${String(ext).toUpperCase()}.`;
}

module.exports = { canConvertTo, commonTargets, targetProblem };
