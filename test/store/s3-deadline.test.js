// The caller's deadline on the S3 adapter's get, putCreateOnly and putIfMatch (store contract, StoreCallOptions): no
// attempt starts after it, a throttled call stops waiting at it, and the attempt in flight ends at it, its response
// body included. A write ended so is ambiguous; one never sent is unavailable. Then a catalog commit over a store that
// throttles every write: its ordinary calls stop at the ordinary deadline, and the reconciliation keeps its reserve.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { StoreError } from '@foliwake/versioned-repository/store';
import { createS3Store } from '@foliwake/versioned-repository/store/s3';

import { newItemId, newRequestId, requestTime } from '../../dist/catalog/index.js';
import { openCatalog } from '../../dist/catalog/journal/catalog.js';
import { fakeS3 } from './fake-s3.js';

const T = { timeout: 30_000 };
const kindOf = (kind) => (error) => error instanceof StoreError && error.kind === kind;

/** A store whose requests all hang until their signal aborts; `bodyHangs`: the headers come, the body never ends. */
function hangingStore({ bodyHangs = false } = {}) {
  const seen = { requests: 0 };
  const fetch = async (request) => {
    seen.requests += 1;
    if (bodyHangs) {
      const body = new ReadableStream({
        start(controller) {
          request.signal.addEventListener('abort', () => controller.error(request.signal.reason), { once: true });
        },
      });
      return new Response(body, { status: 200, headers: { etag: '"x"' } });
    }
    return new Promise((_, reject) => {
      request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true });
    });
  };
  const options = { endpoint: 'http://fake-s3.test', bucket: 'b', accessKeyId: 'id', secretAccessKey: 'secret' };
  return { store: createS3Store({ ...options, fetch, timeoutMs: 20_000 }), seen };
}

test('a deadline already passed sends nothing: unavailable', T, async () => {
  const fake = fakeS3();
  const store = createS3Store({ ...fake.options });
  const signal = AbortSignal.abort();
  await assert.rejects(store.get('k', { signal }), kindOf('unavailable'));
  await assert.rejects(store.putCreateOnly('k', Buffer.from('x'), 'text/plain', { signal }), kindOf('unavailable'));
  await assert.rejects(store.putIfMatch('k', Buffer.from('x'), '"t"', 'text/plain', { signal }), kindOf('unavailable'));
  assert.equal(fake.state.requests, 0);
});

test('a write in flight at the deadline is ambiguous; a read is unavailable; both end at it', T, async () => {
  for (const call of [
    (store, signal) => store.putCreateOnly('k', Buffer.from('x'), 'text/plain', { signal }),
    (store, signal) => store.putIfMatch('k', Buffer.from('x'), '"t"', 'text/plain', { signal }),
  ]) {
    const { store } = hangingStore();
    const started = Date.now();
    await assert.rejects(call(store, AbortSignal.timeout(150)), kindOf('ambiguous'));
    assert.ok(Date.now() - started < 1_000, 'it ended at the deadline, not at the request timeout');
  }
  const { store } = hangingStore();
  await assert.rejects(store.get('k', { signal: AbortSignal.timeout(150) }), kindOf('unavailable'));
});

test('a response body that never ends is ended by the deadline', T, async () => {
  const { store } = hangingStore({ bodyHangs: true });
  const started = Date.now();
  await assert.rejects(store.get('k', { signal: AbortSignal.timeout(150) }), kindOf('unavailable'));
  assert.ok(Date.now() - started < 1_000);
});

test('a throttled call stops waiting at the deadline and sends no attempt after it', T, async () => {
  const fake = fakeS3({ throttle: 1_000 });
  const store = createS3Store({ ...fake.options, throttleRetries: 50, throttleDelayMs: 100 });
  const started = Date.now();
  await assert.rejects(
    store.putCreateOnly('k', Buffer.from('x'), 'text/plain', { signal: AbortSignal.timeout(250) }),
    kindOf('unavailable'),
  );
  const took = Date.now() - started;
  assert.ok(took < 800, `${took} ms`);
  const sent = fake.state.requests;
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(fake.state.requests, sent, 'nothing was sent after the deadline');
});

