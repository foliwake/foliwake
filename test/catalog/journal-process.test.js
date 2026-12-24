// One process state per place in a store and scope (docs/contracts/media-catalog.md §5): handles of one process share
// the latch, the accepted root and the queue, also through equivalent handles (two clients of one bucket, two views
// with one prefix); other places, other scopes and other processes do not.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { storePlace } from '@foliwake/versioned-repository/store';
import { createFilesystemStore } from '@foliwake/versioned-repository/store/filesystem';

import { newCatalogProcess, openCatalog } from '../../dist/catalog/index.js';
import { createMemoryStore, createS3Store } from '../../dist/store/index.js';
import { createPrefixedStore } from '../../dist/store/prefixed.js';
import { fakeS3 } from '../store/fake-s3.js';
import { createPicture, freshScope, request } from './journal-helpers.js';
import { as, gate } from './fault-store.js';
import { ENTRY, Scenario, entryAt } from './scenario.js';

const T = { timeout: 30_000 };
const codeOf = (code) => (error) => error?.code === code;

/** A latch in one handle: a candidate that cannot be adopted makes its commit find evidence. */
async function latchedThrough(handle, scene) {
  scene.fault({ op: 'get', key: ENTRY, fault: 'damaged', body: '{"x":1}', times: Infinity });
  await assert.rejects(handle.read(), codeOf('CATALOG_INTEGRITY'));
  scene.rules.length = 0;
}

test('a latch holds for every handle of one store and scope in a process, until it restarts', T, async () => {
  const scene = new Scenario();
  await scene.withPicture();
  const process = newCatalogProcess();
  const open = () => openCatalog({ store: scene.store, scope: scene.scope }, { process });
  await latchedThrough(open(), scene);
  const other = open();
  await assert.rejects(other.read(), codeOf('CATALOG_INTEGRITY'));
  await assert.rejects(other.commit(scene.version(1)), codeOf('CATALOG_INTEGRITY'));
  const restarted = openCatalog({ store: scene.store, scope: scene.scope }, { process: newCatalogProcess() });
  assert.equal((await restarted.read()).state.seq, 2, 'another process reads');
});

test('another place keeps its own state in one process: another store, another prefix', T, async () => {
  const scene = new Scenario();
  await scene.withPicture();
  const process = newCatalogProcess();
  await latchedThrough(openCatalog({ store: scene.store, scope: scene.scope }, { process }), scene);
  const otherScope = freshScope();
  const elsewhere = openCatalog({ store: createMemoryStore(), scope: otherScope }, { process });
  assert.equal((await elsewhere.commit(request([createPicture(otherScope, 'a')]))).result, 'applied');
  const below = openCatalog({ store: createPrefixedStore(scene.store, 'below/'), scope: scene.scope }, { process });
  assert.equal((await below.read()).root, null);
});

test('two clients of one bucket, and two views with one prefix, are one place; other prefixes are not', T, async () => {
  const fake = fakeS3();
  const clients = [createS3Store({ ...fake.options }), createS3Store({ ...fake.options, timeoutMs: 5_000 })];
  const process = newCatalogProcess();
  const scope = freshScope();
  const views = clients.map((client) => createPrefixedStore(client, 'site-a/'));
  const [first, second] = views.map((store) => openCatalog({ store, scope }, { process }));
  assert.equal((await first.commit(request([createPicture(scope, 'a')]))).result, 'applied');
  const requests = fake.state.requests;
  assert.equal((await second.read()).state.seq, 2);
  assert.equal(fake.state.requests - requests, 1, 'the second handle read only the root: one process state');
  const otherPrefix = openCatalog({ store: createPrefixedStore(clients[0], 'site-b/'), scope }, { process });
  assert.equal((await otherPrefix.read()).root, null);
});

test('handles of one store and scope share one queue: their calls run one after the other', T, async () => {
  const scene = new Scenario();
  await scene.withPicture();
  const process = newCatalogProcess();
  const [a, b] = [0, 1].map(() => openCatalog({ store: scene.store, scope: scene.scope }, { process }));
  await a.read();
  const gets = () => scene.calls().filter((call) => call.op === 'get').length;
  const before = gets();
  const held = gate();
  scene.fault({ op: 'get', fault: 'gate', gate: held.promise });
  const first = a.read();
  await new Promise((resolve) => setTimeout(resolve, 20));
  let secondDone = false;
  const second = b.read().then(() => (secondDone = true));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(gets(), before + 1, 'the second has not started');
  assert.equal(secondDone, false);
  held.open();
  await Promise.all([first, second]);
});

test(
  'equivalent spellings of one place share the state: endpoint case, default port, a symlinked folder',
  T,
  async () => {
    const fake = fakeS3();
    const spellings = ['http://fake-s3.test', 'HTTP://FAKE-S3.test:80/', 'http://fake-s3.TEST//'];
    const process = newCatalogProcess();
    const scope = freshScope();
    const handles = spellings.map((endpoint) =>
      openCatalog({ store: createS3Store({ ...fake.options, endpoint }), scope }, { process }),
    );
    assert.equal((await handles[0].commit(request([createPicture(scope, 'a')]))).result, 'applied');
    for (const handle of handles.slice(1)) {
      const before = fake.state.requests;
      assert.equal((await handle.read()).state.seq, 2);
      assert.equal(fake.state.requests - before, 1, 'one root read: the state of one place');
    }
    const base = mkdtempSync(path.join(os.tmpdir(), 'foliwake-catalog-place-'));
    try {
      mkdirSync(path.join(base, 'real'), { mode: 0o700 });
      symlinkSync(path.join(base, 'real'), path.join(base, 'link'));
      const stores = ['real', 'link'].map((name) => createFilesystemStore({ root: path.join(base, name) }));
      assert.deepEqual(storePlace(stores[0]), storePlace(stores[1]));
      stores.forEach((store) => store.close());
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  },
);

test('a prefix with a . or .. segment is refused: it would name another place than it says', T, () => {
  for (const prefix of ['./a/', 'a/../', 'a/./b/', '../']) {
    assert.throws(() => createPrefixedStore(createMemoryStore(), prefix), TypeError, prefix);
  }
  assert.ok(createPrefixedStore(createMemoryStore(), 'a.b/.c/'), 'dots inside a segment are fine');
});

test('a read waiting for a turn ends at its own deadline, not at another handle reads', T, async () => {
  const scene = new Scenario();
  const create = createPicture(scene.scope, 'scene/a');
  await scene.clean().commit(request([create]));
  for (let n = 0; n < 40; n += 1) await scene.clean().commit(request([createPicture(scene.scope, `more/${n}`, n)]));
  const process = newCatalogProcess();
  const slow = openCatalog({ store: scene.store, scope: scene.scope, budgets: { readinessMs: 500 } }, { process });
  const quick = openCatalog({ store: scene.store, scope: scene.scope, budgets: { readinessMs: 35 } }, { process });
  scene.fault(
    { op: 'get', key: entryAt(42), fault: 'unavailable', invocation: 'slow' },
    { op: 'get', key: ENTRY, fault: 'hang', times: Infinity, invocation: 'slow' },
  );
  await assert.rejects(
    as('slow', null, () => slow.read()),
    (error) => error.code === 'STORE_UNAVAILABLE',
  );
  const started = Date.now();
  const read = await quick.read().catch((error) => error);
  const took = Date.now() - started;
  assert.ok(took < 250, `${took} ms: the abandoned reads of the other handle hold no turn`);
  assert.equal(read.state?.seq, 42, read.message);
});
