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
 * overlay), `replace(key, bytes)` changes what it holds, and `failGet(key, error, nth)` fails its nth read from now
 * (`'missing'` answers that read as missing, `{ body }` with those bytes).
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
      if (error === 'missing') return { status: 'missing' };
      if (error?.body) return { status: 'ok', body: Buffer.from(error.body), token: '"once"', contentType: null };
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
  'two requests of one process run one after the other: the second writes nothing while the first is held',
  T,
  async () => {
    const view = overlay();
    const scope = freshScope();
    const catalog = catalogOf(view, scope);
    let release;
    let reached;
    const held = new Promise((resolve) => (reached = resolve));
    view.beforePut = async (key, put) => {
      if (key !== EPOCH_KEY) return put();
      view.beforePut = (_k, p) => p();
      reached();
      await new Promise((resolve) => (release = resolve));
      throw new StoreError('ambiguous', 'test: the reply was lost before the write landed');
    };
    const first = catalog.commit(request([createPicture(scope, 'a/first')]));
    await held;
    const writes = view.writes.length;
    const second = catalog.commit(request([createPicture(scope, 'b/second')]));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(view.writes.length, writes, 'the second request waits for the first');
    release();
    assert.deepEqual(await first, { result: 'applied', seq: 2 });
    assert.deepEqual(await second, { result: 'applied', seq: 3 });
  },
);

test('an epoch.json confirmed by the read that settles its write is known: losing it later is damage', T, async () => {
  const view = overlay();
  const scope = freshScope();
  const catalog = catalogOf(view, scope);
  view.beforePut = async (key, put) => {
    if (key !== EPOCH_KEY) return put();
    view.beforePut = (_k, p) => p();
    await put();
    view.failGet(EPOCH_KEY, 'missing', 2); // the settling read finds it; the next read of the commit does not
    throw new StoreError('ambiguous', 'test: the reply was lost');
  };
  await assert.rejects(catalog.commit(request([createPicture(scope, 'a/first')])), codeOf('CATALOG_INTEGRITY'));
  assert.match((await catalog.read()).failure, /epoch\.json is missing/);
  assert.equal(view.writes.filter((key) => key === EPOCH_KEY).length, 1, 'no second journal was started');
});

test('epoch.json missing at the last check of a commit is damage, not a storage move', T, async () => {
  const view = overlay();
  const { catalog, item, epoch } = await journal(view);
  view.beforePut = async (key, put) => {
    if (key !== entryKey(epoch, 4)) return put();
    view.beforePut = (_k, p) => p();
    view.failGet(EPOCH_KEY, 'missing', 2);
    return put();
  };
  await assert.rejects(catalog.commit(request([addPicture(item, 2, 3)])), codeOf('CATALOG_INTEGRITY'));
  assert.match((await catalog.read()).failure, /epoch\.json is missing at the last check/);
});

test(
  'a read queued behind a commit that finds damage gives the state before it, never the damaged entry',
  T,
  async () => {
    const view = overlay();
    const { catalog, item, epoch } = await journal(view);
    const key = entryKey(epoch, 4);
    let queued;
    view.beforePut = async (putKey, put) => {
      if (putKey !== key) return put();
      view.beforePut = (_k, p) => p();
      await put();
      queued = catalog.read(); // waits in the reader's queue until the commit ends
      view.failGet(key, damaged(key));
      throw new StoreError('ambiguous', 'test: the reply was lost');
    };
    await assert.rejects(catalog.commit(request([addPicture(item, 2, 3)])), codeOf('CATALOG_INTEGRITY'));
    const read = await queued;
    assert.match(read.failure, /damaged bytes/);
    assert.equal(read.state.seq, 3, 'the state before the damaged entry');
  },
);

test('an entry replaced after a replay was cut short is not the entry the reader authenticated', T, async () => {
  const view = overlay();
  const { scope, epoch } = await journal(view);
  const reader = catalogOf(view, scope);
  view.failGet(entryKey(epoch, 3), new StoreError('unavailable', 'test: unavailable'));
  await assert.rejects(reader.read(), (error) => error instanceof StoreError);
  const key = entryKey(epoch, 2);
  const original = await recordAt(view, key);
  const changes = [createPicture(scope, 'other/picture')];
  view.replace(
    key,
    canonicalBytes({ ...original, changes, request: { ...original.request, payload: digestRecord(changes) } }),
  );
  assert.match((await reader.read()).failure, /000000000002\.json is not the entry this reader confirmed there/);
});

test('damaged bytes the store reports for a write stop the reader too', T, async () => {
  const view = overlay();
  const { catalog, item, epoch } = await journal(view);
  view.beforePut = async (key, put) => {
    if (key !== entryKey(epoch, 4)) return put();
    view.beforePut = (_k, p) => p();
    throw damaged(key);
  };
  await assert.rejects(catalog.commit(request([addPicture(item, 2, 3)])), codeOf('CATALOG_INTEGRITY'));
  assert.match((await catalog.read()).failure, /damaged bytes/);
});

