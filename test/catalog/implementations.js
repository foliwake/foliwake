// The two readers of the catalog contract that the rule tests hold to one result: the small reference readers of this
// folder and the engine's (src/catalog). Each reads a store given as a Map of key → record to the state it holds,
// and fails with one of two errors: an integrity failure, or a root it does not read (unsupported).
import { canonicalBytes } from '@foliwake/versioned-repository/canonical';

import { CatalogError } from '../../dist/catalog/index.js';
import { openCatalog } from '../../dist/catalog/journal/catalog.js';
import { replay as engineReplay } from '../../dist/catalog/journal/replay.js';
import { CatalogIntegrityError } from '../../dist/catalog/rules/values.js';
import { createMemoryStore } from '../../dist/store/index.js';
import { IntegrityError, replay as referenceReplay } from './reference-replay.js';
import { UnsupportedRootError, readStore } from './reference-store.js';

/** A failure as both readers report it: `integrity` or `unsupported`, with the reader's own message. */
export class ReadFailure extends Error {
  constructor(kind, message) {
    super(message);
    this.kind = kind;
  }
}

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

function referenceRead(map, scope) {
  try {
    return referenceReplay(scope, readStore(map, scope).entries);
  } catch (error) {
    if (error instanceof IntegrityError) throw new ReadFailure('integrity', error.message);
    if (error instanceof UnsupportedRootError) throw new ReadFailure('unsupported', error.message);
    throw error;
  }
}

async function engineRead(map, scope) {
  try {
    return (await openCatalog({ store: await storeOfMap(map), scope }).read()).state;
  } catch (error) {
    if (!(error instanceof CatalogError)) throw error;
    if (error.code === 'CATALOG_INTEGRITY') throw new ReadFailure('integrity', String(error.details.found));
    if (error.code === 'CATALOG_ROOT_UNSUPPORTED') throw new ReadFailure('unsupported', String(error.details.found));
    throw error;
  }
}

export const IMPLEMENTATIONS = [
  { name: 'reference', IntegrityError, replay: referenceReplay, read: async (map, scope) => referenceRead(map, scope) },
  { name: 'engine', IntegrityError: CatalogIntegrityError, replay: engineReplay, read: engineRead },
];
