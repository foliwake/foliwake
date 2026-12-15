// The broker's answers through the Worker's real store adapter (packages/worker-origin/src/broker-store.js),
// over the real broker and an S3 store: a refusal crosses the broker as a value and arrives as `too_large` or
// `refused`; only a broker that does not answer is an outage (StoreError 'unavailable', the reader's
// `incomplete`). A caller's signal reaches the read: an abort while the body streams ends the broker's own
// read of its store, and an abort before the answer cancels the stream when it comes.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ELIGIBILITY_LIMITS, eligibilityKey } from '@foliwake/eligibility';
import { createReadBroker } from '@foliwake/origin/read-broker';
import { WORKER_READ_LIMITS } from '@foliwake/origin/server';
import { StoreError } from '@foliwake/versioned-repository/store';
import { createS3Store } from '@foliwake/versioned-repository/store/s3';
import { createBrokerStore } from '../../packages/worker-origin/src/broker-store.js';
import { fakeS3 } from '../origin-streaming/fake-s3.mjs';

const ROOT_MAX = ELIGIBILITY_LIMITS.rootMaxBytes;
const DIGEST = `sha256:${'cd'.repeat(32)}`;
const PIECE = eligibilityKey('live', DIGEST);
const PREVIEW_PIECE = eligibilityKey('preview', DIGEST);
const PAGE_BODY = `blobs/sha256/${'ef'.repeat(32)}`;

function brokerOverS3(objects) {
  const fake = fakeS3({ objects });
  const config = { endpoint: 'http://s3.test', bucket: 'test', region: 'auto', accessKeyId: 'k', secretAccessKey: 's' };
  const store = createS3Store({ ...config, fetch: fake.fetchImpl });
  const verifyToken = async () => true;
  const broker = createReadBroker({ store, site: 'x', verifyToken, limits: WORKER_READ_LIMITS });
  return { fake, broker };
}

/** As the broker Worker answers delivery's read call (broker.js): no signal crosses RPC, only the stream. */
const bindingOf = (broker, transport = (answer) => answer) => ({
  read: async (key, grant) => transport(await broker.readStream(key, grant)),
});

const workerStoreOver = (binding) => createBrokerStore(binding, WORKER_READ_LIMITS.maxObjectBytes);

test('an oversize root crosses the broker as too large, with its size, and nothing of it is read', async () => {
  const { fake, broker } = brokerOverS3({ [PIECE]: { size: ROOT_MAX + 1 } });
  const store = workerStoreOver(bindingOf(broker));
  assert.deepEqual(await store.readBounded(PIECE, ROOT_MAX), { status: 'too_large', size: ROOT_MAX + 1 });
  assert.equal(fake.counters.bytesGenerated, 0);
});

test('a key the broker does not serve crosses as refused, by class or by key; the store is never asked', async () => {
  const { fake, broker } = brokerOverS3({ [PREVIEW_PIECE]: { size: 10 }, [PAGE_BODY]: { size: 10 } });
  const store = workerStoreOver(bindingOf(broker));
  assert.deepEqual(await store.readBounded(PREVIEW_PIECE, ROOT_MAX), { status: 'refused', why: 'class' });
  assert.deepEqual(await store.readBounded(PAGE_BODY, ROOT_MAX), { status: 'refused', why: 'key' });
  assert.deepEqual(fake.counters.gets, []);
});

test('read whole, a refusal still fails the read as before: unavailable, never a value', async () => {
  const { broker } = brokerOverS3({ [PREVIEW_PIECE]: { size: 10 } });
  const store = workerStoreOver(bindingOf(broker));
  await assert.rejects(store.get(PREVIEW_PIECE), { name: 'StoreError', kind: 'unavailable', message: /refused/ });
});

test('a broker that does not answer is an outage: StoreError unavailable, not a refusal', async () => {
  const silent = { read: async () => Promise.reject(new Error('the service binding failed')) };
  await assert.rejects(workerStoreOver(silent).readBounded(PIECE, ROOT_MAX), (error) => {
    assert.ok(error instanceof StoreError);
    assert.equal(error.kind, 'unavailable');
    return true;
  });
});

/**
 * The transport of a stream across RPC, as a test can hold it: the first chunk passes, then the stream stalls
 * until it is cancelled, and a cancellation is passed back to the broker's stream.
 */
function stallingTransport(onStalled) {
  return (answer) => {
    if (answer.status !== 'ok') return answer;
    const reader = answer.stream.getReader();
    let passed = false;
    const pull = async (controller) => {
      if (passed) return new Promise(() => onStalled());
      passed = true;
      const { value } = await reader.read();
      controller.enqueue(value);
    };
    const stream = new ReadableStream({ pull, cancel: () => reader.cancel() }, { highWaterMark: 0 });
    return { ...answer, stream };
  };
}

test('a read aborted while its body streams: unavailable at once, and the broker stops reading its store', async () => {
  const { fake, broker } = brokerOverS3({ [PIECE]: { size: 1024 * 1024 } });
  let stalled;
  const isStalled = new Promise((resolve) => {
    stalled = resolve;
  });
  const store = workerStoreOver(
    bindingOf(
      broker,
      stallingTransport(() => stalled()),
    ),
  );
  const reading = new AbortController();
  const read = store.readBounded(PIECE, ROOT_MAX, { signal: reading.signal });
  await isStalled;
  reading.abort();
  await assert.rejects(read, { name: 'StoreError', kind: 'unavailable', message: /deadline/ });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fake.counters.cancelled, 1, "the broker's read of its store was cancelled");
  assert.ok(fake.counters.bytesGenerated < 1024 * 1024, 'the store was not read to the end');
});

test('a read aborted before the broker answers: unavailable at once, the late stream cancelled unread', async () => {
  const { fake, broker } = brokerOverS3({ [PIECE]: { size: 1024 } });
  let answer;
  const late = {
    read: (key, grant) => new Promise((resolve) => (answer = () => resolve(broker.readStream(key, grant)))),
  };
  const reading = new AbortController();
  const read = workerStoreOver(late).readBounded(PIECE, ROOT_MAX, { signal: reading.signal });
  reading.abort();
  await assert.rejects(read, { name: 'StoreError', kind: 'unavailable' });
  answer();
  for (let turn = 0; turn < 20 && fake.counters.cancelled === 0; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.deepEqual([fake.counters.cancelled, fake.counters.bytesGenerated], [1, 0]);
});
