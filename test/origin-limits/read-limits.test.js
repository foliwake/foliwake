// What the origin holds and does within a small runtime's limits: readLimits in @foliwake/origin.
import '../isolate-ledger.js';
import { codeReleaseId } from '@foliwake/versioned-repository/foliwake-records';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { BoundedMap } from '@foliwake/origin/bounded-map';
import { createReadBroker } from '@foliwake/origin/read-broker';
import { WORKER_READ_LIMITS, createBoundedStore, startOrigin } from '@foliwake/origin/server';
import { createS3Store } from '@foliwake/versioned-repository/store/s3';
import { fakeS3 } from '../origin-streaming/fake-s3.mjs';
import { contentReleaseBytes } from './content-record.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const servers = [];
after(() => servers.forEach((server) => server.close()));

const liveRecord = { schema: 'code-release/1', files: { 'a.css': `sha256:${'c'.repeat(64)}` } };
const liveId = codeReleaseId(liveRecord);

function idOf(prefix, index) {
  return `${prefix}_${String(index).padStart(32, '0')}`;
}

function mediaKeyOf(index) {
  return `media/${String(index).padStart(64, '0')}.png`;
}

/**
 * A store of `length` committed releases: the newest is number 0; each lists one media key of its own.
 * `delays`: how long a read of a key prefix waits; `missing`: keys left out; `isHeld(key)`: the read waits
 * until `release()`. `underWay` and `busiest`: the reads of a key prefix under way now, and at most.
 */
function storeWithHistory(length, { parentOfLast = null, delays = {}, missing = [], isHeld = () => false } = {}) {
  const objects = new Map();
  const put = (key, value) => objects.set(key, Buffer.from(JSON.stringify(value)));
  put('refs/live.json', { site_release: idOf('sr', 0), generation: length });
  put(`code-releases/${liveId}.json`, liveRecord);
  objects.set(`code/${liveId}/a.css`, Buffer.from('css'));
  for (let index = 0; index < length; index++) {
    const parent = index + 1 < length ? idOf('sr', index + 1) : parentOfLast;
    const release = { content_release: idOf('cr', index), code_release: liveId, parent };
    put(`site-releases/${idOf('sr', index)}.json`, release);
    put(`content-releases/${idOf('cr', index)}.json`, { entries: { [`/page-${index}`]: { media: [mediaKeyOf(index)] } } });
    objects.set(mediaKeyOf(index), Buffer.from('image'));
  }
  const removed = new Map(missing.map((key) => [key, objects.get(key)]));
  for (const key of missing) objects.delete(key);
  const reads = [];
  const underWay = new Map();
  const busiest = new Map();
  let released = false;
  let releaseAll;
  const held = new Promise((resolve) => (releaseAll = resolve));
  const prefixOf = (key) => key.slice(0, key.indexOf('/') + 1);
  const count = (prefix, step) => {
    underWay.set(prefix, (underWay.get(prefix) ?? 0) + step);
    busiest.set(prefix, Math.max(busiest.get(prefix) ?? 0, underWay.get(prefix)));
  };
  const store = {
    async get(key) {
      reads.push(key);
      const prefix = prefixOf(key);
      count(prefix, 1);
      if (delays[prefix]) await new Promise((resolve) => setTimeout(resolve, delays[prefix]));
      if (!released && isHeld(key)) await held;
      count(prefix, -1);
      const body = objects.get(key);
      return body ? { status: 'ok', body, token: '"t"', contentType: null } : { status: 'missing' };
    },
  };
  const release = () => {
    released = true;
    releaseAll();
  };
  const restore = () => removed.forEach((body, key) => objects.set(key, body));
  return { store, reads, underWay, busiest, release, restore };
}

/** Waits until `isTrue()`, checking every millisecond, for at most two seconds. */
async function until(isTrue) {
  for (let waited = 0; !isTrue(); waited++) {
    if (waited > 2000) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

async function originOver(store, extra = {}) {
  const logged = [];
  const server = await startOrigin({ port: 0, log: (text) => logged.push(text), store, channel: 'live', ...extra });
  servers.push(server);
  return { port: server.address().port, logged };
}

function get(port, pathname) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: pathname }, (res) => {
      res.resume();
      res.on('end', () => resolve(res));
    }).on('error', reject);
  });
}

const limits = { ...WORKER_READ_LIMITS, maxHistoryReleases: 10 };
const countOf = (reads, prefix) => reads.filter((key) => key.startsWith(prefix)).length;

test('a bounded map counts bytes given for each entry', () => {
  const map = new BoundedMap(100, () => 1);
  map.set('a', 'value', 60);
  map.set('b', 'value', 30);
  assert.equal(map.has('a'), true);
  map.set('c', 'value', 30);
  assert.equal(map.has('a'), false, 'the oldest went first');
  assert.equal(map.has('b'), true);
  map.set('d', 'value', 101);
  assert.equal(map.has('d'), false, 'larger than the whole budget: not kept');
});

