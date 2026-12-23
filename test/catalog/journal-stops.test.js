// Every way the catalog finds damage stops the reader for good (docs/contracts/media-catalog.md §5): the read that
// settles a write without an answer, the last check of a commit, a changed entry at the end of the kept prefix, a
// replay of the last good state cut short by the store, and a journal start that another request of the same
// process overtook. After each, reads report the failure and nothing more is written. The memory store, seen
// through an overlay that can hide, replace or fail single keys.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { canonicalBytes, digestRecord } from '@foliwake/versioned-repository/canonical';
import { StoreError } from '@foliwake/versioned-repository/store';

import { EPOCH_KEY, entryKey } from '../../dist/catalog/index.js';
import { createMemoryStore } from '../../dist/store/index.js';
import { addPicture, catalogOf, createPicture, freshScope, recordAt, request } from './journal-helpers.js';

const T = { timeout: 60_000 };
const codeOf = (code) => (error) => error?.code === code;

/**
 * A view of a memory store with per-key overrides: `hide(key)` makes a key missing (a later create writes into the
 * overlay), `replace(key, bytes)` changes what it holds, and `failGet(key, error, nth)` fails its nth read from now.
 */
function overlay() {
  const store = createMemoryStore();
  const overrides = new Map();
  const failures = [];
  const writes = [];
  const takeFailure = (key) => {
    const index = failures.findIndex((f) => f.key === key && --f.nth === 0);
    return index === -1 ? null : failures.splice(index, 1)[0].error;
  };
  const view = {
    writes,
    hide: (key) => overrides.set(key, null),
    replace: (key, bytes) => overrides.set(key, Buffer.from(bytes)),
    failGet: (key, error, nth = 1) => failures.push({ key, error, nth }),
    get: async (key) => {
      const error = takeFailure(key);
      if (error) throw error;
      if (!overrides.has(key)) return store.get(key);
      const body = overrides.get(key);
      return body === null
        ? { status: 'missing' }
        : { status: 'ok', body, token: `"o${body.length}"`, contentType: null };
    },
    putIfMatch: (...args) => store.putIfMatch(...args),
    putCreateOnly: async (key, bytes, type) => {
      writes.push(key);
      if (overrides.get(key) !== null || !overrides.has(key))
        return view.beforePut(key, () => store.putCreateOnly(key, bytes, type));
      overrides.set(key, Buffer.from(bytes));
      return { status: 'created', token: '"overlay"' };
    },
    beforePut: (key, put) => put(),
  };
  return view;
}

/** A journal of three entries (opening, a picture, a version) written through the overlay. */
async function journal(view, options = {}) {
  const scope = freshScope();
  const catalog = catalogOf(view, scope, options);
  const create = createPicture(scope, 'signals/arm-left');
  await catalog.commit(request([create]));
  await catalog.commit(request([addPicture(create.item, 1)]));
  const { epoch } = await recordAt(view, EPOCH_KEY);
  return { scope, catalog, item: create.item, epoch };
}

const damaged = (key) => new StoreError('integrity', `test: ${key} holds damaged bytes`);

test(
  'damaged bytes in the read that settles a write stop the reader: later reads fail, later commits are refused',
  T,
  async () => {
    const view = overlay();
    const { catalog, item, epoch } = await journal(view);
    const key = entryKey(epoch, 4);
    view.beforePut = async (putKey, put) => {
      if (putKey !== key) return put();
      view.beforePut = (_k, p) => p();
      await put();
      view.failGet(key, damaged(key));
      throw new StoreError('ambiguous', 'test: the reply was lost');
    };
    await assert.rejects(catalog.commit(request([addPicture(item, 2, 3)])), codeOf('CATALOG_INTEGRITY'));
    assert.match((await catalog.read()).failure, /damaged bytes/);
    const before = view.writes.length;
    await assert.rejects(catalog.commit(request([addPicture(item, 3, 4)])), codeOf('CATALOG_INTEGRITY'));
    assert.equal(view.writes.length, before, 'nothing more was written');
  },
);

test('damaged bytes found by the last check of a commit stop the reader', T, async () => {
  const view = overlay();
  const { catalog, item, epoch } = await journal(view);
  view.beforePut = async (putKey, put) => {
    if (putKey !== entryKey(epoch, 4)) return put();
    view.beforePut = (_k, p) => p();
    view.failGet(EPOCH_KEY, damaged(EPOCH_KEY), 2); // the catch-up reads it first, the last check next
    return put();
  };
  await assert.rejects(catalog.commit(request([addPicture(item, 2, 3)])), codeOf('CATALOG_INTEGRITY'));
  assert.match((await catalog.read()).failure, /damaged bytes/);
  await assert.rejects(catalog.commit(request([addPicture(item, 3, 4)])), codeOf('CATALOG_INTEGRITY'));
});

