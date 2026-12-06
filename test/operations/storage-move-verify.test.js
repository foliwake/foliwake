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
  VERIFY_FAILED,
} from '../../dist/operations/storage-move/records.js';
import { s3Environment } from '../store/helpers.js';
import {
  BLOB_KEYS,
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

after(() => {
  closeLocalStores();
  rmSync(dir, { recursive: true, force: true });
});

async function copyOnly(ledger, moveId, from, to) {
  await listSource(ledger, moveId, from.admin);
  await listTargetOnce(ledger, moveId, to.admin);
  return copyPass(ledger, moveId, from, to, { mutable: 'copy', retryDelayMs: 1 });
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
    const refused = await transferObject(from.store, to.store, object, { limit: 63 }).catch((error) => error);
    assert.equal(refused.code, OBJECT_TOO_LARGE);
    assert.equal(await to.admin.exists('media/large'), false);
  });
});

const env = await s3Environment();

describe('the check on S3 (local SeaweedFS)', { skip: env.skip }, () => {
  const cleanups = [];
  after(async () => Promise.all(cleanups.map((cleanup) => cleanup())));

  test('a corrupted object in an S3 target is found and copied again', async () => {
    const made = await s3Place(env);
    cleanups.push(made.cleanup);
    await corruptedCopyIsReplaced((await localPlace(dir, 's3-bad-from')).place, made.place);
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
