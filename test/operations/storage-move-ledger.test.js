// The move ledger in the state database (src/operations/storage-move/move-ledger.ts) and the bounded pool the
// copy runs on (pool.ts): rows by key in the byte order listings use, one unfinished move per site, the delta
// of a listing pass, and the concurrency and byte bounds.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { compareKeys } from '../../dist/store/bucket-admin.js';
import { runBounded } from '../../dist/operations/storage-move/pool.js';
import { newMove, openLedger } from './storage-move-helpers.js';

const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'foliwake-move-ledger-')));
let dbNo = 0;
const ledgerOf = () => openLedger(path.join(dir, `state-${(dbNo += 1)}`, 'publisher.sqlite'));
after(() => rmSync(dir, { recursive: true, force: true }));

async function* pages(...lists) {
  for (const list of lists) yield list;
}

describe('the move ledger', () => {
  test('rows come back in UTF-8 byte order, the order of bucket listings, also across a cursor', async () => {
    const { ledger, close } = ledgerOf();
    const move = await newMove(ledger);
    // UTF-16 order puts the emoji (a surrogate pair) before U+FFFD; byte order puts it after.
    const keys = ['media/\u{1F600}.png', 'media/�.png', 'media/z.png', 'media/é.png', 'media/a.png'];
    await ledger.recordListing(move.id, pages(keys.map((key) => ({ key, size: 1 }))));
    const expected = [...keys].sort(compareKeys);
    const all = (await ledger.objectsIn(move.id, 'listed', '', 10)).map((object) => object.key);
    assert.deepEqual(all, expected);
    const rest = await ledger.objectsIn(move.id, 'listed', expected[2], 10);
    assert.deepEqual(
      rest.map((object) => object.key),
      expected.slice(3),
    );
    close();
  });

  test('one unfinished move per site; a finished one does not count', async () => {
    const { ledger, close } = ledgerOf();
    const first = await newMove(ledger, { site: 'alpha' });
    await assert.rejects(newMove(ledger, { site: 'alpha' }), /UNIQUE/);
    await newMove(ledger, { site: 'beta' });
    await ledger.setMoveState(first.id, 'done', 'caches');
    await newMove(ledger, { site: 'alpha' });
    close();
  });

  test('a listing pass answers what is new, what changed and what is gone since the pass before', async () => {
    const { ledger, close } = ledgerOf();
    const move = await newMove(ledger);
    const first = [
      { key: 'blobs/a', size: 3, sha256: 'aa' },
      { key: 'blobs/b', size: 3 },
      { key: 'blobs/c', size: 3 },
    ];
    const one = await ledger.recordListing(move.id, pages(first));
    assert.deepEqual(one, { pass: 1, added: 3, changed: 0, vanished: 0, objects: 3, bytes: 9 });
    for (const { key } of first) await ledger.markCopied(move.id, key, { size: 3, sha256: 'aa', wrote: true });

    const second = [
      { key: 'blobs/a', size: 3, sha256: 'bb' },
      { key: 'blobs/b', size: 4 },
      { key: 'blobs/d', size: 1 },
    ];
    const two = await ledger.recordListing(move.id, pages(second));
    assert.deepEqual(two, { pass: 2, added: 1, changed: 2, vanished: 1, objects: 4, bytes: 11 });
    assert.deepEqual(await ledger.vanishedKeys(move.id, 10), ['blobs/c']);
    const again = (await ledger.objectsIn(move.id, 'listed', '', 10)).map((object) => object.key);
    assert.deepEqual(again, ['blobs/a', 'blobs/b', 'blobs/d'], 'changed objects are copied again');
    const kept = await ledger.objectsIn(move.id, 'copied', '', 10);
    assert.deepEqual([kept[0]?.key, kept[0]?.wrote], ['blobs/c', true]);
    close();
  });

  test('the target is listed once: a resume does not take the move’s own objects for the target’s', async () => {
    const { ledger, close } = ledgerOf();
    const move = await newMove(ledger);
    await ledger.recordListing(
      move.id,
      pages([
        { key: 'k/1', size: 1 },
        { key: 'k/2', size: 1 },
      ]),
    );
    assert.equal(await ledger.recordTargetKeys(move.id, pages([{ key: 'k/1' }])), 1);
    assert.equal(await ledger.recordTargetKeys(move.id, pages([{ key: 'k/1' }, { key: 'k/2' }])), 0);
    const rows = await ledger.objectsIn(move.id, 'listed', '', 10);
    assert.deepEqual(
      rows.map((row) => row.preexisting),
      [true, false],
    );
    assert.ok((await ledger.getMove(move.id)).targetListedAt);
    close();
  });

  test('an interrupted listing pass is not a pass: the next one compares with the last complete pass', async () => {
    const { ledger, close } = ledgerOf();
    const move = await newMove(ledger);
    await ledger.recordListing(
      move.id,
      pages([
        { key: 'blobs/a', size: 1 },
        { key: 'blobs/b', size: 1 },
      ]),
    );
    const interrupted = async function* () {
      yield [
        { key: 'blobs/a', size: 1 },
        { key: 'blobs/new', size: 1 },
        { key: 'refs/gone', size: 1 },
      ];
      throw new Error('listing interrupted');
    };
    await assert.rejects(ledger.recordListing(move.id, interrupted()), /listing interrupted/);
    assert.equal((await ledger.getMove(move.id)).lastPass, 1, 'the interrupted pass is not counted');

    const retry = [
      { key: 'blobs/a', size: 1 },
      { key: 'blobs/b', size: 1 },
      { key: 'blobs/new', size: 1 },
    ];
    const delta = await ledger.recordListing(move.id, pages(retry));
    assert.deepEqual([delta.pass, delta.added, delta.changed, delta.vanished], [3, 1, 0, 1]);
    assert.deepEqual(await ledger.vanishedKeys(move.id, 10), ['refs/gone'], 'seen only by the interrupted pass');
    close();
  });

  test('a changed size seen by an interrupted pass still counts as changed in the next one', async () => {
    const { ledger, close } = ledgerOf();
    const move = await newMove(ledger);
    await ledger.recordListing(move.id, pages([{ key: 'blobs/a', size: 1 }]));
    await ledger.markCopied(move.id, 'blobs/a', { size: 1, sha256: 'aa', wrote: true });
    const interrupted = async function* () {
      yield [{ key: 'blobs/a', size: 2 }];
      throw new Error('listing interrupted');
    };
    await assert.rejects(ledger.recordListing(move.id, interrupted()), /listing interrupted/);
    const delta = await ledger.recordListing(move.id, pages([{ key: 'blobs/a', size: 2 }]));
    assert.deepEqual([delta.added, delta.changed], [0, 1]);
    close();
  });

  test('a mutable key’s size is refreshed on every pass, also while it waits to be copied', async () => {
    const { ledger, close } = ledgerOf();
    const move = await newMove(ledger);
    await ledger.recordListing(move.id, pages([{ key: 'refs/live.json', size: 10 }]));
    await ledger.recordListing(move.id, pages([{ key: 'refs/live.json', size: 400 }]));
    const [ref] = await ledger.objectsIn(move.id, 'listed', '', 10);
    assert.equal(ref.size, 400);
    close();
  });

  test('the move row keeps names of key variables, never values', async () => {
    const { ledger, close } = ledgerOf();
    const move = await newMove(ledger);
    assert.deepEqual([move.to.accessKeyEnv, move.to.secretKeyEnv], ['TO_KEY_ID', 'TO_SECRET']);
    assert.deepEqual([move.state, move.step, move.lastPass, move.objectsTotal], ['copying', 'copy', 0, null]);
    close();
  });
});

