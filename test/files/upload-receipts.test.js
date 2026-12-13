// Validation receipts (src/files/upload/receipts.ts): one record per hash lists every format the bytes passed. Two
// formats written at once both stay (the loser of the conditional write reads again); a receipt of an older check
// version does not count, so the object is checked again and the receipt brought up to date.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createMemoryStore, putImmutable } from '@foliwake/versioned-repository/store';

import { declare } from '../../dist/files/upload/declared.js';
import { FORMAT_CHECKS_VERSION, hasReceipt, receiptKey, writeReceipt } from '../../dist/files/upload/receipts.js';
import { storedState } from '../../dist/files/upload/stored.js';
import { SETTINGS, mp3Bytes, sha256Of } from './upload-helpers.js';

const fileOf = (bytes, ext) => declare(SETTINGS, { sha256: sha256Of(bytes), bytes: bytes.length, ext }).file;
const receiptOf = async (store, sha256) => JSON.parse((await store.get(receiptKey(sha256))).body);

test('the same bytes as .json and .txt, receipted at once, keep both formats', async () => {
  const store = createMemoryStore();
  const bytes = Buffer.from('{"a": 1}');
  const [json, txt] = [fileOf(bytes, 'json'), fileOf(bytes, 'txt')];
  await Promise.all([writeReceipt(store, json), writeReceipt(store, txt), writeReceipt(store, json)]);
  const formats = (await receiptOf(store, json.sha256)).checked.map((entry) => entry.format).sort();
  assert.deepEqual(formats, ['json', 'txt']);
  assert.ok((await hasReceipt(store, json)) && (await hasReceipt(store, txt)));
});

test('a receipt of an older check version does not count: the object is checked again', async () => {
  const store = createMemoryStore();
  const bytes = mp3Bytes(5000);
  const file = fileOf(bytes, 'mp3');
  await putImmutable(store, file.key, bytes);
  const old = { version: 1, sha256: file.sha256, bytes: file.bytes, checked: [{ format: 'mp3', checker: 0 }] };
  await store.putCreateOnly(receiptKey(file.sha256), Buffer.from(JSON.stringify(old)));
  assert.equal(await hasReceipt(store, file), false);
  const reads = store.log.filter(([op]) => op === 'getStream').length;
  assert.deepEqual(await storedState(store, file, false), { status: 'present' });
  assert.ok(store.log.filter(([op]) => op === 'getStream').length > reads, 'the object was read again');
  assert.deepEqual((await receiptOf(store, file.sha256)).checked, [{ format: 'mp3', checker: FORMAT_CHECKS_VERSION }]);
});
