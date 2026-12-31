// Release records on their way into memory: many requests for one record share one read, and the large records a
// server reads at once for different requests are bounded by their bytes: a read waits for room, then is refused.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, test } from 'node:test';

import { RECORD_ADMISSION, admittedReads, createRecordAdmission } from '@foliwake/origin/record-admission';
import { startOrigin } from '@foliwake/origin/server';
import { createRecordReader } from '../../dist/publish/records.js';
import { readHeads } from '../../dist/core/authors/heads.js';
import { readRecord } from '../../dist/history/origin-records.js';
import { startIntegrationServer } from '../../dist/integration/server.js';
import { KeptValues } from '../../dist/shared/kept-values.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { digestBytes } from '../../dist/shared/canonical.js';
import { readIndexObject } from '../../packages/origin/dist/index-reads.js';
import { openStage } from '../../tools/large-site/stage.mjs';
import { cleanupAll } from '../publish/helpers.js';

const MIB = 1024 * 1024;
const servers = [];
after(async () => {
  for (const server of servers) server.close();
  await cleanupAll();
});

const idOf = (kind, n) => `${kind}_${String(n).padStart(32, '0')}`;
const contentKey = (n) => `content-releases/${idOf('cr', n)}.json`;
const jsonOf = (value) => Buffer.from(JSON.stringify(value));
const recordOf = (bytes) => jsonOf({ entries: {}, filler: 'x'.repeat(bytes) });
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const many = (count, run) => Promise.all(Array.from({ length: count }, (_, n) => run(n)));

/**
 * A store in memory whose reads take a moment, and what it saw: every request, and the most bytes of admitted
 * records that were under way at once. `isStuck(key)`: that read never ends by itself; `free()` ends them.
 */
async function slowStore(objects, { isStuck = () => false, ms = () => 5 } = {}) {
  const memory = createMemoryStore();
  for (const [key, bytes] of Object.entries(objects)) await memory.putCreateOnly(key, bytes, 'application/json');
  const seen = { requests: [], underWay: 0, most: 0 };
  let free;
  const freed = new Promise((resolve) => (free = resolve));
  async function readBounded(key, ceiling, { admit } = {}) {
    seen.requests.push(key);
    let admitted = 0;
    const read = await memory.readBounded(key, ceiling, {
      admit: (size) => {
        const isAdmitted = admit === undefined || admit(size);
        if (isAdmitted) admitted = size;
        return isAdmitted;
      },
    });
    seen.underWay += admitted;
    seen.most = Math.max(seen.most, seen.underWay);
    await (isStuck(key) ? freed : pause(ms(key)));
    seen.underWay -= admitted;
    return read;
  }
  const get = async (key) => {
    seen.requests.push(key);
    await pause(5);
    return memory.get(key);
  };
  return { store: { get, readBounded }, seen, free };
}

const recordsOf = (count, bytes) => {
  return Object.fromEntries(Array.from({ length: count }, (_, n) => [contentKey(n), recordOf(bytes)]));
};

test('large records of different keys: only so many bytes at once, and all of them answered', async () => {
  const { store, seen } = await slowStore(recordsOf(12, MIB));
  const roomy = admittedReads(store, createRecordAdmission({ bytesAtOnce: 100 * MIB, waitMs: 1000 }));
  await many(12, (n) => roomy.get(contentKey(n)));
  assert.equal(seen.requests.length, 12, 'with room, one request a read');
  assert.ok(seen.most > 8 * MIB);
  seen.most = 0;
  const narrow = admittedReads(store, createRecordAdmission({ bytesAtOnce: 3.5 * MIB, waitMs: 5000 }));
  const reads = await many(12, (n) => narrow.get(contentKey(n)));
  assert.ok(reads.every(({ status, body }) => status === 'ok' && body.length > MIB));
  assert.ok(seen.most <= 3.5 * MIB, `${seen.most} bytes at once`);
});

test('a read that finds no room in time is refused, and the room comes back to the next one', async () => {
  const { store, free } = await slowStore(recordsOf(2, MIB), { isStuck: (key) => key === contentKey(0) });
  const reads = admittedReads(store, createRecordAdmission({ bytesAtOnce: MIB * 1.5, waitMs: 30 }));
  const stuck = reads.get(contentKey(0));
  await pause(5);
  const refused = { name: 'RecordReadsBusy', kind: 'unavailable', message: /reading as many large records as it may/ };
  await assert.rejects(reads.get(contentKey(1)), refused);
  free();
  assert.equal((await stuck).status, 'ok');
  assert.equal((await reads.get(contentKey(1))).status, 'ok');
});

