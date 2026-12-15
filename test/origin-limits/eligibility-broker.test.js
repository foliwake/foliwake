// Eligibility index pieces through the read broker and the Worker's store adapter: the one key shape, the
// refusals, the root's ceiling at the broker and the reader's own ceiling per read (a shard's).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ReadRefused, answerStream, createReadBroker } from '@foliwake/origin/read-broker';
import { WORKER_READ_LIMITS } from '@foliwake/origin/server';
import { ELIGIBILITY_LIMITS } from '@foliwake/eligibility';
import { StoreError, createMemoryStore, readBounded } from '@foliwake/versioned-repository/store';
import { createS3Store } from '@foliwake/versioned-repository/store/s3';
import { createBrokerStore } from '../../packages/worker-origin/src/broker-store.js';
import { fakeS3 } from '../origin-streaming/fake-s3.mjs';

const ROOT_MAX = ELIGIBILITY_LIMITS.rootMaxBytes;
const SHARD_MAX = ELIGIBILITY_LIMITS.shardMaxBytes;
const HEX = 'ab'.repeat(32);
const PIECE = `eligibility/sha256/${HEX}`;
const ROUTE = { path: '/', token: null };

const NEAR_MISSES = [
  `eligibility/sha256/${HEX.toUpperCase()}`,
  `eligibility/sha256/${HEX.slice(1)}`,
  `eligibility/sha256/${HEX}0`,
  `eligibility/sha256/${HEX}.json`,
  `eligibility/sha256/${HEX}/x`,
  `eligibility/sha256/sha256:${HEX}`,
  `eligibility/sha256/${HEX.slice(1)}g`,
  `eligibility/sha512/${HEX}`,
  `eligibility/${HEX}`,
  `eligibility/heads/live.json`,
  `eligibility/heads/sha256/${HEX}`,
  `preview/eligibility/sha256/${HEX}`,
  `/eligibility/sha256/${HEX}`,
  `./eligibility/sha256/${HEX}`,
  `eligibility//sha256/${HEX}`,
  `eligibility/sha256/../sha256/${HEX}`,
  `eligibility%2Fsha256%2F${HEX}`,
  `eligibility/sha256/${HEX}\n`,
  ` eligibility/sha256/${HEX}`,
];

function brokerOver(store) {
  return createReadBroker({ store, site: 'x', verifyToken: async () => true, limits: WORKER_READ_LIMITS });
}

/** A memory store holding `bytes` at every key given. */
async function memoryStoreWith(keys, bytes = Buffer.from('{}')) {
  const store = createMemoryStore();
  for (const key of keys) await store.putCreateOnly(key, bytes);
  return store;
}

/** An S3 store whose objects are generated as they are read, with the broker and the Worker's adapter over it. */
function brokerOverS3(objects, maxObjectBytes = WORKER_READ_LIMITS.maxObjectBytes) {
  const fake = fakeS3({ objects });
  const s3 = createS3Store({
    endpoint: 'http://s3.test',
    bucket: 'test',
    region: 'auto',
    accessKeyId: 'k',
    secretAccessKey: 's',
    fetch: fake.fetchImpl,
  });
  const broker = brokerOver(s3);
  // As the broker Worker answers delivery's one read call (packages/worker-origin/src/broker.js).
  const binding = {
    read: (key, grant, gate) => answerStream((signal) => broker.readStream(key, grant, { signal }), gate),
  };
  return { fake, broker, workerStore: createBrokerStore(binding, maxObjectBytes) };
}

async function drained(opened) {
  return Buffer.from(await new Response(opened.stream).arrayBuffer()).length;
}

test('an eligibility piece is readable by its one key shape, with or without a route', async () => {
  const broker = brokerOver(await memoryStoreWith([PIECE]));
  for (const grant of [null, ROUTE]) {
    assert.equal((await broker.read(PIECE, grant)).status, 'ok');
    const opened = await broker.readStream(PIECE, grant);
    assert.equal(opened.status, 'ok');
    assert.equal(await drained(opened), 2);
  }
});

test('a missing eligibility piece is missing, not refused', async () => {
  const broker = brokerOver(createMemoryStore());
  assert.deepEqual(await broker.read(PIECE, null), { status: 'missing' });
  assert.deepEqual(await broker.readStream(PIECE, null), { status: 'missing' });
});

test('near misses of the key shape are refused, preview and head keys too, though the store holds them', async () => {
  const broker = brokerOver(await memoryStoreWith(NEAR_MISSES));
  for (const key of NEAR_MISSES) {
    for (const grant of [null, ROUTE]) {
      await assert.rejects(broker.read(key, grant), ReadRefused, JSON.stringify(key));
      const refused = await broker.readStream(key, grant);
      assert.deepEqual(refused, { status: 'refused', why: 'class' }, JSON.stringify(key));
    }
  }
});

test('an eligibility piece is not an asset: neither its facts nor its bytes are served as one', async () => {
  const broker = brokerOver(await memoryStoreWith([PIECE]));
  await assert.rejects(broker.headAsset(PIECE), /asset read of .* refused/);
  await assert.rejects(broker.openAsset(PIECE), /asset read of .* refused/);
  await assert.rejects(broker.openAsset(PIECE, 'bytes=0-0'), /asset read of .* refused/);
});

test('readStream: a piece of exactly the root ceiling is streamed; one byte more is refused unread', async () => {
  const exact = brokerOverS3({ [PIECE]: { size: ROOT_MAX } });
  const opened = await exact.broker.readStream(PIECE, null);
  assert.equal(opened.size, ROOT_MAX);
  assert.equal(await drained(opened), ROOT_MAX);

  const over = brokerOverS3({ [PIECE]: { size: ROOT_MAX + 1 } });
  assert.deepEqual(await over.broker.readStream(PIECE, null), { status: 'too_large', size: ROOT_MAX + 1 });
  assert.equal(over.fake.counters.bytesGenerated, 0);
  assert.equal(over.fake.counters.cancelled, 1);
});

