// What the cancel of a storage move does with validation receipts in the storage it was moving to
// (src/operations/storage-move/cancel.ts): those the move added go; those the storage held before stay, also when the
// move was started by a version whose list of what the storage held names no receipt.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { removeAdded } from '../../dist/operations/storage-move/cancel.js';
import { listTargetOnce } from '../../dist/operations/storage-move/listing.js';
import { openMoveStore } from '../../dist/operations/storage-move/move-store.js';
import { closeLocalStores } from '../../dist/store/index.js';
import { fill, localPlace, newMove } from './storage-move-helpers.js';

const OWN = 'file-facts/v1/own.json';
const ADDED = 'file-facts/v1/added.json';
const FILE = 'blobs/added';
let dir;

before(async () => (dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-move-receipts-'))));
after(async () => {
  closeLocalStores();
  await rm(dir, { recursive: true, force: true });
});

const LISTS = {
  'this version': { list: (ledger, id, admin) => listTargetOnce(ledger, id, admin), left: [OWN] },
  'an earlier one': {
    list: (ledger, id) =>
      ledger.recordTargetKeys(
        id,
        (async function* () {
          yield [{ key: 'blobs/own' }];
        })(),
      ),
    left: [ADDED, OWN],
  },
};
for (const [by, { list, left }] of Object.entries(LISTS)) {
  test(`a move listed by ${by}`, async () => {
    const { place } = await localPlace(dir, `target-${left.length}`);
    await fill(place.store, [OWN]);
    const { db, ledger, close } = openMoveStore(path.join(dir, `state-${left.length}`, 'publisher.sqlite'));
    try {
      const { id } = await newMove(ledger);
      await list(ledger, id, place.admin);
      await fill(place.store, [ADDED, FILE]);
      await removeAdded(db, id, place, () => {});
      const keys = [];
      for await (const page of place.admin.list()) keys.push(...page.map(({ key }) => key));
      assert.deepEqual(keys.sort(), left);
    } finally {
      close();
    }
  });
}