test('the record cache counts bytes: a small budget reads a large record again, a large budget does not', async () => {
  const big = { entries: { '/x': { media: [] }, filler: 'x'.repeat(1000) } };
  const body = Buffer.from(JSON.stringify(big));
  const reads = [];
  const record = { schema: 'code-release/1', files: {}, html_contract: 1, shell: 'shell.json' };
  const id = codeReleaseId(record);
  const release = { content_release: idOf('cr', 0), code_release: id, parent: null, html_contract: 1 };
  const objects = {
    'refs/live.json': { site_release: idOf('sr', 0), generation: 1 },
    [`site-releases/${idOf('sr', 0)}.json`]: release,
    [`content-releases/${idOf('cr', 0)}.json`]: big,
    [`code-releases/${id}.json`]: record,
  };
  const store = {
    async get(key) {
      reads.push(key);
      if (!objects[key]) return { status: 'missing' };
      return { status: 'ok', body: Buffer.from(JSON.stringify(objects[key])), token: '"t"', contentType: null };
    },
  };
  const contentKey = `content-releases/${idOf('cr', 0)}.json`;

  const roomy = await originOver(store, { readLimits: { ...limits, recordCacheBytes: 100 * body.length } });
  await get(roomy.port, '/absent');
  await get(roomy.port, '/absent');
  assert.equal(reads.filter((key) => key === contentKey).length, 1);

  reads.length = 0;
  const tight = await originOver(store, { readLimits: { ...limits, recordCacheBytes: body.length } });
  await get(tight.port, '/absent');
  await get(tight.port, '/absent');
  assert.equal(reads.filter((key) => key === contentKey).length, 2);
});

test('the current release answers without walking history', async () => {
  const { store, reads } = storeWithHistory(50);
  const { port } = await originOver(store, { readLimits: limits });
  const response = await get(port, `/${mediaKeyOf(0)}`);
  assert.equal(response.statusCode, 200);
  assert.equal(countOf(reads, 'site-releases/'), 1);
  assert.equal(countOf(reads, 'content-releases/'), 1);
});

// A Docker origin has no limits. Its first media request after a restart once walked the whole history,
// one record after another: 24 s for 150 releases at 70 ms a read, past the cache's 10 s first-byte timeout.
test('without limits too, the current release answers a restarted origin without walking history', async () => {
  const { store, reads } = storeWithHistory(50);
  const { port } = await originOver(store);
  const response = await get(port, `/${mediaKeyOf(0)}`);
  assert.equal(response.statusCode, 200);
  const currentRelease = [`site-releases/${idOf('sr', 0)}.json`, `content-releases/${idOf('cr', 0)}.json`];
  const liveCode = `code-releases/${liveId}.json`;
  assert.deepEqual(reads, ['refs/live.json', ...currentRelease, liveCode, mediaKeyOf(0)]);
});

test('without limits, a burst of cold requests reads each record once', async () => {
  const { store, reads } = storeWithHistory(50, { delays: { 'refs/': 5, 'site-releases/': 5 } });
  const { port } = await originOver(store);
  const answers = await Promise.all(Array.from({ length: 20 }, () => get(port, `/${mediaKeyOf(0)}`)));
  assert.deepEqual(new Set(answers.map((answer) => answer.statusCode)), new Set([200]));
  assert.equal(countOf(reads, 'site-releases/'), 1);
  assert.equal(countOf(reads, 'content-releases/'), 1);
  assert.equal(countOf(reads, 'code-releases/'), 1);
});

test('without limits, an older key walks the history once; a 404 after it reads the reference only', async () => {
  const { store, reads, busiest } = storeWithHistory(50);
  const { port } = await originOver(store);
  assert.equal((await get(port, `/${mediaKeyOf(40)}`)).statusCode, 200);
  assert.equal(countOf(reads, 'site-releases/'), 50);
  assert.equal(countOf(reads, 'content-releases/'), 50);
  assert.equal(busiest.get('site-releases/'), 1, 'the chain is followed one release at a time');
  reads.length = 0;
  assert.equal((await get(port, `/${mediaKeyOf(30)}`)).statusCode, 200);
  assert.equal((await get(port, `/media/${'f'.repeat(64)}.png`)).statusCode, 404);
  const recordReads = reads.filter((key) => !key.startsWith('media/'));
  assert.deepEqual(recordReads, ['refs/live.json'], 'the walk proved key 30; the 404 reads the reference only');
});

const currentContent = `content-releases/${idOf('cr', 0)}.json`;
// Tests that hold reads open release them in `finally`; the timeout is a last guard against a hang.
const HELD = { timeout: 10000 };
const isOlderContent = (key) => key.startsWith('content-releases/') && key !== currentContent;

test('without limits, a walk reads 8 content records beside the chain; a ninth waits for one', HELD, async () => {
  const { store, reads, underWay, busiest, release } = storeWithHistory(50, { isHeld: isOlderContent });
  const { port } = await originOver(store);
  const answer = get(port, `/${mediaKeyOf(40)}`);
  try {
    await until(() => underWay.get('content-releases/') === 8);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(busiest.get('content-releases/'), 8, 'none started while eight were under way');
    const chainRead = countOf(reads, 'site-releases/');
    assert.ok(chainRead >= 9 && chainRead < 50, `the chain is followed beside them, not first: ${chainRead} of 50`);
  } finally {
    release();
  }
  assert.equal((await answer).statusCode, 200);
  assert.equal(busiest.get('content-releases/'), 8);
});