test('a call without a signal answers as before', T, async () => {
  const fake = fakeS3();
  const store = createS3Store({ ...fake.options });
  assert.equal((await store.putCreateOnly('k', Buffer.from('x'))).status, 'created');
  assert.equal((await store.get('k')).status, 'ok');
});

test(
  'a commit whose writes are throttled: ordinary calls stop at the deadline, the reserve stays whole',
  T,
  async () => {
    const fake = fakeS3();
    const store = createS3Store({ ...fake.options, throttleRetries: 1_000, throttleDelayMs: 50 });
    const scope = { org: 'default', site: 'throttled' };
    const budgets = { commitMs: 1_500, reserveMs: 400, backoffMs: 1, backoffMaxMs: 5 };
    fake.state.override = (method, key) => (method === 'PUT' && key.includes('genesis') ? { status: 429 } : null);
    const create = {
      op: 'item.create',
      item: newItemId(scope),
      kind: 'image',
      path: 'a/b',
      title: 'A',
      version: { sha256: 'a'.repeat(64), ext: 'png', bytes: 1, class: 'private' },
    };
    const started = Date.now();
    const commit = openCatalog({ store, scope, budgets }).commit({
      id: newRequestId(requestTime(new Date())),
      by: 'acct_0123456789abcdef',
      changes: [create],
    });
    await assert.rejects(commit, (error) => {
      assert.equal(error.code, 'CATALOG_BUSY');
      assert.equal(error.details.submitted, false);
      return true;
    });
    const took = Date.now() - started;
    assert.ok(took >= budgets.commitMs - budgets.reserveMs - 50, `${took} ms: ran until the ordinary deadline`);
    assert.ok(took < budgets.commitMs + 200, `${took} ms: done by the absolute deadline`);
  },
);

test('a deadline that passes while the request is signed sends nothing: unavailable', T, async () => {
  const fake = fakeS3();
  const store = createS3Store({ ...fake.options });
  const controller = new AbortController();
  const writing = store.putCreateOnly('k', Buffer.from('x'), 'text/plain', { signal: controller.signal });
  controller.abort();
  await assert.rejects(writing, kindOf('unavailable'));
  assert.equal(fake.state.requests, 0, 'the fetch was never called');
});

test(
  'a deadline that passes between signing and dispatch sends nothing, at every point of that interval',
  T,
  async () => {
    const { AwsClient } = await import('aws4fetch');
    const original = AwsClient.prototype.sign;
    try {
      for (let depth = 0; depth < 40; depth += 1) {
        const fake = fakeS3();
        // A transport that refuses a request already aborted, as the platform's fetch does.
        const dispatched = { aborted: 0 };
        const fetch = (request) => {
          if (!request.signal.aborted) return fake.fetch(request);
          dispatched.aborted += 1;
          return Promise.reject(new DOMException('This operation was aborted', 'AbortError'));
        };
        const store = createS3Store({ ...fake.options, fetch });
        const controller = new AbortController();
        AwsClient.prototype.sign = async function sign(...args) {
          const signed = await original.apply(this, args);
          let later = Promise.resolve();
          for (let hop = 0; hop < depth; hop += 1) later = later.then(() => undefined);
          void later.then(() => controller.abort());
          return signed;
        };
        const writing = store.putCreateOnly('k', Buffer.from('x'), 'text/plain', { signal: controller.signal });
        const outcome = await writing.then(
          (result) => result.status,
          (error) => error.kind,
        );
        assert.equal(
          dispatched.aborted,
          0,
          `abort after ${depth} hops: an aborted request was handed to the transport`,
        );
        assert.notEqual(outcome, 'ambiguous', `abort after ${depth} hops: never sent, so never ambiguous`);
      }
    } finally {
      AwsClient.prototype.sign = original;
    }
  },
);
