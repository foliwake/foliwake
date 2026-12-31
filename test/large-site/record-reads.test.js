// Release records on their way into memory: callers who ask for the same record at the same time get one read and one
// parsed result, a failure is not kept, and a step that must see the store itself reads it itself.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, test } from 'node:test';

import { readHeads } from '../../dist/core/authors/heads.js';
import { readRecord } from '../../dist/history/origin-records.js';
import { readChannel } from '../../dist/integration/release.js';
import { startIntegrationServer } from '../../dist/integration/server.js';
import { readChannelRef, readChannelRelease } from '../../dist/operations/preview-changes.js';
import { requireShell } from '../../dist/operations/shell-chrome.js';
import { verifyCodeArtifact } from '../../dist/publish/code.js';
import { codeReleaseId, createRecordReader } from '../../dist/publish/records.js';
import { KeptValues } from '../../dist/shared/kept-values.js';
import { createSharedReader, createSharedRecordReader } from '../../dist/shared/record-reads.js';
import { openStore } from '../../dist/store/index.js';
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

/** A store in memory whose reads take a moment, and the keys it was asked for. */
async function slowStore(objects) {
  const memory = createMemoryStore();
  for (const [key, bytes] of Object.entries(objects)) await memory.putCreateOnly(key, bytes, 'application/json');
  const requests = [];
  const get = async (key) => {
    requests.push(key);
    await pause(5);
    return memory.get(key);
  };
  return { store: { get }, requests };
}

const LIVE = 'refs/live.json';
const SITE_RELEASE = `site-releases/${idOf('sr', 0)}.json`;

/** What a live release needs to be read: its reference and its records, with code of two files. */
function liveObjects() {
  const files = { 'shell.json': jsonOf({ html_contract: 1 }), 'components.json': jsonOf({ htmlContract: 1 }) };
  const digests = Object.fromEntries(Object.entries(files).map(([file, bytes]) => [file, digestBytes(bytes)]));
  const names = { shell: 'shell.json', component_assets: 'components.json' };
  const record = { schema: 'code-release/1', html_contract: 1, ...names, files: digests };
  const code = codeReleaseId(record);
  const objects = {
    [LIVE]: jsonOf({ site_release: idOf('sr', 0), generation: 1 }),
    [SITE_RELEASE]: jsonOf({ content_release: idOf('cr', 0), code_release: code, parent: null }),
    [contentKey(0)]: recordOf(1000),
    [`code-releases/${code}.json`]: jsonOf(record),
  };
  for (const [file, bytes] of Object.entries(files)) objects[`code/${code}/${file}`] = bytes;
  return { objects, code };
}

const countOf = (requests, key) => requests.filter((asked) => asked === key).length;

test('the integration and the comparison of releases: a hundred callers read and parse a release once', async () => {
  const { store, requests } = await slowStore(liveObjects().objects);
  const channels = await many(100, () => readChannel(store, 'live'));
  assert.equal(new Set(channels.map(({ cr }) => cr)).size, 1);
  assert.equal(countOf(requests, contentKey(0)), 1);
  assert.equal(countOf(requests, LIVE), 100, 'a reference is read for each caller');
  const releases = await many(100, () => readChannelRelease(store, 'live', idOf('sr', 0)));
  assert.equal(new Set(releases.map(({ cr }) => cr)).size, 1);
  assert.equal(countOf(requests, contentKey(0)), 2, 'nothing is kept after the read');
});

test('the shell of the dashboard and the check of code for authors read a code release once', async () => {
  const { objects, code } = liveObjects();
  const { store, requests } = await slowStore(objects);
  const record = `code-releases/${code}.json`;
  const shells = await many(100, () => requireShell(store, code));
  assert.equal(new Set(shells.map(({ shell }) => shell.value)).size, 1);
  assert.equal(countOf(requests, record), 1);
  await many(100, () => verifyCodeArtifact(store, code));
  assert.equal(countOf(requests, record), 2);
  await Promise.all([requireShell(store, code), verifyCodeArtifact(store, code, { reuse: false })]);
  assert.equal(countOf(requests, record), 4, 'code that goes live is read from the store itself');
});

test('two handles of one store share a read; two stores do not', async () => {
  const { config } = await openStage({ pages: 6, inFolder: true });
  const { site_release: id } = await readChannelRef(openStore(config.store), 'live');
  const releases = await many(20, () => readChannelRelease(openStore(config.store), 'live', id));
  assert.equal(new Set(releases.map(({ cr }) => cr)).size, 1);
  const stores = [await slowStore(liveObjects().objects), await slowStore(liveObjects().objects)];
  const [first, second] = await Promise.all(stores.map(({ store }) => readChannel(store, 'live')));
  assert.notEqual(first.cr, second.cr);
});

test('a shared read that fails fails for all who wait, and the next caller reads again', async () => {
  let reads = 0;
  const get = async () => {
    reads += 1;
    await pause(5);
    if (reads === 1) throw new Error('connection reset');
    return reads === 2 ? { status: 'missing' } : { status: 'ok', body: jsonOf({ entries: {} }), token: 't' };
  };
  const store = { get };
  const ask = () => Promise.allSettled([1, 2, 3].map(() => createSharedRecordReader(store)(contentKey(0))));
  assert.ok((await ask()).every(({ reason }) => /connection reset/.test(reason.message)));
  assert.ok((await ask()).every(({ reason }) => /missing from the store/.test(reason.message)));
  assert.equal(new Set((await ask()).map(({ value }) => value)).size, 1);
  assert.equal(reads, 3);
});

test('a shared reader answers as the raw reader does: JSON that is none, and any other object', async () => {
  const { store } = await slowStore({ [contentKey(0)]: Buffer.from('{'), 'blobs/a': Buffer.from('a') });
  const reader = createSharedReader(store);
  const broken = await reader.readContentReleaseRecord('live', idOf('cr', 0));
  assert.equal(broken.status, 'invalid-json');
  await assert.rejects(createSharedRecordReader(store)(contentKey(0)), SyntaxError);
  assert.equal((await reader.readObjectRaw('blobs/a')).body.toString(), 'a');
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
  const { store, requests } = await slowStore({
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
  assert.equal(requests.length, 3);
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
