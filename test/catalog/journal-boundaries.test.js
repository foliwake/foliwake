// The last sequences and generations of a journal (docs/contracts/media-catalog.md §2.2), with a prepared process
// state instead of a long replay: a root at tip 999,999,999,998 commits once; at 999,999,999,999, and at the last
// generation, a commit is refused before any candidate is written; a status there makes no successor get.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { canonicalBytes, digestRecord } from '@foliwake/versioned-repository/canonical';

import { EPOCH_KEY, MAX_GENERATION, MAX_SEQ, entryKey, payloadOf } from '../../dist/catalog/index.js';
import { newCatalogProcess, openCatalog } from '../../dist/catalog/journal/catalog.js';
import { firstOpening } from '../../dist/catalog/journal/bootstrap.js';
import { Replay } from '../../dist/catalog/journal/replay.js';
import { ScopeState } from '../../dist/catalog/journal/scope.js';
import { as, faultStore } from './fault-store.js';
import { BY, createPicture, freshScope, request } from './journal-helpers.js';
import { QUICK, Scenario } from './scenario.js';

const T = { timeout: 30_000 };
const EPOCH = 'ep_5n8d2f6h9k3m7q1t4v0x';
const PREVIOUS = 'ep_0v3k8m2q7x1c5b9n4d6f';
const AT = '2026-01-07T09:00:00Z';

/** An opening of a second epoch at `seq`, and the root that names it as its opening and tip. */
function openingAt(scope, seq, generation) {
  const last = `sha256:${'e'.repeat(64)}`;
  const changes = [{ op: 'epoch.open', previous: PREVIOUS, last_seq: seq - 1, last_entry: last }];
  const opening = {
    schema: 'catalog-entry/1',
    scope,
    epoch: EPOCH,
    seq,
    prev: last,
    request: { id: 'rq_20260107T090000Z_8c9d0e1f2a3b', at: AT, by: BY, payload: digestRecord(changes) },
    job: null,
    changes,
  };
  const ref = { seq, entry: digestRecord(opening) };
  const root = { schema: 'catalog-epoch/2', scope, epoch: EPOCH, previous: PREVIOUS, opening: ref, generation };
  return { opening, root: { ...root, state: 'active', tip: { ...ref }, admin: null } };
}

/**
 * A store holding the opening and the root, and a process state that authenticated them already: the replay of the
 * older epochs stands prepared, at the opening's sequence and digest.
 */
async function prepared(seq, generation = 2) {
  const scope = freshScope();
  const store = faultStore();
  const { opening, root } = openingAt(scope, seq, generation);
  await store.base.putCreateOnly(entryKey(EPOCH, seq), canonicalBytes(opening));
  const bytes = canonicalBytes(root);
  const { token } = await store.base.putCreateOnly(EPOCH_KEY, bytes);
  const replay = new Replay(scope);
  Object.assign(replay, { epoch: EPOCH, seq, last: root.tip.entry, journalTime: AT });
  const state = new ScopeState();
  Object.assign(state, { observed: { root, bytes, token }, replayed: replay, genesisChecked: true });
  const catalog = openCatalog({ store, scope, budgets: QUICK, now: () => new Date(AT) }, { state });
  return { scope, store, catalog };
}

const pictureRequest = (scope, path) => request([createPicture(scope, path)], { at: AT });
const commitAs = (catalog, name, value) =>
  as(name, { id: value.id, payload: payloadOf(value.changes) }, () => catalog.commit(value));
const putsOf = (store, name) => store.log.filter((call) => call.invocation === name && call.op !== 'get');

