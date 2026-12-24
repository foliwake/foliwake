// The read-only boundary of an inspection (src/inspect/boundary.ts, record-reads.ts, local-reads.ts,
// tracked-store.ts): only allowlisted record keys are read and only issued probes are `head`ed; every attempt is
// charged; bytes are admitted against one total; stream bodies, cancellations and late openings hold their lane
// until they settle; the state directory and the database are read within their limits; opening never creates.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';

import { StoreError } from '@foliwake/versioned-repository/store';

import { openInspection } from '../../dist/inspect/boundary.js';
import { RequestBudget } from '../../dist/inspect/budget.js';
import { parsePublicObject, probeOf } from '../../dist/inspect/keys.js';
import { Lanes } from '../../dist/inspect/lanes.js';
import { DEFAULT_LIMITS } from '../../dist/inspect/limits.js';
import { checkUseBinding } from '../../dist/sites/binding-use.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { createFakeClock, deferred, settle, watchdog } from '../helpers/fake-clock.js';

const ROOT = await mkdtemp(path.join(os.tmpdir(), 'inspect-boundary-'));
after(() => rm(ROOT, { recursive: true, force: true }));

const HEX = (i) => i.toString(16).padStart(64, '0');
const CR = (i) => `cr_${HEX(i)}`;
const SR = (c) => `sr_${c.repeat(32)}`;
let dirs = 0;

async function stateDir() {
  const dir = path.join(ROOT, `state-${(dirs += 1)}`);
  await mkdir(dir, { recursive: true });
  return dir;
}

async function open(store, limits = {}, site = {}) {
  const { clock, advance } = createFakeClock();
  const budget = new RequestBudget({ ...DEFAULT_LIMITS, ...limits }, clock);
  const lanes = new Lanes({ concurrency: budget.limits.concurrency, clock, deadline: budget.deadline });
  const dir = site.stateDir ?? (await stateDir());
  const config = { store: { endpoint: 'https://s3.example.com', bucket: 'b' }, stateDir: dir, dbPath: `${dir}/db` };
  const inspection = openInspection({ site: { ...config, ...site }, budget, store });
  const queue = lanes.queue('test');
  return { budget, lanes, queue, storage: inspection.forPhase(queue), clock, advance, dir };
}

function spied(store) {
  const calls = [];
  const view = {};
  for (const name of ['get', 'head', 'getStream', 'readBounded']) {
    if (typeof store[name] !== 'function') continue;
    view[name] = (key, ...rest) => {
      calls.push(`${name} ${key}`);
      return store[name](key, ...rest);
    };
  }
  return { store: view, calls };
}

async function putJson(store, key, value) {
  await store.putCreateOnly(key, Buffer.from(JSON.stringify(value)), 'application/json');
}

test('only allowlisted record keys are read, and only issued probes are headed', async () => {
  const memory = createMemoryStore();
  await putJson(memory, 'refs/live.json', { site_release: SR('a') });
  const spy = spied(memory);
  const { storage, budget } = await open(spy.store);
  assert.equal((await storage.ref('live')).status, 'ok');
  assert.equal((await storage.contentRelease('preview', CR(1))).status, 'missing');
  for (const key of ['private/x.png', '../site.json', 'media/abc.webp', 'refs/live.json/../x', '', 'x'.repeat(500)]) {
    await assert.rejects(storage.records.get(key), { code: 'INSPECT_KEY_REFUSED' });
  }
  await assert.rejects(storage.siteRelease('live', 'sr_not-an-id'), { code: 'INSPECT_KEY_REFUSED' });
  await assert.rejects(storage.usesRecord('assets', `sha256:${HEX(1)}`), { code: 'INSPECT_KEY_REFUSED' });
  await assert.rejects(storage.head({ key: `media/${HEX(1)}.webp` }), { code: 'INSPECT_KEY_REFUSED' });
  const target = parsePublicObject(`media/${HEX(2)}.webp`, 'live');
  assert.equal((await storage.head(probeOf(target))).status, 'missing');
  assert.deepEqual(spy.calls, [
    'readBounded refs/live.json',
    `readBounded preview/content-releases/${CR(1)}.json`,
    `head media/${HEX(2)}.webp`,
  ]);
  assert.equal(budget.use().refusedKeys, 9);
  assert.equal(budget.used('records'), 10, 'refused record keys are charged as record calls');
});

