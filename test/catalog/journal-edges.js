// Edge cases of the catalog journal that every store must hold, beside the conformance suite
// (journal-conformance.js): reads are copies, the scope and the first request are checked before the store is
// touched, lost replies while a journal starts, damaged heads, the 2,000-change limit and the retry budget.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { digestRecord } from '@foliwake/versioned-repository/canonical';
import { StoreError } from '@foliwake/versioned-repository/store';

import { EPOCH_KEY, headKey, newRequestId, openCatalog, requestTime } from '../../dist/catalog/index.js';
import {
  ENTRY_KEY,
  addPicture,
  catalogOf,
  createPicture,
  freshScope,
  losingReplies,
  recordAt,
  request,
  setHeadBytes,
} from './journal-helpers.js';

const codeOf = (code) => (error) => error?.code === code;
const FIRST_ENTRY = /catalog\/v1\/journal\/ep_[0-9a-hjkmnp-tv-z]{20}\/000000000001\.json$/;
const EPOCH = /(^|\/)catalog\/v1\/epoch\.json$/;

/**
 * A view of `store` whose first create-only write of a matching key lands but loses its reply, and whose next read
 * of that key finds damaged bytes (the store's own integrity failure).
 */
function damagedAfterLostReply(store, match) {
  const state = { lost: null, settled: false };
  return {
    state,
    get: async (key) => {
      if (key !== state.lost || state.settled) return store.get(key);
      state.settled = true;
      throw new StoreError('integrity', `test: ${key} holds damaged bytes`);
    },
    putIfMatch: (...args) => store.putIfMatch(...args),
    putCreateOnly: async (key, bytes, type) => {
      if (state.lost !== null || !match.test(key)) return store.putCreateOnly(key, bytes, type);
      state.lost = key;
      await store.putCreateOnly(key, bytes, type);
      throw new StoreError('ambiguous', `test: the reply to the write of ${key} was lost`);
    },
  };
}

async function withPicture(store) {
  const scope = freshScope();
  const catalog = catalogOf(store, scope);
  const create = createPicture(scope, 'signals/arm-left');
  await catalog.commit(request([create]));
  return { scope, catalog, item: create.item };
}