test('a root at tip 999,999,999,998 commits once; at 999,999,999,999 nothing more is written', T, async () => {
  const { scope, store, catalog } = await prepared(MAX_SEQ - 1);
  const last = pictureRequest(scope, 'edge/last');
  assert.deepEqual(await commitAs(catalog, 'last', last), { result: 'applied', seq: MAX_SEQ });
  const root = JSON.parse((await store.base.get(EPOCH_KEY)).body.toString('utf8'));
  assert.deepEqual([root.tip.seq, root.generation], [MAX_SEQ, 3]);
  await assert.rejects(commitAs(catalog, 'full', pictureRequest(scope, 'edge/full')), (error) => {
    assert.equal(error.code, 'CATALOG_JOURNAL_FULL');
    assert.equal(error.details.submitted, false);
    return true;
  });
  assert.deepEqual(putsOf(store, 'full'), [], 'refused before any candidate');
  assert.throws(() => entryKey(EPOCH, MAX_SEQ + 1), RangeError, 'no key is ever built beyond it');
});

test('a status at the last sequence makes no successor get, with a record and without', T, async () => {
  const { scope, store, catalog } = await prepared(MAX_SEQ - 1);
  const last = pictureRequest(scope, 'edge/last');
  await commitAs(catalog, 'last', last);
  const ask = (name, value) => as(name, { id: value.id }, () => catalog.status(value.id, payloadOf(value.changes)));
  const committed = await ask('with', last);
  assert.deepEqual([committed.status, committed.seq], ['applied', MAX_SEQ]);
  const none = await ask('without', pictureRequest(scope, 'edge/none'));
  assert.equal(none.status, 'unknown');
  for (const name of ['with', 'without']) {
    const gets = store.log.filter((call) => call.invocation === name && call.op === 'get');
    assert.deepEqual(
      gets.map((call) => call.key),
      [EPOCH_KEY],
      `${name}: only the root was read`,
    );
  }
});

test('a root at the last generation is refused before any candidate', T, async () => {
  const { scope, store, catalog } = await prepared(500, MAX_GENERATION);
  await assert.rejects(commitAs(catalog, 'gen', pictureRequest(scope, 'edge/gen')), (error) => {
    assert.equal(error.code, 'CATALOG_JOURNAL_FULL');
    return true;
  });
  assert.deepEqual(putsOf(store, 'gen'), []);
});

/** A root that advertises `tip` entries of the first epoch over a journal of one entry. */
async function advertised(tip) {
  const scope = freshScope();
  const store = faultStore();
  const opening = firstOpening(scope, EPOCH, AT, BY);
  await store.base.putCreateOnly(entryKey(EPOCH, 1), canonicalBytes(opening));
  const ref = { seq: 1, entry: digestRecord(opening) };
  const root = { schema: 'catalog-epoch/2', scope, epoch: EPOCH, previous: null, opening: ref, generation: tip };
  const body = { ...root, state: 'active', tip: { seq: tip, entry: `sha256:${'a'.repeat(64)}` }, admin: null };
  await store.base.putCreateOnly(EPOCH_KEY, canonicalBytes(body));
  return { scope, store };
}

test('a root that advertises 999,999,999,999 entries of an absent journal: evidence, read by a window', T, async () => {
  const { scope, store } = await advertised(MAX_SEQ);
  const catalog = openCatalog({ store, scope, budgets: QUICK }, { process: newCatalogProcess() });
  const started = Date.now();
  await assert.rejects(catalog.read(), (error) => error.code === 'CATALOG_INTEGRITY');
  assert.ok(Date.now() - started < 5_000, 'found at the tip, without scheduling the whole range');
  assert.ok(store.log.length < 200, `${store.log.length} reads`);
});

test('a warm catch-up to an advertised jump reads a window, and finds the gap', T, async () => {
  const scene = new Scenario();
  await scene.withPicture();
  const process = scene.process();
  await process.read();
  const root = await scene.root();
  const jump = MAX_SEQ - root.tip.seq;
  await scene.replaceRoot({
    ...root,
    generation: root.generation + jump,
    tip: { seq: MAX_SEQ, entry: root.tip.entry },
  });
  await assert.rejects(process.read(), (error) => error.code === 'CATALOG_INTEGRITY');
  assert.ok(scene.calls().length < 200, `${scene.calls().length} reads`);
});
