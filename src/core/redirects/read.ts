import { z } from 'zod';
import { fragmentPaths } from '@foliwake/release-formats/site-chrome';
import { readChannelRef } from '../../operations/preview-changes.js';
import { readCodeFacts } from '../../operations/release-diff/code-facts.js';
import {
  contentReleaseKey,
  createRecordReader,
  PREVIEW_PREFIX,
  siteReleaseKey,
  type ContentReleaseRecord,
  type SiteReleaseRecord,
} from '../../publish/records.js';
import { openStoreToRead } from '../../store/index.js';
import type { Store } from '../../store/types.js';
import { refusal } from '../errors.js';
import { requireSiteAccess } from '../grants.js';
import { siteId } from '../release-ids.js';
import { credentialedSite } from '../sites/settings.js';
import type { CoreContext } from '../trpc.js';

export const channel = z.strictObject({ site: siteId, channel: z.enum(['preview', 'live']) });
export type Input = z.output<typeof channel>;

export async function inspection(ctx: CoreContext, id: string) {
  const site = await requireSiteAccess(ctx, id, 'preview');
  const config = await credentialedSite(ctx.runtime, site.id);
  return { config, site, store: openStoreToRead(config.store) };
}

export async function head(store: Store, name: Input['channel']) {
  const ref = await readChannelRef(store, name);
  if (!ref) return null;
  const id = ref.site_release;
  const prefix = name === 'preview' ? PREVIEW_PREFIX : '';
  const read = createRecordReader(store);
  const sr = (await read(siteReleaseKey(id, prefix))) as SiteReleaseRecord;
  async function load() {
    const cr = (await read(contentReleaseKey(sr.content_release, prefix))) as ContentReleaseRecord;
    return { id, sr, cr };
  }
  return { id, sr, load };
}

export async function pinned(ctx: CoreContext, input: Input) {
  const reads = await inspection(ctx, input.site);
  const release = await (await head(reads.store, input.channel))?.load();
  if (!release) throw refusal('REDIRECTS_NO_RELEASE', 'not_found', 'There is no release on this channel.');
  const facts = await readCodeFacts(reads.store, release.sr.code_release);
  const fragments = fragmentPaths(facts.chrome, release.cr.entries);
  const pages = { has: (path: string) => Object.hasOwn(release.cr.entries, path) };
  return { ...reads, release, facts, pages, fragments };
}
