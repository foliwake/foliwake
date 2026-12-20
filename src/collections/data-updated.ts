// "Data updated" (structured-content.md §6.6): whether what a page shows from collections differs from the current
// versions, found by direct comparison of the page's own binding. Each use of its uses record is looked up again in
// the version derived now and its `took` computed again; a use whose entity is gone, or whose `took` differs, marks
// the page. Nothing is rendered, and no index of uses across pages is needed (that index comes later).
// The result names the references as the page wrote them, never another key: child rows are not reported.
import { type EntityRow, type EntityUse, type ModelField, tookOfEntity } from '@foliwake/tabular-core';
import { SHELL_LANG } from '@foliwake/release-formats/constants';

import { readUses } from '../bindings/store.js';
import type { Store } from '../store/types.js';
import { entityAt } from './entity-rows.js';
import type { BoundCollection, PageEntities } from './page-entities.js';

/** The page's references whose entity changed, was removed, or whose collection cannot be read now. */
export interface DataUpdate {
  updated: boolean;
  changed: string[];
  removed: string[];
  unavailable: string[];
}

type Verdict = 'same' | 'changed' | 'removed' | 'unavailable';

function derivedOf(entities: PageEntities, name: string): BoundCollection | null {
  const item = entities.collections.get(name);
  return item?.kind === 'derived' ? item : null;
}

/** Finds a `ref` target in the current versions; a missing one makes the use differ. */
function targetIn(entities: PageEntities, scope: string) {
  return (field: ModelField, key: string) => {
    const target = derivedOf(entities, field.collection!);
    const row = target === null ? null : entityAt(target.entities, scope, key);
    if (target === null || row === null) throw new TargetGone();
    return { collection: target.name, scope, model: target.model, row };
  };
}

class TargetGone extends Error {}

function tookNow(bound: BoundCollection, row: EntityRow, use: EntityUse, entities: PageEntities, language: string) {
  const options = { language, defaultLanguage: entities.defaultLanguage, target: targetIn(entities, use.scope) };
  try {
    return tookOfEntity(bound.model, row, use.fields, options);
  } catch (error) {
    if (error instanceof TargetGone) return null;
    throw error;
  }
}

function verdictOf(use: EntityUse, entities: PageEntities, language: string): Verdict {
  const colon = use.as.indexOf(':');
  const bound = derivedOf(entities, use.as.slice(0, colon));
  if (bound === null) return 'unavailable';
  const key = use.as.slice(colon + 1);
  if (key === '*') return 'unavailable'; // whole collections come with block fields
  const row = entityAt(bound.entities, use.scope, key);
  if (row === null) return 'removed';
  return tookNow(bound, row, use, entities, language) === use.took ? 'same' : 'changed';
}

/** Compares a page's uses with the current versions. `language`: the page's language. */
export function dataUpdated(uses: readonly EntityUse[], entities: PageEntities, language: string): DataUpdate {
  const update: DataUpdate = { updated: false, changed: [], removed: [], unavailable: [] };
  // Parent uses only: a parent's `took` holds the display of every `ref` it rendered, so a changed or removed target
  // marks the reference the page wrote. A child row's key comes from a stored entity and is never reported.
  for (const use of uses.filter((u) => u.via === undefined)) {
    const verdict = verdictOf(use, entities, language);
    if (verdict !== 'same' && !update[verdict].includes(use.as)) update[verdict].push(use.as);
  }
  update.updated = update.changed.length + update.removed.length + update.unavailable.length > 0;
  return update;
}

/** An entry as far as its entity binding goes. */
interface BoundEntry {
  metadata: { lang?: string; entities?: { versions: Record<string, string>; uses: string } };
}

/** "Data updated" of one entry from its own binding; null for an entry without one or whose record is gone. */
export async function pageDataUpdated(
  store: Pick<Store, 'get'>,
  entry: BoundEntry,
  entities: PageEntities,
): Promise<DataUpdate | null> {
  const binding = entry.metadata.entities;
  if (binding === undefined) return null;
  const bytes = await readUses(store, 'entities', binding.uses as `sha256:${string}`);
  if (bytes === null) return null;
  const record = JSON.parse(Buffer.from(bytes).toString('utf8')) as { uses: EntityUse[] };
  return dataUpdated(record.uses, entities, entry.metadata.lang ?? SHELL_LANG);
}