test('a store without head: unsupported, no call and no check charged', async () => {
  const memory = createMemoryStore();
  const store = { get: (key) => memory.get(key), readBounded: (...args) => memory.readBounded(...args) };
  const { storage, budget } = await open(store);
  const target = parsePublicObject(`media/${HEX(3)}.svg`, 'live');
  assert.deepEqual(await storage.head(probeOf(target)), { status: 'unsupported' });
  assert.equal(budget.used('checks'), 0);
});

test('failed, missing, invalid and too large records: each attempt is charged', async () => {
  const memory = createMemoryStore();
  await memory.putCreateOnly(`content-releases/${CR(1)}.json`, Buffer.from('{not json'), 'application/json');
  await memory.putCreateOnly(`content-releases/${CR(2)}.json`, Buffer.alloc(2048, 32), 'application/json');
  const failing = {
    readBounded: (key, ...rest) =>
      key.includes(CR(3)) ? Promise.reject(new StoreError('unavailable', 'down')) : memory.readBounded(key, ...rest),
    get: (key) => memory.get(key),
  };
  const { storage, budget } = await open(failing, { recordMaxBytes: 1024 });
  assert.equal((await storage.contentRelease('live', CR(1))).status, 'invalid');
  assert.deepEqual(await storage.contentRelease('live', CR(2)), {
    status: 'too-large',
    key: `content-releases/${CR(2)}.json`,
    size: 2048,
  });
  assert.equal((await storage.contentRelease('live', CR(3))).status, 'failed');
  assert.equal((await storage.contentRelease('live', CR(4))).status, 'missing');
  await assert.rejects(storage.records.get(`content-releases/${CR(3)}.json`), StoreError, 'get keeps the error');
  assert.equal(budget.used('records'), 5);
  assert.equal(budget.used('recordBytes'), 9, 'only the admitted record counts its bytes');
});

test('concurrent byte admission never passes the total, and the refusal stops the queue', async () => {
  const memory = createMemoryStore();
  for (let i = 0; i < 20; i += 1) {
    await memory.putCreateOnly(`content-releases/${CR(i)}.json`, Buffer.alloc(1024 * 1024, 32), 'application/json');
  }
  const { storage, budget, queue } = await open(memory, { recordBytes: 5 * 1024 * 1024 + 100 });
  const reads = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => storage.contentRelease('live', CR(i))));
  assert.ok(budget.used('recordBytes') <= budget.limits.recordBytes);
  assert.equal(reads.filter((r) => r.status === 'fulfilled').length, 5);
  assert.ok(reads.filter((r) => r.status === 'rejected').every((r) => r.reason.name === 'InspectStop'));
  assert.equal(queue.stoppedBy, 'record-bytes');
});

/** A stream store whose bodies never arrive, and whose cancellations settle only when released. */
function hangingBodies() {
  const cancels = [];
  const openings = [];
  const store = {
    get: async () => ({ status: 'missing' }),
    getStream(_key, options) {
      openings.push(options);
      const cancel = deferred();
      cancels.push(cancel);
      const stream = new ReadableStream({ pull: () => new Promise(() => {}), cancel: () => cancel.promise });
      return Promise.resolve({ status: 'ok', stream, size: 10, token: '"t"', contentRange: null, contentType: null });
    },
  };
  return { store, cancels, openings };
}

test('eight hanging stream bodies hold eight lanes; their cancellations hold them after the reads end', async () => {
  const dog = watchdog(10_000);
  const hanging = hangingBodies();
  const { storage, lanes } = await open(hanging.store);
  try {
    const reads = Array.from({ length: 10 }, (_, i) => storage.contentRelease('live', CR(i)));
    await settle();
    assert.equal(hanging.openings.length, 8, 'no ninth call is dispatched');
    assert.equal(lanes.outstanding, 8);
    lanes.stop('time');
    const results = await Promise.race([Promise.allSettled(reads), dog.fired]);
    assert.equal(results.filter((r) => r.status === 'fulfilled' && r.value.status === 'failed').length, 8);
    assert.equal(lanes.outstanding, 8, 'the reads ended; the cancellations have not settled');
    lanes.close();
    let drained = false;
    void lanes.drained().then(() => (drained = true));
    hanging.cancels.slice(0, 7).forEach((cancel) => cancel.resolve());
    await settle();
    assert.equal(lanes.outstanding, 1);
    assert.equal(drained, false);
    hanging.cancels[7].resolve();
    await settle();
    assert.equal(drained, true);
  } finally {
    hanging.cancels.forEach((cancel) => cancel.resolve());
    dog.cancel();
  }
});

