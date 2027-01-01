// What a process keeps of release records is bounded by the memory it holds, by one rule, and not by a number of
// records: a small site keeps as many as before, and a few releases of a large one do not fill a server.
import '../isolate-ledger.js';
import { codeReleaseId } from '@foliwake/versioned-repository/foliwake-records';
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, test } from 'node:test';

import { RECORD_CACHE_BYTES, createRecordCache, memoryOfRecord, memoryOfValue } from '@foliwake/origin/bounded-map';
import { startOrigin } from '@foliwake/origin/server';
import { readHeads } from '../../dist/core/authors/heads.js';
import { readRecord } from '../../dist/history/origin-records.js';
import { createReviewRecords } from '../../dist/integration/review-records.js';
import { createOperationRecords, createRecordReader } from '../../dist/publish/records.js';
import { KeptValues } from '../../dist/shared/kept-values.js';
import { openStage } from '../../tools/large-site/stage.mjs';
import { cleanupAll } from '../publish/helpers.js';
import { contentReleaseBytes } from '../origin-limits/content-record.mjs';

const MIB = 1024 * 1024;
const servers = [];
after(async () => {
  for (const server of servers) server.close();
  await cleanupAll();
});

test('a value made from records is counted as its JSON would be, and what it holds twice once', () => {
  const bytes = contentReleaseBytes(500);
  const record = JSON.parse(bytes.toString('utf8'));
  const ratio = memoryOfValue(record) / memoryOfRecord(bytes.length);
  assert.ok(ratio > 0.8 && ratio < 1.2, `counted ${ratio.toFixed(2)} times its JSON`);
  const byId = new Map(Object.entries(record.entries).map(([path, entry]) => [entry.page_id, { path, entry }]));
  assert.ok(memoryOfValue({ record, byId }) < memoryOfValue(record) * 1.2);
  const cycle = { name: 'cycle' };
  cycle.self = cycle;
  assert.ok(memoryOfValue(cycle) < 100);
});

/** 1,000 bytes of JSON, more or less. */
const valueOf = (name) => ({ name, text: name.repeat(1000 / name.length) });

test('kept values: one build for callers that miss together, and none for a value that is kept', async () => {
  const values = new KeptValues();
  let builds = 0;
  const build = async () => ({ build: (builds += 1) });
  const [first, second] = await Promise.all([values.valueOf('a', build), values.valueOf('a', build)]);
  assert.equal(first, second);
  assert.equal(await values.valueOf('a', build), first);
  values.forget('a');
  assert.deepEqual(await values.valueOf('a', build), { build: 2 });
});

test('kept values: a build that failed, or was forgotten before it ended, is not kept', async () => {
  const values = new KeptValues();
  const failing = () => Promise.reject(new Error('no answer'));
  await assert.rejects(values.valueOf('a', failing), /no answer/);
  assert.equal(await values.valueOf('a', async () => 'answer'), 'answer');
  const slow = values.valueOf('b', async () => 'old');
  values.forget('b');
  assert.equal(await values.valueOf('b', async () => 'new'), 'new');
  assert.equal(await slow, 'old');
  assert.equal(await values.valueOf('b', async () => 'newer'), 'new');
});

test('kept values: any number of small ones; over the bound, those used longest ago go first', async () => {
  const values = new KeptValues(memoryOfRecord(4200));
  const builds = [];
  const ask = (name, value) => values.valueOf(name, async () => (builds.push(name), value));
  for (const name of ['a', 'b', 'c', 'd']) await ask(name, valueOf(name));
  await ask('a', valueOf('a'));
  assert.deepEqual(builds, ['a', 'b', 'c', 'd'], 'all four fit');
  await ask('e', valueOf('e'));
  await ask('a', valueOf('a'));
  await ask('b', valueOf('b'));
  assert.deepEqual(builds.slice(4), ['e', 'b'], 'b was used longest ago');
  const large = 'x'.repeat(5000);
  assert.equal(await ask('large', large), large);
  assert.equal(await ask('large', large), large);
  assert.deepEqual(builds.slice(6), ['large', 'large']);
  const many = new KeptValues();
  let built = 0;
  const askMany = () =>
    Array.from({ length: 3000 }, (_, n) => many.valueOf(`v${n}`, async () => ({ n: (built += 1) })));
  await Promise.all(askMany());
  await Promise.all(askMany());
  assert.equal(built, 3000);
});

const idOf = (kind, n) => `${kind}_${String(n).padStart(32, '0')}`;

/** A store of releases with content of `bytes` each; `show(n)` makes one live. */
function storeOfReleases(count, bytes) {
  const objects = new Map();
  const reads = [];
  const put = (key, value) => objects.set(key, Buffer.from(JSON.stringify(value)));
  const show = (n) => put('refs/live.json', { site_release: idOf('sr', n), generation: n + 1 });
  const code = { schema: 'code-release/1', files: {}, html_contract: 1, shell: 'shell.json' };
  put(`code-releases/${codeReleaseId(code)}.json`, code);
  for (let n = 0; n < count; n += 1) {
    const ids = { content_release: idOf('cr', n), code_release: codeReleaseId(code), parent: null, html_contract: 1 };
    put(`site-releases/${idOf('sr', n)}.json`, ids);
    put(`content-releases/${idOf('cr', n)}.json`, { entries: {}, filler: 'x'.repeat(bytes) });
  }
  const get = async (key) => {
    reads.push(key);
    const body = objects.get(key);
    return body ? { status: 'ok', body, token: '"t"', contentType: null } : { status: 'missing' };
  };
  return {
    store: { get },
    show,
    contentReads: () => reads.filter((key) => key.startsWith('content-releases/')).length,
  };
}