export function defineJournalEdges(fresh, { timeout = 120_000 } = {}) {
  const T = { timeout };

  test('a read is a copy: changing it, or the scope given, changes no later commit or answer', T, async () => {
    const { store } = fresh();
    const scope = freshScope();
    const catalog = openCatalog({ store, scope });
    const create = createPicture(scope, 'signals/arm-left');
    await catalog.commit(request([create]));
    scope.site = 'changed-after-opening';
    const read = await catalog.read();
    read.state.items[create.item].rev = 7;
    read.state.items[create.item].versions[0].sha256 = '0'.repeat(64);
    const fake = request([addPicture(create.item, 1)]);
    read.state.requests[fake.id] = { seq: 9, payload: digestRecord(fake.changes), result: 'applied' };
    await assert.rejects(catalog.commit(request([addPicture(create.item, 7)])), codeOf('CATALOG_ITEM_CHANGED'));
    assert.deepEqual(await catalog.commit(fake), { result: 'applied', seq: 3 }, 'written, not taken from the copy');
    const again = (await catalog.read()).state;
    const fromStore = (await catalogOf(store, { ...scope, site: read.state.scope.site }).read()).state;
    assert.equal(digestRecord(again), digestRecord(fromStore));
    assert.equal(again.items[create.item].versions[0].sha256, create.version.sha256);
  });

  test('a scope with another field is refused before the store is touched', T, async () => {
    const { store } = fresh();
    const scope = { ...freshScope(), other: 1 };
    assert.throws(() => openCatalog({ store, scope }), codeOf('CATALOG_SCOPE_INVALID'));
    assert.equal(await recordAt(store, EPOCH_KEY), null);
  });

  test('a refused first request leaves an empty store empty', T, async () => {
    const { store } = fresh();
    const scope = freshScope();
    const unknown = addPicture('as_0f6d4n9b5c1x7q2m8k3v', 1);
    await assert.rejects(catalogOf(store, scope).commit(request([unknown])), codeOf('CATALOG_UNKNOWN_ITEM'));
    assert.equal(await recordAt(store, EPOCH_KEY), null, 'no journal was started');
    assert.equal((await catalogOf(store, scope).commit(request([createPicture(scope, 'a/b')]))).seq, 2);
  });

  for (const [what, match] of [
    ['the opening', FIRST_ENTRY],
    ['epoch.json', EPOCH],
  ]) {
    for (const when of ['before', 'after']) {
      test(`a lost reply ${when} ${what} of a new journal landed: the first request applies once`, T, async () => {
        const { store } = fresh();
        const scope = freshScope();
        const lossy = losingReplies(store, { when, match });
        const answer = await catalogOf(lossy, scope).commit(request([createPicture(scope, 'a/b')]));
        assert.equal(lossy.state.lost.length, 1);
        assert.deepEqual(answer, { result: 'applied', seq: 2 });
        const read = await catalogOf(store, scope).read();
        assert.deepEqual([read.failure, read.state.seq], [null, 2]);
      });
    }
  }

  test('epoch.json that never lands is a retryable store failure, and a retry starts the journal', T, async () => {
    const { store } = fresh();
    const scope = freshScope();
    const lossy = losingReplies(store, { when: 'before', match: EPOCH, times: 100 });
    const first = request([createPicture(scope, 'a/b')]);
    await assert.rejects(
      catalogOf(lossy, scope).commit(first),
      (e) => e instanceof StoreError && e.kind === 'unavailable',
    );
    assert.deepEqual(await catalogOf(store, scope).commit(first), { result: 'applied', seq: 2 });
  });

  test('a stored null head is a damaged head, not an absent one', T, async () => {
    const { store } = fresh();
    const { scope } = await withPicture(store);
    const { epoch } = await recordAt(store, EPOCH_KEY);
    await setHeadBytes(store, epoch, 'null');
    const read = await catalogOf(store, scope).read();
    assert.match(read.failure, /unknown schema/);
    assert.equal(read.state.seq, 2, 'the entries are still read');
  });

  test('a head nested thousands of levels deep is an integrity failure, not a crash of the reader', T, async () => {
    const { store } = fresh();
    const { scope } = await withPicture(store);
    const { epoch } = await recordAt(store, EPOCH_KEY);
    await setHeadBytes(store, epoch, `${'['.repeat(5000)}${']'.repeat(5000)}`);
    const read = await catalogOf(store, scope).read();
    assert.match(read.failure, /nests deeper than/);
    assert.equal(read.state.seq, 2);
  });

  test('a head that does not parse stops writes and keeps every entry that could be read', T, async () => {
    const { store } = fresh();
    const { scope, item } = await withPicture(store);
    const { epoch } = await recordAt(store, EPOCH_KEY);
    await setHeadBytes(store, epoch, '{');
    const catalog = catalogOf(store, scope);
    const read = await catalog.read();
    assert.match(read.failure, /does not parse/);
    assert.equal(read.state.seq, 2);
    await assert.rejects(catalog.commit(request([addPicture(item, 1)])), codeOf('CATALOG_INTEGRITY'));
  });

  test('a head that is not a head stops a writer, and is never replaced, even with a lower seq', T, async () => {
    const { store } = fresh();
    const { scope, item } = await withPicture(store);
    const { epoch } = await recordAt(store, EPOCH_KEY);
    const odd = JSON.stringify({ schema: 'other/1', epoch, seq: 1, snapshot: null });
    await setHeadBytes(store, epoch, odd);
    await assert.rejects(catalogOf(store, scope).commit(request([addPicture(item, 1)])), codeOf('CATALOG_INTEGRITY'));
    assert.equal((await store.get(headKey(epoch))).body.toString('utf8'), odd);
  });

  test('a request holds 1 to 2,000 changes: 0 and 2,001 are refused before anything is written', T, async () => {
    const { store } = fresh();
    const { scope, catalog } = await withPicture(store);
    const creates = (count, from) => Array.from({ length: count }, (_, n) => createPicture(scope, `b/i${from + n}`, n));
    await assert.rejects(catalog.commit(request([])), codeOf('CATALOG_REQUEST_INVALID'));
    await assert.rejects(catalog.commit(request(creates(2001, 0))), codeOf('CATALOG_TOO_MANY_CHANGES'));
    assert.equal((await catalog.read()).state.seq, 2);
    assert.deepEqual(await catalog.commit(request(creates(1, 0))), { result: 'applied', seq: 3 });
    assert.deepEqual(await catalog.commit(request(creates(2000, 1))), { result: 'applied', seq: 4 });
    assert.equal(Object.keys((await catalog.read()).state.items).length, 2002);
  });

  for (const [what, match, prepare] of [
    ['an entry', ENTRY_KEY, withPicture],
    ['epoch.json', EPOCH, async () => ({ scope: freshScope() })],
  ]) {
    test(`a lost reply on ${what} whose settling read finds damaged bytes is an integrity failure`, T, async () => {
      const { store } = fresh();
      const { scope } = await prepare(store);
      const damaged = damagedAfterLostReply(store, match);
      const create = request([createPicture(scope, 'c/d')]);
      await assert.rejects(catalogOf(damaged, scope).commit(create), codeOf('CATALOG_INTEGRITY'));
      assert.ok(damaged.state.settled, 'the settling read ran');
    });
  }

  test(
    'a refused request names the item as the journal holds it, and apart what its own earlier change made',
    T,
    async () => {
      const { store } = fresh();
      const { catalog, item } = await withPicture(store);
      const edit = (title) => ({ op: 'item.edit', item, expect: { rev: 1 }, set: { title } });
      await assert.rejects(catalog.commit(request([edit('First'), edit('Second')])), (error) => {
        assert.equal(error.code, 'CATALOG_ITEM_CHANGED');
        assert.equal(error.details.change, 1);
        assert.deepEqual([error.details.item.rev, error.details.item.title], [1, 'Picture 1']);
        assert.deepEqual([error.details.pending.rev, error.details.pending.title], [2, 'First']);
        return true;
      });
      assert.equal((await catalog.read()).state.items[item].rev, 1);
    },
  );

  test('the last round a writer may use keeps the answer it obtained', T, async () => {
    const { store } = fresh();
    const { scope, item } = await withPicture(store);
    const catalog = catalogOf(store, scope, { maxLost: 1 });
    assert.deepEqual(await catalog.commit(request([addPicture(item, 1)])), { result: 'applied', seq: 3 });
  });

  test('the last resend of an entry without an answer is settled by a read, not refused', T, async () => {
    const { store } = fresh();
    const { scope, item } = await withPicture(store);
    const when = [...Array(5).fill('before'), 'after'];
    const lossy = losingReplies(store, { when, match: ENTRY_KEY });
    const same = { ...request([addPicture(item, 1)]), id: newRequestId(requestTime(new Date())) };
    assert.deepEqual(await catalogOf(lossy, scope).commit(same), { result: 'applied', seq: 3 });
    assert.equal(lossy.state.lost.length, 6);
    assert.deepEqual(await catalogOf(store, scope).commit(same), { result: 'applied', seq: 3 });
  });
}
