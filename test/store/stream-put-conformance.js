// The streaming put contract (file-layer §6.2, putStreamCreateOnly), shared by every store that has it: size,
// SHA-256, visibility only after the whole body, create-only with the body cancelled, and bodies larger than one
// filesystem chunk (4 MiB) read back whole and by range. `ctx()` returns { store } once the suite's `before` ran.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { test } from 'node:test';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** `bytes` as a stream of pieces; `cancelled` turns true when a reader cancels it. */
export function streamOf(bytes, { piece = 64 * 1024, failAt = null } = {}) {
  let offset = 0;
  const state = { cancelled: false, pulled: 0 };
  const stream = new ReadableStream({
    pull(controller) {
      if (failAt !== null && offset >= failAt) throw new Error('the source broke');
      if (offset >= bytes.byteLength) return controller.close();
      const end = Math.min(bytes.byteLength, offset + piece, failAt ?? Infinity);
      controller.enqueue(new Uint8Array(bytes.subarray(offset, end)));
      state.pulled += end - offset;
      offset = end;
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { stream, state };
}

async function bytesOf(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function readRange(store, key, range) {
  const opened = await store.getStream(key, { range });
  assert.equal(opened.status, 'ok', JSON.stringify(opened));
  return { ...opened, body: await bytesOf(opened.stream) };
}

const options = (bytes, extra = {}) => ({
  bytes: bytes.byteLength,
  sha256: sha256(bytes),
  contentType: 'audio/mpeg',
  ...extra,
});

/** Asserts that `key` holds nothing (get and head). */
async function assertAbsent(store, key) {
  assert.deepEqual(await store.get(key), { status: 'missing' }, `${key} must not be visible`);
  if (store.head) assert.deepEqual(await store.head(key), { status: 'missing' });
}

/**
 * `ranges`/`types`: whether the store answers ranges and keeps content types (a fake S3 endpoint does neither).
 * `readsBeforeExists`: an S3 store answers a conditional PUT after it received the body, so the body of an existing
 * key may be read to its end rather than cancelled; nothing is stored either way.
 */
export function defineStreamPutConformance(
  ctx,
  { prefix = 'stream-put/', large = 9 * 1024 * 1024 + 3, ranges = true, types = true, readsBeforeExists = false } = {},
) {
  let n = 0;
  const key = (name) => `${prefix}${process.pid}-${Date.now()}-${++n}/${name}`;

  test('S1 a body with its declared size and SHA-256 is created, with its type', async () => {
    const { store } = ctx();
    const bytes = randomBytes(100_000);
    const k = key('small.mp3');
    const result = await store.putStreamCreateOnly(k, streamOf(bytes).stream, options(bytes));
    assert.equal(result.status, 'created');
    assert.equal(typeof result.token, 'string');
    const got = await store.get(k);
    assert.ok(got.body.equals(bytes));
    if (types) assert.equal(got.contentType, 'audio/mpeg');
  });

  test('S2 an existing key answers exists, cancels the body and keeps the object', async () => {
    const { store } = ctx();
    const first = randomBytes(1000);
    const k = key('exists.mp3');
    assert.equal((await store.putCreateOnly(k, first, 'audio/mpeg')).status, 'created');
    const other = randomBytes(5000);
    const { stream, state } = streamOf(other);
    assert.deepEqual(await store.putStreamCreateOnly(k, stream, options(other)), { status: 'exists' });
    const released = state.cancelled || (readsBeforeExists && state.pulled === other.byteLength);
    assert.ok(released, 'the body is cancelled (or, over S3, read to its end)');
    assert.ok((await store.get(k)).body.equals(first));
  });

  for (const [name, change] of [
    ['shorter than declared', (bytes) => ({ bytes: bytes.byteLength + 1 })],
    ['longer than declared', (bytes) => ({ bytes: bytes.byteLength - 1 })],
    ['other than its declared SHA-256', () => ({ sha256: 'f'.repeat(64) })],
  ]) {
    test(`S3 a body ${name} fails the call and leaves no object`, async () => {
      const { store } = ctx();
      const bytes = randomBytes(300_000);
      const k = key('mismatch.mp3');
      await assert.rejects(
        store.putStreamCreateOnly(k, streamOf(bytes).stream, options(bytes, change(bytes))),
        (error) => {
          assert.equal(error.name, 'StoreError');
          assert.equal(error.kind, 'unavailable', error.message);
          return true;
        },
      );
      await assertAbsent(store, k);
    });
  }

  test('S4 a body whose stream breaks fails the call and leaves no object', async () => {
    const { store } = ctx();
    const bytes = randomBytes(large);
    const k = key('broken.mp3');
    const { stream } = streamOf(bytes, { failAt: Math.floor(large / 2) });
    await assert.rejects(store.putStreamCreateOnly(k, stream, options(bytes)), (error) => {
      assert.equal(error.name, 'StoreError');
      assert.equal(error.kind, 'unavailable', error.message);
      return true;
    });
    await assertAbsent(store, k);
  });

  test('S5 a large body is created and reads back whole, by head and by range', async () => {
    const { store } = ctx();
    const bytes = randomBytes(large);
    const k = key('large.mp3');
    assert.equal(
      (await store.putStreamCreateOnly(k, streamOf(bytes, { piece: 1_000_003 }).stream, options(bytes))).status,
      'created',
    );
    const head = await store.head(k);
    assert.deepEqual(
      { ...head, contentType: types ? head.contentType : 'audio/mpeg' },
      { status: 'ok', size: bytes.byteLength, contentType: 'audio/mpeg' },
    );
    assert.ok((await store.get(k)).body.equals(bytes), 'get');
    const whole = await readRange(store, k, undefined);
    assert.ok(whole.body.equals(bytes), 'getStream');
    assert.equal(whole.size, bytes.byteLength);
    if (!ranges) return;
    const start = 4 * 1024 * 1024 - 10;
    const end = 8 * 1024 * 1024 + 10;
    const part = await readRange(store, k, `bytes=${start}-${end}`);
    assert.ok(part.body.equals(bytes.subarray(start, end + 1)), 'a range across chunk boundaries');
    assert.equal(part.contentRange, `bytes ${start}-${end}/${bytes.byteLength}`);
    const tail = await readRange(store, k, 'bytes=-5');
    assert.ok(tail.body.equals(bytes.subarray(-5)));
    assert.deepEqual(await store.getStream(k, { range: `bytes=${large}-` }), {
      status: 'unsatisfiable',
      totalSize: large,
    });
  });

  test('S6 a second large body under a created key answers exists and leaves the first', async () => {
    const { store } = ctx();
    const bytes = randomBytes(large);
    const k = key('twice.mp3');
    assert.equal((await store.putStreamCreateOnly(k, streamOf(bytes).stream, options(bytes))).status, 'created');
    const other = randomBytes(large);
    assert.deepEqual(await store.putStreamCreateOnly(k, streamOf(other).stream, options(other)), { status: 'exists' });
    assert.ok((await store.get(k)).body.equals(bytes));
  });

  test('S7 an empty body is an object of no bytes', async () => {
    const { store } = ctx();
    const k = key('empty.bin');
    const empty = Buffer.alloc(0);
    assert.equal((await store.putStreamCreateOnly(k, streamOf(empty).stream, options(empty))).status, 'created');
    assert.equal((await store.get(k)).body.byteLength, 0);
  });

  test('S8 declarations a body cannot be held to are refused before anything is read', async () => {
    const { store } = ctx();
    const bytes = randomBytes(10);
    for (const bad of [{ bytes: -1 }, { bytes: 1.5 }, { sha256: 'ABC' }, { sha256: 'A'.repeat(64) }]) {
      const { stream, state } = streamOf(bytes);
      await assert.rejects(store.putStreamCreateOnly(key('bad.bin'), stream, options(bytes, bad)), TypeError);
      assert.equal(stream.locked, false, 'nobody reads the body');
      assert.equal(state.cancelled, false);
    }
  });
}