test('without limits, a failed read in a walk waits for the reads under way, then answers 503', HELD, async () => {
  const missing = [`content-releases/${idOf('cr', 3)}.json`];
  // The missing record fails at once; the older ones stay under way until released.
  const isHeld = (key) => isOlderContent(key) && key !== missing[0];
  const { store, reads, underWay, release, restore } = storeWithHistory(50, { missing, isHeld });
  const { port } = await originOver(store);
  let answered = false;
  const answer = get(port, `/${mediaKeyOf(40)}`).then((response) => {
    answered = true;
    return response;
  });
  let readsWhenFailed;
  try {
    await until(() => reads.includes(missing[0]) && underWay.get('content-releases/') >= 2);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(answered, false, 'no answer while reads of the walk are under way');
    readsWhenFailed = countOf(reads, 'content-releases/');
  } finally {
    release();
  }
  assert.equal((await answer).statusCode, 503);
  assert.equal(countOf(reads, 'content-releases/'), readsWhenFailed, 'no read started after the failure');
  assert.equal(underWay.get('content-releases/'), 0, 'the walk waited for the reads under way');
  restore();
  assert.equal((await get(port, `/${mediaKeyOf(40)}`)).statusCode, 200, 'the next request walks again');
});

const olderKeys = [40, 41, 42, 43, 44].map((index) => `/${mediaKeyOf(index)}`);
const isRecordRead = (key) => !key.startsWith('refs/') && !key.startsWith('media/');

test('without limits, cold requests for older keys walk at once and read each record once', HELD, async () => {
  const { store, reads, underWay, release } = storeWithHistory(50, { isHeld: isOlderContent });
  const { port } = await originOver(store);
  const answers = olderKeys.map((pathname) => get(port, pathname));
  try {
    await until(() => underWay.get('content-releases/') >= 8);
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    release();
  }
  assert.deepEqual((await Promise.all(answers)).map((answer) => answer.statusCode), [200, 200, 200, 200, 200]);
  const readTwice = reads.filter((key, at) => isRecordRead(key) && reads.indexOf(key) !== at);
  assert.deepEqual(readTwice, [], 'walks under way together share each record read');
});

test('without limits, a failure shared by walks under way together is read once and retried once', HELD, async () => {
  const missing = [`content-releases/${idOf('cr', 3)}.json`];
  const isHeld = (key) => key === missing[0];
  // Slow site releases keep the first walk from proving the other keys before their requests arrive.
  const delays = { 'site-releases/': 5 };
  const { store, reads, release, restore } = storeWithHistory(50, { missing, isHeld, delays });
  const { port } = await originOver(store);
  const failing = olderKeys.map((pathname) => get(port, pathname));
  try {
    await until(() => reads.filter((key) => key === 'refs/live.json').length === 5 && reads.includes(missing[0]));
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    release();
  }
  assert.deepEqual((await Promise.all(failing)).map((answer) => answer.statusCode), [503, 503, 503, 503, 503]);
  assert.equal(reads.filter((key) => key === missing[0]).length, 1, 'one read, shared by the five walks');
  restore();
  reads.length = 0;
  const answers = await Promise.all(olderKeys.map((pathname) => get(port, pathname)));
  assert.deepEqual(answers.map((answer) => answer.statusCode), [200, 200, 200, 200, 200]);
  assert.equal(reads.filter((key) => key === missing[0]).length, 1, 'read again once');
});

test('without limits, a read that fails after the whole chain was followed still records nothing', async () => {
  const missing = [`content-releases/${idOf('cr', 49)}.json`];
  const { store, restore } = storeWithHistory(50, { missing });
  const { port } = await originOver(store);
  assert.equal((await get(port, `/${mediaKeyOf(49)}`)).statusCode, 503);
  restore();
  assert.equal((await get(port, `/${mediaKeyOf(49)}`)).statusCode, 200, 'the oldest release is walked again');
});

test('without limits, the code of the current release is proved from that release alone', async () => {
  const { store, reads } = storeWithHistory(50);
  const { port } = await originOver(store);
  assert.equal((await get(port, `/code/${liveId}/a.css`)).statusCode, 200);
  const expected = ['refs/live.json', `site-releases/${idOf('sr', 0)}.json`, currentContent];
  assert.deepEqual(reads, [...expected, `code-releases/${liveId}.json`, `code/${liveId}/a.css`]);
});

