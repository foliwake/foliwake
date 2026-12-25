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

import { newCatalogProcess, openCatalog } from '../../dist/catalog/journal/catalog.js';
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

/** Two handles over one fake service whose object URLs are one: the bucket in the endpoint, or in the prefix. */
function splitHandles(fake, fetchOfA = fake.fetch) {
  const viaPrefix = createPrefixedStore(createS3Store({ ...fake.options, fetch: fetchOfA }), 'site-a/');
  const viaEndpoint = createS3Store({ ...fake.options, endpoint: 'http://fake-s3.test/fake-bucket', bucket: 'site-a' });
  return [viaPrefix, viaEndpoint];
}

/** The stored object at `key` of the fake service, replaced by `body` (damage), with the old one to put back. */
function damageObject(fake, key, body) {
  const kept = fake.objects.get(key);
  fake.objects.set(key, { ...kept, body: Buffer.from(body), etag: '"damaged"' });
  return () => fake.objects.set(key, kept);
}

test('an endpoint that names the bucket and a bucket that names the prefix are one place: one latch', T, async () => {
  const fake = fakeS3();
  const process = newCatalogProcess();
  const scope = freshScope();
  const [first, second] = splitHandles(fake).map((store) => openCatalog({ store, scope }, { process }));
  assert.equal((await first.commit(request([createPicture(scope, 'a')]))).result, 'applied');
  const restore = damageObject(fake, 'site-a/catalog/v1/epoch.json', '{"x":1}');
  await assert.rejects(first.read(), codeOf('CATALOG_INTEGRITY'));
  restore();
  await assert.rejects(second.read(), codeOf('CATALOG_INTEGRITY'), 'the latch holds for the other spelling');
  const elsewhere = openCatalog({ store: splitHandles(fake)[1], scope }, { process: newCatalogProcess() });
  assert.equal((await elsewhere.read()).state.seq, 2, 'another process reads: the store itself is fine');
});

test('an endpoint that names the bucket and a bucket that names the prefix are one place: one queue', T, async () => {
  const fake = fakeS3();
  const held = gate();
  let holding = false;
  const gated = async (call) => {
    if (holding && call.url.endsWith('/epoch.json')) await held.promise;
    return fake.fetch(call);
  };
  const process = newCatalogProcess();
  const scope = freshScope();
  const [first, second] = splitHandles(fake, gated).map((store) => openCatalog({ store, scope }, { process }));
  assert.equal((await first.commit(request([createPicture(scope, 'a')]))).result, 'applied');
  holding = true;
  const reading = first.read();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const before = fake.state.requests;
  let secondDone = false;
  const next = second.read().then(() => (secondDone = true));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(fake.state.requests, before, 'the other spelling waits in the same queue');
  assert.equal(secondDone, false);
  held.open();
  await Promise.all([reading, next]);
});

test('a slash encoded inside a bucket name is another place than a segment break', T, () => {
  const fake = fakeS3();
  const split = storePlace(splitHandles(fake)[1]);
  const joined = storePlace(createS3Store({ ...fake.options, bucket: 'fake-bucket/site-a' }));
  assert.equal(split.prefix, 'fake-bucket/site-a/');
  assert.equal(joined.prefix, 'fake-bucket%2Fsite-a/');
  assert.equal(split.anchor, joined.anchor);
});

