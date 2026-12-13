// C1–C5 conformance and ranged reads against the in-memory store (the publisher's test double), and ranged reads
// through a prefixed view of it.
import '../isolate-ledger.js';
import { describe } from 'node:test';

import { createMemoryStore, createPrefixedStore } from '@foliwake/versioned-repository/store';
import { defineConformance } from './conformance.js';
import { defineRangedReads } from './ranged-reads.js';

describe('memory store conformance (C1–C5)', () => {
  // One backing store; the "second client" is the same object (no network).
  const store = createMemoryStore();
  defineConformance(() => ({ store, secondClient: store }));
});

describe('memory store: ranged reads', () => {
  const store = createMemoryStore();
  defineRangedReads(() => ({ store }));
});

describe('prefixed store: ranged reads pass through under the prefix', () => {
  const store = createPrefixedStore(createMemoryStore(), 'runs/ranged/');
  defineRangedReads(() => ({ store }));
});
