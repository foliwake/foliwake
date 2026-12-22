// The entries pages have before an operation prepares them again (structured-content.md §6.4): those of live, then
// those of the preview the operation started from, which show what was last previewed; and the collections either
// is bound to. Read only on a site with the collections setting, so other sites read nothing more.
import { bindingsOf } from '../bindings/records.js';
import type { PublishIntent } from './db.js';
import type { PublisherCore } from './publisher-core.js';
import {
  type ContentEntry,
  type KeyPrefix,
  type SiteReleaseId,
  PREVIEW_PREFIX,
  contentReleaseKey,
  siteReleaseKey,
} from './records.js';

/** The site releases whose entries a preparation starts from: live's, then the base preview's for a preview. */
function startingReleases(
  intent: Pick<PublishIntent, 'base' | 'live_base'>,
  keyPrefix: KeyPrefix,
): Array<{ id: SiteReleaseId; prefix: KeyPrefix }> {
  const base = (intent.base?.site_release ?? null) as SiteReleaseId | null;
  if (keyPrefix !== PREVIEW_PREFIX) return base === null ? [] : [{ id: base, prefix: '' as KeyPrefix }];
  const live = (intent.live_base?.site_release ?? null) as SiteReleaseId | null;
  return [
    ...(live === null ? [] : [{ id: live, prefix: '' as KeyPrefix }]),
    ...(base === null ? [] : [{ id: base, prefix: PREVIEW_PREFIX as KeyPrefix }]),
  ];
}

async function entriesOf(readRecord: PublisherCore['readRecord'], id: SiteReleaseId, prefix: KeyPrefix) {
  const sr = await readRecord('site-release', siteReleaseKey(id, prefix));
  return Object.values((await readRecord('content-release', contentReleaseKey(sr.content_release, prefix))).entries);
}

/**
 * Page ID → its entry in live, replaced by its entry in the base preview for a preview operation. A live operation's
 * base is live itself.
 */
export async function previousEntries(
  readRecord: PublisherCore['readRecord'],
  intent: Pick<PublishIntent, 'base' | 'live_base'>,
  keyPrefix: KeyPrefix,
): Promise<Map<string, ContentEntry>> {
  const entries = new Map<string, ContentEntry>();
  for (const { id, prefix } of startingReleases(intent, keyPrefix)) {
    for (const entry of await entriesOf(readRecord, id, prefix)) entries.set(entry.page_id, entry);
  }
  return entries;
}

/**
 * Every collection an entry of live or of the base preview is bound to: the union, never the overlay, so a preview
 * entry without a binding does not hide the live binding of the same page (structured-content.md §6.8).
 */
export async function boundCollectionNames(
  readRecord: PublisherCore['readRecord'],
  intent: Pick<PublishIntent, 'base' | 'live_base'>,
  keyPrefix: KeyPrefix,
): Promise<Set<string>> {
  const names = new Set<string>();
  for (const { id, prefix } of startingReleases(intent, keyPrefix)) {
    for (const entry of await entriesOf(readRecord, id, prefix)) {
      for (const name of Object.keys(bindingsOf(entry.metadata).entities?.versions ?? {})) names.add(name);
    }
  }
  return names;
}

/** A value computed once, when first asked for. */
export function once<T>(compute: () => Promise<T>): () => Promise<T> {
  let value: Promise<T> | null = null;
  return () => (value ??= compute());
}
