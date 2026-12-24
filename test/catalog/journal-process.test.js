// One process state per place in a store and scope (docs/contracts/media-catalog.md §5): handles of one process share
// the latch, the accepted root and the queue, also through equivalent handles (two clients of one bucket, two views
// with one prefix); other places, other scopes and other processes do not.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { newCatalogProcess, openCatalog } from '../../dist/catalog/index.js';
import { createMemoryStore, createS3Store } from '../../dist/store/index.js';
import { createPrefixedStore } from '../../dist/store/prefixed.js';
import { fakeS3 } from '../store/fake-s3.js';
import { createPicture, freshScope, request } from './journal-helpers.js';
import { gate } from './fault-store.js';
import { ENTRY, Scenario } from './scenario.js';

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
