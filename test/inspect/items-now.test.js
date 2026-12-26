// Invariant: what the catalog says now is asked inside the inspection: in its slot, its time and its client's signal,
// through its read-only opening. Nothing is read once the time is up or the client is gone, whenever the catalog comes to
// it, and the slot waits for a call still in flight. The state a process has of a catalog is used, not read again.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, beforeEach, test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { createFilesystemStore } from '@foliwake/versioned-repository/store/filesystem';

import { readCatalogWithin } from '../../dist/catalog/index.js';
import { StorageInspector } from '../../dist/inspect/storage-graph.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { catalogEditor } from '../catalog/asset-site.js';
import { picture, putPictures, withPictures } from './graph-pictures.js';
import { SITE_ID, makeSite, page, requestOf } from './graph-site.js';

const SCOPE = { org: 'default', site: SITE_ID };
const ROOT = await mkdtemp(path.join(os.tmpdir(), 'items-now-'));
after(() => rm(ROOT, { recursive: true, force: true }));
let dirs = 0;

// The timers of an inspection do not hold a process.
let keep;
beforeEach(() => (keep = setInterval(() => {}, 1000)));
afterEach(() => clearInterval(keep));

const ARM = picture(1, 1);
const inCatalog = (key) => key.startsWith('catalog/');

/** A site with one bound picture and a catalog of three items; `hold(key)` may make the store wait at a key. */
async function siteOver(store, { config, hold = () => null } = {}) {
  const releases = [{ '/start': withPictures(page('start', { bodyOf: 1 }), [ARM]) }];
  const made = await makeSite(store, path.join(ROOT, `state-${(dirs += 1)}`), { releases, store: config });
  await putPictures(store, [[ARM]]);
  const editor = catalogEditor(store, SCOPE);
  for (const name of ['a', 'b', 'c']) await editor.create(name, Buffer.from(name));
  const calls = [];
  const { kind, root } = store;
  const get = async (key, options) => {
    calls.push(key);
    await hold(key);
    return store.get(key, options);
  };
  const seen = { kind, root, get, head: store.head, readBounded: store.readBounded };
  const inspector = new StorageInspector(config ? {} : { storeOf: () => seen });
  const ask = (itemsNow, options) => inspector.graph(requestOf(made.site, ['start'], { itemsNow, ...options }));
  return { ask, inspector, catalogCalls: () => calls.filter(inCatalog) };
}

const readNow = async (_ids, { reads, withinMs }) => {
  await readCatalogWithin(SCOPE, reads, withinMs);
  return { state: 'read', items: new Map() };
};
const stateOf = (graph) => graph.coverage.catalog.state;

/** A gate a call waits at until it is opened. */
function gate() {
  let open;
  const opened = new Promise((resolve) => (open = resolve));
  return { opened, open };
}

test('a catalog that hangs: unread in time; the slot is held until the call ends, and nothing follows it', async () => {
  const { opened, open } = gate();
  const site = await siteOver(createMemoryStore(), { hold: (key) => (inCatalog(key) ? opened : null) });
  const began = Date.now();
  const graph = await site.ask(readNow, { limits: { timeMs: 500 } });
  assert.ok(Date.now() - began < 2000);
  assert.deepEqual([stateOf(graph), graph.coverage.graph.state], ['unread', 'complete']);
  assert.deepEqual(site.catalogCalls(), ['catalog/v1/epoch.json']);
  await assert.rejects(site.ask(readNow), { code: 'INSPECT_BUSY' });
  open();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(site.catalogCalls().length, 1, 'the read did not go on');
  assert.equal(stateOf(await site.ask(readNow)), 'read', 'the slot is free again');
});

test('a read that waited for its turn gets what is left of the time, and frees the queue of others then', async () => {
  const { store } = await folderStore();
  let slow = null;
  const site = await siteOver(store, { hold: (key) => (inCatalog(key) ? slow : null) });
  assert.equal(stateOf(await site.ask(readNow)), 'read', 'the process has the state');
  const seen = { kind: store.kind, root: store.root };
  const first = gate();
  const ahead = readCatalogWithin(SCOPE, { ...seen, get: async (key) => (await first.opened, store.get(key)) }, 5000);
  const hanging = gate();
  slow = hanging.opened;
  setTimeout(first.open, 600); // of a phase of 800 ms
  const began = Date.now();
  const answer = site.ask(readNow, { limits: { timeMs: 1000 } });
  await ahead;
  const others = readCatalogWithin(SCOPE, { ...seen, get: (key) => store.get(key) }, 5000);
  await others;
  const waited = Date.now() - began;
  assert.ok(waited < 1100, `another read of this process ran after ${waited} ms`);
  assert.equal(stateOf(await answer), 'unread');
  hanging.open();
  await new Promise((resolve) => setTimeout(resolve, 20));
  store.close();
});

