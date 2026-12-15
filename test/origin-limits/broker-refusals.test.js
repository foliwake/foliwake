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
import { BROKER_CONTRACT, brokerEntrypoint, createReadBroker } from '@foliwake/origin/read-broker';
import { WORKER_READ_LIMITS, readGrants } from '@foliwake/origin/server';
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
const bindingOf = (broker, transport = (stream) => stream) => {
  const entry = brokerEntrypoint(() => broker);
  return { readAnswer: async (...call) => transport(await entry.readAnswer(...call)) };
};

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
  const silent = { readAnswer: async () => Promise.reject(new Error('the service binding failed')) };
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
  const late = {
    readAnswer: (...call) => new Promise((resolve) => (answer = () => resolve(binding.readAnswer(...call)))),
  };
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

/** An RPC transport that reads ahead: it pumps the whole framed stream into its own buffer as fast as it can. */
const readingAhead = (framed) => framed.pipeThrough(new TransformStream(), { preventCancel: false });

test('a transport that reads ahead still reads no byte of a body its admission refuses', async () => {
  const size = 40 * 1024;
  const { fake, broker } = brokerOverS3({ [PIECE]: { size } });
  const store = workerStoreOver(bindingOf(broker, readingAhead));
  const asked = [];
  const no = await store.readBounded(PIECE, ROOT_MAX, { admit: (bytes) => asked.push(bytes) < 0 });
  assert.deepEqual([no, asked], [{ status: 'too_large', size }, [size]]);
  for (let turn = 0; turn < 20; turn += 1) await nextTurn();
  assert.equal(fake.counters.bytesGenerated, 0, 'no body byte was read before admission');
});

test('a transport that reads ahead carries an admitted body whole', async () => {
  const size = 40 * 1024;
  const { broker } = brokerOverS3({ [PIECE]: { size } });
  const got = await workerStoreOver(bindingOf(broker, readingAhead)).readBounded(PIECE, ROOT_MAX);
  assert.deepEqual([got.status, got.body.length], ['ok', size]);
});

test('a read aborted while the broker authorizes it: its pending store request is aborted', async () => {
  const started = signalled();
  const { broker, requests } = brokerOverS3(
    { [PAGE_BODY]: { size: 10 } },
    stalledBeforeHeaders('refs/live.json', started.fire),
  );
  const reading = new AbortController();
  const store = workerStoreOver(bindingOf(broker));
  const grant = { path: '/', token: null };
  const read = readGrants.run(grant, () => store.readBounded(PAGE_BODY, ROOT_MAX, { signal: reading.signal }));
  await started.fired;
  reading.abort();
  assert.deepEqual(await read, { status: 'aborted' });
  const pointer = requests.find((request) => request.url.endsWith('refs/live.json'));
  for (let turn = 0; turn < 20 && !pointer.signal.aborted; turn += 1) await nextTurn();
  assert.equal(pointer.signal.aborted, true, "the broker's authorization read was aborted");
});

test('a release record two reads share is aborted only when both have left', async () => {
  const release = `site-releases/sr_${'ab'.repeat(32)}.json`;
  const pointer = Buffer.from(JSON.stringify({ site_release: `sr_${'ab'.repeat(32)}` }));
  const started = signalled();
  const objects = { 'refs/live.json': { bytes: pointer }, [PAGE_BODY]: { size: 10 } };
  const { broker, requests } = brokerOverS3(objects, stalledBeforeHeaders(release, started.fire));
  const store = workerStoreOver(bindingOf(broker));
  const grant = { path: '/', token: null };
  const [first, second] = [new AbortController(), new AbortController()];
  const readFor = (reading) => store.readBounded(PAGE_BODY, ROOT_MAX, { signal: reading.signal });
  const reads = [first, second].map((reading) => readGrants.run(grant, () => readFor(reading)));
  await started.fired;
  for (let turn = 0; turn < 20; turn += 1) await nextTurn();
  const shared = requests.filter((request) => request.url.endsWith(release));
  assert.equal(shared.length, 1, 'one read of the record for both');
  first.abort();
  assert.deepEqual(await reads[0], { status: 'aborted' });
  for (let turn = 0; turn < 20; turn += 1) await nextTurn();
  assert.equal(shared[0].signal.aborted, false, 'the other read still waits for it');
  second.abort();
  assert.deepEqual(await reads[1], { status: 'aborted' });
  for (let turn = 0; turn < 20 && !shared[0].signal.aborted; turn += 1) await nextTurn();
  assert.equal(shared[0].signal.aborted, true, 'aborted once nobody waits');
});

