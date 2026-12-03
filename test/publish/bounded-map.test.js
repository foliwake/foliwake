// The origin's bounded in-memory cache: least recently used goes first, the total stays within the limit.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import '../isolate-ledger.js';
import { BoundedMap } from '@foliwake/origin/bounded-map';

test('evicts the least recently used entry to stay within the limit', () => {
  const map = new BoundedMap(10, (v) => v.length);
  map.set('a', 'xxxx');
  map.set('b', 'xxxx');
  assert.equal(map.get('a'), 'xxxx');
  map.set('c', 'xxxx');
  assert.equal(map.has('b'), false);
  assert.equal(map.has('a'), true);
  assert.equal(map.has('c'), true);
});

test('an oversized value is not kept and replaces nothing but its own key', () => {
  const map = new BoundedMap(4, (v) => v.length);
  map.set('a', 'xx');
  map.set('big', 'xxxxx');
  assert.equal(map.has('big'), false);
  assert.equal(map.has('a'), true);
  map.set('a', 'xxxxx');
  assert.equal(map.has('a'), false);
  map.set('b', 'xxxx');
  assert.equal(map.get('b'), 'xxxx');
});
