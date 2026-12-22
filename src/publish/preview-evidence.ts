// The preview evidence of a preview site release (structured-content.md §6.5, src/bindings/evidence.ts), written
// before its record: each bound page of the release with the evidence of its preparation in this operation, or the
// one it had in the base preview. A release without a bound page writes nothing and reads nothing more.
import { type PageEvidence, readEvidence, releaseEvidence, writeEvidence } from '../bindings/evidence.js';
import { boundPages } from '../bindings/records.js';
import type { PublishIntent, SnapshotEntry } from './db.js';
import type { PublisherCore } from './publisher-core.js';
import { type ContentReleaseId, type SiteReleaseId, PREVIEW_PREFIX, contentReleaseKey } from './records.js';
import type { ContentEntry } from './records.js';
import type { PreparedEntry } from './snapshot.js';

/** The intent's record of a prepared page: its entry and, for a bound page, its evidence. */
export function snapshotItem(prepared: PreparedEntry): SnapshotEntry {
  const { path, entry, evidence } = prepared;
  return { page_id: entry.page_id, path, entry, ...(evidence === undefined ? {} : { evidence }) };
}

function preparedEvidence(intent: Pick<PublishIntent, 'snapshot'>): Map<string, PageEvidence> {
  const items = (intent.snapshot ?? []).filter((item) => item.evidence !== undefined);
  return new Map(items.map((item) => [item.page_id, item.evidence!]));
}

/** Records on the intent which pages of a preview's content have a binding: only then is evidence written. */
export function noteBoundPages(intent: Pick<PublishIntent, 'bound_pages'>, entries: Iterable<ContentEntry>): void {
  const pages = boundPages(entries);
  if (pages.length > 0) intent.bound_pages = pages;
  else delete intent.bound_pages;
}

/**
 * Writes the evidence of a preview site release whose content release is `contentRelease`; nothing, and nothing
 * read, when no page of it has a binding.
 */
export async function writePreviewEvidence(
  { store, readRecord }: Pick<PublisherCore, 'store' | 'readRecord'>,
  intent: Pick<PublishIntent, 'snapshot' | 'base' | 'bound_pages'>,
  contentRelease: ContentReleaseId,
  siteRelease: SiteReleaseId,
): Promise<void> {
  if (intent.bound_pages === undefined) return;
  const record = await readRecord('content-release', contentReleaseKey(contentRelease, PREVIEW_PREFIX));
  const entries = Object.values(record.entries);
  const base = intent.base?.site_release ?? null;
  const kept = base === null ? {} : await readEvidence(store, base);
  await writeEvidence(store, siteRelease, releaseEvidence(entries, preparedEvidence(intent), kept));
}
