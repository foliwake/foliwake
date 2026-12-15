// The head check (`checkIndexedHead`) and what a caller of the whole check can bound (`onProgress`): the head check
// refuses what opening refuses, over the same first bytes, and says nothing about a block behind them.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { checkIndexedHead, OPEN_WINDOW, verifyIndexedFile } from '@foliwake/indexed-file';

import { bytesSource, oneLevel, row, STRING_META, twoLevels } from './craft.js';

const T = { timeout: 30_000 };
const GOOD = oneLevel(STRING_META, [[row('a'), row('b')], [row('c')]]);
const headOf = (bytes) => bytes.subarray(0, Math.min(OPEN_WINDOW, bytes.length));

test('a good head gives the header and the meta, for one and two levels', T, () => {
  const { header, meta } = checkIndexedHead(headOf(GOOD), GOOD.length);
  assert.equal(header.recordCount, 3);
  assert.equal(meta.tag, 'test/1');
  const two = twoLevels(STRING_META, [[[row('a')]], [[row('b')]]]);
  assert.equal(checkIndexedHead(headOf(two), two.length).header.levels, 2);
});

test('a damaged block passes the head check and fails the whole check', T, async () => {
  const broken = GOOD.slice();
  broken[broken.length - 12] ^= 1;
  assert.equal(checkIndexedHead(headOf(broken), broken.length).header.recordCount, 3);
  await assert.rejects(verifyIndexedFile(bytesSource(broken)), { code: 'DAMAGED' });
});

test('another size, a damaged root, another tag and a short file are refused', T, () => {
  assert.throws(() => checkIndexedHead(headOf(GOOD), GOOD.length + 1), { code: 'INVALID_INPUT' });
  const longer = new Uint8Array(GOOD.length + 1);
  longer.set(GOOD);
  assert.throws(() => checkIndexedHead(longer, longer.length), { code: 'DAMAGED', message: /file size/ });
  const root = oneLevel(STRING_META, [[row('a')]], { root: new Uint8Array(30) });
  assert.throws(() => checkIndexedHead(headOf(root), root.length), { code: 'DAMAGED' });
  assert.throws(() => checkIndexedHead(headOf(GOOD), GOOD.length, { accept: ['x/1'] }), { code: 'INCOMPATIBLE_TAG' });
  assert.throws(() => checkIndexedHead(new Uint8Array(10), 10), { code: 'NOT_FWIX' });
});

test('onProgress counts blocks and record bytes; what it throws ends the check', T, async () => {
  const seen = [];
  await verifyIndexedFile(bytesSource(GOOD), { onProgress: (blocks, bytes) => seen.push([blocks, bytes]) });
  const one = row('a').key.length + row('a').payload.length;
  assert.deepEqual(seen, [
    [1, 2 * one],
    [2, 3 * one],
  ]);
  const stop = new Error('enough');
  const onProgress = () => {
    throw stop;
  };
  await assert.rejects(verifyIndexedFile(bytesSource(GOOD), { onProgress }), stop);
});