describe('the bounded pool', () => {
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const bounds = (concurrency, budgetBytes) => ({ concurrency, budgetBytes, sizeOf: (size) => size });

  function tracker() {
    const seen = { running: 0, most: 0 };
    async function work() {
      seen.running += 1;
      seen.most = Math.max(seen.most, seen.running);
      await pause(2);
      seen.running -= 1;
    }
    return { seen, work };
  }

  test('at most `concurrency` items at once', async () => {
    const { seen, work } = tracker();
    const items = Array.from({ length: 40 }, () => 1);
    const outcome = await runBounded(items, bounds(8, 1000), work);
    assert.deepEqual([outcome.started, outcome.stopped, seen.most], [40, false, 8]);
  });

  test('the bytes held never pass the budget; an item larger than the budget runs alone', async () => {
    const { work } = tracker();
    const small = await runBounded([30, 30, 30, 30], bounds(8, 100), work);
    assert.equal(small.peakBytes, 90);
    const mixed = await runBounded([30, 30, 30, 30, 500, 30, 30], bounds(8, 100), work);
    assert.equal(mixed.peakBytes, 500, 'the large item alone');
  });

  test('an item that needs more than it reserved gives its bytes back and waits for the larger share', async () => {
    const grown = new Set();
    const finished = [];
    async function work(size, lease) {
      lease.ensure(size === 30 && !grown.has(size) ? 70 : size);
      grown.add(size);
      await pause(2);
      finished.push(lease.reserved);
    }
    const outcome = await runBounded([30, 20, 20, 20], bounds(8, 100), work);
    assert.ok(outcome.peakBytes <= 100, `peak ${outcome.peakBytes}`);
    assert.ok(finished.includes(70), 'the grown item ran with its larger share');
    assert.equal(finished.length, 4);
  });

  /** Fails instead of hanging when the pool never settles. */
  function settlesWithin(promise, ms = 2000) {
    const timeout = pause(ms).then(() => {
      throw new Error('the pool did not settle');
    });
    return Promise.race([promise, timeout]);
  }

  test('zero-byte items give their slot back', async () => {
    const done = [];
    async function work(size) {
      done.push(size);
    }
    const outcome = await settlesWithin(runBounded([0, 1, 0, 0, 2], bounds(1, 100), work));
    assert.deepEqual(done, [0, 1, 0, 0, 2]);
    assert.equal(outcome.peakBytes, 2);
  });

  test('a growing item gets its larger share after zero-byte items', async () => {
    const shares = [];
    async function work(size, lease) {
      lease.ensure(size === 5 ? 50 : size);
      shares.push(lease.reserved);
    }
    await settlesWithin(runBounded([0, 0, 5, 0], bounds(1, 100), work));
    assert.deepEqual(shares, [0, 0, 50, 0]);
  });

  test('the first failure stops new items, lets running ones finish, then is thrown', async () => {
    let finished = 0;
    async function work(n) {
      await pause(n === 2 ? 1 : 5);
      if (n === 2) throw new Error('item 2 failed');
      finished += 1;
    }
    const items = Array.from({ length: 50 }, (_, i) => i);
    await assert.rejects(runBounded(items, { ...bounds(4, 10), sizeOf: () => 1 }, work), /item 2/);
    assert.ok(finished >= 3 && finished < 10, `${finished} finished`);
  });
});
