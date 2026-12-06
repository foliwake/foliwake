// The check of a storage move (src/operations/storage-move/verify.ts) and its limits: a target object that
// differs from what was copied is found by its SHA-256; one the move wrote is copied again, one the target held
// before the move is never replaced; objects larger than the target takes are refused before any write.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { closeLocalStores } from '../../dist/store/index.js';
import { checkObjectLimits, listSource, listTargetOnce } from '../../dist/operations/storage-move/listing.js';
import { copyPass } from '../../dist/operations/storage-move/copy.js';
import { verifyPass } from '../../dist/operations/storage-move/verify.js';
import { transferObject } from '../../dist/operations/storage-move/transfer.js';
import {
  LOCAL_OBJECT_LIMIT,
  OBJECT_TOO_LARGE,
  S3_OBJECT_LIMIT,
  TARGET_CONFLICT,
  VERIFY_FAILED,
} from '../../dist/operations/storage-move/records.js';
import { s3Environment } from '../store/helpers.js';
import {
  BLOB_KEYS,
  allocationMeter,
  changingBeforeRead,
  assertSameObjects,
  bodyOf,
  fill,
  localPlace,
  moveAll,
  newMove,
  openLedger,
  s3Place,
  sha256,
} from './storage-move-helpers.js';

const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'foliwake-storage-verify-')));
let dbNo = 0;
const ledgerOf = () => openLedger(path.join(dir, `state-${(dbNo += 1)}`, 'publisher.sqlite'));
const KEYS = BLOB_KEYS.slice(0, 40);
const BAD_KEY = KEYS[7];

// Probed before any test runs: the local tests keep the event loop busy enough to time the probe out.
const env = await s3Environment();

after(() => {
  closeLocalStores();
  rmSync(dir, { recursive: true, force: true });
});

async function copyOnly(ledger, moveId, from, to, options = {}) {
  await listSource(ledger, moveId, from.admin);
  await listTargetOnce(ledger, moveId, to.admin);
  return copyPass(ledger, moveId, from, to, { mutable: 'copy', retryDelayMs: 1, ...options });
}

/** The move wrote an object, then it went bad in the target: the check copies it again. */
async function corruptedCopyIsReplaced(from, to) {
  await fill(from.store, KEYS);
  const { ledger, close } = ledgerOf();
  const move = await newMove(ledger);
  await copyOnly(ledger, move.id, from, to);
  await to.admin.remove([BAD_KEY]);
  await to.store.putCreateOnly(BAD_KEY, Buffer.from('not the bytes that were copied'));
  await to.admin.remove([KEYS[9]]);

  const checked = await verifyPass(ledger, move.id, from, to, { retryDelayMs: 1 });
  assert.deepEqual([checked.verified, checked.recopied], [KEYS.length, 2], 'the bad and the lost object');
  await assertSameObjects(from, to, KEYS);
  close();
}

describe('the check on local disk', () => {
  test('an object the move wrote that differs in the target is found and copied again', async () => {
    await corruptedCopyIsReplaced((await localPlace(dir, 'bad-from')).place, (await localPlace(dir, 'bad-to')).place);
  });

  test('an object the target held before the move that differs fails the check and stays as it was', async () => {
    const from = (await localPlace(dir, 'old-from')).place;
    const to = (await localPlace(dir, 'old-to')).place;
    await fill(from.store, KEYS);
    const theirs = Buffer.from('the old copy holds other bytes here');
    await to.store.putCreateOnly(BAD_KEY, theirs);
    await to.store.putCreateOnly(KEYS[3], bodyOf(KEYS[3]));
    const { ledger, close } = ledgerOf();
    const move = await newMove(ledger, { ontoPrevious: true });

    const copy = await copyOnly(ledger, move.id, from, to);
    assert.equal(copy.wrote, KEYS.length - 2, 'objects already there are not counted as written');
    const failure = await verifyPass(ledger, move.id, from, to, { retryDelayMs: 1 }).catch((error) => error);
    assert.equal(failure.code, VERIFY_FAILED);
    assert.equal(failure.retryable, true);
    assert.doesNotMatch(failure.message, /blobs|old-to/, 'no key or path in the message');
    assert.equal(sha256((await to.store.get(BAD_KEY)).body), sha256(theirs), 'never overwritten');
    const same = (await ledger.objectsIn(move.id, 'verified', '', 100)).find((o) => o.key === KEYS[3]);
    assert.deepEqual([same?.preexisting, same?.wrote], [true, false], 'an equal old object is kept, not ours');
    close();
  });
});

