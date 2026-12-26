// The receipt of bytes that two storages hold (src/files/upload/receipts.ts mergeReceipt), as a storage move merges it.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createMemoryStore } from '@foliwake/versioned-repository/store';

import { mergeReceipt, receiptKey, receiptOf } from '../../dist/files/upload/receipts.js';

const SHA = 'a'.repeat(64);
const KEY = receiptKey(SHA);
const receipt = (checked, bytes = 7) => ({ version: 1, sha256: SHA, bytes, checked });
const as = (format, checker = 1, facts) => ({ format, checker, ...(facts ? { facts } : {}) });
const put = (store, value) => store.putCreateOnly(KEY, Buffer.from(JSON.stringify(value)));

const ROWS = [
  ['none there', null, receipt([as('png')]), receipt([as('png')])],
  ['another format there', receipt([as('txt')]), receipt([as('json')]), receipt([as('txt'), as('json')])],
  ['the same check there', receipt([as('png', 1, { a: 1 })]), receipt([as('png')]), receipt([as('png', 1, { a: 1 })])],
  ['an older check there', receipt([as('png', 1)]), receipt([as('png', 2)]), receipt([as('png', 2)])],
  ['a newer check there', receipt([as('png', 2)]), receipt([as('png', 1)]), receipt([as('png', 2)])],
  ['another size there', receipt([as('png')], 8), receipt([as('txt')]), receipt([as('png')], 8)],
];
for (const [name, there, more, expected] of ROWS) {
  test(`a receipt is merged: ${name}`, async () => {
    const store = createMemoryStore();
    if (there) await put(store, there);
    await mergeReceipt(store, more);
    assert.deepEqual(await receiptOf(store, KEY), expected);
  });
}

test('a write that comes between is merged too', async () => {
  const store = createMemoryStore();
  await put(store, receipt([as('txt')]));
  let isFirst = true;
  const putIfMatch = async (...args) => {
    if (isFirst) {
      isFirst = false;
      await mergeReceipt(store, receipt([as('csv')]));
    }
    return store.putIfMatch(...args);
  };
  await mergeReceipt({ ...store, putIfMatch }, receipt([as('json')]));
  const { checked } = await receiptOf(store, KEY);
  assert.deepEqual(checked.map(({ format }) => format).sort(), ['csv', 'json', 'txt']);
});

test('a record that is not the receipt of its key is none', async () => {
  const store = createMemoryStore();
  await put(store, { ...receipt([]), sha256: 'b'.repeat(64) });
  assert.equal(await receiptOf(store, KEY), null);
});