test('read: a piece of exactly the root ceiling is read whole; one byte more is refused unread', async () => {
  const exact = brokerOverS3({ [PIECE]: { size: ROOT_MAX } });
  const read = await exact.broker.read(PIECE, null);
  assert.equal(read.body.length, ROOT_MAX);
  assert.equal(read.token, '"token"');

  const over = brokerOverS3({ [PIECE]: { size: ROOT_MAX + 1 } });
  await assert.rejects(over.broker.read(PIECE, null), ReadRefused);
  assert.equal(over.fake.counters.bytesGenerated, 0);
  assert.equal(over.fake.counters.cancelled, 1);
});

test('read: a store with its own bounded read refuses a piece over the root ceiling without copying it', async () => {
  const exact = brokerOver(await memoryStoreWith([PIECE], Buffer.alloc(ROOT_MAX)));
  assert.equal((await exact.read(PIECE, null)).body.length, ROOT_MAX);
  const over = createMemoryStore();
  await over.putCreateOnly(PIECE, Buffer.alloc(ROOT_MAX + 1));
  await assert.rejects(brokerOver(over).read(PIECE, null), ReadRefused);
  assert.ok(
    over.log.some(([operation]) => operation === 'readBounded'),
    'read through the bounded read',
  );
});

test('a record keeps its read: the broker sets no piece ceiling on other public keys', async () => {
  const live = 'refs/live.json';
  const { broker } = brokerOverS3({ [live]: { size: ROOT_MAX + 1 } });
  assert.equal((await broker.read(live, null)).body.length, ROOT_MAX + 1);
  assert.equal(await drained(await broker.readStream(live, null)), ROOT_MAX + 1);
});

test('the Worker adapter reads within the shard ceiling: exactly it passes, one byte more is too large', async () => {
  const exact = brokerOverS3({ [PIECE]: { size: SHARD_MAX } });
  const read = await readBounded(exact.workerStore, PIECE, SHARD_MAX);
  assert.equal(read.status, 'ok');
  assert.equal(read.body.length, SHARD_MAX);

  const over = brokerOverS3({ [PIECE]: { size: SHARD_MAX + 1 } });
  assert.deepEqual(await readBounded(over.workerStore, PIECE, SHARD_MAX), { status: 'too_large', size: SHARD_MAX + 1 });
  assert.equal(over.fake.counters.bytesGenerated, 0);
  assert.equal(over.fake.counters.cancelled, 1);
});

test('a 1 MiB object asked for as a shard passes the broker and is refused by the reader before any byte', async () => {
  const size = 1024 * 1024;
  const { fake, workerStore } = brokerOverS3({ [PIECE]: { size } });
  assert.deepEqual(await readBounded(workerStore, PIECE, SHARD_MAX), { status: 'too_large', size });
  assert.equal(fake.counters.bytesGenerated, 0, 'no byte of it was ever produced');
  assert.equal(fake.counters.cancelled, 1, 'its stream was cancelled');
  assert.deepEqual(fake.counters.gets, [PIECE], 'one read, not repeated');
});

test('the Worker adapter: a piece over the root ceiling is too large at the broker; whole, unavailable', async () => {
  const { fake, workerStore } = brokerOverS3({ [PIECE]: { size: ROOT_MAX + 1 } });
  assert.deepEqual(await workerStore.readBounded(PIECE, ROOT_MAX), { status: 'too_large', size: ROOT_MAX + 1 });
  await assert.rejects(workerStore.get(PIECE), (error) => {
    assert.ok(error instanceof StoreError);
    assert.equal(error.kind, 'unavailable');
    assert.match(error.message, /^read broker: read of eligibility\/sha256\/[0-9a-f]{64} refused/);
    return true;
  });
  assert.equal(fake.counters.bytesGenerated, 0);
});

test("the Worker adapter: a caller's ceiling never lifts the general object limit", async () => {
  const general = 64 * 1024;
  const { fake, workerStore } = brokerOverS3({ [PIECE]: { size: general + 1 } }, general);
  assert.deepEqual(await readBounded(workerStore, PIECE, ROOT_MAX), { status: 'too_large', size: general + 1 });
  await assert.rejects(workerStore.get(PIECE), /is 65537 bytes, over the 65536 this runtime reads whole/);
  assert.equal(fake.counters.bytesGenerated, 0);
});

/** A broker binding that answers every read whole and without a token, counting its calls. */
function tokenlessBinding(bytes) {
  const calls = [];
  const read = async (key, grant, gate) => {
    calls.push(key);
    const stream = new Response(bytes).body;
    const opened = { status: 'ok', stream, size: bytes.length, token: null, contentRange: null, contentType: null };
    return answerStream(async () => opened, gate);
  };
  return { calls, binding: { read } };
}

test('the Worker adapter takes a whole answer without a token as it is: one broker call per read', async () => {
  const bytes = Buffer.from('{"site_release":"x"}');
  const { calls, binding } = tokenlessBinding(bytes);
  const workerStore = createBrokerStore(binding, WORKER_READ_LIMITS.maxObjectBytes);

  const got = await workerStore.get('refs/live.json');
  assert.deepEqual([got.status, got.body.toString(), got.token], ['ok', bytes.toString(), '']);
  assert.deepEqual(calls, ['refs/live.json']);

  const bounded = await readBounded(workerStore, PIECE, SHARD_MAX);
  assert.deepEqual([bounded.status, bounded.body.toString(), bounded.token], ['ok', bytes.toString(), null]);
  assert.deepEqual(calls, ['refs/live.json', PIECE]);
});
