// The two readers of the catalog contract that the rule tests hold to one result: the small reference readers of
// this folder and the engine's (src/catalog/journal). Each gives `replay(scope, entries)` and
// `readJournal(store, scope)` over a Map of key → record, and the error class of an integrity failure.
import { canonicalBytes } from '@foliwake/versioned-repository/canonical';

import { readJournal as engineReadJournal } from '../../dist/catalog/journal/chain.js';
import { replay as engineReplay } from '../../dist/catalog/journal/replay.js';
import { CatalogIntegrityError } from '../../dist/catalog/rules/values.js';
import { createMemoryStore } from '../../dist/store/index.js';
import { IntegrityError, replay as referenceReplay } from './reference-replay.js';
import { readJournal as referenceReadJournal } from './reference-store.js';

/**
 * A store holding each record at its key, as a writer stores it: its canonical bytes. A record that canonical JSON
 * cannot write (a test of a fraction) is stored as plain JSON, which is how such bytes would reach a reader.
 */
export async function storeOfMap(map) {
  const store = createMemoryStore();
  for (const [key, record] of map) {
    let bytes;
    try {
      bytes = canonicalBytes(record);
    } catch {
      bytes = Buffer.from(JSON.stringify(record));
    }
    await store.putCreateOnly(key, bytes, 'application/json');
  }
  return store;
}

export const IMPLEMENTATIONS = [
  {
    name: 'reference',
    IntegrityError,
    replay: referenceReplay,
    readJournal: async (map, scope) => referenceReadJournal(map, scope),
  },
  {
    name: 'engine',
    IntegrityError: CatalogIntegrityError,
    replay: engineReplay,
    readJournal: async (map, scope) => {
      const chain = await engineReadJournal(await storeOfMap(map), scope);
      return chain.entries.map((found) => found.entry);
    },
  },
];