test('without limits, a burst of cold page requests reads each record and body once', async () => {
  const objects = JSON.parse(readFileSync(path.join(here, '../origin-golden/store.json'), 'utf8'));
  const reads = [];
  const store = {
    async get(key) {
      reads.push(key);
      await new Promise((resolve) => setTimeout(resolve, 5));
      const object = objects[key];
      if (!object) return { status: 'missing' };
      const body = Buffer.from(object.base64, 'base64');
      return { status: 'ok', body, token: `"${key}"`, contentType: object.contentType };
    },
  };
  const { port } = await originOver(store);
  const answers = await Promise.all(Array.from({ length: 20 }, () => get(port, '/open')));
  assert.deepEqual(new Set(answers.map((answer) => answer.statusCode)), new Set([200]));
  const readTwice = reads.filter((key, at) => !key.startsWith('refs/') && reads.indexOf(key) !== at);
  assert.deepEqual(readTwice, []);
  assert.ok(reads.some((key) => key.startsWith('blobs/')), reads.join());
});

test('without limits, an unreadable older release is a 503 that is proved again, never a 404', async () => {
  const missing = [`content-releases/${idOf('cr', 30)}.json`];
  const { store } = storeWithHistory(50, { missing });
  const { port, logged } = await originOver(store);
  assert.equal((await get(port, `/${mediaKeyOf(0)}`)).statusCode, 200);
  assert.equal((await get(port, `/${mediaKeyOf(40)}`)).statusCode, 503);
  assert.equal((await get(port, `/media/${'f'.repeat(64)}.png`)).statusCode, 503, 'the failed walk recorded nothing');
  assert.ok(logged.some((line) => line.includes(missing[0])));
});

test('without limits, a release outside the committed chain proves nothing', async () => {
  const { store } = storeWithHistory(5);
  // Prepared over the current release, but never committed: the reference still names release 0.
  const prepared = { content_release: idOf('cr', 99), code_release: liveId, parent: idOf('sr', 0) };
  const objects = new Map([
    [`site-releases/${idOf('sr', 99)}.json`, prepared],
    [`content-releases/${idOf('cr', 99)}.json`, { entries: { '/prepared': { media: [mediaKeyOf(99)] } } }],
    [mediaKeyOf(99), 'image'],
  ]);
  const withPrepared = {
    async get(key) {
      const value = objects.get(key);
      if (value === undefined) return store.get(key);
      const body = Buffer.from(typeof value === 'string' ? value : JSON.stringify(value));
      return { status: 'ok', body, token: '"t"', contentType: null };
    },
  };
  const { port } = await originOver(withPrepared);
  const answer = await get(port, `/${mediaKeyOf(99)}`);
  assert.equal(answer.statusCode, 404);
  assert.equal(answer.headers['cache-control'], 'no-store');
  assert.equal((await get(port, `/${mediaKeyOf(4)}`)).statusCode, 200);
});

test('beyond the bound a walk answers 503, never 404, and the next request goes on below it', async () => {
  const { store, reads } = storeWithHistory(50);
  const { port, logged } = await originOver(store, { readLimits: limits });
  const first = await get(port, `/${mediaKeyOf(15)}`);
  assert.equal(first.statusCode, 503);
  assert.equal(first.headers['cache-control'], 'no-store');
  assert.ok(logged.some((line) => line.includes('read 10 releases, its limit, before its end')), logged.join());
  assert.ok(logged.some((line) => line.includes('unproved, so not 404')));
  assert.equal(countOf(reads, 'content-releases/'), 10);
  reads.length = 0;
  assert.equal((await get(port, `/${mediaKeyOf(15)}`)).statusCode, 200, 'the next request goes on below');
  assert.equal(countOf(reads, 'site-releases/'), 6, 'releases 10 to 15: none of those learned before');
  assert.equal(countOf(reads, 'content-releases/'), 6);
  reads.length = 0;
  assert.equal((await get(port, `/${mediaKeyOf(9)}`)).statusCode, 200, 'within the bound');
  assert.equal(countOf(reads, 'content-releases/'), 0, 'learned by the first request');
});

test('a request for nothing: 503 in bounded batches until every release is checked, then a 404 kept', async () => {
  const { store, reads } = storeWithHistory(50);
  const { port } = await originOver(store, { readLimits: limits });
  const nothing = `/media/${'f'.repeat(64)}.png`;
  for (let batch = 0; batch < 4; batch++) {
    reads.length = 0;
    const answer = await get(port, nothing);
    assert.equal(answer.statusCode, 503, `batch ${batch}`);
    assert.equal(countOf(reads, 'content-releases/'), 10, `batch ${batch} reads its bound`);
  }
  reads.length = 0;
  const absent = await get(port, nothing);
  assert.equal(absent.statusCode, 404, 'every release of the chain was checked');
  assert.equal(absent.headers['cache-control'], 'no-store');
  assert.equal(countOf(reads, 'content-releases/'), 10);
  reads.length = 0;
  assert.equal((await get(port, nothing)).statusCode, 404);
  assert.equal(countOf(reads, 'content-releases/'), 0, 'kept as read, within the record budget');
  assert.ok(reads.length <= 3, reads.join());
});

test('a history within the bound answers a key never published 404 on the first request', async () => {
  const { store } = storeWithHistory(10);
  const { port } = await originOver(store, { readLimits: limits });
  assert.equal((await get(port, `/media/${'f'.repeat(64)}.png`)).statusCode, 404);
});

