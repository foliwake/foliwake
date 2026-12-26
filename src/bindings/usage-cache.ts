// The stored usage index of a site release (structured-content.md §6.9): a cache beside the uses records, create-only,
// rebuilt from them whenever it is missing. A stored index is trusted only for the bindings it was built from (the
// digest of the sorted page/record pairs) and only when its payload is whole: the digest of its `uses` must equal the
// `payload` digest it was stored with, so a lost or truncated mapping is caught even under an intact header. Records can still go missing after
// it was stored, so every distinct record is checked to exist (bounded, without reading it): a page whose record
// is gone is unknown, never a page that uses nothing.
import { canonicalJsonBytes, type JsonValue } from '@foliwake/indexed-file';

import type { Digest } from '../shared/canonical.js';
import type { Store } from '../store/types.js';
import type { BindingDomain } from './records.js';
import { BINDINGS_PREFIX, readJsonObject, usesKey } from './store.js';
import {
  boundedMap,
  buildUsageIndex,
  type DomainUsage,
  USAGE_SCHEMA,
  type UsageEntry,
  type UsageIndex,
  usesDigests,
  usesPairsDigest,
  usesPayloadDigest,
} from './usage.js';

/** Existence checks run at once on a stored index's records. */
export const EXISTENCE_CONCURRENCY = 32;

const SITE_RELEASE = /^sr_[0-9a-f]{32}$/;

/** The key of the stored usage index of a site release. */
export function usageKey(domain: BindingDomain, siteRelease: string): string {
  if (!SITE_RELEASE.test(siteRelease)) throw new Error(`usage: "${siteRelease}" is not a site release ID`);
  return `${BINDINGS_PREFIX}${domain}/usage/${siteRelease}.json`;
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isPageList = (value: unknown, pages: ReadonlySet<string>) =>
  Array.isArray(value) && value.length > 0 && value.every((page) => typeof page === 'string' && pages.has(page));

/** Every name holds keys, every key a non-empty list of the bound pages. */
function wholeUses(uses: unknown, pages: ReadonlySet<string>): boolean {
  if (!isObject(uses)) return false;
  return Object.values(uses).every(
    (byKey) => isObject(byKey) && Object.values(byKey).every((v) => isPageList(v, pages)),
  );
}

/** What a stored index must be to answer for these bindings. */
interface Expected {
  domain: BindingDomain;
  siteRelease: string;
  bindings: Digest;
  pages: ReadonlySet<string>;
}

function answersFor(value: unknown, expected: Expected): value is UsageIndex {
  if (!isObject(value) || value.schema !== USAGE_SCHEMA) return false;
  const header = value.domain === expected.domain && value.site_release === expected.siteRelease;
  const whole = Array.isArray(value.unknown) && value.unknown.length === 0 && value.pages === expected.pages.size;
  if (!header || !whole || value.bindings !== expected.bindings || !wholeUses(value.uses, expected.pages)) return false;
  return typeof value.payload === 'string' && value.payload === usesPayloadDigest(value.uses as UsageIndex['uses']);
}

/** Stores a complete index create-only; an index with unknown pages is not kept, so it is built again. */
async function keep(store: Pick<Store, 'putCreateOnly'>, index: UsageIndex): Promise<void> {
  if (index.unknown.length > 0) return;
  const bytes = canonicalJsonBytes(index as unknown as JsonValue);
  await store.putCreateOnly(usageKey(index.domain, index.site_release), bytes, 'application/json');
}

type Reader = Pick<Store, 'get'> & Partial<Pick<Store, 'head' | 'putCreateOnly'>>;

/** Whether the store has a key: `head` when it can, else a read. */
async function exists(store: Reader, key: string): Promise<boolean> {
  const found = store.head ? await store.head(key) : await store.get(key);
  return found.status === 'ok';
}

/** The pages whose uses record the store does not have now. Sorted. */
export async function missingPages(store: Reader, domain: BindingDomain, digests: ReadonlyMap<string, Digest>) {
  const distinct = [...new Set(digests.values())];
  const found = await boundedMap(distinct, EXISTENCE_CONCURRENCY, (digest) => exists(store, usesKey(domain, digest)));
  return [...digests]
    .filter(([, digest]) => !found.get(digest))
    .map(([page]) => page)
    .sort();
}

/** How an index was had: read from the store, or built from the uses records. */
export type UsageOrigin = 'stored' | 'built';

/**
 * The usage index of a site release: the stored one when it answers for these entries, with the pages whose record
 * is gone now as unknown; else built from the entries' uses records and stored. A store that cannot write gets the
 * index built each time.
 */
export async function usageIndexOf(
  store: Reader,
  usage: DomainUsage,
  siteRelease: string,
  entries: Iterable<UsageEntry>,
): Promise<{ index: UsageIndex; origin: UsageOrigin }> {
  const list = [...entries];
  const digests = usesDigests(usage.domain, list);
  const expected = {
    domain: usage.domain,
    siteRelease,
    bindings: usesPairsDigest(digests),
    pages: new Set(digests.keys()),
  };
  const stored = await readJsonObject(store, usageKey(usage.domain, siteRelease)).catch(() => null);
  if (answersFor(stored, expected)) {
    const unknown = await missingPages(store, usage.domain, digests);
    return { index: { ...stored, unknown }, origin: 'stored' };
  }
  const index = await buildUsageIndex(store, usage, siteRelease, list);
  if (store.putCreateOnly) await keep(store as Pick<Store, 'putCreateOnly'>, index);
  return { index, origin: 'built' };
}
