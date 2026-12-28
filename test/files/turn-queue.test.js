// The queue for turns of the upload steps (src/files/upload/turn-queue.ts): one step of a key at a time, requests
// bounded and free to leave, and what follows from a request never refused.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { TurnQueue } from '../../dist/files/upload/turn-queue.js';

const settle = () => new Promise((resolve) => setImmediate(resolve));
const gate = () => {
  const made = {};
  made.opened = new Promise((resolve) => (made.open = resolve));
  return made;
};
const queueOf = (atOnce) => new TurnQueue(atOnce, () => new Error('busy'));

test('steps of one key run one after the other in the order they came; another key does not wait', async () => {
  const queue = queueOf(3);
  const held = gate();
  const order = [];
  const step = (name, wait) => async () => {
    order.push(name);
    await wait;
  };
  const all = [
    queue.request('a', undefined, step('first', held.opened)),
    queue.following('a', step('second')),
    queue.request('a', undefined, step('third')),
    queue.request('b', undefined, step('other')),
  ];
  await settle();
  assert.deepEqual(order, ['first', 'other']);
  held.open();
  await Promise.all(all);
  assert.deepEqual(order, ['first', 'other', 'second', 'third']);
});

test('one request over the bound is refused at once; what follows from a request is not', async () => {
  const queue = queueOf(2);
  const held = gate();
  const both = [queue.request('a', undefined, () => held.opened), queue.request('a', undefined, async () => 'second')];
  await assert.rejects(queue.request('a', undefined, assert.fail), /busy/);
  const following = queue.following('a', async () => 'followed');
  held.open();
  assert.equal(await following, 'followed');
  await Promise.all(both);
  assert.equal(await queue.request('a', undefined, async () => 'again'), 'again');
});

test('one that leaves is gone at once, never runs and leaves its place', async () => {
  const queue = queueOf(2);
  const held = gate();
  const first = queue.request('a', undefined, () => held.opened);
  const gone = new AbortController();
  const waiting = queue.request('a', gone.signal, assert.fail);
  gone.abort(new Error('left'));
  await assert.rejects(waiting, /left/);
  const next = queue.request('a', undefined, async () => 'next');
  held.open();
  await first;
  assert.equal(await next, 'next');
});

test('a step that fails gives its turn to the next one', async () => {
  const queue = queueOf(2);
  const failed = queue.request('a', undefined, () => Promise.reject(new Error('failed')));
  const next = queue.request('a', undefined, async () => 'next');
  await assert.rejects(failed, /failed/);
  assert.equal(await next, 'next');
});
