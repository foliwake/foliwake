// Small comparison helpers of the acceptance harness: canonical JSON, keyed maps, lists as multisets, and a
// readable excerpt of where two strings part.

/** JSON with sorted object keys: equal for deep-equal values whatever their key order. */
export function canonical(value) {
  return JSON.stringify(value, (key, inner) => {
    if (inner === null || typeof inner !== 'object' || Array.isArray(inner)) return inner;
    return Object.fromEntries(
      Object.keys(inner)
        .sort()
        .map((name) => [name, inner[name]]),
    );
  });
}

/** Walks the keys of two maps in order: `missing(key, 'added'|'removed')` or `same(key, before, after)`. */
export function keyedDiff(before, after, { missing, same }) {
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  for (const key of keys) {
    if (!Object.hasOwn(after, key)) missing(key, 'removed');
    else if (!Object.hasOwn(before, key)) missing(key, 'added');
    else same(key, before[key], after[key]);
  }
}

function counts(list) {
  const counted = new Map();
  for (const value of list) {
    const key = canonical(value);
    const entry = counted.get(key) ?? { value, count: 0 };
    entry.count += 1;
    counted.set(key, entry);
  }
  return counted;
}

function missingFrom(from, other, change, report) {
  for (const [key, { value, count }] of from) {
    const left = count - (other.get(key)?.count ?? 0);
    for (let i = 0; i < left; i++) report(change, value);
  }
}

/** Two lists as multisets (order aside): `report('removed'|'added', value)` once per unmatched item. */
export function listDiff(before, after, report) {
  const a = counts(before ?? []);
  const b = counts(after ?? []);
  missingFrom(a, b, 'removed', report);
  missingFrom(b, a, 'added', report);
}

/** Characters shown on each side of the first difference. */
const CONTEXT = 80;

/** Where two strings (or null) first differ, with a little text around it. */
export function excerpt(before, after) {
  const head = (text) => (text === null ? null : text.slice(0, 2 * CONTEXT));
  if (before === null || after === null) return { before: head(before), after: head(after) };
  let at = 0;
  while (at < before.length && at < after.length && before[at] === after[at]) at++;
  const start = Math.max(0, at - CONTEXT);
  return { at, before: before.slice(start, at + CONTEXT), after: after.slice(start, at + CONTEXT) };
}
