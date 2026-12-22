// The entity binding of a page as a preview prepares it (structured-content.md §6.3–§6.5): the versions it was
// rendered from and its uses record, which is uploaded with the page. A page prepared again keeps its previous
// binding, byte for byte, when its uses record is byte-identical and every bound version can answer under the
// compiling code's rules (§6.4, §6.8); so an unrelated row edit changes no entry. Either way the preview evidence
// names the mapping of now. The versions a new binding names are written to the store the first time they are needed.
import type { JsonValue } from '@foliwake/indexed-file';
import { bytesDigest, type EntityBinding, entityBinding, keepsBinding } from '@foliwake/tabular-core';

import type { PageEvidence } from '../bindings/evidence.js';
import { readUses, usesUpload } from '../bindings/store.js';
import type { PageEntityUse } from '../content/entity-references.js';
import type { Store } from '../store/types.js';
import type { PageEntities } from './page-entities.js';
import { readVersionRules, writeVersion } from './version-store.js';

/** An entry a page had before, as far as its binding goes. */
export interface PreviousEntry {
  metadata: { entities?: EntityBinding | { versions: Record<string, string>; uses: string } };
}

export interface BinderInput {
  store: Pick<Store, 'get' | 'putCreateOnly'>;
  entities: PageEntities;
  /** A reviewed publication: the entities each reviewed page is built from (reference-resolve.ts `pinned`). */
  pinned?: ReadonlyMap<string, PageEntities>;
  /** The entries pages have now (the current preview over live), by page ID; read once, when first needed. */
  previous: () => Promise<ReadonlyMap<string, PreviousEntry>>;
}

/** A page's binding, the upload of its uses record, and its preview evidence. */
export interface BoundPage {
  binding: EntityBinding;
  upload: ReturnType<typeof usesUpload>;
  evidence: PageEvidence;
}

export interface EntityBinder {
  bind(pageId: string, taken: PageEntityUse): Promise<BoundPage>;
}

/** The rules blob of each version the previous binding names, beside the compiling code's; null when one is gone. */
async function rulesOf(input: BinderInput, previous: EntityBinding) {
  const rules: Record<string, { bound: JsonValue; compiling: JsonValue }> = {};
  for (const [name, id] of Object.entries(previous.versions)) {
    const item = input.entities.collections.get(name);
    const bound = item?.kind === 'derived' ? await readVersionRules(input.store, id) : null;
    if (bound === null || item?.kind !== 'derived') return null;
    rules[name] = { bound, compiling: item.version.blobs.rules };
  }
  return rules;
}

/** The previous binding when the keep rule holds, else null. A different uses record is never kept. */
async function keptBinding(input: BinderInput, pageId: string, record: Uint8Array) {
  const previous = (await input.previous()).get(pageId)?.metadata.entities as EntityBinding | undefined;
  if (previous === undefined || previous.uses !== bytesDigest(record)) return null;
  const previousUses = await readUses(input.store, 'entities', previous.uses);
  const rules = previousUses === null ? null : await rulesOf(input, previous);
  if (previousUses === null || rules === null) return null;
  return keepsBinding({ previous, previousUses, currentUses: record, rules }) ? previous : null;
}

function evidenceOf(binding: EntityBinding, taken: PageEntityUse): PageEvidence {
  const names = Object.keys(binding.versions).sort();
  const of = (name: string) => [name, { version: binding.versions[name]!, mapping: taken.mappings[name]! }];
  return { entities: Object.fromEntries(names.map(of)) };
}

/**
 * The binder of one preparation: it stores each version derived now once. A version read back from the store (a
 * reviewed publication builds pages from those) is there already.
 */
export function entityBinder(input: BinderInput): EntityBinder {
  const stored = new Map<string, Promise<void>>();
  const storeVersion = (pageId: string, name: string) => {
    const item = (input.pinned?.get(pageId) ?? input.entities).collections.get(name);
    if (item?.kind !== 'derived') throw new Error(`entity binder: collection ${name} has no version`);
    const { derived } = item;
    if (derived === null) return Promise.resolve();
    if (!stored.has(derived.version.id)) stored.set(derived.version.id, writeVersion(input.store, derived));
    return stored.get(derived.version.id)!;
  };
  return {
    async bind(pageId, taken) {
      const fresh = entityBinding(taken.uses, taken.versions);
      const kept = await keptBinding(input, pageId, fresh.record);
      const binding = kept ?? fresh.binding;
      if (kept === null) for (const name of Object.keys(binding.versions)) await storeVersion(pageId, name);
      return { binding, upload: usesUpload('entities', fresh.record), evidence: evidenceOf(binding, taken) };
    },
  };
}
