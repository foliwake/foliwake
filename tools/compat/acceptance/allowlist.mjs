// The allowlist of intended differences: a JSON file the slice that makes them writes, each entry naming what
// may differ and why (container-blocks §6.1). Format:
//
//   { "entries": [
//     { "kind": "tests", "key": "test/content/site-blocks.test.js", "reason": "a link in a list item is valid" },
//     { "kind": "page.diagnostics", "site": "gaiare-lessons", "key": "ge/*", "code": "REFERENCE_UNKNOWN",
//       "reason": "an unknown reference is an error" }
//   ] }
//
// `kind` is required (compare.mjs, tests.mjs); `site` and `key` are globs (`*` any text, `?` one character;
// both default to `*`); `code` must equal the diagnostic code when given; `reason` is required. A difference
// that no entry matches fails the run, and so does an entry that matches no difference.
import { readFile } from 'node:fs/promises';

const MATCHERS = ['site', 'key'];

function globPattern(glob) {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escaped.replaceAll('*', '.*').replaceAll('?', '.')}$`, 's');
}

function entryProblem(entry, index) {
  const where = `entries[${index}]`;
  if (typeof entry !== 'object' || entry === null) return `${where} is not an object`;
  if (typeof entry.kind !== 'string' || entry.kind === '') return `${where}: "kind" is required`;
  if (typeof entry.reason !== 'string' || entry.reason.trim() === '') return `${where}: "reason" is required`;
  for (const name of [...MATCHERS, 'code']) {
    if (entry[name] !== undefined && typeof entry[name] !== 'string') return `${where}: "${name}" must be a string`;
  }
  return null;
}

function compileEntry(entry) {
  return { entry, site: globPattern(entry.site ?? '*'), key: globPattern(entry.key ?? '*') };
}

/** The checked entries of an allowlist object. */
export function parseAllowlist(raw) {
  const entries = raw?.entries ?? [];
  if (!Array.isArray(entries)) throw new Error('allowlist: "entries" must be a list');
  const problems = entries.map(entryProblem).filter(Boolean);
  if (problems.length > 0) throw new Error(`allowlist: ${problems.join('; ')}`);
  return entries.map(compileEntry);
}

/** Reads an allowlist file; null: the empty allowlist. */
export async function readAllowlist(file) {
  return parseAllowlist(file === null ? {} : JSON.parse(await readFile(file, 'utf8')));
}

function matches(compiled, difference) {
  const { entry } = compiled;
  if (entry.kind !== difference.kind) return false;
  if (entry.code !== undefined && entry.code !== difference.code) return false;
  return compiled.site.test(difference.site ?? '') && compiled.key.test(difference.key ?? '');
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
