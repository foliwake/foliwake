// Cancellation around a caller's admission (store/types.ts): a read cancelled before its admission is not
// admitted, and one cancelled by the admission callback itself, which then answers true, materializes nothing.
// Through the shared read of a streaming store, the memory store and the filesystem store (SQLite, inline and
// streamed). And a damaged streamed size in SQLite is an integrity failure that never reaches admission.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, afterEach, beforeEach, describe, test } from 'node:test';

import { resetInstrumentation, setInstrumentation } from '@foliwake/versioned-repository/instrumentation';
import { createMemoryStore, readBounded } from '@foliwake/versioned-repository/store';
import { DATABASE_FILE, createFilesystemStore } from '@foliwake/versioned-repository/store/filesystem';

import { assertsAbortInsideAdmission } from './bounded-admission-cases.js';
import { streamOf } from './stream-put-conformance.js';

const KiB = 1024;
const MiB = 1024 * KiB;
const CEILING = 8 * MiB;

const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'foliwake-admission-cancel-')));
const opened = [];
after(() => {
  for (const store of opened) store.close();
  rmSync(base, { recursive: true, force: true });
});

let n = 0;
function freshFilesystem() {
  const root = path.join(base, `root-${++n}`);
  const store = createFilesystemStore({ root });
  opened.push(store);
  return { root, store };
}

let counters;
beforeEach(() => {
  counters = {};
  const count = (name, value = 1) => {
    counters[name] = (counters[name] ?? 0) + value;
  };
  setInstrumentation({ count, countAccess() {} });
});
afterEach(() => resetInstrumentation());

const selectedBytes = () =>
  (counters['store.filesystem.bounded.inline-bytes'] ?? 0) + (counters['store.filesystem.bounded.chunk-bytes'] ?? 0);

/**
 * A streaming store with one object of `size` bytes, counting what its stream gave and its cancellations.
 * `onSize` runs when the reader first learns the size: after the answer, before admission.
 */
function streamingStore(size, { onSize = () => {} } = {}) {
  const meter = { given: 0, cancels: 0 };
  const getStream = async () => {
    const source = {
      pull(controller) {
        meter.given += size;
        controller.enqueue(new Uint8Array(size));
        controller.close();
      },
      cancel: () => void (meter.cancels += 1),
    };
    const stream = new ReadableStream(source, { highWaterMark: 0 });
    const opened = { status: 'ok', stream, token: '"t"', contentRange: null, contentType: null };
    return Object.defineProperty(opened, 'size', { enumerable: true, get: () => (onSize(), size) });
  };
  return { store: { getStream }, meter };
}

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

describe('the shared read of a streaming store', () => {
  test('an admission that cancels its own read: the stream is cancelled unread', async () => {
    const { store, meter } = streamingStore(4 * KiB);
    await assertsAbortInsideAdmission(store, 'k', CEILING);
    await nextTurn();
    assert.deepEqual(meter, { given: 0, cancels: 1 });
  });

  test('a read cancelled between the answer and its admission: never admitted, the stream cancelled', async () => {
    const reading = new AbortController();
    const { store, meter } = streamingStore(4 * KiB, { onSize: () => reading.abort() });
    const asked = [];
    const admit = (size) => asked.push(size) > 0;
    const read = readBounded(store, 'k', CEILING, { signal: reading.signal, admit });
    await assert.rejects(read, { name: 'StoreError', kind: 'unavailable' });
    await nextTurn();
    assert.deepEqual([asked, meter], [[], { given: 0, cancels: 1 }]);
  });
});

describe('native bounded reads', () => {
  test('the memory store: an admission that cancels its own read copies nothing', async () => {
    const store = createMemoryStore();
    const bytes = randomBytes(64 * KiB);
    await store.putCreateOnly('k', bytes);
    const copies = [];
    const from = Buffer.from;
    Buffer.from = (value, ...rest) => {
      const copy = from.call(Buffer, value, ...rest);
      copies.push(copy.byteLength);
      return copy;
    };
    try {
      await assertsAbortInsideAdmission(store, 'k', CEILING);
    } finally {
      Buffer.from = from;
    }
    assert.ok(!copies.includes(bytes.byteLength), 'the object was never copied');
  });

  for (const [shape, size, put] of [
    ['an inline row', 64 * KiB, (store, key, bytes) => store.putCreateOnly(key, bytes)],
    ['a streamed body', 5 * MiB, putStreamed],
  ]) {
    test(`SQLite, ${shape}: an admission that cancels its own read selects no byte`, async () => {
      const { store } = freshFilesystem();
      await put(store, 'k', randomBytes(size));
      await assertsAbortInsideAdmission(store, 'k', CEILING);
      assert.equal(selectedBytes(), 0);
    });
  }

  test('SQLite: a damaged streamed size is an integrity failure, never admitted', async () => {
    const { root, store } = freshFilesystem();
    await putStreamed(store, 'k', randomBytes(5 * MiB));
    const db = new DatabaseSync(path.join(root, DATABASE_FILE));
    opened.push({ close: () => db.close() });
    for (const damaged of [-123, -1]) {
      db.prepare('UPDATE streamed SET size = ? WHERE key = ?').run(damaged, 'k');
      const asked = [];
      const read = readBounded(store, 'k', CEILING, { admit: (bytes) => asked.push(bytes) > 0 });
      await assert.rejects(read, { name: 'StoreError', kind: 'integrity' });
      assert.deepEqual([asked, selectedBytes()], [[], 0]);
    }
  });
});

function putStreamed(store, key, bytes) {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return store.putStreamCreateOnly(key, streamOf(bytes).stream, { bytes: bytes.byteLength, sha256 });
}