test('a read aborted while its frame is still on the way: the broker, already reading, is stopped', async () => {
  const started = signalled();
  const { broker, requests } = brokerOverS3({ [PIECE]: { size: 1024 } }, stalledBeforeHeaders(PIECE, started.fire));
  const binding = bindingOf(broker);
  let release;
  const withheld = {
    readAnswer: async (...call) => {
      const framed = await binding.readAnswer(...call);
      return new Promise((resolve) => (release = () => resolve(framed)));
    },
  };
  const reading = new AbortController();
  const read = workerStoreOver(withheld).readBounded(PIECE, ROOT_MAX, { signal: reading.signal });
  await started.fired;
  reading.abort();
  assert.deepEqual(await read, { status: 'aborted' });
  const request = requests.find((sent) => sent.url.endsWith(PIECE));
  for (let turn = 0; turn < 20 && !request.signal.aborted; turn += 1) await nextTurn();
  assert.equal(request.signal.aborted, true, 'the S3 request was aborted before the frame arrived');
  release();
});

test('a binding that cancels the gate and then fails is still an outage, StoreError unavailable', async () => {
  const failing = {
    readAnswer: async (contract, key, grant, gate) => {
      await gate.cancel();
      throw new Error('the service binding failed');
    },
  };
  await assert.rejects(workerStoreOver(failing).readBounded(PIECE, ROOT_MAX), (error) => {
    assert.ok(error instanceof StoreError, String(error));
    assert.equal(error.kind, 'unavailable');
    return true;
  });
});

/** A binding whose gate passes through a transport: `transport(gate)` is what the broker receives. */
const gatedBy = (broker, transport) => {
  const binding = bindingOf(broker);
  return {
    readAnswer: (contract, key, grant, gate) => binding.readAnswer(contract, key, grant, transport(gate)),
  };
};

const failingOnGo = (gate) =>
  gate.pipeThrough(
    new TransformStream({
      transform() {
        throw new Error('the gate transport failed');
      },
    }),
  );

const failingAtOnce = (gate) => {
  void gate.cancel();
  return new ReadableStream({ start: (controller) => controller.error(new Error('the gate transport failed')) });
};

const isOutage = (error) => error instanceof StoreError && error.kind === 'unavailable';

test('a gate that fails when delivery says go: the read settles as an outage, no body byte read', async () => {
  const { fake, broker } = brokerOverS3({ [PIECE]: { size: 4096 } });
  const store = workerStoreOver(gatedBy(broker, failingOnGo));
  await assert.rejects(store.readBounded(PIECE, ROOT_MAX, { admit: () => true }), isOutage);
  await assert.rejects(store.get(PIECE), isOutage);
  assert.equal(fake.counters.bytesGenerated, 0);
});

test('a gate that fails before the answer: the read settles as an outage', async () => {
  const { broker } = brokerOverS3({ [PIECE]: { size: 4096 } });
  const store = workerStoreOver(gatedBy(broker, failingAtOnce));
  await assert.rejects(store.readBounded(PIECE, ROOT_MAX), isOutage);
  await assert.rejects(store.get(PIECE), isOutage);
});

/** A frame transport that passes `chunks` chunks and then fails. */
const failingAfter = (chunks) => (framed) => {
  const reader = framed.getReader();
  let passed = 0;
  const pull = async (controller) => {
    if (passed === chunks) throw new Error('the frame transport failed');
    passed += 1;
    const { done, value } = await reader.read();
    if (done) controller.close();
    else controller.enqueue(value);
  };
  return new ReadableStream({ pull }, { highWaterMark: 0 });
};

test('a body that fails on the way: an outage, and the gate ends so the broker stops reading', async () => {
  const { broker, requests } = brokerOverS3({ [PIECE]: { size: 1024 * 1024 } });
  const store = workerStoreOver(bindingOf(broker, failingAfter(2)));
  await assert.rejects(store.readBounded(PIECE, ROOT_MAX), isOutage);
  const request = requests.find((sent) => sent.url.endsWith(PIECE));
  for (let turn = 0; turn < 20 && !request.signal.aborted; turn += 1) await nextTurn();
  assert.equal(request.signal.aborted, true, "the broker's read was aborted");
});

test('Workers of different contracts fail closed with a clear message, never a misread answer', async () => {
  const { fake, broker } = brokerOverS3({ [PIECE]: { size: 1024 } });
  const entry = brokerEntrypoint(() => broker);
  assert.equal(entry.read, undefined, 'the old read method is gone: an old delivery Worker gets no answer to misread');
  const older = { readAnswer: (contract, ...rest) => entry.readAnswer(`${contract}-older`, ...rest) };
  await assert.rejects(workerStoreOver(older).readBounded(PIECE, ROOT_MAX), (error) => {
    assert.ok(error instanceof StoreError && error.kind === 'unavailable', String(error));
    assert.match(error.message, new RegExp(`broker contract .*${BROKER_CONTRACT}.*deploy both Workers`));
    return true;
  });
  const oldBroker = { read: async () => ({ status: 'ok' }) };
  await assert.rejects(workerStoreOver(oldBroker).get(PIECE), { name: 'StoreError', kind: 'unavailable' });
  assert.equal(fake.counters.bytesGenerated, 0);
});
