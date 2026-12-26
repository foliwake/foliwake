// Objects larger than a storage move copies (src/operations/storage-move/records.ts OBJECT_LIMIT): a move holds each
// object whole in memory, so every pass refuses them before it copies anything, also one that appeared since the last
// pass or is larger than its listing says. After the switch such a late object stays behind with a warning.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { copyPass } from '../../dist/operations/storage-move/copy.js';
import { listSource, listTargetOnce } from '../../dist/operations/storage-move/listing.js';
import { readRun } from '../../dist/operations/storage-move/move-runs.js';
import { openMoveStore } from '../../dist/operations/storage-move/move-store.js';
import { IN_FLIGHT_BYTES, OBJECT_LIMIT, OBJECT_TOO_LARGE } from '../../dist/operations/storage-move/records.js';
import { sweep } from '../../dist/operations/storage-move/sweep.js';
import { closeLocalStores } from '../../dist/store/index.js';
import { counting, fill, localPlace, newMove } from './storage-move-helpers.js';

const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'foliwake-storage-limits-')));
after(() => {
  closeLocalStores();
  rmSync(dir, { recursive: true, force: true });
});

const LARGE = 'media/large.fwix';
const SMALL = ['blobs/a', 'blobs/b'];
/** The catalog's part of a sweep, for a site without one. */
const NO_CATALOG = { keepLate: async () => {} };
const QUIET = { progress: () => {}, log: () => {}, settingsFollow: async () => true };
const PASS = { mutable: 'skip', retryDelayMs: 1 };
let placeNo = 0;

/** A local place whose listing also names `extra` objects, and the requests its store got. */
async function placeWith(extra = []) {
  const { place } = await localPlace(dir, `place-${(placeNo += 1)}`);
  const { store, counts } = counting(place.store);
  const listed = { extra };
  async function* list(...args) {
    if (listed.extra.length > 0) yield listed.extra;
    yield* place.admin.list(...args);
  }
  return { place: { store, admin: { ...place.admin, list } }, counts, listed, real: place };
}

async function moveWith(work) {
  const store = openMoveStore(path.join(dir, `state-${(placeNo += 1)}`, 'publisher.sqlite'));
  try {
    await work(store, await newMove(store.ledger));
  } finally {
    store.close();
  }
}

const tooLarge = {
  code: OBJECT_TOO_LARGE,
  message: /^One file is larger than a storage move copies \(268435456 bytes/,
};

describe('objects over the limit of a storage move', () => {
  test('a move copies no object larger than the bytes it may hold', () => {
    assert.equal(OBJECT_LIMIT, IN_FLIGHT_BYTES);
  });

  test('the first pass: refused before any object is read or written', async () => {
    const from = await placeWith([{ key: LARGE, size: OBJECT_LIMIT + 1 }]);
    const to = await placeWith();
    await fill(from.real.store, SMALL);
    await moveWith(async ({ ledger }, move) => {
      await listSource(ledger, move.id, from.place.admin);
      await listTargetOnce(ledger, move.id, to.place.admin);
      await assert.rejects(copyPass(ledger, move.id, from.place, to.place, PASS), tooLarge);
    });
    assert.deepEqual([from.counts.get, to.counts.put], [0, 0]);
  });

  test('a later pass: one that appeared since is refused before that pass copies anything', async () => {
    const from = await placeWith();
    const to = await placeWith();
    await fill(from.real.store, SMALL.slice(0, 1));
    await moveWith(async ({ ledger }, move) => {
      await listSource(ledger, move.id, from.place.admin);
      await listTargetOnce(ledger, move.id, to.place.admin);
      assert.equal((await copyPass(ledger, move.id, from.place, to.place, PASS)).copied, 1);
      await fill(from.real.store, SMALL.slice(1));
      from.listed.extra = [{ key: LARGE, size: OBJECT_LIMIT + 1 }];
      await listSource(ledger, move.id, from.place.admin);
      await assert.rejects(copyPass(ledger, move.id, from.place, to.place, { ...PASS, mutable: 'copy' }), tooLarge);
    });
    assert.equal(to.counts.put, 1, 'only the first pass wrote');
  });

  test('an object of exactly the limit is taken', async () => {
    const from = await placeWith([{ key: LARGE, size: OBJECT_LIMIT }]);
    const to = await placeWith();
    const body = Buffer.from('small after all');
    from.place.store.readWithin = async (_key, maxBytes) => {
      assert.equal(maxBytes, OBJECT_LIMIT);
      return { status: 'ok', body, token: 't', contentType: null };
    };
    await moveWith(async ({ ledger }, move) => {
      await listSource(ledger, move.id, from.place.admin);
      await listTargetOnce(ledger, move.id, to.place.admin);
      assert.equal((await copyPass(ledger, move.id, from.place, to.place, PASS)).copied, 1);
    });
  });

  test('an object larger than its listing says is refused without being read', async () => {
    const from = await placeWith([{ key: LARGE, size: 10 }]);
    const to = await placeWith();
    const asked = [];
    from.place.store.readWithin = async (_key, maxBytes) => {
      asked.push(maxBytes);
      return { status: 'larger', size: OBJECT_LIMIT + 1 };
    };
    await moveWith(async ({ ledger }, move) => {
      await listSource(ledger, move.id, from.place.admin);
      await listTargetOnce(ledger, move.id, to.place.admin);
      await assert.rejects(copyPass(ledger, move.id, from.place, to.place, PASS), { code: OBJECT_TOO_LARGE });
    });
    assert.deepEqual([asked, to.counts.put], [[10], 0]);
  });

  test('after the switch: an object of that size copied before this limit does not hold up the sweep', async () => {
    const from = await placeWith([{ key: LARGE, size: OBJECT_LIMIT + 1 }]);
    const to = await placeWith();
    await fill(from.real.store, SMALL);
    await moveWith(async (store, move) => {
      await listSource(store.ledger, move.id, from.place.admin);
      await listTargetOnce(store.ledger, move.id, to.place.admin);
      await store.ledger.markCopied(move.id, LARGE, { size: OBJECT_LIMIT + 1, sha256: 'a'.repeat(64), wrote: true });
      await store.ledger.markVerified(move.id, LARGE);
      const places = { from: from.place, to: to.place };
      await sweep({ store, run: move, ports: QUIET, ...places, pass: { retryDelayMs: 1 }, catalog: NO_CATALOG });
      assert.deepEqual(readRun(store.db, move.id).warnings, []);
      const verified = await store.ledger.objectsIn(move.id, 'verified', '', 10);
      assert.deepEqual(
        verified.map(({ key }) => key),
        [...SMALL, LARGE],
      );
    });
  });

  test('after the switch: a late large object stays behind with a warning, a small one is copied', async () => {
    const from = await placeWith([{ key: LARGE, size: OBJECT_LIMIT + 1 }]);
    const to = await placeWith();
    await fill(from.real.store, SMALL);
    const logged = [];
    const ports = { ...QUIET, log: (line) => logged.push(line) };
    await moveWith(async (store, move) => {
      await listTargetOnce(store.ledger, move.id, to.place.admin);
      const places = { from: from.place, to: to.place };
      await sweep({ store, run: move, ports, ...places, pass: { retryDelayMs: 1 }, catalog: NO_CATALOG });
      const { warnings } = readRun(store.db, move.id);
      assert.deepEqual(
        warnings.map(({ code }) => code),
        ['STORAGE_MOVE_LATE_LARGE_FILE'],
      );
    });
    assert.ok(logged.some((line) => line.includes(LARGE)));
    for (const key of SMALL) assert.equal((await to.real.store.get(key)).status, 'ok', key);
  });
});
