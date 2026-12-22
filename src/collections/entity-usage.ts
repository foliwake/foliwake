// The entity domain of the usage index (structured-content.md §6.9): every row of an `entity-uses/1` record, child
// rows included, names a collection and an entity by scope and key, or the whole collection. A `ref` target is a
// child row of its own, so the pages that show a target are found from the records alone.
import type { EntityUse } from '@foliwake/tabular-core';

import { type DomainUsage, type UsedKey, WHOLE } from '../bindings/usage.js';

/** The index key of one entity: its scope and key, unambiguous whatever characters they hold. */
export function entityKey(scope: string, key: string): string {
  return JSON.stringify([scope, key]);
}

function usedKey(use: EntityUse): UsedKey {
  const colon = use.as.indexOf(':');
  const name = use.as.slice(0, colon);
  const key = use.as.slice(colon + 1);
  return { name, key: key === WHOLE ? WHOLE : entityKey(use.scope, key) };
}

export const entityUsage: DomainUsage = {
  domain: 'entities',
  *keysOf(record) {
    const uses = (record as { uses?: unknown }).uses;
    if (!Array.isArray(uses)) throw new Error('entity uses record: no "uses" list');
    for (const use of uses as EntityUse[]) yield usedKey(use);
  },
};
