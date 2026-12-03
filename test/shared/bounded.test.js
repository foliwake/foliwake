// forEachBounded reports the failure of the earliest item in input order, whatever finishes first.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { forEachBounded } from '../../dist/shared/bounded.js';

const after = (ms, fn) => new Promise((resolve, reject) => setTimeout(() => {
  try {
    resolve(fn());
  } catch (error) {
    reject(error);
  }
}, ms));

test('the earlier item\'s failure wins over a later item that failed sooner (a missing object is not masked by a transport error)', async () => {
  const run = (slowFirst) => forEachBounded(['missing', 'transport'], 4, (item, index) => after(index === 0 ? (slowFirst ? 40 : 0) : (slowFirst ? 0 : 40), () => {
    throw new Error(item);
  }));
  await assert.rejects(run(true), { message: 'missing' });
  await assert.rejects(run(false), { message: 'missing' });
});

test('after a failure no new item starts, and every started item settles before the call rejects', async () => {
  const started = [];
  const settled = [];
  await assert.rejects(forEachBounded([0, 1, 2, 3, 4, 5], 2, (item) => {
    started.push(item);
    return after(item === 1 ? 0 : 20, () => {
      settled.push(item);
      if (item === 1) throw new Error('one');
    });
  }), { message: 'one' });
  assert.deepEqual(started, [0, 1]);
  assert.deepEqual(settled.sort(), [0, 1]);
});
