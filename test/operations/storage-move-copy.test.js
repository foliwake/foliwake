// The copy of a storage move (src/operations/storage-move): every object of a site's bucket goes to the new
// storage and is read back, in the three directions (local disk to S3, S3 to local disk, one S3 bucket to
// another; S3 is the local SeaweedFS of docker-compose.yml, test keys only); a run that died goes on where it
// was without reading a checked object again; a later pass copies what changed and what is new.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { closeLocalStores } from '../../dist/store/index.js';
import { listSource, listTargetOnce } from '../../dist/operations/storage-move/listing.js';
import { copyPass } from '../../dist/operations/storage-move/copy.js';
import { verifyPass } from '../../dist/operations/storage-move/verify.js';
import { s3Environment } from '../store/helpers.js';
import {
  BLOB_KEYS,
  MOVED_KEYS,
  SITE_KEYS,
  assertSameObjects,
  bodyOf,
  allocationMeter,
  changingBeforeRead,
  counting,
  dyingAfter,
  fill,
  flakyReads,
  localPlace,
  moveAll,
  newMove,
  openLedger,
  s3Place,
  sha256,
} from './storage-move-helpers.js';

const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'foliwake-storage-move-')));
let dbNo = 0;
const dbFile = () => path.join(dir, `state-${(dbNo += 1)}`, 'publisher.sqlite');

// Probed before any test runs: the local tests keep the event loop busy enough to time the probe out.
const env = await s3Environment();

after(() => {
  closeLocalStores();
  rmSync(dir, { recursive: true, force: true });
});

/** A full move from one place to the other, checked object by object. */
async function movesEverything(from, to) {
  await fill(from.store, SITE_KEYS);
  const { ledger, close } = openLedger(dbFile());
  try {
    const move = await newMove(ledger);
    const { delta, copy, verify } = await moveAll(ledger, move.id, from, to);
    assert.equal(delta.added, MOVED_KEYS.length, 'probe objects and site.json are not listed');
    assert.deepEqual([copy.copied, copy.wrote, copy.leftMutable], [MOVED_KEYS.length, MOVED_KEYS.length, 0]);
    assert.deepEqual([verify.verified, verify.recopied], [MOVED_KEYS.length, 0]);
    await assertSameObjects(from, to);
    const row = await ledger.getMove(move.id);
    const bytes = MOVED_KEYS.reduce((sum, key) => sum + bodyOf(key).length, 0);
    assert.deepEqual(
      [row.objectsTotal, row.bytesTotal, row.objectsCopied, row.objectsVerified],
      [MOVED_KEYS.length, bytes, MOVED_KEYS.length, MOVED_KEYS.length],
    );
  } finally {
    close();
  }
}

/** Eight refs listed at 10 bytes grow to 400 between the size lookup and the read; budget 1,000 bytes. */
async function refsGrowingBeforeTheRead(from, to) {
  const refs = Array.from({ length: 8 }, (_, i) => `branches/g${i}/ref.json`);
  await fill(from.store, refs, () => Buffer.alloc(10, 1));
  const { ledger, close } = openLedger(dbFile());
  const move = await newMove(ledger);
  await listSource(ledger, move.id, from.admin);
  await listTargetOnce(ledger, move.id, to.admin);
  async function grow(key) {
    const now = await from.store.get(key);
    await from.store.putIfMatch(key, Buffer.alloc(400, 2), now.token);
  }
  const metered = allocationMeter();
  const source = { ...from, store: metered.store('from', changingBeforeRead(from.store, grow)) };
  const target = { ...to, store: metered.store('to', to.store) };
  const options = { mutable: 'copy', budgetBytes: 1000, retryDelayMs: 1 };
  const copy = await copyPass(metered.ledger(ledger), move.id, source, target, options);
  assert.equal(copy.copied, 8);
  assert.ok(metered.meter.peak <= 1000, `reads buffered at most ${metered.meter.peak} bytes`);
  for (const key of refs) assert.equal((await to.store.get(key)).body.length, 400, `${key} copied as it is now`);
  close();
}

