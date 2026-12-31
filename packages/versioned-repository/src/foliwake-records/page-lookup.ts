// The pages of a loaded content release by their ID. A release lists its pages by path, and every operation asks for
// pages by ID, often for each page of the release: a search through the list each time would make such an operation
// quadratic. So the list is walked once per loaded release, when the first page is asked for.
import type { Digest } from '../canonical.js';
import { type ContentEntry, type ContentReleaseRecord, entryDigest } from './records.js';

/** One page of a release: its path and its entry. */
export interface PlacedEntry {
  readonly path: string;
  readonly entry: ContentEntry;
}

export type PagesById = ReadonlyMap<string, PlacedEntry>;

type Entries = ContentReleaseRecord['entries'];

const mapped = new WeakMap<Entries, PagesById>();

function mapById(entries: Entries): PagesById {
  const pages = new Map<string, PlacedEntry>();
  for (const [path, entry] of Object.entries(entries)) {
    // A release names an ID once. Should one name it twice, the first page counts, as in a search from the top.
    if (!pages.has(entry.page_id)) pages.set(entry.page_id, { path, entry });
  }
  return pages;
}

/**
 * The pages of a release by ID, in the order of its list. Made once per `entries` object and gone with it, so the
 * entries must be complete: loaded release records never change. Never pass a list that is still being composed.
 */
export function pagesById({ entries }: Pick<ContentReleaseRecord, 'entries'>): PagesById {
  const known = mapped.get(entries);
  if (known) return known;
  const pages = mapById(entries);
  mapped.set(entries, pages);
  return pages;
}

/** {path, entry} of the entry for page_id, or null. */
export function findEntry(contentRelease: Pick<ContentReleaseRecord, 'entries'>, pageId: string): PlacedEntry | null {
  return pagesById(contentRelease).get(pageId) ?? null;
}

/** Live entry digest for page_id, or "absent". */
export function liveEntryDigest(contentRelease: ContentReleaseRecord, pageId: string): Digest | 'absent' {
  const found = findEntry(contentRelease, pageId);
  return found ? entryDigest(found.entry, contentRelease.html_contract) : 'absent';
}
