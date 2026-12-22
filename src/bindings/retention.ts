// The retention traversal of bindings (structured-content.md §4.4 "Retention"; media-catalog.md §7.1): one walk over
// the entries of every retained channel that yields the private objects their bindings name. A uses record, the
// objects of a bound version and a preview's evidence are kept while any retained channel names them: an entry of
// a pending, waiting or unknown operation, of the preview reference, or of a release in the restorable history.
//
// The walk is shared; which objects one bound version roots belongs to its domain (`DomainObjects`). Nothing in
// Foliwake deletes stored objects yet: these roots are what a collector must keep when there is one.
import { type PageEvidence, readEvidence } from './evidence.js';
import { type BindingDomain, bindingsOf } from './records.js';
import { evidenceKey, usesKey } from './store.js';
import type { Store } from '../store/types.js';

/** Keys a collector must keep, and prefixes under which it must keep every key. */
export interface BindingRoots {
  keys: Set<string>;
  prefixes: Set<string>;
}

/** The objects one bound version roots in its domain. */
export interface DomainRoots {
  keys: string[];
  prefixes: string[];
}

/** What one domain says about a bound version: the objects it roots. */
export interface DomainObjects {
  roots(store: Pick<Store, 'get'>, name: string, version: unknown): Promise<DomainRoots>;
}

export type DomainObjectsMap = { [D in BindingDomain]?: DomainObjects };

/** One retained channel: its entries and, for a preview site release, the evidence written beside it. */
export interface RetainedChannel {
  entries: Iterable<{ metadata: object }>;
  /** A preview site release whose evidence is kept with it; absent: none. */
  evidence?: string | null;
}

interface Walk {
  store: Pick<Store, 'get'>;
  domains: DomainObjectsMap;
  roots: BindingRoots;
  /** `<domain>\n<name>\n<version>` of the versions already walked. */
  seen: Set<string>;
}

async function addVersion(walk: Walk, domain: BindingDomain, name: string, version: unknown): Promise<void> {
  const id = `${domain}\n${name}\n${JSON.stringify(version)}`;
  if (walk.seen.has(id)) return;
  walk.seen.add(id);
  const objects = walk.domains[domain];
  if (objects === undefined) throw new Error(`retention: no objects of the binding domain ${domain}`);
  const { keys, prefixes } = await objects.roots(walk.store, name, version);
  for (const key of keys) walk.roots.keys.add(key);
  for (const prefix of prefixes) walk.roots.prefixes.add(prefix);
}

async function addEntry(walk: Walk, metadata: object): Promise<void> {
  const bindings = bindingsOf(metadata);
  for (const domain of Object.keys(bindings) as BindingDomain[]) {
    const binding = bindings[domain]!;
    walk.roots.keys.add(usesKey(domain, binding.uses));
    for (const [name, version] of Object.entries(binding.versions)) await addVersion(walk, domain, name, version);
  }
}

/** The evidence of a preview site release, and the versions it names (they equal those of its entries). */
async function addEvidence(walk: Walk, siteRelease: string): Promise<void> {
  const pages = await readEvidence(walk.store, siteRelease);
  if (Object.keys(pages).length === 0) return;
  walk.roots.keys.add(evidenceKey(siteRelease));
  for (const evidence of Object.values(pages) as PageEvidence[]) {
    for (const domain of Object.keys(evidence) as BindingDomain[]) {
      const named: Record<string, { version: unknown }> = evidence[domain] ?? {};
      for (const [name, { version }] of Object.entries(named)) await addVersion(walk, domain, name, version);
    }
  }
}

/** The private objects the bindings of the retained channels name. */
export async function bindingRoots(
  store: Pick<Store, 'get'>,
  channels: Iterable<RetainedChannel>,
  domains: DomainObjectsMap,
): Promise<BindingRoots> {
  const walk: Walk = { store, domains, roots: { keys: new Set(), prefixes: new Set() }, seen: new Set() };
  for (const channel of channels) {
    for (const entry of channel.entries) await addEntry(walk, entry.metadata);
    if (channel.evidence) await addEvidence(walk, channel.evidence);
  }
  return walk.roots;
}

/** True when a collector must keep `key`: a root names it, or a root prefix holds it. */
export function isRetained(roots: BindingRoots, key: string): boolean {
  return roots.keys.has(key) || [...roots.prefixes].some((prefix) => key.startsWith(prefix));
}
