// New code waiting in preview («merge to main = release»):
// a `migration` preview whose code is not live. The preview is then the future live: content updates
// are rebuilt on that code, and its release accepts only a live that moved on by content alone and
// whose every change the preview already holds (the same page source at the same path).
import { sameBindings } from '../bindings/review.js';
import { type CodeReleaseId, type ContentEntry, type ContentReleaseRecord, type SiteReleaseRecord, entryDigest, findEntry } from './records.js';

/** The preview holds new code that is not live: every page rebuilt against it, released only as one pair. */
export const isPendingCode = (sr: Pick<SiteReleaseRecord, 'preview_update' | 'code_release'>, liveCode: CodeReleaseId): boolean => sr.preview_update === 'migration' && sr.code_release !== liveCode;

/** Live content operations that change pages only; anything else (code, rollbacks, migrations) a pending release never goes over. */
export const CONTENT_ONLY: ReadonlySet<string> = new Set(['content_publish', 'unpublish']);

const pageIds = (cr: ContentReleaseRecord): Set<string> => new Set(Object.values(cr.entries).map((entry) => entry.page_id));

/** Pages whose live version differs between two live content releases (path, rendering or presence). */
export function changedPages(before: ContentReleaseRecord, now: ContentReleaseRecord): string[] {
  const changed: string[] = [];
  for (const pageId of new Set([...pageIds(before), ...pageIds(now)])) {
    const a = findEntry(before, pageId);
    const b = findEntry(now, pageId);
    if (a === null || b === null) {
      if (a !== b) changed.push(pageId);
      continue;
    }
    if (a.path !== b.path || entryDigest(a.entry, before.html_contract) !== entryDigest(b.entry, now.html_contract)) changed.push(pageId);
  }
  return changed.sort();
}

/**
 * The pages of a live change (`before` → `now`) that the pending preview does not hold: it must have
 * each changed page from the same source at the same path, bound to the same entity versions and uses
 * (structured-content.md §6.7; a newer binding live took would otherwise be replaced by an older one), and
 * not have a page live no longer has (its release would bring it back). An empty answer: releasing the
 * preview loses no live change.
 */
export function liveChangesNotInPreview(before: ContentReleaseRecord, now: ContentReleaseRecord, preview: ContentReleaseRecord): string[] {
  return changedPages(before, now).filter((pageId) => {
    const atLive = findEntry(now, pageId);
    const inPreview = findEntry(preview, pageId);
    if (atLive === null) return inPreview !== null;
    if (inPreview === null || inPreview.path !== atLive.path) return true;
    return inPreview.entry.source_digest !== atLive.entry.source_digest || !sameBindings(inPreview.entry.metadata, atLive.entry.metadata);
  });
}

/** Soft-check problems a preview entry records (src/content/block-problems.ts). */
export const problemsOf = (entry: ContentEntry): string[] => (entry.metadata.problems ?? []).map(String);
