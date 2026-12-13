// The complete committed history of a channel, read from the store for backfill and verify (eligibility index
// design §10.1, §10.2): every site release from a head along `parent` to the first one, and every distinct
// content release they name. The expected sets follow the walk's rule (contract §2.1, origin/eligibility.ts),
// written here again on purpose: verify must not share the publisher's code that it checks. No bound but a
// guard against a cycle; a missing or unreadable record makes the history incomplete, never shorter.
import { type Channel, parseEligibilityField } from '@foliwake/release-formats/eligibility';

import {
  type ContentReleaseId,
  type SiteReleaseId,
  type SiteReleaseRecord,
  channelPrefix,
  contentReleaseId,
  contentReleaseKey,
  refKey,
  siteReleaseKey,
  trustRecord,
} from '../publish/records.js';
import { forEachBounded } from '../shared/bounded.js';
import { StoreError } from '../store/errors.js';
import type { Store } from '../store/types.js';

const SITE_RELEASE_ID = /^sr_[0-9a-f]{32,64}$/;
const SHARED_MEDIA = /^media\/([0-9a-f]{64}\.[a-z0-9]+)$/;
const LEGACY_PREVIEW_MEDIA = /^preview\/media\/([0-9a-f]{64}\.[a-z0-9]+)$/;
const CONTENT_READS_AT_ONCE = 8;
/** Far beyond any real history: only a corrupt chain reaches it. */
const MAX_RELEASES = 10_000_000;

/** The sets a channel's committed history proves, by set name. */
export type ChainSets = Record<string, Set<string>>;

export interface ChainRead {
  sets: ChainSets;
  /** The highest valid epoch any release's `eligibility` field carries; 0 when none carries one. */
  epoch: number;
  /** Releases read, newest first. */
  releases: SiteReleaseId[];
  /** Releases whose `eligibility` field is malformed. */
  malformed: SiteReleaseId[];
  /** True when the read stopped at `stopAt`, which it did not read. */
  stoppedAt: SiteReleaseId | null;
}

export class IncompleteHistory extends Error {
  constructor(message: string) {
    super(`The history is incomplete: ${message}`);
    this.name = 'IncompleteHistory';
  }
}

export function emptySets(channel: Channel): ChainSets {
  const sets: ChainSets = { code: new Set(), media: new Set() };
  if (channel === 'preview') sets['preview/media'] = new Set();
  return sets;
}

/** Reads a record; missing, damaged in the store (its bytes fail the store's own check) or not JSON: incomplete. */
async function readJson(store: Store, key: string): Promise<unknown> {
  let got: Awaited<ReturnType<Store['get']>>;
  try {
    got = await store.get(key);
  } catch (error) {
    if (error instanceof StoreError && error.kind === 'integrity') throw new IncompleteHistory(error.message);
    throw error;
  }
  if (got.status !== 'ok') throw new IncompleteHistory(`${key} is missing`);
  try {
    return JSON.parse(got.body.toString('utf8')) as unknown;
  } catch {
    throw new IncompleteHistory(`${key} is not JSON`);
  }
}

/**
 * The epoch of a release's field: a valid one, `malformed` (not exactly one of the two forms), or null when the
 * release has no field.
 */
function fieldEpoch(record: SiteReleaseRecord): number | 'malformed' | null {
  if (!Object.hasOwn(record, 'eligibility')) return null;
  const parsed = parseEligibilityField(record.eligibility);
  return parsed.ok ? parsed.value.epoch : 'malformed';
}

function nextParent(record: SiteReleaseRecord, seen: Set<string>): SiteReleaseId | null {
  const parent: unknown = record.parent;
  if (parent === null) return null;
  if (typeof parent !== 'string' || !SITE_RELEASE_ID.test(parent)) {
    // Never serialized: an untrusted value can be nested deeper than a serializer's stack.
    throw new IncompleteHistory(
      `a release names an invalid parent (a ${Array.isArray(parent) ? 'list' : typeof parent})`,
    );
  }
  if (seen.has(parent) || seen.size >= MAX_RELEASES)
    throw new IncompleteHistory(`the history has a cycle at ${parent}`);
  return parent as SiteReleaseId;
}

