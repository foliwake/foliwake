import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parseRedirectObject, redirectKey, REDIRECT_LIMITS } from '@foliwake/release-formats/redirect-object';
import { matchingRule } from '@foliwake/release-formats/redirects';
import { canonicalBytes, digestBytes } from '@foliwake/versioned-repository/canonical';
import { putSiteRelease } from '@foliwake/versioned-repository/foliwake-records';
import { createMemoryStore } from '@foliwake/versioned-repository/store';
import { compileRedirects } from '../../dist/redirects/compile.js';
import { buildRedirectObject, readReleaseRedirects, storeRedirects } from '../../dist/redirects/object.js';

function review(count, width = 5) {
  const rows = Array.from({ length: count }, (_, i) => ({
    at: { source: 'content', path: 'moves.csv', tab: null, row: i + 2 },
    source: '/legacy/' + String(i).padStart(width, '0'),
    destination: '/today',
    status: 301,
  }));
  return compileRedirects({ rows, errors: [] }, { pages: new Set(['/today']) });
}

test('old records have no table and perform no read, an empty review carries an explicit removal', async () => {
  const store = createMemoryStore();
  assert.equal(await readReleaseRedirects(store, '', {}), null);
  assert.deepEqual(store.log, []);
  const empty = buildRedirectObject(review(0));
  const release = await storeRedirects(store, 'preview/', empty);
  assert.equal((await readReleaseRedirects(store, 'preview/', release)).rules.size, 0);
  assert.equal(buildRedirectObject({ accepted: false }), null);
});

test('immutable objects stay private to each channel with only the manifest in a release', async () => {
  const store = createMemoryStore();
  const build = buildRedirectObject(review(3));
  assert.deepEqual(build, buildRedirectObject(review(3)));
  const preview = await storeRedirects(store, 'preview/', build);
  const checked = await readReleaseRedirects(store, 'preview/', preview);
  assert.equal(checked.rules.get('/legacy/00001').at.row, 3);
  const live = await storeRedirects(store, '', checked);
  await storeRedirects(store, '', checked);
  assert.deepEqual(live, preview);
  const key = redirectKey(build.manifest.digest);
  assert.deepEqual(store.keys().sort(), ['preview/' + key, key]);
  const record = { schema: 'site-release/1', ...live };
  const written = await putSiteRelease(store, 'live', 'sr_example', record);
  assert.deepEqual(written.bytes, canonicalBytes(record));
  assert.ok(!written.bytes.includes('/legacy'));
  assert.equal(written.bytes.includes('moves.csv'), false);
});

test('missing, corrupt, oversized and malformed objects never look like an empty table', async () => {
  const build = buildRedirectObject(review(1));
  const { manifest } = build;
  for (const bytes of [null, Buffer.alloc(manifest.bytes), Buffer.alloc(manifest.bytes + 1)]) {
    const store = createMemoryStore();
    if (bytes) await store.putCreateOnly(redirectKey(manifest.digest), bytes);
    await assert.rejects(readReleaseRedirects(store, '', { redirects: manifest }), {
      code: 'PUBLISH_REDIRECTS_INVALID',
    });
  }
  for (const redirects of [null, { ...manifest, digest: '../x' }, { ...manifest, bytes: REDIRECT_LIMITS.bytes + 1 }]) {
    const store = createMemoryStore();
    await assert.rejects(readReleaseRedirects(store, '', { redirects }), { code: 'PUBLISH_REDIRECTS_INVALID' });
    assert.deepEqual(store.log, []);
  }
  assert.equal(parseRedirectObject(build.bytes, { ...manifest, rows: 2 }), null);
});

test('a matching digest alone cannot authorize a loop, a chain or a foreign address', () => {
  const { manifest, bytes } = buildRedirectObject(review(2));
  for (const destination of ['/legacy/00000', '/legacy/00001', '//example.com', '/x%0a', 'https://example.com']) {
    const object = JSON.parse(bytes);
    object.rows[0][1] = destination;
    const changed = canonicalBytes(object);
    const forged = { ...manifest, digest: digestBytes(changed), bytes: changed.length };
    assert.equal(parseRedirectObject(changed, forged), null);
  }
});

test('the inline boundary selects the format and the site limits refuse the whole table', async () => {
  const build = buildRedirectObject(review(20000));
  const parsed = parseRedirectObject(build.bytes, build.manifest);
  assert.equal(parsed.size, 20000);
  assert.equal(matchingRule(parsed, '/legacy/19999/').destination, '/today');
  for (const [count, width] of [
    [20001, 5],
    [20000, 210],
    [100000, 5],
  ]) {
    const next = buildRedirectObject(review(count, width));
    assert.equal(next.manifest.format, 'foliwake-redirects/2');
    const store = createMemoryStore();
    const stored = await storeRedirects(store, '', next);
    const { rules } = await readReleaseRedirects(store, '', stored);
    assert.equal(rules.size, count);
    assert.deepEqual([...rules.keys()], [...rules.keys()].sort());
  }
  for (const tooLarge of [review(100001), review(100000, 230)]) {
    assert.equal(buildRedirectObject(tooLarge), null);
    assert.equal(tooLarge.accepted, false);
    assert.equal(tooLarge.errors[0].code, 'REDIRECT_OBJECT_INVALID');
    assert.match(tooLarge.errors[0].fix, /100,000|24 MiB/);
  }
});
