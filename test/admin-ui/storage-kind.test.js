// Settings › Storage, where a site's releases live (admin-ui/src/screens/storage/storage-kind.ts): the kind
// read from the endpoint, and only the facts of that kind. Key variables are names and states, never values.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { importSource } from './ts-source.js';

const { storageKind, summarizeStorage, usesKeys, KIND_NAME } = await importSource('screens/storage/storage-kind.ts');
const { STORAGE_DOCS_URL, WHO_CAN_MOVE, MOVE_HINT } = await importSource('screens/storage/move-texts.ts');

const SET = (env) => ({ env, status: 'set' });
const MISSING = (env) => ({ env, status: 'missing' });
const NO_KEYS = { accessKey: null, secretKey: null };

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

test('local disk: the folder, no region, no keys', () => {
  const summary = summarizeStorage(
    { endpoint: 'file:///data/storage/', bucket: 'foliwake-default-demo', region: 'us-east-1', accessKeyEnv: 'X' },
    { accessKey: SET('X'), secretKey: null },
  );
  assert.equal(summary.kind, 'local');
  assert.equal(summary.folder, '/data/storage/foliwake-default-demo');
  assert.equal(summary.region, null, 'a region means nothing on disk');
  assert.equal(summary.keys, null, 'key variables mean nothing on disk');
  assert.equal(usesKeys('local'), false);
  assert.equal(KIND_NAME.local, 'this server’s disk');
});

test('R2: bucket, region and both key variables with their state', () => {
  const summary = summarizeStorage(
    {
      endpoint: 'https://acc.r2.cloudflarestorage.com',
      bucket: 'learn-site',
      region: 'auto',
      accessKeyEnv: 'R2_KEY_ID',
      secretKeyEnv: 'R2_SECRET',
    },
    { accessKey: MISSING('R2_KEY_ID'), secretKey: SET('R2_SECRET') },
  );
  assert.equal(summary.kind, 'r2');
  assert.equal(summary.bucket, 'learn-site');
  assert.equal(summary.region, 'auto');
  assert.equal(summary.folder, null);
  assert.deepEqual(summary.keys, [
    { label: 'Access key', name: 'R2_KEY_ID', status: 'missing' },
    { label: 'Secret key', name: 'R2_SECRET', status: 'set' },
  ]);
  assert.equal(usesKeys('r2'), true);
});

test('AWS S3: the region written, else the one the endpoint names', () => {
  const written = summarizeStorage(
    { endpoint: 'https://s3.amazonaws.com', bucket: 'b', region: 'eu-central-1' },
    NO_KEYS,
  );
  assert.equal(written.region, 'eu-central-1');
  const fromHost = summarizeStorage({ endpoint: 'https://s3.eu-west-1.amazonaws.com', bucket: 'b' }, NO_KEYS);
  assert.equal(fromHost.kind, 's3');
  assert.equal(fromHost.region, 'eu-west-1');
  const dashed = summarizeStorage({ endpoint: 'https://s3-ap-southeast-2.amazonaws.com', bucket: 'b' }, NO_KEYS);
  assert.equal(dashed.region, 'ap-southeast-2');
  const none = summarizeStorage({ endpoint: 'https://s3.amazonaws.com', bucket: 'b' }, NO_KEYS);
  assert.equal(none.region, null, 'no region is guessed');
});

test('another S3-compatible service: its endpoint and region as written', () => {
  const summary = summarizeStorage(
    { endpoint: 'https://s3.hel1.storage.example.net', bucket: 'demo', region: 'us-east-1', accessKeyEnv: 'K' },
    { accessKey: SET('K'), secretKey: null },
  );
  assert.equal(summary.kind, 'other');
  assert.equal(summary.endpoint, 'https://s3.hel1.storage.example.net');
  assert.equal(summary.region, 'us-east-1');
  assert.deepEqual(summary.keys, [
    { label: 'Access key', name: 'K', status: 'set' },
    { label: 'Secret key', name: null, status: null },
  ]);
});

test('a key state belongs to the saved name only; the summary carries names and states, never values', () => {
  const summary = summarizeStorage(
    { endpoint: 'https://acc.r2.cloudflarestorage.com', bucket: 'b', accessKeyEnv: 'NEW_NAME', secretKeyEnv: 'S' },
    { accessKey: SET('OLD_NAME'), secretKey: MISSING('S') },
  );
  assert.equal(summary.keys[0].status, null, 'the state of another name is not shown');
  for (const key of summary.keys) assert.deepEqual(Object.keys(key).sort(), ['label', 'name', 'status']);
});

test('the words of Move storage promise no move: who may move it, the hint, the docs', () => {
  assert.equal(WHO_CAN_MOVE, 'Only the owner of this Foliwake installation can move storage.');
  assert.match(MOVE_HINT, /not available yet/);
  assert.doesNotMatch(MOVE_HINT, /copies|switches/i, 'no promise of a copy or a switch');
  assert.match(STORAGE_DOCS_URL, /^https:\/\/docs\.foliwake\.org\/guide\/docker-installation#settings$/);
});