test('small records, references and missing ones need no room; one over the bound is read alone', async () => {
  const objects = { ...recordsOf(2, MIB), 'refs/live.json': jsonOf({}), [contentKey(5)]: recordOf(1000) };
  const { store, free, seen } = await slowStore(objects, { isStuck: (key) => key === contentKey(0) });
  const reads = admittedReads(store, createRecordAdmission({ bytesAtOnce: 1000, waitMs: 20 }));
  assert.equal((await reads.get(contentKey(1))).status, 'ok', 'larger than the bound');
  await pause(1); // its room is back
  const stuck = reads.get(contentKey(0));
  await pause(5);
  assert.equal((await reads.get(contentKey(5))).status, 'ok');
  assert.equal((await reads.get('refs/live.json')).status, 'ok');
  assert.equal((await reads.get(contentKey(9))).status, 'missing');
  await assert.rejects(reads.get(contentKey(1)), { name: 'RecordReadsBusy' });
  free();
  await stuck;
  assert.equal(seen.underWay, 0);
});

test('a read that fails gives its room back, and a store that tells no size waits before the parsing', async () => {
  const admission = createRecordAdmission({ bytesAtOnce: 1.5 * MIB, waitMs: 20 });
  const failing = {
    readBounded: async (key, ceiling, { admit }) => {
      admit(MIB); // the size was told: the answer broke off
      throw new Error('connection reset');
    },
  };
  for (let n = 0; n < 3; n += 1) await assert.rejects(admittedReads(failing, admission).get(contentKey(n)), /reset/);
  await pause(1);
  const body = recordOf(MIB);
  const plain = admittedReads({ get: async () => ({ status: 'ok', body, token: 't' }) }, admission);
  assert.equal((await plain.get(contentKey(0))).body, body);
  await pause(1);
  const held = admission.take(MIB);
  await assert.rejects(plain.get(contentKey(1)), { name: 'RecordReadsBusy' });
  held.release();
  assert.equal((await plain.get(contentKey(1))).body, body);
});

test('a store whose answers tell no size is read as before; one that is down fails in its own words', async () => {
  const body = recordOf(1000);
  const asked = [];
  const silent = {
    readBounded: async () => {
      asked.push('readBounded');
      throw new Error('no size');
    },
    get: async () => (asked.push('get'), { status: 'ok', body, token: 't' }),
  };
  const reads = admittedReads(silent, createRecordAdmission({ bytesAtOnce: MIB, waitMs: 20 }));
  assert.equal((await reads.get(contentKey(0))).body, body);
  assert.equal((await reads.get(contentKey(1))).body, body);
  assert.deepEqual(asked, ['readBounded', 'get', 'get']);
  const down = { ...silent, get: () => Promise.reject(new Error('store is down')) };
  await assert.rejects(admittedReads(down).get(contentKey(0)), /store is down/);
});

test('history: a hundred requests for one record read and parse it once; a failure is asked again', async () => {
  let reads = 0;
  const state = { records: new KeptValues() };
  const read = async () => {
    reads += 1;
    await pause(5);
    return reads === 1 ? { status: 'missing' } : { status: 'ok', value: { entries: {} } };
  };
  const failed = await Promise.allSettled([1, 2, 3].map(() => readRecord(state, contentKey(0), read)));
  assert.ok(failed.every(({ status, reason }) => status === 'rejected' && reason.status === 404));
  const answers = await many(100, () => readRecord(state, contentKey(0), read));
  assert.equal(reads, 2);
  assert.equal(new Set(answers).size, 1);
});

test('query index: a hundred requests for one index read and parse it once', async () => {
  const index = { schema: 'foliwake-index/1', extractor: 1, columns: ['path'], rows: [['/a']] };
  const bytes = jsonOf(index);
  const digest = digestBytes(bytes);
  let reads = 0;
  const kept = new Map();
  const state = {
    layout: { prefix: '' },
    readsInProgress: new Map(),
    indexCache: { get: (key) => kept.get(key), set: (key, value) => kept.set(key, value) },
    reader: {
      readObjectRaw: async () => {
        reads += 1;
        await pause(5);
        return { status: 'ok', body: bytes };
      },
    },
  };
  const answers = await many(100, () => readIndexObject(state, '/index.json', digest));
  assert.equal(reads, 1);
  assert.equal(new Set(answers).size, 1);
});

test('author views: many at once get one parsed release', async () => {
  const stage = await openStage({ pages: 6, inFolder: true });
  const heads = await many(50, () => readHeads(stage.config));
  assert.equal(new Set(heads.map(({ live }) => live.content)).size, 1);
});

const TARGET = `rt_${'a'.repeat(32)}`;

