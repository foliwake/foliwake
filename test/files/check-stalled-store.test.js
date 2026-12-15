// A store whose stream stalls while an indexed file in it is checked (src/files/upload/stored.ts, check-pool/): the
// deadline or the caller's signal cancels the read that waits, whichever of the check's reads it is, and the next check
// starts only after that. So stalled reads never pile up, and none runs outside the pool.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { createMemoryStore } from '@foliwake/versioned-repository/store';

import { CheckPool } from '../../dist/files/check-pool/pool.js';
import { fileKindById } from '../../dist/files/kinds.js';
import { declaredBlobOf } from '../../dist/files/pointed.js';
import { storedState } from '../../dist/files/upload/stored.js';
import { FWIX_TYPE, indexedFile } from './indexed-helpers.js';
import { sha256Of } from './upload-helpers.js';

const T = { timeout: 60_000 };
const kind = fileKindById('indexed');

let good;
let file;
before(async () => {
  good = await indexedFile();
  file = declaredBlobOf({ sha256: sha256Of(good), bytes: good.length, type: FWIX_TYPE }, kind, kind.formats[0]);
});

/** The reads of one check, in order: the object hashed whole, its head, its first window. */
const READS = { hash: 1, head: 2, window: 3 };

/** How long the store takes to end a cancelled read: the read counts as open until then. */
const CLEAN_UP_MS = 300;

/**
 * A store with the file, whose stream number `stalls` of each check gives one byte and then nothing more. A cancelled
 * stream ends its read after CLEAN_UP_MS, and then fails its cancellation when `failing`.
 */
async function stallingStore(stalls, { failing = false } = {}) {
  const store = createMemoryStore();
  await store.putCreateOnly(file.key, good, FWIX_TYPE);
  const seen = { open: 0, most: 0, stalled: 0, withoutSignal: 0 };
  let read = 0;
  async function getStream(key, options = {}) {
    if (key !== file.key) return store.getStream(key, options);
    read += 1;
    if (!options.signal) seen.withoutSignal += 1;
    const answer = await store.getStream(key, options);
    if (read < stalls) return answer;
    read = 0; // the next stream belongs to the next check
    seen.open += 1;
    seen.stalled += 1;
    seen.most = Math.max(seen.most, seen.open);
    const stream = new ReadableStream({
      start: (controller) => controller.enqueue(new Uint8Array(1)),
      async cancel() {
        await sleep(CLEAN_UP_MS);
        seen.open -= 1;
        if (failing) throw new Error('the cancellation failed');
      },
    });
    return { ...answer, stream };
  }
  return { store: { ...store, getStream }, seen };
}

async function withPool(options, work) {
  const pool = new CheckPool(options);
  try {
    await work(pool);
  } finally {
    await pool.close();
  }
}

async function until(condition) {
  for (let i = 0; i < 400 && !condition(); i += 1) await sleep(10);
  assert.ok(condition(), 'the condition was not met in time');
}

for (const [name, stalls] of Object.entries(READS)) {
  test(`the deadline cancels a stalled read (${name}); reads never pile up`, T, async () => {
    const { store, seen } = await stallingStore(stalls);
    await withPool({ threads: 1, deadlineMs: 600 }, async (pool) => {
      const checks = [1, 2, 3].map(() => storedState(store, file, false, { pool }));
      const outcomes = await Promise.all(checks.map((each) => each.catch((error) => error.code)));
      assert.deepEqual(outcomes, Array(3).fill('FILE_CHECK_TIMEOUT'));
      await until(() => seen.open === 0);
    });
    assert.deepEqual(seen, { open: 0, most: 1, stalled: 3, withoutSignal: 0 });
    assert.equal((await store.head(`file-facts/v1/${file.sha256}.json`)).status, 'missing');
  });

  test(`an abort cancels a stalled read (${name}), and the slot is free again`, T, async () => {
    const { store, seen } = await stallingStore(stalls);
    await withPool({ threads: 1 }, async (pool) => {
      for (let round = 1; round <= 2; round += 1) {
        const controller = new AbortController();
        const gone = new Error('the client went away');
        const check = assert.rejects(storedState(store, file, false, { pool, signal: controller.signal }), gone);
        await until(() => seen.stalled === round);
        controller.abort(gone);
        await check;
        assert.equal(seen.open, 1, 'the caller is told before the read has ended');
        await until(() => seen.open === 0);
      }
    });
    assert.equal(seen.most, 1);
  });
}

test('a cancellation that fails keeps neither the slot nor an unhandled error', T, async () => {
  const unhandled = [];
  const note = (error) => unhandled.push(error);
  process.on('unhandledRejection', note);
  try {
    const { store, seen } = await stallingStore(READS.window, { failing: true });
    await withPool({ threads: 1, deadlineMs: 600 }, async (pool) => {
      for (let round = 1; round <= 2; round += 1) {
        await assert.rejects(storedState(store, file, false, { pool }), { code: 'FILE_CHECK_TIMEOUT' });
      }
      await until(() => seen.open === 0);
    });
    assert.deepEqual([seen.most, seen.stalled], [1, 2]);
    await sleep(50);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', note);
  }
});

test('a slot is not free while a read that ignores the signal goes on', T, async () => {
  let finish;
  const source = { size: 100, readInto: () => new Promise((resolve) => (finish = resolve)) };
  const script = new URL('./check-thread-fake.mjs', import.meta.url);
  await withPool({ threads: 1, deadlineMs: 400, script }, async (pool) => {
    const check = (each) => pool.check({ ext: '.fwix', label: 'pass', whenBusy: 'wait', source: each });
    await assert.rejects(check(source), { code: 'FILE_CHECK_TIMEOUT' });
    let started = false;
    const next = check({
      size: 100,
      async readInto(_offset, target) {
        started = true;
        target.fill(0);
      },
    });
    await sleep(300);
    assert.equal(started, false, 'the next check waits for the read');
    finish();
    assert.deepEqual(await next, { ok: true });
  });
});
