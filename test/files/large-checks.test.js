// The whole check of a stored large indexed file (src/files/upload/large-checks.ts): an upload starts it, it runs apart
// from every request, and its only lasting result is the receipt. A question never starts one; the process that ran a
// check tells for a while why it ended without a receipt, another process claims nothing; a check that ends without a
// verdict says nothing about the file; small files are checked meanwhile; one large check runs at a time.
import assert from 'node:assert/strict';
import { after, beforeEach, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { createMemoryStore } from '@foliwake/versioned-repository/store';

import { memorySource } from '../../dist/files/byte-source.js';
import { checkWhole } from '../../dist/files/check-format.js';
import { CheckPool } from '../../dist/files/check-pool/pool.js';
import { checkIndexedFile } from '../../dist/files/indexed.js';
import { fileKindById } from '../../dist/files/kinds.js';
import { INDEXED_UNPACKED_MAX, largeCheckDeadlineMs, unpackedMaxOf } from '../../dist/files/limits.js';
import { declaredBlobOf } from '../../dist/files/pointed.js';
import { LargeChecks } from '../../dist/files/upload/large-checks.js';
import { writeReceipt } from '../../dist/files/upload/receipts.js';
import { resolveDataSettings } from '../../dist/sites/file-settings.js';
import { createTestBucket, s3Environment } from '../store/helpers.js';
import { FWIX_TYPE, INDEXED_DATA, indexedFile, indexedFileOfSize, withBrokenTail } from './indexed-helpers.js';
import * as large from './large-helpers.js';
import { MiB, batch, request, sha256Of, startUploadApi } from './upload-helpers.js';

const { LARGE_OVER, asked, completed, downloaded, keyOf, receiptOf } = large;
const FAKE = new URL('./check-thread-fake.mjs', import.meta.url);
const kind = fileKindById('indexed');
const blobOf = (bytes) => declaredBlobOf(large.pointerOf(bytes), kind, kind.formats[0]);
const statusOf = async (store, key) => (await store.head(key)).status;

/** Polls as a client does, until the answer is none of a check that runs. */
async function settled(t, bytes) {
  for (let i = 0; i < 400; i += 1) {
    const answer = await asked(t, bytes);
    if (answer.status !== 'verifying') return answer;
    await sleep(25);
  }
  throw new Error('the check did not end in time');
}

/** A pool whose checks wait for `open()`, then run on `inner`; `asked` counts them. */
function gatedPool(inner = new CheckPool({ threads: 1 })) {
  let open;
  const gate = new Promise((resolve) => (open = resolve));
  const pool = {
    asked: 0,
    open,
    check(each) {
      pool.asked += 1;
      return gate.then(() => inner.check(each));
    },
    close: () => inner.close(),
  };
  return pool;
}

/** `inner`, and how many checks it was asked for. */
function countedPool(inner) {
  const pool = {
    asked: 0,
    check(each) {
      pool.asked += 1;
      return inner.check(each);
    },
    close: () => inner.close(),
  };
  return pool;
}

/** A pool of fake threads that do `behaviour` with every file. */
function fakePool(behaviour, options = {}) {
  const inner = new CheckPool({ script: FAKE, threads: 1, ...options });
  return { check: (each) => inner.check({ ...each, label: behaviour }), close: () => inner.close() };
}

describe('the check of a stored large file', { timeout: 240_000 }, () => {
  let store;
  let good;
  const open = [];
  /** A server process: a listener with checks of its own, over the same store. */
  async function server(options = {}) {
    const largeChecks = new LargeChecks(options);
    const t = await startUploadApi({ partBytes: 256 * large.KiB, largeOver: LARGE_OVER, largeChecks });
    t.use(store, INDEXED_DATA);
    open.push(() => largeChecks.close().then(() => t.close()));
    return t;
  }
  beforeEach(async () => {
    for (const close of open.splice(0)) await close();
    store = createMemoryStore();
    good ??= await large.largeFile();
  });
  after(async () => {
    for (const close of open.splice(0)) await close();
  });
  const wholeReads = (bytes) => store.log.filter(([op, key]) => op === 'getStream' && key === keyOf(bytes)).length;
  const stored = (bytes) => store.putCreateOnly(keyOf(bytes), bytes, FWIX_TYPE);
  const upload = async (t, bytes) => (await completed(t, await large.sendParts(t, bytes))).body;

  test('an upload: verifying, not accepted while it runs, then present by its receipt', async () => {
    const pool = gatedPool();
    const t = await server({ pool });
    assert.deepEqual(await upload(t, good), { status: 'verifying', retryAfter: 5, created: true });
    assert.deepEqual(await asked(t, good), { sha256: sha256Of(good), status: 'verifying', retryAfter: 5 });
    assert.deepEqual(await downloaded(t, good), { status: 409, code: 'FILE_NOT_VERIFIED' });
    assert.equal(await statusOf(store, receiptOf(good)), 'missing');
    pool.open(); // nobody waits for it: the request that started it was answered long ago
    assert.deepEqual(await settled(t, good), { sha256: sha256Of(good), status: 'present' });
    assert.equal(await statusOf(store, receiptOf(good)), 'ok');
    assert.equal(sha256Of((await downloaded(t, good)).bytes), sha256Of(good));
    assert.equal(pool.asked, 1);
  });

  test('a question starts no check: a status batch, a completion asked again', async () => {
    const t = await server({ pool: { check: () => assert.fail('a check was started'), close: async () => {} } });
    const href = await large.sendParts(t, good);
    await stored(good);
    assert.deepEqual(await asked(t, good), { sha256: sha256Of(good), status: 'unverified' });
    const record = JSON.parse((await store.get(`uploads/${href.split('/').pop()}.json`)).body);
    const { token } = await store.get(`uploads/${record.id}.json`);
    const complete = Buffer.from(`${JSON.stringify({ ...record, state: 'complete' })}\n`);
    await store.putIfMatch(`uploads/${record.id}.json`, complete, token);
    assert.deepEqual((await completed(t, href)).body, { status: 'unverified', created: false });
  });

  /** Counts the reads of an object that are not of one byte: those of a check, whether it runs in the pool or before. */
  function countingReads(bytes) {
    const reads = { count: 0 };
    const counting = large.withMethod(store, 'getStream', (getStream, [key, options]) => {
      if (key === keyOf(bytes) && options?.range !== 'bytes=0-0') reads.count += 1;
      return getStream(key, options);
    });
    return { reads, counting };
  }

  test('a broken tail: refused with its reason, no receipt, no download; asking again starts nothing', async () => {
    const inner = new CheckPool({ threads: 1 });
    const pool = countedPool(inner);
    const t = await server({ pool });
    const broken = withBrokenTail(good);
    const { reads, counting } = countingReads(broken);
    t.use(counting, INDEXED_DATA);
    assert.equal((await upload(t, broken)).status, 'verifying');
    for (let round = 0; round < 2; round += 1) {
      const refused = await settled(t, broken);
      assert.deepEqual([refused.status, refused.code], ['refused', 'CONTENT_DATA_INVALID']);
      assert.match(refused.message, /not a valid indexed file/);
      assert.equal(await statusOf(store, receiptOf(broken)), 'missing');
      assert.deepEqual(await downloaded(t, broken), { status: 409, code: 'FILE_NOT_VERIFIED' });
      const before = reads.count;
      assert.deepEqual(await asked(t, broken, 'upload'), refused, 'an upload is told the same');
      await sleep(50);
      assert.deepEqual([pool.asked, reads.count], [1, before], 'no check was started, and nothing of the file read');
    }
    assert.ok(!store.keys().some((key) => key.startsWith('file-facts/')), 'no refusal is stored');
  });

  test('a refused file that is asked for again and again leaves the check free for others', async () => {
    const t = await server();
    const broken = withBrokenTail(good);
    await upload(t, broken);
    assert.equal((await settled(t, broken)).status, 'refused');
    for (let round = 0; round < 3; round += 1) await asked(t, broken, 'upload');
    await stored(good);
    assert.equal((await asked(t, good, 'upload')).status, 'verifying');
    assert.equal((await settled(t, good)).status, 'present');
  });

  test('an object that replaced a refused one of the same size is checked, not refused for the other', async () => {
    const t = await server();
    await store.putCreateOnly(keyOf(good), withBrokenTail(good), FWIX_TYPE);
    await asked(t, good, 'upload');
    assert.equal((await settled(t, good)).code, 'FILE_STORED_DIFFERENT');
    const { token } = await store.get(keyOf(good));
    assert.equal((await store.putIfMatch(keyOf(good), good, token)).status, 'ok');
    assert.equal((await asked(t, good)).status, 'unverified', 'nothing is claimed of the new object');
    assert.equal((await asked(t, good, 'upload')).status, 'verifying');
    assert.equal((await settled(t, good)).status, 'present');
  });

  test('on a store that gives no marks an upload has a refused file checked again', async () => {
    const t = await server();
    const unmarked = large.withMethod(store, 'getStream', async (getStream, args) => {
      const found = await getStream(...args);
      return found.status === 'ok' ? { ...found, token: null } : found;
    });
    t.use(unmarked, INDEXED_DATA);
    await store.putCreateOnly(keyOf(good), withBrokenTail(good), FWIX_TYPE);
    await asked(t, good, 'upload');
    assert.equal((await settled(t, good)).code, 'FILE_STORED_DIFFERENT', 'a question is told the refusal');
    const { token } = await store.get(keyOf(good));
    await store.putIfMatch(keyOf(good), good, token);
    assert.equal((await asked(t, good, 'upload')).status, 'verifying');
    assert.equal((await settled(t, good)).status, 'present');
  });

  test('a file written anew while another one is checked does not keep the refusal of the one before', async () => {
    const pool = gatedPool();
    const checks = new LargeChecks({ pool });
    open.push(() => checks.close());
    const site = { store, storage: 'a' };
    await store.putCreateOnly(keyOf(good), withBrokenTail(good), FWIX_TYPE);
    pool.open();
    assert.equal(checks.start(site, blobOf(good), 'unknown'), 'verifying');
    while (checks.known(site, blobOf(good)).status === 'verifying') await sleep(10);
    assert.equal(checks.known(site, blobOf(good)).status, 'refused');
    const other = await large.largeFile();
    await stored(other);
    assert.equal(checks.start(site, blobOf(other), 'unknown'), 'verifying');
    assert.equal(checks.start(site, blobOf(good), 'written-now'), 'busy');
    assert.equal(checks.known(site, blobOf(good)), null);
  });

  test('a refusal is forgotten after ten minutes: the next upload has the file checked again', async () => {
    let clock = Date.now();
    const t = await server({ now: () => clock });
    const broken = withBrokenTail(good);
    await upload(t, broken);
    await settled(t, broken);
    clock += 10 * 60 * 1000 - 1;
    assert.equal((await asked(t, broken, 'upload')).status, 'refused');
    clock += 1;
    assert.equal((await asked(t, broken, 'upload')).status, 'verifying');
    assert.equal((await settled(t, broken)).status, 'refused');
  });

  test('a completion that finds a refused file stored is refused too, and its session ends', async () => {
    const t = await server();
    const broken = withBrokenTail(good);
    const href = await large.sendParts(t, broken);
    await stored(broken);
    const other = await batch(t, [large.declaredOf(broken)], t.authorKey, 'upload');
    assert.equal(other.body.objects[0].status, 'verifying', 'somebody else has it checked');
    assert.equal((await settled(t, broken)).status, 'refused');
    const { status, body } = await completed(t, href);
    assert.deepEqual([status, body.error.code], [409, 'CONTENT_DATA_INVALID']);
    const session = await (await request(t, href)).json();
    assert.equal(session.state, 'refused');
  });

  test('only a file this upload wrote is not hashed again; one found in the store is', async () => {
    const t = await server();
    await upload(t, good);
    assert.equal((await settled(t, good)).status, 'present');
    const written = wholeReads(good);
    const found = await large.largeFile();
    await stored(found);
    assert.equal((await asked(t, found, 'upload')).status, 'verifying');
    assert.equal((await settled(t, found)).status, 'present');
    assert.equal(wholeReads(found), written + 1, 'one read more: the hash');
  });

  test('other bytes under the key are refused, in a file that is valid itself', async () => {
    const t = await server();
    const other = await large.largeFile();
    const claimed = { ...large.declaredOf(good), bytes: other.length };
    await store.putCreateOnly(keyOf(good), other, FWIX_TYPE);
    const body = (operation) => JSON.stringify({ operation, objects: [claimed] });
    const ask = async (operation) => {
      const headers = { 'content-type': 'application/json' };
      const answer = await request(t, 'batch', { method: 'POST', headers, body: body(operation) });
      return (await answer.json()).objects[0];
    };
    let answer = await ask('upload');
    while (answer.status === 'verifying') {
      await sleep(25);
      answer = await ask('check');
    }
    assert.equal(answer.code, 'FILE_STORED_DIFFERENT');
    assert.equal(await statusOf(store, receiptOf(good)), 'missing');
  });

  for (const [name, behaviour, options] of [
    ['a check over its time', 'hang', { deadlineMs: 300 }],
    ['a thread that ends', 'exit', {}],
  ]) {
    test(`${name}: CHECK_UNFINISHED, nothing stored, and a rerun passes`, async () => {
      let pool = fakePool(behaviour, options);
      const failing = pool;
      const t = await server({ pool: { check: (each) => pool.check(each), close: () => pool.close() } });
      await upload(t, good);
      const ended = await settled(t, good);
      assert.deepEqual([ended.status, ended.code], ['unverified', 'CHECK_UNFINISHED']);
      assert.equal(await statusOf(store, receiptOf(good)), 'missing');
      await failing.close();
      pool = new CheckPool({ threads: 1 });
      assert.equal((await asked(t, good, 'upload')).status, 'verifying');
      assert.equal((await settled(t, good)).status, 'present');
    });
  }

  test('a store that fails during the check, or loses the receipt: CHECK_UNFINISHED, told to the log', async () => {
    const logged = [];
    const t = await server({ onUnfinished: (error) => logged.push(String(error)) });
    await stored(good);
    const unreadable = large.withMethod(store, 'getStream', async () => Promise.reject(new Error('secret-host down')));
    const forgetful = large.withMethod(store, 'putCreateOnly', async (put, args) =>
      args[0] === receiptOf(good) ? { status: 'exists' } : put(...args),
    );
    for (const bad of [unreadable, forgetful]) {
      t.use(bad, INDEXED_DATA);
      assert.equal((await asked(t, good, 'upload')).status, 'verifying');
      const ended = await settled(t, good);
      assert.deepEqual([ended.status, ended.code], ['unverified', 'CHECK_UNFINISHED']);
      assert.doesNotMatch(ended.message, /secret-host/);
    }
    assert.match(logged[0], /secret-host down/);
    assert.equal(logged.length, 2);
  });

  test('another process claims nothing while the check runs, and a receipt wins over a failure', async () => {
    const [pool, failing] = [gatedPool(), fakePool('exit')];
    const a = await server({ pool });
    const b = await server({ pool: failing });
    await upload(a, good);
    assert.deepEqual(await asked(b, good), { sha256: sha256Of(good), status: 'unverified' });
    assert.equal((await asked(b, good, 'upload')).status, 'verifying', 'the second process may repeat the check');
    assert.equal((await settled(b, good)).code, 'CHECK_UNFINISHED');
    pool.open();
    for (const t of [a, b]) {
      while ((await asked(a, good)).status === 'verifying') await sleep(25);
      assert.deepEqual(await asked(t, good), { sha256: sha256Of(good), status: 'present' });
    }
  });

  test('the process dies during the check: an upload to the next one starts it and sends nothing', async () => {
    const dead = await server({ pool: gatedPool() });
    await upload(dead, good);
    const next = await server();
    assert.deepEqual(await asked(next, good), { sha256: sha256Of(good), status: 'unverified' });
    await sleep(100);
    assert.deepEqual(await asked(next, good), { sha256: sha256Of(good), status: 'unverified' }, 'nothing was started');
    const answer = await asked(next, good, 'upload');
    assert.deepEqual(answer, { sha256: sha256Of(good), status: 'verifying', retryAfter: 5 }, 'no upload is asked for');
    assert.equal((await settled(next, good)).status, 'present');
  });

  test('a check that ends between the two reads of a question shows as running, never as unknown', async () => {
    const pool = gatedPool();
    const t = await server({ pool });
    await upload(t, good);
    let held = false;
    const late = large.withMethod(store, 'get', async (get, [key]) => {
      const found = await get(key);
      if (key !== receiptOf(good) || held) return found;
      held = true; // read as missing; the check ends before the question hears it
      pool.open();
      while ((await statusOf(store, key)) === 'missing') await sleep(10);
      await sleep(100);
      return found;
    });
    t.use(late, INDEXED_DATA);
    assert.equal((await asked(t, good)).status, 'verifying');
    assert.equal((await asked(t, good)).status, 'present');
  });

  test('one large check at a time: the same file joins it, another one is told to come back', async () => {
    const pool = gatedPool();
    const t = await server({ pool });
    const other = await large.largeFile();
    await upload(t, good);
    assert.equal((await asked(t, good, 'upload')).status, 'verifying');
    const busy = await upload(t, other);
    assert.deepEqual([busy.status, busy.code, busy.created], ['unverified', 'FILE_CHECK_BUSY', true]);
    assert.deepEqual(await asked(t, other), { sha256: sha256Of(other), status: 'unverified' });
    assert.equal((await asked(t, other, 'upload')).code, 'FILE_CHECK_BUSY');
    assert.equal(pool.asked, 1);
    pool.open();
    assert.equal((await settled(t, good)).status, 'present');
    assert.equal((await asked(t, other, 'upload')).status, 'verifying');
    assert.equal((await settled(t, other)).status, 'present');
  });

  test('a small indexed file is uploaded and checked while a large check runs', async () => {
    const t = await server({ pool: gatedPool() });
    await upload(t, good);
    const small = await indexedFile({ records: 100 });
    const put = await request(t, `${sha256Of(small)}.fwix`, { method: 'PUT', body: small });
    assert.deepEqual([put.status, (await put.json()).status], [200, 'present']);
    assert.equal((await asked(t, good)).status, 'verifying');
  });

  test('the same file on another storage has a check and a receipt of its own', async () => {
    const pool = gatedPool();
    const checks = new LargeChecks({ pool });
    const other = createMemoryStore();
    try {
      for (const each of [store, other]) await each.putCreateOnly(keyOf(good), good, FWIX_TYPE);
      assert.equal(checks.start({ store, storage: 'a' }, blobOf(good), 'unknown'), 'verifying');
      assert.equal(checks.known({ store: other, storage: 'b' }, blobOf(good)), null);
      assert.equal(checks.start({ store: other, storage: 'b' }, blobOf(good), 'unknown'), 'busy');
      pool.open();
      while (checks.known({ store, storage: 'a' }, blobOf(good)) !== null) await sleep(10);
      assert.equal(await statusOf(store, receiptOf(good)), 'ok');
      assert.equal(await statusOf(other, receiptOf(good)), 'missing');
    } finally {
      await checks.close();
    }
  });

  test('the limits and kinds of the site are read again before a file is called present', async () => {
    const t = await server();
    await stored(good);
    await writeReceipt(store, blobOf(good));
    assert.equal((await asked(t, good)).status, 'present');
    t.use(store, resolveDataSettings({ files: {} }));
    assert.equal((await asked(t, good)).code, 'FILE_KIND_NOT_ALLOWED');
    const limits = { indexed: { maxBytes: good.length - 1 } };
    t.use(store, resolveDataSettings({ files: { allow: ['indexed'], limits } }));
    assert.equal((await asked(t, good)).code, 'CONTENT_DATA_TOO_LARGE');
  });

  // Another valid file under the key of an uploaded one, as each recovery finds it: only a hash tells them apart.
  const RECOVERIES = {
    'a completion whose answer was lost': (key, other) =>
      large.withMethod(store, 'completeMultipartCreateOnly', async () => {
        await store.putCreateOnly(key, other, FWIX_TYPE);
        throw new Error('the answer was lost');
      }),
    'a completion that another one came before': (key, other) =>
      large.withMethod(store, 'completeMultipartCreateOnly', async () => {
        await store.putCreateOnly(key, other, FWIX_TYPE);
        return { status: 'exists' };
      }),
    'a session whose completion was interrupted': async (key, other) => {
      await store.putCreateOnly(key, other, FWIX_TYPE);
      return store;
    },
  };
  for (const [name, recover] of Object.entries(RECOVERIES)) {
    test(`${name}: the object is hashed, whatever it holds`, async () => {
      const t = await server();
      const [mine, other] = [indexedFileOfSize(3 * MiB), indexedFileOfSize(3 * MiB)];
      const href = await large.sendParts(t, mine);
      t.use(await recover(keyOf(mine), other), INDEXED_DATA);
      const answer = await completed(t, href);
      assert.deepEqual(answer, { status: 200, body: { status: 'verifying', retryAfter: 5, created: false } });
      t.use(store, INDEXED_DATA);
      assert.equal((await settled(t, mine)).code, 'FILE_STORED_DIFFERENT');
      assert.equal(await statusOf(store, receiptOf(mine)), 'missing');
    });
  }

  test('a completion whose answer was lost starts one check, also when its check ends before the abort', async () => {
    const checks = new LargeChecks({ pool: fakePool('exit') });
    let started = 0;
    const counted = {
      known: (...args) => checks.known(...args),
      start(...args) {
        started += 1;
        return checks.start(...args);
      },
      close: () => checks.close(),
    };
    const t = await startUploadApi({ partBytes: 256 * large.KiB, largeOver: LARGE_OVER, largeChecks: counted });
    open.push(() => counted.close().then(() => t.close()));
    t.use(store, INDEXED_DATA);
    const href = await large.sendParts(t, good);
    const lost = large.withMethod(store, 'completeMultipartCreateOnly', async (complete, args) => {
      await complete(...args);
      throw new Error('the answer was lost');
    });
    const slow = large.withMethod(lost, 'abortMultipart', async (abort, args) => {
      await sleep(1500); // a check that had started already would be over by now
      return abort(...args);
    });
    t.use(slow, INDEXED_DATA);
    assert.equal((await completed(t, href)).body.status, 'verifying');
    assert.equal((await settled(t, good)).code, 'CHECK_UNFINISHED');
    assert.equal(started, 1);
  });

  test('a read that ends without all the bytes is no refusal: CHECK_UNFINISHED', async () => {
    const t = await server();
    await stored(good);
    const cutTo = (length) => new Blob([good.subarray(0, length)]).stream();
    const isWhole = (options) => options?.range === undefined;
    const isHead = (options) => options?.range === `bytes=0-${64 * large.KiB - 1}`;
    const faults = {
      'gone before the hash': (options) => isWhole(options) && { status: 'missing' },
      'cut short while it is hashed': (options) =>
        isWhole(options) && { status: 'ok', size: good.length, stream: cutTo(1000) },
      'gone before the head': (options) => isHead(options) && { status: 'missing' },
      'a head cut short': (options) => isHead(options) && { status: 'ok', size: 1000, stream: cutTo(1000) },
    };
    for (const [name, fault] of Object.entries(faults)) {
      let hits = 0;
      const faulty = large.withMethod(store, 'getStream', async (getStream, [key, options]) => {
        const answer = key === keyOf(good) && fault(options);
        if (!answer) return getStream(key, options);
        hits += 1;
        return answer;
      });
      t.use(faulty, INDEXED_DATA);
      assert.equal((await asked(t, good, 'upload')).status, 'verifying');
      assert.equal((await settled(t, good)).code, 'CHECK_UNFINISHED', name);
      assert.equal(hits, 1, name);
    }
    t.use(store, INDEXED_DATA);
    await asked(t, good, 'upload');
    assert.equal((await settled(t, good)).status, 'present', 'the same file passes once it is readable');
  });

  test('a server that stops while one check drains and the next one waits: neither goes on, none starts', async () => {
    const pool = new CheckPool({ threads: 1, deadlineMs: 200 });
    const checks = new LargeChecks({ pool });
    const site = { storage: 'a' };
    const next = await large.largeFile();
    await stored(next);
    let drained = false;
    const stalls = async () => ({
      status: 'ok',
      size: good.length,
      stream: new ReadableStream({ cancel: () => sleep(500).then(() => (drained = true)) }),
    });
    checks.start({ ...site, store: { ...store, getStream: stalls } }, blobOf(good), 'unknown');
    while (checks.known(site, blobOf(good)).status === 'verifying') await sleep(10);
    assert.equal(checks.start({ ...site, store }, blobOf(next), 'unknown'), 'verifying');
    assert.equal(drained, false, 'the read of the first check is still being ended');
    await checks.close();
    await sleep(800);
    assert.equal(drained, true);
    assert.equal(checks.known(site, blobOf(next)).code, 'CHECK_UNFINISHED');
    assert.equal(wholeReads(next), 0, 'the waiting check read nothing');
    assert.equal(checks.start({ ...site, store }, blobOf(next), 'unknown'), 'busy', 'closed for good');
  });

  test('a stop reaches the check by its own signal', async () => {
    const signals = [];
    const checks = new LargeChecks({
      pool: {
        check: ({ signal }) => signals.push(signal) && new Promise(() => {}),
        close: async () => {},
      },
    });
    checks.start({ store, storage: 'a' }, blobOf(good), 'unknown');
    await checks.close();
    assert.deepEqual(
      signals.map(({ aborted }) => aborted),
      [true],
    );
  });

  test('a server that stops ends the check that runs', async () => {
    const checks = new LargeChecks({ pool: fakePool('hang') });
    await stored(good);
    checks.start({ store, storage: 'a' }, blobOf(good), 'written-now');
    await sleep(300);
    await checks.close();
    for (let i = 0; i < 100 && checks.known({ storage: 'a' }, blobOf(good))?.status === 'verifying'; i += 1)
      await sleep(20);
    assert.equal(checks.known({ storage: 'a' }, blobOf(good)).code, 'CHECK_UNFINISHED');
  });
});

describe('what a process remembers of ended checks', { timeout: 60_000 }, () => {
  const failing = { check: async () => Promise.reject(new Error('no')), close: async () => {} };
  const fileNo = (n) => ({ ...blobOf(Buffer.from('x')), sha256: String(n).padStart(64, '0') });
  const site = { store: createMemoryStore(), storage: 'a' };
  async function ended(checks, file) {
    assert.equal(checks.start(site, file, 'unknown'), 'verifying');
    while (checks.known(site, file)?.status === 'verifying') await sleep(1);
  }

  test('at most 100 results', async () => {
    const checks = new LargeChecks({ pool: failing });
    for (let n = 0; n < 101; n += 1) await ended(checks, fileNo(n));
    assert.equal(checks.known(site, fileNo(0)), null);
    assert.equal(checks.known(site, fileNo(1)).code, 'CHECK_UNFINISHED');
    assert.equal(checks.known(site, fileNo(100)).code, 'CHECK_UNFINISHED');
  });

  test('for ten minutes', async () => {
    let now = 0;
    const checks = new LargeChecks({ pool: failing, now: () => now });
    await ended(checks, fileNo(1));
    now = 10 * 60 * 1000 - 1;
    assert.equal(checks.known(site, fileNo(1)).code, 'CHECK_UNFINISHED');
    now += 1;
    assert.equal(checks.known(site, fileNo(1)), null);
  });
});

describe('the bounds of a check grow with the file', () => {
  test('3 minutes and 1 minute for each 100 MB; 1 GiB of records or 8 times the file', () => {
    assert.equal(largeCheckDeadlineMs(100 * MiB), 240_000);
    assert.equal(largeCheckDeadlineMs(2000 * MiB), 23 * 60_000);
    assert.equal(unpackedMaxOf(64 * MiB), INDEXED_UNPACKED_MAX);
    assert.equal(unpackedMaxOf(2048 * MiB), 16 * 1024 * MiB);
  });

  test('a file over 64 MiB gets its own deadline, one of 64 MiB the pool’s', async () => {
    const deadlines = [];
    const pool = {
      async check({ deadlineMs }) {
        deadlines.push(deadlineMs);
        return { ok: true };
      },
    };
    const named = { format: kind.formats[0], label: 'x' };
    for (const size of [64 * MiB, 64 * MiB + 1]) await checkWhole(named, { size, readInto: async () => {} }, { pool });
    assert.deepEqual(deadlines, [undefined, largeCheckDeadlineMs(64 * MiB + 1)]);
  });

  test('a check’s own deadline counts, not the pool’s', async () => {
    const pool = new CheckPool({ script: FAKE, threads: 1, deadlineMs: 60_000 });
    try {
      const each = { ext: '.fwix', label: 'hang', source: memorySource(new Uint8Array(8)), whenBusy: 'wait' };
      await assert.rejects(pool.check({ ...each, deadlineMs: 200 }), { code: 'FILE_CHECK_TIMEOUT' });
    } finally {
      await pool.close();
    }
  });

  test('records over the bound: the message names the bound that counted', async () => {
    const bytes = await indexedFile({ records: 300 });
    const refused = await checkIndexedFile(memorySource(bytes), 'x', 100 * 1024);
    assert.equal(refused.code, 'CONTENT_DATA_TOO_LARGE');
    assert.match(refused.message, /more than 0\.1 MB of records/);
  });
});

const env = await s3Environment();

describe('on SeaweedFS', { skip: env.skip, timeout: 180_000 }, () => {
  test('a good file in parts of 5 MiB is accepted, one with a broken tail refused', async () => {
    const bucket = await createTestBucket(env);
    const largeChecks = new LargeChecks();
    const t = await startUploadApi({ partBytes: 5 * MiB, largeOver: LARGE_OVER, largeChecks });
    try {
      const store = bucket.makeStore({ timeoutMs: 30_000 });
      t.use(store, INDEXED_DATA);
      const good = await large.largeFile(12);
      const broken = withBrokenTail(good);
      for (const bytes of [good, broken]) {
        const { body } = await completed(t, await large.sendParts(t, bytes));
        assert.deepEqual([body.status, body.created], ['verifying', true]);
        const answer = await settled(t, bytes);
        assert.equal(answer.status, bytes === good ? 'present' : 'refused');
      }
      assert.equal(await statusOf(store, receiptOf(broken)), 'missing');
      assert.equal(sha256Of((await downloaded(t, good)).bytes), sha256Of(good));
    } finally {
      await largeChecks.close();
      await t.close();
      await bucket.cleanup();
    }
  });
});
