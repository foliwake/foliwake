// The release an operation prepared, checked again where it is not composed again: a recovery that sends its reference
// write once more, maybe in another process under other settings, and a full preview that only gets a new parent. What
// every release of a site must be (docs/contracts/media-catalog.md §7.2, §7.4) holds then too: each file of the
// catalog that it links can be delivered now, and the store has it.
//
// An unpublish, a rollback and a code release compose no pages and are not asked, so none of them is ever held up.
import type { catalogFileChecks } from './catalog-file-checks.js';
import type { dataLimit } from './data-limit.js';
import type { PublishIntent } from './db.js';
import { required } from './facts.js';
import type { PublisherCore } from './publisher-core.js';
import { type ContentEntry, channelPrefix, contentReleaseKey } from './records.js';

const COMPOSING: ReadonlySet<PublishIntent['kind']> = new Set(['preview', 'content_publish', 'site_migration']);

/** The entries whose stored files `recheckReviewed` (expected-version.ts) does not ask for. */
function notAskedYet({ kind, pages }: PublishIntent, entries: ContentEntry[]): ContentEntry[] {
  if (kind === 'site_migration') return [];
  if (kind === 'preview') return entries;
  return entries.filter(({ page_id: page }) => !pages.includes(page));
}

type Checks = Pick<ReturnType<typeof dataLimit>, 'checkDelivery'> &
  Pick<ReturnType<typeof catalogFileChecks>, 'requireCatalogFiles'>;

export function composedTarget({ readRecord }: Pick<PublisherCore, 'readRecord'>, checks: Checks) {
  async function recheckTarget(intent: PublishIntent): Promise<void> {
    if (!COMPOSING.has(intent.kind)) return;
    const { content_release: release } = required(intent.target, 'target', intent);
    const record = await readRecord('content-release', contentReleaseKey(release, channelPrefix(intent.channel)));
    const entries = Object.values(record.entries);
    checks.checkDelivery(entries);
    await checks.requireCatalogFiles(intent, notAskedYet(intent, entries));
  }

  return { recheckTarget };
}
