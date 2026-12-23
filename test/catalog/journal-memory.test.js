// The catalog journal conformance suite on the memory store. Two "processes" are two catalogs, each with a cache
// of its own, over one store.
import '../isolate-ledger.js';
import { describe } from 'node:test';

import { createMemoryStore } from '../../dist/store/index.js';
import { defineJournalConformance } from './journal-conformance.js';
import { defineJournalEdges } from './journal-edges.js';

const fresh = () => {
  const store = createMemoryStore();
  return { store, second: store };
};

describe('catalog journal on the memory store', () => {
  defineJournalConformance(fresh);
  defineJournalEdges(fresh);
});
