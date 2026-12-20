// The bindings of a content entry (structured-content.md §6.3): per domain, the versions a page was rendered from and
// the digest of its private uses record. One shape for every domain, under the domain's own name in the entry's
// metadata (`entities`; `assets` joins with the media catalog). What a version is, and when an old binding may be
// kept, belong to each domain; the digest over all of them, the publication guard and the page cache context do not.
import { type Digest, digestRecord } from '../shared/canonical.js';

/**
 * What a bound version is in each domain: a collection version ID (`cv_<hex>`) for entities; for assets, keyed by
 * `<item id>@<version>`, the stored file's facts (media-catalog.md §3.2).
 */
export interface DomainVersions {
  entities: string;
  assets: Readonly<Record<string, unknown>>;
}

/** The binding domains, each a member of `metadata` of the same name. No entry has `assets` until the catalog. */
export const BINDING_DOMAINS = ['entities', 'assets'] as const satisfies ReadonlyArray<keyof DomainVersions>;

export type BindingDomain = (typeof BINDING_DOMAINS)[number];

/** One domain's binding on a content entry. */
export interface DomainBinding<D extends BindingDomain = BindingDomain> {
  /** Name (a collection, an item version) → the version the page was rendered from. */
  versions: Record<string, DomainVersions[D]>;
  /** The digest of the domain's uses record, a private blob of the store (store.ts). */
  uses: Digest;
}

export type Bindings = { [D in BindingDomain]?: DomainBinding<D> };

/** The metadata an entry carries its bindings in. */
type BindingMetadata = object;

/** The bindings an entry's metadata holds; {} for an entry without any. */
export function bindingsOf(metadata: BindingMetadata): Bindings {
  const bindings: Bindings = {};
  for (const domain of BINDING_DOMAINS) {
    const binding = (metadata as Record<string, unknown>)[domain];
    if (binding !== undefined) Object.assign(bindings, { [domain]: binding });
  }
  return bindings;
}

/** True when an entry's metadata holds a binding of any domain. */
export function hasBindings(metadata: BindingMetadata): boolean {
  return Object.keys(bindingsOf(metadata)).length > 0;
}

/**
 * One digest over every binding of an entry, each domain hashed under its own name; null for an entry without any.
 * The comparison of a reviewed preview adds it where it compares less than the whole entry (publication, later).
 */
export function bindingsDigest(metadata: BindingMetadata): Digest | null {
  const bindings = bindingsOf(metadata);
  return Object.keys(bindings).length === 0 ? null : digestRecord(bindings);
}

/** The pages among `entries` that have a binding, sorted. */
export function boundPages(entries: Iterable<{ page_id: string; metadata: BindingMetadata }>): string[] {
  const pages = [...entries].filter((entry) => hasBindings(entry.metadata)).map((entry) => entry.page_id);
  return [...new Set(pages)].sort();
}

/**
 * What a page cache adds to its context for the versions pages are bound to: nothing without any, so the cache of a
 * site without bindings is unchanged; else their digest, so a cached page is never reused under other versions.
 */
export function bindingsCacheContext(versions: { [D in BindingDomain]?: Record<string, DomainVersions[D]> } | null): {
  bindings?: Digest;
} {
  if (versions === null || Object.keys(versions).length === 0) return {};
  return { bindings: digestRecord(versions) };
}
