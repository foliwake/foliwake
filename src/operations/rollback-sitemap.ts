// What a full rollback does to the sitemap of site.yaml, read before it is confirmed: the same question, with the same
// `accept`, that the publisher asks (src/publish/sitemap-wider.ts). Read-only.
import { publicOrigin } from '@foliwake/release-formats/discovery';

import { compilationCodeReader } from '../publish/compilation-code.js';
import { type SiteReleaseId, type SiteReleaseRecord, createRecordReader, trustRecord } from '../publish/records.js';
import type { ContentReleaseRecord, TrustedRecords } from '../publish/records.js';
import { planSitemap } from '../publish/sitemap-build.js';
import { sitemapSides } from '../publish/sitemap-sides.js';
import { type WiderSitemap, widerSitemap } from '../publish/sitemap-wider.js';
import type { CredentialedSite } from '../sites/config.js';
import type { Store } from '../store/types.js';

export interface RollbackSitemap {
  /** The addresses it would show and live does not; null: none. */
  wider: WiderSitemap | null;
  /** The code of live is damaged: the rollback goes on without a sitemap. */
  isOff: boolean;
}

interface Side {
  sr: SiteReleaseRecord;
  cr: ContentReleaseRecord;
}

/** Null: the release to go to asks for no sitemap, or would have none. */
export async function rollbackSitemap(
  site: Pick<CredentialedSite, 'liveUrl' | 'deliveryCeiling'>,
  store: Store,
  live: Side & { id: string },
  target: Side,
): Promise<RollbackSitemap | null> {
  if (target.sr.sitemap_files === undefined) return null;
  const readStored = createRecordReader(store);
  const readRecord = async <K extends keyof TrustedRecords>(kind: K, key: string): Promise<TrustedRecords[K]> =>
    trustRecord(kind, await readStored(key));
  const closedWithoutRules = Boolean(site.deliveryCeiling);
  const { chromeOf, sitemapOf } = compilationCodeReader(store, readStored);
  const sides = sitemapSides({ store, readRecord }, { chromeOf, sitemapOf, closedWithoutRules });

  const origin = publicOrigin(site.liveUrl);
  const side = await sides.sideOf({ code: target.sr.code_release, entries: target.cr.entries });
  const build = side === null ? undefined : planSitemap(side, origin).build;
  if (side === null || build === undefined) return null;
  const now = await sides.liveSitemapOf({ srId: live.id as SiteReleaseId, sr: live.sr, cr: live.cr }, origin);
  if (now === null) return { wider: null, isOff: true };
  return { wider: widerSitemap(now, target.sr, side, build), isOff: false };
}