describe('objects the target held before the move', () => {
  const REF = 'refs/live.json';
  const theirs = Buffer.from('{"release":"old copy"}');

  async function placesWithOldRef(name) {
    const from = (await localPlace(dir, `${name}-from`)).place;
    const to = (await localPlace(dir, `${name}-to`)).place;
    await fill(from.store, [...KEYS.slice(0, 5), REF]);
    await to.store.putCreateOnly(REF, theirs);
    return { from, to };
  }

  test('a key only the target had, which the source shows in a later pass, stays the target’s', async () => {
    const from = (await localPlace(dir, 'late-from')).place;
    const to = (await localPlace(dir, 'late-to')).place;
    await fill(from.store, KEYS.slice(0, 5));
    const old = Buffer.from('the old copy has its own late object');
    await to.store.putCreateOnly('blobs/late', old);
    const { ledger, close } = ledgerOf();
    const move = await newMove(ledger, { ontoPrevious: true });
    await copyOnly(ledger, move.id, from, to);
    await from.store.putCreateOnly('blobs/late', Buffer.from('the source writes it later'));
    await listSource(ledger, move.id, from.admin);
    const copy = await copyPass(ledger, move.id, from, to, { mutable: 'copy', retryDelayMs: 1 });
    assert.equal(copy.wrote, 0, 'not claimed as written by the move');
    const row = (await ledger.objectsIn(move.id, 'copied', '', 100)).find((o) => o.key === 'blobs/late');
    assert.deepEqual([row?.preexisting, row?.wrote], [true, false]);
    const failure = await verifyPass(ledger, move.id, from, to, { retryDelayMs: 1 }).catch((error) => error);
    assert.equal(failure.code, VERIFY_FAILED);
    assert.equal(sha256((await to.store.get('blobs/late')).body), sha256(old), 'never deleted or replaced');
    close();
  });

  test('a differing ref the target held is a conflict and is not replaced', async () => {
    const { from, to } = await placesWithOldRef('ref-conflict');
    const { ledger, close } = ledgerOf();
    const move = await newMove(ledger);
    const failure = await copyOnly(ledger, move.id, from, to).catch((error) => error);
    assert.equal(failure.code, TARGET_CONFLICT);
    assert.equal(failure.retryable, false);
    assert.equal(sha256((await to.store.get(REF)).body), sha256(theirs));
    close();
  });

  test('the target named as this site’s own old copy may have its refs brought up to date', async () => {
    const { from, to } = await placesWithOldRef('ref-own');
    const { ledger, close } = ledgerOf();
    const move = await newMove(ledger, { ontoPrevious: true });
    const options = { ownPreviousCopy: true, retryDelayMs: 1 };
    await copyOnly(ledger, move.id, from, to, options);
    const checked = await verifyPass(ledger, move.id, from, to, options);
    assert.equal(checked.verified, 6);
    await assertSameObjects(from, to, [REF]);
    const row = (await ledger.objectsIn(move.id, 'verified', '', 100)).find((o) => o.key === REF);
    assert.deepEqual([row?.preexisting, row?.wrote], [true, false], 'still the old copy’s, not the move’s');
    close();
  });

  test('a ref the target held that changes before the check is not replaced by the check', async () => {
    const from = (await localPlace(dir, 'ref-late-from')).place;
    const to = (await localPlace(dir, 'ref-late-to')).place;
    await fill(from.store, [REF]);
    await to.store.putCreateOnly(REF, (await from.store.get(REF)).body);
    const { ledger, close } = ledgerOf();
    const move = await newMove(ledger);
    await copyOnly(ledger, move.id, from, to);
    const there = await to.store.get(REF);
    await to.store.putIfMatch(REF, theirs, there.token);
    const failure = await verifyPass(ledger, move.id, from, to, { retryDelayMs: 1 }).catch((error) => error);
    assert.equal(failure.code, TARGET_CONFLICT);
    assert.equal(sha256((await to.store.get(REF)).body), sha256(theirs));
    close();
  });
});

/** Copied objects of 10 bytes become 400 in the target between the check's size lookup and its read. */
async function targetGrowingBeforeTheRead(from, to) {
  const keys = KEYS.slice(10, 18);
  await fill(from.store, keys, () => Buffer.alloc(10, 1));
  const { ledger, close } = ledgerOf();
  const move = await newMove(ledger);
  await copyOnly(ledger, move.id, from, to);
  async function grow(key) {
    await to.admin.remove([key]);
    await to.store.putCreateOnly(key, Buffer.alloc(400, 9));
  }
  const metered = allocationMeter();
  const source = { ...from, store: metered.store('from', from.store) };
  const target = { ...to, store: metered.store('to', changingBeforeRead(to.store, grow)) };
  const checked = await verifyPass(metered.ledger(ledger), move.id, source, target, { budgetBytes: 1000 });
  assert.deepEqual([checked.verified, checked.recopied], [8, 8]);
  assert.ok(metered.meter.peak <= 1000, `reads buffered at most ${metered.meter.peak} bytes`);
  await assertSameObjects(from, to, keys);
  close();
}

/** A bounded read loads a body only when it fits; otherwise it answers the size alone. */
async function readsWithinBounds(place) {
  await place.store.putCreateOnly('reads/eleven', Buffer.from('hello world'));
  await place.store.putCreateOnly('reads/empty', Buffer.alloc(0));
  assert.deepEqual(await place.store.readWithin('reads/eleven', 10), { status: 'larger', size: 11 });
  const fits = await place.store.readWithin('reads/eleven', 11);
  assert.deepEqual([fits.status, fits.body.toString(), typeof fits.token], ['ok', 'hello world', 'string']);
  assert.equal((await place.store.readWithin('reads/eleven', 1000)).body.toString(), 'hello world');
  assert.deepEqual(await place.store.readWithin('reads/none', 10), { status: 'missing' });
  assert.equal((await place.store.readWithin('reads/empty', 0)).body.length, 0);
  assert.deepEqual(await place.store.readWithin('reads/eleven', 0), { status: 'larger', size: 11 });
}

