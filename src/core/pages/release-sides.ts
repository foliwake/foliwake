// The two channels of a site as the Pages answers read them: which site release each ref names, and
// that release's pages (by page ID) with what decides whether two renderings are the same. Release
// records never change once written, so a side read here is kept by its release ID (view-cache.ts).
import { createHash } from 'node:crypto';

import {
  type ContentReleaseId,
  type RawRecordResult,
  type SiteReleaseId,
  createRawReader,
} from '@foliwake/versioned-repository/foliwake-records';

import type { Store } from '../../store/types.js';

type Channel = 'preview' | 'live';
type Json = Record<string, unknown>;

/** One page of a channel's content release, reduced to what the Pages answers use. */
export interface SideEntry {
  path: string;
  title: string | null;
  /** A digest of the rendering as the release view compares it: body, metadata and media (preview prefix removed). */
  rendering: string;
  /** Digest of the page's source (null: not recorded). */
  sourceDigest: string | null;
  /** The page fields (front matter), which may name another header or footer for this page. */
  fields: Readonly<Record<string, unknown>> | undefined;
  /** Its bindings and language, for "data updated"; null for a page without any. */
  bound: BoundSide | null;
}

type Bound = { versions: Record<string, string>; uses: string };

/** What a page is bound to: collection versions, and versions of media catalog items. */
export interface BoundSide {
  lang?: string;
  entities?: Bound;
  assets?: { versions: Record<string, unknown>; uses: string };
}

export interface Side {
  release: string;
  code: string | null;
  /** Preview: `migration` when every page was rebuilt against its code. */
  update: string | null;
  entries: Map<string, SideEntry>;
}

export interface Refs {
  preview: string | null;
  live: string | null;
}

const isObject = (value: unknown): value is Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);

async function readJson(read: Promise<RawRecordResult>): Promise<unknown> {
  const result = await read;
  if (result.status === 'missing') return null;
  if (result.status === 'invalid-json') throw result.error;
  return result.value;
}

async function refOf(store: Pick<Store, 'get'>, channel: Channel): Promise<string | null> {
  const ref = await readJson(createRawReader(store).readRefRecord(channel));
  if (ref === null) return null;
  const release = isObject(ref) ? text(ref.site_release) : null;
  // Not "there is no release": then its pages would be taken for none.
  if (release === null) throw new Error(`the ref of ${channel} names no release`);
  return release;
}

/** The site release each channel's ref names now (two reads). */
export async function readRefs(store: Pick<Store, 'get'>): Promise<Refs> {
  const [preview, live] = await Promise.all([refOf(store, 'preview'), refOf(store, 'live')]);
  return { preview, live };
}

function titleOf(metadata: unknown): string | null {
  const title = isObject(metadata) ? metadata.title : null;
  return typeof title === 'string' && title.trim() ? title.trim() : null;
}

function mediaOf(raw: Json, prefix: string): string[] {
  const media = Array.isArray(raw.media) ? raw.media.filter((m): m is string => typeof m === 'string') : [];
  return media.map((key) => (key.startsWith(prefix) ? key.slice(prefix.length) : key));
}

function renderingDigest(body: string, metadata: unknown, media: string[]): string {
  return createHash('sha256')
    .update(JSON.stringify([body, metadata, media]))
    .digest('base64url');
}

/** The bindings of an entry's metadata, and its language: what "data updated" reads of it. */
function boundOf(metadata: unknown): SideEntry['bound'] {
  if (!isObject(metadata)) return null;
  const bound: BoundSide = {};
  if (isObject(metadata.entities)) bound.entities = metadata.entities as Bound;
  if (isObject(metadata.assets)) bound.assets = metadata.assets as NonNullable<BoundSide['assets']>;
  if (Object.keys(bound).length === 0) return null;
  return typeof metadata.lang === 'string' ? { lang: metadata.lang, ...bound } : bound;
}

function entryOf(path: string, raw: Json, prefix: string): SideEntry {
  const metadata = raw.metadata ?? null;
  const fields = isObject(metadata) && isObject(metadata.fields) ? metadata.fields : undefined;
  return {
    path,
    title: titleOf(metadata),
    rendering: renderingDigest(String(raw.body), metadata, mediaOf(raw, prefix)),
    sourceDigest: text(raw.source_digest),
    fields,
    bound: boundOf(metadata),
  };
}

function entriesOf(all: unknown, prefix: string): Map<string, SideEntry> {
  const entries = new Map<string, SideEntry>();
  if (!isObject(all)) return entries;
  for (const [path, raw] of Object.entries(all)) {
    if (!isObject(raw) || typeof raw.page_id !== 'string') continue;
    entries.set(raw.page_id, entryOf(path, raw, prefix));
  }
  return entries;
}

/** The side its two records give, for a caller that has read them. */
export function sideOfRecords(
  channel: Channel,
  release: string,
  { site, content }: { site: Json; content: Json },
): Side {
  const prefix = channel === 'preview' ? 'preview/' : '';
  return {
    release,
    code: text(site.code_release),
    update: text(site.preview_update),
    entries: entriesOf(content.entries, prefix),
  };
}

/** The pages of the site release `release` of `channel`; refused (thrown) when its records are unreadable. */
export async function readSide(store: Pick<Store, 'get'>, channel: Channel, release: string): Promise<Side> {
  const reader = createRawReader(store);
  const site = await readJson(reader.readSiteReleaseRecord(channel, release as SiteReleaseId));
  const contentId = isObject(site) ? text(site.content_release) : null;
  const content = contentId
    ? await readJson(reader.readContentReleaseRecord(channel, contentId as ContentReleaseId))
    : null;
  if (!isObject(site) || !isObject(content) || !isObject(content.entries))
    throw new Error(`the release records of ${channel} are unreadable`);
  return sideOfRecords(channel, release, { site, content });
}
