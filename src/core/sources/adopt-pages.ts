// The work of `sources.adoptPages`: the one sanctioned ownership transfer. A source takes over
// pages an earlier configuration published (one folder) and no source owns
// yet, at paths it owns; recorded in the page ledger only, preview and live are unchanged.
//
// It takes no `expect`: it assigns only pages without an owner, under the state lease and against
// a verified published history, and a page another source accepted is skipped, never moved.
import { z } from 'zod';

import { publishedPagesReader } from '../../operations/site-content.js';
import { acceptOwnership, verifyIdentity } from '../../sources/identity.js';
import { SourceError } from '../../sources/config.js';
import { findSource, readPublishedPages, withStateLease } from '../../sources/snapshots.js';
import type { CoreRuntime, CoreSite } from '../runtime.js';
import { scrubberFor } from '../scrub.js';
import { messageScrub } from '../message-scrub.js';
import { credentialedSite } from '../sites/settings.js';

export const adoptPagesInput = z.strictObject({ site: z.string().min(1), source: z.string().min(1) });

export const adoptPagesSchema = z.object({
  site: z.string(),
  source: z.string(),
  /** Page IDs the source owns now. */
  accepted: z.array(z.string()),
  skipped: z.array(z.object({ page_id: z.string(), reason: z.string() })),
});

export async function adoptPages(runtime: CoreRuntime, site: CoreSite, { source: sourceId }: z.output<typeof adoptPagesInput>, principal: string): Promise<z.output<typeof adoptPagesSchema>> {
  const config = await credentialedSite(runtime, site.id);
  const source = findSource(config, sourceId);
  const read = await readPublishedPages(config, publishedPagesReader(config));
  const now = () => new Date();
  const outcome = await withStateLease(config, `accept ownership for ${source.id}`, now, async (db) => {
    const { verified } = verifyIdentity(db, config.id, read, now, config.sources);
    if (!verified) throw new SourceError('SOURCE_IDENTITY_UNVERIFIED', `the published releases of site "${config.id}" could not be read completely from the store; ownership is only accepted against a verified history. Nothing was changed.`);
    return acceptOwnership(db, config.id, { toSource: source.id, ownership: source.ownership, otherSources: config.sources, acceptedBy: principal, now });
  });
  const scrub = messageScrub(scrubberFor(site.privateValues));
  const skipped = outcome.skipped.map((skip) => ({ page_id: skip.page_id, reason: scrub(skip.reason) }));
  return { site: config.id, source: source.id, accepted: outcome.accepted, skipped };
}
