// C1–C5 conformance against the in-memory store (the publisher's test double).
import '../isolate-ledger.js';
import { describe } from 'node:test';

import { createMemoryStore } from '../../dist/store/index.js';
import { defineConformance } from './conformance.js';

describe('memory store conformance (C1–C5)', () => {
  // One backing store; the "second client" is the same object (no network).
  const store = createMemoryStore();
  defineConformance(() => ({ store, secondClient: store }));
});