test('with limits, an unreadable older release is a 503, never a 404, and is proved once readable', async () => {
  const missing = [`site-releases/${idOf('sr', 4)}.json`];
  const { store, restore } = storeWithHistory(8, { missing });
  const { port, logged } = await originOver(store, { readLimits: limits });
  assert.equal((await get(port, `/${mediaKeyOf(6)}`)).statusCode, 503);
  assert.equal((await get(port, `/media/${'f'.repeat(64)}.png`)).statusCode, 503, 'no absence past an unread release');
  assert.ok(logged.some((line) => line.includes(missing[0])));
  restore();
  assert.equal((await get(port, `/${mediaKeyOf(6)}`)).statusCode, 200);
  assert.equal((await get(port, `/media/${'f'.repeat(64)}.png`)).statusCode, 404);
});

test('with the Worker limits, a key only release 120 of 150 lists is served, never 404', async () => {
  const { store } = storeWithHistory(150);
  const { port } = await originOver(store, { readLimits: { ...WORKER_READ_LIMITS } });
  const statuses = [];
  for (let attempt = 0; attempt < 3 && statuses.at(-1) !== 200; attempt++) {
    statuses.push((await get(port, `/${mediaKeyOf(120)}`)).statusCode);
  }
  assert.deepEqual(statuses, [503, 200], 'the first request reads its 100 releases, the next goes on to 120');
});

test('a code file reads no content release at all', async () => {
  const { store, reads } = storeWithHistory(5);
  const assetStreams = { head: async () => ({ status: 'ok', size: 1, contentType: null }), open: async () => ({ status: 'missing' }) };
  const { port } = await originOver(store, { readLimits: limits, assetStreams });
  const answer = await new Promise((resolve, reject) => {
    const options = { host: '127.0.0.1', port, path: `/code/${liveId}/a.css`, method: 'HEAD' };
    http.request(options, resolve).on('error', reject).end();
  });
  assert.equal(answer.statusCode, 200);
  assert.equal(answer.headers.etag, `"${'c'.repeat(64)}"`);
  assert.equal(countOf(reads, 'content-releases/'), 0);
});

/** Newest is number 0. Every release has a code release of its own, listing `filesPerRelease` files. */
function storeWithCodeHistory(length, filesPerRelease) {
  const objects = new Map();
  const put = (key, value) => objects.set(key, Buffer.from(JSON.stringify(value)));
  const filesOf = (index) => {
    const names = Array.from({ length: filesPerRelease }, (_, file) => [`r${index}/file-${file}.css`, `sha256:${'c'.repeat(64)}`]);
    return Object.fromEntries(names);
  };
  put('refs/live.json', { site_release: idOf('sr', 0), generation: length });
  const ids = [];
  for (let index = 0; index < length; index++) {
    const parent = index + 1 < length ? idOf('sr', index + 1) : null;
    const record = { schema: 'code-release/1', files: filesOf(index) };
    const id = codeReleaseId(record);
    ids.push(id);
    const release = { content_release: idOf('cr', index), code_release: id, parent };
    put(`site-releases/${idOf('sr', index)}.json`, release);
    put(`code-releases/${id}.json`, record);
  }
  const reads = [];
  const store = {
    async get(key) {
      reads.push(key);
      const body = objects.get(key);
      return body ? { status: 'ok', body, token: '"t"', contentType: null } : { status: 'missing' };
    },
  };
  const codeUrl = (index, file = 0) => `/code/${ids[index]}/r${index}/file-${file}.css`;
  return { store, reads, objects, put, ids, codeUrl };
}

const HEAD_ONLY_STREAMS = { head: async () => ({ status: 'ok', size: 1, contentType: null }), open: async () => ({ status: 'missing' }) };

function head(port, pathname) {
  return new Promise((resolve, reject) => {
    http.request({ host: '127.0.0.1', port, path: pathname, method: 'HEAD' }, resolve).on('error', reject).end();
  });
}

test('an older code file reads the releases down to its own and only its own code release', async () => {
  const { store, reads, ids, codeUrl } = storeWithCodeHistory(50, 10);
  const { port } = await originOver(store, { readLimits: limits, assetStreams: HEAD_ONLY_STREAMS });
  assert.equal((await head(port, codeUrl(5))).statusCode, 200);
  assert.deepEqual(reads.filter((key) => key.startsWith('code-releases/')), [`code-releases/${ids[5]}.json`]);
  assert.equal(countOf(reads, 'site-releases/'), 6, 'stopped when it was proved');
  assert.equal(countOf(reads, 'content-releases/'), 0);
});

test('proving one older code release does not keep older ones from being proved', async () => {
  const { store, codeUrl } = storeWithCodeHistory(50, 10);
  const { port } = await originOver(store, { readLimits: limits, assetStreams: HEAD_ONLY_STREAMS });
  assert.equal((await head(port, codeUrl(2))).statusCode, 200);
  assert.equal((await head(port, codeUrl(7))).statusCode, 200);
  assert.equal((await head(port, codeUrl(2))).statusCode, 200);
});

