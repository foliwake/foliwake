// A storage move and indexed files: the move copies the objects and no validation receipt, so a pointer to a file is
// checked again on the new storage, every block of it, and gets its receipt there; an object that is damaged is
// refused there, also when the old storage held a receipt for it.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { fileKindById } from '../../dist/files/kinds.js';
import { declaredBlobOf, storeBlobs } from '../../dist/files/pointed.js';
import { writeReceipt } from '../../dist/files/upload/receipts.js';
import { closeLocalStores, openStore } from '../../dist/store/index.js';
import { FWIX_TYPE, indexedFile, withBrokenTail } from '../files/indexed-helpers.js';
import { localPlace, moveAll, newMove, openLedger, sha256 } from './storage-move-helpers.js';

const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'foliwake-move-indexed-')));
after(() => {
  closeLocalStores();
  rmSync(dir, { recursive: true, force: true });
});

const kind = fileKindById('indexed');
const blobOf = (bytes) =>
  declaredBlobOf({ sha256: sha256(bytes), bytes: bytes.length, type: FWIX_TYPE }, kind, kind.formats[0]);
const receiptOf = (bytes) => `file-facts/v1/${sha256(bytes)}.json`;

test(
  'after a move a pointer is accepted only after a whole check of the copied object',
  { timeout: 120_000 },
  async () => {
    const good = await indexedFile({ records: 600, payloadBytes: 10_000 }); // streamed in pieces by a folder store
    const broken = withBrokenTail(good);
    const from = await localPlace(dir, 'from');
    const to = await localPlace(dir, 'to');
    const source = openStore(from.config);
    for (const bytes of [good, broken]) {
      await source.putCreateOnly(blobOf(bytes).key, bytes, FWIX_TYPE);
      await writeReceipt(source, blobOf(bytes));
    }
    const { ledger, close } = openLedger(path.join(dir, 'state', 'publisher.sqlite'));
    try {
      const move = await newMove(ledger);
      await moveAll(ledger, move.id, from.place, to.place);
    } finally {
      close();
    }
    const target = openStore(to.config);
    for (const bytes of [good, broken]) assert.equal((await target.head(receiptOf(bytes))).status, 'missing');
    const blobs = storeBlobs(target, false);
    assert.deepEqual(await blobs.find(blobOf(good)), { status: 'present' });
    assert.equal((await target.head(receiptOf(good))).status, 'ok');
    const refused = await blobs.find(blobOf(broken));
    assert.deepEqual([refused.status, refused.refusal.code], ['refused', 'CONTENT_DATA_INVALID']);
    assert.equal((await target.head(receiptOf(broken))).status, 'missing');
  },
);
