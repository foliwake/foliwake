// A storage move from a local bucket that holds streamed objects (the filesystem store keeps a body larger than one
// chunk as chunks, behind an empty row): the listing gives their real size, the copy reads their real bytes, the
// check passes on those bytes, a later listing sees nothing changed and copies nothing again, and the move is ready
// to switch. Before the bounded read was fixed, such an object was copied as zero bytes and passed the check.
// Also: a streamed object deleted through the bucket admin can be written again.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { closeLocalStores } from '../../dist/store/index.js';
import { listSource } from '../../dist/operations/storage-move/listing.js';
import { copyPass } from '../../dist/operations/storage-move/copy.js';
import { verifyPass } from '../../dist/operations/storage-move/verify.js';
import { s3Environment } from '../store/helpers.js';
import { streamOf } from '../store/stream-put-conformance.js';
import { bodyOf, fill, localPlace, moveAll, newMove, openLedger, s3Place, sha256 } from './storage-move-helpers.js';

const MiB = 1024 * 1024;
const STREAMED = { key: 'blobs/streamed-media', body: randomBytes(5 * MiB + 123) };
const SMALL_KEYS = ['blobs/a', 'blobs/b', 'refs/live.json'];
const KEYS = [STREAMED.key, ...SMALL_KEYS];
const TOTAL_BYTES = STREAMED.body.length + SMALL_KEYS.reduce((sum, key) => sum + bodyOf(key).length, 0);

const env = await s3Environment();
const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'foliwake-move-streamed-')));
let dbNo = 0;
const dbFile = () => path.join(dir, `state-${(dbNo += 1)}`, 'publisher.sqlite');
after(() => {
  closeLocalStores();
  rmSync(dir, { recursive: true, force: true });
});

async function putStreamed(store, { key, body }) {
  const options = { bytes: body.length, sha256: sha256(body) };
  const put = await store.putStreamCreateOnly(key, streamOf(body).stream, options);
  assert.equal(put.status, 'created');
}

/** A local source with one streamed object and a few small ones. */
async function streamedSource(name) {
  const { place } = await localPlace(dir, name);
  await putStreamed(place.store, STREAMED);
  await fill(place.store, SMALL_KEYS);
  return place;
}

async function listedSizes(admin) {
  const sizes = {};
  for await (const page of admin.list()) {
    for (const object of page) {
      sizes[object.key] = object.size;
    }
  }
  return sizes;
}

async function assertSameBytes(from, to) {
  for (const key of KEYS) {
    const [a, b] = await Promise.all([from.store.get(key), to.store.get(key)]);
    assert.equal(b.status, 'ok', `${key} is in the target`);
    assert.equal(b.body.length, a.body.length, `${key} has the source's size`);
    assert.equal(sha256(b.body), sha256(a.body), `${key} has the source's bytes`);
  }
}

/**
 * Copy and check, then a pass as the switch makes it (list, copy refs too, check): nothing changed but the ref,
 * which is checked on every pass; no write-once object is copied again; every object ends checked.
 */
async function movesStreamedObjects(from, to) {
  const { ledger, close } = openLedger(dbFile());
  try {
    const move = await newMove(ledger);
    const first = await moveAll(ledger, move.id, from, to);
    assert.equal(first.delta.bytes, TOTAL_BYTES, 'the listing counts the streamed body');
    await assertSameBytes(from, to);
    const again = await listSource(ledger, move.id, from.admin);
    assert.deepEqual([again.added, again.changed, again.vanished], [0, 1, 0], 'only the ref is listed again');
    const copied = await copyPass(ledger, move.id, from, to, { mutable: 'copy', retryDelayMs: 1 });
    assert.equal(copied.copied, 1, 'only the ref is copied again');
    await verifyPass(ledger, move.id, from, to, { retryDelayMs: 1 });
    const counts = await ledger.refreshCounts(move.id);
    assert.equal(counts.objectsVerified, counts.objectsTotal, 'ready to switch');
    assert.deepEqual([counts.objectsTotal, counts.bytesTotal], [KEYS.length, TOTAL_BYTES]);
    await assertSameBytes(from, to);
  } finally {
    close();
  }
}

describe('a move from a local bucket with streamed objects', () => {
  test('the local listing and count give a streamed object its real size', async () => {
    const from = await streamedSource('listing');
    const sizes = await listedSizes(from.admin);
    assert.equal(sizes[STREAMED.key], STREAMED.body.length);
    const count = await from.admin.count();
    assert.equal(count.objects, KEYS.length);
    assert.equal(
      count.bytes,
      Object.values(sizes).reduce((sum, size) => sum + size, 0),
    );
  });

  test('local to local: the real bytes are copied and checked, and a later pass copies nothing', async () => {
    const from = await streamedSource('local-from');
    const to = (await localPlace(dir, 'local-to')).place;
    await movesStreamedObjects(from, to);
    assert.equal((await listedSizes(to.admin))[STREAMED.key], STREAMED.body.length);
  });

  test('local to S3 (local SeaweedFS): the same', { skip: env.skip }, async () => {
    const from = await streamedSource('s3-from');
    const target = await s3Place(env);
    try {
      await movesStreamedObjects(from, target.place);
    } finally {
      await target.cleanup();
    }
  });

  test('a streamed object deleted through the bucket admin can be written again', async () => {
    const from = await streamedSource('delete-again');
    await from.admin.remove([STREAMED.key]);
    assert.equal((await from.store.get(STREAMED.key)).status, 'missing');
    await putStreamed(from.store, STREAMED);
    const got = await from.store.get(STREAMED.key);
    assert.equal(sha256(got.body), sha256(STREAMED.body));
  });
});
