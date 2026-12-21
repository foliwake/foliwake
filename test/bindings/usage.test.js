// The usage index of the shared bindings module (structured-content.md §6.9): domain-neutral, built from the
// distinct uses records the entries name, fetched with bounded concurrency; a record the store lacks makes that page's
// usage unknown, never empty. And the version diff it is used with (§4.7): one pass over two sorted indexes.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { diffVersions, entityHash } from '@foliwake/tabular-core';

import { usesKey } from '../../dist/bindings/store.js';
import { usageIndexOf, usageKey } from '../../dist/bindings/usage-cache.js';
import { buildUsageIndex, pagesUsing, pagesUsingWhole, USAGE_CONCURRENCY } from '../../dist/bindings/usage.js';
import { canonicalBytes, digestBytes } from '../../dist/shared/canonical.js';
import { createMemoryStore } from '../../dist/store/memory.js';

const T = { timeout: 30_000 };
const SR = `sr_${'a'.repeat(32)}`;

/** A domain of catalog items: a record lists `item@version` names; `*` is a use of every version. */
const assetUsage = {
  domain: 'assets',
  *keysOf(record) {
    for (const use of record.uses) yield { name: use.item, key: use.version };
  },
};

/** A store that counts the reads in flight at once, the most of them, and the reads of each key. */
function countingStore(store) {
  const counts = { inFlight: 0, most: 0, reads: new Map() };
  const get = async (key) => {
    counts.inFlight += 1;
    counts.most = Math.max(counts.most, counts.inFlight);
    counts.reads.set(key, (counts.reads.get(key) ?? 0) + 1);
    await new Promise((resolve) => setImmediate(resolve));
    counts.inFlight -= 1;
    return store.get(key);
  };
  return { store: { get, putCreateOnly: store.putCreateOnly.bind(store) }, counts };
}

async function stored(store, record) {
  const bytes = canonicalBytes(record);
  const digest = digestBytes(bytes);
  await store.putCreateOnly(usesKey('assets', digest), bytes, 'application/json');
  return digest;
}

const entry = (page, uses) => ({ page_id: page, metadata: { assets: { versions: {}, uses } } });

test('a domain-neutral index: distinct records read once, at most the bound at once', T, async () => {
  const memory = createMemoryStore();
  const shared = await stored(memory, { uses: [{ item: 'logo', version: 'v1' }] });
  const entries = [entry('a', shared), entry('b', shared)];
  for (let i = 0; i < 40; i++) {
    entries.push(entry(`p${i}`, await stored(memory, { uses: [{ item: `item${i}`, version: '*' }] })));
  }
  const { store, counts } = countingStore(memory);
  const index = await buildUsageIndex(store, assetUsage, SR, entries);
  assert.equal(index.pages, 42);
  assert.deepEqual(pagesUsing(index, 'logo', 'v1'), ['a', 'b']);
  assert.deepEqual(pagesUsingWhole(index, 'item7'), ['p7']);
  assert.deepEqual(pagesUsing(index, 'logo', 'v2'), []);
  assert.equal(counts.reads.get(usesKey('assets', shared)), 1, 'a record two pages name is read once');
  assert.ok(counts.most <= USAGE_CONCURRENCY, `at most ${USAGE_CONCURRENCY} reads at once, saw ${counts.most}`);
  assert.ok(counts.most > 1, 'reads overlap');
});

test('a missing record: the page is unknown, the index is not stored, and it is built again', T, async () => {
  const store = createMemoryStore();
  const known = await stored(store, { uses: [{ item: 'logo', version: 'v1' }] });
  const entries = [entry('a', known), entry('b', `sha256:${'0'.repeat(64)}`)];
  const first = await usageIndexOf(store, assetUsage, SR, entries);
  assert.deepEqual(first.index.unknown, ['b']);
  assert.deepEqual(pagesUsing(first.index, 'logo', 'v1'), ['a']);
  assert.equal((await store.get(usageKey('assets', SR))).status, 'missing');
  assert.equal((await usageIndexOf(store, assetUsage, SR, entries)).origin, 'built');

  const complete = await usageIndexOf(store, assetUsage, SR, [entry('a', known)]);
  assert.equal(complete.origin, 'built');
  assert.equal((await usageIndexOf(store, assetUsage, SR, [entry('a', known)])).origin, 'stored');
  const other = await usageIndexOf(store, assetUsage, SR, [entry('a', known), entry('c', known)]);
  assert.equal(other.origin, 'built', 'a stored index answers only for the bindings it was built from');
  assert.deepEqual(pagesUsing(other.index, 'logo', 'v1'), ['a', 'c']);
  assert.throws(() => usageKey('assets', 'sr_x'), /not a site release ID/);
});

/** A store whose `get` and `head` answer missing for the keys in `hidden`. */
function hiding(store) {
  const hidden = new Set();
  const miss = (read) => async (key) => (hidden.has(key) ? { status: 'missing' } : read(key));
  const view = {
    get: miss((key) => store.get(key)),
    head: miss((key) => store.head(key)),
    putCreateOnly: store.putCreateOnly.bind(store),
  };
  return { store: view, hidden };
}

