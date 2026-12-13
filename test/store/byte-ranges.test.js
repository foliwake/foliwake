// One byte range of an object as RFC 9110 §14 reads it (packages/versioned-repository/src/store/byte-ranges.ts):
// the forms honoured, the ones that cannot be satisfied, and the ones ignored for the whole object.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { contentRangeOf, normalizedByteRange, resolveByteRange } from '@foliwake/versioned-repository/store';

const SIZE = 20;
const range = (start, end) => ({ kind: 'range', start, end });

test('the three one-range forms, with an end past the last byte cut to it', () => {
  assert.deepEqual(resolveByteRange('bytes=2-5', SIZE), range(2, 5));
  assert.deepEqual(resolveByteRange('bytes=0-0', SIZE), range(0, 0));
  assert.deepEqual(resolveByteRange('bytes=15-', SIZE), range(15, 19));
  assert.deepEqual(resolveByteRange('bytes=10-999', SIZE), range(10, 19));
  assert.deepEqual(resolveByteRange('bytes=-3', SIZE), range(17, 19));
  assert.deepEqual(resolveByteRange('bytes=-500', SIZE), range(0, 19), 'a suffix longer than the object is all of it');
});

test('a start past the end, a zero suffix and any range of an empty object cannot be satisfied', () => {
  for (const [value, size] of [
    ['bytes=20-', SIZE],
    ['bytes=25-30', SIZE],
    ['bytes=-0', SIZE],
    ['bytes=0-', 0],
    ['bytes=-1', 0],
  ]) {
    assert.deepEqual(resolveByteRange(value, size), { kind: 'unsatisfiable' }, `${value} of ${size}`);
  }
});

test('no value, several ranges, another unit, spaces or an end before the start mean the whole object', () => {
  for (const value of [
    undefined,
    null,
    '',
    'bytes=0-1,3-4',
    'items=0-1',
    'bytes= 0-1',
    'bytes=5-3',
    'bytes=-',
    'bytes=a-b',
  ]) {
    assert.deepEqual(resolveByteRange(value, SIZE), { kind: 'whole' }, String(value));
  }
});

test('Content-Range names the range and the whole size', () => {
  assert.equal(contentRangeOf(2, 5, SIZE), 'bytes 2-5/20');
});

test('the unit is case-insensitive, and offsets of any length keep their order', () => {
  assert.deepEqual(resolveByteRange('Bytes=2-5', SIZE), range(2, 5));
  assert.deepEqual(resolveByteRange('BYTES=-3', SIZE), range(17, 19));
  const huge = '123456789012345678901234567890';
  assert.deepEqual(resolveByteRange(`bytes=${huge}-`, SIZE), { kind: 'unsatisfiable' });
  assert.deepEqual(resolveByteRange(`bytes=5-${huge}`, SIZE), range(5, 19));
  assert.deepEqual(resolveByteRange(`bytes=-${huge}`, SIZE), range(0, 19));
  assert.deepEqual(resolveByteRange(`bytes=${huge}1-${huge}`, SIZE), { kind: 'whole' }, 'reversed, however long');
});

test('the normalized form every store is asked in; null for what is not one range', () => {
  assert.equal(normalizedByteRange('Bytes=007-0012'), 'bytes=7-12');
  assert.equal(normalizedByteRange('bytes=5-'), 'bytes=5-');
  assert.equal(normalizedByteRange('bytes=-3'), 'bytes=-3');
  for (const value of [undefined, 'bytes=9-3', 'bytes=0-1,3-4', 'items=0-1']) {
    assert.equal(normalizedByteRange(value), null, String(value));
  }
});