describe('local disk to local disk', () => {
  test('a copy that died after 300 writes goes on with the rest; checked objects are not read again', async () => {
    const from = (await localPlace(dir, 'crash-from')).place;
    const to = (await localPlace(dir, 'crash-to')).place;
    await fill(from.store, SITE_KEYS);
    const file = dbFile();
    const first = openLedger(file);
    const move = await newMove(first.ledger);
    await listSource(first.ledger, move.id, from.admin);
    await listTargetOnce(first.ledger, move.id, to.admin);
    const dying = { ...to, store: dyingAfter(to.store, 'putCreateOnly', 300) };
    const options = { mutable: 'copy', retryDelayMs: 1 };
    await assert.rejects(copyPass(first.ledger, move.id, from, dying, options), /simulated crash/);
    first.close();

    const second = openLedger(file);
    const copiedBefore = (await second.ledger.refreshCounts(move.id)).objectsCopied;
    assert.ok(copiedBefore >= 290 && copiedBefore <= 300, `${copiedBefore} objects were recorded as copied`);
    const source = counting(from.store);
    const resumed = await copyPass(second.ledger, move.id, { ...from, store: source.store }, to, options);
    assert.equal(source.counts.get, MOVED_KEYS.length - copiedBefore, 'copied objects are not read again');
    assert.equal(resumed.copied, MOVED_KEYS.length - copiedBefore);
    const wrote = await second.ledger.objectsIn(move.id, 'copied', '', MOVED_KEYS.length);
    assert.ok(
      wrote.every((object) => object.wrote),
      'objects written before the crash count as this move’s',
    );

    const dyingRead = { ...to, store: dyingAfter(to.store, 'read', 500) };
    await assert.rejects(verifyPass(second.ledger, move.id, from, dyingRead, options), /simulated crash/);
    const verifiedBefore = (await second.ledger.refreshCounts(move.id)).objectsVerified;
    assert.ok(verifiedBefore >= 490 && verifiedBefore <= 500, `${verifiedBefore} objects were checked`);
    second.close();

    const third = openLedger(file);
    const target = counting(to.store);
    const sourceAgain = counting(from.store);
    await copyPass(third.ledger, move.id, { ...from, store: sourceAgain.store }, to, options);
    const checked = await verifyPass(third.ledger, move.id, from, { ...to, store: target.store }, options);
    assert.equal(sourceAgain.counts.get, 0, 'nothing is copied again');
    assert.equal(target.counts.get, MOVED_KEYS.length - verifiedBefore, 'checked objects are not read again');
    assert.equal(checked.verified, MOVED_KEYS.length - verifiedBefore);
    assert.equal((await third.ledger.refreshCounts(move.id)).objectsVerified, MOVED_KEYS.length);
    await assertSameObjects(from, to);
    third.close();
  });

  test('a later pass copies a changed ref and a new object, and writes nothing else', async () => {
    const from = (await localPlace(dir, 'delta-from')).place;
    const to = (await localPlace(dir, 'delta-to')).place;
    await fill(from.store, SITE_KEYS);
    const { ledger, close } = openLedger(dbFile());
    const move = await newMove(ledger);
    await moveAll(ledger, move.id, from, to);

    const live = await from.store.get('refs/live.json');
    await from.store.putIfMatch('refs/live.json', Buffer.from('{"release":2}'), live.token);
    await from.store.putCreateOnly('blobs/new-one', Buffer.from('a new blob'));
    const delta = await listSource(ledger, move.id, from.admin);
    assert.deepEqual([delta.pass, delta.added, delta.vanished], [2, 1, 0]);
    assert.equal(delta.changed, 2, 'refs are checked again on every pass');

    const source = counting(from.store);
    const target = counting(to.store);
    const copied = await copyPass(
      ledger,
      move.id,
      { ...from, store: source.store },
      { ...to, store: target.store },
      {
        mutable: 'copy',
      },
    );
    assert.equal(copied.copied, 3, 'the new object and the two refs');
    // Sizes are known before any body is read, so a ref whose share grows is not read twice.
    const once = { 'blobs/new-one': 1, 'branches/draft/ref.json': 1, 'refs/live.json': 1 };
    assert.deepEqual(source.counts.readsByKey, once, 'each of the three is read exactly once, nothing else');
    assert.equal(source.counts.get, 3);
    assert.equal(target.counts.put, 2, 'the new object and the changed ref are written; the same ref is not');
    await verifyPass(ledger, move.id, from, to, {});
    await assertSameObjects(from, to, [...MOVED_KEYS, 'blobs/new-one']);
    assert.equal(sha256((await to.store.get('refs/live.json')).body), sha256(Buffer.from('{"release":2}')));
    close();
  });

  test('refs wait for the final pass when the copy runs beside publishing', async () => {
    const from = (await localPlace(dir, 'skip-from')).place;
    const to = (await localPlace(dir, 'skip-to')).place;
    await fill(from.store, SITE_KEYS);
    const { ledger, close } = openLedger(dbFile());
    const move = await newMove(ledger);
    const { copy } = await moveAll(ledger, move.id, from, to, { mutable: 'skip' });
    assert.deepEqual([copy.copied, copy.leftMutable], [BLOB_KEYS.length, 2]);
    const waiting = await ledger.objectsIn(move.id, 'listed', '', 10);
    assert.deepEqual(
      waiting.map((object) => object.key),
      ['branches/draft/ref.json', 'refs/live.json'],
    );
    assert.equal(await to.admin.exists('refs/live.json'), false);
    close();
  });

  test('the bytes held by transfers stay within the budget: refs count twice, a grown ref its real size', async () => {
    const from = (await localPlace(dir, 'budget-from')).place;
    const to = (await localPlace(dir, 'budget-to')).place;
    const body = (key) => Buffer.alloc(key.startsWith('refs/') ? 10 : 150, 7);
    await fill(from.store, [...BLOB_KEYS.slice(0, 30), 'refs/live.json', 'refs/preview.json'], body);
    await to.store.putCreateOnly('refs/preview.json', Buffer.alloc(10, 7));
    const { ledger, close } = openLedger(dbFile());
    const move = await newMove(ledger, { ontoPrevious: true });
    await listSource(ledger, move.id, from.admin);
    await listTargetOnce(ledger, move.id, to.admin);
    const live = await from.store.get('refs/live.json');
    await from.store.putIfMatch('refs/live.json', Buffer.alloc(400, 8), live.token);

    const options = { mutable: 'copy', budgetBytes: 1000, retryDelayMs: 1 };
    const copy = await copyPass(ledger, move.id, from, to, options);
    assert.equal(copy.copied, 32);
    assert.ok(copy.peakBytes <= 1000, `peak ${copy.peakBytes} is within the budget`);
    assert.ok(copy.peakBytes >= 800, `the grown ref was charged for source and target (${copy.peakBytes})`);
    const checked = await verifyPass(ledger, move.id, from, to, { budgetBytes: 1000, ownPreviousCopy: true });
    assert.ok(checked.peakBytes <= 1000, `check peak ${checked.peakBytes}`);
    close();
  });

  test('bodies held in memory stay within the budget when refs grew after their listing', async () => {
    const from = (await localPlace(dir, 'grown-from')).place;
    const to = (await localPlace(dir, 'grown-to')).place;
    const refs = Array.from({ length: 8 }, (_, i) => `branches/b${i}/ref.json`);
    await fill(from.store, refs, () => Buffer.alloc(10, 1));
    const { ledger, close } = openLedger(dbFile());
    const move = await newMove(ledger);
    await listSource(ledger, move.id, from.admin);
    await listTargetOnce(ledger, move.id, to.admin);
    for (const key of refs) {
      const now = await from.store.get(key);
      await from.store.putIfMatch(key, Buffer.alloc(400, 2), now.token);
    }
    const metered = allocationMeter();
    const places = [
      { ...from, store: metered.store('from', from.store) },
      { ...to, store: metered.store('to', to.store) },
    ];
    const options = { mutable: 'copy', budgetBytes: 1000, retryDelayMs: 1 };
    const copy = await copyPass(metered.ledger(ledger), move.id, ...places, options);
    assert.equal(copy.copied, 8);
    assert.ok(metered.meter.peak <= 1000, `bodies held at most ${metered.meter.peak} bytes`);
    assert.ok(copy.peakBytes <= 1000, `reserved at most ${copy.peakBytes}`);
    close();
  });

  test('a ref that grows between its size lookup and its read is never held beyond the budget', async () => {
    await refsGrowingBeforeTheRead(
      (await localPlace(dir, 'race-from')).place,
      (await localPlace(dir, 'race-to')).place,
    );
  });

  test('a read that fails for a moment is tried again', async () => {
    const from = (await localPlace(dir, 'flaky-from')).place;
    const to = (await localPlace(dir, 'flaky-to')).place;
    await fill(from.store, BLOB_KEYS.slice(0, 20));
    const { ledger, close } = openLedger(dbFile());
    const move = await newMove(ledger);
    const flaky = { ...from, store: flakyReads(from.store, 2) };
    const { copy } = await moveAll(ledger, move.id, flaky, to, { concurrency: 1 });
    assert.equal(copy.copied, 20);
    close();
  });

  test('a stop request lets the transfers in flight finish and takes no new one', async () => {
    const from = (await localPlace(dir, 'stop-from')).place;
    const to = (await localPlace(dir, 'stop-to')).place;
    await fill(from.store, BLOB_KEYS.slice(0, 100));
    const { ledger, close } = openLedger(dbFile());
    const move = await newMove(ledger);
    await listSource(ledger, move.id, from.admin);
    await listTargetOnce(ledger, move.id, to.admin);
    let asked = 0;
    const shouldStop = () => (asked += 1) > 30;
    const copy = await copyPass(ledger, move.id, from, to, { mutable: 'copy', shouldStop });
    assert.equal(copy.stopped, true);
    assert.equal(copy.copied, 30);
    assert.equal((await ledger.refreshCounts(move.id)).objectsCopied, 30, 'the move row has the progress');
    close();
  });
});

describe('between local disk and S3 (local SeaweedFS)', { skip: env.skip }, () => {
  const cleanups = [];
  const s3 = async () => {
    const made = await s3Place(env);
    cleanups.push(made.cleanup);
    return made.place;
  };
  before(() => assert.equal(env.unreachable, null, env.unreachable ?? ''));
  after(async () => Promise.all(cleanups.map((cleanup) => cleanup())));

  test('local disk to S3: more than 1,000 objects, refs included, copied and read back', async () => {
    await movesEverything((await localPlace(dir, 'to-s3')).place, await s3());
  });

  test('S3 to local disk', async () => {
    await movesEverything(await s3(), (await localPlace(dir, 'from-s3')).place);
  });

  test('S3: a ref that grows between its size lookup and its read is never held beyond the budget', async () => {
    await refsGrowingBeforeTheRead(await s3(), (await localPlace(dir, 'race-s3-to')).place);
  });

  test('one S3 bucket to another', async () => {
    await movesEverything(await s3(), await s3());
  });
});
