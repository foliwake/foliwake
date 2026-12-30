// The admin of a site's own bucket (src/store/bucket-admin.ts): list by key in pages, read, check, delete,
// count and free space, the same on local disk (the filesystem store) and on S3 (the local SeaweedFS of
// docker-compose.yml, test keys only). Listings go past one page of 1,000 objects.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { removeCreatedBucket } from '../../dist/operations/site-creation.js';
import { PAGE_SIZE, bucketAdmin, compareKeys, decodeXmlText } from '../../dist/store/bucket-admin.js';
import { closeLocalStores, ensureBucket, openStore } from '../../dist/store/index.js';
import { createTestBucket, randomBucketName, s3Environment } from './helpers.js';

const MANY = PAGE_SIZE + 205;
const manyKeys = Array.from({ length: MANY }, (_, i) => `p/${String(i).padStart(5, '0')}`);
const otherKeys = ['a/first', 'q/last', 'site.json'];
const bodyOf = (key) => Buffer.from(`body of ${key}`);
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function putAll(store, keys) {
  for (let i = 0; i < keys.length; i += 25) {
    await Promise.all(keys.slice(i, i + 25).map((key) => store.putCreateOnly(key, bodyOf(key))));
  }
}

async function collect(admin, options) {
  const pages = [];
  for await (const page of admin.list(options)) pages.push(page);
  return pages;
}

const keysOf = (pages) => pages.flat().map((item) => item.key);
const numbered = (prefix, count) => Array.from({ length: count }, (_, i) => `${prefix}${String(i).padStart(5, '0')}`);

/** Lists under `prefix` and deletes each page as it comes (the reset's sweep); answers the keys seen. */
async function sweep(admin, prefix) {
  const seen = [];
  for await (const page of admin.list({ prefix })) {
    seen.push(...page.map((item) => item.key));
    await admin.remove(page.map((item) => item.key));
  }
  return seen;
}

test('XML text is decoded in one pass: decoded text is never decoded again', () => {
  assert.equal(decodeXmlText('p/&#x26;#65;'), 'p/&#65;');
  assert.equal(decodeXmlText('p/&amp;#65;'), 'p/&#65;');
  assert.equal(decodeXmlText('p/&amp;lt;'), 'p/&lt;');
  assert.equal(decodeXmlText('&lt;&gt;&quot;&apos;&amp;&#65;&#x42;&#x1F600;'), `<>"'&AB😀`);
  assert.equal(decodeXmlText('a&b &unknown; &#xFFFFFFF;'), 'a&b &unknown; &#xFFFFFFF;');
});

test('keys compare in UTF-8 byte order, not in JS string order', () => {
  assert.ok('p/😀' < 'p/\ue000', 'JS orders by UTF-16 units');
  assert.ok(compareKeys('p/😀', 'p/\ue000') > 0, 'bytes: F0… after EE…');
  assert.equal(compareKeys('p/a', 'p/a'), 0);
  assert.ok(compareKeys('p/a', 'p/b') < 0);
});

