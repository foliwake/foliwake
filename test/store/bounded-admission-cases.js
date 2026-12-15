// What every store's bounded read must do with a caller's admission (`admit(size)`, store/types.ts), against one
// budget shared by a batch of reads: the eligibility writer's catch-up reads eight records at once and charges
// each by its declared size. An uneven batch that fits is admitted whole, each read reserving its real size; a
// batch past the budget stops at the first read that does not fit, as `too_large` with its size; a read
// nobody admits is never asked for an object that is missing or over its ceiling.
import assert from 'node:assert/strict';

import { readBounded } from '@foliwake/versioned-repository/store';

/** A budget of `bytes` shared by every read given its `admit`: each reservation is taken once, synchronously. */
export function sharedBudget(bytes) {
  const budget = { left: bytes, asked: [], reserved: [] };
  budget.admit = (size) => {
    budget.asked.push(size);
    if (size > budget.left) return false;
    budget.left -= size;
    budget.reserved.push(size);
    return true;
  };
  return budget;
}

const sorted = (sizes) => [...sizes].sort((a, b) => a - b);

/**
 * One large object among small ones, read together against a budget their sum fits exactly: every read is
 * admitted once with its real size (no fixed share per read), and every body arrives whole.
 */
export async function assertsUnevenBatch(store, objects, ceiling) {
  const sizes = objects.map(([, bytes]) => bytes.byteLength);
  const budget = sharedBudget(sizes.reduce((sum, size) => sum + size, 0));
  const reads = objects.map(([key]) => readBounded(store, key, ceiling, { admit: budget.admit }));
  const got = await Promise.all(reads);
  for (const [index, [key, bytes]] of objects.entries()) {
    assert.equal(got[index].status, 'ok', `${key} was read`);
    assert.ok(got[index].body.equals(bytes), `${key} arrived whole`);
  }
  assert.deepEqual(sorted(budget.asked), sorted(sizes), 'each read was admitted once, with its real size');
  assert.deepEqual([budget.left, sorted(budget.reserved)], [0, sorted(sizes)]);
}

/**
 * The same objects one after another against a budget too small for the large one, which comes after one small
 * one: the small one is read, the large one is `too_large` with its size and nothing reserved for it.
 */
export async function assertsBudgetStops(store, [small, large], ceiling) {
  const budget = sharedBudget(small[1].byteLength + large[1].byteLength - 1);
  const first = await readBounded(store, small[0], ceiling, { admit: budget.admit });
  assert.ok(first.body.equals(small[1]));
  const refused = await readBounded(store, large[0], ceiling, { admit: budget.admit });
  // Compared without a body: a diff of megabytes of bytes would take longer than the test.
  assert.deepEqual([refused.status, refused.size], ['too_large', large[1].byteLength]);
  assert.deepEqual(budget.reserved, [small[1].byteLength], 'nothing was reserved for the refused read');
  assert.deepEqual(budget.asked, [small[1].byteLength, large[1].byteLength]);
}

/** A missing object and one over the ceiling are answered without asking for admission. */
export async function assertsNotAsked(store, overKey, ceiling) {
  const budget = sharedBudget(Number.MAX_SAFE_INTEGER);
  assert.deepEqual(await readBounded(store, 'absent', ceiling, { admit: budget.admit }), { status: 'missing' });
  const over = await readBounded(store, overKey, ceiling, { admit: budget.admit });
  assert.equal(over.status, 'too_large');
  assert.deepEqual(budget.asked, [], 'admission is asked only for an object within the ceiling');
}

/** A read whose signal has already aborted is refused before the store is read. */
export async function assertsAbortedBeforeRead(store, key, ceiling) {
  const budget = sharedBudget(Number.MAX_SAFE_INTEGER);
  const signal = AbortSignal.abort();
  const reading = readBounded(store, key, ceiling, { signal, admit: budget.admit });
  await assert.rejects(reading, { name: 'StoreError', kind: 'unavailable' });
  assert.deepEqual(budget.asked, []);
}

/**
 * An admission callback that cancels its own read and still answers true: the read ends as cancelled
 * (StoreError 'unavailable'), after one admission, and the caller checks that nothing was materialized.
 */
export async function assertsAbortInsideAdmission(store, key, ceiling) {
  const reading = new AbortController();
  const asked = [];
  const admit = (size) => {
    asked.push(size);
    reading.abort();
    return true;
  };
  const read = readBounded(store, key, ceiling, { signal: reading.signal, admit });
  await assert.rejects(read, { name: 'StoreError', kind: 'unavailable' });
  assert.equal(asked.length, 1, 'admission was asked once');
}
