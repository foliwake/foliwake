// The broker's answers through the Worker's real store adapter (packages/worker-origin/src/broker-store.js),
// over the real broker and an S3 store, carried as the broker Worker carries them: one framed stream per read
// (broker-frames.ts). A refusal crosses as a value and arrives as `too_large` or `refused`; only a broker that
// does not answer is an outage (StoreError 'unavailable', the reader's `incomplete`). A caller's signal ends
// the read wherever it is, the broker's own store request included, also one still waiting for its headers,
// and the read settles as `aborted`. A caller's admission is asked once, with the object's real size.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ELIGIBILITY_LIMITS, eligibilityKey } from '@foliwake/eligibility';
import { answerStream, createReadBroker } from '@foliwake/origin/read-broker';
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

/** The broker over an S3 store whose requests go through `fetchOf(fake.fetchImpl)`, all of them recorded. */
function brokerOverS3(objects, fetchOf = (fetchImpl) => fetchImpl) {
  const fake = fakeS3({ objects });
  const requests = [];
  const fetchImpl = fetchOf(fake.fetchImpl);
  const fetchSeen = (request) => {
    requests.push(request);
    return fetchImpl(request);
  };
  const config = { endpoint: 'http://s3.test', bucket: 'test', region: 'auto', accessKeyId: 'k', secretAccessKey: 's' };
  const store = createS3Store({ ...config, fetch: fetchSeen });
  const verifyToken = async () => true;
  const broker = createReadBroker({ store, site: 'x', verifyToken, limits: WORKER_READ_LIMITS });
  return { fake, broker, requests };
}

/** As the broker Worker answers delivery's read call (broker.js); `transport` stands for the RPC between. */
const bindingOf = (broker, transport = (stream) => stream) => ({
  read: async (key, grant) => transport(answerStream((signal) => broker.readStream(key, grant, { signal }))),
});

const workerStoreOver = (binding) => createBrokerStore(binding, WORKER_READ_LIMITS.maxObjectBytes);
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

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
 * The RPC transport as a test can hold it: `chunks` chunks of the framed stream pass (the header, then the
 * body), then it stalls until cancelled, and a cancellation passes back to the broker's stream.
 */
function stallingTransport(chunks, onStalled) {
  return (framed) => {
    const reader = framed.getReader();
    let passed = 0;
    const pull = async (controller) => {
      if (passed === chunks) return new Promise(() => onStalled());
      passed += 1;
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    };
    return new ReadableStream({ pull, cancel: (reason) => reader.cancel(reason) }, { highWaterMark: 0 });
  };
}

function signalled() {
  let fire;
  const fired = new Promise((resolve) => {
    fire = resolve;
  });
  return { fired, fire };
}

test('a read aborted while its body streams: aborted, and the broker stops reading its store', async () => {
  const { fake, broker } = brokerOverS3({ [PIECE]: { size: 1024 * 1024 } });
  const stall = signalled();
  const store = workerStoreOver(bindingOf(broker, stallingTransport(2, stall.fire)));
  const reading = new AbortController();
  const read = store.readBounded(PIECE, ROOT_MAX, { signal: reading.signal });
  await stall.fired;
  reading.abort();
  assert.deepEqual(await read, { status: 'aborted' });
  await nextTurn();
  assert.equal(fake.counters.cancelled, 1, "the broker's read of its store was cancelled");
  assert.ok(fake.counters.bytesGenerated < 1024 * 1024, 'the store was not read to the end');
});

/** A fetch whose GETs of `key` never answer until their request is aborted. */
const stalledBeforeHeaders = (key, started) => (fetchImpl) => (request) => {
  if (request.method !== 'GET' || !request.url.endsWith(key)) return fetchImpl(request);
  started();
  return new Promise((_, reject) => request.signal.addEventListener('abort', () => reject(request.signal.reason)));
};

test("a read aborted while the broker's store request waits for headers: that request is aborted", async () => {
  const started = signalled();
  const { broker, requests } = brokerOverS3({ [PIECE]: { size: 1024 } }, stalledBeforeHeaders(PIECE, started.fire));
  const reading = new AbortController();
  const read = workerStoreOver(bindingOf(broker)).readBounded(PIECE, ROOT_MAX, { signal: reading.signal });
  await started.fired;
  reading.abort();
  assert.deepEqual(await read, { status: 'aborted' });
  for (let turn = 0; turn < 20 && !requests.at(-1).signal.aborted; turn += 1) await nextTurn();
  assert.equal(requests.at(-1).signal.aborted, true, "the broker's S3 request was aborted");
});

test('a read aborted before the broker answers at all: aborted, and the late answer ends unread', async () => {
  const { fake, broker } = brokerOverS3({ [PIECE]: { size: 1024 } });
  let answer;
  const binding = bindingOf(broker);
  const late = { read: (key, grant) => new Promise((resolve) => (answer = () => resolve(binding.read(key, grant)))) };
  const reading = new AbortController();
  const read = workerStoreOver(late).readBounded(PIECE, ROOT_MAX, { signal: reading.signal });
  reading.abort();
  assert.deepEqual(await read, { status: 'aborted' });
  answer();
  for (let turn = 0; turn < 20; turn += 1) await nextTurn();
  assert.equal(fake.counters.bytesGenerated, 0);
});

test('an admission through the Worker adapter: asked once with the real size, accepted and refused', async () => {
  const size = 40 * 1024;
  const accepted = brokerOverS3({ [PIECE]: { size } });
  const asked = [];
  const yes = await workerStoreOver(bindingOf(accepted.broker)).readBounded(PIECE, ROOT_MAX, {
    admit: (bytes) => asked.push(bytes) > 0,
  });
  assert.deepEqual([yes.status, yes.body.length, asked], ['ok', size, [size]]);
  assert.equal(accepted.fake.counters.bytesGenerated, size);

  const refused = brokerOverS3({ [PIECE]: { size } });
  const no = await workerStoreOver(bindingOf(refused.broker)).readBounded(PIECE, ROOT_MAX, {
    admit: (bytes) => asked.push(bytes) < 0,
  });
  assert.deepEqual([no, asked], [{ status: 'too_large', size }, [size, size]]);
  await nextTurn();
  assert.deepEqual([refused.fake.counters.bytesGenerated, refused.fake.counters.cancelled], [0, 1]);
});