test('an opening that hangs after the read gave up holds its lane until it settles', async () => {
  const dog = watchdog(10_000);
  const opening = deferred();
  const cancelled = deferred();
  const store = { get: async () => ({ status: 'missing' }), getStream: () => opening.promise };
  const { storage, lanes } = await open(store);
  try {
    const read = storage.contentRelease('live', CR(1));
    await settle();
    lanes.stop('time');
    assert.equal((await Promise.race([read, dog.fired])).status, 'failed');
    assert.equal(lanes.outstanding, 1, 'the opening has not settled');
    const stream = new ReadableStream({ cancel: () => cancelled.resolve() });
    opening.resolve({ status: 'ok', stream, size: 2, token: '"t"', contentRange: null, contentType: null });
    await settle();
    await cancelled.promise;
    await settle();
    assert.equal(lanes.outstanding, 0, 'the late stream was cancelled, and the lane released');
  } finally {
    opening.resolve({ status: 'missing' });
    dog.cancel();
  }
});

test('the build signal goes with every store call', async () => {
  const seen = [];
  const store = {
    get: async (_key, options) => (seen.push(options?.signal), { status: 'missing' }),
    readBounded: async (_key, _max, options) => (seen.push(options?.signal), { status: 'missing' }),
  };
  const { storage, lanes } = await open(store);
  await storage.ref('live');
  assert.equal(seen[0], lanes.signal);
});

test('opening a local folder that holds no store creates nothing', async () => {
  const endpoint = pathToFileURL(path.join(ROOT, 'stores')).href;
  const { clock } = createFakeClock();
  const budget = new RequestBudget(DEFAULT_LIMITS, clock);
  const site = (bucket) => ({ store: { endpoint, bucket }, stateDir: ROOT, dbPath: `${ROOT}/none.sqlite` });
  assert.throws(() => openInspection({ site: site('missing'), budget }), { code: 'STORE_UNAVAILABLE' });
  assert.equal(existsSync(path.join(ROOT, 'stores', 'missing')), false);
  await mkdir(path.join(ROOT, 'stores', 'empty'), { recursive: true });
  assert.throws(() => openInspection({ site: site('empty'), budget }), { code: 'STORE_UNAVAILABLE' });
  assert.deepEqual(await readdir(path.join(ROOT, 'stores', 'empty')), []);
});

test('the state binding is read within the local limits', async () => {
  const dir = await stateDir();
  const { storage, budget } = await open(createMemoryStore(), {}, { stateDir: dir });
  assert.equal(await storage.bindingReads.stateBinding(), null);
  const record = { schema: 'site-state-binding/1', site: 'blog', storage_target: 't', created_at: 'x', adopted: false };
  await writeFile(path.join(dir, 'site-binding.json'), JSON.stringify(record));
  assert.equal((await storage.bindingReads.stateBinding()).site, 'blog');
  await writeFile(path.join(dir, 'site-binding.json'), JSON.stringify({ ...record, pad: 'x'.repeat(70_000) }));
  await assert.rejects(storage.bindingReads.stateBinding(), { code: 'SITE_STATE_CONFLICT' });
  await storage.bindingReads.stateBinding().catch(() => {});
  await assert.rejects(storage.bindingReads.stateBinding(), { name: 'InspectStop' }, 'four local reads at most');
  assert.equal(budget.used('localReads'), 4);
});

test('checkUseBinding through the boundary: metered reads, and the database is never opened', async () => {
  const memory = createMemoryStore();
  const bound = { site: 'blog', storage_target: 't', created_at: 'x', adopted: false };
  await putJson(memory, 'site.json', { schema: 'site-binding/1', ...bound });
  const dir = await stateDir();
  await writeFile(path.join(dir, 'site-binding.json'), JSON.stringify({ schema: 'site-state-binding/1', ...bound }));
  await writeFile(path.join(dir, 'db'), 'not a database');
  const { storage, budget } = await open(memory, {}, { stateDir: dir });
  const site = { id: 'blog', storageTarget: 't', stateDir: dir, dbPath: path.join(dir, 'db'), store: { bucket: 'b' } };
  const report = await checkUseBinding(storage.bindingReads, site);
  assert.equal(report.live, false);
  assert.equal(budget.used('records'), 2, 'site.json and refs/live.json');
  assert.equal(budget.used('localReads'), 1);
});

