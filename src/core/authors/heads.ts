// The preview and live heads of a site as `authors.locate` reads them: each channel's ref and the content
// release it names (the pages, by path). Read-only. Content releases are immutable, so they are kept in this
// process's memory by key (bounded); refs are read on every call.
import {
  type ContentReleaseRecord,
  type KeyPrefix,
  PREVIEW_PREFIX,
  type SiteRefRecord,
  type SiteReleaseRecord,
  contentReleaseKey,
  createRecordReader,
  refKey,
  siteReleaseKey,
} from '../../publish/records.js';
import type { CredentialedSite } from '../../sites/config.js';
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

const KEPT_MAX = 64;
const kept = new Map<string, ContentReleaseRecord>();

function keep(key: string, record: ContentReleaseRecord): void {
  if (kept.size >= KEPT_MAX) kept.delete(kept.keys().next().value as string);
  kept.set(key, record);
}

type Store = ReturnType<typeof openStore>;

async function readRef(store: Store, channel: 'preview' | 'live'): Promise<SiteRefRecord | null> {
  const got = await store.get(refKey(channel));
  return got.status === 'ok' ? (JSON.parse(got.body.toString('utf8')) as SiteRefRecord) : null;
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
    const read = createRecordReader(store);
    const release = (await read(siteReleaseKey(ref.site_release, prefix))) as SiteReleaseRecord;
    content = (await read(contentReleaseKey(release.content_release, prefix))) as ContentReleaseRecord;
    keep(cacheKey, content);
  }
  return { release: ref.site_release, generation: ref.generation, at: ref.committed_at, content };
}

/** Both heads of the site (null: nothing in that channel yet). */
export async function readHeads(site: CredentialedSite): Promise<SiteHeads> {
  const store = openStore(site.store);
  const [preview, live] = await Promise.all([readHead(site, store, 'preview'), readHead(site, store, 'live')]);
  return { preview, live };
}