test('an entry at the end of the kept prefix replaced by another valid one stops the reader before it', T, async () => {
  const view = overlay();
  const { catalog, scope, item, epoch } = await journal(view);
  const key = entryKey(epoch, 3);
  const original = await recordAt(view, key);
  const changes = [createPicture(scope, 'new/path')];
  view.replace(
    key,
    canonicalBytes({ ...original, changes, request: { ...original.request, payload: digestRecord(changes) } }),
  );
  const read = await catalog.read();
  assert.match(read.failure, /000000000003\.json is not the entry the chain names/);
  assert.equal(read.state.seq, 2, 'the state before the replaced entry');
  assert.deepEqual(
    Object.values(read.state.items).map((i) => i.path),
    ['signals/arm-left'],
  );
  await assert.rejects(catalog.commit(request([addPicture(item, 2, 3)])), codeOf('CATALOG_INTEGRITY'));
});

test(
  'damaged bytes met once at the end of the kept prefix stop the reader, also when the next read is clean',
  T,
  async () => {
    const view = overlay();
    const { catalog, item, epoch } = await journal(view);
    view.failGet(entryKey(epoch, 3), damaged(entryKey(epoch, 3)));
    assert.match((await catalog.read()).failure, /damaged bytes/);
    assert.match((await catalog.read()).failure, /damaged bytes/);
    await assert.rejects(catalog.commit(request([addPicture(item, 2, 3)])), codeOf('CATALOG_INTEGRITY'));
  },
);

test('a replay of the last good state cut short by the store keeps the reader stopped', T, async () => {
  const view = overlay();
  const { catalog, item, epoch } = await journal(view, { verifyAfterMs: 0 });
  const missing = entryKey(epoch, 2);
  const original = (await view.get(missing)).body;
  view.hide(missing);
  view.failGet(entryKey(epoch, 1), new StoreError('unavailable', 'test: unavailable'), 2);
  await assert.rejects(catalog.read(), (error) => error instanceof StoreError && error.kind === 'unavailable');
  view.replace(missing, original);
  const read = await catalog.read();
  assert.match(read.failure, /000000000002\.json is missing/);
  assert.equal(read.state.seq, 1, 'the last good state, replayed now');
  await assert.rejects(catalog.commit(request([addPicture(item, 2, 3)])), codeOf('CATALOG_INTEGRITY'));
});

test('a check of the kept prefix that meets damage and a store error at once keeps the damage', T, async () => {
  const view = overlay();
  const { catalog, epoch } = await journal(view, { verifyAfterMs: 0 });
  view.hide(entryKey(epoch, 2));
  view.failGet(entryKey(epoch, 3), new StoreError('unavailable', 'test: unavailable'), 2);
  const read = await catalog.read();
  assert.match(read.failure, /000000000002\.json is missing/);
});

test(
  'a journal start overtaken by another request of the process never replaces a vanished epoch.json',
  T,
  async () => {
    const view = overlay();
    const scope = freshScope();
    const catalog = catalogOf(view, scope);
    let release;
    let reached;
    const suspended = new Promise((resolve) => (reached = resolve));
    view.beforePut = async (key, put) => {
      if (key !== EPOCH_KEY) return put();
      view.beforePut = (_k, p) => p();
      reached();
      await new Promise((resolve) => (release = resolve));
      throw new StoreError('ambiguous', 'test: the reply was lost before the write landed');
    };
    const first = catalog.commit(request([createPicture(scope, 'a/first')]));
    await suspended;
    assert.deepEqual(await catalog.commit(request([createPicture(scope, 'b/second')])), { result: 'applied', seq: 2 });
    view.hide(EPOCH_KEY);
    assert.match((await catalog.read()).failure, /epoch\.json is missing/);
    const writes = view.writes.length;
    release();
    await assert.rejects(first, codeOf('CATALOG_INTEGRITY'));
    assert.equal((await view.get(EPOCH_KEY)).status, 'missing', 'no new epoch.json');
    assert.equal(view.writes.length, writes, 'no write after the reader stopped');
  },
);