test('names and keys a plain object inherits are names like any other, also read back', T, async () => {
  const memory = createMemoryStore();
  const uses = [
    { item: 'constructor', version: 'toString' },
    { item: '__proto__', version: 'hasOwnProperty' },
    { item: 'logo', version: 'constructor' },
  ];
  const entries = [entry('a', await stored(memory, { uses }))];
  const built = await usageIndexOf(memory, assetUsage, SR, entries);
  const read = await usageIndexOf(memory, assetUsage, SR, entries);
  assert.deepEqual([built.origin, read.origin], ['built', 'stored']);
  for (const { index } of [built, read]) {
    assert.deepEqual(pagesUsing(index, 'constructor', 'toString'), ['a']);
    assert.deepEqual(pagesUsing(index, '__proto__', 'hasOwnProperty'), ['a']);
    assert.deepEqual(pagesUsing(index, 'logo', 'constructor'), ['a']);
    assert.deepEqual(pagesUsing(index, 'logo', 'toString'), [], 'no inherited key answers');
    assert.deepEqual(pagesUsing(index, 'hasOwnProperty', 'x'), [], 'no inherited name answers');
  }
});

test('a record removed after the index was stored makes its page unknown', T, async () => {
  const memory = createMemoryStore();
  const logo = await stored(memory, { uses: [{ item: 'logo', version: 'v1' }] });
  const icon = await stored(memory, { uses: [{ item: 'icon', version: 'v1' }] });
  const entries = [entry('a', logo), entry('b', icon)];
  assert.equal((await usageIndexOf(memory, assetUsage, SR, entries)).origin, 'built');
  const { store, hidden } = hiding(memory);
  hidden.add(usesKey('assets', icon));
  const warm = await usageIndexOf(store, assetUsage, SR, entries);
  assert.equal(warm.origin, 'stored');
  assert.deepEqual(warm.index.unknown, ['b']);
});

test('a stored index with one mapping lost under its own header is not trusted', T, async () => {
  const memory = createMemoryStore();
  const logo = await stored(memory, { uses: [{ item: 'logo', version: 'v1' }] });
  const icon = await stored(memory, { uses: [{ item: 'icon', version: 'v1' }] });
  const entries = [entry('a', logo), entry('b', icon)];
  const { index } = await usageIndexOf(memory, assetUsage, SR, entries);
  assert.match(index.payload, /^sha256:[0-9a-f]{64}$/);
  const lost = JSON.parse(JSON.stringify(index));
  delete lost.uses.icon;
  for (const [n, payload] of [
    [1, lost],
    [2, { ...lost, payload: undefined }],
    [3, { ...index, payload: undefined }],
  ]) {
    const release = `sr_${String(n).repeat(32)}`;
    const forged = JSON.parse(JSON.stringify({ ...payload, site_release: release }));
    await memory.putCreateOnly(usageKey('assets', release), canonicalBytes(forged), 'application/json');
    const read = await usageIndexOf(memory, assetUsage, release, entries);
    assert.equal(read.origin, 'built', `case ${n}: a missing or mismatched payload digest`);
    assert.deepEqual(pagesUsing(read.index, 'icon', 'v1'), ['b']);
  }
});

test('a stored payload that is not whole is not trusted: the index is built again', T, async () => {
  const memory = createMemoryStore();
  const logo = await stored(memory, { uses: [{ item: 'logo', version: 'v1' }] });
  const entries = [entry('a', logo)];
  const header = { schema: 'binding-usage/1', domain: 'assets', site_release: SR, pages: 1, unknown: [] };
  const partial = { ...header, bindings: `sha256:${'1'.repeat(64)}`, uses: {} };
  await memory.putCreateOnly(usageKey('assets', SR), canonicalBytes(partial), 'application/json');
  const first = await usageIndexOf(memory, assetUsage, SR, entries);
  assert.equal(first.origin, 'built');
  assert.deepEqual(pagesUsing(first.index, 'logo', 'v1'), ['a']);

  const other = `sr_${'b'.repeat(32)}`;
  const forged = { ...header, site_release: other, bindings: first.index.bindings, uses: { logo: { v1: ['a', 'z'] } } };
  await memory.putCreateOnly(usageKey('assets', other), canonicalBytes(forged), 'application/json');
  assert.equal((await usageIndexOf(memory, assetUsage, other, entries)).origin, 'built', 'a page it does not bind');
});

const side = (rows, listing, rules = 'r1') => ({
  record: { rules, keyed: rows !== null, listing, count: rows?.length ?? 0 },
  index: rows,
});

test('a version diff: added, removed and changed in one pass; a reorder; keyless and rules changes', T, () => {
  const before = side(
    [
      ['', 'a', 'd1'],
      ['', 'b', 'd2'],
      ['x', 'a', 'd3'],
    ],
    'l1',
  );
  const after = side(
    [
      ['', 'b', 'd2*'],
      ['', 'c', 'd4'],
      ['x', 'a', 'd3'],
    ],
    'l2',
  );
  const diff = diffVersions(before, after);
  assert.deepEqual(diff.removed, [{ scope: '', key: 'a' }]);
  assert.deepEqual(diff.added, [{ scope: '', key: 'c' }]);
  assert.deepEqual(diff.changed, [{ scope: '', key: 'b' }]);
  assert.equal(diff.equal, false);
  assert.equal(diff.reordered, false);

  const reordered = diffVersions(before, side(before.index, 'l3'));
  assert.equal(reordered.reordered, true);
  assert.deepEqual([reordered.added, reordered.removed, reordered.changed], [[], [], []]);
  assert.equal(diffVersions(before, before).equal, true);
  assert.equal(diffVersions(before, side(before.index, 'l1', 'r2')).rules, true);

  const keyless = diffVersions(side(null, 'l1'), side(null, 'l2'));
  assert.deepEqual([keyless.keyed, keyless.equal, keyless.reordered], [false, false, false]);
  assert.match(entityHash({ scope: '', key: 'a' }), /^#[0-9a-f]{12}$/);
  assert.notEqual(entityHash({ scope: '', key: 'a' }), entityHash({ scope: 'x', key: 'a' }));
});
