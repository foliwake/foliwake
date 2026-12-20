// The usage index of a channel's bindings (structured-content.md §6.9; media-catalog.md §S.4): for one site release
// and one binding domain, which pages use what. Domain-neutral: `name` is what the domain binds (a collection, a
// catalog item) and `key` what one use names in it (an entity, a version), with `*` for a use of the whole.
//
// It is derived from the uses records the entries name, never from page bodies: the distinct records are fetched
// with bounded concurrency. A record the store does not have makes that page's usage **unknown**, never empty.
// A complete index is stored beside the records, create-only, under the site release it describes, so it is read
// once; it is a cache, rebuilt from the records whenever it is missing, and roots nothing.
import { canonicalJsonBytes, type JsonValue } from '@foliwake/indexed-file';

import type { Digest } from '../shared/canonical.js';
import type { Store } from '../store/types.js';
import { type BindingDomain, bindingsOf } from './records.js';
import { BINDINGS_PREFIX, readJsonObject, readUses } from './store.js';

export const USAGE_SCHEMA = 'binding-usage/1';

/** The key of a use of the whole of a name (a whole collection). */
export const WHOLE = '*';

/** Uses records fetched at once while an index is built. */
export const USAGE_CONCURRENCY = 16;

/** The usage of one domain in one site release. */
export interface UsageIndex {
  schema: typeof USAGE_SCHEMA;
  domain: BindingDomain;
  site_release: string;
  /** Pages with a binding of the domain. */
  pages: number;
  /** Name → key → the pages that use it, sorted; key `*`: the pages that use the whole. */
  uses: Record<string, Record<string, string[]>>;
  /** Pages whose uses record the store does not have: what they use is unknown. Sorted. */
  unknown: string[];
}

/** One thing a uses record names. */
export interface UsedKey {
  name: string;
  key: string;
}

/** What a domain reads from one of its uses records. */
export interface DomainUsage {
  domain: BindingDomain;
  keysOf(record: unknown): Iterable<UsedKey>;
}

/** An entry as far as its bindings go. */
export interface UsageEntry {
  page_id: string;
  metadata: object;
}

const SITE_RELEASE = /^sr_[0-9a-f]{32}$/;

/** The key of the stored usage index of a site release. */
export function usageKey(domain: BindingDomain, siteRelease: string): string {
  if (!SITE_RELEASE.test(siteRelease)) throw new Error(`usage: "${siteRelease}" is not a site release ID`);
  return `${BINDINGS_PREFIX}${domain}/usage/${siteRelease}.json`;
}

/** Page → the digest of its uses record in `domain`, for the entries with such a binding. */
function usesDigests(domain: BindingDomain, entries: Iterable<UsageEntry>): Map<string, Digest> {
  const digests = new Map<string, Digest>();
  for (const entry of entries) {
    const binding = bindingsOf(entry.metadata)[domain];
    if (binding !== undefined) digests.set(entry.page_id, binding.uses);
  }
  return digests;
}

/** Calls `work` on every item, at most `limit` at once, and keeps each answer by its item. */
export async function boundedMap<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>) {
  const answers = new Map<T, R>();
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++]!;
      answers.set(item, await work(item));
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return answers;
}

/** The keys each distinct record names; null for a record the store does not have. */
async function keysByRecord(store: Pick<Store, 'get'>, usage: DomainUsage, digests: Iterable<Digest>) {
  const distinct = [...new Set(digests)];
  return boundedMap(distinct, USAGE_CONCURRENCY, async (digest) => {
    const bytes = await readUses(store, usage.domain, digest);
    if (bytes === null) return null;
    return [...usage.keysOf(JSON.parse(Buffer.from(bytes).toString('utf8')))];
  });
}

function addUse(uses: UsageIndex['uses'], { name, key }: UsedKey, page: string): void {
  const byKey = (uses[name] ??= {});
  const pages = (byKey[key] ??= []);
  if (pages.at(-1) !== page) pages.push(page);
}

/** The usage of `domain` in the entries of a site release, read from their uses records. */
export async function buildUsageIndex(
  store: Pick<Store, 'get'>,
  usage: DomainUsage,
  siteRelease: string,
  entries: Iterable<UsageEntry>,
): Promise<UsageIndex> {
  const digests = usesDigests(usage.domain, entries);
  const records = await keysByRecord(store, usage, digests.values());
  const index: UsageIndex = {
    schema: USAGE_SCHEMA,
    domain: usage.domain,
    site_release: siteRelease,
    pages: digests.size,
    uses: {},
    unknown: [],
  };
  for (const page of [...digests.keys()].sort()) {
    const keys = records.get(digests.get(page)!)!;
    if (keys === null) index.unknown.push(page);
    else for (const used of keys) addUse(index.uses, used, page);
  }
  return index;
}

function isUsageIndex(value: unknown, domain: BindingDomain, siteRelease: string): value is UsageIndex {
  const index = value as Partial<UsageIndex> | null;
  return index?.schema === USAGE_SCHEMA && index.domain === domain && index.site_release === siteRelease;
}

/** Stores a complete index create-only; an index with unknown pages is not kept, so it is built again. */
async function keep(store: Pick<Store, 'putCreateOnly'>, index: UsageIndex): Promise<void> {
  if (index.unknown.length > 0) return;
  const bytes = canonicalJsonBytes(index as unknown as JsonValue);
  await store.putCreateOnly(usageKey(index.domain, index.site_release), bytes, 'application/json');
}

/** How an index was had: read from the store, or built from the uses records. */
export type UsageOrigin = 'stored' | 'built';

/**
 * The usage index of a site release: the stored one, else built from the entries' uses records and stored. A store
 * that cannot write (`putCreateOnly` absent) gets the index built each time.
 */
export async function usageIndexOf(
  store: Pick<Store, 'get'> & Partial<Pick<Store, 'putCreateOnly'>>,
  usage: DomainUsage,
  siteRelease: string,
  entries: Iterable<UsageEntry>,
): Promise<{ index: UsageIndex; origin: UsageOrigin }> {
  const stored = await readJsonObject(store, usageKey(usage.domain, siteRelease));
  if (isUsageIndex(stored, usage.domain, siteRelease)) return { index: stored, origin: 'stored' };
  const index = await buildUsageIndex(store, usage, siteRelease, entries);
  if (store.putCreateOnly) await keep(store as Pick<Store, 'putCreateOnly'>, index);
  return { index, origin: 'built' };
}

/** The pages that use `key` of `name`. */
export function pagesUsing(index: UsageIndex, name: string, key: string): readonly string[] {
  const byKey = Object.hasOwn(index.uses, name) ? index.uses[name]! : {};
  return Object.hasOwn(byKey, key) ? byKey[key]! : [];
}

/** The pages that use the whole of `name`. */
export function pagesUsingWhole(index: UsageIndex, name: string): readonly string[] {
  return pagesUsing(index, name, WHOLE);
}