test('a code release in the history without the file, and one outside it, are 404, and a walk is not repeated', async () => {
  const { store, reads, ids } = storeWithCodeHistory(5, 2);
  const { port } = await originOver(store, { readLimits: limits, assetStreams: HEAD_ONLY_STREAMS });
  assert.equal((await head(port, `/code/${ids[3]}/nothing.css`)).statusCode, 404);
  const outside = `/code/${idOf('cd', 99)}/r99/file-0.css`;
  assert.equal((await head(port, outside)).statusCode, 404);
  reads.length = 0;
  assert.equal((await head(port, outside)).statusCode, 404);
  assert.equal(countOf(reads, 'site-releases/'), 0);
  assert.equal(countOf(reads, 'code-releases/'), 0);
});

test('a negative answer is not kept: a code release published later is served at once', async () => {
  const { store, put } = storeWithCodeHistory(3, 2);
  const { port } = await originOver(store, { readLimits: limits, assetStreams: HEAD_ONLY_STREAMS });
  const record = { schema: 'code-release/1', files: { 'new.css': `sha256:${'c'.repeat(64)}` } };
  const id = codeReleaseId(record);
  const newUrl = `/code/${id}/new.css`;
  assert.equal((await head(port, newUrl)).statusCode, 404);
  put(`code-releases/${id}.json`, record);
  const next = { content_release: idOf('cr', 77), code_release: id, parent: idOf('sr', 0) };
  put(`site-releases/${idOf('sr', 77)}.json`, next);
  put('refs/live.json', { site_release: idOf('sr', 77), generation: 4 });
  assert.equal((await head(port, newUrl)).statusCode, 200);
});

test('walking code history keeps file names to the budget: nothing over it outlives the request', async () => {
  // The budget holds 2 proofs, and each code release lists 3 files.
  const { store, reads, codeUrl } = storeWithCodeHistory(4, 3);
  const readLimits = { ...limits, evidenceBytes: 360 };
  const { port, logged } = await originOver(store, { readLimits, assetStreams: HEAD_ONLY_STREAMS });
  assert.equal((await head(port, codeUrl(3))).statusCode, 200, 'the proof answers this request');
  assert.ok(logged.some((line) => line.includes('over its budget')), 'dropped by this request, not the next');
  assert.equal(countOf(reads, 'code-releases/'), 1);
  assert.equal((await head(port, codeUrl(3))).statusCode, 200, 'and it can be proved again');
});

test('a code release beyond the bound answers 503, never 404, then is served', async () => {
  const { store, codeUrl } = storeWithCodeHistory(25, 1);
  const { port, logged } = await originOver(store, { readLimits: limits, assetStreams: HEAD_ONLY_STREAMS });
  assert.equal((await head(port, codeUrl(14))).statusCode, 503);
  assert.ok(logged.some((line) => line.includes('its limit, before its end')));
  assert.equal((await head(port, codeUrl(14))).statusCode, 200);
  const outside = `/code/${idOf('cd', 99)}/r99/file-0.css`;
  assert.equal((await head(port, outside)).statusCode, 503, 'releases 15 to 24 are not checked yet');
  assert.equal((await head(port, outside)).statusCode, 404, 'now the whole chain is');
});

test('with a hundred large code releases, an older file costs one code release', async () => {
  const { store, reads, codeUrl } = storeWithCodeHistory(100, 200);
  const readLimits = { ...WORKER_READ_LIMITS };
  const { port, logged } = await originOver(store, { readLimits, assetStreams: HEAD_ONLY_STREAMS });
  assert.equal((await head(port, codeUrl(99))).statusCode, 200);
  assert.equal(countOf(reads, 'code-releases/'), 1);
  assert.equal(countOf(reads, 'site-releases/'), 100);
  assert.equal(logged.length, 0);
});

test('an older media key stops the walk at its own release', async () => {
  const { store, reads } = storeWithHistory(50);
  const { port } = await originOver(store, { readLimits: limits });
  assert.equal((await get(port, `/${mediaKeyOf(3)}`)).statusCode, 200);
  assert.equal(countOf(reads, 'content-releases/'), 4);
  assert.equal(countOf(reads, 'site-releases/'), 4);
  assert.equal((await get(port, `/${mediaKeyOf(6)}`)).statusCode, 200, 'a stopped walk does not hide what is older');
});

test('a history that loops is a 503, with or without limits, never a hang', async () => {
  for (const extra of [{ readLimits: limits }, {}]) {
    const { store } = storeWithHistory(3, { parentOfLast: idOf('sr', 1) });
    const { port, logged } = await originOver(store, extra);
    const response = await get(port, `/media/${'f'.repeat(64)}.png`);
    assert.equal(response.statusCode, 503);
    assert.ok(logged.some((line) => line.includes('has a cycle')));
  }
});

