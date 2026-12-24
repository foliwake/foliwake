// openStore() and ensureBucket() for a local folder (`file:///…` endpoints, src/store/open.ts) and
// the configuration rules for it (src/sites/storage-config.ts).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { closeLocalStores, createS3Store, ensureBucket, isLocalStore, openStore } from '../../dist/store/index.js';
import { StoreError } from '../../dist/store/errors.js';
import { checkStoreCapabilities as probeStore } from '@foliwake/versioned-repository/store';
import { normalizeEndpoint, storageProblems, storageTarget } from '../../dist/sites/storage-config.js';
import { defineConformance } from './conformance.js';
import { defineRangedReads } from './ranged-reads.js';

const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'foliwake-open-store-')));
after(() => {
  closeLocalStores();
  rmSync(base, { recursive: true, force: true });
});
const endpoint = pathToFileURL(path.join(base, 'storage')).href;
const config = (bucket) => ({ endpoint, bucket, region: 'us-east-1', accessKeyId: 'unused', secretAccessKey: 'unused' });

describe('a local bucket', () => {
  test('missing until created: reads and ensureBucket({create: false}) say missing_bucket, nothing is made', async () => {
    const store = openStore(config('site-a'));
    assert.ok(isLocalStore(store));
    await assert.rejects(store.get('x'), (e) => e instanceof StoreError && e.kind === 'missing_bucket');
    await assert.rejects(ensureBucket(store, { create: false }), (e) => e instanceof StoreError && e.kind === 'missing_bucket');
    assert.equal(existsSync(path.join(base, 'storage', 'site-a')), false);
  });

  test('ensureBucket({create: true}) makes a private folder once; another open shares it', async () => {
    const store = openStore(config('site-b'));
    assert.deepEqual(await ensureBucket(store), { bucket: 'site-b', created: true });
    assert.deepEqual(await ensureBucket(store), { bucket: 'site-b', created: false });
    assert.equal(statSync(path.join(base, 'storage', 'site-b')).mode & 0o777, 0o700);
    await store.putCreateOnly('k', Buffer.from('v'), 'text/plain');
    const again = openStore(config('site-b'));
    assert.equal((await again.get('k')).body.toString(), 'v');
    assert.equal((await openStore(config('site-c')).get('k').catch((e) => e.kind)), 'missing_bucket', 'buckets are separate');
  });

  describe('conformance C1–C5', () => {
    const store = openStore(config('conformance'));
    test('created', async () => void (await ensureBucket(store)));
    defineConformance(() => ({ store, secondClient: openStore(config('conformance')) }));
    test('the real probe passes on a local folder (what the engine reports without probing)', async () => {
      const report = await probeStore(store, { prefix: '_probe/0123456789abcdef/' });
      assert.deepEqual(report.failures, []);
      assert.equal(report.ok, true);
    });
  });

  describe('ranged reads', () => {
    const store = openStore(config('ranged'));
    before(async () => void (await ensureBucket(store)));
    defineRangedReads(() => ({ store }));
  });
});

describe('storage configuration rules', () => {
  test('a file: endpoint is an absolute folder without credentials', () => {
    assert.deepEqual(storageProblems({ endpoint: 'file:///data/storage', bucket: 'foliwake-default-mytest' }, 's'), []);
    assert.match(storageProblems({ endpoint: 'file:///', bucket: 'abc' }, 's').join(), /absolute folder/);
    assert.match(storageProblems({ endpoint: 'file://host/x', bucket: 'abc' }, 's').join(), /absolute folder/);
    assert.match(storageProblems({ endpoint: 'file:///data', bucket: 'abc', accessKeyEnv: 'A', secretKeyEnv: 'B' }, 's').join(), /needs no/);
    assert.match(storageProblems({ endpoint: 'ftp://x', bucket: 'abc' }, 's').join(), /http\(s\) URL/);
    assert.deepEqual(storageProblems({ endpoint: 'https://s3.example', bucket: 'abc', accessKeyEnv: 'A', secretKeyEnv: 'B' }, 's'), []);
  });
  test('an http(s) endpoint with a space, a query or a fragment is refused: its request URLs would differ', () => {
    const endpoints = ['/ ', '/?x=1', '/?', '#f'].map((tail) => `https://s3.example${tail}`);
    for (const endpoint of endpoints) {
      assert.match(storageProblems({ endpoint, bucket: 'abc' }, 's').join(), /http\(s\) URL/, endpoint);
    }
  });
  test('an http(s) endpoint the S3 adapter refuses is refused by the settings too: one rule', () => {
    const valid = { endpoint: 'https://s3.example', bucket: 'abc', accessKeyId: 'k', secretAccessKey: 's' };
    assert.ok(createS3Store(valid), 'a plain endpoint with keys makes a store');
    const tails = ['/a/..', '/./', '/%2e/', '/a/%2E%2E', '/a%20'];
    const refused = [...tails.map((tail) => `https://s3.example${tail}`), 'https://%73.example'];
    for (const endpoint of refused) {
      assert.match(storageProblems({ endpoint, bucket: 'abc' }, 's').join(), /http\(s\) URL/, endpoint);
      const store = () => createS3Store({ endpoint, bucket: 'abc', accessKeyId: 'k', secretAccessKey: 's' });
      assert.throws(store, /^TypeError: createS3Store: endpoint /, endpoint);
    }
  });
  test('the storage target of a local folder', () => {
    assert.equal(normalizeEndpoint('file:///data/storage/'), 'file:///data/storage');
    assert.equal(storageTarget({ endpoint: 'file:///data/storage', bucket: 'b' }), 'file:///data/storage/b');
    assert.equal(storageTarget({ endpoint: 'HTTP://127.0.0.1:8333/', bucket: 'b' }), 'http://127.0.0.1:8333/b');
  });
});
