// Invisible IDs (authors never see or type `{#…}`): `foliwake drive to-docs` writes a lesson
// without its slide and answer IDs and stamps them on the document afterwards, as named ranges the google-docs
// reader takes them from (plugins/google-docs/src/blocks/named-ids.js): `fw1:slide:<id>` on a slide heading,
// `fw1:opt:<id>` on an answer's text, each on the paragraph's last character (its line end).
// The reader lists every slide heading and answer of the document in order (its slots, with each paragraph's end
// index); the lesson lists the IDs it wants in the same order. They must match one to one, else nothing is
// stamped. A slot that already has the wanted ID from a range is left alone, so stamping twice adds nothing.
import type { DocsDocument } from './docs-json.js';

export type IdKind = 'slide' | 'opt';

/** An ID the lesson gives a slide heading or an answer (null: none; a slide then gets the slug of its heading). */
export interface WantedId {
  kind: IdKind;
  id: string | null;
}

/** A slide heading or answer as the reader found it (convertDocument `ids`). */
export interface IdSlot {
  kind: IdKind;
  id: string | null;
  from: 'text' | 'range' | 'slug' | 'vocabulary' | 'ordinal' | null;
  /** the end index of its paragraph (null when the document gives no indexes) */
  end: number | null;
}

export interface NamedRangeRequest {
  createNamedRange: { name: string; range: { startIndex: number; endIndex: number; tabId?: string } };
}

/** The name of the range that carries an ID. */
export const rangeName = (kind: IdKind, id: string): string => `fw1:${kind}:${id}`;

/** A named range on the line end of the paragraph ending at `end`. */
export function rangeRequest(kind: IdKind, id: string, end: number, tabId: string | null): NamedRangeRequest {
  const range = { startIndex: end - 1, endIndex: end, ...(tabId === null ? {} : { tabId }) };
  return { createNamedRange: { name: rangeName(kind, id), range } };
}

const count = (items: ReadonlyArray<{ kind: IdKind }>, kind: IdKind): number =>
  items.filter((i) => i.kind === kind).length;

/** Why the document's slide headings and answers do not match the lesson's (null: they match). */
export function mismatchOf(slots: readonly IdSlot[], wanted: readonly WantedId[]): string | null {
  const same = slots.length === wanted.length && slots.every((slot, i) => slot.kind === wanted[i]?.kind);
  if (same) return null;
  const has = (items: ReadonlyArray<{ kind: IdKind }>) =>
    `${count(items, 'slide')} slide headings and ${count(items, 'opt')} answers`;
  return `the document has ${has(slots)}, the lesson ${has(wanted)} (in another order or number): no ID was stamped`;
}

/**
 * The named ranges that give each slot the lesson's ID; a problem when the slots do not match the lesson or a
 * paragraph has no index.
 */
export function stampRequests(
  slots: readonly IdSlot[],
  wanted: readonly WantedId[],
  tabId: string | null,
): { requests: NamedRangeRequest[]; problem: string | null } {
  const mismatch = mismatchOf(slots, wanted);
  if (mismatch !== null) return { requests: [], problem: mismatch };
  const requests: NamedRangeRequest[] = [];
  for (const [i, slot] of slots.entries()) {
    const id = wanted[i]?.id ?? null;
    if (id === null || (slot.from === 'range' && slot.id === id)) continue;
    if (slot.end === null)
      return { requests: [], problem: 'the document gives no paragraph indexes: no ID was stamped' };
    requests.push(rangeRequest(slot.kind, id, slot.end, tabId));
  }
  return { requests, problem: null };
}

/** The document with the named ranges added to its first tab, as Google answers after the requests (local check). */
export function withNamedRanges(document: DocsDocument, requests: readonly NamedRangeRequest[]): DocsDocument {
  const copy = structuredClone(document);
  const tab = copy.tabs[0]?.documentTab;
  if (!tab) return copy;
  const named = (tab.namedRanges ??= {});
  for (const [i, { createNamedRange }] of requests.entries()) {
    const { name, range } = createNamedRange;
    const group = (named[name] ??= { name, namedRanges: [] });
    group.namedRanges.push({ namedRangeId: `kix.local${i + 1}`, name, ranges: [range] });
  }
  return copy;
}

/** The ID of a document's first tab (null: a document read without tabs). */
export const firstTabId = (document: { tabs?: Array<{ tabProperties?: { tabId?: unknown } }> }): string | null => {
  const id = document.tabs?.[0]?.tabProperties?.tabId;
  return typeof id === 'string' ? id : null;
};