/** The checks every backend must pass; `setup()` answers `{ config, missingConfig }` with a filled bucket. */
function behaves(kind, setup) {
  let config;
  let missingConfig;
  before(async () => ({ config, missingConfig } = await setup()));

  test(`${kind}: lists every object in key order, a page of at most 1,000 at a time`, async () => {
    const pages = await collect(bucketAdmin(config));
    assert.ok(pages.length >= 2, 'more than one page');
    assert.equal(pages[0].length, PAGE_SIZE);
    for (const page of pages) assert.ok(page.length <= PAGE_SIZE);
    const keys = keysOf(pages);
    assert.deepEqual(keys, [...manyKeys, ...otherKeys].sort());
    const sizes = pages.flat().map((item) => item.size);
    assert.deepEqual(
      sizes,
      keys.map((key) => bodyOf(key).length),
    );
  });

  test(`${kind}: a prefix and a cursor narrow the listing`, async () => {
    const admin = bucketAdmin(config);
    assert.deepEqual(keysOf(await collect(admin, { prefix: 'p/' })), manyKeys);
    assert.deepEqual(keysOf(await collect(admin, { prefix: 'p/', after: 'p/01100' })), manyKeys.slice(1101));
    assert.deepEqual(keysOf(await collect(admin, { after: 'p/01204' })), ['q/last', 'site.json']);
    assert.deepEqual(keysOf(await collect(admin, { prefix: 'nothing/' })), []);
  });

  test(`${kind}: the strict listing takes its answers for whole lists, page by page and with no object`, async () => {
    const admin = bucketAdmin(config);
    const keys = keysOf(await collect(admin, { strict: true }));
    assert.deepEqual(keys, [...manyKeys, ...otherKeys].sort());
    assert.deepEqual(keysOf(await collect(admin, { strict: true, prefix: 'nothing/' })), []);
  });

  test(`${kind}: reads and checks one object; a missing one is null and false`, async () => {
    const admin = bucketAdmin(config);
    assert.deepEqual(await admin.read('p/00042'), bodyOf('p/00042'));
    assert.equal(await admin.read('p/none'), null);
    assert.equal(await admin.exists('q/last'), true);
    assert.equal(await admin.exists('q/none'), false);
  });

  test(`${kind}: counts objects and bytes under a prefix`, async () => {
    const count = await bucketAdmin(config).count('p/');
    const bytes = manyKeys.reduce((sum, key) => sum + bodyOf(key).length, 0);
    assert.deepEqual(count, { kind, objects: MANY, bytes, truncated: false });
  });

  test(`${kind}: deletes exactly the keys asked for; a key without an object is no error`, async () => {
    const admin = bucketAdmin(config);
    await admin.remove(['a/first', 'p/00000', 'p/never-written']);
    assert.equal(await admin.exists('a/first'), false);
    assert.equal(await admin.exists('p/00000'), false);
    assert.equal(await admin.exists('p/00001'), true);
    assert.equal((await admin.count('p/')).objects, MANY - 1);
    await admin.remove([]);
  });

  test(`${kind}: a bucket that does not exist lists, counts, reads and deletes nothing`, async () => {
    const admin = bucketAdmin(missingConfig);
    assert.deepEqual(await collect(admin), []);
    assert.deepEqual(await admin.count(), { kind, objects: 0, bytes: 0, truncated: false });
    assert.equal(await admin.read('p/00001'), null);
    assert.equal(await admin.exists('p/00001'), false);
    await admin.remove(['p/00001']);
  });

  test(`${kind}: a cursor follows byte order, also past characters outside the BMP`, async () => {
    const keys = ['u/a', 'u/\ue000', 'u/😀'];
    await putAll(openStore(config), keys);
    const admin = bucketAdmin(config);
    assert.deepEqual(keysOf(await collect(admin, { prefix: 'u/' })), keys);
    assert.deepEqual(keysOf(await collect(admin, { prefix: 'u/', after: 'u/' })), keys);
    assert.deepEqual(keysOf(await collect(admin, { prefix: 'u/', after: 'u/a' })), keys.slice(1));
    assert.deepEqual(keysOf(await collect(admin, { prefix: 'u/', after: 'u/\ue000' })), ['u/😀']);
  });

  test(`${kind}: keys that look like XML references are listed and deleted exactly`, async () => {
    const keys = ['x/&#65;', 'x/&amp;', 'x/A', 'x/a<b>'];
    await putAll(openStore(config), keys);
    const admin = bucketAdmin(config);
    assert.deepEqual(keysOf(await collect(admin, { prefix: 'x/' })).sort(compareKeys), [...keys].sort(compareKeys));
    await admin.remove(['x/&#65;', 'x/&amp;']);
    assert.equal(await admin.exists('x/&#65;'), false);
    assert.equal(await admin.exists('x/A'), true, 'not the key the reference stands for');
    assert.deepEqual(keysOf(await collect(admin, { prefix: 'x/' })).sort(compareKeys), ['x/A', 'x/a<b>']);
  });

  test(`${kind}: deleting each page while listing skips nothing and leaves nothing`, async () => {
    const keys = numbered('sweep/', PAGE_SIZE + 150);
    await putAll(openStore(config), keys);
    const admin = bucketAdmin(config);
    assert.deepEqual(await sweep(admin, 'sweep/'), keys);
    assert.deepEqual(await admin.count('sweep/'), { kind, objects: 0, bytes: 0, truncated: false });
    assert.equal((await admin.count('p/')).objects, MANY - 1, 'other keys untouched');
  });

  return () => config;
}

describe('a local bucket (filesystem store)', () => {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'foliwake-bucket-admin-')));
  const endpoint = pathToFileURL(path.join(dir, 'storage')).href;
  const local = (bucket) => ({ endpoint, bucket, region: 'us-east-1', accessKeyId: '', secretAccessKey: '' });
  after(() => {
    closeLocalStores();
    rmSync(dir, { recursive: true, force: true });
  });

  const configOf = behaves('local', async () => {
    const config = local('foliwake-admin');
    const store = openStore(config);
    await ensureBucket(store, { create: true });
    await putAll(store, [...manyKeys, ...otherKeys]);
    return { config, missingConfig: local('foliwake-never-made') };
  });

  test('local: a listing carries the SHA-256 the store recorded; the disk has free space', async () => {
    const admin = bucketAdmin(configOf());
    const [first] = await collect(admin, { prefix: 'q/' });
    assert.deepEqual(first, [{ key: 'q/last', size: bodyOf('q/last').length, sha256: sha256(bodyOf('q/last')) }]);
    assert.ok((await admin.freeBytes()) > 0);
    assert.ok((await bucketAdmin(local('foliwake-never-made')).freeBytes()) > 0, 'the nearest existing folder');
  });

  test('local: the rollback of a creation removes the bucket folder whole', async () => {
    const config = local('foliwake-created');
    const store = openStore(config);
    await ensureBucket(store, { create: true });
    await putAll(store, numbered('c/', PAGE_SIZE + 50));
    await removeCreatedBucket({ store: config });
    assert.equal(existsSync(store.root), false);
    assert.deepEqual(await collect(bucketAdmin(config)), []);
  });
});

const env = await s3Environment();

describe('an S3 bucket (local SeaweedFS)', { skip: env.skip }, () => {
  let bucket;
  after(async () => bucket?.cleanup());

  const configOf = behaves('s3', async () => {
    bucket = await createTestBucket(env);
    await putAll(bucket.makeStore(), [...manyKeys, ...otherKeys]);
    return { config: bucket.config, missingConfig: { ...bucket.config, bucket: randomBucketName() } };
  });

  test('s3: a listing has no hash; free space is unknown', async () => {
    const admin = bucketAdmin(configOf());
    const [first] = await collect(admin, { prefix: 'q/' });
    assert.deepEqual(first, [{ key: 'q/last', size: bodyOf('q/last').length }]);
    assert.equal(await admin.freeBytes(), null);
  });

  test('s3: the rollback of a creation deletes every object, over many pages, then the bucket', async () => {
    const created = await createTestBucket(env);
    try {
      await putAll(created.makeStore(), numbered('c/', PAGE_SIZE + 150));
      await removeCreatedBucket({ store: created.config });
      await assert.rejects(ensureBucket(created.makeStore(), { create: false }), { kind: 'missing_bucket' });
    } finally {
      await created.cleanup().catch(() => {});
    }
  });
});
