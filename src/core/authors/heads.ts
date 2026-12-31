// The preview and live heads of a site as `authors.locate` reads them: each channel's ref and the content
// release it names (the pages, by path). Read-only. Content releases are immutable, so they are kept in this
// process's memory by key, for all sites together (bounded by bytes); refs are read on every call.
import { admittedReads } from '@foliwake/origin/record-admission';
import {
  type ContentReleaseRecord,
  type KeyPrefix,
  PREVIEW_PREFIX,
  type SiteRefRecord,
  type SiteReleaseId,
  type SiteReleaseRecord,
  contentReleaseKey,
  createRecordReader,
  refKey,
  siteReleaseKey,
} from '../../publish/records.js';
import type { CredentialedSite } from '../../sites/config.js';
import { KeptValues } from '../../shared/kept-values.js';
import { openStore } from '../../store/index.js';

export interface ChannelHead {
  release: string;
  generation: number;
  at: string;
  content: ContentReleaseRecord;
}

export interface SiteHeads {
  preview: ChannelHead | null;
  live: ChannelHead | null;
}

const kept = new KeptValues<ContentReleaseRecord>();

type Store = ReturnType<typeof openStore>;

async function readRef(store: Store, channel: 'preview' | 'live'): Promise<SiteRefRecord | null> {
  const got = await store.get(refKey(channel));
  return got.status === 'ok' ? (JSON.parse(got.body.toString('utf8')) as SiteRefRecord) : null;
}

/** The content release that a site release of the store names. */
async function readContent(store: Store, release: SiteReleaseId, prefix: KeyPrefix): Promise<ContentReleaseRecord> {
  const read = createRecordReader(admittedReads(store));
  const { content_release: id } = (await read(siteReleaseKey(release, prefix))) as SiteReleaseRecord;
  return (await read(contentReleaseKey(id, prefix))) as ContentReleaseRecord;
}

async function readHead(
  site: CredentialedSite,
  store: Store,
  channel: 'preview' | 'live',
): Promise<ChannelHead | null> {
  const ref = await readRef(store, channel);
  if (ref === null) return null;
  const prefix: KeyPrefix = channel === 'preview' ? PREVIEW_PREFIX : '';
  const cacheKey = `${site.id}\0${prefix}${ref.site_release}`;
  const content = await kept.valueOf(cacheKey, () => readContent(store, ref.site_release, prefix));
  return { release: ref.site_release, generation: ref.generation, at: ref.committed_at, content };
}

/** Both heads of the site (null: nothing in that channel yet). */
export async function readHeads(site: CredentialedSite): Promise<SiteHeads> {
  const store = openStore(site.store);
  const [preview, live] = await Promise.all([readHead(site, store, 'preview'), readHead(site, store, 'live')]);
  return { preview, live };
}
