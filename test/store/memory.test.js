// C1–C5 conformance and ranged reads against the in-memory store (the publisher's test double), and ranged reads
// through a prefixed view of it.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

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

  test('a range copies its own bytes only, and nobody can change the stored ones through them', async () => {
    const MIB = 1024 * 1024;
    await store.putCreateOnly('copied/large', Buffer.alloc(MIB, 7));
    for (const range of ['bytes=9-9', undefined]) {
      const { stream, size } = await store.getStream('copied/large', { range });
      const { value } = await stream.getReader().read();
      assert.deepEqual([value.byteLength, size], [range ? 1 : MIB, range ? 1 : MIB]);
      // A small copy stands in the shared pool of Node, which is far smaller than the object.
      if (range) assert.ok(value.buffer.byteLength < MIB / 4, `${value.buffer.byteLength} bytes for one`);
      value.fill(0);
    }
    const { body } = await store.get('copied/large');
    assert.ok(body.every((byte) => byte === 7));
  });
});

describe('prefixed store: ranged reads pass through under the prefix', () => {
  const store = createPrefixedStore(createMemoryStore(), 'runs/ranged/');
  defineRangedReads(() => ({ store }));
});