test('a burst of misses reads a record once, with limits', async () => {
  const { store, reads } = storeWithHistory(1);
  const { port } = await originOver(store, { readLimits: limits });
  await Promise.all(Array.from({ length: 20 }, () => get(port, `/${mediaKeyOf(0)}`)));
  const contentKey = `content-releases/${idOf('cr', 0)}.json`;
  assert.equal(reads.filter((key) => key === contentKey).length, 1);
});

test('evidence over its budget is dropped, but no release goes unchecked: no false 404', async () => {
  const { store } = storeWithHistory(4);
  const readLimits = { ...limits, evidenceBytes: 180 };
  const { port, logged } = await originOver(store, { readLimits });
  for (const index of [0, 1, 2, 3, 2]) {
    assert.equal((await get(port, `/${mediaKeyOf(index)}`)).statusCode, 200, `release ${index}`);
  }
  assert.ok(logged.some((line) => line.includes('over its budget')));
  assert.equal((await get(port, `/media/${'f'.repeat(64)}.png`)).statusCode, 404, 'checked to the end, kept or not');
  assert.equal((await get(port, `/${mediaKeyOf(0)}`)).statusCode, 200);
});

test('over its budget, a walk keeps nothing as known: a later walk checks the releases again', async () => {
  const { store, reads } = storeWithHistory(4);
  // No record is kept either, so every release a walk checks is a read.
  const readLimits = { ...limits, evidenceBytes: 180, recordCacheBytes: 1 };
  const { port } = await originOver(store, { readLimits });
  const nothing = `/media/${'f'.repeat(64)}.png`;
  assert.equal((await get(port, nothing)).statusCode, 404);
  reads.length = 0;
  assert.equal((await get(port, nothing)).statusCode, 404);
  assert.equal(countOf(reads, 'content-releases/'), 4, reads.join());
});

test('evidence dropped between two releases of a walk: the walk records nothing as known', async () => {
  // Held: the second site release, so that the drop falls between the walk's two visits.
  const heldKey = `site-releases/${idOf('sr', 1)}.json`;
  const { store, underWay, release } = storeWithHistory(2, { isHeld: (key) => key === heldKey });
  // Within budget: the first release of a walk (3 keys). Over it: that and a code proof beside it (5 keys).
  const readLimits = { ...limits, evidenceBytes: 4 * 180 };
  const { port, logged } = await originOver(store, { readLimits, assetStreams: HEAD_ONLY_STREAMS });
  const nothing = get(port, `/media/${'f'.repeat(64)}.png`);
  try {
    await until(() => underWay.get('site-releases/') === 1);
    assert.equal((await head(port, `/code/${liveId}/a.css`)).statusCode, 200);
    assert.ok(logged.some((line) => line.includes('over its budget')), 'the code request dropped the evidence');
  } finally {
    release();
  }
  assert.equal((await nothing).statusCode, 404, 'both releases were read by the walk itself');
  assert.equal((await head(port, `/${mediaKeyOf(0)}`)).statusCode, 200, 'its first release is not known unkept');
});

test('a walk that passed kept evidence dropped under it answers 503, then the next walk decides', async () => {
  const heldKey = `site-releases/${idOf('sr', 1)}.json`;
  let isHolding = false;
  const { store, underWay, release } = storeWithHistory(2, { isHeld: (key) => isHolding && key === heldKey });
  // One release per walk; the budget holds one learned release (3 keys) but not a code proof beside it (5).
  const readLimits = { ...limits, maxHistoryReleases: 1, evidenceBytes: 4 * 180 };
  const { port } = await originOver(store, { readLimits, assetStreams: HEAD_ONLY_STREAMS });
  const nothing = `/media/${'f'.repeat(64)}.png`;
  assert.equal((await get(port, nothing)).statusCode, 503, 'release 0 read and kept, the bound reached');
  isHolding = true;
  const second = get(port, nothing);
  try {
    await until(() => underWay.get('site-releases/') === 1);
    assert.equal((await head(port, `/code/${liveId}/a.css`)).statusCode, 200, 'and it drops the evidence');
  } finally {
    release();
  }
  const answer = await second;
  assert.equal(answer.statusCode, 503, 'it passed release 0 by evidence that is gone');
  assert.equal(answer.headers['cache-control'], 'no-store');
  assert.equal(answer.headers['retry-after'], '30');
  assert.equal((await get(port, nothing)).statusCode, 404, 'release 0 read again, release 1 kept: all checked');
});

test('evidence lost to the budget between batches: each request still goes on below the last, never 404', async () => {
  const { store, reads } = storeWithHistory(30);
  // A release costs 3 evidence keys (its media key, its id and its parent): about 15 releases fit.
  const readLimits = { ...limits, evidenceBytes: 15 * 3 * 180 };
  const { port, logged } = await originOver(store, { readLimits });
  for (const expected of [503, 503, 200, 200]) {
    reads.length = 0;
    assert.equal((await get(port, `/${mediaKeyOf(25)}`)).statusCode, expected);
    assert.ok(countOf(reads, 'site-releases/') <= 10, 'a bounded batch');
  }
  assert.ok(logged.some((line) => line.includes('over its budget')));
  const nothing = `/media/${'f'.repeat(64)}.png`;
  const answers = [];
  for (let attempt = 0; attempt < 3; attempt++) answers.push((await get(port, nothing)).statusCode);
  assert.deepEqual(answers, [503, 503, 404], 'an absence is proved by the whole chain only');
  assert.equal((await get(port, `/${mediaKeyOf(5)}`)).statusCode, 200, 'within the first batch');
});

