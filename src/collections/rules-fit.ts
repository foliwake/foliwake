// Whether the versions pages are bound to fit the collections of a code (structured-content.md §6.4, §6.7, §6.8):
// the rules blob of each bound version, read back from the store, against the code's, by the reuse function of
// tabular-core. A version fits when it can answer under the code's rules: equal rules, or rules that read a subset of
// what it holds. The mapping is not in the rules.
import type { JsonValue } from '@foliwake/indexed-file';
import {
  type CollectionSite,
  digestOf,
  type Digest,
  mappingBlob,
  reuseRefusal,
  rulesBlob,
} from '@foliwake/tabular-core';

import { bindingsOf } from '../bindings/records.js';
import type { Store } from '../store/types.js';
import { readVersionRules } from './version-store.js';

/** One collection of a code: its rules blob and digest, and its mapping digest. */
export interface CodeCollection {
  rules: JsonValue;
  digest: Digest;
  mapping: Digest;
}

/** A code's rules and mapping of one collection; null when it has no such collection. */
export function codeCollection(site: CollectionSite | null, name: string): CodeCollection | null {
  const collection = site?.collections.get(name);
  if (collection === undefined) return null;
  const model = site!.models.get(collection.model)!;
  const rules = rulesBlob(model, collection);
  return { rules, digest: digestOf(rules), mapping: digestOf(mappingBlob(model, collection)) };
}

/** A bound version against a code: it fits, or why not; `bound` is its rules blob when the store has it. */
export type VersionFit =
  { fits: true; bound: JsonValue } | { fits: false; why: string; bound: JsonValue | null; removed: boolean };

/** Whether the version `id` of collection `name` can answer under the code's collection (`code`, null: none). */
export async function versionFit(
  store: Pick<Store, 'get'>,
  name: string,
  id: string,
  code: CodeCollection | null,
): Promise<VersionFit> {
  const bound = await readVersionRules(store, id);
  if (code === null) return { fits: false, why: `the code has no collection "${name}"`, bound, removed: true };
  if (bound === null) return { fits: false, why: 'its version is no longer stored', bound, removed: false };
  const why = reuseRefusal(bound, code.rules);
  return why === null ? { fits: true, bound } : { fits: false, why, bound, removed: false };
}

/** An entry as far as its entity binding goes. */
export interface BoundEntry {
  page_id: string;
  metadata: object;
}

/** Collection → version → the pages bound to it, for every entity binding among `entries`. */
export function versionsByCollection(entries: Iterable<BoundEntry>): Map<string, Map<string, string[]>> {
  const byCollection = new Map<string, Map<string, string[]>>();
  for (const entry of entries) {
    const versions = bindingsOf(entry.metadata).entities?.versions ?? {};
    for (const [name, version] of Object.entries(versions)) {
      if (!byCollection.has(name)) byCollection.set(name, new Map());
      const pages = byCollection.get(name)!;
      pages.set(version, [...(pages.get(version) ?? []), entry.page_id]);
    }
  }
  return byCollection;
}
