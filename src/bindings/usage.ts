// The usage index of a channel's bindings (structured-content.md §6.9; media-catalog.md §S.4): for one site release
// and one binding domain, which pages use what. Domain-neutral: `name` is what the domain binds (a collection, a
// catalog item) and `key` what one use names in it (an entity, a version), with `*` for a use of the whole.
//
// It is derived from the uses records the entries name, never from page bodies: the distinct records are fetched
// with bounded concurrency. A record the store does not have makes that page's usage **unknown**, never empty.
// Storing it, and trusting a stored one, is usage-cache.ts's. Name and key dictionaries have no prototype, so a
// name such as `constructor` is a name like any other.
import { type Digest, digestRecord } from '../shared/canonical.js';
import type { Store } from '../store/types.js';
import { type BindingDomain, bindingsOf } from './records.js';
import { readUses } from './store.js';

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
  /** The digest of the sorted `[page, uses record digest]` pairs it was built from (`usesPairsDigest`). */
  bindings: Digest;
  /** The digest of the canonical JSON of `uses` (`usesPayloadDigest`): a stored index is whole only when it holds. */
  payload: Digest;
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

/** Page → the digest of its uses record in `domain`, for the entries with such a binding. */
export function usesDigests(domain: BindingDomain, entries: Iterable<UsageEntry>): Map<string, Digest> {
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

/** A dictionary without a prototype: every key, `constructor` and `__proto__` included, is its own. */
const dictionary = <T>(): Record<string, T> => Object.create(null) as Record<string, T>;

function addUse(uses: UsageIndex['uses'], { name, key }: UsedKey, page: string): void {
  const byKey = Object.hasOwn(uses, name) ? uses[name]! : (uses[name] = dictionary<string[]>());
  const pages = Object.hasOwn(byKey, key) ? byKey[key]! : (byKey[key] = []);
  if (pages.at(-1) !== page) pages.push(page);
}

/** The digest of the sorted `[page, uses record digest]` pairs: what an index answers for. */
export function usesPairsDigest(digests: ReadonlyMap<string, Digest>): Digest {
  return digestRecord([...digests].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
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
  const index: Omit<UsageIndex, 'payload'> = {
    schema: USAGE_SCHEMA,
    domain: usage.domain,
    site_release: siteRelease,
    bindings: usesPairsDigest(digests),
    pages: digests.size,
    uses: dictionary(),
    unknown: [],
  };
  for (const page of [...digests.keys()].sort()) {
    const keys = records.get(digests.get(page)!)!;
    if (keys === null) index.unknown.push(page);
    else for (const used of keys) addUse(index.uses, used, page);
  }
  return { ...index, payload: usesPayloadDigest(index.uses) };
}

/** The digest of the canonical JSON of an index's `uses`. */
export function usesPayloadDigest(uses: UsageIndex['uses']): Digest {
  return digestRecord(uses);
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
