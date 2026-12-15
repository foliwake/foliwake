// A caller's admission and signal through the native bounded reads of the memory store and the filesystem store
// (SQLite, with an inline row and with a streamed body): every read admitted once by its real size against one
// shared budget, a refused admission that materializes nothing, and a cancelled read that reads nothing. S3 has
// its own test (s3-bounded-admission.test.js).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, beforeEach, describe, test } from 'node:test';

import { resetInstrumentation, setInstrumentation } from '@foliwake/versioned-repository/instrumentation';
import { createMemoryStore, createPrefixedStore, readBounded } from '@foliwake/versioned-repository/store';
import { createFilesystemStore } from '@foliwake/versioned-repository/store/filesystem';

import {
  assertsAbortedBeforeRead,
  assertsBudgetStops,
  assertsNotAsked,
  assertsUnevenBatch,
  sharedBudget,
} from './bounded-admission-cases.js';
import { streamOf } from './stream-put-conformance.js';

const KiB = 1024;
const MiB = 1024 * KiB;
const CEILING = 8 * MiB;
/** More than one chunk, so a streamed body is kept as chunks. */
const STREAMED = 5 * MiB;

const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'foliwake-bounded-admission-')));
const opened = [];
after(() => {
  for (const store of opened) store.close();
  rmSync(base, { recursive: true, force: true });
});

let n = 0;
function freshFilesystem() {
  const store = createFilesystemStore({ root: path.join(base, `root-${++n}`) });
  opened.push(store);
  return store;
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const putStreamed = (store, key, bytes) =>
  store.putStreamCreateOnly(key, streamOf(bytes).stream, { bytes: bytes.byteLength, sha256: sha256(bytes) });

let counters;
beforeEach(() => {
  counters = {};
  const count = (name, value = 1) => {
    counters[name] = (counters[name] ?? 0) + value;
  };
  setInstrumentation({ count, countAccess() {} });
});
afterEach(() => resetInstrumentation());

/** Every BLOB byte SQLite returned to the reads, counted as it was selected. */
const selectedBytes = () =>
  (counters['store.filesystem.bounded.inline-bytes'] ?? 0) + (counters['store.filesystem.bounded.chunk-bytes'] ?? 0);

/** Objects of an uneven batch: one large, three small. */
function unevenObjects(largeBytes) {
  const large = ['large', randomBytes(largeBytes)];
  const smalls = [1, 2, 3].map((n) => [`small-${n}`, randomBytes(n * KiB)]);
  return [large, ...smalls];
}

async function fill(store, objects, put = (key, bytes) => store.putCreateOnly(key, bytes)) {
  for (const [key, bytes] of objects) await put(key, bytes);
}

describe('the memory store', () => {
  test('an uneven batch against one budget: each read admitted once, by its real size', async () => {
    const store = createMemoryStore();
    const objects = unevenObjects(64 * KiB);
    await fill(store, objects);
    await assertsUnevenBatch(store, objects, CEILING);
  });

  test('a batch past the budget stops at the read that does not fit, nothing of it copied', async () => {
    const store = createMemoryStore();
    const [large, small] = unevenObjects(64 * KiB);
    await fill(store, [large, small]);
    const copies = [];
    const from = Buffer.from;
    Buffer.from = (value, ...rest) => {
      const copy = from.call(Buffer, value, ...rest);
      copies.push(copy.byteLength);
      return copy;
    };
    try {
      await assertsBudgetStops(store, [small, large], CEILING);
    } finally {
      Buffer.from = from;
    }
    assert.ok(!copies.includes(large[1].byteLength), 'the refused object was never copied');
  });

  test('missing and oversize are answered without admission; an aborted read reads nothing', async () => {
    const store = createMemoryStore();
    await store.putCreateOnly('over', randomBytes(2 * KiB));
    await assertsNotAsked(store, 'over', KiB);
    await assertsAbortedBeforeRead(store, 'over', CEILING);
    const direct = store.readBounded('over', CEILING, { signal: AbortSignal.abort() });
    await assert.rejects(direct, { name: 'StoreError', kind: 'unavailable' });
  });
});

describe('the filesystem store (SQLite)', () => {
  for (const [shape, largeBytes, put] of [
    ['an inline row', 256 * KiB, (store) => (key, bytes) => store.putCreateOnly(key, bytes)],
    ['a streamed body', STREAMED, (store) => (key, bytes) => putStreamed(store, key, bytes)],
  ]) {
    test(`${shape} in an uneven batch against one budget: each read admitted once, by its real size`, async () => {
      const store = freshFilesystem();
      const [large, ...smalls] = unevenObjects(largeBytes);
      await fill(store, [large], put(store));
      await fill(store, smalls);
      await assertsUnevenBatch(store, [large, ...smalls], CEILING);
    });

    test(`${shape} not admitted: too large with its size, no byte of it selected`, async () => {
      const store = freshFilesystem();
      const [large, small] = unevenObjects(largeBytes);
      await fill(store, [large], put(store));
      await fill(store, [small]);
      await assertsBudgetStops(store, [small, large], CEILING);
      assert.equal(selectedBytes(), small[1].byteLength, 'only the admitted object was selected');
    });
  }

  test('through a prefixed view the admission and the signal reach the store', async () => {
    const store = freshFilesystem();
    const view = createPrefixedStore(store, 'site/');
    await view.putCreateOnly('piece', randomBytes(4 * KiB));
    const budget = sharedBudget(KiB);
    assert.deepEqual(await readBounded(view, 'piece', CEILING, { admit: budget.admit }), {
      status: 'too_large',
      size: 4 * KiB,
    });
    assert.deepEqual([budget.asked, selectedBytes()], [[4 * KiB], 0]);
    const direct = view.readBounded('piece', CEILING, { signal: AbortSignal.abort() });
    await assert.rejects(direct, { name: 'StoreError', kind: 'unavailable' });
  });

  test('missing and oversize are answered without admission; an aborted read selects nothing', async () => {
    const store = freshFilesystem();
    await store.putCreateOnly('over', randomBytes(2 * KiB));
    await assertsNotAsked(store, 'over', KiB);
    await assertsAbortedBeforeRead(store, 'over', CEILING);
    const direct = store.readBounded('over', CEILING, { signal: AbortSignal.abort() });
    await assert.rejects(direct, { name: 'StoreError', kind: 'unavailable' });
    assert.equal(selectedBytes(), 0);
  });
});
