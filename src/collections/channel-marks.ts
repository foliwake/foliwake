// "Data updated" for a channel of a site (structured-content.md §6.6, §6.9): the entries of the site release a ref
// names, the entities derived now for the code that release was compiled with (its collections, the tables of the
// selected snapshots, the site's credential values and the code's pictures), the usage index of that release, and
// the pages it marks. Used by the Pages answers and by `foliwake collection status` and `diff`.
import {
  type ContentReleaseId,
  createRawReader,
  type RawRecordResult,
  type SiteReleaseId,
} from '@foliwake/versioned-repository/foliwake-records';
import { SHELL_LANG } from '@foliwake/release-formats/constants';

import type { UsageIndex } from '../bindings/usage.js';
import { type UsageOrigin, usageIndexOf } from '../bindings/usage-cache.js';
import { type CodeReleaseId, codeReleaseKey } from '../publish/records.js';
import type { Store } from '../store/types.js';
import { readCodeCollections } from './code-configs.js';
import { releasePictures } from './code-pictures.js';
import { entityUsage } from './entity-usage.js';
import type { Lookups } from './lookup-changes.js';
import { type MarkEntry, type Marking, markPages } from './marking.js';
import { loadPageEntities, type PageEntities } from './page-entities.js';
import type { CollectionReading } from './reading.js';
import type { PinnedSnapshots } from './table-source.js';

export type Channel = 'preview' | 'live';

/** One entry of a channel, as far as marking and reports go. */
export interface ChannelEntry extends MarkEntry {
  path: string;
}

/** The site release a channel's ref names, its code and its entries. */
export interface ChannelEntries {
  channel: Channel;
  siteRelease: string;
  code: string | null;
  entries: ChannelEntry[];
  lookups: Lookups;
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

async function valueOf(read: Promise<RawRecordResult>): Promise<unknown> {
  const result = await read;
  if (result.status === 'missing') return null;
  if (result.status === 'invalid-json') throw result.error;
  return result.value;
}

function entriesOf(all: unknown): ChannelEntry[] {
  if (!isObject(all)) return [];
  const entries: ChannelEntry[] = [];
  for (const [path, raw] of Object.entries(all)) {
    if (!isObject(raw) || typeof raw.page_id !== 'string') continue;
    const metadata = (isObject(raw.metadata) ? raw.metadata : {}) as MarkEntry['metadata'];
    entries.push({ page_id: raw.page_id, path, metadata });
  }
  return entries;
}

/** The entries of the release `channel`'s ref names; null when the channel has none. */
export async function readChannelEntries(store: Pick<Store, 'get'>, channel: Channel): Promise<ChannelEntries | null> {
  const reader = createRawReader(store);
  const ref = await valueOf(reader.readRefRecord(channel));
  const siteRelease = isObject(ref) && typeof ref.site_release === 'string' ? ref.site_release : null;
  if (siteRelease === null) return null;
  const site = await valueOf(reader.readSiteReleaseRecord(channel, siteRelease as SiteReleaseId));
  const contentId = isObject(site) && typeof site.content_release === 'string' ? site.content_release : null;
  const content = contentId && (await valueOf(reader.readContentReleaseRecord(channel, contentId as ContentReleaseId)));
  if (!isObject(site) || !isObject(content)) throw new Error(`the release records of ${channel} are unreadable`);
  const code = typeof site.code_release === 'string' ? site.code_release : null;
  const lookups = isObject(site.lookups) ? (site.lookups as Lookups) : {};
  return { channel, siteRelease, code, entries: entriesOf(content.entries), lookups };
}

async function codePictures(store: Pick<Store, 'get'>, code: CodeReleaseId) {
  const object = await store.get(codeReleaseKey(code));
  const record: unknown = object.status === 'ok' ? JSON.parse(object.body.toString('utf8')) : null;
  const files = isObject(record) && isObject(record.files) ? record.files : {};
  return releasePictures(files);
}

/**
 * The entities derived now for `code`: the tables of `pinned` (the snapshots an answer was keyed by; null: the
 * selections when first read), P6 and the code's pictures; null without collections.
 */
export async function entitiesForCode(
  reading: CollectionReading,
  store: Pick<Store, 'get'>,
  code: string,
  pinned: PinnedSnapshots | null = null,
): Promise<PageEntities | null> {
  const collections = await readCodeCollections(store, code as CodeReleaseId);
  if (collections === null || collections.collections.size === 0) return null;
  const pictures = await codePictures(store, code as CodeReleaseId);
  return loadPageEntities(collections, reading.tables(pinned), SHELL_LANG, await reading.secrets(), pictures);
}

/** What marking reads of a channel. */
export type MarkedEntries = Omit<ChannelEntries, 'lookups'>;

/** The marks of a channel and what they were computed from. */
export interface ChannelMarks {
  channel: MarkedEntries;
  /** The collections derived now; null on a site without the setting, a channel without code, or no collections. */
  entities: PageEntities | null;
  /** The usage index; null without bound pages. */
  usage: UsageIndex | null;
  /** How the usage index was had; null without bound pages. */
  usageOrigin: UsageOrigin | null;
  marking: Marking | null;
}

const hasBinding = (entry: ChannelEntry) => entry.metadata.entities !== undefined;

/**
 * The collections derived now and the "data updated" pages of a channel. The collections are derived whenever the
 * site reads them; the usage index and the marking only when a page is bound. `reading`: how the site reads its
 * collections now (siteReading), null on a site without the setting `collections`; `pinned`: as entitiesForCode.
 */
export async function channelMarks(
  reading: CollectionReading | null,
  store: Pick<Store, 'get'> & Partial<Pick<Store, 'head' | 'putCreateOnly'>>,
  channel: MarkedEntries,
  pinned: PinnedSnapshots | null = null,
): Promise<ChannelMarks> {
  const none: ChannelMarks = { channel, entities: null, usage: null, usageOrigin: null, marking: null };
  if (reading === null || channel.code === null) return none;
  const entities = await entitiesForCode(reading, store, channel.code, pinned);
  if (entities === null || !channel.entries.some(hasBinding)) return { ...none, entities };
  const { index, origin } = await usageIndexOf(store, entityUsage, channel.siteRelease, channel.entries);
  const marking = await markPages(store, channel.entries, entities, index);
  return { channel, entities, usage: index, usageOrigin: origin, marking };
}