const statusOf = (port, path) =>
  new Promise((resolve, reject) => {
    const answered = (res) => res.resume().on('end', () => resolve(res.statusCode));
    http.get({ host: '127.0.0.1', port, path }, answered).on('error', reject);
  });

/** How often an origin without limits reads content releases when `count` of them are live in turn, twice. */
async function readsOfTwoRounds(count, bytes) {
  const { store, show, contentReads } = storeOfReleases(count, bytes);
  const server = await startOrigin({ port: 0, log() {}, store, channel: 'live' });
  servers.push(server);
  for (let n = 0; n < 2 * count; n += 1) {
    show(n % count);
    assert.equal(await statusOf(server.address().port, '/absent'), 404);
  }
  return contentReads();
}

test('an origin of a server keeps every release of a small site, and only what fits of a large one', async () => {
  assert.equal(await readsOfTwoRounds(200, 30 * 1024), 200, 'each read once');
  const large = 10 * MIB;
  const fitting = Math.floor(RECORD_CACHE_BYTES / memoryOfRecord(large));
  assert.equal(fitting, 3);
  assert.equal(await readsOfTwoRounds(fitting, large), fitting, 'the last three fit');
  assert.equal(await readsOfTwoRounds(fitting + 1, large), 2 * (fitting + 1), 'a fourth pushes the first out');
});

test('the heads an author view reads are kept by release: the same record until live moves on', async () => {
  const stage = await openStage({ pages: 6, inFolder: true });
  const [page] = stage.site.pages;
  const first = await readHeads(stage.config);
  assert.equal(first.preview, null);
  assert.equal((await readHeads(stage.config)).live.content, first.live.content);
  await stage.edit(page, 2);
  const { siteRelease } = await stage.publish([page.id]);
  const { live } = await readHeads(stage.config);
  assert.equal(live.release, siteRelease);
  assert.notEqual(live.content, first.live.content);
});

test('the records one operation shares are bounded by their bytes, not by their number', () => {
  const record = Buffer.from(JSON.stringify({ parent: null, filler: 'x'.repeat(1000) }));
  const offerTo = (records, count) => {
    for (let n = 0; n < count; n += 1) records.offer(`site-releases/${idOf('sr', n)}.json`, record);
    return records.size;
  };
  assert.equal(offerTo(createOperationRecords(), 1000), 1000);
  assert.equal(offerTo(createOperationRecords({ maxBytes: 3 * record.length }), 1000), 3);
});

const contentKey = (n) => `content-releases/${idOf('cr', n)}.json`;
const recordOf = (bytes) => Buffer.from(JSON.stringify({ entries: {}, filler: 'x'.repeat(bytes) }));

test('the records of a website history count by the bytes that were read; one that fails is not kept', async () => {
  const body = recordOf(1000);
  const state = { records: createRecordCache(memoryOfRecord(2 * body.length)) };
  const answers = [{ status: 'missing' }];
  let reads = 0;
  const read = async () => {
    reads += 1;
    return answers.pop() ?? { status: 'ok', value: JSON.parse(body), body };
  };
  const ask = (n) => readRecord(state, contentKey(n), read);
  await assert.rejects(ask(0), { status: 404 });
  for (const n of [0, 1, 0, 1]) await ask(n);
  assert.equal(reads, 3, 'two fit');
  for (const n of [2, 1, 0]) await ask(n);
  assert.equal(reads, 5, 'the third pushed the first out');
});

test('review pages: each connection reads its own store, a failure is its own, and what was read is kept', async () => {
  const release = { sr: { code_release: idOf('cd', 0) }, cd: { component_assets: 'components.json' } };
  const reads = [];
  const connection = (id, answer) => ({ id, store: { get: async () => (reads.push(id), answer()) } });
  const failing = connection('a', () => Promise.reject(new Error('connection reset')));
  const working = connection('b', () => ({ status: 'ok', body: Buffer.from('{"components":{}}'), token: 't' }));
  const records = createReviewRecords();
  const [first, second] = await Promise.allSettled([failing, working].map((of) => records.descriptorOf(of, release)));
  assert.match(first.reason.message, /connection reset/);
  assert.deepEqual(second.value, { components: {} });
  assert.equal(await records.descriptorOf(working, release), second.value);
  await assert.rejects(records.descriptorOf(failing, release), /connection reset/);
  assert.deepEqual(reads, ['a', 'b', 'a']);
});

test('the parsed records of a publisher are bounded by bytes: a dropped one is read again', async () => {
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
  const smallGet = async (key) => {
    reads.push(key);
    return { status: 'ok', body: recordOf(100) };
  };
  const small = createRecordReader({ get: smallGet });
  reads.length = 0;
  for (let n = 0; n < 6000; n += 1) await small(contentKey(n % 3000));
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
