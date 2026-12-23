// Shared inputs of the catalog contract tests: the golden vectors (test/fixtures/media-catalog/) and small builders
// of entries that a writer would append after them.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { canonicalBytes, digestBytes, digestRecord } from '@foliwake/versioned-repository/canonical';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/media-catalog');

/** One golden vector file, parsed. */
export const vector = (name) => JSON.parse(readFileSync(path.join(DIR, name), 'utf8'));

export const T = { timeout: 30_000 };
export const JOURNAL = vector('journal.json');
export const STATE = vector('state.json');
export const ENTRIES = JOURNAL.entries.map((entry) => entry.record);
export const SCOPE = ENTRIES[0].scope;
export const IMAGE = 'as_7k2m9x4q1c8v5b3n6d0f';
export const AUDIO = 'as_3q9v6c2x8m4k1b7n5d0h';

/** The request id of a time (`2026-01-06T09:00:00Z` → `rq_20260106T090000Z_<suffix>`), as a client makes it. */
export function requestId(at, suffix = '0f1e2d3c4b5a') {
  return `rq_${at.replace(/[-:]/g, '')}_${suffix}`;
}

/** One more entry after `entries`, as a writer would append it: sequence, `prev` and payload filled in. */
export function nextEntry(entries, { at, id = requestId(at), changes, ...rest }) {
  const last = entries.at(-1);
  const request = { id, at, by: last.request.by, payload: digestRecord(changes) };
  return { ...last, seq: last.seq + 1, prev: digestRecord(last), request, changes, ...rest };
}

/** The golden journal with one more entry. */
export const appended = (request) => [...ENTRIES, nextEntry(ENTRIES, request)];

/** The golden journal whose entry `index` is replaced, with the later entries chained to it again. */
export function rechained(index, change) {
  const entries = structuredClone(ENTRIES);
  entries[index] = change(entries[index]);
  for (let next = index + 1; next < entries.length; next += 1) entries[next].prev = digestRecord(entries[next - 1]);
  return entries;
}

/** A version of the picture item at revision `rev` of the golden state. */
export const addPicture = (rev, extra = {}) => ({
  op: 'version.add',
  item: IMAGE,
  expect: { rev },
  version: { sha256: '1'.repeat(64), ext: 'png', bytes: 1024, class: 'private', ...extra },
});

/** A vector `{key, digest, bytes, record}` holds the canonical bytes of its record: their digest and UTF-8 size. */
export function assertVector({ key, digest, bytes, record }) {
  const serialized = canonicalBytes(record);
  assert.equal(digestBytes(serialized), digest, `${key}: digest of the canonical bytes`);
  assert.equal(digestRecord(record), digest, `${key}: digest of the record`);
  assert.equal(serialized.length, bytes, `${key}: size of the canonical bytes`);
}

export const NEXT_EPOCH = 'ep_5n8d2f6h9k3m7q1t4v0x';

/**
 * A root of the store (`catalog-epoch/2`) for an opening and a tip: active, no administrative data, and by default the
 * smallest generation its rules allow after a reopen (one write more than its commits), or one per entry in the first.
 */
export function rootFor(opening, tip = opening, { generation = defaultGeneration(opening, tip) } = {}) {
  return {
    schema: 'catalog-epoch/2',
    scope: opening.scope,
    epoch: opening.epoch,
    previous: opening.changes[0].previous,
    opening: { seq: opening.seq, entry: digestRecord(opening) },
    generation,
    state: 'active',
    tip: { seq: tip.seq, entry: digestRecord(tip) },
    admin: null,
  };
}

function defaultGeneration(opening, tip) {
  return opening.changes[0].previous === null ? tip.seq : 2 + tip.seq - opening.seq;
}

/** The genesis of a journal whose entry 1 is `first`. */
export const genesisOf = (first) => ({
  schema: 'catalog-genesis/1',
  scope: first.scope,
  epoch: first.epoch,
  opening: digestRecord(first),
});

/** An opening of `epoch` after the last of `entries`, and a root that names it as its opening and its tip. */
export function openingAfter(entries, { epoch = NEXT_EPOCH, at = '2026-01-07T09:00:00Z', ...request } = {}) {
  const last = entries.at(-1);
  const open = { op: 'epoch.open', previous: last.epoch, last_seq: last.seq, last_entry: digestRecord(last) };
  const opening = nextEntry(entries, { at, ...request, epoch, changes: [open] });
  return { opening, activation: rootFor(opening) };
}