function publisherDatabase(file, count, intent = '{"operation_id":"op","kind":"content_publish"}') {
  const db = new DatabaseSync(file);
  db.exec(
    'CREATE TABLE operations (operation_id TEXT PRIMARY KEY, kind TEXT, state TEXT, intent TEXT, ' +
      'created_at TEXT, updated_at TEXT, message TEXT)',
  );
  for (let i = 0; i < count; i += 1) {
    db.prepare('INSERT INTO operations VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      `op_${i}`,
      'k',
      'prepared',
      intent,
      `${i}`,
      '',
      null,
    );
  }
  db.prepare('INSERT INTO operations VALUES (?, ?, ?, ?, ?, ?, ?)').run('done', 'k', 'done', intent, '9', '', null);
  return db;
}

test('open intents: unknown without a database, and incomplete over the row, byte and time limits', async () => {
  const dir = await stateDir();
  const { storage: none } = await open(createMemoryStore(), {}, { stateDir: dir });
  assert.deepEqual(none.openIntents(), { status: 'unknown' });
  publisherDatabase(path.join(dir, 'db'), 5).close();
  const all = (await open(createMemoryStore(), {}, { stateDir: dir })).storage.openIntents();
  assert.equal(all.status, 'complete');
  assert.deepEqual(
    all.intents.map((i) => [i.operation_id, i.state]),
    [0, 1, 2, 3, 4].map(() => ['op', 'prepared']),
  );
  const rows = (await open(createMemoryStore(), { intentRows: 3 }, { stateDir: dir })).storage.openIntents();
  assert.deepEqual([rows.status, rows.intents.length, rows.stoppedBy], ['incomplete', 3, 'database']);
  const bytes = (await open(createMemoryStore(), { intentBytes: 100 }, { stateDir: dir })).storage.openIntents();
  assert.deepEqual([bytes.status, bytes.intents.length], ['incomplete', 2]);
});

test('a busy database: the query waits at most its busy timeout, and answers incomplete', async () => {
  const dir = await stateDir();
  const holder = publisherDatabase(path.join(dir, 'db'), 1);
  holder.exec('BEGIN EXCLUSIVE');
  try {
    const { storage } = await open(createMemoryStore(), { databaseBusyMs: 50 }, { stateDir: dir });
    const started = performance.now();
    const read = storage.openIntents();
    assert.deepEqual(read, { status: 'incomplete', intents: [], stoppedBy: 'database' });
    assert.ok(performance.now() - started < 2000, 'the busy timeout bounds the wait');
  } finally {
    holder.exec('ROLLBACK');
    holder.close();
  }
});

/** A stream store whose bodies count every pull the wrapper makes of them (no queue of their own). */
function countedBodies(sizeOf) {
  const pulls = {};
  const store = {
    get: async () => ({ status: 'missing' }),
    getStream(key) {
      pulls[key] = 0;
      const size = sizeOf(key);
      const pull = (controller) => {
        pulls[key] += 1;
        controller.enqueue(new Uint8Array(size).fill(32));
        controller.close();
      };
      const stream = new ReadableStream({ pull }, { highWaterMark: 0 });
      return Promise.resolve({ status: 'ok', stream, size, token: '"t"', contentRange: null, contentType: null });
    },
  };
  return { store, pulls };
}

test('a record refused by its own size is cancelled with nothing pulled from its body', async () => {
  const counted = countedBodies(() => 2048);
  const { storage, budget } = await open(counted.store, { recordMaxBytes: 1024 });
  assert.equal((await storage.contentRelease('live', CR(1))).status, 'too-large');
  assert.deepEqual(Object.values(counted.pulls), [0]);
  assert.equal(budget.used('recordBytes'), 0);
});

test('records refused by the byte total, opened at the same time, are cancelled with nothing pulled', async () => {
  const counted = countedBodies(() => 600);
  const { storage, budget } = await open(counted.store, { recordBytes: 1000 });
  const reads = await Promise.allSettled([1, 2, 3].map((i) => storage.contentRelease('live', CR(i))));
  assert.equal(reads.filter((r) => r.status === 'fulfilled').length, 1);
  const pulled = Object.values(counted.pulls).sort();
  assert.deepEqual(pulled, [0, 0, 1], 'only the admitted body was read');
  assert.equal(budget.used('recordBytes'), 600);
});
