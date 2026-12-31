// The preview and live heads of a site as `authors.locate` reads them: each channel's ref and the content
// release it names (the pages, by path). Read-only. Content releases are immutable, so they are kept in this
// process's memory by key, for all sites together (bounded by bytes); refs are read on every call.
import { createRecordCache, memoryOfRecord } from '@foliwake/origin/bounded-map';
import {
  type ContentReleaseRecord,
  type KeyPrefix,
  PREVIEW_PREFIX,
  type SiteRefRecord,
  type SiteReleaseRecord,
  contentReleaseKey,
  refKey,
  siteReleaseKey,
} from '../../publish/records.js';
import type { CredentialedSite } from '../../sites/config.js';
import { StoreError } from '../../store/errors.js';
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

const kept = createRecordCache<ContentReleaseRecord>();

type Store = ReturnType<typeof openStore>;

async function readRef(store: Store, channel: 'preview' | 'live'): Promise<SiteRefRecord | null> {
  const got = await store.get(refKey(channel));
  return got.status === 'ok' ? (JSON.parse(got.body.toString('utf8')) as SiteRefRecord) : null;
}

/** An immutable record and its bytes in the store. */
async function readRecord<T>(store: Store, key: string): Promise<{ record: T; bytes: number }> {
  const got = await store.get(key);
  if (got.status !== 'ok') throw new StoreError('integrity', `Record ${key} is missing from the store`);
  return { record: JSON.parse(got.body.toString('utf8')) as T, bytes: got.body.byteLength };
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
  let content = kept.get(cacheKey);
  if (content === undefined) {
    const { record: release } = await readRecord<SiteReleaseRecord>(store, siteReleaseKey(ref.site_release, prefix));
    const read = await readRecord<ContentReleaseRecord>(store, contentReleaseKey(release.content_release, prefix));
    content = read.record;
    kept.set(cacheKey, content, memoryOfRecord(read.bytes));
  }
  return { release: ref.site_release, generation: ref.generation, at: ref.committed_at, content };
}

/** Both heads of the site (null: nothing in that channel yet). */
export async function readHeads(site: CredentialedSite): Promise<SiteHeads> {
  const store = openStore(site.store);
  const [preview, live] = await Promise.all([readHead(site, store, 'preview'), readHead(site, store, 'live')]);
  return { preview, live };
}