/** An integration server with one review target, whose preview release is in `store`. */
async function reviewOver(store) {
  const target = { targetId: TARGET, connectionId: 'site', previewRelease: idOf('sr', 0), pages: [], related: [] };
  const runtime = {
    config: { id: 'site' },
    secrets: { reviewUser: 'reviewer', reviewPassword: 'example' },
    store: { getTarget: () => target },
    engine: { store },
  };
  const server = startIntegrationServer({ runtimes: new Map([['site', runtime]]), worker: {}, log: () => {} });
  servers.push(server);
  if (!server.listening) await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server.address().port;
}

function statusOf(port, path) {
  const headers = { Authorization: `Basic ${Buffer.from('reviewer:example').toString('base64')}` };
  return new Promise((resolve, reject) => {
    const answered = (res) => res.resume().on('end', () => resolve(res.statusCode));
    http.get({ host: '127.0.0.1', port, path, headers }, answered).on('error', reject);
  });
}

test('review pages: many requests for one target read its three records once', async () => {
  const { store, seen } = await slowStore({
    [`preview/site-releases/${idOf('sr', 0)}.json`]: jsonOf({
      content_release: idOf('cr', 0),
      code_release: idOf('cd', 0),
    }),
    [`preview/${contentKey(0)}`]: recordOf(1000),
    [`code-releases/${idOf('cd', 0)}.json`]: jsonOf({ files: {} }),
  });
  const port = await reviewOver(store);
  const statuses = await many(40, () => statusOf(port, `/review/${TARGET}/no-such-page`));
  assert.deepEqual([...new Set(statuses)], [404]);
  assert.equal(seen.requests.length, 3);
});

/** A live history of `count` releases, each with content of `bytes`. */
function historyOf(count, bytes) {
  const objects = {
    ...recordsOf(count, bytes),
    'refs/live.json': jsonOf({ site_release: idOf('sr', 0), generation: count }),
    [`code-releases/${idOf('cd', 0)}.json`]: jsonOf({ files: {} }),
  };
  for (let n = 0; n < count; n += 1) {
    const parent = n + 1 < count ? idOf('sr', n + 1) : null;
    const release = { content_release: idOf('cr', n), code_release: idOf('cd', 0), parent };
    objects[`site-releases/${idOf('sr', n)}.json`] = jsonOf(release);
  }
  return objects;
}

test('the walk through the history of a site reads eight small releases at once, and four of the largest', async () => {
  const walked = async (bytes) => {
    const { store, seen } = await slowStore(historyOf(10, bytes), {
      ms: (key) => (key.startsWith('content-releases/') ? 100 : 1),
    });
    const server = await startOrigin({ port: 0, log() {}, store, channel: 'live' });
    servers.push(server);
    assert.equal(await statusOf(server.address().port, `/media/${'0'.repeat(64)}.png`), 404);
    return Math.round(seen.most / bytes);
  };
  assert.ok((await walked(1 * MIB)) >= 7);
  assert.equal(await walked(11.5 * MIB), Math.floor(RECORD_ADMISSION.bytesAtOnce / (11.5 * MIB)));
});

test('the parsed records of a publisher are bounded by bytes: one dropped is read again, none missing kept', async () => {
  const reads = [];
  const get = async (key) => {
    reads.push(key);
    return key === contentKey(99) ? { status: 'missing' } : { status: 'ok', body: recordOf(10 * MIB) };
  };
  const read = createRecordReader({ get });
  for (let n = 0; n < 8; n += 1) await read(contentKey(n));
  assert.equal(await read(contentKey(7)), await read(contentKey(7)));
  assert.equal(reads.length, 8);
  await read(contentKey(0));
  assert.equal(reads.length, 9, 'the first of eight was dropped');
  const small = createRecordReader({ get: async (key) => (reads.push(key), { status: 'ok', body: recordOf(100) }) });
  reads.length = 0;
  for (let round = 0; round < 2; round += 1) for (let n = 0; n < 3000; n += 1) await small(contentKey(n));
  assert.equal(reads.length, 3000);
  await assert.rejects(read(contentKey(99)), /missing from the store/);
  await assert.rejects(read(contentKey(99)), /missing from the store/);
  assert.equal(reads.length, 3002);
});

test('what the functions of a kept value hold counts when it is named', async () => {
  const listing = Object.fromEntries(Array.from({ length: 2000 }, (_, n) => [`file-${n}.css`, 'x'.repeat(70)]));
  const references = () => ({ url: (file) => listing[file] });
  const values = new KeptValues(100_000);
  const unnamed = await values.valueOf('unnamed', async () => references());
  assert.equal(await values.valueOf('unnamed', async () => references()), unnamed, 'nothing shows what it holds');
  const named = await values.valueOf('named', async () => references(), listing);
  assert.notEqual(await values.valueOf('named', async () => references(), listing), named, 'too large to keep');
});
