// Settings › Storage, the kinds of storage (admin-ui/src/screens/storage/storage-kind.ts): the kind read
// from the endpoint by the engine's rule, and how the tab names each kind. The summary itself comes from
// core (test/admin-ui/storage-move-model.test.js, test/admin-ui/storage-move.test.js).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { importSource } from './ts-source.js';

const { storageKind, usesKeys, KIND_NAME, KIND_TITLE } = await importSource('screens/storage/storage-kind.ts');
const { STORAGE_DOCS_URL, WHO_CAN_MOVE, MOVE_HINT } = await importSource('screens/storage/move-texts.ts');

test('the kind comes from the endpoint: file:, R2, AWS, anything else', () => {
  assert.equal(storageKind({ endpoint: 'file:///data/storage' }), 'local');
  assert.equal(storageKind({ endpoint: 'FILE:///srv/foliwake' }), 'local');
  assert.equal(storageKind({ endpoint: 'https://4b1d9c07.r2.cloudflarestorage.com' }), 'r2');
  assert.equal(storageKind({ endpoint: 'https://4b1d9c07.eu.r2.cloudflarestorage.com' }), 'r2');
  assert.equal(storageKind({ endpoint: 'https://s3.eu-west-1.amazonaws.com' }), 's3');
  assert.equal(storageKind({ endpoint: 'https://s3.amazonaws.com' }), 's3');
  assert.equal(storageKind({ endpoint: 'http://127.0.0.1:8333' }), 'other');
  assert.equal(storageKind({ endpoint: 'https://r2.cloudflarestorage.com.example.net' }), 'other', 'a look-alike host');
  assert.equal(storageKind({ endpoint: 'https://notamazonaws.com' }), 'other', 'only amazonaws.com and its subdomains');
  assert.equal(storageKind({ endpoint: '', region: 'eu-west-1' }), 's3', 'no endpoint and a region: AWS S3');
  assert.equal(storageKind({ endpoint: '' }), 'other');
});

test('the kinds as the summary and the move drawer name them', () => {
  assert.equal(KIND_NAME.local, 'this server’s disk');
  assert.equal(KIND_NAME.other, 'an S3-compatible service');
  assert.equal(KIND_TITLE.r2, 'Cloudflare R2');
  assert.equal(KIND_TITLE.other, 'Other S3-compatible');
  assert.equal(usesKeys('local'), false);
  for (const kind of ['r2', 's3', 'other']) assert.equal(usesKeys(kind), true);
});

test('the words of Move storage: who may move it, what a move does, the docs', () => {
  assert.equal(WHO_CAN_MOVE, 'Only the owner of this Foliwake installation can move storage.');
  assert.match(MOVE_HINT, /^Copies every release to a new place, checks each file, then switches\./);
  assert.match(MOVE_HINT, /Visitors are not affected\./);
  assert.doesNotMatch(MOVE_HINT, /next update/, 'the move itself is here now');
  assert.match(STORAGE_DOCS_URL, /^https:\/\/docs\.foliwake\.org\/guide\/docker-installation#settings$/);
});
