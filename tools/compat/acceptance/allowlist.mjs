// The allowlist of intended differences: a JSON file the slice that makes them writes, each entry naming exactly
// what may differ and why (container-blocks §6.1). Format:
//
//   { "entries": [
//     { "kind": "tests", "file": "test/content/site-blocks.test.js", "test": "a link in a list item is refused",
//       "reason": "links in lists are valid now" },
//     { "kind": "tests", "file": "test/content/block-fields-spec.test.js", "fingerprint": "0123456789abcdef",
//       "reason": "the shared quote fixture gains a link" },
//     { "kind": "page.body", "site": "my-site", "key": "news/today.md", "reason": "…" },
//     { "kind": "page.diagnostics", "site": "my-site", "key": "news/*", "code": "REFERENCE_UNKNOWN",
//       "reason": "an unknown reference is an error" }
//   ] }
//
// Every entry has a `kind` (compare.mjs, tests.mjs) and a `reason`; `change` may restrict it to one change.
// - `tests`: the exact `file`, and either the exact `test` name or the `fingerprint` the report prints for a
//   reviewed change outside the tests (or of a file that is not a test source). A deleted test or file is never
//   allowed.
// - every other kind: the exact `site` and `key`. Only the diagnostics kinds (`page.diagnostics`,
//   `site.diagnostics`) may give `key` as a glob (`*` any text, `?` one character), and only together with an
//   exact `code`.
// A difference that no entry matches fails the run, and so does an entry that matches no difference.
import { readFile } from 'node:fs/promises';

const DIAGNOSTIC_KINDS = new Set(['page.diagnostics', 'site.diagnostics']);
const GLOB = /[*?]/;
const KEYS = new Set(['kind', 'reason', 'change', 'site', 'key', 'code', 'file', 'test', 'fingerprint']);

function globPattern(glob) {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escaped.replaceAll('*', '.*').replaceAll('?', '.')}$`, 's');
}

const isText = (value) => typeof value === 'string' && value.trim() !== '';

function testsEntryProblem(entry) {
  if (!isText(entry.file)) return '"file" is required for kind tests';
  if (isText(entry.test) === isText(entry.fingerprint)) return 'give exactly one of "test" and "fingerprint"';
  if (entry.site !== undefined || entry.key !== undefined) return 'kind tests takes "file", not "site" or "key"';
  return null;
}

function otherEntryProblem(entry) {
  if (!isText(entry.site) || GLOB.test(entry.site)) return '"site" must name one site exactly';
  if (!isText(entry.key)) return '"key" is required';
  const globAllowed = DIAGNOSTIC_KINDS.has(entry.kind) && isText(entry.code);
  if (GLOB.test(entry.key) && !globAllowed) return '"key" may be a glob only for diagnostics with a "code"';
  return null;
}

function entryProblem(entry, index) {
  const where = `entries[${index}]`;
  if (typeof entry !== 'object' || entry === null) return `${where} is not an object`;
  const unknown = Object.keys(entry).filter((name) => !KEYS.has(name));
  if (unknown.length > 0) return `${where}: unknown key(s) ${unknown.join(', ')}`;
  if (!isText(entry.kind)) return `${where}: "kind" is required`;
  if (!isText(entry.reason)) return `${where}: "reason" is required`;
  if (entry.change === 'deleted') return `${where}: a deletion cannot be allowed`;
  const problem = entry.kind === 'tests' ? testsEntryProblem(entry) : otherEntryProblem(entry);
  return problem === null ? null : `${where}: ${problem}`;
}

/** The checked entries of an allowlist object. */
export function parseAllowlist(raw) {
  const entries = raw?.entries ?? [];
  if (!Array.isArray(entries)) throw new Error('allowlist: "entries" must be a list');
  const problems = entries.map(entryProblem).filter(Boolean);
  if (problems.length > 0) throw new Error(`allowlist: ${problems.join('; ')}`);
  return entries.map((entry) => ({ entry, key: entry.kind === 'tests' ? null : globPattern(entry.key) }));
}

/** Reads an allowlist file; null: the empty allowlist. */
export async function readAllowlist(file) {
  return parseAllowlist(file === null ? {} : JSON.parse(await readFile(file, 'utf8')));
}

function matchesTests(entry, difference) {
  if (entry.file !== difference.key) return false;
  if (entry.test !== undefined) return entry.test === difference.test;
  return difference.test === null && entry.fingerprint === difference.fingerprint;
}

function matches({ entry, key }, difference) {
  if (difference.change === 'deleted') return false;
  if (entry.kind !== difference.kind) return false;
  if (entry.change !== undefined && entry.change !== difference.change) return false;
  if (entry.kind === 'tests') return matchesTests(entry, difference);
  if (entry.code !== undefined && entry.code !== difference.code) return false;
  return entry.site === difference.site && key.test(difference.key);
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
