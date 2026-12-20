// The allowlist of intended differences (container-blocks §6.1): a JSON file the slice that changes test
// expectations writes. Only those can be allowed: page HTML, diagnostics, signatures, release records, fields
// and every other compared value must be identical (the kit's digest is excepted on its own, compare.mjs).
// Format:
//
//   { "entries": [
//     { "kind": "tests", "file": "test/content/site-blocks.test.js", "test": "a link in a list item is refused",
//       "reason": "links in lists are valid now" },
//     { "kind": "tests", "file": "test/content/block-fields-spec.test.js", "fingerprint": "0123456789abcdef",
//       "reason": "the shared quote fixture gains a link" }
//   ] }
//
// Each entry names the exact `file`, a `reason`, and exactly one selector: the exact `test` name, or the
// `fingerprint` the report prints for a reviewed change outside the tests (or of a file that is not a test
// source). A deleted test or file is never allowed. A difference that no entry matches fails the run, and so
// does an entry that matches no difference.
import { readFile } from 'node:fs/promises';

const KEYS = new Set(['kind', 'file', 'test', 'fingerprint', 'reason']);
const FINGERPRINT = /^[0-9a-f]{16}$/;

const isText = (value) => typeof value === 'string' && value.trim() !== '';

/** The one selector of an entry, or why it has none. */
function selectorOf(entry) {
  const given = ['test', 'fingerprint'].filter((name) => Object.hasOwn(entry, name));
  if (given.length !== 1) return { problem: 'give exactly one of "test" and "fingerprint"' };
  const [name] = given;
  const value = entry[name];
  if (name === 'test' && !isText(value)) return { problem: '"test" must be a test name' };
  if (name === 'fingerprint' && !(typeof value === 'string' && FINGERPRINT.test(value))) {
    return { problem: '"fingerprint" must be the 16 hex digits the report prints' };
  }
  return { selector: { name, value } };
}

function entryProblem(entry) {
  if (typeof entry !== 'object' || entry === null) return 'is not an object';
  const unknown = Object.keys(entry).filter((name) => !KEYS.has(name));
  if (unknown.length > 0) return `unknown key(s) ${unknown.join(', ')}`;
  if (entry.kind !== 'tests') return 'only test expectations ("kind": "tests") can be allowed';
  if (!isText(entry.reason)) return '"reason" is required';
  if (!isText(entry.file)) return '"file" is required';
  return selectorOf(entry).problem ?? null;
}

/** The checked entries of an allowlist object, each { entry, selector }. */
export function parseAllowlist(raw) {
  const entries = raw?.entries ?? [];
  if (!Array.isArray(entries)) throw new Error('allowlist: "entries" must be a list');
  const problems = entries.map((entry, index) => [index, entryProblem(entry)]).filter(([, problem]) => problem);
  if (problems.length > 0) {
    throw new Error(`allowlist: ${problems.map(([index, problem]) => `entries[${index}] ${problem}`).join('; ')}`);
  }
  return entries.map((entry) => ({ entry, selector: selectorOf(entry).selector }));
}

/** Reads an allowlist file; null: the empty allowlist. */
export async function readAllowlist(file) {
  return parseAllowlist(file === null ? {} : JSON.parse(await readFile(file, 'utf8')));
}

function matches({ entry, selector }, difference) {
  if (difference.kind !== 'tests' || difference.change === 'deleted') return false;
  if (entry.file !== difference.key) return false;
  if (selector.name === 'test') return difference.test === selector.value;
  return difference.test === null && difference.fingerprint === selector.value;
}

/** Splits differences into allowed and not, and lists the entries that matched nothing. */
export function applyAllowlist(differences, allowlist) {
  const used = new Set();
  const allowed = [];
  const failing = [];
  for (const difference of differences) {
    const match = allowlist.find((compiled) => matches(compiled, difference));
    if (match === undefined) failing.push(difference);
    else {
      used.add(match);
      allowed.push({ ...difference, reason: match.entry.reason });
    }
  }
  const unused = allowlist.filter((compiled) => !used.has(compiled)).map((compiled) => compiled.entry);
  return { allowed, failing, unused };
}