test('a bounded store refuses an object over the limit before reading any of it', async () => {
  const fake = fakeS3({ objects: { large: { size: 1024 * 1024 }, small: { size: 1024 } } });
  const s3 = createS3Store({ endpoint: 'http://s3.test', bucket: 'test', region: 'auto', accessKeyId: 'k', secretAccessKey: 's', fetch: fake.fetchImpl });
  const store = createBoundedStore(s3, 64 * 1024);
  await assert.rejects(store.get('large'), /large is 1048576 bytes, over the 65536 this runtime reads whole/);
  assert.equal(fake.counters.bytesGenerated, 0);
  assert.equal(fake.counters.cancelled, 1);
  const small = await store.get('small');
  assert.equal(small.body.length, 1024);
  assert.equal(small.token, '"token"');
  assert.deepEqual(await store.get('absent'), { status: 'missing' });
});

test('the broker refuses a record over the limit, and keeps a read to one per record', async () => {
  const objects = {
    'refs/live.json': { bytes: Buffer.from(JSON.stringify({ site_release: idOf('sr', 0) })) },
    [`site-releases/${idOf('sr', 0)}.json`]: {
      bytes: Buffer.from(JSON.stringify({ content_release: idOf('cr', 0), code_release: liveId })),
    },
    [`content-releases/${idOf('cr', 0)}.json`]: { size: 1024 * 1024 },
  };
  const fake = fakeS3({ objects });
  const s3 = createS3Store({ endpoint: 'http://s3.test', bucket: 'test', region: 'auto', accessKeyId: 'k', secretAccessKey: 's', fetch: fake.fetchImpl });
  const broker = createReadBroker({ store: s3, site: 'x', verifyToken: async () => false, limits: { ...limits, maxObjectBytes: 64 * 1024 } });
  await assert.rejects(broker.readStream(`blobs/sha256/${'a'.repeat(64)}`, { path: '/x', token: null }), /over the 65536/);
  assert.equal(fake.counters.bytesGenerated, 0);
});

test('the Worker limits add up: all caches and one read fit an isolate', () => {
  const MEBIBYTE = 1024 * 1024;
  const { recordCacheBytes, bodyCacheBytes, indexCacheBytes, evidenceBytes, maxObjectBytes } = WORKER_READ_LIMITS;
  const caches = recordCacheBytes + bodyCacheBytes + indexCacheBytes + evidenceBytes;
  const measuredPeakOfOneRead = maxObjectBytes * 4.4;
  assert.ok(caches + measuredPeakOfOneRead < 128 * MEBIBYTE);
  assert.ok(maxObjectBytes * 1.75 < recordCacheBytes, 'a record at the limit fits the cache');
});

function runProbe(script, ...args) {
  const output = execFileSync(process.execPath, ['--expose-gc', path.join(here, script), ...args], { encoding: 'utf8', maxBuffer: 1024 * 1024 });
  return JSON.parse(output);
}

test('a 200,000-page record: measured, and refused with a clear failure in place of running out of memory', () => {
  const record = runProbe('record-memory-probe.mjs', '200000');
  const unlimited = runProbe('oversized-probe.mjs', 'unlimited', '200000');
  const limited = runProbe('oversized-probe.mjs', 'limited', '200000');
  console.log('200,000 entries', JSON.stringify({ record, unlimited, limited }));
  assert.ok(record.peakMegabytes > 128, 'it would not fit a Worker isolate');
  assert.equal(unlimited.status, 404, unlimited.logged.join());
  assert.ok(unlimited.peakGrowthMegabytes > 128, `unlimited: ${unlimited.peakGrowthMegabytes} MiB`);
  assert.equal(limited.status, 503);
  assert.ok(limited.peakGrowthMegabytes < 16, `limited: ${limited.peakGrowthMegabytes} MiB`);
  assert.ok(limited.logged.some((line) => /is \d+ bytes, over the 12582912 this runtime reads whole/.test(line)), limited.logged.join());
});

test('the largest record within the limit is read, within its measured peak', () => {
  const bytesPerEntry = contentReleaseBytes(10000).length / 10000;
  const entries = Math.floor((WORKER_READ_LIMITS.maxObjectBytes * 0.99) / bytesPerEntry);
  const atLimit = runProbe('oversized-probe.mjs', 'limited', String(entries));
  const record = runProbe('record-memory-probe.mjs', String(entries));
  console.log('at the limit', JSON.stringify({ entries, atLimit, record }));
  assert.equal(atLimit.status, 404, atLimit.logged.join());
  assert.ok(record.peakMegabytes < 64, `${record.peakMegabytes} MiB`);
});
