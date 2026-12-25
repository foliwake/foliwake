// The digest that says whether a page renders the same in two releases: the publisher's own entryDigest, computed one
// value at a time. An entry can be as large as a record may be, so its digest is work that must be able to stop.
// test/inspect/invariants-work.test.js holds the two equal.
import { createHash } from 'node:crypto';

import { canonicalJson } from '../shared/canonical.js';
import type { ContentEntry } from '../publish/records.js';

/** A value inside another one, still to be written. */
class Inner {
  constructor(readonly value: unknown) {}
}

function* arrayPieces(items: readonly unknown[]): Generator<string | Inner, void> {
  yield '[';
  for (let i = 0; i < items.length; i += 1) {
    if (i > 0) yield ',';
    yield new Inner(items[i]);
  }
  yield ']';
}

function* objectPieces(record: Record<string, unknown>): Generator<string | Inner, void> {
  yield '{';
  let separator = '';
  for (const key of Object.keys(record).sort()) {
    yield `${separator}${canonicalJson(key)}:`;
    yield new Inner(record[key]);
    separator = ',';
  }
  yield '}';
}

function* piecesOf(value: unknown): Generator<string | Inner, void> {
  if (Array.isArray(value)) yield* arrayPieces(value);
  else if (typeof value === 'object' && value !== null) yield* objectPieces(value as Record<string, unknown>);
  else yield canonicalJson(value);
}

/** The canonical JSON of `value` (canonical.ts), in pieces. One open value per level, so depth costs nothing more. */
function* canonicalPieces(value: unknown): Generator<string, void> {
  const open = [piecesOf(value)];
  while (open.length > 0) {
    const next = open.at(-1)!.next();
    if (next.done) open.pop();
    else if (next.value instanceof Inner) open.push(piecesOf(next.value.value));
    else yield next.value;
  }
}

/** entryDigest(entry, htmlContract), yielding after each value. Null: a value no record may hold (a fraction). */
export function* renderingOf(entry: ContentEntry, htmlContract: number): Generator<void, string | null> {
  const { page_id, body, metadata, media } = entry;
  const hash = createHash('sha256');
  try {
    for (const piece of canonicalPieces({ page_id, body, metadata, media, html_contract: htmlContract })) {
      hash.update(piece);
      yield;
    }
  } catch (error) {
    if (error instanceof TypeError) return null;
    throw error;
  }
  return `sha256:${hash.digest('hex')}`;
}
