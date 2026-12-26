// The review comparison of bound pages (structured-content.md §6.7), one function for every binding domain. A
// reviewed publication builds a page again from the versions its reviewed entry names, recomputes its uses from
// that rendering, and then compares it with the reviewed entry, here; it compares again before every live write.
//
// - Without code pending, the whole entry must be equal: its normalized digest covers HTML, media and metadata,
//   the bindings included (`sameEntry`, given by the caller, which owns that digest).
// - With code pending, the HTML of other code cannot be compared. The path and the source must be equal, and so
//   must the bindings digest of every domain: a missing, added or changed occurrence changes it.
//
// What each domain checks before rendering (its versions against the compiling code) is its own; see
// src/collections/review-check.ts for entities.
import { bindingsDigest } from './records.js';

/** A page as far as the comparison reads it: where it is, what source it came from, and its metadata. */
export interface ComparedPage {
  path: string;
  source_digest: string;
  metadata: object;
}

/** Why a prepared page is not the reviewed one, or `same`. */
export type ReviewVerdict = 'same' | 'path' | 'source' | 'bindings' | 'entry';

export interface ReviewComparison {
  /** New code waits in the reviewed preview: its pages were rendered with code that is not live. */
  pending: boolean;
  /** Whether the two entries are equal as a whole (their normalized digests); asked only without pending code. */
  sameEntry: () => boolean;
}

/** True when two entries hold the same bindings in every domain; two entries without any are the same. */
export function sameBindings(reviewed: object, prepared: object): boolean {
  return bindingsDigest(reviewed) === bindingsDigest(prepared);
}

/** A page as far as it can be compared when other code rendered it: its source, and what it is bound to. */
export interface PageInputs {
  source_digest: string | null;
  metadata: unknown;
}

/**
 * Whether two versions of a page are made from the same: the same source, bound to the same versions and values. The
 * one answer to "does this page differ" while new code waits, when its HTML differs by the code alone.
 */
export function samePageInputs(a: PageInputs, b: PageInputs): boolean {
  if (a.source_digest === null || a.source_digest !== b.source_digest) return false;
  return sameBindings(a.metadata ?? {}, b.metadata ?? {});
}

/** Compares a page prepared for publication with its reviewed entry. */
export function compareWithReview(
  reviewed: ComparedPage,
  prepared: ComparedPage,
  { pending, sameEntry }: ReviewComparison,
): ReviewVerdict {
  if (reviewed.path !== prepared.path) return 'path';
  if (!pending) return sameEntry() ? 'same' : 'entry';
  if (reviewed.source_digest !== prepared.source_digest) return 'source';
  return sameBindings(reviewed.metadata, prepared.metadata) ? 'same' : 'bindings';
}