test(
  'an entry the store confirmed (created) that is gone at the next read stops the writer; it is not written again',
  T,
  async () => {
    const view = overlay();
    const { catalog, item, epoch } = await journal(view);
    const key = entryKey(epoch, 4);
    view.beforePut = async (putKey, put) => {
      if (putKey !== key) return put();
      view.beforePut = (_k, p) => p();
      const created = await put();
      view.hide(key);
      return created;
    };
    await assert.rejects(catalog.commit(request([addPicture(item, 2, 3)])), codeOf('CATALOG_INTEGRITY'));
    assert.match((await catalog.read()).failure, /ends at entry 3, but this reader confirmed entry 4/);
    assert.equal(view.writes.filter((k) => k === key).length, 1, 'entry 4 was written once');
  },
);

test('an entry found by the read that settles a write, gone at the next read, stops the writer', T, async () => {
  const view = overlay();
  const { catalog, item, epoch } = await journal(view);
  const key = entryKey(epoch, 4);
  view.beforePut = async (putKey, put) => {
    if (putKey !== key) return put();
    view.beforePut = (_k, p) => p();
    await put();
    view.failGet(key, 'missing', 2); // the settling read finds it, the catch-up after it does not
    throw new StoreError('ambiguous', 'test: the reply was lost');
  };
  await assert.rejects(catalog.commit(request([addPicture(item, 2, 3)])), codeOf('CATALOG_INTEGRITY'));
  assert.equal(view.writes.filter((k) => k === key).length, 1);
});

test(
  'a settling read that finds a record that is no entry stops the writer before anything more is written',
  T,
  async () => {
    const view = overlay();
    const { catalog, item, epoch } = await journal(view);
    const key = entryKey(epoch, 4);
    view.beforePut = async (putKey, put) => {
      if (putKey !== key) return put();
      view.beforePut = (_k, p) => p();
      view.failGet(key, { body: canonicalBytes({ not: 'an entry' }) });
      throw new StoreError('ambiguous', 'test: the reply was lost before the write landed');
    };
    await assert.rejects(catalog.commit(request([addPicture(item, 2, 3)])), codeOf('CATALOG_INTEGRITY'));
    assert.match((await catalog.read()).failure, /is not an entry/);
    assert.equal(view.writes.filter((k) => k === key).length, 1);
  },
);

test(
  'a settling read of epoch.json that finds no epoch record stops the start before any entry is written',
  T,
  async () => {
    const view = overlay();
    const scope = freshScope();
    const catalog = catalogOf(view, scope);
    view.beforePut = async (key, put) => {
      if (key !== EPOCH_KEY) return put();
      view.beforePut = (_k, p) => p();
      view.failGet(EPOCH_KEY, { body: canonicalBytes({ not: 'an epoch' }) });
      throw new StoreError('ambiguous', 'test: the reply was lost before the write landed');
    };
    await assert.rejects(catalog.commit(request([createPicture(scope, 'a/first')])), codeOf('CATALOG_INTEGRITY'));
    assert.deepEqual(
      view.writes.filter((k) => /\/000000000002\.json$/.test(k)),
      [],
      'no entry after the opening',
    );
  },
);

test(
  'the last check of a commit holds epoch.json to the bytes read: another opening of the same epoch stops it',
  T,
  async () => {
    const view = overlay();
    const { catalog, item, epoch } = await journal(view);
    const marker = await recordAt(view, EPOCH_KEY);
    const other = { ...marker, opening: { ...marker.opening, entry: `sha256:${'e'.repeat(64)}` } };
    view.beforePut = async (key, put) => {
      if (key !== entryKey(epoch, 4)) return put();
      view.beforePut = (_k, p) => p();
      view.failGet(EPOCH_KEY, { body: canonicalBytes(other) }, 2); // the catch-up reads the real one first
      return put();
    };
    await assert.rejects(catalog.commit(request([addPicture(item, 2, 3)])), codeOf('CATALOG_INTEGRITY'));
    assert.match((await catalog.read()).failure, /with another record than it did/);
  },
);

test(
  'after a replay cut short, an entry replaced in the history stops the reader at the state before it',
  T,
  async () => {
    const view = overlay();
    const { scope, epoch } = await journal(view);
    const reader = catalogOf(view, scope);
    view.failGet(entryKey(epoch, 4), new StoreError('unavailable', 'test: unavailable'));
    await assert.rejects(reader.read(), (error) => error instanceof StoreError);
    const key = entryKey(epoch, 2);
    const original = await recordAt(view, key);
    const changes = [createPicture(scope, 'other/picture')];
    view.replace(
      key,
      canonicalBytes({ ...original, changes, request: { ...original.request, payload: digestRecord(changes) } }),
    );
    view.hide(entryKey(epoch, 3));
    const read = await reader.read();
    assert.match(read.failure, /000000000002\.json is not the entry this reader confirmed there/);
    assert.equal(read.state.seq, 1, 'the replacement is not part of the last good state');
  },
);
