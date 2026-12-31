// New code waiting in preview («merge to main = release»):
// a `migration` preview whose code is not live. The preview is then the future live: content updates
// are rebuilt on that code, and its release accepts only a live that moved on by content alone and
// whose every change the preview already holds (the same page source at the same path).
import { samePageInputs } from '../bindings/review.js';
import {
  type CodeReleaseId,
  type ContentEntry,
  type ContentReleaseRecord,
  type SiteReleaseRecord,
  entryDigest,
} from './records.js';

/** The preview holds new code that is not live: every page rebuilt against it, released only as one pair. */
export const isPendingCode = (
  sr: Pick<SiteReleaseRecord, 'preview_update' | 'code_release'>,
  liveCode: CodeReleaseId,
): boolean => sr.preview_update === 'migration' && sr.code_release !== liveCode;

/** Live content operations that change pages only; anything else (code, rollbacks, migrations) a pending release never goes over. */
export const CONTENT_ONLY: ReadonlySet<string> = new Set(['content_publish', 'unpublish']);

type Placed = { path: string; entry: ContentEntry };

/** The pages of a release by ID. */
function byPageId({ entries }: ContentReleaseRecord): Map<string, Placed> {
  return new Map(Object.entries(entries).map(([path, entry]) => [entry.page_id, { path, entry }]));
}

/**
 * Pages whose live version differs between two live content releases (path, rendering or presence), of `only` when it
 * is given.
 */
export function changedPages(
  before: ContentReleaseRecord,
  now: ContentReleaseRecord,
  only?: Iterable<string>,
): string[] {
  const [was, is] = [byPageId(before), byPageId(now)];
  const isSame = (a: Placed | undefined, b: Placed | undefined): boolean => {
    if (a === undefined || b === undefined) return a === b;
    return a.path === b.path && entryDigest(a.entry, before.html_contract) === entryDigest(b.entry, now.html_contract);
  };
  const pages = new Set(only ?? [...was.keys(), ...is.keys()]);
  return [...pages].filter((pageId) => !isSame(was.get(pageId), is.get(pageId))).sort();
}

/**
 * The pages of a live change (`before` → `now`) that the pending preview does not hold: it must have
 * each changed page from the same source at the same path, bound to the same entity versions and uses
 * (structured-content.md §6.7; a newer binding live took would otherwise be replaced by an older one), and
 * not have a page live no longer has (its release would bring it back). An empty answer: releasing the
 * preview loses no live change.
 */
export function liveChangesNotInPreview(
  before: ContentReleaseRecord,
  now: ContentReleaseRecord,
  preview: ContentReleaseRecord,
): string[] {
  const [live, previewed] = [byPageId(now), byPageId(preview)];
  return changedPages(before, now).filter((pageId) => {
    const atLive = live.get(pageId);
    const inPreview = previewed.get(pageId);
    if (atLive === undefined) return inPreview !== undefined;
    if (inPreview === undefined || inPreview.path !== atLive.path) return true;
    return !samePageInputs(inPreview.entry, atLive.entry);
  });
}

/** Soft-check problems a preview entry records (src/content/block-problems.ts). */
export const problemsOf = (entry: ContentEntry): string[] => (entry.metadata.problems ?? []).map(String);