describe('the check within the byte budget', () => {
  test('a local read within bounds', async () => {
    await readsWithinBounds((await localPlace(dir, 'bounded-reads')).place);
  });

  test('a target object that grows between the size lookup and the read is not held beyond the budget', async () => {
    const from = (await localPlace(dir, 'race-check-from')).place;
    await targetGrowingBeforeTheRead(from, (await localPlace(dir, 'race-check-to')).place);
  });

  test('target objects larger than copied are not read whole beyond the budget', async () => {
    const from = (await localPlace(dir, 'big-bad-from')).place;
    const to = (await localPlace(dir, 'big-bad-to')).place;
    const keys = KEYS.slice(0, 8);
    await fill(from.store, keys, () => Buffer.alloc(10, 1));
    const { ledger, close } = ledgerOf();
    const move = await newMove(ledger);
    await copyOnly(ledger, move.id, from, to);
    await to.admin.remove(keys);
    for (const key of keys) await to.store.putCreateOnly(key, Buffer.alloc(400, 9));

    const metered = allocationMeter();
    const places = [
      { ...from, store: metered.store('from', from.store) },
      { ...to, store: metered.store('to', to.store) },
    ];
    const checked = await verifyPass(metered.ledger(ledger), move.id, ...places, { budgetBytes: 1000 });
    assert.deepEqual([checked.verified, checked.recopied], [8, 8]);
    assert.ok(metered.meter.peak <= 1000, `bodies held at most ${metered.meter.peak} bytes`);
    await assertSameObjects(from, to, keys);
    close();
  });
});

describe('object size limits', () => {
  const listing = (sizes) => ({
    kind: 'local',
    async *list() {
      yield sizes.map((size, i) => ({ key: `media/${i}`, size }));
    },
  });

  test('local disk takes objects up to 1 GB, S3 and R2 up to 5 GiB', async () => {
    const { ledger, close } = ledgerOf();
    const move = await newMove(ledger);
    await listSource(ledger, move.id, listing([10, LOCAL_OBJECT_LIMIT + 1]));
    const refused = await checkObjectLimits(ledger, move.id, { kind: 'local' }).catch((error) => error);
    assert.equal(refused.code, OBJECT_TOO_LARGE);
    assert.match(refused.message, /One file is larger/);
    await checkObjectLimits(ledger, move.id, { kind: 's3' });

    const big = await newMove(ledger, { site: 'other' });
    await listSource(ledger, big.id, listing([S3_OBJECT_LIMIT + 1, S3_OBJECT_LIMIT + 2, 5]));
    const tooBig = await checkObjectLimits(ledger, big.id, { kind: 's3' }).catch((error) => error);
    assert.equal(tooBig.code, OBJECT_TOO_LARGE);
    assert.match(tooBig.message, /2 files are larger/);
    close();
  });

  test('a transfer refuses an object over the limit and writes nothing', async () => {
    const from = (await localPlace(dir, 'limit-from')).place;
    const to = (await localPlace(dir, 'limit-to')).place;
    await from.store.putCreateOnly('media/large', Buffer.alloc(64, 1));
    const object = { key: 'media/large', size: 64, mutable: false, preexisting: false, wrote: false };
    const refused = await transferObject(from, to, object, { limit: 63 }).catch((error) => error);
    assert.equal(refused.code, OBJECT_TOO_LARGE);
    assert.equal(await to.admin.exists('media/large'), false);
  });
});

describe('the check on S3 (local SeaweedFS)', { skip: env.skip }, () => {
  const cleanups = [];
  after(async () => Promise.all(cleanups.map((cleanup) => cleanup())));

  test('a corrupted object in an S3 target is found and copied again', async () => {
    const made = await s3Place(env);
    cleanups.push(made.cleanup);
    await corruptedCopyIsReplaced((await localPlace(dir, 's3-bad-from')).place, made.place);
  });

  test('S3: a target object that grows before the check reads it is not held beyond the budget', async () => {
    const made = await s3Place(env);
    cleanups.push(made.cleanup);
    await targetGrowingBeforeTheRead((await localPlace(dir, 's3-race-from')).place, made.place);
  });

  test('an S3 read within bounds (a signed ranged GET)', async () => {
    const made = await s3Place(env);
    cleanups.push(made.cleanup);
    await readsWithinBounds(made.place);
  });

  test('the whole move onto S3 reads every object back', async () => {
    const made = await s3Place(env);
    cleanups.push(made.cleanup);
    const from = (await localPlace(dir, 's3-all-from')).place;
    await fill(from.store, KEYS);
    const { ledger, close } = ledgerOf();
    const move = await newMove(ledger);
    const { verify } = await moveAll(ledger, move.id, from, made.place);
    assert.equal(verify.verified, KEYS.length);
    close();
  });
});
