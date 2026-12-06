// A target the owner names, turned into a `storage` entry (src/sites/storage-target.ts); the installation's
// local storage place from its provisioning template (src/sites/candidate-settings.ts); the provider's
// status and code read from a store error (src/operations/storage-move/target-check.ts).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import '../isolate-ledger.js';

import { providerOf } from '../../dist/operations/storage-move/target-check.js';
import { localStoragePlace } from '../../dist/sites/candidate-settings.js';
import { localBucketName, storageEntryOf } from '../../dist/sites/storage-target.js';
import { localStorageEndpoint } from '../../dist/server/one-port/settings.js';
import { StoreError } from '../../dist/store/index.js';

const ACCOUNT = '0123456789abcdef0123456789abcdef';
const keys = { bucket: 'new-bucket', keyIdEnv: 'NEW_KEY_ID', secretEnv: 'NEW_SECRET' };
const named = { bucket: 'new-bucket', accessKeyEnv: 'NEW_KEY_ID', secretKeyEnv: 'NEW_SECRET' };

test('each kind becomes a storage entry with the key variables by name', () => {
  const r2 = storageEntryOf({ kind: 'r2', accountId: ACCOUNT, ...keys }, null);
  assert.deepEqual(r2, { endpoint: `https://${ACCOUNT}.r2.cloudflarestorage.com`, region: 'auto', ...named });
  const s3 = storageEntryOf({ kind: 's3', region: 'eu-west-1', ...keys }, null);
  assert.deepEqual(s3, { endpoint: 'https://s3.eu-west-1.amazonaws.com', region: 'eu-west-1', ...named });
  const other = storageEntryOf({ kind: 'other', endpoint: 'https://s3.example.net', region: 'nl-1', ...keys }, null);
  assert.deepEqual(other, { endpoint: 'https://s3.example.net', region: 'nl-1', ...named });
  const place = { endpoint: 'file:///data/storage', bucket: 'site-a' };
  assert.deepEqual(storageEntryOf({ kind: 'local' }, place), place);
});

test('a region that is no AWS region names its field', () => {
  const problem = storageEntryOf({ kind: 's3', region: 'nowhere', ...keys }, null);
  assert.deepEqual(problem, { field: 'region', message: 'is not an AWS region name' });
});

test('a local bucket name is the site ID, made long enough for the bucket rule', () => {
  assert.equal(localBucketName('lessons'), 'lessons');
  assert.equal(localBucketName('a'), 'foliwake-a');
});

const dir = mkdtempSync(path.join(os.tmpdir(), 'foliwake-storage-target-'));
after(() => rmSync(dir, { recursive: true, force: true }));

function configWith(provisioning) {
  const file = path.join(dir, `config-${Math.random().toString(16).slice(2)}.json`);
  const addresses = { liveDomain: 'live.example.net', previewDomain: 'preview.example.net', scheme: 'https' };
  writeFileSync(file, JSON.stringify({ version: 1, addresses, provisioning, sites: [] }));
  return file;
}

test('the local place comes from a provisioning template with a local folder, else there is none', async () => {
  const local = {
    sitesDir: './sites',
    stateDir: './state',
    storage: { endpoint: 'file:///data/storage', bucket: 'f-{org}-{site}' },
  };
  const place = await localStoragePlace(configWith(local), { id: 'blog', org: 'acme' });
  assert.deepEqual(place, { endpoint: 'file:///data/storage', bucket: 'f-acme-blog' });
  const s3 = {
    ...local,
    storage: { endpoint: 'https://s3.example', bucket: 'f-{site}', accessKeyEnv: 'A', secretKeyEnv: 'B' },
  };
  assert.equal(await localStoragePlace(configWith(s3), { id: 'blog' }), null);
  assert.equal(await localStoragePlace(configWith(undefined), { id: 'blog' }), null);
});

test('the provider answer is the status and S3 code only', () => {
  const denied = new StoreError('unavailable', 'deleteObject _probe/x: HTTP 403 AccessDenied', { status: 403 });
  assert.deepEqual(providerOf(denied), { status: 403, code: 'AccessDenied' });
  assert.deepEqual(providerOf(new Error('listing the bucket failed with 401')), { status: 401, code: null });
  assert.equal(providerOf(new Error('socket hang up')), undefined);
});

test('a provider code outside the known S3 codes is dropped (a provider may echo the key as its code)', () => {
  const echoed = new StoreError('unavailable', 'putCreateOnly _probe/x: HTTP 403 SecretKeyValue123', { status: 403 });
  assert.deepEqual(providerOf(echoed), { status: 403, code: null });
});

test("the installation's own folder is the local place when the template is S3 or absent", async () => {
  const root = 'file:///data/storage';
  const s3 = {
    sitesDir: './sites',
    stateDir: './state',
    storage: { endpoint: 'https://s3.example', bucket: 'f-{org}-{site}', accessKeyEnv: 'A', secretKeyEnv: 'B' },
  };
  const fromS3 = await localStoragePlace(configWith(s3), { id: 'blog', org: 'acme' }, root);
  assert.deepEqual(fromS3, { endpoint: root, bucket: 'f-acme-blog' });
  const none = await localStoragePlace(configWith(undefined), { id: 'b' }, root);
  assert.deepEqual(none, { endpoint: root, bucket: 'foliwake-b' });
  const local = { ...s3, storage: { endpoint: 'file:///srv/sites', bucket: 'f-{site}' } };
  const fromLocal = await localStoragePlace(configWith(local), { id: 'blog' }, root);
  assert.deepEqual(fromLocal, { endpoint: 'file:///srv/sites', bucket: 'f-blog' });
});

test("the one-port server names its data folder's storage as the local storage root", () => {
  assert.equal(localStorageEndpoint('/data'), 'file:///data/storage');
});