test('a folder not made yet, under a symlinked parent, keeps its place once it is made', T, () => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'foliwake-catalog-place-'));
  try {
    mkdirSync(path.join(base, 'real'), { mode: 0o700 });
    symlinkSync(path.join(base, 'real'), path.join(base, 'link'));
    const placeOf = (name) => storePlace({ kind: 'filesystem', root: path.join(base, name, 'site') });
    const before = placeOf('link');
    mkdirSync(path.join(base, 'real', 'site'), { mode: 0o700 });
    assert.deepEqual(placeOf('link'), before, 'the same place before and after the folder is made');
    assert.deepEqual(placeOf('real'), before);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

/** The place a request of `store` for `key` goes to: its origin, and the path below it without the key. */
async function requestedPlace(store, key) {
  let requested = null;
  const capture = async (call) => {
    requested ??= new URL(call.url);
    return new Response(null, { status: 404 });
  };
  await createS3Store({ ...store, fetch: capture }).get(key);
  const path = requested.pathname.slice(1);
  assert.ok(path.endsWith(key), path);
  return { anchor: `s3:${requested.origin}`, prefix: path.slice(0, path.length - key.length) };
}

test('the place of an S3 store is the URL its requests go to, for every spelling it takes', T, async () => {
  const fake = fakeS3();
  const spellings = [
    ['http://fake-s3.test', 'fake-bucket'],
    ['HTTP://FAKE-S3.test:80/', 'fake-bucket'],
    ['http://fake-s3.TEST//', 'fake-bucket'],
    ['http://fake-s3.test/fake-bucket', 'site-a'],
    ['http://fake-s3.test/fake-bucket/site', 'media'],
    ['https://fake-s3.test:443/x~y/', 'b'],
    ['http://fake-s3.test', 'fake-bucket/site-a'],
  ];
  const key = 'catalog/v1/epoch.json';
  for (const [endpoint, bucket] of spellings) {
    const store = { ...fake.options, endpoint, bucket };
    assert.deepEqual(storePlace(createS3Store(store)), await requestedPlace(store, key), `${endpoint} ${bucket}`);
  }
});

test('an endpoint that a parser or a service could read another way is refused when the store is made', T, () => {
  const fake = fakeS3();
  const refused = [
    'http://fake-s3.test/fake-bucket/site ',
    'http://fake-s3.test/fake-bucket/site%20',
    'http://fake-s3.test/fake-bucket/site//.',
    'http://fake-s3.test/fake-bucket/./site',
    'http://fake-s3.test/a//b',
    'http://fake-s3.test/?x=1',
    'http://fake-s3.test/ ',
    'http://fake-s3.test/#f',
    'http://key:secret@fake-s3.test',
    'http://fake-s3.test/site\t',
    'ftp://fake-s3.test',
  ];
  for (const endpoint of refused) {
    assert.throws(() => createS3Store({ ...fake.options, endpoint }), TypeError, JSON.stringify(endpoint));
  }
});

/** A catalog at `endpoint` (bucket `media`) of `process`, or null when the store refuses the endpoint. */
function catalogAt(fake, endpoint, scope, process) {
  try {
    const store = createS3Store({ ...fake.options, endpoint, bucket: 'media' });
    return openCatalog({ store, scope }, { process });
  } catch (error) {
    if (error instanceof TypeError) return null;
    throw error;
  }
}

test('a commit through an empty location never answers from another location of the process', T, async () => {
  const pairs = [
    ['http://fake-s3.test/fake-bucket/site', 'http://fake-s3.test/fake-bucket/site '],
    ['http://fake-s3.test/fake-bucket/site', 'http://fake-s3.test/fake-bucket/site//.'],
    ['http://fake-s3.test/fake-bucket/site', 'http://fake-s3.test/fake-bucket/site2'],
  ];
  for (const [first, second] of pairs) {
    const fake = fakeS3();
    const process = newCatalogProcess();
    const scope = freshScope();
    const mine = request([createPicture(scope, 'a')]);
    assert.equal((await catalogAt(fake, first, scope, process).commit(mine)).result, 'applied');
    const other = catalogAt(fake, second, scope, process);
    if (other === null) continue;
    const before = fake.state.requests;
    assert.equal((await other.commit(mine)).result, 'applied');
    assert.ok(fake.state.requests > before, `${JSON.stringify(second)}: answered from the memory of another location`);
    const fresh = catalogAt(fake, second, scope, newCatalogProcess());
    assert.equal((await fresh.read()).state.seq, 2, `${JSON.stringify(second)} holds its own journal`);
  }
});

test('distinct locations of one process keep their own latch', T, async () => {
  const fake = fakeS3();
  const process = newCatalogProcess();
  const scope = freshScope();
  const at = (name) => catalogAt(fake, `http://fake-s3.test/fake-bucket/${name}`, scope, process);
  const [first, second] = ['site', 'site2'].map(at);
  for (const catalog of [first, second]) {
    assert.equal((await catalog.commit(request([createPicture(scope, 'a')]))).result, 'applied');
  }
  damageObject(fake, 'site/media/catalog/v1/epoch.json', '{"x":1}');
  await assert.rejects(first.read(), codeOf('CATALOG_INTEGRITY'));
  assert.equal((await second.read()).state.seq, 2, 'the other location is not latched');
});

/** An S3 store over `fake`, or null when the adapter refuses its endpoint or bucket. */
function s3StoreOrNull(fake, endpoint, bucket) {
  try {
    return createS3Store({ ...fake.options, endpoint, bucket });
  } catch (error) {
    if (error instanceof TypeError) return null;
    throw error;
  }
}

test('a bucket named as a dot segment is refused: its objects are another bucket objects', T, async () => {
  const dotted = [
    ['http://fake-s3.test/fake-bucket', '.'],
    ['http://fake-s3.test/fake-bucket/foo', '..'],
  ];
  for (const [endpoint, bucket] of dotted) {
    const fake = fakeS3();
    const process = newCatalogProcess();
    const scope = freshScope();
    const plain = openCatalog({ store: createS3Store(fake.options), scope }, { process });
    const other = s3StoreOrNull(fake, endpoint, bucket);
    if (other === null) continue;
    const dot = openCatalog({ store: other, scope }, { process });
    assert.equal((await plain.commit(request([createPicture(scope, 'a')]))).result, 'applied');
    const restore = damageObject(fake, 'catalog/v1/epoch.json', '{"x":1}');
    await assert.rejects(plain.read(), codeOf('CATALOG_INTEGRITY'));
    restore();
    await assert.rejects(dot.read(), codeOf('CATALOG_INTEGRITY'), `the latch holds for bucket ${bucket}`);
  }
  for (const [endpoint, bucket] of dotted) {
    assert.equal(s3StoreOrNull(fakeS3(), endpoint, bucket), null, `bucket ${JSON.stringify(bucket)} is refused`);
  }
});