test('a read whose turn does not come in time is refused, and never runs', async () => {
  const { store } = await folderStore();
  await siteOver(store);
  const seen = { kind: store.kind, root: store.root };
  const { opened, open } = gate();
  const ahead = readCatalogWithin(SCOPE, { ...seen, get: async (key) => (await opened, store.get(key)) }, 5000);
  const never = () => assert.fail('a store call');
  await assert.rejects(readCatalogWithin(SCOPE, { ...seen, get: never }, 50), { code: 'CATALOG_BUSY' });
  open();
  await ahead;
  store.close();
});

test('an answer that comes after the deadline by the clock is dropped, also when no timer ran yet', async () => {
  const site = await siteOver(createMemoryStore());
  const graph = await site.ask(
    async () => {
      for (const until = performance.now() + 450; performance.now() < until;);
      return { state: 'read', items: new Map() };
    },
    { limits: { timeMs: 500 } },
  );
  assert.equal(stateOf(graph), 'unread');
});

const LATE = {
  'the time was up': { limits: { timeMs: 300 } },
  'the client was gone': { signal: AbortSignal.timeout(300) },
};
for (const [what, options] of Object.entries(LATE)) {
  test(`a read that gets its turn after ${what}: no call reaches the store`, async () => {
    const site = await siteOver(createMemoryStore());
    const { opened, open } = gate();
    let late;
    const queued = (ids, reading) => (late = opened.then(() => readNow(ids, reading)));
    const request = { ...options, ...(options.signal ? { signal: AbortSignal.timeout(300) } : {}) };
    assert.equal(stateOf(await site.ask(queued, request)), 'unread');
    open();
    await assert.rejects(late, { code: 'STORE_UNAVAILABLE' });
    assert.deepEqual(site.catalogCalls(), []);
  });
}

test('a client that left during the graph: the catalog is not asked', async () => {
  const controller = new AbortController();
  const site = await siteOver(createMemoryStore());
  controller.abort();
  const graph = await site.ask(() => assert.fail('asked'), { signal: controller.signal });
  assert.equal(graph.nodes.length, 0);
  assert.deepEqual(site.catalogCalls(), []);
});

test('the handle reads the journal of the catalog and nothing else', async () => {
  const site = await siteOver(createMemoryStore());
  let refused;
  await site.ask(async (_ids, { reads }) => {
    assert.deepEqual(
      Object.keys(reads).filter((name) => typeof reads[name] === 'function'),
      ['get'],
    );
    const keys = ['private/x.png', 'catalog/v1/../site.json', 'site.json'];
    refused = await Promise.allSettled(keys.map((key) => reads.get(key)));
    return { state: 'read', items: new Map() };
  });
  assert.deepEqual(
    refused.map(({ reason }) => reason?.code),
    Array(3).fill('INSPECT_KEY_REFUSED'),
  );
});

async function folderStore() {
  const home = path.join(ROOT, `folder-${(dirs += 1)}`);
  const bucket = path.join(home, 'bucket');
  await mkdir(bucket, { recursive: true, mode: 0o700 });
  const store = createFilesystemStore({ root: bucket });
  return { store, bucket, config: { endpoint: pathToFileURL(home).href, bucket: 'bucket' } };
}

test('what this process has read of a catalog is not read again: the root alone is asked for', async () => {
  const { store } = await folderStore();
  const site = await siteOver(store);
  assert.equal(stateOf(await site.ask(readNow)), 'read');
  assert.ok(site.catalogCalls().length > 1);
  const before = site.catalogCalls().length;
  assert.equal(stateOf(await site.ask(readNow)), 'read', 'also for a kept answer');
  assert.deepEqual(site.catalogCalls().slice(before), ['catalog/v1/epoch.json']);
  store.close();
});

test('a storage folder that disappears meanwhile is not made again', async () => {
  const { store, bucket, config } = await folderStore();
  const site = await siteOver(store, { config });
  store.close();
  const graph = await site.ask(async (ids, reading) => {
    await rm(bucket, { recursive: true, force: true });
    return readNow(ids, reading);
  });
  assert.equal(graph.coverage.graph.state, 'complete');
  await assert.rejects(readdir(bucket), { code: 'ENOENT' });
});