/** The code member of a release: live, always; preview, only a migration preview's. */
function addCode(channel: Channel, record: SiteReleaseRecord, sets: ChainSets): void {
  if (channel === 'live' || record.preview_update === 'migration') sets.code!.add(record.code_release);
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** The media keys of a content release: an object of entries, each with an array of strings; else incomplete. */
function mediaKeys(key: string, record: unknown): string[] {
  const entries = isObject(record) ? record.entries : undefined;
  if (!isObject(entries)) throw new IncompleteHistory(`${key} has no entries`);
  const keys: string[] = [];
  for (const entry of Object.values(entries)) {
    const media = isObject(entry) ? entry.media : undefined;
    if (!Array.isArray(media) || media.some((item) => typeof item !== 'string')) {
      throw new IncompleteHistory(`${key} has malformed entries`);
    }
    for (const item of media as string[]) keys.push(item);
  }
  return keys;
}

function addMedia(channel: Channel, keys: readonly string[], sets: ChainSets): void {
  for (const key of keys) {
    const shared = SHARED_MEDIA.exec(key);
    if (shared) sets.media!.add(shared[1]!);
    const legacy = channel === 'preview' ? LEGACY_PREVIEW_MEDIA.exec(key) : null;
    if (legacy) sets['preview/media']!.add(legacy[1]!);
  }
}

/** A content release, checked against the id it is stored under, and its media keys. */
async function contentMediaKeys(store: Store, channel: Channel, id: string): Promise<string[]> {
  const key = contentReleaseKey(id as ContentReleaseId, channelPrefix(channel));
  const record = await readJson(store, key);
  if (contentReleaseId(trustRecord('content-release', record)) !== id) {
    throw new IncompleteHistory(`${key} does not hash to its id`);
  }
  return mediaKeys(key, record);
}

const CONTENT_RELEASE_ID = /^cr_[0-9a-f]{64}$/;
const CODE_RELEASE_ID = /^cd_[0-9a-f]{32,64}$/;

/** A site release with the fields the expected sets rely on checked; records are trusted by type only. */
async function siteRelease(store: Store, channel: Channel, id: SiteReleaseId): Promise<SiteReleaseRecord> {
  const key = siteReleaseKey(id, channelPrefix(channel));
  const value = await readJson(store, key);
  const record = isObject(value) ? value : {};
  const content = record.content_release;
  const code = record.code_release;
  if (typeof content !== 'string' || !CONTENT_RELEASE_ID.test(content)) {
    throw new IncompleteHistory(`${key} names no valid content release`);
  }
  if (typeof code !== 'string' || !CODE_RELEASE_ID.test(code)) {
    throw new IncompleteHistory(`${key} names no valid code release`);
  }
  return trustRecord('site-release', value);
}

interface ReleasesRead {
  read: ChainRead;
  contentReleases: Set<string>;
}

/** The head release, read already by the caller: the walk does not read it again. */
export interface KnownHead {
  id: SiteReleaseId;
  record: SiteReleaseRecord;
}

async function readReleases(
  store: Store,
  channel: Channel,
  head: SiteReleaseId,
  stopAt: SiteReleaseId | null,
  known?: KnownHead,
) {
  const read: ChainRead = { sets: emptySets(channel), epoch: 0, releases: [], malformed: [], stoppedAt: null };
  const result: ReleasesRead = { read, contentReleases: new Set() };
  const seen = new Set<string>();
  for (let id: SiteReleaseId | null = head; id !== null;) {
    if (id === stopAt) {
      read.stoppedAt = id;
      break;
    }
    seen.add(id);
    const record = known?.id === id ? known.record : await siteRelease(store, channel, id);
    const epoch = fieldEpoch(record);
    if (epoch === 'malformed') read.malformed.push(id);
    else if (epoch !== null) read.epoch = Math.max(read.epoch, epoch);
    read.releases.push(id);
    addCode(channel, record, read.sets);
    result.contentReleases.add(record.content_release);
    id = nextParent(record, seen);
  }
  return result;
}

/**
 * Reads the history from `head` to its first release, or to `stopAt` (not read), and the sets it proves.
 * Throws IncompleteHistory when a record is missing or unreadable, or the chain is broken.
 */
export async function readChain(
  store: Store,
  channel: Channel,
  head: SiteReleaseId,
  stopAt: SiteReleaseId | null = null,
  known?: KnownHead,
): Promise<ChainRead> {
  const { read, contentReleases } = await readReleases(store, channel, head, stopAt, known);
  await forEachBounded([...contentReleases], CONTENT_READS_AT_ONCE, async (id) => {
    addMedia(channel, await contentMediaKeys(store, channel, id), read.sets);
  });
  return read;
}

/** The sets as sorted arrays, for the format's build. */
export function setsAsArrays(sets: ChainSets): Record<string, string[]> {
  return Object.fromEntries(Object.entries(sets).map(([name, members]) => [name, [...members].sort()]));
}

/**
 * The head a channel's reference names, with its record; null only when there is no reference at all. A
 * reference that is not a `site-ref/1` of this channel naming a valid release id is incomplete history, never "no
 * history". Its site must be this site; or, when `boundToSite` (the store's own binding names this site: an
 * adopted legacy install, also after a storage move), a non-empty legacy name that its release record carries too.
 */
export async function readRefHead(
  store: Store,
  site: string,
  channel: Channel,
  boundToSite = false,
): Promise<KnownHead | null> {
  const key = refKey(channel);
  const got = await store.get(key);
  if (got.status !== 'ok') return null;
  let ref: unknown;
  try {
    ref = JSON.parse(got.body.toString('utf8')) as unknown;
  } catch {
    throw new IncompleteHistory(`${key} is not JSON`);
  }
  const fields = isObject(ref) ? ref : {};
  const id = fields.site_release;
  const refused = new IncompleteHistory(`${key} is not a reference of site ${site}, channel ${channel}, to a release`);
  if (fields.schema !== 'site-ref/1' || fields.channel !== channel) throw refused;
  if (typeof id !== 'string' || !SITE_RELEASE_ID.test(id)) throw refused;
  const record = await siteRelease(store, channel, id as SiteReleaseId);
  if (!namesThisSite(fields.site, record, site, boundToSite)) throw refused;
  return { id: id as SiteReleaseId, record };
}

/**
 * The reference and its release name the same site: this one, or (in a store bound to this site) a non-empty
 * legacy name. Adoption provenance is not checked: a storage move does not keep it (see the limitations).
 */
function namesThisSite(refSite: unknown, record: SiteReleaseRecord, site: string, boundToSite: boolean): boolean {
  if (typeof refSite !== 'string' || refSite === '' || record.site !== refSite) return false;
  return refSite === site || boundToSite;
}
