// What a store without a root holds (docs/contracts/media-catalog.md §2.3, one table for every path), through the cold
// and warm paths and the read-only ones: no journal, a bootstrap stopped before its founding root, and every case of
// evidence. Read-only operations never write; status answers `uninitialized` with how far the bootstrap went.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { entryKey } from '../../dist/catalog/index.js';
import { ENTRIES, genesisOf } from './helpers.js';
import { createPicture, request } from './journal-helpers.js';
import { GENESIS, ROOT, Scenario, assertError, entryAt } from './scenario.js';

const T = { timeout: 30_000 };
const MISSING = { status: 'missing' };

/** The three paths of one store: a read, a status and a commit, each a process of its own. */
async function paths(scene) {
  const value = request([createPicture(scene.scope, 'absent/a')]);
  const read = await scene
    .process()
    .read()
    .catch((error) => ({ error }));
  const status = await scene.status(scene.process(), value).catch((error) => ({ error }));
  const commit = await scene.commit(scene.process(), value);
  return { read, status, commit };
}

const writesOf = (scene) => scene.calls().filter((call) => call.op !== 'get' && call.appliedAt !== null);

/** A scene whose store holds genesis and its opening and no root: a bootstrap stopped before its founding root. */
async function stoppedBootstrap(opening = { ...ENTRIES[0] }) {
  const scene = new Scenario();
  const first = { ...opening, scope: scene.scope };
  await scene.put(entryKey(first.epoch, 1), first);
  await scene.put('catalog/v1/genesis.json', genesisOf(first));
  return { scene, first };
}

describe('a store without a root', () => {
  test('no genesis: no journal; reads and status write nothing, a commit bootstraps', T, async () => {
    const scene = new Scenario();
    const { read, status, commit } = await paths(scene);
    assert.deepEqual([read.state.seq, read.root], [0, null]);
    assert.deepEqual(status.status, { status: 'uninitialized', bootstrap: 'none' });
    assert.deepEqual(commit.answer, { result: 'applied', seq: 2 });
  });

  test('genesis and a valid opening, no root: empty, uninitialized incomplete, resumed', T, async () => {
    const { scene, first } = await stoppedBootstrap();
    const read = await scene.process().read();
    assert.deepEqual([read.state.seq, read.root], [0, null]);
    const status = await scene.status(scene.process(), request([createPicture(scene.scope, 'x')]));
    assert.deepEqual(status.status, { status: 'uninitialized', bootstrap: 'incomplete' });
    assert.deepEqual(writesOf(scene), [], 'read-only paths never write');
    const commit = await scene.commit(scene.process(), request([createPicture(scene.scope, 'absent/a')]));
    assert.deepEqual(commit.answer, { result: 'applied', seq: 2 });
    assert.equal((await scene.root()).epoch, first.epoch, 'the founding root of genesis');
  });

  test('genesis whose named opening is missing, damaged or invalid in context: evidence on every path', T, async () => {
    const notOpening = { ...ENTRIES[1], seq: 1, prev: null };
    const setups = [
      async () => {
        const scene = new Scenario();
        await scene.put('catalog/v1/genesis.json', genesisOf({ ...ENTRIES[0], scope: scene.scope }));
        return scene;
      },
      async () => {
        const { scene } = await stoppedBootstrap();
        scene.fault({ op: 'get', key: entryAt(1), fault: 'damaged', body: '{"x":1}', times: Infinity });
        return scene;
      },
      async () => (await stoppedBootstrap(notOpening)).scene,
    ];
    for (const setup of setups) {
      const scene = await setup();
      const { read, status, commit } = await paths(scene);
      assert.equal(read.error?.code, 'CATALOG_INTEGRITY');
      assert.equal(status.error?.code, 'CATALOG_INTEGRITY');
      assertError(commit, 'CATALOG_INTEGRITY', false);
      assert.equal(await scene.root(), null, 'no founding root');
    }
  });

  test('damaged genesis: evidence on every path', T, async () => {
    const scene = new Scenario();
    await scene.put('catalog/v1/genesis.json', '{"schema":"catalog-genesis/1"}');
    const { read, status, commit } = await paths(scene);
    assert.equal(read.error?.code, 'CATALOG_INTEGRITY');
    assert.equal(status.error?.code, 'CATALOG_INTEGRITY');
    assertError(commit, 'CATALOG_INTEGRITY', false);
  });

  test('the resume guard: entry 2 beside genesis and no root is evidence on every path', T, async () => {
    const { scene, first } = await stoppedBootstrap();
    await scene.put(entryKey(first.epoch, 2), { ...ENTRIES[1], scope: scene.scope });
    const { read, status, commit } = await paths(scene);
    assert.equal(read.error?.code, 'CATALOG_INTEGRITY');
    assert.equal(status.error?.code, 'CATALOG_INTEGRITY');
    assertError(commit, 'CATALOG_INTEGRITY', false);
  });

  test('a root that this process read is missing later: evidence (warm), on a read and a commit', T, async () => {
    const scene = new Scenario();
    await scene.withPicture();
    const process = scene.process();
    await process.read();
    scene.fault({ op: 'get', key: ROOT, fault: 'answer', result: MISSING, times: Infinity });
    await assert.rejects(process.read(), (error) => error.code === 'CATALOG_INTEGRITY');
    const cold = scene.process();
    await assert.rejects(scene.status(cold, scene.version(1)), (error) => {
      assert.equal(error.code, 'CATALOG_INTEGRITY');
      assert.match(String(error.details.found), /exists, but catalog\/v1\/epoch\.json is missing/, 'the resume guard');
      return true;
    });
  });

  test('a read the store does not answer: STORE_UNAVAILABLE on read-only paths, retried by a commit', T, async () => {
    const scene = new Scenario();
    scene.fault({ op: 'get', key: GENESIS, fault: 'unavailable', times: 2 });
    await assert.rejects(scene.process().read(), (error) => error.code === 'STORE_UNAVAILABLE');
    await assert.rejects(
      scene.status(scene.process(), request([createPicture(scene.scope, 'x')])),
      (error) => error.code === 'STORE_UNAVAILABLE',
    );
    scene.fault({ op: 'get', key: GENESIS, fault: 'unavailable', times: 2 });
    const value = request([createPicture(scene.scope, 'absent/a')]);
    assert.deepEqual((await scene.commit(scene.process(), value)).answer, { result: 'applied', seq: 2 });
  });

  test('a store that breaks its capability on these reads: STORE_UNSUPPORTED', T, async () => {
    const scene = new Scenario();
    scene.fault({ op: 'get', key: GENESIS, fault: 'unsupported-after', times: Infinity });
    await assert.rejects(scene.process().read(), (error) => error.code === 'STORE_UNSUPPORTED');
    assertError(
      await scene.commit(scene.process(), request([createPicture(scene.scope, 'a')])),
      'STORE_UNSUPPORTED',
      false,
    );
  });
});
